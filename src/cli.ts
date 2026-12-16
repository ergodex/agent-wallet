#!/usr/bin/env node
/**
 * The command: the owner's side of the wallet (create, limits, export, sweep, stop) and the two ways an
 * AI app reaches it (stdio, serve-http). The same tools from a shell, for scripts and for trying things
 * by hand: `tools` and `call`.
 *
 *   ergodex-agent-wallet wallet create [--owner ADDRESS] [policy flags]  a new key; prints only its address
 *   ergodex-agent-wallet wallet import [policy flags]   a recovery phrase typed at the terminal, never argv
 *   ergodex-agent-wallet wallet export                  the recovery phrase, on the terminal only, after a typed confirmation
 *   ergodex-agent-wallet wallet address                 the address
 *   ergodex-agent-wallet wallet policy                  the limits, the fingerprint, whether the keystore seals them
 *   ergodex-agent-wallet wallet policy-set [flags]      the owner changes limits at the terminal (password, typed fingerprint)
 *   ergodex-agent-wallet wallet check                   file modes, the password, the seal
 *   ergodex-agent-wallet wallet sweep                   everything back to the owner address of the policy (terminal only)
 *
 *   ergodex-agent-wallet stdio                    the MCP server over stdio (stdio.ts)
 *   ergodex-agent-wallet serve-http [--port 4620] the MCP server over HTTP on 127.0.0.1, bearer token (http.ts)
 *   ergodex-agent-wallet tools                    the tools and what each takes
 *   ergodex-agent-wallet call <tool> '<json args>'  one call; the answer as JSON
 *   ergodex-agent-wallet policy                   the owner's limits and their fingerprint
 *   ergodex-agent-wallet stop | resume            the emergency stop: every action refused while it is on;
 *                                                 resume asks the owner at a terminal
 *   ergodex-agent-wallet telegram link | unlink   the optional Telegram link (link.ts): link prints a
 *                                                 one-time code, at a terminal only
 *   ergodex-agent-wallet approve                  the owner approves limits set in the environment (node signer)
 *
 * Every wallet command takes --dir, the wallet directory (default: ERGODEX_AGENT_WALLET, else
 * ~/.ergodex-agent-wallet). Policy flags: --owner ADDRESS (sweep target, only at creation)
 * --max-erg-per-tx 1 --max-erg-per-day 5 --max-tx-per-day 20 --max-slippage-bps 100
 * --max-price-impact-bps 300 --max-dca-cap-bps 2500 --actions swap,limit,... --tokens <id>:<decimals>,...
 * --verified yes|no --pools <id>,... --unchecked-venues refuse|allow --ergopay yes|no --endpoint URL
 * --ergoscan URL
 *
 * Dry run unless ERGODEX_AGENT_MODE=live (config.ts). The keystore password is read from a private file
 * or the systemd credential, else typed at the terminal; never from an environment variable.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { approvalFile, policyApproved, policyHash, publicConfig, readConfig, stopFile, stopRequestFile, stopState } from "./config.ts";
import { createContext } from "./context.ts";
import { VERSION, walletDirOf } from "./defaults.ts";
import { loadHttpToken, startHttp } from "./http.ts";
import { CODE_LENGTH, createOffer, dropOffer, emitEvent, LINK, offerTaken, watchStop } from "./link.ts";
import { createRemote } from "./remote.ts";
import { callTool, listTools } from "./server.ts";
import { runStdio } from "./stdio.ts";
import { entropyToWords, wordsToEntropy } from "./wallet/bip39.ts";
import { createErgoScan } from "./wallet/ergoscan.ts";
import { assertSealed, checkPolicy, createWallet, credentialPassword, loadPassword, openWallet, passwordConfigured, policyFingerprint, resealPolicy, unseal, WalletError, type WalletPolicy } from "./wallet/store.ts";
import { executeSweep, prepareSweep } from "./wallet/sweep.ts";
import { ask, askHidden, askNewPassword, requireTty } from "./wallet/tty.ts";

const POLICY_FLAGS = ["owner", "endpoint", "ergoscan", "max-erg-per-tx", "max-erg-per-day", "max-tx-per-day", "max-slippage-bps", "max-price-impact-bps", "max-dca-cap-bps", "actions", "tokens", "verified", "pools", "unchecked-venues", "ergopay"];

/** `--name value` pairs; anything else (a positional word, an unknown flag) is refused. */
function flags(argv: string[], known: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const name = /^--([a-z-]+)$/.exec(argv[i])?.[1];
    if (!name) throw new WalletError(`unexpected argument at position ${i + 1}: a recovery phrase or password is never read from the command line`);
    if (!known.includes(name)) throw new WalletError(`unknown option --${name}`);
    if (i + 1 >= argv.length) throw new WalletError(`--${name} needs a value`);
    out.set(name, argv[i + 1]);
    i += 1;
  }
  return out;
}

const whole = (text: string, name: string) => {
  if (!/^\d+$/.test(text)) throw new WalletError(`--${name} must be a whole number`);
  return Number(text);
};

function policyChange(given: Map<string, string>): Partial<WalletPolicy> {
  const change: Partial<WalletPolicy> = {};
  const value = (name: string) => given.get(name);
  if (value("owner") != null) change.owner = value("owner") as string;
  if (value("endpoint") != null) change.endpoint = value("endpoint") as string;
  if (value("ergoscan") != null) change.ergoscan = value("ergoscan") as string;
  if (value("max-erg-per-tx") != null) change.maxErgPerTx = value("max-erg-per-tx") as string;
  if (value("max-erg-per-day") != null) change.maxErgPerDay = value("max-erg-per-day") as string;
  if (value("max-tx-per-day") != null) change.maxTxPerDay = whole(value("max-tx-per-day") as string, "max-tx-per-day");
  if (value("max-slippage-bps") != null) change.maxSlippageBps = whole(value("max-slippage-bps") as string, "max-slippage-bps");
  if (value("max-price-impact-bps") != null) change.maxPriceImpactBps = whole(value("max-price-impact-bps") as string, "max-price-impact-bps");
  if (value("max-dca-cap-bps") != null) change.maxDcaCapBps = whole(value("max-dca-cap-bps") as string, "max-dca-cap-bps");
  if (value("actions") != null) change.actions = (value("actions") as string).split(",").map((item) => item.trim()).filter(Boolean) as WalletPolicy["actions"];
  if (value("pools") != null) change.pools = (value("pools") as string).split(",").map((item) => item.trim()).filter(Boolean);
  if (value("unchecked-venues") != null) change.uncheckedVenues = value("unchecked-venues") as WalletPolicy["uncheckedVenues"];
  if (value("ergopay") != null) {
    // ErgoPay links for a person to sign in their own wallet, outside these limits: off unless the owner says yes.
    if (value("ergopay") !== "yes" && value("ergopay") !== "no") throw new WalletError("--ergopay must be yes or no");
    change.ergopay = value("ergopay") === "yes";
  }
  if (value("tokens") != null || value("verified") != null) {
    const extra = (value("tokens") ?? "").split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
      const match = /^([0-9a-f]{64}):(\d{1,2})$/.exec(item);
      if (!match) throw new WalletError("--tokens entries must be <64-hex token id>:<decimals>");
      return { id: match[1], decimals: Number(match[2]) };
    });
    const verified = value("verified");
    if (verified != null && verified !== "yes" && verified !== "no") throw new WalletError("--verified must be yes or no");
    change.tokens = { verified: verified !== "no", extra };
  }
  return change;
}

const USAGE = `usage: ergodex-agent-wallet <command>

  wallet create [--owner ADDRESS] [limits]   a new wallet; prints only its address
  wallet import [limits]                     a recovery phrase typed at the terminal
  wallet export                              the 24 words, on the terminal only
  wallet address | policy | check            the address, the limits, the files and the seal
  wallet policy-set [limits]                 change limits (terminal, password, typed fingerprint)
  wallet sweep                               everything back to the owner address (terminal only)
  stdio                                      the MCP server over stdio, for an app on this machine
  serve-http [--port 4620]                   the MCP server over HTTP on 127.0.0.1, bearer token
  tools | call <tool> '<json args>'          the same tools from a shell
  policy                                     the limits as the agent sees them
  stop | resume                              the emergency stop; resume asks at a terminal
  telegram link | unlink                     the optional Telegram link (off unless ERGODEX_AGENT_LINK is set)
  approve                                    approve env limits (node signer only)
  version | help

Every wallet command takes --dir <wallet directory>; the default is ERGODEX_AGENT_WALLET, else
~/.ergodex-agent-wallet. Limits: --max-erg-per-tx 1 --max-erg-per-day 5 --max-tx-per-day 20
--max-slippage-bps 100 --max-price-impact-bps 300 --max-dca-cap-bps 2500 --actions swap,limit,...
--tokens <id>:<decimals>,... --verified yes|no --pools <id>,... --unchecked-venues refuse|allow
--ergopay yes|no --endpoint URL --ergoscan URL. Dry run unless ERGODEX_AGENT_MODE=live.
`;

const out = (text: string) => process.stdout.write(`${text}\n`);
const note = (text: string) => process.stderr.write(`${text}\n`);

function dirOf(given: Map<string, string>): string {
  return given.get("dir") ?? walletDirOf(process.env);
}

async function wallet(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === "create" || sub === "import") {
    const given = flags(rest, ["dir", ...POLICY_FLAGS]);
    const dir = dirOf(given);
    const policy = policyChange(given);
    let entropy: Buffer | undefined;
    if (sub === "import") {
      requireTty("wallet import");
      entropy = wordsToEntropy(await askHidden("Recovery phrase (12 to 24 words on one line; not shown): "));
    }
    try {
      const password = process.stdin.isTTY && !process.env.ERGODEX_WALLET_PASSWORD_FILE ? await askNewPassword() : loadPassword(process.env);
      const made = createWallet(dir, { password, policy, entropy });
      note(`policy ${made.fingerprint} sealed in ${dir}/keystore.json: ${made.policy.maxErgPerTx} ERG per transaction, ${made.policy.maxErgPerDay} ERG and ${made.policy.maxTxPerDay} transactions per 24 h, slippage ${made.policy.maxSlippageBps} bps, impact ${made.policy.maxPriceImpactBps} bps, sweep to ${made.policy.owner ?? "nobody (no --owner)"}`);
      if (sub === "create") note("The recovery phrase is only in the encrypted keystore. Write it down with `ergodex-agent-wallet wallet export` at a terminal before you fund this address.");
      out(made.address);
    } finally {
      entropy?.fill(0);
    }
    return;
  }
  const given = flags(rest, sub === "policy-set" ? ["dir", ...POLICY_FLAGS.filter((name) => name !== "owner")] : ["dir"]);
  const dir = dirOf(given);
  if (sub === "address") {
    out(openWallet(dir).store.address);
  } else if (sub === "policy") {
    const opened = openWallet(dir);
    out(JSON.stringify({ fingerprint: opened.fingerprint, sealedInKeystore: opened.sealed, policy: opened.policy }, null, 1));
  } else if (sub === "check") {
    // The file or the credential when one is named; at a terminal without one, typed.
    const password = passwordConfigured(process.env) || !process.stdin.isTTY ? loadPassword(process.env) : await askHidden("Keystore password: ");
    const opened = assertSealed(dir, password);
    out(`ok: ${opened.store.address}, policy ${opened.fingerprint} sealed, files private`);
  } else if (sub === "export") {
    requireTty("wallet export", true);
    const opened = openWallet(dir);
    note(`This shows the recovery phrase of ${opened.store.address}. Anyone who sees it owns the wallet. Make sure nobody and no program records this screen.`);
    if ((await ask('Type EXPORT to show it: ')) !== "EXPORT") throw new WalletError("not exported");
    const entropy = unseal(opened.store, await askHidden("Keystore password: "));
    try {
      const words = entropyToWords(entropy);
      process.stdout.write(`${words.map((word, i) => `${String(i + 1).padStart(2)} ${word}`).join("\n")}\n`);
      words.fill("");
    } finally {
      entropy.fill(0);
    }
    note("Restore it in any Ergo wallet that follows EIP-3, as a 24-word wallet without a passphrase: the first address is this one. Clear the terminal's scrollback now.");
  } else if (sub === "policy-set") {
    requireTty("wallet policy-set");
    const opened = openWallet(dir);
    const change = policyChange(given);
    const next = { ...opened.policy, ...change };
    note(JSON.stringify({ now: opened.policy, next }, null, 1));
    const password = credentialPassword(process.env) ?? (await askHidden("Keystore password: "));
    const preview = resealPreview(next);
    if ((await ask(`Type the new policy fingerprint ${preview} to seal these limits: `)) !== preview) throw new WalletError("not changed: the fingerprint typed is not the new policy's");
    const sealed = resealPolicy(dir, password, change);
    out(`sealed: policy ${sealed.fingerprint}; restart the agent so it runs with it`);
  } else if (sub === "sweep") {
    requireTty("wallet sweep", true);
    const opened = openWallet(dir);
    if (!opened.sealed) throw new WalletError("the policy file is not the sealed one; the sweep address cannot be trusted");
    const scan = createErgoScan({ base: opened.policy.ergoscan });
    const remote = createRemote({ url: opened.policy.endpoint, auth: process.env.ERGODEX_MCP_AUTH || undefined });
    const deps = { remote, scan, log: (line: Record<string, unknown>) => note(JSON.stringify(line)) };
    const prepared = await prepareSweep(opened.policy, deps);
    const { plan } = prepared;
    note(`Sweep: ${plan.boxes} boxes, ${Number(plan.nanoErg) / 1e9} ERG (less the 0.002 ERG network fee) and ${plan.tokens} tokens to ${plan.to}.`);
    if ((await ask(`Type SWEEP ${plan.to.slice(-6)} to sign and send it: `)) !== `SWEEP ${plan.to.slice(-6)}`) throw new WalletError("not swept");
    const sent = await executeSweep(opened.store, credentialPassword(process.env) ?? (await askHidden("Keystore password: ")), opened.policy, prepared, deps);
    out(`sent: ${sent.txId} (relayed by ${sent.via})`);
  } else {
    throw new WalletError("usage: ergodex-agent-wallet wallet create | import | export | address | policy | policy-set | check | sweep [--dir <wallet directory>]");
  }
}

/** The fingerprint a changed policy will have, to be typed back by the owner. */
function resealPreview(next: WalletPolicy): string {
  return policyFingerprint(checkPolicy(next));
}

/**
 * The owner's Telegram chat (optional, link.ts). `link`: a one-time code on this screen, good for ten
 * minutes; the owner sends it to the Telegram bot from the chat that is to get the agent's messages and
 * its /stop. Whoever holds this terminal owns the wallet, and whoever sends the code owns the chat: that
 * is the whole binding. `unlink`: the chat is forgotten. Both at a terminal only.
 */
async function telegram(sub: string | undefined): Promise<void> {
  if (sub !== "link" && sub !== "unlink") throw new WalletError("usage: ergodex-agent-wallet telegram link | unlink");
  requireTty(`telegram ${sub}`, true);
  const config = readConfig();
  if (!config.linkDir) throw new WalletError("the Telegram link is off: it needs ERGODEX_AGENT_LINK, a directory shared with a Telegram bot that runs on this machine (README, Telegram link)");
  if (sub === "unlink") {
    if ((await ask("Type UNLINK to take the agent's messages and its /stop away from the linked chat: ")) !== "UNLINK") throw new WalletError("not unlinked");
    dropOffer(config);
    if (!emitEvent(config, { type: "unlink" }, { log: (line) => note(JSON.stringify(line)) })) throw new WalletError("not unlinked: the link directory cannot be written");
    out("unlink sent: the Telegram bot forgets the chat as soon as it reads it");
    return;
  }
  const { code, offer } = createOffer(config);
  const shown = `${code.slice(0, CODE_LENGTH / 2)}-${code.slice(CODE_LENGTH / 2)}`;
  note(`Agent wallet ${config.address}`);
  note(`In Telegram, from the chat that is to own this agent, send the Telegram bot:  /agent ${shown}`);
  note(`The code works once, for ${LINK.offerMs / 60_000} minutes. Whoever sends it gets this agent's messages and its /stop: show it to nobody.`);
  note("Waiting for the Telegram bot (Ctrl-C leaves; the code stays good until it expires)...");
  while (Date.now() < offer.expiresAt) {
    const taken = offerTaken(config, offer.id);
    if (taken) {
      out(`linked: Telegram chat id ending ${taken.chat}. If that is not your chat, run \`ergodex-agent-wallet telegram unlink\` now.`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  dropOffer(config);
  throw new WalletError("the code expired unused; run the command again");
}

async function main(): Promise<void> {
  const [command, name, argText] = process.argv.slice(2);
  if (command === "wallet") return wallet(process.argv.slice(3));
  if (command === "stdio") return runStdio();
  if (command === "version" || command === "--version" || command === "-v") {
    out(VERSION);
  } else if (command === "help" || command === "--help" || command === "-h") {
    out(USAGE);
  } else if (command === "policy") {
    out(JSON.stringify(publicConfig(readConfig()), null, 1));
  } else if (command === "approve") {
    const config = readConfig();
    if (config.signer === "key") throw new WalletError("a key wallet's limits are sealed in its keystore: use `ergodex-agent-wallet wallet policy-set`");
    // The owner's own word, typed at a keyboard: a script or a model piping text in is refused.
    if (!process.stdin.isTTY) throw new Error("approve asks the owner at a terminal; run it yourself, by hand");
    const hash = policyHash(config);
    out(JSON.stringify(publicConfig(config), null, 1));
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const typed = (await rl.question(`Type the policy fingerprint ${hash} to approve these limits: `)).trim();
    rl.close();
    if (typed !== hash) throw new Error("not approved: the fingerprint typed is not this policy's");
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(approvalFile(config), `${hash}\n`, { mode: 0o600 });
    out(`approved: ${policyApproved(config)}`);
  } else if (command === "stop") {
    const config = readConfig();
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(stopFile(config), `${new Date().toISOString()} terminal\n`, { mode: 0o600 });
    out(`stopped: every action is refused while ${stopFile(config)} exists`);
  } else if (command === "resume") {
    // Stopping takes one step from anywhere; resuming is the owner's own word at a keyboard.
    requireTty("resume");
    const config = readConfig();
    const state = stopState(config);
    if (!state.stopped) {
      out("not stopped");
      return;
    }
    if (state.by === "unreadable") throw new WalletError(`the stop cannot be read: ${config.linkDir}/control is missing or closed to this user; fix the directory first`);
    if ((await ask(`The agent was stopped (${state.by}). Type RESUME to let it act and sign again: `)) !== "RESUME") throw new WalletError("not resumed");
    const request = stopRequestFile(config);
    if (request) rmSync(request, { force: true });
    rmSync(stopFile(config), { force: true });
    if (stopState(config).stopped) throw new WalletError("not resumed: a stop file is still there and this user cannot remove it");
    out("resumed");
  } else if (command === "telegram") {
    await telegram(name);
  } else if (command === "serve-http") {
    const given = flags(process.argv.slice(3), ["port", "host"]);
    const token = loadHttpToken(process.env);
    const ctx = createContext();
    const port = whole(given.get("port") ?? process.env.ERGODEX_AGENT_HTTP_PORT ?? "4620", "port");
    const host = given.get("host") ?? "127.0.0.1";
    await startHttp(ctx, { host, port, token });
    // The owner's Telegram chat hears when the stop goes on or off (link.ts); nothing without ERGODEX_AGENT_LINK.
    if (ctx.config.linkDir) watchStop(ctx.config, ctx.notify);
    note(JSON.stringify({ at: new Date().toISOString(), type: "agent_http_listening", host, port, path: "/mcp", mode: ctx.config.mode, signer: ctx.config.signer }));
  } else if (command === "tools") {
    const ctx = createContext();
    for (const tool of (await listTools(ctx)) as { name: string; description: string }[]) out(`${tool.name}\n    ${tool.description}\n`);
  } else if (command === "call" && name) {
    const ctx = createContext();
    const args = argText ? (JSON.parse(argText) as Record<string, unknown>) : {};
    const answer = await callTool(ctx, name, args);
    out(answer.content[0].text);
    process.exitCode = answer.isError ? 1 : 0;
  } else {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`ergodex-agent-wallet: ${error instanceof Error ? error.message : "failed"}\n`);
  process.exitCode = 2;
});
