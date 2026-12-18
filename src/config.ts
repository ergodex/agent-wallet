/**
 * What the owner allows, read once: for the agent's own key (the default signer) from the wallet's
 * policy file, sealed in its keystore (wallet/store.ts); for the other signers from the environment.
 * Every limit here is enforced in code (actions.ts), outside the model: a prompt cannot raise one.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DEFAULT_ENDPOINT, walletDirOf } from "./defaults.ts";
import { addressTree, ERG_ID } from "./shared/sign-check-model.ts";
import { VERIFIED_TOKENS } from "./shared/verified-tokens.ts";
import { KEYSTORE_FILE, openWallet, type WalletPolicy } from "./wallet/store.ts";

export const ACTIONS = ["swap", "limit", "cancel", "dca", "stop", "smart", "pool"] as const;
export type ActionKind = (typeof ACTIONS)[number];

export interface AgentConfig {
  mcpUrl: string;
  mcpAuth?: string;
  /** The wallet's change address: funds every build, receives every payout. */
  address: string;
  /** Other addresses of the same wallet whose boxes may be spent. */
  addresses: string[];
  /** dry-run: build and check, sign nothing. live: sign and submit what passes. */
  mode: "dry-run" | "live";
  /**
   * key (the default): the agent's own key (wallet/store.ts) signs after its checks. node: the owner's
   * own Ergo node wallet signs. none: unsigned transactions and ErgoPay links for a person.
   */
  signer: "none" | "node" | "key";
  nodeUrl?: string;
  nodeApiKey?: string;
  /** The key signer's wallet directory (keystore, policy, ledger). */
  walletDir?: string;
  /** ErgoScan's API base for the key signer's independent checks and the wallet's balance. */
  ergoscanUrl?: string;
  /** The key signer's choice for swap legs on a venue whose price it cannot read from the boxes the transaction spends (wallet/checks.ts). */
  uncheckedVenues: "refuse" | "allow";
  /** The key signer's sweep address, fixed at creation; null for the other signers. */
  ownerAddress: string | null;
  /** Tokens the wallet may give or receive: id -> decimals. ERG and the verified list, plus the owner's own. */
  tokens: Map<string, number>;
  actions: Set<ActionKind>;
  /** When set, a swap may only spend these pools (by the pool box's NFT id); empty: any venue of the route. */
  pools: Set<string>;
  maxErgPerTx: bigint;
  maxErgPerDay: bigint;
  maxTxPerDay: number;
  maxSlippageBps: number;
  maxPriceImpactBps: number;
  maxDcaCapBps: number;
  stateDir: string;
  /**
   * The optional link to the owner's Telegram chat (link.ts): a directory with `events` (what this
   * agent did, for the Telegram bot) and `control` (the owner's stop, from it). ERGODEX_AGENT_LINK;
   * unset by default. Not a limit, so not part of the policy: it can only tell the owner more and stop
   * the agent sooner.
   */
  linkDir?: string;
  /** The Telegram bot the owner's link opens (link_telegram, actions.ts): ERGODEX_AGENT_TELEGRAM_BOT, by default ergodex_app. */
  telegramBot: string;
  /**
   * Whether an action may hand back an ErgoPay link (`ergopay: true`) instead of going through the
   * checks and limits here. A link is signed by a person in their own wallet, so the limits do not
   * bound it: off unless the owner said so (the sealed policy's `ergopay`, or ERGODEX_AGENT_ERGOPAY=yes
   * for the other signers).
   */
  ergopay: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Whether `url` may be the endpoint that builds the transactions: https, or plain http on this very
 * machine (a server of one's own next to the wallet). Over plain http to anywhere else, whoever sits on
 * the way answers in the endpoint's place.
 */
export function endpointAllowed(url: unknown): boolean {
  if (typeof url !== "string" || /\s/.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!parsed.hostname) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
}

export const ENDPOINT_RULE = "an https URL (plain http only on this machine: 127.0.0.1, ::1 or localhost)";

const NANO = 1_000_000_000n;

/** "12.5" ERG as nanoERG; throws on anything else. */
export function ergToNano(text: string, name: string): bigint {
  const value = text.trim();
  if (!/^\d{1,9}(\.\d{1,9})?$/.test(value)) throw new Error(`${name} must be an amount of ERG, e.g. 5 or 0.5`);
  const [whole, frac = ""] = value.split(".");
  return BigInt(whole) * NANO + BigInt(frac.padEnd(9, "0"));
}

function whole(env: Record<string, string | undefined>, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${name} must be a whole number from 0 to ${max}`);
  return n;
}

/** ERGODEX_AGENT_LINK: the Telegram link directory, an absolute path; nothing when unset. */
function linkDirOf(env: Record<string, string | undefined>): string | undefined {
  const dir = (env.ERGODEX_AGENT_LINK ?? "").trim();
  if (!dir) return undefined;
  if (!isAbsolute(dir) || dir.includes("\0")) throw new Error("ERGODEX_AGENT_LINK must be an absolute path: the directory that holds `events` and `control`");
  return dir.replace(/\/+$/, "") || "/";
}

/** ERGODEX_AGENT_TELEGRAM_BOT: a Telegram bot's username without the @; ergodex_app when unset. */
function telegramBotOf(env: Record<string, string | undefined>): string {
  const name = (env.ERGODEX_AGENT_TELEGRAM_BOT ?? "").trim().replace(/^@/, "") || "ergodex_app";
  if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(name)) throw new Error("ERGODEX_AGENT_TELEGRAM_BOT must be a Telegram bot's username, e.g. ergodex_app");
  return name;
}

/** Settings of the environment that a key wallet takes from its sealed policy instead. */
const POLICY_ENV = ["ERGODEX_AGENT_ADDRESS", "ERGODEX_AGENT_ADDRESSES", "ERGODEX_AGENT_TOKENS", "ERGODEX_AGENT_ACTIONS", "ERGODEX_AGENT_POOLS", "ERGODEX_AGENT_MAX_ERG_PER_TX", "ERGODEX_AGENT_MAX_ERG_PER_DAY", "ERGODEX_AGENT_MAX_TX_PER_DAY", "ERGODEX_AGENT_MAX_SLIPPAGE_BPS", "ERGODEX_AGENT_MAX_PRICE_IMPACT_BPS", "ERGODEX_AGENT_MAX_DCA_CAP_BPS", "ERGODEX_AGENT_ERGOPAY", "ERGODEX_AGENT_STATE"];

/**
 * The agent's own key: everything that decides what may be signed comes from the wallet's policy file
 * (written at creation, sealed in the keystore). The environment only names the wallet and the mode; a
 * limit set in the environment is an error, never a silent override.
 */
function keyWalletConfig(env: Record<string, string | undefined>): AgentConfig {
  const walletDir = walletDirOf(env);
  const set = POLICY_ENV.filter((name) => (env[name] ?? "").trim() !== "");
  if (set.length > 0) throw new Error(`a key wallet takes its address and limits from its sealed policy file; remove ${set.join(", ")} from the environment (the owner changes limits with \`ergodex-agent-wallet wallet policy-set\`), or name another signer with ERGODEX_AGENT_SIGNER=none or node`);
  if (!existsSync(join(walletDir, KEYSTORE_FILE))) throw new Error(`no wallet in ${walletDir}: create one with \`ergodex-agent-wallet wallet create\`, or point ERGODEX_AGENT_WALLET at its directory`);
  const mode = (env.ERGODEX_AGENT_MODE ?? "dry-run").trim();
  if (mode !== "dry-run" && mode !== "live") throw new Error("ERGODEX_AGENT_MODE must be dry-run or live");
  const { policy } = openWallet(walletDir);
  return { ...fromPolicy(policy, walletDir, mode, (env.ERGODEX_MCP_AUTH ?? "") || undefined), linkDir: linkDirOf(env), telegramBot: telegramBotOf(env) };
}

export function fromPolicy(policy: WalletPolicy, walletDir: string, mode: "dry-run" | "live", mcpAuth?: string): AgentConfig {
  const tokens = new Map<string, number>([[ERG_ID, 9]]);
  if (policy.tokens.verified) for (const token of VERIFIED_TOKENS) tokens.set(token.id, token.decimals);
  for (const token of policy.tokens.extra) tokens.set(token.id, token.decimals);
  return {
    mcpUrl: policy.endpoint,
    mcpAuth,
    address: policy.address,
    addresses: [],
    mode,
    signer: "key",
    walletDir,
    ergoscanUrl: policy.ergoscan,
    uncheckedVenues: policy.uncheckedVenues,
    ownerAddress: policy.owner,
    tokens,
    actions: new Set(policy.actions),
    pools: new Set(policy.pools),
    maxErgPerTx: ergToNano(policy.maxErgPerTx, "maxErgPerTx"),
    maxErgPerDay: ergToNano(policy.maxErgPerDay, "maxErgPerDay"),
    maxTxPerDay: policy.maxTxPerDay,
    maxSlippageBps: policy.maxSlippageBps,
    maxPriceImpactBps: policy.maxPriceImpactBps,
    maxDcaCapBps: policy.maxDcaCapBps,
    stateDir: walletDir,
    telegramBot: "ergodex_app",
    // Absent in a policy sealed before the field existed: off.
    ergopay: policy.ergopay === true,
  };
}

export function readConfig(env: Record<string, string | undefined> = process.env): AgentConfig {
  // The agent's own key is the default: this package is its wallet.
  const signer = (env.ERGODEX_AGENT_SIGNER ?? "").trim() || "key";
  if (signer === "key") return keyWalletConfig(env);
  if (signer !== "none" && signer !== "node") throw new Error("ERGODEX_AGENT_SIGNER must be key, node or none");
  const mcpUrl = (env.ERGODEX_MCP_URL ?? "").trim() || DEFAULT_ENDPOINT;
  if (!endpointAllowed(mcpUrl)) throw new Error(`ERGODEX_MCP_URL must be ${ENDPOINT_RULE}, e.g. ${DEFAULT_ENDPOINT}`);
  const address = (env.ERGODEX_AGENT_ADDRESS ?? "").trim();
  if (!/^0008cd/.test(addressTree(address) ?? "")) throw new Error("ERGODEX_AGENT_ADDRESS must be the wallet's own address (P2PK, starts with 9)");
  const addresses = (env.ERGODEX_AGENT_ADDRESSES ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  for (const item of addresses) if (!/^0008cd/.test(addressTree(item) ?? "")) throw new Error("ERGODEX_AGENT_ADDRESSES must be wallet addresses, comma separated");

  const mode = (env.ERGODEX_AGENT_MODE ?? "dry-run").trim();
  if (mode !== "dry-run" && mode !== "live") throw new Error("ERGODEX_AGENT_MODE must be dry-run or live");
  const nodeUrl = (env.ERGO_NODE_URL ?? "").trim().replace(/\/+$/, "");
  const nodeApiKey = env.ERGO_NODE_API_KEY ?? "";
  if (signer === "node" && (!/^https?:\/\/[^\s]+$/.test(nodeUrl) || !nodeApiKey)) throw new Error("the node signer needs ERGO_NODE_URL and ERGO_NODE_API_KEY (your own node)");

  // ERG and the verified list (shared/verified-tokens.ts); the owner adds ids as <id>:<decimals>.
  const tokens = new Map<string, number>([[ERG_ID, 9]]);
  for (const token of VERIFIED_TOKENS) tokens.set(token.id, token.decimals);
  for (const item of (env.ERGODEX_AGENT_TOKENS ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const match = /^([0-9a-f]{64}):(\d{1,2})$/.exec(item);
    if (!match || Number(match[2]) > 18) throw new Error("ERGODEX_AGENT_TOKENS entries must be <64-hex token id>:<decimals>");
    tokens.set(match[1], Number(match[2]));
  }

  const actions = new Set<ActionKind>();
  for (const item of (env.ERGODEX_AGENT_ACTIONS ?? ACTIONS.join(",")).split(",").map((part) => part.trim()).filter(Boolean)) {
    if (!(ACTIONS as readonly string[]).includes(item)) throw new Error(`ERGODEX_AGENT_ACTIONS: unknown action ${item}; known: ${ACTIONS.join(", ")}`);
    actions.add(item as ActionKind);
  }

  const pools = new Set<string>();
  for (const item of (env.ERGODEX_AGENT_POOLS ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    if (!/^[0-9a-f]{64}$/.test(item)) throw new Error("ERGODEX_AGENT_POOLS entries must be pool ids (64 hex)");
    pools.add(item);
  }

  // No allowance until the owner gives one: with the default 0 every action is refused, dry run included.
  const maxErgPerTx = ergToNano(env.ERGODEX_AGENT_MAX_ERG_PER_TX ?? "0", "ERGODEX_AGENT_MAX_ERG_PER_TX");
  const maxErgPerDay = ergToNano(env.ERGODEX_AGENT_MAX_ERG_PER_DAY ?? "0", "ERGODEX_AGENT_MAX_ERG_PER_DAY");
  if (maxErgPerDay < maxErgPerTx) throw new Error("ERGODEX_AGENT_MAX_ERG_PER_DAY is under ERGODEX_AGENT_MAX_ERG_PER_TX");
  const ergopay = (env.ERGODEX_AGENT_ERGOPAY ?? "").trim() || "no";
  if (ergopay !== "yes" && ergopay !== "no") throw new Error("ERGODEX_AGENT_ERGOPAY must be yes or no");

  return {
    mcpUrl,
    mcpAuth: env.ERGODEX_MCP_AUTH || undefined,
    address,
    addresses,
    mode,
    signer,
    nodeUrl: nodeUrl || undefined,
    nodeApiKey: nodeApiKey || undefined,
    ergoscanUrl: (env.ERGODEX_AGENT_ERGOSCAN ?? "").trim() || undefined,
    uncheckedVenues: "allow",
    ownerAddress: null,
    tokens,
    actions,
    pools,
    maxErgPerTx,
    maxErgPerDay,
    maxTxPerDay: whole(env, "ERGODEX_AGENT_MAX_TX_PER_DAY", 100, 10_000),
    maxSlippageBps: whole(env, "ERGODEX_AGENT_MAX_SLIPPAGE_BPS", 100, 5_000),
    maxPriceImpactBps: whole(env, "ERGODEX_AGENT_MAX_PRICE_IMPACT_BPS", 300, 10_000),
    maxDcaCapBps: whole(env, "ERGODEX_AGENT_MAX_DCA_CAP_BPS", 2_500, 5_000),
    stateDir: (env.ERGODEX_AGENT_STATE ?? "").trim() || join(homedir(), ".ergodex-agent"),
    linkDir: linkDirOf(env),
    telegramBot: telegramBotOf(env),
    ergopay: ergopay === "yes",
  };
}

/**
 * The policy's fingerprint: everything that decides what may be signed and by whom. The owner approves
 * this exact value (`ergodex-agent-wallet approve`); any change of a limit, a token, an address or the signer
 * is another fingerprint, and live mode refuses until the owner approves again.
 */
export function policyHash(config: AgentConfig): string {
  const policy = {
    v: 1,
    endpoint: config.mcpUrl,
    address: config.address,
    addresses: [...config.addresses].sort(),
    signer: config.signer,
    node: config.nodeUrl ?? null,
    ...(config.signer === "key" ? { wallet: config.walletDir ?? null, ergoscan: config.ergoscanUrl ?? null, uncheckedVenues: config.uncheckedVenues, owner: config.ownerAddress } : {}),
    tokens: [...config.tokens].sort(([a], [b]) => (a < b ? -1 : 1)),
    actions: [...config.actions].sort(),
    pools: [...config.pools].sort(),
    maxErgPerTx: config.maxErgPerTx.toString(),
    maxErgPerDay: config.maxErgPerDay.toString(),
    maxTxPerDay: config.maxTxPerDay,
    maxSlippageBps: config.maxSlippageBps,
    maxPriceImpactBps: config.maxPriceImpactBps,
    maxDcaCapBps: config.maxDcaCapBps,
    // Named only when on: a policy approved before the switch existed keeps its fingerprint.
    ...(config.ergopay ? { ergopay: true } : {}),
  };
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 16);
}

export const approvalFile = (config: AgentConfig) => join(config.stateDir, "policy.approved");

/**
 * The key wallet's policy fingerprint as its keystore seals it (wallet/store.ts), or null for the
 * other signers. Read again from disk each time: a policy file changed while the agent runs is seen.
 */
function keyWalletSeal(config: AgentConfig): { fingerprint: string; sealed: boolean } | null {
  if (config.signer !== "key" || !config.walletDir) return null;
  try {
    const opened = openWallet(config.walletDir);
    const now = fromPolicy(opened.policy, config.walletDir, config.mode, config.mcpAuth);
    // The policy on disk must still be the one this process runs with.
    const same = policyHash(now) === policyHash(config);
    return { fingerprint: opened.fingerprint, sealed: opened.sealed && same };
  } catch {
    return { fingerprint: "unreadable", sealed: false };
  }
}
export const stopFile = (config: AgentConfig) => join(config.stateDir, "STOP");

/** Whether the owner approved the policy as it is now: the keystore's seal for a key wallet, the approval file otherwise. */
export function policyApproved(config: AgentConfig): boolean {
  const seal = keyWalletSeal(config);
  if (seal) return seal.sealed;
  try {
    return readFileSync(approvalFile(config), "utf8").trim() === policyHash(config);
  } catch {
    return false;
  }
}

/** The owner's stop as the Telegram bot leaves it for this agent: `control/STOP` of the link directory. */
export const stopRequestFile = (config: AgentConfig) => (config.linkDir ? join(config.linkDir, "control", "STOP") : null);

/**
 * Whether the agent is stopped and who said so: `terminal` (`ergodex-agent-wallet stop`, or the file made by
 * hand), `telegram` (the owner's /stop in Telegram), `unreadable` (the link directory is set but its
 * `control` cannot be read: a stop that cannot be seen is taken as given).
 */
export interface StopState {
  stopped: boolean;
  by: "terminal" | "telegram" | "unreadable" | null;
}

function stopFileBy(file: string): "terminal" | "telegram" | null {
  try {
    return /\btelegram\b/.test(readFileSync(file, "utf8")) ? "telegram" : "terminal";
  } catch (error) {
    // A stop file that is there but cannot be read is still a stop.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "terminal";
  }
}

/**
 * The emergency stop. While the STOP file of the state directory exists every action is refused
 * (`ergodex-agent-wallet stop`, or just create it). With a Telegram link the owner's /stop arrives as
 * `control/STOP`, written by the Telegram bot: it stops the agent the moment it exists, and the first
 * look at it moves it into the agent's own STOP file, where that program cannot reach. So a stop only
 * ever gets stronger from outside: the link can set it, and nothing but `ergodex-agent-wallet resume` at the owner's
 * terminal takes it away. Read before every action and again right before every signature.
 */
export function stopState(config: AgentConfig): StopState {
  const own = stopFileBy(stopFile(config));
  if (own) return { stopped: true, by: own };
  const request = stopRequestFile(config);
  if (!request || !config.linkDir) return { stopped: false, by: null };
  const unreadable: StopState = { stopped: true, by: "unreadable" };
  try {
    if (!statSync(join(config.linkDir, "control")).isDirectory()) return unreadable;
  } catch {
    return unreadable;
  }
  try {
    lstatSync(request);
  } catch (error) {
    // No request file in a directory that can be read: no stop was asked.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { stopped: false, by: null } : unreadable;
  }
  // Asked: keep it where only this user writes, then take the request away. When the own file cannot
  // be written the request stays, and so does the stop.
  try {
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(stopFile(config), `${new Date().toISOString()} telegram\n`, { mode: 0o600, flag: "wx" });
    rmSync(request, { force: true });
  } catch {}
  return { stopped: true, by: "telegram" };
}

export function stopped(config: AgentConfig): boolean {
  return stopState(config).stopped;
}

/** The refusal an action answers while the agent is stopped; null when it is not. */
export function stopRefusal(config: AgentConfig): string | null {
  const state = stopState(config);
  if (!state.stopped) return null;
  if (state.by === "unreadable") return "the owner's stop cannot be read (the Telegram link directory of ERGODEX_AGENT_LINK): every action is refused until it can";
  return "the owner has stopped this agent (emergency stop): every action is refused until the owner resumes it at the terminal";
}

/** The limits as the agent may read them (never the node key or the endpoint password). */
export function publicConfig(config: AgentConfig): Record<string, unknown> {
  return {
    endpoint: config.mcpUrl,
    address: config.address,
    otherAddresses: config.addresses.length,
    mode: config.mode,
    signer: config.signer,
    actions: [...config.actions],
    allowedTokens: config.tokens.size,
    allowedPools: config.pools.size || "any venue of the route",
    policy: keyWalletSeal(config)?.fingerprint ?? policyHash(config),
    policyApprovedByOwner: policyApproved(config),
    ...(config.signer === "key" ? { independentChecks: config.ergoscanUrl ?? null, uncheckedVenues: config.uncheckedVenues, sweepAddressSet: config.ownerAddress != null } : {}),
    stopped: stopped(config),
    ergopayLinks: config.ergopay,
    maxErgPerTx: nanoText(config.maxErgPerTx),
    maxErgPerDay: nanoText(config.maxErgPerDay),
    maxTxPerDay: config.maxTxPerDay,
    maxSlippageBps: config.maxSlippageBps,
    maxPriceImpactBps: config.maxPriceImpactBps,
    maxDcaCapBps: config.maxDcaCapBps,
  };
}

export function nanoText(nano: bigint): string {
  const sign = nano < 0n ? "-" : "";
  const abs = nano < 0n ? -nano : nano;
  const frac = (abs % NANO).toString().padStart(9, "0").replace(/0+$/, "");
  return `${sign}${abs / NANO}${frac ? `.${frac}` : ""}`;
}
