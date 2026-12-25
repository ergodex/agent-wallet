/** The pieces an action needs, from the environment: the remote endpoint, the ledger and the owner's signer. */
import type { ActionContext } from "./actions.ts";
import { readConfig, type AgentConfig } from "./config.ts";
import { History, Ledger } from "./ledger.ts";
import { emitEvent, type EventBody } from "./link.ts";
import { createRemote, type Remote } from "./remote.ts";
import { nodeSign } from "./signer.ts";
import { createErgoScan, type ErgoScan } from "./wallet/ergoscan.ts";
import { createKeySigner, type Prepared } from "./wallet/keysigner.ts";

/** What a test (or an embedding program) puts in place of the network and the clock. */
export interface ContextParts {
  remote?: Remote;
  scan?: ErgoScan | null;
  now?: () => number;
  write?: (line: Record<string, unknown>) => void;
  /** In place of the link directory's event files (link.ts). */
  notify?: (body: EventBody) => void;
}

export function createContext(env: Record<string, string | undefined> = process.env, config: AgentConfig = readConfig(env), parts: ContextParts = {}): ActionContext {
  const remote = parts.remote ?? createRemote({ url: config.mcpUrl, auth: config.mcpAuth, onWait: (tool, seconds) => write({ type: "remote_wait", tool, seconds }) });
  const scan = parts.scan !== undefined ? parts.scan : config.ergoscanUrl ? createErgoScan({ base: config.ergoscanUrl }) : null;
  // stdout belongs to the protocol: the log goes to stderr.
  const write = parts.write ?? ((line: Record<string, unknown>) => void process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`));
  if (config.signer === "key") {
    const key = createKeySigner(config, env, remote, scan, { now: parts.now, log: (line) => write(JSON.parse(key.redact(JSON.stringify(line))) as Record<string, unknown>) });
    return {
      config,
      remote,
      scan,
      ledger: new Ledger(config.stateDir),
      history: new History(config.stateDir),
      prepare: (unsigned) => key.prepare(unsigned),
      sign: (unsigned, prepared, more) => {
        if (!prepared) throw new Error("the key signer signs only a prepared transaction");
        // A LithosDex V2 cancel comes with its reduced form: the key signs that (keysigner.ts signReduced).
        return more?.reduced != null ? key.signReduced(unsigned, more.reduced, prepared as Prepared) : key.sign(unsigned, prepared as Prepared, more?.ownInputs);
      },
      redact: (text) => key.redact(text),
      log: (line) => write(JSON.parse(key.redact(JSON.stringify(line))) as Record<string, unknown>),
      // The owner's Telegram chat (link.ts): every text passes the same redaction as an answer does.
      notify: parts.notify ?? (config.linkDir ? (body) => void emitEvent(config, body, { redact: (text) => key.redact(text), log: write, now: parts.now }) : undefined),
    };
  }
  return {
    config,
    remote,
    scan,
    ledger: new Ledger(config.stateDir),
    history: new History(config.stateDir),
    sign: (unsigned) => {
      if (config.signer !== "node" || !config.nodeUrl || !config.nodeApiKey) throw new Error("no signer is configured");
      return nodeSign({ nodeUrl: config.nodeUrl, apiKey: config.nodeApiKey }, unsigned);
    },
    log: write,
    notify: parts.notify ?? (config.linkDir ? (body) => void emitEvent(config, body, { log: write, now: parts.now }) : undefined),
  };
}
