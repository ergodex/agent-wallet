/**
 * What the agent checks itself before its own key signs, on top of the sign-checks (shared/) and the
 * owner's limits (actions.ts), with no outside data:
 *
 *   1. every input and data input is the box it names: an Ergo box id is the BLAKE2b-256 of the box's
 *      content, so the id is computed here from the value, script, creation height, tokens, registers,
 *      creating transaction and index, and a box whose content is not its id is refused (ergo-lib
 *      refuses it again when it parses the boxes to sign);
 *   2. for a swap, every leg on a constant-product pool (V2 `amm-v2`, Full range `cp-v1`) pays what
 *      the pool box the transaction itself spends pays for the leg's input (x * y = k with the pool's
 *      own fee), within the owner's slippage cap. A leg on another venue (concentrated ranges, order
 *      venues and the like) cannot be priced from one box here: the key wallet's policy refuses it
 *      unless the owner allowed unchecked venues.
 *
 * ErgoScan (ergoscan.ts) is asked only afterwards, softly: are the inputs still unspent and is no
 * pending transaction spending them (presendCheck). A definite "spent" stops the signature; ErgoScan
 * not answering is logged and changes nothing.
 */
import { decodePool, type NodeBox } from "../shared/venues/amm-v2/decode.ts";
import { boxIdOf, ERG_ID, type TxBox } from "../shared/sign-check-model.ts";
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
}

/** Output of a constant-product pool for `amountIn`, the pool's own fee in (feeNum / feeDenom of the input kept). */
export function constantProductOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint, feeNum: number, feeDenom: number): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n || feeNum <= 0 || feeDenom <= 0 || feeNum > feeDenom) return 0n;
  const num = BigInt(feeNum);
  return (reserveOut * amountIn * num) / (reserveIn * BigInt(feeDenom) + amountIn * num);
}

const PRICED_VENUES = new Set(["amm-v2", "cp-v1"]);

const nodeBox = (box: TxBox): NodeBox => ({
  boxId: String(box.boxId),
  value: String(box.value),
  ergoTree: box.ergoTree,
  creationHeight: Number(box.creationHeight),
  assets: (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: String(asset.amount) })),
  additionalRegisters: { ...(box.additionalRegisters ?? {}) },
});

/**
 * Check 2: a swap's legs against the pool boxes the transaction spends (`inputs`; check 1 proves each
 * is the box it names). `capBps`: how far under the pool's own output a leg may pay (the owner's
 * slippage cap); a leg that pays more than the pool can is refused too (the quote was not made on this box).
 */
export function checkSwapPrice(quote: { assetIn?: unknown; assetOut?: unknown; amountInRaw?: unknown; legs?: unknown }, inputs: readonly TxBox[], capBps: number, uncheckedVenues: "refuse" | "allow"): PriceCheck {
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
  for (const leg of legs) {
    const venueId = String(leg.venueId ?? "");
    const poolId = typeof leg.poolId === "string" && /^[0-9a-f]{64}$/.test(leg.poolId) ? leg.poolId : null;
    const readable = /^\d{1,30}$/.test(String(leg.amountInRaw ?? "")) && /^\d{1,30}$/.test(String(leg.amountOutRaw ?? ""));
    if (!PRICED_VENUES.has(venueId) || !poolId || !readable) {
      if (uncheckedVenues === "refuse") {
        if (PRICED_VENUES.has(venueId)) throw new CheckRefusal(`the quote's ${venueId} leg names no pool or amounts to check`);
        throw new CheckRefusal(`a leg of this route is on ${venueId || "a venue"} whose price cannot be read from one pool box; the owner's policy refuses unchecked venues (trade a pair a V2 or Full range pool serves, or a smaller amount)`);
      }
      if (readable) total += BigInt(String(leg.amountInRaw));
      else counted = false;
      rows.push({ venueId, poolId, checked: false, quotedOutRaw: readable ? String(leg.amountOutRaw) : "", poolOutRaw: null, deviationBps: null });
      continue;
    }
    const amountIn = raw(leg.amountInRaw, "leg input");
    const quoted = raw(leg.amountOutRaw, "leg output");
    total += amountIn;
    const box = inputs.find((input) => input.assets?.[0]?.tokenId === poolId);
    if (!box) throw new CheckRefusal(`the transaction does not spend pool ${short(poolId)} the quote names`);
    const pool = decodePool(nodeBox(box));
    if (!pool || pool.venueId !== venueId || pool.poolId !== poolId) throw new CheckRefusal(`pool ${short(poolId)} the transaction spends is not a ${venueId} pool`);
    let poolOut: bigint;
    if (sell === pool.xId && buy === pool.yId) poolOut = constantProductOut(pool.xRaw, pool.yRaw, amountIn, pool.feeNum, pool.feeDenom);
    else if (sell === pool.yId && buy === pool.xId) poolOut = constantProductOut(pool.yRaw, pool.xRaw, amountIn, pool.feeNum, pool.feeDenom);
    else throw new CheckRefusal(`pool ${short(poolId)} does not trade ${sell === ERG_ID ? "ERG" : short(sell)} for ${buy === ERG_ID ? "ERG" : short(buy)}`);
    if (poolOut <= 0n) throw new CheckRefusal(`pool ${short(poolId)} pays nothing for this amount`);
    const deviation = Number(((poolOut - quoted) * 10_000n) / poolOut);
    rows.push({ venueId, poolId, checked: true, quotedOutRaw: quoted.toString(), poolOutRaw: poolOut.toString(), deviationBps: deviation });
    // Under the pool by more than the cap (one raw unit of rounding forgiven), or over what the pool pays.
    if (quoted * 10_000n + 10_000n < poolOut * BigInt(10_000 - capBps)) {
      throw new CheckRefusal(`the quote pays ${quoted} on pool ${short(poolId)}, the pool box the transaction spends pays ${poolOut}: ${deviation} bps under it, over the owner's cap of ${capBps} bps`);
    }
    if (quoted > poolOut + 1n) throw new CheckRefusal(`the quote pays ${quoted} on pool ${short(poolId)}, more than the pool box the transaction spends pays (${poolOut}): the quote was made on another state of the pool`);
  }
  if (counted && quote.amountInRaw != null && total !== raw(quote.amountInRaw, "input")) throw new CheckRefusal("the quote's legs do not add up to the amount sold");
  return { legs: rows };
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
