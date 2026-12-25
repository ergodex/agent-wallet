/**
 * The actions an agent may take with the wallet. Each one asks the remote ErgoDEX tools for an unsigned
 * transaction, then, in this process and outside the model:
 *   1. reads the transaction itself before a signature (shared/sign-check-*.ts): every input is the
 *      box it names, an order is the pinned order contract with the terms asked for and the known
 *      executors, a new pool stands under the pinned pool contract, and the wallet's net change is at
 *      most what was asked plus the fees;
 *   2. applies the owner's limits (config.ts): allowed actions and tokens, slippage and price impact,
 *      ERG per transaction and per 24 hours, transactions per 24 hours;
 *   3. only then, in live mode, hands it to the signer and relays the signed transaction.
 * In dry-run mode (the default) step 3 never happens. A refusal is the action's answer; nothing is signed.
 *
 * With the agent's own key (signer "key", wallet/keysigner.ts) step 1 also proves every input box by its
 * hash and, for a swap, reads each leg's price from the venue box the transaction spends (V2, Full range,
 * Lithos and V3 pools, the SigmaUSD bank, Machina orders; wallet/checks.ts); step 3 relays through the
 * ErgoDEX endpoint and, when that fails, through ErgoScan.
 *
 * LithosDex V2 orders (lithos_order, lithos_twap, lithos_limit_order) are the owner's swap, dca and limit
 * actions: the sealed policy names no new kind. With the agent's own key a V2 order's floor is held to the
 * market its hub pools pay now, each pool box read by id on ErgoScan; a V2 cancel is signed in the reduced
 * form the ErgoDEX endpoint makes for it (the key's library reads the V2 order tree but cannot evaluate it),
 * once that form is read as the very transaction checked here (wallet/key.ts reducedOf).
 *
 * Every signature also passes one rule whatever the action: beside the wallet's own boxes the transaction
 * spends exactly the boxes the action names (a route's pools, the pool or position of a change) and no
 * other, because the wallet's key opens its own orders too (wallet/checks.ts foreignInputRefusal).
 *
 * What this cannot judge is the market price itself: a quote comes from the remote endpoint, and a pool
 * can be thin or pushed. For ERG that leaves, the limits bound what one transaction and one day can cost
 * whatever the quote says. For a token that leaves, they count its worth by the endpoint's quote (a sale
 * for ERG: at least what the pools it spends pay), so for tokens they hold as far as the endpoint is honest.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addressTree, boxIdOf, checkSignature, ERG_ID, orderSignErg, swapErgExtra, type TxBox } from "./shared/sign-check-model.ts";
import { cancelRule, checkFlows, clBox, clChangeRule, clCreateRule, clWithdrawRule, cpCreateRule, cpDepositRule, cpMintRule, cpRedeemRule, lithosV2CancelRule, MINER_FEE_TREE, type ClBox, type RuleOf } from "./shared/sign-check-ops.ts";
import { addAmounts, humanRange, maxRemoveShare, removeAmounts, type Reserves } from "./shared/position-math.ts";
import { boughtOrderRule, LIMIT_EXECUTORS, limitExpiryBlocks, lithosV2OrderRule, OUR_EXECUTORS, priceRatio, shortPrice, v3OrderRule, v3OrderTree, type Ratio } from "./shared/sign-check-orders.ts";
import { decodeLd2Order, LD2_CANCEL_EXTENSION, ld2CancelInfo, ld2KindOfTree, type Ld2Order } from "./shared/venues/lithos-v2-orders/orders.ts";
import { LD2_DEFAULTS } from "./shared/venues/lithos-v2-orders/constants.ts";
import { DCA3_FLOOR_INTERVAL_BLOCKS, graceBlocks } from "./shared/dca.ts";
import { condLongs, ConditionError, CONDITIONS_SCHEMA, conditionShort, conditionsJson, planConditions as planGrammar, PRICE_OF_SCHEMA, WAIT_BLOCKS_SCHEMA, waitBlocksOf } from "./shared/dca-conditions.ts";
import { CP_RENT_FLOOR_NANO } from "./shared/pool-floor.ts";
import { nanoText, policyApproved, policyHash, publicConfig, stopRefusal, type ActionKind, type AgentConfig } from "./config.ts";
import type { History, Ledger } from "./ledger.ts";
import { CODE_LENGTH, createOffer, LINK, type EventBody, type EventRow, type SignedTx } from "./link.ts";
import { RemoteRefusal, type Remote } from "./remote.ts";
import { assertOwnIds, checkReceived, checkSwapPrice, CheckRefusal, CL_CONFIG_NFT, cancelInputRefusal, foreignInputRefusal, fullRangePool as poolRead, ld2Priced, ld2VenueOut, VENUE_WORDS, type Ld2QuotedVenue, type PriceCheck } from "./wallet/checks.ts";
import { nodeTxId, reducedOf, unreadableTree } from "./wallet/key.ts";
import { afterPending, type ErgoScan, type ScanHoldings } from "./wallet/ergoscan.ts";

/** The owner's limits or the transaction check stopped the action: nothing was signed. */
export class PolicyRefusal extends Error {}

export interface ActionContext {
  config: AgentConfig;
  remote: Remote;
  ledger: Ledger;
  /**
   * Signs an unsigned transaction with the owner's signer; returns the signed JSON text. `prepared`: what
   * `prepare` returned. `more.reduced`: the checked transaction's reduced form (base64), which the agent's
   * own key signs in its place (a LithosDex V2 cancel); another signer signs the transaction itself.
   * `more.ownInputs`: the agent's own key signs the wallet's boxes only (Checked.ownInputs).
   */
  sign: (unsigned: unknown, prepared?: unknown, more?: { reduced?: string; ownInputs?: boolean }) => Promise<string>;
  /** The key signer's last checks before a signature (signing context, the soft check on ErgoScan); throws a refusal. */
  prepare?: (unsigned: unknown) => Promise<unknown>;
  /** ErgoScan: the wallet's balance and history, the second relay and status (wallet/ergoscan.ts). */
  scan?: ErgoScan | null;
  /** Every transaction signed, kept for good (wallet_ledger). */
  history?: History;
  /** Takes secrets out of a text before it leaves the process (the key signer's password, a phrase). */
  redact?: (text: string) => string;
  log?: (line: Record<string, unknown>) => void;
  /** Tells the owner's Telegram chat (link.ts, optional); absent without a link directory. Never throws. */
  notify?: (body: EventBody) => void;
  /** Every transaction signed inside one tool call, as it happens (server.ts collects them for `notify`). */
  onSigned?: (tx: SignedTx) => void;
}

export interface ActionTool {
  name: string;
  title: string;
  kind: ActionKind | "status";
  /** A status tool that still leaves something behind (a link code): not read-only in the tool list. */
  writes?: true;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>, ctx: ActionContext) => Promise<unknown>;
}

type Args = Record<string, unknown>;
const HEX64 = /^[0-9a-f]{64}$/;
const SWAP_MINER_FEE = 2_000_000n;
/** An order and a cancel: the minimum. An order waits for its executor anyway. */
const ORDER_MINER_FEE = 1_000_000n;
/** A V3 position's create, collect, change and close. */
const POSITION_MINER_FEE = 2_000_000n;
/**
 * The shortest interval a DCA plan can have at all (shared/dca.ts, the executor's floor). The
 * endpoint's own minimum for a new plan may be higher (an hour by default) and it refuses less.
 */
const DCA_MIN_INTERVAL_BLOCKS = DCA3_FLOOR_INTERVAL_BLOCKS;
/** The longest a smart order may stand, in blocks (a day; the endpoint offers 30): its price is of now. */
const SMART_MAX_EXPIRY_BLOCKS = 720;
/** The most confirmed blocks a stop may wait for (the endpoint sets 3): a huge number would keep it from ever firing. */
const STOP_MAX_CONFIRM_BLOCKS = 10;
/** The pool's ERG floor in words, for the description and the refusal (the remote build_pool_create says the same). */
const POOL_FLOOR = "a Full range pool with ERG needs MORE than 2.4 ERG on the ERG side (more than 2400000000 raw), and 2.4 ERG of it stays in the pool for good: nobody can ever withdraw it. A token/token pool locks 2.6 ERG of the wallet the same way. With less ERG, do not stop at this: open a wide Concentrated (V3) position for the same amount with v3_position (for example from half to double the current price); it does not need the 2.4 ERG";

/* ---------------- Arguments ---------------- */

function assetId(args: Args, key: string): string {
  const value = String(args[key] ?? "").trim();
  if (/^erg$/i.test(value)) return ERG_ID;
  const id = value.toLowerCase();
  if (!HEX64.test(id)) throw new PolicyRefusal(`${key} must be a 64-hex token id or "ERG", not a ticker or a name (several tokens can share one): find the id with find_tokens`);
  return id;
}

function rawAmount(args: Args, key: string): bigint {
  const value = args[key];
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^[1-9]\d{0,29}$/.test(text)) throw new PolicyRefusal(`${key} must be a whole raw amount above zero, as a string of digits`);
  return BigInt(text);
}

function wholeNumber(args: Args, key: string, fallback: number | null, min: number, max: number): number {
  const value = args[key];
  if (value == null || value === "") {
    if (fallback != null) return fallback;
    throw new PolicyRefusal(`${key} is required`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new PolicyRefusal(`${key} must be a whole number from ${min} to ${max}`);
  return n;
}

/* ---------------- The owner's limits ---------------- */

function allowAction(ctx: ActionContext, kind: ActionKind): void {
  const stop = stopRefusal(ctx.config);
  if (stop) throw new PolicyRefusal(stop);
  if (!ctx.config.actions.has(kind)) throw new PolicyRefusal(`the owner does not allow this action (${kind})`);
}

/** A register holding a Coll[Byte] ("0e" + VLQ length + bytes) as hex, or null. */
function collBytes(register: unknown): string | null {
  if (typeof register !== "string" || !/^0e(?:[0-9a-f]{2})+$/.test(register)) return null;
  let length = 0;
  let at = 2;
  for (let shift = 0; at < register.length && shift < 35; shift += 7) {
    const byte = Number.parseInt(register.slice(at, at + 2), 16);
    at += 2;
    length += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return register.length === at + length * 2 ? register.slice(at) : null;
  }
  return null;
}

type Box = { boxId?: string; ergoTree: string; value: string | number | bigint; assets?: { tokenId: string; amount: string | number | bigint }[] | null; additionalRegisters?: Record<string, string> | null };

/**
 * Where a swap's outputs go, read from the transaction: the wallet, one miner fee of at most the fee
 * set, the successor of a venue the swap spends (the same contract as that input), or the
 * protocol-fee receiver a data input's config box names. Anything else is a stranger and stops the signature. `orderVenue`: a route that
 * fills a resting order of another trader pays that order's owner; its own script checks the amount.
 * `pools`: when the owner listed pools, every venue input must be one of them (by its NFT).
 */
export function swapOutputsRefusal(unsigned: unknown, own: ReadonlySet<string>, minerFee: bigint, orderVenue: boolean, pools: ReadonlySet<string>): string | null {
  const tx = unsigned as { inputs?: Box[]; dataInputs?: Box[]; outputs?: Box[] } | null;
  if (!tx || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return "it cannot be read";
  const venues = tx.inputs.filter((box) => !own.has(box.ergoTree));
  if (pools.size > 0) {
    for (const box of venues) {
      const nft = box.assets?.[0]?.tokenId;
      if (!nft || !pools.has(nft)) return "it spends a pool that is not on the owner's list";
    }
  }
  const allowed = new Set<string>(venues.map((box) => box.ergoTree));
  for (const box of tx.dataInputs ?? []) {
    // Only the pinned config box (its NFT) names a receiver: anyone can make a box with a script of theirs in R4.
    if (box.assets?.[0]?.tokenId !== CL_CONFIG_NFT) continue;
    const receiver = collBytes(box.additionalRegisters?.R4);
    if (receiver) allowed.add(receiver);
  }
  let fees = 0;
  for (const box of tx.outputs) {
    if (own.has(box.ergoTree)) continue;
    if (box.ergoTree === MINER_FEE_TREE) {
      fees += 1;
      if (fees > 1 || BigInt(box.value) > minerFee || (box.assets ?? []).length > 0) return "the network fee is higher than set";
      continue;
    }
    if (!allowed.has(box.ergoTree) && !orderVenue) return "it pays an address that is neither the wallet nor a venue of the route";
  }
  return fees === 1 ? null : "it has no network fee output";
}

function allowTokens(ctx: ActionContext, ...ids: string[]): void {
  for (const id of ids) {
    if (!ctx.config.tokens.has(id)) throw new PolicyRefusal(`token ${id.slice(0, 8)}... is not on the owner's allowlist (verified tokens, plus ERGODEX_AGENT_TOKENS)`);
  }
}

/**
 * Before anything is built: an action that sells ERG cannot sell more than the per-transaction limit,
 * fees aside (they are counted after the build, on the transaction itself).
 */
function preflightErg(ctx: ActionContext, sell: string, amount: bigint): void {
  const max = ctx.config.maxErgPerTx;
  if (max === 0n || ctx.config.maxErgPerDay === 0n) return;
  if (sell === ERG_ID && amount > max) throw new PolicyRefusal(`this would take ${nanoText(amount)} ERG out of the wallet before fees; the owner's limit is ${nanoText(max)} ERG per transaction`);
}

/**
 * The agent's own key signs with the bundled WASM library: a route that spends a box whose contract the
 * library cannot read (a newer ErgoTree version, such as Lithos pools) could only fail at the signature.
 * Refused right after the build, before the limits are asked and before any signature, naming the
 * venue and what works instead. The library itself is asked (key.ts unreadableTree), so this lifts by
 * itself once a newer build reads the contract.
 */
function refuseUnreadable(ctx: ActionContext, unsigned: unknown, legs: unknown): void {
  const inputs = (unsigned as { inputs?: Box[] } | null)?.inputs;
  if (!Array.isArray(inputs)) return;
  const found = unreadableTree(inputs);
  if (!found) return;
  const box = inputs[found.index];
  // The leg whose venue box this is: a pool's NFT or a position's key first, the bank's NFT among its tokens, an order by its id.
  const leg = (Array.isArray(legs) ? legs : []).find((item: { poolId?: unknown }) => typeof item?.poolId === "string" && (item.poolId === box.boxId || (box.assets ?? []).some((asset) => asset.tokenId === item.poolId))) as { venueId?: unknown; poolId?: string } | undefined;
  const venue = leg ? `${VENUE_WORDS[String(leg.venueId)] ?? `a ${String(leg.venueId)} venue`} (${String(leg.poolId).slice(0, 8)}..., input ${found.index})` : `a box of another contract (input ${found.index})`;
  ctx.log?.({ type: "agent_unreadable_contract", index: found.index, venueId: leg ? String(leg.venueId) : null, reason: found.reason });
  const ergopay = ctx.config.ergopay ? "" : " (ErgoPay links are off for this wallet: the owner turns them on at the terminal with `ergodex-agent-wallet wallet policy-set --ergopay yes`)";
  throw new PolicyRefusal(`nothing was signed: this route spends ${venue}, a contract this wallet's signing library cannot read yet (a newer contract version). What works instead: the same swap with ergopay: true, which a person approves in a phone wallet${ergopay}; or a smaller amount or another pair, which may route elsewhere.`);
}

/** A check of wallet/checks.ts as the action's refusal. */
function own<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CheckRefusal) throw new PolicyRefusal(`nothing was signed: ${error.message}`);
    throw error;
  }
}

function ownTrees(config: AgentConfig): string[] {
  return [config.address, ...config.addresses].map((item) => addressTree(item)).filter((tree): tree is string => tree != null);
}

const wallet = (config: AgentConfig) => ({ address: config.address, ...(config.addresses.length ? { addresses: config.addresses } : {}) });

/** What the transaction takes out of the wallet, in nanoERG: its ERG and its tokens at today's Smart Route price. */
async function valueOut(ctx: ActionContext, net: Map<string, bigint>, unvalued: readonly string[] = []): Promise<bigint> {
  let total = 0n;
  for (const [id, change] of net) {
    if (change >= 0n || unvalued.includes(id)) continue;
    if (id === ERG_ID) {
      total += -change;
      continue;
    }
    let quote: { amountOutRaw?: unknown };
    try {
      quote = await ctx.remote.call("get_quote", { sell: id, buy: "ERG", amount: (-change).toString() });
    } catch (error) {
      if (error instanceof RemoteRefusal) throw new PolicyRefusal(`cannot value token ${id.slice(0, 8)}... in ERG (${error.message}); the limits cannot be checked`);
      throw error;
    }
    if (!/^[1-9]\d*$/.test(String(quote.amountOutRaw ?? ""))) throw new PolicyRefusal(`cannot value token ${id.slice(0, 8)}... in ERG; the limits cannot be checked`);
    total += BigInt(String(quote.amountOutRaw));
  }
  return total;
}

interface Checked {
  kind: ActionKind;
  /** What the action is, in a line for the answer and the log. */
  summary: string;
  unsigned: unknown;
  net: Map<string, bigint>;
  /**
   * Tokens the transaction's own check lets leave that have no market price: the NFT of the pool being
   * created (it goes into the pool box) and the LP tokens of a withdrawal (they come back as both assets).
   */
  unvalued?: readonly string[];
  /**
   * The boxes it may spend beside the wallet's own, by id: the venues of a swap, the pool or the position of
   * a change, none for a new order. `cancels`: the order a cancel takes back, alone but for
   * the fee box a limit order of the old contracts keeps beside it.
   */
  spends: readonly string[] | { cancels: string };
  /** Legs on venues the owner lets go unchecked and that name no box (checks.ts PriceCheck). */
  unnamed?: number;
  /** nanoERG the transaction moves at least, by the pools it spends: the limits count this when the quote of what leaves is lower. */
  atLeast?: bigint;
  extra?: Record<string, unknown>;
  /**
   * The checked transaction's reduced form (base64), already read against it (key.ts reducedOf): the agent's
   * own key signs this in its place (a LithosDex V2 cancel, whose order box its library cannot evaluate).
   */
  reduced?: string;
  /**
   * The key signs the wallet's own boxes and leaves the contract beside them to the node, as the site's
   * wallets do. A V3 position's change and close: its library runs out of stack on the first and stops at
   * the second (a branch that reads a context variable the close does not carry). The contract asks no key.
   */
  ownInputs?: boolean;
}

/**
 * The limits on a transaction that passed its check, then the signature and the relay (live mode).
 * Returns the action's answer.
 */
async function finish(ctx: ActionContext, checked: Checked): Promise<Record<string, unknown>> {
  const { config, ledger } = ctx;
  if (config.maxErgPerTx === 0n || config.maxErgPerDay === 0n) {
    throw new PolicyRefusal("the owner has given this agent no allowance yet: ERGODEX_AGENT_MAX_ERG_PER_TX and ERGODEX_AGENT_MAX_ERG_PER_DAY are 0 by default. Until the owner sets them it only reads.");
  }
  const foreign = "cancels" in checked.spends ? cancelInputRefusal(checked.unsigned, ownTrees(config), checked.spends.cancels) : foreignInputRefusal(checked.unsigned, ownTrees(config), checked.spends, checked.unnamed ?? 0);
  if (foreign) throw new PolicyRefusal(`nothing was signed: ${foreign}`);
  const quoted = await valueOut(ctx, checked.net, checked.unvalued);
  const value = checked.atLeast != null && checked.atLeast > quoted ? checked.atLeast : quoted;
  if (value > config.maxErgPerTx) throw new PolicyRefusal(`this would take ${nanoText(value)} ERG out of the wallet; the owner's limit is ${nanoText(config.maxErgPerTx)} ERG per transaction`);
  const day = ledger.spent();
  if (day.erg + value > config.maxErgPerDay) throw new PolicyRefusal(`with this the last 24 hours come to ${nanoText(day.erg + value)} ERG; the owner's limit is ${nanoText(config.maxErgPerDay)} ERG`);
  if (day.count + 1 > config.maxTxPerDay) throw new PolicyRefusal(`the owner's limit of ${config.maxTxPerDay} transactions per 24 hours is reached`);
  // The agent's own key: every box the transaction names must hash to its id (wallet/checks.ts).
  if (config.signer === "key") own(() => assertOwnIds(checked.unsigned));
  const base = { action: checked.kind, summary: checked.summary, preview: preview(config, checked.net), valueErg: nanoText(value), last24hErg: nanoText(day.erg), checks: `transaction matches the request${config.signer === "key" ? "; every input is the box it names" : ""}; within the owner's limits`, ...(checked.extra ?? {}) };

  if (config.mode !== "live") {
    return { ...base, status: "dry-run", signed: false, note: config.signer === "key" ? "Dry run: built and checked, nothing was signed or sent. The owner runs the agent with ERGODEX_AGENT_MODE=live to let its key sign inside these limits." : "Dry run: built and checked, nothing was signed or sent. The owner switches to live with ERGODEX_AGENT_MODE=live." };
  }
  if (!policyApproved(config)) {
    if (config.signer === "key") throw new PolicyRefusal("the wallet's policy file is not the one the owner sealed in its keystore: nothing is signed until the owner runs `ergodex-agent-wallet wallet policy-set`.");
    throw new PolicyRefusal(`the owner has not approved the current limits (policy ${policyHash(config)}): nothing is signed until the owner runs \`ergodex-agent-wallet approve\`. Any change of the limits needs a new approval.`);
  }
  // The stop is read again here: it may have come while the build was checked.
  const stop = stopRefusal(config);
  if (stop) throw new PolicyRefusal(`nothing was signed: ${stop}`);
  if (config.signer === "none") {
    // No signer here: the owner signs the checked transaction themselves.
    mkdirSync(join(config.stateDir, "unsigned"), { recursive: true, mode: 0o700 });
    // The model is told the file's name, not where the state directory is: the owner knows the place.
    const file = `${Date.now()}-${checked.kind}.json`;
    writeFileSync(join(config.stateDir, "unsigned", file), JSON.stringify(checked.unsigned), { mode: 0o600 });
    return { ...base, status: "unsigned", signed: false, file, note: "No signer is configured: the checked unsigned transaction is the file `file` in the `unsigned` folder of the agent's state directory, for the owner to sign." + (config.ergopay ? " Or call the action with ergopay: true for a link to approve in a mobile wallet." : "") };
  }
  let prepared: unknown;
  if (ctx.prepare) {
    try {
      prepared = await ctx.prepare(checked.unsigned);
    } catch (error) {
      if (error instanceof CheckRefusal) throw new PolicyRefusal(`nothing was signed: ${error.message}`);
      throw error;
    }
  }
  // And once more right before the signature: the checks above asked the network and took their time.
  const late = stopRefusal(config);
  if (late) throw new PolicyRefusal(`nothing was signed: ${late}`);
  const entry = ledger.reserve(checked.kind, value, { maxErg: config.maxErgPerDay, maxCount: config.maxTxPerDay });
  if (!entry) throw new PolicyRefusal("nothing was signed: another process of this wallet used up what was left of the owner's 24 hour limits in the meantime");
  let signedText: string;
  try {
    signedText = await ctx.sign(checked.unsigned, prepared, checked.reduced != null ? { reduced: checked.reduced } : checked.ownInputs ? { ownInputs: true } : undefined);
  } catch (error) {
    ledger.release(entry);
    if (error instanceof CheckRefusal) throw new PolicyRefusal(`nothing was signed: ${error.message}`);
    throw error;
  }
  // Signed: the reservation stays whatever happens to the relay (the signed bytes exist).
  const sent = await relay(ctx, signedText);
  try {
    ledger.settle(entry, sent.txId);
  } catch (error) {
    // Signed and relayed already: the reservation stands without its id, and the answer still names the transaction.
    ctx.log?.({ type: "agent_ledger_settle_failed", txId: sent.txId, error: error instanceof Error ? error.message.slice(0, 120) : "error" });
  }
  ctx.history?.add({ at: new Date().toISOString(), kind: checked.kind, summary: checked.summary, erg: value.toString(), txId: sent.txId, status: sent.ok ? "sent" : "unsent", via: sent.via });
  ctx.log?.({ type: sent.ok ? "agent_sent" : "agent_unsent", kind: checked.kind, txId: sent.txId, via: sent.via, erg: value.toString() });
  ctx.onSigned?.({ txId: sent.txId, sent: sent.ok, via: sent.via, kind: checked.kind, valueErg: value.toString(), ...previewRows(config, checked.net) });
  if (!sent.ok) throw new Error(`signed but not sent (${sent.reason}); the day still counts it. Try get_tx_status ${sent.txId} before building again.`);
  const status = await txStatus(ctx, sent.txId);
  const signerText = config.signer === "key" ? "Signed by the agent's own key" : "Signed by the owner's node wallet";
  return {
    ...base,
    status: "sent",
    signed: true,
    txId: sent.txId,
    relayedBy: sent.via,
    txStatus: status,
    ...(prepared && typeof prepared === "object" ? { signingContext: (prepared as { headersFrom?: unknown }).headersFrom ?? null, ergoscanPresend: (prepared as { presend?: unknown }).presend ?? null } : {}),
    note: `${signerText} and sent${sent.via === "ergoscan" ? " through ErgoScan (ErgoDEX's relay failed)" : ""}. Follow it with get_tx_status.`,
  };
}

/** The signed transaction's own id, from the signer's JSON. */
function signedId(text: string): string {
  try {
    const id = (JSON.parse(text) as { id?: unknown }).id;
    return typeof id === "string" && HEX64.test(id) ? id : "";
  } catch {
    return "";
  }
}

/**
 * Relays a signed transaction: ErgoDEX's submit_signed_tx, then ErgoScan's submit when that fails
 * (the same bytes: the network takes them once). Never throws; `ok` false when neither took it.
 */
async function relay(ctx: ActionContext, signedText: string): Promise<{ ok: boolean; txId: string; via: "ergodex" | "ergoscan" | null; reason: string }> {
  const mine = signedId(signedText);
  let first = "";
  try {
    const sent = await ctx.remote.call("submit_signed_tx", { tx: signedText });
    const relayed = String(sent?.txId ?? mine);
    if (mine && relayed !== mine) ctx.log?.({ type: "agent_relay_id_differs", own: mine, relayed });
    // The id of what was signed here; the relay's own word only when the signer's answer named none.
    return { ok: true, txId: mine || relayed, via: "ergodex", reason: "" };
  } catch (error) {
    first = error instanceof Error ? error.message.slice(0, 160) : "error";
  }
  if (!ctx.scan) return { ok: false, txId: mine, via: null, reason: `ErgoDEX: ${first}` };
  try {
    const txId = await ctx.scan.submit(signedText);
    return { ok: true, txId: mine || txId, via: "ergoscan", reason: "" };
  } catch (error) {
    return { ok: false, txId: mine, via: null, reason: `ErgoDEX: ${first}; ErgoScan: ${error instanceof Error ? error.message.slice(0, 160) : "error"}` };
  }
}

/** One look at the transaction after the relay: ErgoDEX's get_tx_status, else ErgoScan; never throws. */
async function txStatus(ctx: ActionContext, txId: string): Promise<{ status: string; height: number | null; source: string } | null> {
  if (!HEX64.test(txId)) return null;
  try {
    const answer = await ctx.remote.call("get_tx_status", { txId });
    return { status: String(answer?.status ?? "unknown"), height: Number.isInteger(answer?.height) ? answer.height : null, source: "ergodex" };
  } catch {}
  try {
    if (ctx.scan) return { ...(await ctx.scan.txStatus(txId)), source: "ergoscan" };
  } catch {}
  return null;
}

/**
 * What the transaction does to the wallet, written by this code from the transaction itself (never by a
 * model): each asset that leaves and arrives, raw and in whole units where the allowlist knows the decimals.
 */
/** A raw amount in whole units of `decimals`. */
function wholeUnits(amount: bigint, decimals: number): string {
  const text = amount.toString().padStart(decimals + 1, "0");
  const frac = decimals ? text.slice(-decimals).replace(/0+$/, "") : "";
  return `${text.slice(0, text.length - decimals)}${frac ? `.${frac}` : ""}`;
}

/** The same two lists for the owner's Telegram chat (link.ts): asset, raw amount, decimals. */
export function previewRows(config: AgentConfig, net: Map<string, bigint>): { gives: EventRow[]; gets: EventRow[] } {
  const row = ([id, change]: [string, bigint]): EventRow => ({ asset: id === ERG_ID ? "ERG" : id, raw: (change < 0n ? -change : change).toString(), decimals: config.tokens.get(id) ?? null });
  const rows = [...net].filter(([, change]) => change !== 0n);
  return { gives: rows.filter(([, change]) => change < 0n).map(row), gets: rows.filter(([, change]) => change > 0n).map(row) };
}

export function preview(config: AgentConfig, net: Map<string, bigint>): { walletGives: unknown[]; walletGets: unknown[] } {
  const row = (id: string, amount: bigint) => {
    const decimals = config.tokens.get(id);
    const whole = decimals == null ? null : (() => {
      const text = amount.toString().padStart(decimals + 1, "0");
      const frac = decimals ? text.slice(-decimals).replace(/0+$/, "") : "";
      return `${text.slice(0, text.length - decimals)}${frac ? `.${frac}` : ""}`;
    })();
    return { asset: id === ERG_ID ? "ERG" : id, raw: amount.toString(), amount: whole, decimals: decimals ?? null };
  };
  const rows = [...net].filter(([, change]) => change !== 0n);
  return {
    walletGives: rows.filter(([, change]) => change < 0n).map(([id, change]) => row(id, -change)),
    walletGets: rows.filter(([, change]) => change > 0n).map(([id, change]) => row(id, change)),
  };
}

function flows(ctx: ActionContext, unsigned: unknown, rule: RuleOf, what: string): Map<string, bigint> {
  const result = checkFlows(unsigned, ownTrees(ctx.config), [], rule);
  if (!result.ok) throw new PolicyRefusal(`nothing was signed: the transaction does not match ${what} (${result.reason})`);
  return result.net;
}

/**
 * An ErgoPay link instead of a signature here: a person reads and approves it in a mobile wallet. That
 * signature is the person's, in a wallet of their own, and none of the limits here bound it: a model
 * could hand its owner a transaction this wallet would have refused. So it is off unless the owner
 * allowed it (the sealed policy's `ergopay`; ERGODEX_AGENT_ERGOPAY=yes for the other signers).
 */
async function viaErgoPay(ctx: ActionContext, tool: string, args: Args): Promise<Record<string, unknown>> {
  if (!ctx.config.ergopay) {
    const how = ctx.config.signer === "key" ? "the owner turns them on at the terminal (`ergodex-agent-wallet wallet policy-set --ergopay yes`)" : "the owner turns them on with ERGODEX_AGENT_ERGOPAY=yes and approves the limits again";
    throw new PolicyRefusal(`ErgoPay links are off for this wallet: a link is approved by a person in a wallet of their own, outside the owner's limits here, so ${how}. Nothing was built. Call the action without ergopay to go through the checks and limits.`);
  }
  const built = await ctx.remote.call(tool, { ...args, via: "ergopay" });
  return { status: "ergopay", signed: false, ergopay: built.ergopay, note: "A person opens the link in a mobile Ergo wallet, reads the transaction and approves it there. Tell them to say when they have approved it; then call get_ergopay_status with `ergopay.sessionId` and tell them whether it was sent or confirmed, with the transaction id." };
}

const same = (a: unknown, b: unknown) => String(a) === String(b);
/** Two prices as fractions: the same one, whatever way each is written; and a < b. */
const sameRatio = (a: Ratio, b: Ratio) => a.num * b.den === b.num * a.den;
const belowRatio = (a: Ratio, b: Ratio) => a.num * b.den < b.num * a.den;
/** The rooms under a stop the endpoint offers, and the one it takes when none is asked. */
const STOP_SLIPPAGE_STEPS = [200, 500, 1_000, 2_000] as const;
const STOP_SLIPPAGE_DEFAULT = 500;

/** The stop the agent asked for, in the order's own terms (raw taken per raw given), with the owner's cap on its room. */
interface AskedStop {
  stop: Ratio;
  tp: Ratio | null;
  stopText: string;
  tpText: string | null;
  slippageBps: number;
}

function askedStop(ctx: ActionContext, args: Args, sell: string, buy: string, roomKey: string): AskedStop {
  // The room under the stop is slippage like any other: the owner's cap bounds it, and it is always
  // asked for by number (left out, the endpoint would take its own default of 500).
  const cap = ctx.config.maxSlippageBps;
  const askedBps = args[roomKey] != null && args[roomKey] !== "" ? wholeNumber(args, roomKey, null, 0, 5_000) : null;
  if (askedBps != null && askedBps > cap) throw new PolicyRefusal(`slippage ${askedBps} bps is over the owner's cap of ${cap} bps`);
  if (cap < STOP_SLIPPAGE_STEPS[0]) throw new PolicyRefusal(`a stop needs room of at least ${STOP_SLIPPAGE_STEPS[0]} bps under its stop price; the owner's slippage cap is ${cap} bps, so no stop is placed. Nothing was built: only the owner can raise the cap.`);
  const slippageBps = askedBps ?? ([...STOP_SLIPPAGE_STEPS].reverse().find((bps) => bps <= cap && bps <= STOP_SLIPPAGE_DEFAULT) as number);
  // The prices as the agent wrote them (TOKEN per ERG), in the order's own terms.
  const tokenDecimals = ctx.config.tokens.get(sell === ERG_ID ? buy : sell) as number;
  const price = (text: string, what: string): Ratio => {
    const perErg = priceRatio(text, 9, tokenDecimals);
    if (!perErg) throw new PolicyRefusal(`${what} must be a positive decimal with at most 12 places, as text`);
    return sell === ERG_ID ? perErg : { num: perErg.den, den: perErg.num };
  };
  const stopText = priceText(args.stop);
  const tpText = args.takeProfit ? priceText(args.takeProfit) : null;
  return { stop: price(stopText, "stop"), tp: tpText ? price(tpText, "takeProfit") : null, stopText, tpText, slippageBps };
}

/** A price argument as text; one with more places than the order can take is rounded here, so what is asked is what is checked. */
const priceText = (value: unknown): string => shortPrice(String(value ?? "").trim());

/** The endpoint's quote of a stop held against what was asked: its stop, floor and take profit, or a refusal. */
function readStop(quote: any, want: { sell: string; buy: string; amount: bigint; asked: AskedStop }): { stop: Ratio; floor: Ratio; tp: Ratio | null } {
  const { asked } = want;
  const ratio = (r: { num?: unknown; den?: unknown } | null | undefined) => {
    if (!r || !/^[1-9]\d*$/.test(String(r.num)) || !/^[1-9]\d*$/.test(String(r.den))) throw new PolicyRefusal("nothing was signed: the stop's terms cannot be read");
    return { num: BigInt(String(r.num)), den: BigInt(String(r.den)) };
  };
  if (!same(quote.assetIn, want.sell) || !same(quote.assetOut, want.buy) || !same(quote.amountInRaw, want.amount) || !Number.isInteger(quote.confirmBlocks) || quote.slippageBps !== asked.slippageBps) throw new PolicyRefusal("nothing was signed: the stop's quote is not for this request");
  if (quote.confirmBlocks < 1 || quote.confirmBlocks > STOP_MAX_CONFIRM_BLOCKS) throw new PolicyRefusal(`nothing was signed: the stop would wait for ${quote.confirmBlocks} confirmed blocks, not 1 to ${STOP_MAX_CONFIRM_BLOCKS}`);
  if (Boolean(asked.tp) !== Boolean(quote.tp)) throw new PolicyRefusal("nothing was signed: the stop's quote is not for this request");
  const stop = ratio(quote.stop);
  const floor = ratio(quote.floor);
  const tp = quote.tp ? ratio(quote.tp) : null;
  // The quote's own terms, read here before the order box is: the stop and the take profit are the
  // prices asked, and the floor is the stop less exactly the room asked for (the endpoint's floorOf).
  if (!sameRatio(stop, asked.stop)) throw new PolicyRefusal("nothing was signed: the stop of the quote is not the price asked");
  if (tp && (!asked.tp || !sameRatio(tp, asked.tp))) throw new PolicyRefusal("nothing was signed: the take profit of the quote is not the price asked");
  if (floor.num * stop.den * 10_000n !== stop.num * BigInt(10_000 - asked.slippageBps) * floor.den) throw new PolicyRefusal(`nothing was signed: the floor is not the stop less ${asked.slippageBps} bps`);
  // floor < stop < market < take profit, each way round: a stop the market has crossed sells at once,
  // down to its floor. The market is the endpoint's number (the quote's); the order box holds none.
  const m = quote.market as { num?: unknown; den?: unknown } | null | undefined;
  if (!m || !/^[1-9]\d*$/.test(String(m.num)) || !/^[1-9]\d*$/.test(String(m.den))) throw new PolicyRefusal("nothing was signed: the quote names no market price to compare the stop with");
  const market = { num: BigInt(String(m.num)), den: BigInt(String(m.den)) };
  if (!belowRatio(stop, market)) throw new PolicyRefusal("nothing was signed: the stop is not below the market in what the order gets for a unit sold, so it would trigger at once");
  if (tp && !belowRatio(market, tp)) throw new PolicyRefusal("nothing was signed: the take profit is not above the market in what the order gets for a unit sold, so it would fill at once");
  return { stop, floor, tp };
}

/**
 * The agent's own key places no limit order under the market: an order that sells for less than
 * Smart Route pays now (by more than the owner's slippage cap) is a gift any taker collects at once.
 */
async function limitAgainstMarket(ctx: ActionContext, sell: string, buy: string, amount: bigint, price: { num: bigint; den: bigint }): Promise<void> {
  let quote: { amountOutRaw?: unknown };
  try {
    quote = await ctx.remote.call("get_quote", { sell, buy, amount: amount.toString() });
  } catch (error) {
    if (error instanceof RemoteRefusal) throw new PolicyRefusal(`there is no market price to compare this limit price with (${error.message}); the agent's key places no order it cannot compare`);
    throw error;
  }
  if (!/^\d+$/.test(String(quote?.amountOutRaw ?? ""))) throw new PolicyRefusal("the market price cannot be read; the agent's key places no order it cannot compare");
  const market = BigInt(String(quote.amountOutRaw));
  const cap = BigInt(10_000 - ctx.config.maxSlippageBps);
  if (amount * price.num * 10_000n < market * price.den * cap) {
    throw new PolicyRefusal(`this limit price sells for less than the market pays now (${amount * price.num / price.den} against ${market} raw), by more than the owner's cap of ${ctx.config.maxSlippageBps} bps: a taker would fill it at once at the wallet's loss`);
  }
}

/* ---------------- LithosDex V2 orders ---------------- */

/**
 * The most execution fee a V2 order may lock per fill. The settlement's R4(6) set it to 0.022 ERG at launch
 * and governance can raise it only behind a 2160-block timelock; past this bound the agent places nothing.
 */
const LD2_MAX_FEE_PER_FILL = 50_000_000n;
/** A protected swap's public fallback fee (LithosDex's reference client's, as the endpoint builds it). */
const LD2_PUBLIC_FEE = LD2_DEFAULTS.publicExecFeeErg;
/** How far the build's height may be from the quote's: they are made seconds apart. */
const LD2_HEIGHT_SLACK = 30;

/** The wallet's key (its P2PK tree's 33 bytes, hex): an order's R8 and every payout's R4 are this key's. */
function walletPk(config: AgentConfig): string {
  const pk = /^0008cd(0[23][0-9a-f]{64})$/.exec(addressTree(config.address) ?? "")?.[1];
  if (!pk) throw new PolicyRefusal("the wallet's address is not a key's: a LithosDex V2 order needs one");
  return pk;
}

const digitsOf = (value: unknown, what: string): bigint => {
  if (!/^\d{1,30}$/.test(String(value ?? ""))) throw new PolicyRefusal(`nothing was signed: the quote's ${what} cannot be read`);
  return BigInt(String(value));
};
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** What the agent asked a V2 build for: the terms the order box must carry exactly. */
type Ld2Asked =
  | { kind: "swap"; sell: string; buy: string; amount: bigint; expiryBlocks: number; slippageBps: number; minOutRaw: bigint | null; publicAfterBlocks: number }
  | { kind: "twap"; sell: string; buy: string; amount: bigint; expiryBlocks: number; slippageBps: number; minOutRaw: bigint | null; chunks: number; intervalBlocks: number }
  | { kind: "limit"; sell: string; buy: string; amount: bigint; expiryBlocks: number; price: string; floor: bigint; maxFills: number; intervalBlocks: number };

/** The policy action each V2 order is: a protected swap is a swap, a TWAP stream a DCA, a partial limit a limit. */
const LD2_ACTION = { swap: "swap", twap: "dca", limit: "limit" } as const;

/**
 * The market a V2 order's floor is held to, by the agent's own key: what the venues the quote names pay for
 * `amountIn` now, each read by its box id on ErgoScan (apart from the ErgoDEX endpoint) and priced here
 * (checks.ts ld2VenueOut). The best of them is the market; a venue this wallet does not price is listed
 * unchecked. No ErgoScan, a box it cannot give, or no venue priced: nothing is placed.
 */
async function ld2Market(ctx: ActionContext, venues: readonly Ld2QuotedVenue[], sell: string, buy: string, amountIn: bigint): Promise<{ out: bigint; venues: Record<string, unknown>[] }> {
  if (!ctx.scan) throw new PolicyRefusal("nothing was signed: the agent's key prices a LithosDex V2 order's minimum on the pool boxes the quote names, read on ErgoScan, and no ErgoScan is configured for this wallet");
  let best = 0n;
  const rows: Record<string, unknown>[] = [];
  for (const venue of venues) {
    if (!ld2Priced(venue)) {
      rows.push({ id: venue.id, kind: venue.kind, checked: false });
      continue;
    }
    const boxId = String(venue.boxId ?? "");
    if (!HEX64.test(boxId)) throw new PolicyRefusal(`nothing was signed: the quote names no box for the ${String(venue.kind)} venue ${String(venue.id).slice(0, 8)}..., so its price cannot be read here`);
    let box: Awaited<ReturnType<ErgoScan["box"]>>;
    try {
      box = await ctx.scan.box(boxId);
    } catch (error) {
      throw new PolicyRefusal(`nothing was signed: the pool box ${boxId.slice(0, 8)}... the quote names cannot be read on ErgoScan (${error instanceof Error ? error.message.slice(0, 120) : "error"}); the agent's key places no order it cannot price`);
    }
    if (!box) throw new PolicyRefusal(`nothing was signed: the pool box ${boxId.slice(0, 8)}... the quote names cannot be read on ErgoScan; the agent's key places no order it cannot price`);
    const read = own(() => ld2VenueOut(venue, box, sell, buy, amountIn));
    rows.push({ id: venue.id, kind: venue.kind, boxId, checked: true, outRaw: read.out.toString() });
    if (read.out > best) best = read.out;
  }
  if (best <= 0n) throw new PolicyRefusal("nothing was signed: none of the pools this order names can be priced here (the V2 and V1 hubs of ERG/LIT and the ErgoDEX pools Lithos lists can); the agent's key places no order it cannot price");
  return { out: best, venues: rows };
}

/**
 * A V2 placement as the remote built it (build_lithos_order, _twap, _limit), checked before it is signed:
 *   1. the quote is for this request, placing is open, and its execution fee is under the sane bound;
 *   2. exactly one output stands under a pinned V2 order tree, of the kind asked, and every term of it is the
 *      one asked or the quote's: owner key (R8) and payout tree (R4) this wallet's, the amount, the floor
 *      (minimum, chunk floor or limit), the chunks or fills, the interval, the expiry, the public fallback, the
 *      fee, the pools named;
 *   3. the transaction moves nothing else: the order box holds exactly what the contract needs, the rest is
 *      change to the wallet's own tree and one network fee (the ErgoDEX app's lithosV2OrderRule);
 *   4. the agent's own key holds the floor to the market the quote's pools pay now (a swap's minimum, a
 *      stream's chunk floor: ld2Market, within the owner's slippage cap); a limit was held to it before the
 *      build (limitAgainstMarket, as limit_order is).
 */
async function ld2Placed(ctx: ActionContext, built: any, asked: Ld2Asked): Promise<Record<string, unknown>> {
  const view = built?.order ?? {};
  if (built?.kind !== `lithos-${asked.kind}` || view.kind !== asked.kind || !same(view.assetIn, asked.sell) || !same(view.assetOut, asked.buy)) throw new PolicyRefusal("nothing was signed: the quote is not for this request");
  if (view.lithos?.settledYet !== true) throw new PolicyRefusal("nothing was signed: LithosDex V2 placing is not open: no Lithos block has settled a V2 batch, so the order would only wait. Use swap now; placing opens by itself after the first settlement");
  const fee = digitsOf(view.executionFeeErgPerFill, "execution fee");
  if (fee <= 0n) throw new PolicyRefusal("nothing was signed: the quote's execution fee cannot be read");
  if (fee > LD2_MAX_FEE_PER_FILL) throw new PolicyRefusal(`nothing was signed: the execution fee of ${nanoText(fee)} ERG per fill is over the most this wallet pays (${nanoText(LD2_MAX_FEE_PER_FILL)} ERG)`);
  const venues: Ld2QuotedVenue[] = Array.isArray(view.venues) ? view.venues : [];
  const venueIds = venues.map((venue) => String(venue?.id ?? ""));
  if (venueIds.length === 0 || venueIds.length > 32 || venueIds.some((id) => !HEX64.test(id))) throw new PolicyRefusal("nothing was signed: the quote's pools cannot be read");

  const tx = built.unsigned as { inputs?: TxBox[]; outputs?: TxBox[] } | null;
  const outputs = Array.isArray(tx?.outputs) ? tx.outputs : [];
  const placed = outputs.map((box, index) => ({ box, index })).filter(({ box }) => ld2KindOfTree(String(box?.ergoTree ?? "")) != null);
  if (placed.length !== 1) throw new PolicyRefusal("nothing was signed: the transaction does not place exactly one LithosDex V2 order");
  const { box: out, index } = placed[0];
  let txId: string;
  try {
    txId = nodeTxId(tx);
  } catch {
    throw new PolicyRefusal("nothing was signed: the transaction cannot be read");
  }
  const orderBoxId = boxIdOf({ ...out, transactionId: txId, index });
  const order = orderBoxId ? decodeLd2Order({ ...out, boxId: orderBoxId } as never) : null;
  if (!order || order.kind !== asked.kind) throw new PolicyRefusal(`nothing was signed: not a LithosDex order contract of this kind (a V2 ${asked.kind} under its pinned tree)`);
  const height = Number(out.creationHeight);
  if (!Number.isSafeInteger(height) || !Number.isSafeInteger(view.height) || Math.abs(height - view.height) > LD2_HEIGHT_SLACK) throw new PolicyRefusal("nothing was signed: the order is dated far from the quote's height");
  const pk = walletPk(ctx.config);
  const terms = (wrong: string | null) => {
    if (wrong) throw new PolicyRefusal(`nothing was signed: ${wrong}`);
  };
  terms(order.ownerPk !== pk ? "another key can cancel it" : null);
  terms(order.recipientTree !== `0008cd${pk}` ? "the payout goes to another address" : null);
  terms(order.venues.length !== venueIds.length || order.venues.some((id, i) => id !== venueIds[i]) ? "the order names other pools than the quote" : null);
  terms(order.lithosExecFeeErg !== fee || order.lithosExecFeeLit !== 0n ? "the order's execution fee is not the quote's" : null);
  terms(order.maxDropBps !== LD2_DEFAULTS.maxDropBps ? `the order's price drop guard is not ${LD2_DEFAULTS.maxDropBps} bps` : null);
  terms(order.expiryHeight !== height + asked.expiryBlocks ? `the order's expiry is not expiryBlocks ${asked.expiryBlocks} from its height` : null);

  let shown: Parameters<typeof lithosV2OrderRule>[0];
  let floor: { amountIn: bigint; minOut: bigint } | null = null;
  const base = { owner: ctx.config.address, assetIn: asked.sell, assetOut: asked.buy, feeErg: fee, maxDropBps: LD2_DEFAULTS.maxDropBps, venues: venueIds, minerFee: ORDER_MINER_FEE };
  const extra: Record<string, unknown> = { orderBoxId, expiryHeight: order.expiryHeight, executionFeeErgPerFill: fee.toString(), venues: venueIds };
  if (asked.kind === "swap" && order.kind === "swap") {
    const quoted = digitsOf(view.minOutRaw, "minimum");
    terms(order.amountIn !== asked.amount ? "the order sells another amount" : null);
    terms(order.minOut !== quoted ? "the order's minimum is not the quote's" : null);
    if (asked.minOutRaw != null) terms(quoted !== asked.minOutRaw ? "the order's minimum is not the one asked for" : null);
    // The minimum is the quote's own output less at most the slippage asked for (one raw unit of rounding).
    else terms(quoted * 10_000n + 10_000n < digitsOf(view.expectedOutRaw, "output") * BigInt(10_000 - asked.slippageBps) ? "the minimum is further under the quote than the slippage asked for" : null);
    const fallback = asked.publicAfterBlocks > 0 ? { fromHeight: height + asked.publicAfterBlocks, feeErg: LD2_PUBLIC_FEE } : null;
    terms(order.fallbackHeight !== (fallback?.fromHeight ?? 0) || order.publicExecFeeErg !== (fallback?.feeErg ?? 0n) ? "the order's public fallback is not the one asked for" : null);
    shown = { ...base, kind: "swap", amountIn: asked.amount, minOut: quoted, fills: 1, publicFallback: fallback };
    floor = { amountIn: asked.amount, minOut: quoted };
    Object.assign(extra, { minOutRaw: quoted.toString(), publicFallbackHeight: fallback?.fromHeight ?? null });
  } else if (asked.kind === "twap" && order.kind === "twap") {
    const chunks = BigInt(asked.chunks);
    const chunkMin = digitsOf(view.chunkMinOutRaw, "chunk minimum");
    terms(order.chunksLeft !== asked.chunks ? `the order has ${order.chunksLeft} chunks, not the ${asked.chunks} asked for` : null);
    terms(order.chunkIn !== asked.amount / chunks ? "the order sells another amount per chunk" : null);
    terms(order.minInterval !== asked.intervalBlocks ? `the order's interval between chunks is not the intervalBlocks ${asked.intervalBlocks} asked for` : null);
    terms(order.nextFillHeight !== height ? "the order's first chunk does not start at its height" : null);
    terms(order.chunkMinOut !== chunkMin ? "the order's chunk minimum is not the quote's" : null);
    if (asked.minOutRaw != null) terms(chunkMin !== ceilDiv(asked.minOutRaw, chunks) ? "the order's chunk minimum is not the share of the minimum asked for" : null);
    else terms(chunkMin * 10_000n + 10_000n < (digitsOf(view.expectedOutRaw, "output") / chunks) * BigInt(10_000 - asked.slippageBps) ? "the chunk minimum is further under the quote than the slippage asked for" : null);
    shown = { ...base, kind: "twap", amountIn: order.chunkIn * chunks, minOut: chunkMin * chunks, fills: asked.chunks };
    floor = { amountIn: order.chunkIn, minOut: chunkMin };
    Object.assign(extra, { chunks: asked.chunks, chunkInRaw: order.chunkIn.toString(), chunkMinOutRaw: chunkMin.toString(), intervalBlocks: asked.intervalBlocks });
  } else if (asked.kind === "limit" && order.kind === "limit") {
    const minFill = ceilDiv(asked.amount, BigInt(asked.maxFills));
    terms(order.left !== asked.amount || order.limitIn !== asked.amount ? "the order sells another amount" : null);
    terms(order.limitOut !== asked.floor ? `the order's limit is not the price asked (${asked.price})` : null);
    terms(order.minFill !== minFill ? `the order's fills are not the ${asked.maxFills} asked for` : null);
    terms(order.minInterval !== asked.intervalBlocks ? `the order's interval between fills is not the intervalBlocks ${asked.intervalBlocks} asked for` : null);
    terms(order.nextFillHeight !== height ? "the order's first fill does not start at its height" : null);
    shown = { ...base, kind: "limit", amountIn: asked.amount, minOut: asked.floor, fills: Number(ceilDiv(asked.amount, minFill)) };
    Object.assign(extra, { limitOutRaw: asked.floor.toString(), price: asked.price, maxFills: asked.maxFills, minFillRaw: minFill.toString(), intervalBlocks: asked.intervalBlocks });
  } else {
    throw new PolicyRefusal("nothing was signed: not a LithosDex order contract of this kind");
  }
  const net = flows(ctx, tx, lithosV2OrderRule(shown), "the order");

  if (ctx.config.signer === "key" && floor) {
    const market = await ld2Market(ctx, venues, asked.sell, asked.buy, floor.amountIn);
    const cap = ctx.config.maxSlippageBps;
    const bps = market.out > floor.minOut ? Number(((market.out - floor.minOut) * 10_000n) / market.out) : 0;
    // Under the market by more than the owner's cap (one raw unit of rounding forgiven): a fill there loses more than the owner allows.
    if (floor.minOut * 10_000n + 10_000n < market.out * BigInt(10_000 - cap)) {
      throw new PolicyRefusal(`nothing was signed: the order's ${asked.kind === "twap" ? "chunk minimum" : "minimum"} ${floor.minOut} is ${bps} bps under the market the hub boxes pay now (${market.out}), over the owner's cap of ${cap} bps`);
    }
    extra.priceCheck = { amountInRaw: floor.amountIn.toString(), minOutRaw: floor.minOut.toString(), marketOutRaw: market.out.toString(), underMarketBps: bps, venues: market.venues };
  }
  const what = asked.kind === "swap" ? "protected swap" : asked.kind === "twap" ? `TWAP in ${asked.chunks} chunks` : `partial limit at ${asked.price}`;
  return finish(ctx, { kind: LD2_ACTION[asked.kind], summary: `LithosDex V2 ${what}: sell ${asked.amount} of ${asked.sell.slice(0, 8)} for ${asked.buy.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [], extra });
}

/** The pair of a V2 order: two different assets, both on the owner's allowlist. */
function ld2Pair(ctx: ActionContext, args: Args): { sell: string; buy: string } {
  const sell = assetId(args, "sell");
  const buy = assetId(args, "buy");
  if (sell === buy) throw new PolicyRefusal("sell and buy must differ");
  allowTokens(ctx, sell, buy);
  return { sell, buy };
}

/** A V2 order's slippage: the floor under its quote, within the owner's cap. */
function ld2Slippage(ctx: ActionContext, args: Args): number {
  const slippageBps = wholeNumber(args, "slippageBps", 50, 0, 5_000);
  if (slippageBps > ctx.config.maxSlippageBps) throw new PolicyRefusal(`slippage ${slippageBps} bps is over the owner's cap of ${ctx.config.maxSlippageBps} bps`);
  return slippageBps;
}

/** The input of `unsigned` that is box `boxId`, when it stands under a V2 order tree. */
function ld2OrderInput(unsigned: unknown, boxId: string): (TxBox & { extension?: Record<string, string> }) | null {
  const inputs = (unsigned as { inputs?: (TxBox & { extension?: Record<string, string> })[] } | null)?.inputs;
  const found = Array.isArray(inputs) ? inputs.filter((input) => input?.boxId === boxId) : [];
  return found.length === 1 && ld2KindOfTree(String(found[0].ergoTree ?? "")) != null ? found[0] : null;
}

/**
 * The cancel of a V2 order of this wallet: the order (its key in R8 this wallet's) spent by its cancel path
 * (CTX(0) = 1) and the only box spent that is not the wallet's; everything it holds back to the wallet but
 * the network fee and a chain's own exit fee (the ErgoDEX app's lithosV2CancelRule). The agent's own key signs
 * the reduced form the endpoint made with it, once that is read as this very transaction (key.ts reducedOf).
 */
async function ld2Cancel(ctx: ActionContext, boxId: string, built: any): Promise<Record<string, unknown>> {
  const tx = built?.unsigned as { inputs: (TxBox & { extension?: Record<string, string> })[]; outputs: TxBox[] };
  const order = ld2OrderInput(tx, boxId);
  const info = order ? ld2CancelInfo(order) : null;
  if (!order || !info) throw new PolicyRefusal("nothing was signed: the box is not a LithosDex V2 order");
  const pk = walletPk(ctx.config);
  if (info.ownerPk !== pk) throw new PolicyRefusal("nothing was signed: the order is not this wallet's: another key cancels it");
  if (JSON.stringify(order.extension ?? {}) !== JSON.stringify(LD2_CANCEL_EXTENSION)) throw new PolicyRefusal("nothing was signed: the order is not spent by its cancel path (context variable 0 = 1)");
  const mine = new Set(ownTrees(ctx.config));
  if (tx.inputs.some((input) => input !== order && !mine.has(input.ergoTree))) throw new PolicyRefusal("nothing was signed: the order is not the only box it spends that is not the wallet's");
  if (String(built?.exitFeeRaw ?? "0") !== info.exitFee.toString()) throw new PolicyRefusal("nothing was signed: the exit fee the cancel names is not the order's own");
  const net = flows(ctx, tx, lithosV2CancelRule(boxId, ORDER_MINER_FEE), "the cancel");
  const extra: Record<string, unknown> = { venue: "lithos-v2", exitFeeRaw: info.exitFee.toString() };
  let reduced: string | undefined;
  if (ctx.config.signer === "key") {
    try {
      reducedOf(tx, built?.reduced, built?.reducedTxId ?? undefined, pk);
    } catch (error) {
      throw new PolicyRefusal(`nothing was signed: ${error instanceof Error ? error.message : "the reduced transaction cannot be read"}. The agent's key signs a LithosDex V2 cancel only in the reduced form ErgoDEX's API makes for it, and only when that is this very transaction`);
    }
    reduced = String(built.reduced);
    extra.reducedTxId = nodeTxId(tx);
  }
  const decoded: Ld2Order | null = decodeLd2Order(order as never);
  return finish(ctx, { kind: "cancel", summary: `cancel LithosDex V2 ${decoded?.kind ?? info.tree} order ${boxId.slice(0, 8)}`, unsigned: tx, net, spends: { cancels: boxId }, reduced, extra });
}

/* ---------------- Schemas ---------------- */

const P = {
  asset: (what: string) => ({ type: "string", description: `${what}: a token id (64 hex) or "ERG". Must be on the owner's allowlist.` }),
  raw: (what: string) => ({ type: "string", description: `${what}, raw units as a string of digits (human amount x 10^decimals).` }),
  ergopay: { type: "boolean", description: "true: return an ErgoPay link for a person to approve in a mobile wallet instead of signing here. Off unless the owner allowed it (agent_status: ergopayLinks); refused otherwise. The link is built when the wallet opens it, with the same checks: never a way round a refusal." },
  positionId: { type: "string", description: "The position's id (64 hex): positionId of v3_positions." },
};
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

/* ---------------- The actions ---------------- */

/** The conditions of a DCA plan as asked, or null for a plan by time. */
function planConditions(args: Args, intervalBlocks: number, parts: number) {
  if (args.conditions == null) {
    if (args.priceOf != null || args.waitBlocks != null) throw new PolicyRefusal("priceOf and waitBlocks go with conditions");
    return null;
  }
  const base = args.priceOf == null || args.priceOf === "" ? "bought" : args.priceOf;
  if (base !== "bought" && base !== "sold") throw new PolicyRefusal('priceOf must be "bought" or "sold"');
  try {
    return { conditions: planGrammar(args.conditions), base: base as "bought" | "sold", waitBlocks: waitBlocksOf(args.waitBlocks, intervalBlocks, parts) };
  } catch (error) {
    if (error instanceof ConditionError) throw new PolicyRefusal(error.message);
    throw new PolicyRefusal("waitBlocks must be at least parts x intervalBlocks and at most 262800 (a year)");
  }
}

export const ACTION_TOOLS: readonly ActionTool[] = [
  {
    name: "agent_status",
    title: "Agent wallet and limits",
    kind: "status",
    description: "The wallet address this agent works with, whether it is in dry-run or live mode, which signer it has, the owner's limits (ERG per transaction and per 24 hours, tokens, slippage) and what the last 24 hours already used. Read it before planning trades.",
    inputSchema: object({}),
    run: async (_args, ctx) => {
      const day = ctx.ledger.spent();
      const left = (max: bigint) => (max > day.erg ? max - day.erg : 0n);
      return {
        ...publicConfig(ctx.config),
        last24h: { erg: nanoText(day.erg), transactions: day.count },
        remaining24h: { erg: nanoText(left(ctx.config.maxErgPerDay)), transactions: Math.max(0, ctx.config.maxTxPerDay - day.count) },
        allowedTokenIds: [...ctx.config.tokens.keys()],
        allowedPoolIds: [...ctx.config.pools],
      };
    },
  },
  {
    name: "link_telegram",
    title: "Link the owner's Telegram",
    kind: "status",
    writes: true,
    description: "Makes a one-time link for the wallet's owner: they tap it, press Start in the ErgoDEX Telegram bot, and that chat then gets a message for every action of this agent and a Stop button. Use it when the owner asks to connect Telegram or notifications. Give the owner the `link` as it is; `code` is the same thing to type by hand. Good for 10 minutes, for one chat. It moves no funds, uses none of the limits and cannot change them.",
    inputSchema: object({}),
    run: async (_args, ctx) => {
      if (!ctx.config.linkDir) throw new PolicyRefusal("Telegram is not set up for this agent wallet: the link is optional and off unless its owner configured it on the machine that runs the wallet (ERGODEX_AGENT_LINK). No link was made.");
      let made: ReturnType<typeof createOffer>;
      try {
        made = createOffer(ctx.config, Date.now(), "mcp");
      } catch (error) {
        ctx.log?.({ type: "agent_link_failed", error: error instanceof Error ? error.message.slice(0, 160) : "error" });
        throw new PolicyRefusal("the link to the Telegram bot cannot be written on the server right now. No link was made; the owner checks the link directory.");
      }
      const code = `${made.code.slice(0, CODE_LENGTH / 2)}-${made.code.slice(CODE_LENGTH / 2)}`;
      return {
        link: `https://t.me/${ctx.config.telegramBot}?start=agent-${made.code}`,
        code,
        byHand: `/agent ${code}`,
        bot: `@${ctx.config.telegramBot}`,
        expiresInMinutes: LINK.offerMs / 60_000,
        note: "Give this link to the wallet's owner and nobody else: whoever opens it first gets this agent's messages and its Stop button. It works once. If the agent is already linked to another chat, this link does not move it: the owner unlinks or makes the code at the server terminal.",
      };
    },
  },
  {
    name: "wallet_balance",
    title: "Wallet balance (ErgoScan)",
    kind: "status",
    description: "What the wallet holds, read from ErgoScan (api.ergoscan.me), apart from ErgoDEX's API: ERG and every token, raw and in whole units where the decimals are known, and how many unspent boxes it has. `confirmed` is the last block; while transactions of the wallet wait in the mempool, `afterPending` is what it holds once they confirm, each change counted once: go by that one for the next trade.",
    inputSchema: object({}),
    run: async (_args, ctx) => {
      if (!ctx.scan) throw new PolicyRefusal("no ErgoScan is configured for this agent; use get_balances");
      // The mempool before the boxes: a transaction mined between the two reads is in both, and a box counts once.
      const waiting = await ctx.scan.pending(ctx.config.address);
      const boxes = await ctx.scan.unspent(ctx.config.address);
      const balance = await ctx.scan.balance(ctx.config.address);
      const side = (row: ScanHoldings) => ({
        erg: nanoText(BigInt(row.nanoErgs)),
        nanoErg: row.nanoErgs,
        tokens: row.tokens.map((token) => {
          const decimals = ctx.config.tokens.get(token.tokenId) ?? token.decimals;
          return { tokenId: token.tokenId, name: token.name, raw: token.amount, decimals, amount: decimals == null ? null : wholeUnits(BigInt(token.amount), decimals), allowed: ctx.config.tokens.has(token.tokenId) };
        }),
      });
      return { address: ctx.config.address, source: "ergoscan", confirmed: side(balance), pendingTransactions: waiting.transactions, afterPending: waiting.transactions > 0 && waiting.complete ? side(afterPending(boxes, waiting)) : null, unspentBoxes: boxes.length };
    },
  },
  {
    name: "wallet_ledger",
    title: "The agent's own trades",
    kind: "status",
    description: "What this agent signed: its trade history kept next to the wallet (newest first, each with its transaction id and the ERG it counted), what the last 24 hours used of the owner's limits, and the wallet's last transactions on chain as ErgoScan lists them.",
    inputSchema: object({ limit: { type: "integer", minimum: 1, maximum: 50, description: "How many history entries; default 20." } }),
    run: async (args, ctx) => {
      const limit = wholeNumber(args, "limit", 20, 1, 50);
      const day = ctx.ledger.spent();
      let chain: unknown = null;
      if (ctx.scan) {
        try {
          chain = await ctx.scan.history(ctx.config.address, 10);
        } catch (error) {
          chain = { unavailable: error instanceof Error ? error.message.slice(0, 120) : "error" };
        }
      }
      return {
        trades: (ctx.history?.last(limit) ?? []).map((row) => ({ ...row, ergText: /^\d+$/.test(row.erg) ? nanoText(BigInt(row.erg)) : null })),
        last24h: { erg: nanoText(day.erg), transactions: day.count, maxErgPerDay: nanoText(ctx.config.maxErgPerDay), maxTxPerDay: ctx.config.maxTxPerDay },
        chain,
      };
    },
  },
  {
    name: "swap",
    title: "Market swap",
    kind: "swap",
    description: "Sells an exact amount at the market through Smart Route, in one transaction: built remotely, checked here against the request (the wallet gives at most the amount and the fees, gets at least the quote's minimum), then signed and sent in live mode.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to buy"), amount: P.raw("Amount to sell"), slippageBps: { type: "integer", description: "Default 50; the owner's cap applies." }, minOutRaw: { type: "string", description: "Optional floor of your own: refuse when the minimum is lower." }, ergopay: P.ergopay }, ["sell", "buy", "amount"]),
    run: async (args, ctx) => {
      allowAction(ctx, "swap");
      const sell = assetId(args, "sell");
      const buy = assetId(args, "buy");
      allowTokens(ctx, sell, buy);
      const amount = rawAmount(args, "amount");
      const slippageBps = wholeNumber(args, "slippageBps", 50, 0, 5_000);
      if (slippageBps > ctx.config.maxSlippageBps) throw new PolicyRefusal(`slippage ${slippageBps} bps is over the owner's cap of ${ctx.config.maxSlippageBps} bps`);
      preflightErg(ctx, sell, amount);
      const request: Args = { sell, buy, amount: amount.toString(), slippageBps, ...(args.minOutRaw ? { minOutRaw: String(args.minOutRaw) } : {}) };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_swap", request);
      const built = await ctx.remote.call("build_swap", { ...request, ...wallet(ctx.config), minerFee: Number(SWAP_MINER_FEE) });
      const quote = built?.quote ?? {};
      if (ctx.config.signer === "key") refuseUnreadable(ctx, built?.unsigned, quote.legs);
      if (!same(quote.assetIn, sell) || !same(quote.assetOut, buy) || !same(quote.amountInRaw, amount) || !/^\d+$/.test(String(quote.minOutRaw)) || !/^\d+$/.test(String(quote.amountOutRaw))) {
        throw new PolicyRefusal("nothing was signed: the quote is not for this request");
      }
      const legs: { venueId?: unknown; priceImpactBps?: unknown }[] = Array.isArray(quote.legs) ? quote.legs : [];
      if (legs.length === 0 || legs.length > 8) throw new PolicyRefusal("nothing was signed: the route cannot be read");
      const out = BigInt(quote.amountOutRaw);
      const min = BigInt(quote.minOutRaw);
      if (min <= 0n) throw new PolicyRefusal("nothing was signed: the quote's minimum is nothing");
      // The caller's own floor is held here too, not only by the endpoint that built the transaction.
      if (args.minOutRaw != null && args.minOutRaw !== "") {
        if (!/^\d{1,40}$/.test(String(args.minOutRaw))) throw new PolicyRefusal("nothing was signed: minOutRaw must be a raw integer as text");
        if (min < BigInt(String(args.minOutRaw))) throw new PolicyRefusal(`nothing was signed: the price moved, the minimum is now ${min}, under your floor ${String(args.minOutRaw)}`);
      }
      // The minimum is the quote's own output less at most the slippage asked for (one raw unit of rounding).
      if (min * 10_000n + 10_000n < out * BigInt(10_000 - slippageBps)) throw new PolicyRefusal("nothing was signed: the minimum is further under the quote than the slippage asked for");
      const impact = Math.max(0, ...legs.map((leg) => (typeof leg.priceImpactBps === "number" ? leg.priceImpactBps : 0)));
      if (impact > ctx.config.maxPriceImpactBps) throw new PolicyRefusal(`price impact ${impact} bps is over the owner's cap of ${ctx.config.maxPriceImpactBps} bps: trade a smaller amount`);
      const ergExtra = swapErgExtra(legs.map((leg) => String(leg.venueId)), false, buy);
      const result = checkSignature(built.unsigned, {
        ownTrees: ownTrees(ctx.config),
        spend: { assetId: sell, amount },
        receive: { assetId: buy, min },
        minerFee: SWAP_MINER_FEE,
        ergExtra,
      });
      if (!result.ok) throw new PolicyRefusal(`nothing was signed: the transaction does not match the quote (${result.reason})`);
      const stranger = swapOutputsRefusal(built.unsigned, new Set(ownTrees(ctx.config)), SWAP_MINER_FEE, legs.some((leg) => leg.venueId === "machina-v1"), ctx.config.pools);
      if (stranger) throw new PolicyRefusal(`nothing was signed: ${stranger}`);
      // Each leg against the venue box this transaction spends and the data inputs its contract reads (wallet/checks.ts).
      const spent = built.unsigned as { inputs?: Box[]; dataInputs?: Box[] };
      const price = own(() => checkSwapPrice({ assetIn: sell, assetOut: buy, amountInRaw: quote.amountInRaw, legs: quote.legs }, spent.inputs as never, ctx.config.maxSlippageBps, ctx.config.uncheckedVenues, (Array.isArray(spent.dataInputs) ? spent.dataInputs : []) as never));
      // What the pools pay has to arrive in this wallet, not only leave the pools.
      own(() => checkReceived(price, (result.net.get(buy) ?? 0n) + (buy === ERG_ID ? SWAP_MINER_FEE + ergExtra : 0n), ctx.config.maxSlippageBps));
      return finish(ctx, { kind: "swap", summary: `swap ${amount} of ${sell.slice(0, 8)} for at least ${min} of ${buy.slice(0, 8)}`, unsigned: built.unsigned, net: result.net, ...venuesOf(price, buy), extra: { amountOutRaw: String(out), minOutRaw: String(min), priceImpactBps: impact, venues: legs.map((leg) => leg.venueId), priceCheck: price.legs } });
    },
  },
  {
    name: "limit_order",
    title: "Limit order",
    kind: "limit",
    description: "Places a limit order (order v3): sells `amount` of `sell` for `buy` at `price` or better. Checked here: the order box is the pinned order contract with this wallet as owner and payout, this exact price, amount and expiry, and only the known executors.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to buy"), amount: P.raw("Amount to sell"), price: { type: "string", description: "Units of `buy` for 1 unit of `sell`, human units, as text. A price said the other way round is inverted: buying RSN with ERG at 0.035 ERG per RSN is \"28.571428571429\"." }, expiryBlocks: { type: "integer", description: "Blocks until it expires (720 a day); 0 or omitted: the longest." }, ergopay: P.ergopay }, ["sell", "buy", "amount", "price"]),
    run: async (args, ctx) => {
      allowAction(ctx, "limit");
      const sell = assetId(args, "sell");
      const buy = assetId(args, "buy");
      allowTokens(ctx, sell, buy);
      const amount = rawAmount(args, "amount");
      const limitText = priceText(args.price);
      const price = priceRatio(limitText, ctx.config.tokens.get(sell) as number, ctx.config.tokens.get(buy) as number);
      if (!price) throw new PolicyRefusal("price must be a positive decimal with at most 12 places, as text");
      const expiryBlocks = wholeNumber(args, "expiryBlocks", 0, 0, 3 * 262_800);
      const request: Args = { sell, buy, amount: amount.toString(), price: limitText, expiryBlocks };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_limit_order", request);
      preflightErg(ctx, sell, amount);
      if (ctx.config.signer === "key") await limitAgainstMarket(ctx, sell, buy, amount, price);
      const built = await ctx.remote.call("build_limit_order", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      const net = flows(ctx, built.unsigned, v3OrderRule({
        owner: ctx.config.address,
        givenId: sell,
        takenId: buy,
        givenRaw: amount,
        price,
        priceRule: "exact",
        expiryBlocks: limitExpiryBlocks(expiryBlocks),
        executors: LIMIT_EXECUTORS,
        minerFee: ORDER_MINER_FEE,
        ergExtra: orderSignErg(sell),
      }), "the order");
      return finish(ctx, { kind: "limit", summary: `limit: sell ${amount} of ${sell.slice(0, 8)} for ${buy.slice(0, 8)} at ${limitText}`, unsigned: built.unsigned, net, spends: [], extra: { orderId: built.orderId ?? null } });
    },
  },
  {
    name: "cancel_order",
    title: "Cancel an order",
    kind: "cancel",
    description: "Cancels one of the wallet's open orders (limit, smart order, stop, DCA plan, LithosDex V2 order) by the `boxId` list_orders shows; a row of lithosV2Orders takes venue \"lithos-v2\". Checked here: everything the order holds comes back to this wallet, less the network fee (and a V2 chain's own exit fee).",
    inputSchema: object({ boxId: { type: "string", description: "The order's current box id, from list_orders." }, venue: { type: "string", enum: ["auto", "lithos-v2"], description: "lithos-v2 for a row of list_orders.lithosV2Orders; else auto (the default)." }, ergopay: P.ergopay }, ["boxId"]),
    run: async (args, ctx) => {
      allowAction(ctx, "cancel");
      const boxId = String(args.boxId ?? "").trim().toLowerCase();
      if (!HEX64.test(boxId)) throw new PolicyRefusal("boxId must be 64 hex characters");
      const venue = args.venue == null || args.venue === "" ? "auto" : String(args.venue);
      if (venue !== "auto" && venue !== "lithos-v2") throw new PolicyRefusal('venue must be "auto" or "lithos-v2"');
      if (args.ergopay === true) return viaErgoPay(ctx, "build_cancel_order", { boxId, ...(venue === "lithos-v2" ? { venue } : {}) });
      // The agent's own key signs a V2 cancel only in the reduced form the V2 route makes on request (key.ts reducedOf).
      const v2 = { venue: "lithos-v2", ...(ctx.config.signer === "key" ? { reduced: true } : {}) };
      const ask = (lithosV2: boolean) => ctx.remote.call("build_cancel_order", { boxId, ...(lithosV2 ? v2 : {}), ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      let built = await ask(venue === "lithos-v2");
      if (ld2OrderInput(built?.unsigned, boxId)) {
        // Found by auto: built once more by the V2 route, for the reduced form the key signs.
        if (venue === "auto" && ctx.config.signer === "key" && typeof built?.reduced !== "string") built = await ask(true);
        return ld2Cancel(ctx, boxId, built);
      }
      if (venue === "lithos-v2") throw new PolicyRefusal("nothing was signed: the box is not a LithosDex V2 order");
      const net = flows(ctx, built.unsigned, cancelRule(boxId, ORDER_MINER_FEE), "the cancel");
      return finish(ctx, { kind: "cancel", summary: `cancel order ${boxId.slice(0, 8)}`, unsigned: built.unsigned, net, spends: { cancels: boxId } });
    },
  },
  {
    name: "dca_plan",
    title: "DCA plan",
    kind: "dca",
    description: "Starts a DCA plan: `amount` sold in `parts` equal parts, one every `intervalBlocks` blocks (a block is about 2 minutes; the endpoint names its minimum between parts, an hour unless it says less), each through Smart Route by ErgoDEX's executor, one payout at the end. One signature locks the whole amount and the executor fees in the order; cancel_order returns what is left. Hourly for a week: parts 168, intervalBlocks 30. With `conditions` a part runs only while all of them hold (RSI, moving averages, price), judged by ErgoDEX's executor, so this wallet need not stay online; the contract itself keeps the price cap, the expiry and the refund, not the conditions. This tool signs at once: before a plan with conditions read get_dca_quote with the same terms and tell the owner, in their language, what its `tellTheOwner` says (it can wait up to a year with the whole amount locked and may trade nothing), and go on only after their yes. The whole amount counts against the per-transaction limit.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to accumulate"), amount: P.raw("Total amount to sell over the plan"), parts: { type: "integer", minimum: 2, maximum: 1000 }, intervalBlocks: { type: "integer", minimum: DCA_MIN_INTERVAL_BLOCKS }, capBps: { type: "integer", enum: [1000, 2500, 5000], description: "Price cap; default 2500. The owner's cap applies." }, conditions: CONDITIONS_SCHEMA, priceOf: PRICE_OF_SCHEMA, waitBlocks: WAIT_BLOCKS_SCHEMA, ergopay: P.ergopay }, ["sell", "buy", "amount", "parts", "intervalBlocks"]),
    run: async (args, ctx) => {
      allowAction(ctx, "dca");
      const sell = assetId(args, "sell");
      const buy = assetId(args, "buy");
      allowTokens(ctx, sell, buy);
      const amount = rawAmount(args, "amount");
      const parts = wholeNumber(args, "parts", null, 2, 1_000);
      const intervalBlocks = wholeNumber(args, "intervalBlocks", null, DCA_MIN_INTERVAL_BLOCKS, 66_960);
      const capBps = wholeNumber(args, "capBps", 2_500, 1_000, 5_000);
      if (capBps > ctx.config.maxDcaCapBps) throw new PolicyRefusal(`price cap ${capBps} bps is over the owner's cap of ${ctx.config.maxDcaCapBps} bps`);
      preflightErg(ctx, sell, amount);
      const cond = planConditions(args, intervalBlocks, parts);
      const request: Args = { sell, buy, amount: amount.toString(), parts, intervalBlocks, capBps, ...(cond ? { conditions: conditionsJson(cond.conditions), priceOf: cond.base, waitBlocks: cond.waitBlocks } : {}) };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_dca_plan", request);
      const built = await ctx.remote.call("build_dca_plan", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      const quote = built?.quote ?? {};
      if (!same(quote.assetIn, sell) || !same(quote.assetOut, buy) || !same(quote.amountInRaw, amount) || quote.parts !== parts || quote.intervalBlocks !== intervalBlocks
        || !/^[1-9]\d*$/.test(String(quote.priceNum)) || !/^[1-9]\d*$/.test(String(quote.priceDenom)) || !/^\d+$/.test(String(quote.partOutRaw))) {
        throw new PolicyRefusal("nothing was signed: the plan's quote is not for this request");
      }
      // The cap is today's part price less at most capBps, per part sold (as the builder computes it).
      const part = amount / BigInt(parts);
      if (BigInt(quote.priceDenom) !== part || BigInt(quote.priceNum) < (BigInt(quote.partOutRaw) * 10_000n) / BigInt(10_000 + capBps)) {
        throw new PolicyRefusal("nothing was signed: the plan's price cap is looser than asked");
      }
      // The order ends with its last period, and for parts under an hour apart a few blocks later (dca3.ts graceBlocks).
      const expiryBlocks = cond ? cond.waitBlocks : parts * intervalBlocks + graceBlocks(intervalBlocks);
      const net = flows(ctx, built.unsigned, v3OrderRule({
        owner: ctx.config.address,
        givenId: sell,
        takenId: buy,
        givenRaw: amount,
        price: { num: BigInt(quote.priceNum), den: BigInt(quote.priceDenom) },
        priceRule: { underBps: 200 },
        expiryBlocks,
        executors: OUR_EXECUTORS,
        // The register is written here from what was asked and must be the one in the order.
        ...(cond ? { conditional: { parts, longs: (start: number) => condLongs({ start, interval: intervalBlocks, parts, total: amount, base: cond.base, conditions: cond.conditions }) } } : { schedule: { intervalBlocks, parts } }),
        minerFee: ORDER_MINER_FEE,
        ergExtra: orderSignErg(sell, parts),
      }), "the plan");
      return finish(ctx, { kind: "dca", summary: `DCA: ${amount} of ${sell.slice(0, 8)} into ${buy.slice(0, 8)}, ${parts} parts every ${intervalBlocks} blocks${cond ? `, only while ${cond.conditions.map(conditionShort).join(" and ")}` : ""}`, unsigned: built.unsigned, net, spends: [], extra: { orderId: built.orderId ?? null, partRaw: String(part), executorFeeRaw: quote.feeRaw ?? null, planDays: Number((expiryBlocks / 720).toFixed(2)), ...(Array.isArray(quote.tellTheOwner) ? { tellTheOwner: quote.tellTheOwner.filter((line: unknown) => typeof line === "string").slice(0, 16) } : {}) } });
    },
  },
  {
    name: "stop_order",
    title: "Stop or OCO order",
    kind: "stop",
    description: "Places a stop (with `takeProfit`, an OCO) between ERG and a token: ErgoDEX's executor sells when the market crosses the stop, never under the floor. Prices are TOKEN per ERG as text. Checked here: the stop and the take profit are the prices asked, the floor is the stop less the slippage, the stop is still below the market (it does not trigger at once), and the order box is the pinned order contract of this wallet with exactly these terms and the ErgoDEX executor alone.",
    inputSchema: object({ sell: P.asset("The asset to sell when the stop triggers"), buy: P.asset("The asset to receive (one side is ERG)"), amount: P.raw("Amount to sell"), stop: { type: "string", description: "Stop price as text, TOKEN per ERG (how many tokens 1 ERG buys), also when the token is priced in ERG: a stop at 0.03 ERG per RSN is \"33.333333\". Selling a token it is above the market number; selling ERG, below." }, takeProfit: { type: "string", description: "Optional take profit, TOKEN per ERG: makes it an OCO." }, slippageBps: { type: "integer", description: "How far under the stop the sale may go (the order's floor): 200, 500, 1000 or 2000. The owner's slippage cap applies: more is refused, and no stop is placed while the cap is under 200. Default 500, or the largest of these the cap allows." }, expiryBlocks: { type: "integer", description: "Blocks until it expires (720 a day); 0 or omitted: the longest." }, ergopay: P.ergopay }, ["sell", "buy", "amount", "stop"]),
    run: async (args, ctx) => {
      allowAction(ctx, "stop");
      const sell = assetId(args, "sell");
      const buy = assetId(args, "buy");
      allowTokens(ctx, sell, buy);
      if ((sell === ERG_ID) === (buy === ERG_ID)) throw new PolicyRefusal("a stop is between ERG and a token: one side must be ERG");
      const amount = rawAmount(args, "amount");
      const expiryBlocks = wholeNumber(args, "expiryBlocks", 0, 0, 3 * 262_800);
      const asked = askedStop(ctx, args, sell, buy, "slippageBps");
      const { slippageBps } = asked;
      preflightErg(ctx, sell, amount);
      const request: Args = { sell, buy, amount: amount.toString(), stop: asked.stopText, expiryBlocks, slippageBps, ...(asked.tpText ? { takeProfit: asked.tpText } : {}) };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_stop_order", request);
      const built = await ctx.remote.call("build_stop_order", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      const quote = built?.quote ?? {};
      const { stop, floor, tp } = readStop(quote, { sell, buy, amount, asked });
      const net = flows(ctx, built.unsigned, v3OrderRule({
        owner: ctx.config.address,
        givenId: sell,
        takenId: buy,
        givenRaw: amount,
        price: floor,
        priceRule: "exact",
        expiryBlocks: limitExpiryBlocks(expiryBlocks),
        executors: OUR_EXECUTORS,
        protect: { stop, tp, confirmBlocks: quote.confirmBlocks },
        minerFee: ORDER_MINER_FEE,
        ergExtra: orderSignErg(sell),
      }), "the stop");
      return finish(ctx, { kind: "stop", summary: `stop: sell ${amount} of ${sell.slice(0, 8)} at ${quote.stopPrice}, floor ${quote.floorPrice}`, unsigned: built.unsigned, net, spends: [], extra: { orderId: built.orderId ?? null, stopPrice: quote.stopPrice, floorPrice: quote.floorPrice, takeProfitPrice: quote.tpPrice ?? null, slippageBps } });
    },
  },
  {
    name: "protected_buy",
    title: "Buy and protect in one transaction",
    kind: "swap",
    description: "A market buy whose bought asset goes straight into a stop (with `takeProfit`, an OCO) in the same transaction: one signature, all of it or nothing. Use it to buy when the owner also names a stop; for what the wallet already holds use stop_order. `sell` is what is paid (ERG for a token, or a stablecoin for ERG). The bought asset stands in the order, not in the wallet, until it sells or cancel_order returns it. Needs both action kinds, swap and stop, allowed by the owner. Checked here: every leg pays what its venue box pays, the order box is the pinned order contract of this wallet holding exactly what the swap buys, with the stop, take profit and floor asked and our executor alone, and the wallet gives the amount and the fees, nothing else.",
    inputSchema: object({ sell: P.asset("The asset to pay with: ERG, or a stablecoin when buying ERG"), buy: P.asset("The asset to buy and protect (one side is ERG)"), amount: P.raw("Amount to pay"), stop: { type: "string", description: "Stop price as text, TOKEN per ERG (how many tokens 1 ERG buys): sell the bought token if it falls to 0.03 ERG is \"33.333333\". For a bought token it is above the market number; for bought ERG, below." }, takeProfit: { type: "string", description: "Optional take profit, TOKEN per ERG: makes it an OCO." }, stopSlippageBps: { type: "integer", description: "How far under the stop the sale may go (the order's floor): 200, 500, 1000 or 2000, within the owner's slippage cap. Default 500, or the largest of these the cap allows." }, minOutRaw: { type: "string", description: "Optional floor of the buy: refuse when it brings less (raw units of `buy`)." }, expiryBlocks: { type: "integer", description: "Blocks until the stop expires (720 a day); 0 or omitted: the longest." }, ergopay: P.ergopay }, ["sell", "buy", "amount", "stop"]),
    run: async (args, ctx) => {
      // Two actions in one transaction: the owner's word for both.
      allowAction(ctx, "swap");
      allowAction(ctx, "stop");
      const sell = assetId(args, "sell");
      const buy = assetId(args, "buy");
      allowTokens(ctx, sell, buy);
      if ((sell === ERG_ID) === (buy === ERG_ID)) throw new PolicyRefusal("a stop is between ERG and a token: one side must be ERG");
      const amount = rawAmount(args, "amount");
      const expiryBlocks = wholeNumber(args, "expiryBlocks", 0, 0, 3 * 262_800);
      // The stop sells what the swap buys, for what the swap pays.
      const asked = askedStop(ctx, args, buy, sell, "stopSlippageBps");
      const least = args.minOutRaw != null && args.minOutRaw !== "" ? rawAmount(args, "minOutRaw") : null;
      preflightErg(ctx, sell, amount);
      const request: Args = { sell, buy, amount: amount.toString(), stop: asked.stopText, stopSlippageBps: asked.slippageBps, expiryBlocks, ...(asked.tpText ? { takeProfit: asked.tpText } : {}), ...(least != null ? { minOutRaw: least.toString() } : {}) };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_protected_buy", request);
      const built = await ctx.remote.call("build_protected_buy", { ...request, ...wallet(ctx.config), minerFee: Number(SWAP_MINER_FEE) });
      const quote = built?.quote ?? {};
      const legs: { venueId?: unknown; amountInRaw?: unknown; amountOutRaw?: unknown; priceImpactBps?: unknown }[] = Array.isArray(quote.legs) ? quote.legs : [];
      if (ctx.config.signer === "key") refuseUnreadable(ctx, built?.unsigned, legs);
      if (!same(quote.assetIn, sell) || !same(quote.assetOut, buy) || !same(quote.amountInRaw, amount)) throw new PolicyRefusal("nothing was signed: the quote is not for this request");
      if (legs.length === 0 || legs.length > 8) throw new PolicyRefusal("nothing was signed: the route cannot be read");
      const out = digitsOf(quote.amountOutRaw, "output");
      if (out <= 0n || legs.reduce((sum, leg) => sum + digitsOf(leg.amountInRaw, "legs"), 0n) !== amount || legs.reduce((sum, leg) => sum + digitsOf(leg.amountOutRaw, "legs"), 0n) !== out) throw new PolicyRefusal("nothing was signed: the route's parts do not add up to the quote");
      if (least != null && out < least) throw new PolicyRefusal(`nothing was signed: the price moved, it now buys ${out}, under your floor ${least}`);
      const impact = Math.max(0, ...legs.map((leg) => (typeof leg.priceImpactBps === "number" ? leg.priceImpactBps : 0)));
      if (impact > ctx.config.maxPriceImpactBps) throw new PolicyRefusal(`price impact ${impact} bps is over the owner's cap of ${ctx.config.maxPriceImpactBps} bps: trade a smaller amount`);
      const guard = built?.protect ?? {};
      const { stop, floor, tp } = readStop(guard, { sell: buy, buy: sell, amount: out, asked });
      const net = flows(ctx, built.unsigned, boughtOrderRule({
        order: {
          owner: ctx.config.address,
          givenId: buy,
          takenId: sell,
          givenRaw: out,
          price: floor,
          priceRule: "exact",
          expiryBlocks: limitExpiryBlocks(expiryBlocks),
          executors: OUR_EXECUTORS,
          protect: { stop, tp, confirmBlocks: guard.confirmBlocks },
          minerFee: SWAP_MINER_FEE,
          ergExtra: orderSignErg(buy),
        },
        paid: { assetId: sell, amount },
        swapErgExtra: swapErgExtra(legs.map((leg) => String(leg.venueId)), false, buy),
      }), "the protected buy");
      // Besides the wallet and its order: the venues of the route and one network fee, nobody else.
      const orderTree = v3OrderTree(addressTree(ctx.config.address) ?? "");
      const stranger = swapOutputsRefusal(built.unsigned, new Set([...ownTrees(ctx.config), ...(orderTree ? [orderTree] : [])]), SWAP_MINER_FEE, legs.some((leg) => leg.venueId === "machina-v1"), ctx.config.pools);
      if (stranger) throw new PolicyRefusal(`nothing was signed: ${stranger}`);
      const spent = built.unsigned as { inputs?: Box[]; dataInputs?: Box[] };
      const price = own(() => checkSwapPrice({ assetIn: sell, assetOut: buy, amountInRaw: quote.amountInRaw, legs: quote.legs }, spent.inputs as never, ctx.config.maxSlippageBps, ctx.config.uncheckedVenues, (Array.isArray(spent.dataInputs) ? spent.dataInputs : []) as never));
      return finish(ctx, { kind: "swap", summary: `buy ${out} of ${buy.slice(0, 8)} for ${amount} of ${sell.slice(0, 8)}, protected: stop at ${guard.stopPrice}, floor ${guard.floorPrice}${tp ? `, take profit ${guard.tpPrice}` : ""}`, unsigned: built.unsigned, net, ...venuesOf(price, buy), extra: { orderId: built.orderId ?? null, amountOutRaw: String(out), boughtStandsIn: "the order, not the wallet", stopPrice: guard.stopPrice, floorPrice: guard.floorPrice, takeProfitPrice: guard.tpPrice ?? null, stopSlippageBps: asked.slippageBps, priceImpactBps: impact, venues: legs.map((leg) => leg.venueId), priceCheck: price.legs } });
    },
  },
  {
    name: "smart_order",
    title: "Smart order",
    kind: "smart",
    description: "For a large swap that get_quote offers as `smartOrder`: an order v3 ErgoDEX's executor fills venue by venue over a few blocks with a guaranteed minimum and one payout. Checked here like a limit order, with the guarantee as its price.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to buy"), amount: P.raw("Amount to sell"), slippageBps: { type: "integer" }, ergopay: P.ergopay }, ["sell", "buy", "amount"]),
    run: async (args, ctx) => {
      allowAction(ctx, "smart");
      const sell = assetId(args, "sell");
      const buy = assetId(args, "buy");
      allowTokens(ctx, sell, buy);
      const amount = rawAmount(args, "amount");
      const slippageBps = wholeNumber(args, "slippageBps", 50, 0, 5_000);
      if (slippageBps > ctx.config.maxSlippageBps) throw new PolicyRefusal(`slippage ${slippageBps} bps is over the owner's cap of ${ctx.config.maxSlippageBps} bps`);
      preflightErg(ctx, sell, amount);
      const request: Args = { sell, buy, amount: amount.toString(), slippageBps };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_smart_order", request);
      const built = await ctx.remote.call("build_smart_order", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      const offer = built?.offer ?? {};
      if (!/^[1-9]\d*$/.test(String(offer.minOutRaw)) || !Number.isInteger(offer.expiryBlocks) || !same(built?.order?.sell, sell) || !same(built?.order?.buy, buy) || !same(built?.order?.amountRaw, amount)) {
        throw new PolicyRefusal("nothing was signed: the offer is not for this request");
      }
      // The guarantee is the offer's own output less at most the slippage asked for (one raw unit of rounding), and it stands for a day at most.
      if (BigInt(offer.minOutRaw) * 10_000n + 10_000n < digitsOf(offer.amountOutRaw, "output") * BigInt(10_000 - slippageBps)) throw new PolicyRefusal("nothing was signed: the guaranteed minimum is further under the offer than the slippage asked for");
      if (offer.expiryBlocks < 1 || offer.expiryBlocks > SMART_MAX_EXPIRY_BLOCKS) throw new PolicyRefusal(`nothing was signed: the order would stand for ${offer.expiryBlocks} blocks, over ${SMART_MAX_EXPIRY_BLOCKS}`);
      const net = flows(ctx, built.unsigned, v3OrderRule({
        owner: ctx.config.address,
        givenId: sell,
        takenId: buy,
        givenRaw: amount,
        price: { num: BigInt(offer.minOutRaw), den: amount },
        priceRule: "atLeast",
        expiryBlocks: offer.expiryBlocks,
        executors: OUR_EXECUTORS,
        minerFee: ORDER_MINER_FEE,
        ergExtra: orderSignErg(sell),
      }), "the order");
      return finish(ctx, { kind: "smart", summary: `smart order: sell ${amount} of ${sell.slice(0, 8)} for at least ${offer.minOutRaw} of ${buy.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [], extra: { orderId: built.orderId ?? null, minOutRaw: String(offer.minOutRaw) } });
    },
  },
  {
    name: "lithos_order",
    title: "LithosDex protected swap",
    kind: "swap",
    description: "Places a LithosDex V2 protected swap order. It fills only in a Lithos block's batch, one price per side, never under its minimum; a 0.022 ERG execution fee is locked in the order. Counts as the owner's swap action. list_orders shows it in lithosV2Orders; cancel_order with venue lithos-v2 takes it back. Checked here: the pinned order contract, this wallet's key and payout, the exact terms, and the minimum against the hub pools within the owner's slippage cap.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to buy"), amount: P.raw("Amount to sell"), slippageBps: { type: "integer", description: "Floor under the expected output; default 50. The owner's cap applies." }, minOutRaw: { type: "string", description: "Optional floor in raw units of `buy`, in place of the slippage one." }, expiryBlocks: { type: "integer", minimum: 10, maximum: 262_800, description: "Blocks until it expires (720 a day); default 720." }, publicAfterBlocks: { type: "integer", minimum: 0, description: "From this many blocks on a normal block may fill it for 0.003 ERG more; default 0, Lithos blocks only." }, ergopay: P.ergopay }, ["sell", "buy", "amount"]),
    run: async (args, ctx) => {
      allowAction(ctx, LD2_ACTION.swap);
      const { sell, buy } = ld2Pair(ctx, args);
      const amount = rawAmount(args, "amount");
      const slippageBps = ld2Slippage(ctx, args);
      const minOutRaw = args.minOutRaw != null && args.minOutRaw !== "" ? rawAmount(args, "minOutRaw") : null;
      const expiryBlocks = wholeNumber(args, "expiryBlocks", LD2_DEFAULTS.swapExpiryBlocks, 10, LD2_DEFAULTS.maxLimitExpiryBlocks);
      const publicAfterBlocks = wholeNumber(args, "publicAfterBlocks", 0, 0, expiryBlocks - 1);
      preflightErg(ctx, sell, amount);
      const request: Args = { sell, buy, amount: amount.toString(), slippageBps, expiryBlocks, publicAfterBlocks, ...(minOutRaw != null ? { minOutRaw: minOutRaw.toString() } : {}) };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_lithos_order", request);
      const built = await ctx.remote.call("build_lithos_order", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      return ld2Placed(ctx, built, { kind: "swap", sell, buy, amount, expiryBlocks, slippageBps, minOutRaw, publicAfterBlocks });
    },
  },
  {
    name: "lithos_twap",
    title: "LithosDex TWAP stream",
    kind: "dca",
    description: "Places a LithosDex V2 TWAP stream. It sells `amount` in `chunks` equal parts (amount / chunks each, rounded down), one per Lithos block at least `intervalBlocks` apart, each with its own floor; one 0.022 ERG execution fee per chunk is locked. Counts as the owner's dca action. cancel_order with venue lithos-v2 returns what is left. Checked here like lithos_order, chunk by chunk.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to buy"), amount: P.raw("Total amount to sell"), chunks: { type: "integer", minimum: 1, maximum: 720, description: "Equal parts; default 24." }, intervalBlocks: { type: "integer", minimum: 1, maximum: 10_000, description: "Least blocks between two parts; default 1." }, slippageBps: { type: "integer", description: "Each part's floor under its quote now; default 50. The owner's cap applies." }, minOutRaw: { type: "string", description: "Optional floor for the whole amount in raw units of `buy`; each part gets its share." }, expiryBlocks: { type: "integer", minimum: 10, maximum: 262_800, description: "Blocks until it expires; default max(720, chunks x max(intervalBlocks, 6) x 5)." }, ergopay: P.ergopay }, ["sell", "buy", "amount"]),
    run: async (args, ctx) => {
      allowAction(ctx, LD2_ACTION.twap);
      const { sell, buy } = ld2Pair(ctx, args);
      const amount = rawAmount(args, "amount");
      const chunks = wholeNumber(args, "chunks", LD2_DEFAULTS.streamChunks, 1, LD2_DEFAULTS.maxStreamChunks);
      const intervalBlocks = wholeNumber(args, "intervalBlocks", LD2_DEFAULTS.minInterval, 1, 10_000);
      const slippageBps = ld2Slippage(ctx, args);
      const minOutRaw = args.minOutRaw != null && args.minOutRaw !== "" ? rawAmount(args, "minOutRaw") : null;
      // LithosDex's reference client's default, asked for by number so the order's expiry can be read as asked.
      const fallbackExpiry = Math.min(Math.max(LD2_DEFAULTS.swapExpiryBlocks, chunks * Math.max(intervalBlocks, 6) * 5), LD2_DEFAULTS.maxLimitExpiryBlocks);
      const expiryBlocks = wholeNumber(args, "expiryBlocks", fallbackExpiry, 10, LD2_DEFAULTS.maxLimitExpiryBlocks);
      if (amount / BigInt(chunks) <= 0n) throw new PolicyRefusal("amount is too small: less than one raw unit per chunk");
      preflightErg(ctx, sell, amount);
      const request: Args = { sell, buy, amount: amount.toString(), chunks, intervalBlocks, slippageBps, expiryBlocks, ...(minOutRaw != null ? { minOutRaw: minOutRaw.toString() } : {}) };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_lithos_twap", request);
      const built = await ctx.remote.call("build_lithos_twap", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      return ld2Placed(ctx, built, { kind: "twap", sell, buy, amount, expiryBlocks, slippageBps, minOutRaw, chunks, intervalBlocks });
    },
  },
  {
    name: "lithos_limit_order",
    title: "LithosDex partial limit",
    kind: "limit",
    description: "Places a LithosDex V2 partial limit order. It rests until Lithos blocks clear it at `price` or better, in up to `maxFills` fills; one 0.022 ERG execution fee per possible fill is locked, unused ones come back. Counts as the owner's limit action. Checked here like limit_order: the exact price, amount, fills and expiry on the pinned order contract of this wallet, and not under the market.",
    inputSchema: object({ sell: P.asset("The asset to sell"), buy: P.asset("The asset to buy"), amount: P.raw("Amount to sell"), price: { type: "string", description: "Units of `buy` for 1 unit of `sell`, human units, as text (as limit_order reads it)." }, maxFills: { type: "integer", minimum: 1, maximum: 100, description: "Most fills; 1 is all or nothing. Default 10." }, intervalBlocks: { type: "integer", minimum: 1, maximum: 10_000, description: "Least blocks between two fills; default 1." }, expiryBlocks: { type: "integer", minimum: 10, maximum: 262_800, description: "Blocks until it expires (720 a day); default 21600 (30 days)." }, ergopay: P.ergopay }, ["sell", "buy", "amount", "price"]),
    run: async (args, ctx) => {
      allowAction(ctx, LD2_ACTION.limit);
      const { sell, buy } = ld2Pair(ctx, args);
      const amount = rawAmount(args, "amount");
      const price = priceText(args.price);
      const ratio = priceRatio(price, ctx.config.tokens.get(sell) as number, ctx.config.tokens.get(buy) as number);
      if (!ratio) throw new PolicyRefusal("price must be a positive decimal with at most 12 places, as text");
      // What the whole amount buys at least at this price, as build_lithos_limit computes it (rounded up).
      const floor = ceilDiv(amount * ratio.num, ratio.den);
      if (floor < 1n) throw new PolicyRefusal("amount is too small: at this price it buys less than 1 raw unit");
      const maxFills = wholeNumber(args, "maxFills", LD2_DEFAULTS.limitFills, 1, LD2_DEFAULTS.maxLimitFills);
      const intervalBlocks = wholeNumber(args, "intervalBlocks", LD2_DEFAULTS.minInterval, 1, 10_000);
      const expiryBlocks = wholeNumber(args, "expiryBlocks", LD2_DEFAULTS.limitExpiryBlocks, 10, LD2_DEFAULTS.maxLimitExpiryBlocks);
      const request: Args = { sell, buy, amount: amount.toString(), price, maxFills, intervalBlocks, expiryBlocks };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_lithos_limit", request);
      preflightErg(ctx, sell, amount);
      if (ctx.config.signer === "key") await limitAgainstMarket(ctx, sell, buy, amount, ratio);
      const built = await ctx.remote.call("build_lithos_limit", { ...request, ...wallet(ctx.config), minerFee: Number(ORDER_MINER_FEE) });
      return ld2Placed(ctx, built, { kind: "limit", sell, buy, amount, expiryBlocks, price, floor, maxFills, intervalBlocks });
    },
  },
  {
    name: "pool_create",
    title: "Create a Full range pool",
    kind: "pool",
    description: `Opens a Full range pool for a pair that has none at this fee tier: two transactions (the pool's NFT, then the pool with both amounts), each checked, signed and sent in turn in live mode. ERG FLOOR: ${POOL_FLOOR}. The ratio of the amounts sets the opening price: read the market first. In dry-run only the first transaction can be built and checked.`,
    inputSchema: object({ tokenX: P.asset("First asset (ERG here when the pool has ERG)"), tokenY: P.asset("Second asset"), amountX: P.raw("Amount of tokenX; when it is ERG, more than 2400000000 (2.4 ERG), of which 2.4 ERG stays in the pool for good"), amountY: P.raw("Amount of tokenY"), feeBps: { type: "number", description: "A fee tier of get_pool_fee_tiers, in basis points (30 = 0.3 %)." } }, ["tokenX", "tokenY", "amountX", "amountY", "feeBps"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const xId = assetId(args, "tokenX");
      const yId = assetId(args, "tokenY");
      allowTokens(ctx, xId, yId);
      const x = rawAmount(args, "amountX");
      const y = rawAmount(args, "amountY");
      // Before anything is built or minted: a pool that cannot open would leave a minted NFT and a spent fee.
      const ergSide = xId === ERG_ID ? x : yId === ERG_ID ? y : null;
      if (ergSide != null && ergSide <= CP_RENT_FLOOR_NANO.n2t) throw new PolicyRefusal(`nothing was built: ${nanoText(ergSide)} ERG is not enough, ${POOL_FLOOR}.`);
      const pool: Args = { tokenX: xId, tokenY: yId, amountX: x.toString(), amountY: y.toString(), feeBps: Number(args.feeBps) };
      // The second transaction is what moves the amounts: its limits are checked before the first is signed.
      const both = await valueOut(ctx, new Map([[xId, -x], [yId, xId === yId ? 0n : -y]]));
      if (both > ctx.config.maxErgPerTx) throw new PolicyRefusal(`the pool would take ${nanoText(both)} ERG out of the wallet; the owner's limit is ${nanoText(ctx.config.maxErgPerTx)} ERG per transaction`);
      const minted = await ctx.remote.call("build_pool_create", { ...pool, step: "mint", ...wallet(ctx.config) });
      const nftId = String(minted?.nftId ?? "");
      const firstInput = (minted?.unsigned as { inputs?: { boxId?: string }[] } | null)?.inputs?.[0]?.boxId;
      if (!HEX64.test(nftId) || nftId !== firstInput) throw new PolicyRefusal("nothing was signed: the pool NFT is not this transaction's own");
      const mint = await finish(ctx, { kind: "pool", summary: `new pool ${xId.slice(0, 8)}/${yId.slice(0, 8)}, step 1 of 2: mint the pool NFT`, unsigned: minted.unsigned, net: flows(ctx, minted.unsigned, cpMintRule(), "the new pool"), spends: [], extra: { nftId } });
      if (mint.status !== "sent") return { ...mint, step: 1, steps: 2, note: `${String(mint.note)} Step 2 (the pool itself) is built only after step 1 is on its way.` };
      const created = await ctx.remote.call("build_pool_create", { ...pool, step: "create", nftId, ...wallet(ctx.config) });
      const create = await finish(ctx, { kind: "pool", summary: `new pool ${xId.slice(0, 8)}/${yId.slice(0, 8)}, step 2 of 2: open the pool`, unsigned: created.unsigned, net: flows(ctx, created.unsigned, cpCreateRule({ xId, yId, x, y, nftId }), "the new pool"), spends: [], unvalued: [nftId], extra: { poolId: created.poolId ?? nftId, lpId: created.lpId ?? null } });
      return { ...create, step: 2, steps: 2, mintTxId: mint.txId };
    },
  },
  {
    name: "v3_position",
    title: "Open a Concentrated (V3) position",
    kind: "pool",
    description: "Opens a Concentrated (V3) liquidity position: liquidity that works while the price is inside a range. With ERG in the pair, ERG is tokenX. Prices are whole units of tokenY for 1 whole unit of tokenX; feePpm is a tier of get_pool_fee_tiers; name ONE amount, the other follows from the range and the current price. A wide range (for example half to double the current price) is the way to provide liquidity with less than the 2.4 ERG a Full range pool needs. Checked here: the position box stands under the pinned range contract with exactly the planned amounts, range and fee, the side you named is the amount you named, and the wallet gets the position's key. Afterwards v3_positions shows it by its positionId; v3_collect takes its fees, v3_adjust adds or removes, v3_close takes everything back.",
    inputSchema: object({ tokenX: P.asset("First asset (ERG here when the pair has ERG)"), tokenY: P.asset("Second asset"), priceLower: { type: "string", description: "Lower bound of the range, tokenY per tokenX, whole units, as text." }, priceUpper: { type: "string", description: "Upper bound of the range, tokenY per tokenX, whole units, as text." }, amountX: P.raw("Amount of tokenX (this or amountY)"), amountY: P.raw("Amount of tokenY (this or amountX)"), feePpm: { type: "integer", description: "Pool fee in parts per million (3000 = 0.3 %)." } }, ["tokenX", "tokenY", "priceLower", "priceUpper", "feePpm"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const tokenX = assetId(args, "tokenX");
      const tokenY = assetId(args, "tokenY");
      allowTokens(ctx, tokenX, tokenY);
      const side = args.amountX != null && args.amountX !== "" ? "x" : "y";
      if ((args.amountX != null && args.amountX !== "") === (args.amountY != null && args.amountY !== "")) throw new PolicyRefusal("give exactly one of amountX and amountY");
      const named = rawAmount(args, side === "x" ? "amountX" : "amountY");
      const feePpm = wholeNumber(args, "feePpm", null, 1, 999_999);
      const range: Args = { tokenX, tokenY, priceLower: String(args.priceLower ?? ""), priceUpper: String(args.priceUpper ?? ""), [side === "x" ? "amountX" : "amountY"]: named.toString(), feePpm };
      const plan = await ctx.remote.call("get_v3_position_quote", range);
      const whole = (value: unknown) => {
        if (!/^\d+$/.test(String(value ?? ""))) throw new PolicyRefusal("nothing was signed: the position plan cannot be read");
        return BigInt(String(value));
      };
      const shown = { tokenX, tokenY, x: whole(plan?.x), y: whole(plan?.y), vx: whole(plan?.vx), vy: whole(plan?.vy), feePpm: BigInt(feePpm) };
      // The side that was named is the amount that was named; the other one is the plan's and is capped by the limits below.
      if (!same(plan?.tokenX, tokenX) || !same(plan?.tokenY, tokenY) || plan?.feePpm !== feePpm || (side === "x" ? shown.x : shown.y) !== named) throw new PolicyRefusal("nothing was signed: the position plan is not for this request");
      rangeAsAsked(shown, range, ctx.config.tokens.get(tokenX) as number, ctx.config.tokens.get(tokenY) as number);
      const built = await ctx.remote.call("build_v3_position", { ...range, expect: { x: shown.x.toString(), y: shown.y.toString() }, ...wallet(ctx.config), minerFee: Number(POSITION_MINER_FEE) });
      const net = flows(ctx, built.unsigned, clCreateRule(shown, POSITION_MINER_FEE), "the position");
      return finish(ctx, { kind: "pool", summary: `V3 position ${tokenX.slice(0, 8)}/${tokenY.slice(0, 8)}, range ${String(range.priceLower)} to ${String(range.priceUpper)}`, unsigned: built.unsigned, net, spends: [], extra: { positionId: built.positionId ?? null, priceCurrent: plan.priceCurrent ?? null, xRaw: shown.x.toString(), yRaw: shown.y.toString() } });
    },
  },
  {
    name: "pool_deposit",
    title: "Add liquidity to a Full range pool",
    kind: "pool",
    description: "Adds liquidity to an existing Full range pool (cp-v1): one side and its amount, the other follows the pool's ratio. Checked here on the pool box the transaction spends: the wallet gives at most that plan and gets at least its LP tokens.",
    inputSchema: object({ poolId: { type: "string", description: "Pool id (64 hex) of a cp-v1 pool, from list_pools." }, side: { type: "string", enum: ["x", "y"], description: "Which side `amount` is of, as list_pools orders the pool." }, amount: P.raw("Amount of that side") }, ["poolId", "side", "amount"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const ids = await poolIds(ctx, args);
      const side = args.side === "y" ? "y" : "x";
      const amount = rawAmount(args, "amount");
      const built = await ctx.remote.call("build_pool_deposit", { poolId: ids.poolId, side, amount: amount.toString(), ...wallet(ctx.config) });
      const poolBox = ownPoolBox(ctx, built?.unsigned, ids);
      const net = flows(ctx, built.unsigned, cpDepositRule(ids, side, amount), "the deposit");
      return finish(ctx, { kind: "pool", summary: `deposit ${amount} (side ${side}) into pool ${ids.poolId.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [poolBox] });
    },
  },
  {
    name: "pool_redeem",
    title: "Withdraw liquidity from a Full range pool",
    kind: "pool",
    description: "Withdraws liquidity from a Full range pool (cp-v1): `lp` LP tokens in, both assets back at the pool's ratio. Checked here on the pool box the transaction spends.",
    inputSchema: object({ poolId: { type: "string", description: "Pool id (64 hex) of a cp-v1 pool, from list_pools." }, lp: P.raw("LP tokens to redeem") }, ["poolId", "lp"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const ids = await poolIds(ctx, args);
      const lp = rawAmount(args, "lp");
      const built = await ctx.remote.call("build_pool_redeem", { poolId: ids.poolId, lp: lp.toString(), ...wallet(ctx.config) });
      const poolBox = ownPoolBox(ctx, built?.unsigned, ids);
      const net = flows(ctx, built.unsigned, cpRedeemRule(ids, lp), "the withdrawal");
      return finish(ctx, { kind: "pool", summary: `redeem ${lp} LP of pool ${ids.poolId.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [poolBox], unvalued: [ids.lpId] });
    },
  },
  {
    name: "v3_positions",
    title: "The wallet's Concentrated (V3) positions",
    kind: "status",
    description: "The Concentrated (V3) positions this wallet holds, read through ErgoDEX's list_v3_positions with the wallet's own addresses: each with its positionId, pair, range and current price, whether it is in range, the pooled amounts and the uncollected fees (raw and whole units), withdrawOnly, inFlight, what can be done now and maxRemovePercent. Collect fees with v3_collect, add or remove with v3_adjust, close with v3_close.",
    inputSchema: object({}),
    run: async (_args, ctx) => {
      const listed = await ctx.remote.call("list_v3_positions", wallet(ctx.config));
      // The remote names its own build tools; here they are this wallet's actions.
      if (!Array.isArray(listed?.positions) || listed.positions.length === 0) return { ...listed, positions: [], note: "this wallet holds no Concentrated (V3) position (a position belongs to whoever holds its key; a closed one is gone). Open one with v3_position." };
      return { ...listed, next: "Collect fees with v3_collect, add or remove liquidity with v3_adjust (removePercent up to maxRemovePercent), take everything back with v3_close; each takes the positionId." };
    },
  },
  {
    name: "v3_collect",
    title: "Collect the fees of a V3 position",
    kind: "pool",
    description: "Collects the uncollected fees of one of the wallet's Concentrated (V3) positions; the position stays open with the same amounts and range. Checked here: the transaction spends this position, the position goes on under the same contract, range and fee with exactly its amounts and no fees left, and the wallet gets the fees and gives only the network fee.",
    inputSchema: object({ positionId: P.positionId, ergopay: P.ergopay }, ["positionId"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const positionId = positionIdOf(args);
      await ownPosition(ctx, positionId);
      if (args.ergopay === true) return viaErgoPay(ctx, "build_v3_collect", { positionId });
      const built = await ctx.remote.call("build_v3_collect", { positionId, ...wallet(ctx.config), minerFee: Number(POSITION_MINER_FEE) });
      const { boxId } = ownPositionBox(ctx, built?.unsigned, positionId);
      const net = flows(ctx, built.unsigned, clChangeRule(positionId, POSITION_MINER_FEE), "the fee collection");
      return finish(ctx, { kind: "pool", summary: `collect the fees of V3 position ${positionId.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [boxId], ownInputs: true });
    },
  },
  {
    name: "v3_adjust",
    title: "Add to or remove from a V3 position",
    kind: "pool",
    description: "Adds liquidity to or removes liquidity from one of the wallet's Concentrated (V3) positions. Pass exactly one of removePercent (1 to maxRemovePercent of v3_positions: the share of the position's value that comes back; all of it is v3_close), addAmountX or addAmountY (raw amount of that side to add; the other side follows the position's own price). Checked here: the new amounts are computed again on this machine from the position box the transaction spends, with the same position math the ErgoDEX app uses, and the position goes on under the same contract, range and fee with exactly those amounts; the wallet gives at most what the add needs, and a removal only brings back. Uncollected fees come out with any change.",
    inputSchema: object({ positionId: P.positionId, removePercent: { type: "integer", minimum: 1, maximum: 99, description: "Share of the position's value to take out, in percent." }, addAmountX: P.raw("Amount of tokenX to add"), addAmountY: P.raw("Amount of tokenY to add"), ergopay: P.ergopay }, ["positionId"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const positionId = positionIdOf(args);
      const given = ["removePercent", "addAmountX", "addAmountY"].filter((key) => args[key] != null && args[key] !== "");
      if (given.length !== 1) throw new PolicyRefusal("pass exactly one of removePercent (1 to 99), addAmountX or addAmountY: a share to take out, or a raw amount of one side to add (the other side follows)");
      const change = given[0] === "removePercent"
        ? { action: "remove" as const, percent: wholeNumber(args, "removePercent", null, 1, 99) }
        : { action: "add" as const, side: given[0] === "addAmountX" ? ("x" as const) : ("y" as const), amount: rawAmount(args, given[0]) };
      const row = await ownPosition(ctx, positionId);
      // The ERG of an add on the ERG side counts against the limit before anything is built; the rest after the build.
      if (change.action === "add" && change.side === "x" && row.xId === ERG_ID) preflightErg(ctx, ERG_ID, change.amount);
      const request: Args = { positionId, [given[0]]: change.action === "remove" ? change.percent : change.amount.toString() };
      if (args.ergopay === true) return viaErgoPay(ctx, "build_v3_adjust", request);
      const built = await ctx.remote.call("build_v3_adjust", { ...request, ...wallet(ctx.config), minerFee: Number(POSITION_MINER_FEE) });
      const { read, boxId } = ownPositionBox(ctx, built?.unsigned, positionId);
      const next = adjustedReserves(read, change);
      const net = flows(ctx, built.unsigned, clChangeRule(positionId, POSITION_MINER_FEE, next), "the change");
      const what = change.action === "remove" ? `remove ${change.percent} % of` : `add ${change.amount} of side ${change.side} to`;
      return finish(ctx, { kind: "pool", summary: `${what} V3 position ${positionId.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [boxId], ownInputs: true, extra: { newReserves: { x: next.x.toString(), y: next.y.toString() } } });
    },
  },
  {
    name: "v3_close",
    title: "Close a V3 position",
    kind: "pool",
    description: "Closes one of the wallet's Concentrated (V3) positions: everything it holds (the pooled amounts, the uncollected fees, its small floor) comes back to the wallet and its key is burnt. Also for a position on the previous V3 contract. Checked here: the transaction spends this position, the wallet gets all it holds but the key, and gives the key and the network fee only.",
    inputSchema: object({ positionId: P.positionId, ergopay: P.ergopay }, ["positionId"]),
    run: async (args, ctx) => {
      allowAction(ctx, "pool");
      const positionId = positionIdOf(args);
      await ownPosition(ctx, positionId);
      if (args.ergopay === true) return viaErgoPay(ctx, "build_v3_close", { positionId });
      const built = await ctx.remote.call("build_v3_close", { positionId, ...wallet(ctx.config), minerFee: Number(POSITION_MINER_FEE) });
      const { boxId } = ownPositionBox(ctx, built?.unsigned, positionId);
      const net = flows(ctx, built.unsigned, clWithdrawRule(positionId, POSITION_MINER_FEE), "the close");
      // The key leaves to be burnt: it has no market price, everything it stood for comes back.
      return finish(ctx, { kind: "pool", summary: `close V3 position ${positionId.slice(0, 8)}`, unsigned: built.unsigned, net, spends: [boxId], ownInputs: true, unvalued: [positionId] });
    },
  },
];

function positionIdOf(args: Args): string {
  const id = String(args.positionId ?? "").trim().toLowerCase();
  if (!HEX64.test(id)) throw new PolicyRefusal("positionId must be 64 hex characters: the positionId of v3_positions");
  return id;
}

/** One of the wallet's own V3 positions by the remote list (its key in the wallet); both tokens must be on the owner's allowlist. */
async function ownPosition(ctx: ActionContext, positionId: string): Promise<{ xId: string; yId: string }> {
  const listed = await ctx.remote.call("list_v3_positions", wallet(ctx.config));
  const row = (Array.isArray(listed?.positions) ? listed.positions : []).find((item: { positionId?: unknown }) => item?.positionId === positionId);
  if (!row) throw new PolicyRefusal("this wallet holds no open V3 position with this positionId: v3_positions lists the wallet's own");
  const [xId, yId] = [String(row.tokenX?.id ?? ""), String(row.tokenY?.id ?? "")];
  allowTokens(ctx, xId, yId);
  return { xId, yId };
}

/**
 * The position box the transaction spends (not a wallet box: the wallet's key box also holds the key
 * first), read as the contract reads it (shared/sign-check-ops.ts clBox); its tokens must be on the allowlist.
 */
function ownPositionBox(ctx: ActionContext, unsigned: unknown, positionId: string): { read: ClBox; boxId: string } {
  const own = new Set(ownTrees(ctx.config));
  const inputs = (unsigned as { inputs?: Box[] } | null)?.inputs;
  const box = (Array.isArray(inputs) ? inputs : []).find((input) => input && !own.has(input.ergoTree) && input.assets?.[0]?.tokenId === positionId);
  const read = box ? clBox(box as TxBox) : null;
  if (!read) throw new PolicyRefusal("nothing was signed: the transaction does not spend this position");
  allowTokens(ctx, read.xId, read.yId);
  return { read, boxId: String((box as Box).boxId) };
}

/**
 * The Full range pool box the transaction spends, by id: under the pinned pool contract, with the very pair
 * and LP token the catalogue named. The LP token of a withdrawal leaves without a price, so it may not be a
 * token of the owner's list: anyone can open a box whose LP slot holds a real token.
 */
function ownPoolBox(ctx: ActionContext, unsigned: unknown, ids: { poolId: string; xId: string; yId: string; lpId: string }): string {
  if (ctx.config.tokens.has(ids.lpId) || ids.lpId === ERG_ID || ids.lpId === ids.xId || ids.lpId === ids.yId) throw new PolicyRefusal(`nothing was signed: the catalogue names token ${ids.lpId.slice(0, 8)}... as this pool's LP token, and it is a token of the owner's allowlist`);
  const own = new Set(ownTrees(ctx.config));
  const inputs = (unsigned as { inputs?: Box[] } | null)?.inputs;
  const found = (Array.isArray(inputs) ? inputs : []).filter((input) => input && !own.has(input.ergoTree) && input.assets?.[0]?.tokenId === ids.poolId);
  const pool = found.length === 1 ? poolRead(found[0] as TxBox) : null;
  if (!pool) throw new PolicyRefusal("nothing was signed: the transaction does not spend this pool's box under the pinned Full range contract");
  if (pool.xId !== ids.xId || pool.yId !== ids.yId || pool.lpId !== ids.lpId) throw new PolicyRefusal("nothing was signed: the pool's own box holds another pair or LP token than the catalogue names");
  return String(found[0].boxId);
}

/** The boxes and the least value of a swap's route, for the checks every signature passes (Checked). */
function venuesOf(price: PriceCheck, buy: string): Pick<Checked, "spends" | "unnamed" | "atLeast"> {
  return { spends: price.boxes, unnamed: price.unnamed, ...(buy === ERG_ID && price.outRaw != null ? { atLeast: price.outRaw } : {}) };
}

/**
 * The position's new reserves, computed here from the box the transaction spends with the same position
 * math the ErgoDEX app uses (shared/position-math.ts), as the ErgoDEX endpoint's build_v3_adjust
 * computes them from its read of the same box: the transaction must leave exactly these in the
 * position (clChangeRule).
 */
function adjustedReserves(read: ClBox, change: { action: "remove"; percent: number } | { action: "add"; side: "x" | "y"; amount: bigint }): { x: bigint; y: bigint } {
  const r: Reserves = { x: read.x, y: read.y, vx: read.r4[0], vy: read.r4[1] };
  if (change.action === "remove") {
    const most = Math.floor(maxRemoveShare(r) * 100);
    if (change.percent > most) throw new PolicyRefusal(`nothing was signed: at most ${most} % of this position can come out while it stays open; v3_close takes all of it back`);
    const out = removeAmounts(r, change.percent / 100);
    return { x: r.x - out.dx, y: r.y - out.dy };
  }
  const add = addAmounts(r, change.side, change.amount);
  if (!add) throw new PolicyRefusal("nothing was signed: this position is out of its range (one side is empty) and takes no add; open a new one with v3_position");
  return { x: r.x + add.dx, y: r.y + add.dy };
}

/**
 * The range a planned position really has, computed here from its reserves and virtual reserves
 * (position-math.ts humanRange) and held to the prices asked for: within 1 %, and the few raw units the
 * plan rounds by, which move the range of a small position in a token of few decimals by more than that.
 * How much they may is counted from the range asked for and the amounts deposited, not from the plan's word.
 */
function rangeAsAsked(shown: Reserves, range: Args, decimalsX: number, decimalsY: number): void {
  const asked = { lo: Number(range.priceLower), hi: Number(range.priceUpper) };
  if (!(asked.lo > 0) || !(asked.hi > asked.lo) || !Number.isFinite(asked.hi)) throw new PolicyRefusal("priceLower and priceUpper must be positive decimals, priceUpper the higher one, as text");
  const scale = 10 ** (decimalsX - decimalsY);
  const real = shown.x + shown.vx > 0n && shown.y + shown.vy > 0n ? humanRange(shown, scale) : null;
  const [low, high] = [Math.sqrt(asked.lo / scale), Math.sqrt(asked.hi / scale)];
  // The least liquidity these amounts give anywhere inside that range, and with it the fewest virtual units.
  const least = Math.max(Number(shown.x) / (1 / low - 1 / high), Number(shown.y) / (high - low));
  const room = 0.01 + 4 / Math.min(least / high, least * low);
  const near = (a: number, b: number) => Math.abs(a / b - 1) <= room;
  if (!real || !near(real.lo, asked.lo) || !near(real.hi, asked.hi)) throw new PolicyRefusal(`nothing was signed: the planned position works from ${real ? `${Number(real.lo.toPrecision(6))} to ${Number(real.hi.toPrecision(6))}` : "no readable range"}, not from ${String(range.priceLower)} to ${String(range.priceUpper)}`);
}

/** A Full range pool's assets from the catalogue; both sides must be on the owner's allowlist. */
async function poolIds(ctx: ActionContext, args: Args): Promise<{ poolId: string; xId: string; yId: string; lpId: string }> {
  const poolId = String(args.poolId ?? "").trim().toLowerCase();
  if (!HEX64.test(poolId)) throw new PolicyRefusal("poolId must be 64 hex characters");
  const listed = await ctx.remote.call("list_pools", { query: poolId, limit: 5 });
  const row = (Array.isArray(listed?.pools) ? listed.pools : []).find((pool: { poolId?: unknown }) => pool.poolId === poolId);
  if (row?.venueId === "amm-v2") throw new PolicyRefusal("this is a V2 Legacy (amm-v2) pool: pool_deposit and pool_redeem take Full range (cp-v1) pools of list_pools only");
  if (!row || row.venueId !== "cp-v1" || !HEX64.test(String(row.lpTokenId))) throw new PolicyRefusal("this is not a Full range (cp-v1) pool of the catalogue: take a cp-v1 poolId from list_pools");
  allowTokens(ctx, String(row.x.id), String(row.y.id));
  return { poolId, xId: String(row.x.id), yId: String(row.y.id), lpId: String(row.lpTokenId) };
}
