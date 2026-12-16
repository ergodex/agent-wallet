/**
 * The local MCP server over stdio (one JSON-RPC message per line), for an AI app that runs on the
 * wallet owner's own machine. The app starts it as a command:
 *
 *   ergodex-agent-wallet stdio
 *
 * with the environment of config.ts: ERGODEX_AGENT_WALLET (the wallet directory, when it is not the
 * default one), ERGODEX_AGENT_MODE=live and the password file to let the key sign (wallet/store.ts).
 * For an app on another machine, or one that only takes a URL: `ergodex-agent-wallet serve-http`.
 */
import { createInterface } from "node:readline";
import { createContext } from "./context.ts";
import { watchStop } from "./link.ts";
import { handleMessage } from "./server.ts";

export function runStdio(): void {
  let ctx: ReturnType<typeof createContext>;
  try {
    ctx = createContext();
  } catch (error) {
    process.stderr.write(`ergodex-agent-wallet: ${error instanceof Error ? error.message : "bad configuration"}\n`);
    process.exit(2);
  }

  // The owner's Telegram chat hears when the stop goes on or off (link.ts); nothing without ERGODEX_AGENT_LINK.
  if (ctx.config.linkDir) watchStop(ctx.config, ctx.notify);

  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  // One call at a time: two actions never race each other for the same boxes or the same daily room.
  let queue: Promise<void> = Promise.resolve();
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    queue = queue.then(async () => {
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        return;
      }
      const answer = await handleMessage(ctx, message).catch((error: unknown) => ({ jsonrpc: "2.0", id: (message as { id?: unknown })?.id ?? null, error: { code: -32603, message: ctx.redact ? ctx.redact(error instanceof Error ? error.message.slice(0, 200) : "internal error") : "internal error" } }));
      if (answer) send(answer);
    });
  }).on("close", () => void queue.then(() => process.exit(0)));
}
