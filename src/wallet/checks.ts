/**
 * What the agent checks itself before its own key signs, on top of the sign-checks (shared/) and the
 * owner's limits (actions.ts), with no outside data:
 *
 *   1. every input and data input is the box it names: an Ergo box id is the BLAKE2b-256 of the box's
 *      content, so the id is computed here from the value, script, creation height, tokens, registers,
 *      creating transaction and index, and a box whose content is not its id is refused (ergo-lib
 *      refuses it again when it parses the boxes to sign);
 *   2. for a swap, every leg pays what the venue box the transaction itself spends pays for the leg's
 *      input, by the venue's own math, within the owner's slippage cap: V2 Legacy (`amm-v2`) and Full
 *      range (`cp-v1`) pools, Lithos pools (`lithos-v1`), Concentrated V3 ranges (`cl-v1`, with the
 *      protocol fee of the config data input), the SigmaUSD bank (`sigmausd`, at the rate of the oracle
 *      data input) and Machina orders (`machina-v1`); each box must stand under its pinned contract
 *      (venueOut). A leg on any other venue cannot be priced here: the key wallet's policy refuses it
 *      unless the owner allowed unchecked venues.
 *
 * ErgoScan (ergoscan.ts) is asked only afterwards, softly: are the inputs still unspent and is no
 * pending transaction spending them (presendCheck). A definite "spent" stops the signature; ErgoScan
 * not answering is logged and changes nothing.
 */
import { decodePool, type NodeBox } from "../shared/venues/amm-v2/decode.ts";
import { parseClPosition } from "../shared/venues/clmm-v3/parse.ts";
import { parseClProtocolConfig, quoteForBudget } from "../shared/venues/clmm-v3/protocol-fee.ts";
import { CP_NETWORKS } from "../shared/venues/cp-v1/templates.ts";
import { decodeLithosPool, lithosPinnedKind } from "../shared/venues/lithos/decode.ts";
import { amountOut } from "../shared/venues/amm-v2/quote.ts";
import { LD2_CONFIGURED_ERGODEX_POOLS, LD2_HUB_POOL_NFT, LD2_V1_HUB_POOL_NFT } from "../shared/venues/lithos-v2-orders/constants.ts";
import { decodeLd2FullRange, ld2FullRangeProtectedOut, ld2OnPair } from "../shared/venues/lithos-v2-orders/venues.ts";
import { lithosSwapOut } from "../shared/venues/lithos/quote.ts";
import { decodeMachinaOrder } from "../shared/venues/machina/decode.ts";
import { machinaSide, quoteMachinaRoute } from "../shared/venues/routing/machina.ts";
import { exactInputQuote, sigmaUsdRouteAction } from "../shared/venues/routing/sigmausd.ts";
import { SIGMAUSD_BANK_NFT_ID, SIGMAUSD_ORACLE_NFT_ID } from "../shared/venues/stables/constants.ts";
import { parseSigmaUsdBank, parseSigmaUsdOracle } from "../shared/venues/stables/parse.ts";
import { blake2b } from "../shared/hash.ts";
import { boxIdOf, ERG_ID, type TxBox } from "../shared/sign-check-model.ts";
import { CL_SHELL_TREE_HASH } from "../shared/sign-check-ops.ts";
import type { ErgoScan } from "./ergoscan.ts";

/** A check before the signature failed: nothing is signed. */
export class CheckRefusal extends Error {}

const short = (id: string) => `${id.slice(0, 8)}...`;

interface TxLike {
  inputs?: TxBox[];
  dataInputs?: TxBox[];
}

/** Check 1: every input and data input hashes to its own id. */
export function assertOwnIds(unsigned: unknown): void {
  const tx = unsigned as TxLike | null;
  if (!tx || !Array.isArray(tx.inputs) || tx.inputs.length === 0) throw new CheckRefusal("the transaction has no inputs");
  const rows: [string, TxBox[]][] = [["input", tx.inputs], ["data input", tx.dataInputs ?? []]];
  for (const [role, boxes] of rows) {
    if (!Array.isArray(boxes)) throw new CheckRefusal(`the transaction's ${role}s cannot be read`);
    boxes.forEach((box, place) => {
      const id = String(box?.boxId ?? "");
      if (!/^[0-9a-f]{64}$/.test(id)) throw new CheckRefusal(`${role} ${place} has no box id`);
      const computed = boxIdOf(box);
      if (!computed) throw new CheckRefusal(`${role} ${place} (box ${short(id)}) is not described in full`);
      if (computed !== id) throw new CheckRefusal(`${role} ${place} is not the box it names: its content hashes to ${short(computed)}, not ${short(id)}`);
    });
  }
}

export interface QuoteLeg {
  venueId?: unknown;
  poolId?: unknown;
  amountInRaw?: unknown;
  amountOutRaw?: unknown;
}

export interface PriceCheck {
  /** One line per leg: what was compared, for the answer. */
  legs: { venueId: string; poolId: string | null; checked: boolean; quotedOutRaw: string; poolOutRaw: string | null; deviationBps: number | null }[];
  /** The venue boxes the legs trade against, by box id: the only boxes a swap may spend beside the wallet's own. */
  boxes: string[];
  /** Legs on an unchecked venue that name no box of the transaction (the owner allowed such venues): how many. */
  unnamed: number;
  /** What the legs pay together by the boxes themselves (an unchecked leg: its quote); null when a leg names no amount. */
  outRaw: bigint | null;
}

/** Output of a constant-product pool for `amountIn`, the pool's own fee in (feeNum / feeDenom of the input kept). */
export function constantProductOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint, feeNum: number, feeDenom: number): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n || feeNum <= 0 || feeDenom <= 0 || feeNum > feeDenom) return 0n;
  const num = BigInt(feeNum);
  return (reserveOut * amountIn * num) / (reserveIn * BigInt(feeDenom) + amountIn * num);
}

/** A route venue in the ErgoDEX app's words, for a refusal. */
export const VENUE_WORDS: Readonly<Record<string, string>> = {
  "amm-v2": "a V2 Legacy pool",
  "cp-v1": "a Full range pool",
  "lithos-v1": "a Lithos pool",
  "cl-v1": "a Concentrated (V3) range",
  sigmausd: "the SigmaUSD bank",
  "machina-v1": "a Machina order",
};

/** Venues whose legs are priced here on the box the transaction spends, each by the venue's own math. */
const PRICED_VENUES = new Set(["amm-v2", "cp-v1", "lithos-v1", "cl-v1", "sigmausd", "machina-v1"]);

/**
 * The CL/CP config box's NFT (crux-boxes cl-deployments.toml, the network the pinned V3 shell belongs
 * to): the V3 validator reads the protocol fee from the data input that holds it, and so does this check.
 */
export const CL_CONFIG_NFT = CP_NETWORKS["mainnet-staging"];

const nodeBox = (box: TxBox): NodeBox => ({
  boxId: String(box.boxId),
  value: String(box.value),
  ergoTree: box.ergoTree,
  creationHeight: Number(box.creationHeight),
  assets: (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: String(asset.amount) })),
  additionalRegisters: { ...(box.additionalRegisters ?? {}) },
});

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const treeHash = (tree: string) => [...blake2b(hexBytes(tree))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const onShell = (tree: string) => treeHash(tree) === CL_SHELL_TREE_HASH;
const tokenName = (id: string) => (id === ERG_ID ? "ERG" : short(id));
/** A venue parser that throws on a box it does not take, as null. */
function orNull<T>(work: () => T): T | null {
  try {
    return work();
  } catch {
    return null;
  }
}

/** A box as a Full range (cp-v1) pool of the pinned contract: its pair and LP token; null for any other box. */
export function fullRangePool(box: TxBox): { poolId: string; xId: string; yId: string; lpId: string } | null {
  const pool = orNull(() => decodePool(nodeBox(box)));
  return pool && pool.venueId === "cp-v1" ? { poolId: pool.poolId, xId: pool.xId, yId: pool.yId, lpId: pool.lpId } : null;
}

/** What one leg's venue box pays for `amountIn`, and how a refusal names it. */
interface VenueRead {
  /** The venue box itself. */
  boxId: string;
  where: string;
  /** What the spent box is: pool, position, bank, order. */
  noun: string;
  out: bigint;
}

/**
 * The output of one leg, read from the venue box the transaction spends (`inputs`, each proven to be
 * the box it names) and the data inputs its contract reads, with the venue's own math:
 *   - V2 Legacy and Full range pools: x * y = k with the pool's own fee;
 *   - a Lithos pool (ERG/token or token/token) of the pinned deployment (lithosPinnedKind: every
 *     constant of the pinned tree but the per-pool vault NFT and guard hash): the side fee off the
 *     input first, the rest on the curve at the pool's fee, reserves net of pending (lithosSwapOut);
 *   - a Concentrated (V3) range: a position under the pinned shell tree, priced with the protocol fee
 *     of the config data input (its NFT), the leg's input being position input plus protocol fee
 *     (quoteForBudget, crux-boxes quote_for_budget);
 *   - the SigmaUSD bank: the bank box (its NFT) at the rate of the oracle data input (its NFT), 2 % fee
 *     and reserve ratio limits included (the bank's own quote);
 *   - a Machina order: the order box under the pinned order contract, at its own fixed price.
 */
function venueOut(venueId: string, poolId: string, amountIn: bigint, sell: string, buy: string, inputs: readonly TxBox[], dataInputs: readonly TxBox[]): VenueRead {
  const trades = () => `does not trade ${tokenName(sell)} for ${tokenName(buy)}`;
  if (venueId === "amm-v2" || venueId === "cp-v1") {
    const box = inputs.find((input) => input.assets?.[0]?.tokenId === poolId);
    if (!box) throw new CheckRefusal(`the transaction does not spend pool ${short(poolId)} the quote names`);
    const pool = decodePool(nodeBox(box));
    if (!pool || pool.venueId !== venueId || pool.poolId !== poolId) throw new CheckRefusal(`pool ${short(poolId)} the transaction spends is not a ${venueId} pool`);
    let out: bigint;
    if (sell === pool.xId && buy === pool.yId) out = constantProductOut(pool.xRaw, pool.yRaw, amountIn, pool.feeNum, pool.feeDenom);
    else if (sell === pool.yId && buy === pool.xId) out = constantProductOut(pool.yRaw, pool.xRaw, amountIn, pool.feeNum, pool.feeDenom);
    else throw new CheckRefusal(`pool ${short(poolId)} ${trades()}`);
    return { boxId: String(box.boxId), where: `pool ${short(poolId)}`, noun: "pool", out };
  }
  if (venueId === "lithos-v1") {
    const where = `Lithos pool ${short(poolId)}`;
    const box = inputs.find((input) => input.assets?.[0]?.tokenId === poolId);
    if (!box) throw new CheckRefusal(`the transaction does not spend ${where} the quote names`);
    const kind = lithosPinnedKind(box.ergoTree);
    const pool = kind ? decodeLithosPool(nodeBox(box)) : null;
    if (!pool?.lithos || pool.kind !== kind || pool.poolId !== poolId) throw new CheckRefusal(`${where} the transaction spends is not a pool of the pinned Lithos contract`);
    const xIn = sell === pool.xId && buy === pool.yId;
    if (!xIn && !(sell === pool.yId && buy === pool.xId)) throw new CheckRefusal(`${where} ${trades()}`);
    const { out } = lithosSwapOut(xIn ? pool.xRaw : pool.yRaw, xIn ? pool.yRaw : pool.xRaw, amountIn, pool.feeNum, xIn ? pool.lithos.ergFeeNum : pool.lithos.tokenFeeNum, pool.kind === "n2n");
    return { boxId: String(box.boxId), where, noun: "pool", out };
  }
  if (venueId === "cl-v1") {
    const where = `V3 position ${short(poolId)}`;
    // The position, not a box of the wallet that holds the position's key first.
    const keyed = inputs.filter((input) => input.assets?.[0]?.tokenId === poolId);
    const box = keyed.find((input) => onShell(input.ergoTree)) ?? keyed[0];
    if (!box) throw new CheckRefusal(`the transaction does not spend ${where} the quote names`);
    const position = onShell(box.ergoTree) ? parseClPosition(nodeBox(box), [{ tree: box.ergoTree, feeUnit: "ppm", retired: false }]) : null;
    if (!position || position.positionId !== poolId) throw new CheckRefusal(`${where} the transaction spends is not a position of the pinned V3 range contract`);
    const held = dataInputs.find((input) => input.assets?.[0]?.tokenId === CL_CONFIG_NFT);
    const config = held ? parseClProtocolConfig(nodeBox(held), CL_CONFIG_NFT, held.ergoTree) : null;
    if (!config) throw new CheckRefusal(`the transaction does not read the V3 config box (its protocol fee) that ${where} trades by`);
    const direction = sell === position.xId && buy === position.yId ? "x-for-y" : sell === position.yId && buy === position.xId ? "y-for-x" : null;
    if (!direction) throw new CheckRefusal(`${where} ${trades()}`);
    return { boxId: String(box.boxId), where, noun: "position", out: quoteForBudget(position, direction, amountIn, config)?.quote.amountOut ?? 0n };
  }
  if (venueId === "sigmausd") {
    const where = "the SigmaUSD bank";
    const box = poolId === SIGMAUSD_BANK_NFT_ID ? inputs.find((input) => input.assets?.some((asset) => asset.tokenId === SIGMAUSD_BANK_NFT_ID)) : undefined;
    if (!box) throw new CheckRefusal(`the transaction does not spend ${where} the quote names`);
    const bank = orNull(() => parseSigmaUsdBank(nodeBox(box)));
    if (!bank) throw new CheckRefusal(`the bank box the transaction spends cannot be read as ${where}`);
    const held = dataInputs.find((input) => input.assets?.[0]?.tokenId === SIGMAUSD_ORACLE_NFT_ID);
    const oracle = held ? orNull(() => parseSigmaUsdOracle(nodeBox(held))) : null;
    if (!oracle) throw new CheckRefusal(`the transaction does not read the oracle box ${where} prices by`);
    const action = sigmaUsdRouteAction(bank, sell, buy);
    if (!action) throw new CheckRefusal(`${where} ${trades()}`);
    return { boxId: String(box.boxId), where, noun: "bank", out: exactInputQuote({ bank, oracle }, action, amountIn)?.output ?? 0n };
  }
  if (venueId === "machina-v1") {
    // A Machina leg names the order by its box id: an order has no NFT.
    const where = `Machina order ${short(poolId)}`;
    const box = inputs.find((input) => input.boxId === poolId);
    if (!box) throw new CheckRefusal(`the transaction does not spend ${where} the quote names`);
    const order = decodeMachinaOrder(nodeBox(box));
    if (!order) throw new CheckRefusal(`${where} the transaction spends is not an order of the pinned Machina contract`);
    const side = machinaSide(sell, order.tokenId);
    if (!side || buy !== (side === "buy" ? order.tokenId : ERG_ID)) throw new CheckRefusal(`${where} ${trades()}`);
    const leg = quoteMachinaRoute({ venueId, sourceId: order.boxId, state: { box: nodeBox(box), order, height: 0 } }, { assetInId: sell, assetOutId: buy, amountInRaw: amountIn, slippageBps: 0, quotedAt: 0 });
    return { boxId: String(box.boxId), where, noun: "order", out: leg?.amountOutRaw ?? 0n };
  }
  throw new CheckRefusal(`no price check for ${venueId}`);
}

/**
 * Check 2: a swap's legs against the venue boxes the transaction spends (`inputs`; check 1 proves each
 * is the box it names) and the data inputs their contracts read (`dataInputs`: the V3 config box, the
 * bank's oracle). `capBps`: how far under the box's own output a leg may pay (the owner's slippage
 * cap); a leg that pays more than the box can is refused too (the quote was not made on this box).
 */
export function checkSwapPrice(quote: { assetIn?: unknown; assetOut?: unknown; amountInRaw?: unknown; legs?: unknown }, inputs: readonly TxBox[], capBps: number, uncheckedVenues: "refuse" | "allow", dataInputs: readonly TxBox[] = []): PriceCheck {
  const sell = String(quote.assetIn ?? "");
  const buy = String(quote.assetOut ?? "");
  const legs = (Array.isArray(quote.legs) ? quote.legs : []) as QuoteLeg[];
  if (legs.length === 0) throw new CheckRefusal("the quote names no route to check");
  const raw = (value: unknown, what: string) => {
    if (!/^\d{1,30}$/.test(String(value ?? ""))) throw new CheckRefusal(`the quote's ${what} cannot be read`);
    return BigInt(String(value));
  };
  let total = 0n;
  let counted = true;
  const rows: PriceCheck["legs"] = [];
  const boxes = new Set<string>();
  let unnamed = 0;
  let paid: bigint | null = 0n;
  for (const leg of legs) {
    const venueId = String(leg.venueId ?? "");
    const poolId = typeof leg.poolId === "string" && /^[0-9a-f]{64}$/.test(leg.poolId) ? leg.poolId : null;
    const readable = /^\d{1,30}$/.test(String(leg.amountInRaw ?? "")) && /^\d{1,30}$/.test(String(leg.amountOutRaw ?? ""));
    if (!PRICED_VENUES.has(venueId) || !poolId || !readable) {
      if (uncheckedVenues === "refuse") {
        if (PRICED_VENUES.has(venueId)) throw new CheckRefusal(`the quote's ${venueId} leg names no pool or amounts to check`);
        throw new CheckRefusal(`a leg of this route is on ${venueId || "a venue"}, a venue whose price this wallet cannot read from the boxes the transaction spends; the owner's policy refuses unchecked venues (try a smaller amount or another pair, so that the route goes through V2, Full range, Lithos or V3 pools, the SigmaUSD bank or Machina orders)`);
      }
      if (readable) total += BigInt(String(leg.amountInRaw));
      else counted = false;
      if (readable && paid != null) paid += BigInt(String(leg.amountOutRaw));
      else paid = null;
      const named = poolId ? inputs.filter((input) => input.boxId === poolId || input.assets?.some((asset) => asset.tokenId === poolId)) : [];
      if (named.length === 1) boxes.add(String(named[0].boxId));
      else unnamed += 1;
      rows.push({ venueId, poolId, checked: false, quotedOutRaw: readable ? String(leg.amountOutRaw) : "", poolOutRaw: null, deviationBps: null });
      continue;
    }
    const amountIn = raw(leg.amountInRaw, "leg input");
    const quoted = raw(leg.amountOutRaw, "leg output");
    total += amountIn;
    const { boxId, where, noun, out: poolOut } = venueOut(venueId, poolId, amountIn, sell, buy, inputs, dataInputs);
    boxes.add(boxId);
    if (paid != null) paid += poolOut;
    if (poolOut <= 0n) throw new CheckRefusal(`${where} pays nothing for this amount`);
    const deviation = Number(((poolOut - quoted) * 10_000n) / poolOut);
    rows.push({ venueId, poolId, checked: true, quotedOutRaw: quoted.toString(), poolOutRaw: poolOut.toString(), deviationBps: deviation });
    // Under the box by more than the cap (one raw unit of rounding forgiven), or over what the box pays.
    if (quoted * 10_000n + 10_000n < poolOut * BigInt(10_000 - capBps)) {
      throw new CheckRefusal(`the quote pays ${quoted} on ${where}, the ${noun} box the transaction spends pays ${poolOut}: ${deviation} bps under it, over the owner's cap of ${capBps} bps`);
    }
    if (quoted > poolOut + 1n) throw new CheckRefusal(`the quote pays ${quoted} on ${where}, more than the ${noun} box the transaction spends pays (${poolOut}): the quote was made on another state of the ${noun}`);
  }
  if (counted && quote.amountInRaw != null && total !== raw(quote.amountInRaw, "input")) throw new CheckRefusal("the quote's legs do not add up to the amount sold");
  return { legs: rows, boxes: [...boxes], unnamed, outRaw: paid };
}

/**
 * What the wallet itself receives against what the venue boxes pay (`check`): every leg can be priced
 * right while the rest of a pool's output leaves the transaction to someone else. `got`: the bought asset
 * that arrives in the wallet, fees added back. Under the boxes by more than `capBps` (one raw unit a leg
 * forgiven) is refused.
 */
export function checkReceived(check: PriceCheck, got: bigint, capBps: number): void {
  if (check.outRaw == null) return;
  if (got * 10_000n + 10_000n * BigInt(check.legs.length) < check.outRaw * BigInt(10_000 - capBps)) {
    throw new CheckRefusal(`the pools of this route pay ${check.outRaw}, the wallet would get ${got} of it: more than the owner's cap of ${capBps} bps goes elsewhere`);
  }
}

/**
 * The boxes a transaction may spend beside the wallet's own: exactly the ones its action names. A box
 * that is not the wallet's can still open with the wallet's key (an order it placed), so an extra one in a
 * build would be signed with the rest and its content could go anywhere, unseen in the wallet's flows.
 * `unnamed`: legs on venues the owner lets go unchecked and that name no box; as many boxes are let
 * through, none of which may carry one of the wallet's keys. Returns the reason, or null.
 */
export function foreignInputRefusal(unsigned: unknown, ownTrees: readonly string[], spends: readonly string[], unnamed = 0): string | null {
  const inputs = (unsigned as TxLike | null)?.inputs;
  if (!Array.isArray(inputs) || inputs.length === 0) return "it cannot be read";
  const own = new Set(ownTrees);
  const keys = ownTrees.map((tree) => /^0008cd(0[23][0-9a-f]{64})$/.exec(tree)?.[1]).filter((key): key is string => key != null);
  const named = new Set(spends);
  let room = unnamed;
  for (const box of inputs) {
    if (own.has(box.ergoTree)) continue;
    const id = String(box.boxId ?? "");
    const extra = `it spends box ${short(id)}, which is neither the wallet's nor a part of what was asked`;
    if (named.has(id)) {
      // Each box once, and never as a box this wallet's key could open (its own order named as a venue).
      named.delete(id);
    } else {
      if (room <= 0) return extra;
      room -= 1;
    }
    const content = [box.ergoTree, ...Object.values(box.additionalRegisters ?? {})].map((part) => String(part).toLowerCase());
    if (keys.some((key) => content.some((part) => part.includes(key)))) return `it spends box ${short(id)}, an order or another box of this wallet that was not asked for`;
  }
  return null;
}

/**
 * The same for a cancel: beside the wallet's own boxes it spends the order named, once, and at most the fee
 * box of a limit order under the old contracts, which carries the order's key in the same register (R4, a
 * byte collection). Another order of the wallet would come back to it whole, and still nobody asked for that.
 */
export function cancelInputRefusal(unsigned: unknown, ownTrees: readonly string[], orderBoxId: string): string | null {
  const inputs = (unsigned as TxLike | null)?.inputs;
  if (!Array.isArray(inputs) || inputs.length === 0) return "it cannot be read";
  const own = new Set(ownTrees);
  const others = inputs.filter((box) => !own.has(box.ergoTree));
  const order = others.find((box) => box.boxId === orderBoxId);
  if (!order) return "it does not spend the order";
  const key = String(order.additionalRegisters?.R4 ?? "").toLowerCase();
  const extra = others.filter((box) => box !== order);
  const feeBox = extra.length === 1 && key.startsWith("0e") && String(extra[0].additionalRegisters?.R4 ?? "").toLowerCase() === key;
  return extra.length === 0 || feeBox ? null : `it spends box ${short(String((extra[0].boxId ?? "")))} beside the order: a cancel takes back one order`;
}

/**
 * The signing context's headers, newest first: 1 to 10 of one chain (each header its successor's
 * parent, heights one apart) whose newest block is at most `maxMinutes` old.
 */
export function checkHeaders(rows: unknown, now: number, maxMinutes = 30): Record<string, unknown>[] {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 10) throw new CheckRefusal("the signing context needs 1 to 10 block headers");
  const headers = rows as Record<string, unknown>[];
  for (let i = 0; i < headers.length; i += 1) {
    if (!/^[0-9a-f]{64}$/.test(String(headers[i]?.id)) || !Number.isInteger(headers[i]?.height)) throw new CheckRefusal("a block header of the signing context is not described in full");
    if (i > 0 && (headers[i - 1].parentId !== headers[i].id || (headers[i - 1].height as number) !== (headers[i].height as number) + 1)) throw new CheckRefusal("the block headers of the signing context are not one chain, newest first");
  }
  const at = Number(headers[0].timestamp);
  if (!Number.isFinite(at)) throw new CheckRefusal("the newest block header has no time");
  const minutes = (now - at) / 60_000;
  if (minutes > maxMinutes) throw new CheckRefusal(`the newest block header is ${Math.round(minutes)} minutes old: the view of the chain is stale, nothing is signed`);
  return headers;
}

/**
 * The soft check before sending: ErgoScan says whether an input is
 * already spent, on chain or by a pending transaction of the wallet. A definite yes refuses; ErgoScan
 * not answering (down, rate limit, timeout) or not knowing a box yet is logged and the signature goes on.
 */
export async function presendCheck(unsigned: unknown, scan: ErgoScan, walletAddress: string, log?: (line: Record<string, unknown>) => void): Promise<{ checked: number; skipped: string | null }> {
  const tx = unsigned as TxLike;
  const ids = [...new Set((tx.inputs ?? []).map((box) => String(box.boxId)))];
  try {
    for (const id of ids) {
      const box = await scan.box(id);
      if (box?.spentTransactionId) throw new CheckRefusal(`box ${short(id)} is already spent on chain (ErgoScan); build again`);
    }
    const pending = await scan.pendingSpends(walletAddress);
    for (const id of ids) if (pending.has(id)) throw new CheckRefusal(`box ${short(id)} is already being spent by a pending transaction of this wallet (ErgoScan); wait for it to confirm`);
    return { checked: ids.length, skipped: null };
  } catch (error) {
    if (error instanceof CheckRefusal) throw error;
    const reason = error instanceof Error ? error.message.slice(0, 160) : "error";
    log?.({ type: "agent_ergoscan_skipped", reason });
    return { checked: 0, skipped: reason };
  }
}

/* ---------------- LithosDex V2 orders: the market an order's minimum is held to ---------------- */

/** A venue a V2 quote names (the endpoint's `order.venues`): the pool's NFT, its kind and the box it was read from. */
export interface Ld2QuotedVenue {
  id?: unknown;
  kind?: unknown;
  boxId?: unknown;
}

/**
 * Whether this wallet prices a venue of a V2 quote itself: the two hubs of ERG/LIT (the V2 full-range hub
 * and the V1 Lithos hub, each pinned by its NFT) and the configured ErgoDEX pools a pair without a V2 pool
 * names (the roster Lithos lists, pinned by NFT). Any other full-range pool needs a genesis proof first.
 */
export function ld2Priced(venue: Ld2QuotedVenue): boolean {
  const id = String(venue.id ?? "");
  if (venue.kind === "full-range") return id === LD2_HUB_POOL_NFT;
  if (venue.kind === "v1-hub") return id === LD2_V1_HUB_POOL_NFT;
  if (venue.kind === "ergodex") return LD2_CONFIGURED_ERGODEX_POOLS.some(([nft]) => nft === id);
  return false;
}

/**
 * What one venue a V2 quote names pays for `amountIn`, read from `box` (ErgoScan's, by the id the quote
 * names) the way the swap legs are read above: the box must be the one it names (its id is the hash of
 * its content), still unspent, under its pinned contract, holding the venue's NFT, on the pair; then the
 * settlement's own single-venue math (the endpoint quotes it the same way):
 *   - the V2 full-range hub: constant product at its protected fee (LD2SwapMath, R4(1) over 10,000);
 *   - the V1 Lithos hub: constant product at dexFee x (10,000 - the larger side fee) / 10,000 (LithosDex's
 *     integration docs, "Legacy venues"), on the pool's reserves net of pending;
 *   - a configured ErgoDEX pool: constant product at its own fee.
 */
export function ld2VenueOut(venue: Ld2QuotedVenue, box: (TxBox & { spentTransactionId?: string | null }) | null, sell: string, buy: string, amountIn: bigint): { where: string; out: bigint } {
  const id = String(venue.id ?? "");
  const kind = String(venue.kind ?? "");
  const where = `${kind === "full-range" ? "the V2 hub" : kind === "v1-hub" ? "the V1 Lithos hub" : "ErgoDEX pool"} ${short(id)}`;
  if (!ld2Priced(venue)) throw new CheckRefusal(`no price check for ${where}`);
  const boxId = String(venue.boxId ?? "");
  if (!box || box.boxId !== boxId) throw new CheckRefusal(`the box of ${where} the quote names cannot be read`);
  if (boxIdOf(box) !== boxId) throw new CheckRefusal(`the box ErgoScan sent for ${where} is not the box it names`);
  if (box.spentTransactionId) throw new CheckRefusal(`the box of ${where} the quote read is spent since: build again`);
  if (box.assets?.[0]?.tokenId !== id) throw new CheckRefusal(`the box the quote names for ${where} does not hold the pool's NFT`);
  const trades = `${where} does not trade ${tokenName(sell)} for ${tokenName(buy)}`;
  let out: bigint;
  if (kind === "full-range") {
    const pool = decodeLd2FullRange(nodeBox(box));
    if (!pool || pool.poolNft !== id) throw new CheckRefusal(`${where} is not a pool of the pinned LithosDex V2 contract`);
    if (!ld2OnPair(pool, sell, buy)) throw new CheckRefusal(trades);
    out = ld2FullRangeProtectedOut(pool, sell, amountIn);
  } else if (kind === "v1-hub") {
    const pinned = lithosPinnedKind(box.ergoTree);
    const pool = pinned ? decodeLithosPool(nodeBox(box)) : null;
    if (!pool?.lithos || pool.kind !== pinned || pool.poolId !== id) throw new CheckRefusal(`${where} is not a pool of the pinned Lithos contract`);
    const xIn = sell === pool.xId && buy === pool.yId;
    if (!xIn && !(sell === pool.yId && buy === pool.xId)) throw new CheckRefusal(trades);
    const side = BigInt(Math.max(pool.lithos.ergFeeNum, pool.lithos.tokenFeeNum));
    const feeNum = (BigInt(pool.feeNum) * (10_000n - side)) / 10_000n;
    out = amountOut(xIn ? pool.xRaw : pool.yRaw, xIn ? pool.yRaw : pool.xRaw, amountIn, Number(feeNum), 10_000);
  } else {
    const pool = decodePool(nodeBox(box));
    if (!pool || pool.venueId !== "amm-v2" || pool.kind !== "cfmm" || pool.poolId !== id) throw new CheckRefusal(`${where} is not a pool of the pinned ErgoDEX contract`);
    const xIn = sell === pool.xId && buy === pool.yId;
    if (!xIn && !(sell === pool.yId && buy === pool.xId)) throw new CheckRefusal(trades);
    out = amountOut(xIn ? pool.xRaw : pool.yRaw, xIn ? pool.yRaw : pool.xRaw, amountIn, pool.feeNum, pool.feeDenom);
  }
  return { where, out };
}
