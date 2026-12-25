/**
 * The remote side: the ErgoDEX MCP endpoint (https://mcp.ergodex.io) over plain HTTPS, one JSON-RPC request
 * per POST. It reads data, builds unsigned transactions and relays signed ones; it never sees a key.
 */
export interface RemoteTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface Remote {
  tools(): Promise<RemoteTool[]>;
  /** The tool's answer as parsed JSON; throws RemoteRefusal with the tool's own text when it refuses. */
  call(name: string, args: Record<string, unknown>): Promise<any>;
}

/** The remote tool answered with a refusal (isError): its text is for the agent to read. */
export class RemoteRefusal extends Error {}

/**
 * The longest "retry after" served here, in seconds. A longer one goes to the model as it is: a client gives
 * a tool call about a minute, and a call it gave up on must not trade behind its back.
 */
export const MAX_WAIT_S = 25;

/** Seconds the endpoint asks to wait when it refused only for its rate limit, else null. */
export function rateLimitWait(error: unknown): number | null {
  if (!(error instanceof RemoteRefusal)) return null;
  const asked = /\brate limited\b.*\bretry after (\d{1,4}) s\b/s.exec(error.message);
  return asked ? Number(asked[1]) : null;
}

export interface RemoteOptions {
  url: string;
  /** "user:password" for an endpoint behind HTTP Basic auth (ERGODEX_MCP_AUTH); the hosted endpoint needs none. */
  auth?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** In place of the clock, for a test. */
  sleep?: (ms: number) => Promise<void>;
  /** Told of each wait for the endpoint's rate limit. */
  onWait?: (tool: string, seconds: number) => void;
}

export function createRemote(options: RemoteOptions): Remote {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let id = 0;
  let listed: RemoteTool[] | null = null;
  async function rpc(method: string, params: unknown): Promise<any> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (options.auth) headers.authorization = `Basic ${Buffer.from(options.auth).toString("base64")}`;
    const response = await fetchImpl(options.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 45_000),
    });
    if (response.status === 429) throw new RemoteRefusal(`rate limited; retry after ${response.headers.get("retry-after") ?? "60"} s`);
    if (response.status === 401) throw new Error("the endpoint asks for a password: set ERGODEX_MCP_AUTH");
    const text = await response.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`the endpoint did not answer JSON (HTTP ${response.status})`);
    }
    if (body?.error) throw new Error(`remote: ${String(body.error.message ?? "error").slice(0, 200)}`);
    return body?.result;
  }
  async function ask(name: string, args: Record<string, unknown>): Promise<any> {
    const result = await rpc("tools/call", { name, arguments: args });
    const text = String(result?.content?.[0]?.text ?? "");
    if (result?.isError) throw new RemoteRefusal(text || "the tool refused");
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("the tool's answer is not JSON");
    }
  }
  return {
    async tools() {
      listed ??= ((await rpc("tools/list", {}))?.tools ?? []) as RemoteTool[];
      return listed;
    },
    async call(name, args) {
      try {
        return await ask(name, args);
      } catch (error) {
        // A refusal for the rate limit did nothing: a short one is waited out once and asked again. Never for a
        // signed transaction: whether that one goes out late is for the caller to see.
        const seconds = name === "submit_signed_tx" ? null : rateLimitWait(error);
        if (seconds == null || seconds > MAX_WAIT_S) throw error;
        options.onWait?.(name, seconds);
        await sleep((seconds + 1) * 1000);
        return ask(name, args);
      }
    },
  };
}
