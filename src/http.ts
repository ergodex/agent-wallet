/**
 * The same local MCP server over Streamable HTTP, for an AI app that runs elsewhere or only takes a URL
 * (it calls a remote HTTPS MCP server with a secret header): `ergodex-agent-wallet serve-http`.
 *
 * It listens on a loopback address only; a reverse proxy (examples/Caddyfile) gives it HTTPS. Every
 * request carries `Authorization: Bearer <token>`, compared in constant time with the token of a file
 * only this OS user can read. Stateless like the remote endpoint: POST one JSON-RPC message, get one
 * JSON answer (a notification gets 202); no stream, no session. One tool call runs at a time, so two
 * actions never race for the same boxes or the same daily room.
 *
 * Run it under an OS user of its own (examples/ergodex-agent-wallet.service): then the key, the policy
 * and the ledger sit where the AI app cannot reach them, and the limits really hold. When the model has
 * a shell on the machine and user that hold the key, no limit in code holds.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ActionContext } from "./actions.ts";
import { errorText, handleMessage } from "./server.ts";
import { readPrivateFile, WalletError } from "./wallet/store.ts";

export const HTTP_LIMITS = {
  bodyBytes: 512 * 1024,
  /** Requests per minute, all clients together; one more gets 429. */
  perMinute: 120,
  /** Failed authorizations per minute before every request is refused for the rest of the minute. */
  failuresPerMinute: 20,
} as const;

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export interface HttpOptions {
  host?: string;
  port: number;
  /** The bearer token; at least 32 characters. */
  token: string;
  path?: string;
  /** Origins a browser may call from; none by default (a server-side agent sends no Origin). */
  origins?: readonly string[];
  now?: () => number;
}

/** The bearer token of a 0600 file: ERGODEX_AGENT_HTTP_TOKEN_FILE, or the systemd credential `http-token`. */
export function loadHttpToken(env: Record<string, string | undefined>): string {
  const explicit = (env.ERGODEX_AGENT_HTTP_TOKEN_FILE ?? "").trim();
  const file = explicit || (env.CREDENTIALS_DIRECTORY ? `${env.CREDENTIALS_DIRECTORY}/http-token` : "");
  if (!file) throw new WalletError("serve-http needs a token file: ERGODEX_AGENT_HTTP_TOKEN_FILE (mode 0600) or the systemd credential http-token");
  const token = readPrivateFile(file, "the HTTP token file", true, !explicit).trim();
  if (token.length < 32 || /\s/.test(token)) throw new WalletError("the HTTP token must be at least 32 characters without spaces (for example: openssl rand -hex 32)");
  return token;
}

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

/** Whether `header` is `Bearer <token>`: both sides hashed first, so the comparison takes the same time whatever the length. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  const given = digest(match ? match[1] : "");
  const ok = timingSafeEqual(given, digest(token));
  return ok && match != null;
}

export function startHttp(ctx: ActionContext, options: HttpOptions): Promise<Server> {
  const host = options.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new WalletError(`serve-http listens on a loopback address only (127.0.0.1 or ::1), not ${host}; put a reverse proxy in front for HTTPS`);
  if (options.token.length < 32) throw new WalletError("the HTTP token must be at least 32 characters");
  const path = options.path ?? "/mcp";
  const now = options.now ?? Date.now;
  let window = { start: now(), requests: 0, failures: 0 };
  let queue: Promise<void> = Promise.resolve();

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = body == null ? "" : JSON.stringify(body);
    res.writeHead(status, { "cache-control": "no-store", ...(body == null ? {} : { "content-type": "application/json" }), ...headers });
    res.end(text);
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<string | null>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > HTTP_LIMITS.bodyBytes) {
          resolve(null);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  const server = createServer(async (req, res) => {
    try {
      if (now() - window.start >= 60_000) window = { start: now(), requests: 0, failures: 0 };
      const url = new URL(req.url ?? "/", "http://local");
      if (url.pathname !== path) return send(res, 404, { error: "not found" });
      // DNS rebinding: a browser page may not reach this through a name that points at 127.0.0.1.
      const origin = req.headers.origin;
      if (origin && !(options.origins ?? []).includes(origin)) return send(res, 403, { error: "origin not allowed" });
      // The token first: someone else's wrong ones must not lock the owner's agent out.
      if (!bearerMatches(req.headers.authorization, options.token)) {
        if (window.failures >= HTTP_LIMITS.failuresPerMinute) return send(res, 429, { error: "too many failed authorizations; retry later" }, { "retry-after": "60" });
        window.failures += 1;
        return send(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="ergodex-agent-wallet"' });
      }
      if (req.method !== "POST") return send(res, 405, { error: "POST only: this server keeps no stream" }, { allow: "POST" });
      window.requests += 1;
      if (window.requests > HTTP_LIMITS.perMinute) return send(res, 429, { error: "rate limited" }, { "retry-after": "60" });
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return send(res, 415, { error: "content-type must be application/json" });
      const text = await readBody(req);
      if (text == null) return send(res, 413, { error: "body too large" });
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      }
      if (Array.isArray(message)) return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "one JSON-RPC message per request" } });
      let answer: unknown = null;
      const work = queue.then(async () => {
        // A call that waited in the queue while its client went away is not run: the client tries again, and one trade would be two.
        if (res.destroyed) return;
        answer = await handleMessage(ctx, message).catch((error: unknown) => ({ jsonrpc: "2.0", id: (message as { id?: unknown })?.id ?? null, error: { code: -32603, message: ctx.redact ? errorText(ctx, error, "internal error") : "internal error" } }));
      });
      queue = work.catch(() => undefined);
      await work;
      if (answer == null) return send(res, 202, null);
      return send(res, 200, answer);
    } catch {
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.end();
    }
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 120_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => resolve(server));
  });
}
