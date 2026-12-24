/**
 * The local MCP server's logic, apart from its transport (stdio.ts): the tools an agent sees and what a
 * call does. Read tools of the remote endpoint (get_*, find_*, list_*) pass through as they are; nothing
 * else of it is offered, the remote build_* tools and submit_signed_tx least of all: the only way to a
 * signature is an action of actions.ts, which checks the transaction and the owner's limits first.
 */
import { homedir } from "node:os";
import { ACTION_TOOLS, PolicyRefusal, type ActionContext, type ActionTool } from "./actions.ts";
import { ergToNano } from "./config.ts";
import { VERSION } from "./defaults.ts";
import type { ActionOutcome, EventRow, SignedTx } from "./link.ts";
import { RemoteRefusal, type RemoteTool } from "./remote.ts";

export const LOCAL_SERVER = { name: "ergodex-agent-wallet", title: "ErgoDEX agent wallet", version: VERSION } as const;
/** The handshake revisions, newest first: a client that asks for another gets the first (as the remote endpoint does). */
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** The Telegram link is optional and off by default (link.ts): its tool and its sentence are offered only when the owner set it up. */
const LINK_TOOLS: ReadonlySet<string> = new Set(["link_telegram"]);
const linked = (ctx: ActionContext) => Boolean(ctx.config.linkDir);
const LINK_INSTRUCTION = " link_telegram gives the owner a one-tap link to get this agent's messages and its Stop button in Telegram.";

export const instructions = (ctx: ActionContext) => [
  "ErgoDEX on Ergo mainnet with a wallet. Read tools (get_*, find_*, list_*) come from ErgoDEX's API; wallet_balance, wallet_ledger and v3_positions read the wallet itself. Actions (swap, limit_order, cancel_order, dca_plan, stop_order, protected_buy, smart_order, lithos_order, lithos_twap, lithos_limit_order, pool_create, v3_position, v3_collect, v3_adjust, v3_close, pool_deposit, pool_redeem) use the wallet.",
  `Every action is built remotely, then checked on this machine against the request and the owner's limits before anything is signed; in dry-run mode nothing is signed at all. Call agent_status first: it shows the wallet, the mode, the limits and what is left of them today.${linked(ctx) ? LINK_INSTRUCTION : ""} No tool changes a limit and no tool pays an address of your choosing. A refusal names its reason; do not retry it unchanged.`,
  "Amounts are raw integers as strings (human amount x 10^decimals; ERG has 9). Trade by token id, never by ticker alone. To buy with a stop, protected_buy does both in one transaction; swap and then stop_order leaves a gap between the two.",
].join(" ");

/**
 * Remote tools an agent may call directly: the ones that only read, by the names the endpoint gives its
 * read tools. A list of what is let through, not of what is hidden: a tool the endpoint adds later under
 * another name (a build, a relay, anything that writes) is not offered until it is named here.
 */
const READ_TOOL = /^(?:get|find|list)_[a-z0-9_]+$/;
export function passThrough(tool: RemoteTool): boolean {
  return typeof tool.name === "string" && READ_TOOL.test(tool.name);
}

/**
 * A read tool that asks for the wallet's address takes this wallet's own when the call names none: the server has
 * one wallet, and an agent should not have to repeat it (2026-12-24). Another address may still be read.
 */
const needsAddress = (tool: RemoteTool): string[] | null => {
  const required = tool.inputSchema?.required;
  return Array.isArray(required) && required.includes("address") ? required.filter((name) => name !== "address") : null;
};

function ownAddress(tool: RemoteTool): RemoteTool {
  const required = needsAddress(tool);
  if (!required) return tool;
  const { required: _all, ...schema } = tool.inputSchema as Record<string, unknown>;
  return { ...tool, description: `${tool.description ?? ""} Without \`address\` it reads this wallet.`.trim(), inputSchema: { ...schema, ...(required.length ? { required } : {}) } };
}

function withOwnAddress(ctx: ActionContext, tool: RemoteTool, args: Record<string, unknown>): Record<string, unknown> {
  if (!needsAddress(tool) || (args.address != null && args.address !== "")) return args;
  const properties = tool.inputSchema?.properties as Record<string, unknown> | undefined;
  const others = ctx.config.addresses.length > 0 && args.addresses == null && properties != null && "addresses" in properties;
  return { ...args, address: ctx.config.address, ...(others ? { addresses: ctx.config.addresses } : {}) };
}

/**
 * A text for the model without this machine's file paths: where the wallet, its password or its state
 * live is the owner's business, and an error of the file system names them. `known`: directories
 * taken out whatever they look like (spaces included); beyond them anything shaped like a local path
 * (two segments or more, absolute or from ~ or a dot). Addresses of the network keep their paths.
 */
const LOCAL_PATH = /(?<![\w:/.~@-])(?:~|\.{1,2})?(?:\/[^\s/"'`()<>,;:*?|]+){2,}\/?/g;
export function withoutPaths(text: string, known: readonly (string | null | undefined)[] = []): string {
  let out = text;
  const dirs = [...new Set(known.filter((dir): dir is string => typeof dir === "string" && dir.length > 1))].sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    for (let at = out.indexOf(dir); at >= 0; at = out.indexOf(dir, at)) {
      // Inside a longer word or an address of the network it is not this directory.
      if (at > 0 && /[\w:/.~@-]/.test(out[at - 1])) {
        at += 1;
        continue;
      }
      const rest = /^[^\s"'`()<>,;:*?|]*/.exec(out.slice(at + dir.length)) as RegExpExecArray;
      out = `${out.slice(0, at)}<path>${out.slice(at + dir.length + rest[0].length)}`;
      at += "<path>".length;
    }
  }
  return out.replace(LOCAL_PATH, "<path>");
}

/** An error's text as the model may read it: the signer's secrets out (redact), this machine's paths out, cut short. */
export function errorText(ctx: ActionContext, error: unknown, fallback: string, max = 200): string {
  const text = error instanceof Error ? error.message : fallback;
  const clean = ctx.redact ? ctx.redact(text) : text;
  return withoutPaths(clean, [ctx.config.stateDir, ctx.config.walletDir, ctx.config.linkDir, homedir()]).slice(0, max);
}

export async function listTools(ctx: ActionContext): Promise<unknown[]> {
  const remote = (await ctx.remote.tools()).filter(passThrough);
  const local = ACTION_TOOLS.filter((tool) => !LINK_TOOLS.has(tool.name) || linked(ctx)).map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, readOnlyHint: tool.kind === "status" && !tool.writes, destructiveHint: tool.kind !== "status", openWorldHint: true },
  }));
  return [...local, ...remote.filter((tool) => !ACTION_TOOLS.some((mine) => mine.name === tool.name)).map(ownAddress)];
}

/** A tool's answer as MCP content. A refusal (the owner's limits, the check, the remote tool) is an answer with isError. */
export async function callTool(ctx: ActionContext, name: string, args: Record<string, unknown>): Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> {
  // Every answer passes the signer's redaction (the key signer: its password, anything like a phrase).
  const clean = (text: string) => (ctx.redact ? ctx.redact(text) : text);
  const answer = (value: unknown, isError = false) => ({ content: [{ type: "text" as const, text: clean(typeof value === "string" ? value : JSON.stringify(value)) }], isError });
  try {
    const action = ACTION_TOOLS.find((tool) => tool.name === name);
    if (action) return answer(await (action.kind === "status" || !ctx.notify ? action.run(args, ctx) : told(ctx, action, args)));
    const remote = (await ctx.remote.tools()).find((tool) => tool.name === name);
    if (!remote || !passThrough(remote)) return answer(`unknown tool: ${name.slice(0, 60)}`, true);
    return answer(await ctx.remote.call(name, withOwnAddress(ctx, remote, args)));
  } catch (error) {
    // A refusal's own words, whole; any other error cut short. Neither names a file of this machine.
    if (error instanceof PolicyRefusal || error instanceof RemoteRefusal) return answer(errorText(ctx, error, "refused", 2_000), true);
    ctx.log?.({ type: "agent_error", tool: name, error: error instanceof Error ? error.message.slice(0, 200) : "error" });
    return answer(error instanceof Error ? `failed: ${errorText(ctx, error, "failed")}` : "failed", true);
  }
}

/* ---------------- The owner's Telegram chat (link.ts, optional) ---------------- */

const ROW_LIMIT = 8;
const rowsOf = (value: unknown): EventRow[] =>
  (Array.isArray(value) ? value : []).slice(0, ROW_LIMIT).flatMap((row: { asset?: unknown; raw?: unknown; decimals?: unknown }) =>
    typeof row?.asset === "string" && /^\d+$/.test(String(row.raw)) ? [{ asset: row.asset, raw: String(row.raw), decimals: Number.isInteger(row.decimals) ? (row.decimals as number) : null }] : []);

/** "1.002" ERG of an action's answer as nanoERG, when it reads as one. */
function nanoOf(text: unknown): { valueErg?: string } {
  try {
    return typeof text === "string" ? { valueErg: ergToNano(text, "value").toString() } : {};
  } catch {
    return {};
  }
}

/** What the agent asked for, as the tool's own schema names it: short strings, numbers and flags only. */
export function askedOf(tool: ActionTool, args: Record<string, unknown>): Record<string, string | number | boolean> {
  const known = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
  const asked: Record<string, string | number | boolean> = {};
  for (const key of known) {
    const value = args[key];
    if (typeof value === "string") asked[key] = value.trim().slice(0, 80);
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) asked[key] = value;
  }
  return asked;
}

/**
 * One action, told to the owner whatever its end: what was asked, the refusal in its own words or the
 * transactions signed, and what is left of the day. One event per tool call; the answer to the agent
 * is the same with or without it.
 */
async function told(ctx: ActionContext, action: ActionTool, args: Record<string, unknown>): Promise<unknown> {
  const txs: SignedTx[] = [];
  const report = (outcome: ActionOutcome, more: { reason?: string; result?: Record<string, unknown> } = {}) => {
    try {
      let day: { erg: string; tx: number } | null = null;
      try {
        const spent = ctx.ledger.spent();
        day = { erg: spent.erg.toString(), tx: spent.count };
      } catch {}
      const unsignedPreview = outcome === "dry-run" || outcome === "unsigned" ? (more.result?.preview as { walletGives?: unknown; walletGets?: unknown } | undefined) : undefined;
      ctx.notify?.({
        type: "action",
        mode: ctx.config.mode,
        tool: action.name,
        asked: askedOf(action, args),
        outcome,
        ...(more.reason ? { reason: more.reason.slice(0, 400) } : {}),
        txs: txs.slice(0, 4),
        ...(unsignedPreview ? { gives: rowsOf(unsignedPreview.walletGives), gets: rowsOf(unsignedPreview.walletGets), ...nanoOf(more.result?.valueErg) } : {}),
        limits: { perTx: ctx.config.maxErgPerTx.toString(), perDay: ctx.config.maxErgPerDay.toString(), txPerDay: ctx.config.maxTxPerDay },
        day,
      });
    } catch {}
  };
  try {
    const result = (await action.run(args, { ...ctx, onSigned: (tx) => txs.push(tx) })) as Record<string, unknown>;
    const status = String(result?.status ?? "");
    report(status === "sent" || status === "dry-run" || status === "unsigned" || status === "ergopay" ? status : "failed", { result });
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "failed";
    // A transaction that was signed and found no relay ends the call with an error: say which it is.
    report(txs.some((tx) => !tx.sent) ? "unsent" : error instanceof PolicyRefusal ? "refused" : error instanceof RemoteRefusal ? "rejected" : "failed", { reason });
    throw error;
  }
}

/** One JSON-RPC message; null when there is nothing to answer (a notification). */
export async function handleMessage(ctx: ActionContext, message: unknown): Promise<unknown | null> {
  const request = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
  if (!request || typeof request !== "object" || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "not a JSON-RPC request" } };
  }
  if (typeof request.id !== "string" && typeof request.id !== "number") return null;
  const params = request.params && typeof request.params === "object" ? (request.params as Record<string, unknown>) : {};
  const result = (value: unknown) => ({ jsonrpc: "2.0", id: request.id, result: value });
  switch (request.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return result({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: LOCAL_SERVER, instructions: instructions(ctx) });
    }
    case "ping":
      return result({});
    case "tools/list":
      try {
        return result({ tools: await listTools(ctx) });
      } catch (error) {
        return { jsonrpc: "2.0", id: request.id, error: { code: -32000, message: `the remote endpoint is not reachable: ${errorText(ctx, error, "error", 160)}` } };
      }
    case "tools/call": {
      const args = params.arguments == null ? {} : params.arguments;
      if (typeof params.name !== "string" || typeof args !== "object" || Array.isArray(args)) return { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "name and arguments" } };
      return result(await callTool(ctx, params.name, args as Record<string, unknown>));
    }
    default:
      return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `method not found: ${request.method.slice(0, 60)}` } };
  }
}
