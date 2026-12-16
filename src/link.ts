/**
 * The optional link to the owner's Telegram chat. OFF by default: nothing here runs unless
 * ERGODEX_AGENT_LINK names a directory. It works only on a machine that also runs a Telegram bot which
 * reads and writes that directory (the ErgoDEX one does); the two are separate services under two OS
 * users, and they talk through two directories of ERGODEX_AGENT_LINK and nothing else:
 *
 *   events/    this agent writes, the Telegram bot reads and removes: one JSON file per thing the owner
 *              should know (an action asked for and how it ended, the stop going on or off), and
 *              `offer.json`, the one-time code of `ergodex-agent-wallet telegram link`, as a hash;
 *   control/   the Telegram bot writes, this agent reads: `STOP` (the owner's /stop, config.ts
 *              stopState) and `link.json` (which offer was taken, for the terminal to say so).
 *
 * No port, no socket and no shared secret: who may write where is the directories' mode, set at
 * install: each one closed to everybody but the two users. A file is written whole under a dot name
 * and renamed, so the reader never sees half of one.
 *
 * Nothing here can sign, raise a limit or take the stop away. Telling the owner is best effort: a
 * full or missing directory is logged and the action goes on; the stop is the opposite, a `control`
 * that cannot be read stops the agent (config.ts).
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopState, type AgentConfig, type StopState } from "./config.ts";

export const LINK = {
  /** Event files waiting to be read before new ones are dropped (the reader is down or not installed). */
  spoolMax: 500,
  /** One event file at most. */
  eventBytes: 16 * 1024,
  /** A link code lives this long. */
  offerMs: 10 * 60_000,
  /** How often a running agent looks at the stop (it is also read before every action and signature). */
  watchMs: 2_000,
} as const;

/** Letters and digits that cannot be taken for one another (no I, O, 0, 1): 32 of them, 5 bits each. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 10;

export const linkPaths = (dir: string) => ({
  events: join(dir, "events"),
  control: join(dir, "control"),
  offer: join(dir, "events", "offer.json"),
  bound: join(dir, "control", "link.json"),
});

/** One asset of a transaction's preview: what leaves or arrives. */
export interface EventRow {
  asset: string;
  raw: string;
  decimals: number | null;
}

/** A transaction this agent signed inside one action. */
export interface SignedTx {
  txId: string;
  /** false: signed, but no relay took it (the day still counts it). */
  sent: boolean;
  via: "ergodex" | "ergoscan" | null;
  kind: string;
  /** nanoERG it takes out of the wallet, tokens valued in ERG. */
  valueErg: string;
  gives: EventRow[];
  gets: EventRow[];
}

export type ActionOutcome = "sent" | "unsent" | "dry-run" | "unsigned" | "ergopay" | "refused" | "rejected" | "failed";

export type EventBody =
  | {
      type: "action";
      mode: "dry-run" | "live";
      tool: string;
      /** What the agent asked for: the tool's own arguments, short values only. */
      asked: Record<string, string | number | boolean>;
      outcome: ActionOutcome;
      /** Why not, in the refusal's own words. */
      reason?: string;
      txs: SignedTx[];
      /** A checked transaction that was not signed (dry run, no signer): what it would move. */
      gives?: EventRow[];
      gets?: EventRow[];
      valueErg?: string;
      /** The owner's limits in nanoERG and what the last 24 hours used; null when the ledger cannot be read. */
      limits: { perTx: string; perDay: string; txPerDay: number };
      day: { erg: string; tx: number } | null;
    }
  | { type: "state"; stopped: boolean; by: StopState["by"]; mode: "dry-run" | "live"; start: boolean }
  | { type: "unlink" };

export interface EmitOptions {
  redact?: (text: string) => string;
  log?: (line: Record<string, unknown>) => void;
  now?: () => number;
}

/** A spool directory as it must be: a real directory nobody but its two users can enter. */
export function dirProblem(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return `${path} is not a directory`;
    if ((stat.mode & 0o007) !== 0) return `${path} is open to other users (mode ${(stat.mode & 0o777).toString(8)}); it must be 0770`;
    return null;
  } catch (error) {
    return `${path} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
}

/** Writes `text` as `dir/name` in one step; readable by the directory's group and nobody outside it. */
function writeWhole(dir: string, name: string, text: string): void {
  const tmp = join(dir, `.${name}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o644, flag: "wx" });
    // The service's umask is 077: the mode is set again, or the reader could not read the file.
    chmodSync(tmp, 0o644);
    renameSync(tmp, join(dir, name));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item, redact)]));
  return value;
}

const EVENT_NAME = /^\d{15}-\d+-\d{4}\.json$/;
let sequence = 0;
let dropped = 0;

/**
 * One event for the owner's chat. Never throws and never waits: true when the file is in `events`. Events that
 * found the directory full are counted, and the next one that fits says how many were lost.
 */
export function emitEvent(config: AgentConfig, body: EventBody, options: EmitOptions = {}): boolean {
  if (!config.linkDir) return false;
  try {
    const { events } = linkPaths(config.linkDir);
    const problem = dirProblem(events);
    if (problem) throw new Error(problem);
    const waiting = readdirSync(events).filter((name) => EVENT_NAME.test(name)).length;
    if (waiting >= LINK.spoolMax) {
      dropped += 1;
      options.log?.({ type: "agent_link_full", waiting, dropped });
      return false;
    }
    const at = (options.now ?? Date.now)();
    sequence = (sequence + 1) % 10_000;
    const id = `${String(at).padStart(15, "0")}-${process.pid}-${String(sequence).padStart(4, "0")}`;
    const event = { v: 1, id, at: new Date(at).toISOString(), wallet: config.address, ...body, ...(dropped > 0 ? { dropped } : {}) };
    const text = JSON.stringify(options.redact ? redactDeep(event, options.redact) : event);
    if (Buffer.byteLength(text, "utf8") > LINK.eventBytes) throw new Error("the event is too large");
    writeWhole(events, `${id}.json`, text);
    dropped = 0;
    return true;
  } catch (error) {
    options.log?.({ type: "agent_link_failed", error: error instanceof Error ? error.message.slice(0, 160) : "error" });
    return false;
  }
}

/* ---------------- The stop, told to the owner ---------------- */

/**
 * A running agent says when it starts and whenever the stop goes on or off, whoever set it
 * (Telegram, the terminal, a file made by hand): the owner's /stop gets its answer from the agent
 * itself, not from the other side's word that it wrote a file. Looking is also what moves a Telegram stop
 * into the agent's own STOP file (config.ts stopState).
 */
export function watchStop(config: AgentConfig, notify: ((body: EventBody) => void) | undefined, everyMs: number = LINK.watchMs): { check(): StopState; end(): void } {
  let last: StopState | null = null;
  const check = () => {
    const now = stopState(config);
    if (!last || last.stopped !== now.stopped || last.by !== now.by) notify?.({ type: "state", stopped: now.stopped, by: now.by, mode: config.mode, start: last === null });
    last = now;
    return now;
  };
  check();
  const timer = setInterval(() => {
    try {
      check();
    } catch {}
  }, everyMs);
  timer.unref();
  return { check, end: () => clearInterval(timer) };
}

/* ---------------- Binding a chat: the one-time code ---------------- */

export const codeHash = (wallet: string, code: string) => createHash("sha256").update(`ergodex-agent-link/v1|${wallet}|${code}`, "utf8").digest("hex");

export interface LinkOffer {
  v: 1;
  /** Names the offer in the answer (`control/link.json`); not a secret. */
  id: string;
  wallet: string;
  /** SHA-256 of the wallet and the code: the code itself is only on the owner's screen. */
  hash: string;
  expiresAt: number;
  /** Whether the agent is stopped as the code is made: the chat starts with the truth. */
  stopped: boolean;
  /**
   * Who made it: the owner at the wallet's terminal, or the agent's own tool link_telegram (whoever holds
   * the agent's token, the AI included). A terminal's code may move the agent from one chat to another;
   * a tool's code links only an agent that no other chat holds, so the AI cannot take the owner's stop away.
   */
  via: "terminal" | "mcp";
}

/**
 * A new link code (`ergodex-agent-wallet telegram link`, or the tool link_telegram): 10 characters of
 * 32, 50 bits, good for ten minutes and for one chat. Only its hash leaves this process; a new offer
 * replaces the one before.
 */
export function createOffer(config: AgentConfig, now: number = Date.now(), via: LinkOffer["via"] = "terminal"): { code: string; offer: LinkOffer } {
  if (!config.linkDir) throw new Error("no Telegram link directory: set ERGODEX_AGENT_LINK");
  const { events } = linkPaths(config.linkDir);
  const problem = dirProblem(events);
  if (problem) throw new Error(problem);
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  const offer: LinkOffer = { v: 1, id: randomBytes(8).toString("hex"), wallet: config.address, hash: codeHash(config.address, code), expiresAt: now + LINK.offerMs, stopped: stopState(config).stopped, via };
  writeWhole(events, "offer.json", JSON.stringify(offer));
  return { code, offer };
}

/** The answer to an offer, when it was taken: the chat's id by its last four digits. */
export function offerTaken(config: AgentConfig, offerId: string): { chat: string; at: string } | null {
  if (!config.linkDir) return null;
  try {
    const body = JSON.parse(readFileSync(linkPaths(config.linkDir).bound, "utf8")) as { offer?: unknown; chat?: unknown; at?: unknown };
    return body.offer === offerId && typeof body.chat === "string" ? { chat: body.chat.slice(0, 12), at: String(body.at ?? "").slice(0, 30) } : null;
  } catch {
    return null;
  }
}

/** Takes the offer back (the code no longer works). */
export function dropOffer(config: AgentConfig): void {
  if (config.linkDir) rmSync(linkPaths(config.linkDir).offer, { force: true });
}
