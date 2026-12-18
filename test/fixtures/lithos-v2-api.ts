// The ErgoDEX endpoint's side of LithosDex V2, for the tests only: how it builds an order box and an
// owner's cancel, writes registers, reads the settlement singleton and quotes the V2 and V1 hubs. The
// wallet itself never builds an order; it reads what the endpoint built with src/shared/venues. Brought
// from the ErgoDEX application's packages/venues/src/lithos-v2-orders (codec.ts, orders.ts, venues.ts,
// trees.ts and constants.ts) and packages/venues/src/lithos-v2/constants.ts, logic unchanged.
import { blake2b } from "../../src/shared/hash.ts";
import { amountOut } from "../../src/shared/venues/amm-v2/quote.ts";
import type { NodeBox } from "../../src/shared/venues/amm-v2/decode.ts";
import { decodeLithosPool } from "../../src/shared/venues/lithos/decode.ts";
import { bytesToHex, hexToBytes, readVlq, writeVlq } from "../../src/shared/venues/sigma.ts";
import { ERG_ID } from "../../src/shared/venues/types.ts";
import { decodeCollCollByte, decodeCollLong } from "../../src/shared/venues/lithos-v2-orders/codec.ts";
import { LD2_CHAIN_EXIT_FEE, LD2_V1_HUB_POOL_NFT } from "../../src/shared/venues/lithos-v2-orders/constants.ts";
import { ld2CancelInfo, type Ld2BoxLike } from "../../src/shared/venues/lithos-v2-orders/orders.ts";
import { ld2FullRangeProtectedOut, type Ld2FullRangePool } from "../../src/shared/venues/lithos-v2-orders/venues.ts";
import { LD2_ORDER_TREE } from "../../src/shared/venues/lithos-v2-orders/trees.ts";

/* ---------------- Identities (lithos-v2/constants.ts, lithos-v2-orders/constants.ts) ---------------- */

/** Settlement singleton NFT: its box is a data input of every public swap (R5 = miner exclusion list). */
export const LD2_SETTLEMENT_NFT = "43937511e1f9c534f8bd717a9e5c531f9942096a7b62cb647e82a11874ae07c9";
export const LD2_LIT_ID = "c1980d829988229516430a47a5eca376060b6ce859616db0936e78ab25cb6de7";

/** Box value of a payout and of the last refund (LD2Streams.PayoutBoxErg, Parameters.MinFee). */
export const LD2_PAYOUT_BOX_ERG = 1_000_000n;

/* ---------------- The rollup fee box tree (trees.ts) ---------------- */

/** LD2_RollupFeeBox: where a chain past hop 0 pays its exit fee (tagged R4 = the chain box id). */
export const LD2_ROLLUP_FEE_TREE =
  "1b870522020002010401040004feff030300020002ff0201040104010401040004010601000400040004000e20a8a790e784e93ac0e68649181ae3d251e84fb5c741624100e7e945ae1e82dc9805020e20b4c11d0e04ff78de8d302c19cbc740ff7e88068aaf6db6c85a0d9769468057d804000e2034a44f069c15ff92038803c6c21194f2c9a194f3a610c40ee1ef2773bdfc5c3505020400044002000200050004000401040004020100d806d601e4e30002d6029372017300d6039372017301d604e5e301047302d605eded92720473038f7204b1a49072047304d6069572057d720403730595edec720272037205d803d607957205b2a4720400a7d608c2a7d609eded93c27207720893e5dc650cfe0272067306027307720193e5dc650cfe0272067308047309720495ed720993c57207c5a7d806d60ab5a4d9010a6393c2720a7208d60bdb6501fed60cb2720be5e30304730a00d60db2720be5e30404730b00d60e957202b2a4730c00957203b2720be5e30504730d00a7d60fb0720a730ed9010f42639a8c720f017ec18c720f0206d1ededed93c5b2720a730f00c5a7af720ad901106393b1db630872107310edededededed93b2db6308720c73110086027312731393cbc2720c7314938cc7720c01a393b2db6308720d73150086027316731793cbc2720ee4c6720d070e938cc7720e02b3b48cc7720c0273187319830202731a731bd801d6107ea30593e4c6720e071183030572107210731c957202d801d610b2a5731d00eded93c27210c2720e93db63087210db6308720e92997ec17210067ec1720e06720fd801d610957203b2a5e5e30204731e00a7edededed93c27210720893b1db63087210731f93b1720ab1a493b1a57320937ec1721006720fd17209d17321";

/* ---------------- Writing registers (codec.ts) ---------------- */

const HEX = /^(?:[0-9a-f]{2})*$/;

function zigzag(n: bigint): bigint {
  return n >= 0n ? n << 1n : (-n << 1n) - 1n;
}

function lenHex(bytes: string): string {
  return bytesToHex(writeVlq(BigInt(bytes.length / 2)));
}

function checkHex(hex: string): string {
  const lower = hex.toLowerCase();
  if (!HEX.test(lower)) throw new Error("hex");
  return lower;
}

export function encodeCollByte(hex: string): string {
  const bytes = checkHex(hex);
  return `0e${lenHex(bytes)}${bytes}`;
}

export function encodeCollCollByte(items: readonly string[]): string {
  return `1a${bytesToHex(writeVlq(BigInt(items.length)))}${items.map((item) => {
    const bytes = checkHex(item);
    return `${lenHex(bytes)}${bytes}`;
  }).join("")}`;
}

export function encodeCollLong(values: readonly bigint[]): string {
  const limit = 1n << 63n;
  return `11${bytesToHex(writeVlq(BigInt(values.length)))}${values.map((value) => {
    if (value < -limit || value >= limit) throw new Error("long");
    return bytesToHex(writeVlq(zigzag(value)));
  }).join("")}`;
}

/** (Coll[Byte], Coll[Byte]): R7's (tokenIn, tokenOut), empty bytes for ERG. */
export function encodePairBytes(first: string, second: string): string {
  const a = checkHex(first);
  const b = checkHex(second);
  return `3c0e0e${lenHex(a)}${a}${lenHex(b)}${b}`;
}

/** SigmaProp proveDlog(pk). */
export function encodeProveDlog(pk33Hex: string): string {
  const pk = checkHex(pk33Hex);
  if (!/^0[23][0-9a-f]{64}$/.test(pk)) throw new Error("pk");
  return `08cd${pk}`;
}

/* ---------------- Building an order and its cancel (orders.ts) ---------------- */

/**
 * LithosDex V2 order boxes: built exactly as LithosDex's own LD2Orders.fund / LD2Streams.fund /
 * fundLimit do, read back from any box, and cancelled (mode 1) by the key in R8. The registers:
 *   R4 recipient tree, R5 venue ids, R6 terms (Coll[Long]), R7 (tokenIn, tokenOut) with empty bytes
 *   for ERG, R8 the cancel SigmaProp, R9 (streams) the first box's id on every successor.
 * Assets here use ERG_ID for ERG; the registers write ERG as empty bytes.
 */

const LONG_MAX = (1n << 63n) - 1n;
const INT_MAX = 2_147_483_647;
const HEX64 = /^[0-9a-f]{64}$/;
const PK33 = /^0[23][0-9a-f]{64}$/;

/** A box an order is built as: an output candidate (no id yet). */
export interface Ld2Candidate {
  value: bigint;
  ergoTree: string;
  assets: { tokenId: string; amount: bigint }[];
  additionalRegisters: Record<string, string>;
}

/** What every V2 order the endpoint builds shares: the owner key cancels, and every payout and refund goes to its P2PK tree. */
interface Ld2Common {
  /** The owner's 33-byte key, hex: R8 = proveDlog(owner), R4 = its P2PK tree. */
  owner: string;
  tokenIn: string;
  tokenOut: string;
  maxDropBps: number;
  /** ERG execution fee per fill (the ERG tier, or the ERG part of the LIT tier). */
  lithosExecFeeErg: bigint;
  /** Raw LIT per fill (LIT tier), 0 for the ERG tier. */
  lithosExecFeeLit: bigint;
  expiryHeight: number;
  /** Pool NFTs / position ids each fill may settle against; every one must be listed in the block. */
  venues: readonly string[];
}

export interface Ld2SwapTerms extends Ld2Common {
  amountIn: bigint;
  minOut: bigint;
  /** Fee a public fallback executor keeps; 0 without a fallback. */
  publicExecFeeErg: bigint;
  /** Height from which a normal block may fill it publicly; 0 never. */
  fallbackHeight: number;
  /** ERG for the payout box, returned with the fill (at least 0.001 ERG). */
  refundErg?: bigint;
}

/** The P2PK tree of a key: where an order pays and refunds. */
export function ld2OwnerTree(pk33Hex: string): string {
  if (!PK33.test(pk33Hex)) throw new Error("pk");
  return `0008cd${pk33Hex}`;
}

/** An asset as R7 writes it: ERG is empty. */
function regId(assetId: string): string {
  return assetId === ERG_ID ? "" : assetId;
}

function checkLong(value: bigint, what: string, min = 0n): void {
  if (typeof value !== "bigint" || value < min || value > LONG_MAX) throw new Error(what);
}

function checkHeight(value: number, what: string, min = 0): void {
  if (!Number.isSafeInteger(value) || value < min || value > INT_MAX) throw new Error(what);
}

function checkCommon(t: Ld2Common): void {
  if (!PK33.test(t.owner)) throw new Error("owner");
  for (const id of [t.tokenIn, t.tokenOut]) if (!HEX64.test(id)) throw new Error("asset");
  if (t.tokenIn === t.tokenOut) throw new Error("pair");
  if (!Number.isInteger(t.maxDropBps) || t.maxDropBps < 0 || t.maxDropBps > 10_000) throw new Error("maxDropBps");
  checkLong(t.lithosExecFeeErg, "fee");
  checkLong(t.lithosExecFeeLit, "fee");
  checkHeight(t.expiryHeight, "expiry", 1);
  if (t.venues.length === 0 || t.venues.length > 32 || t.venues.some((id) => !HEX64.test(id)) || new Set(t.venues).size !== t.venues.length) {
    throw new Error("venues");
  }
}

/** The tokens a box holds: `count` x amount of tokenIn (none for ERG) and `count` x the LIT fee, one entry when selling LIT. */
function heldTokens(tokenIn: string, sold: bigint, litFees: bigint): { tokenId: string; amount: bigint }[] {
  const out: { tokenId: string; amount: bigint }[] = [];
  if (tokenIn !== ERG_ID) out.push({ tokenId: tokenIn, amount: tokenIn === LD2_LIT_ID ? sold + litFees : sold });
  if (litFees > 0n && tokenIn !== LD2_LIT_ID) out.push({ tokenId: LD2_LIT_ID, amount: litFees });
  for (const token of out) checkLong(token.amount, "amount", 1n);
  return out;
}

function commonRegisters(t: Ld2Common, terms: readonly bigint[]): Record<string, string> {
  return {
    R4: encodeCollByte(ld2OwnerTree(t.owner)),
    R5: encodeCollCollByte(t.venues),
    R6: encodeCollLong(terms),
    R7: encodePairBytes(regId(t.tokenIn), regId(t.tokenOut)),
    R8: encodeProveDlog(t.owner),
  };
}

/** LD2_Order (LD2Orders.fund): the sold amount, the larger execution fee and refundErg for the payout. */
export function ld2SwapBox(t: Ld2SwapTerms): Ld2Candidate {
  checkCommon(t);
  checkLong(t.amountIn, "amount", 1n);
  checkLong(t.minOut, "minimum", 1n);
  checkLong(t.publicExecFeeErg, "fee");
  checkHeight(t.fallbackHeight, "fallback");
  if (t.expiryHeight <= t.fallbackHeight) throw new Error("expiry");
  const refundErg = t.refundErg ?? LD2_PAYOUT_BOX_ERG;
  if (refundErg < LD2_PAYOUT_BOX_ERG) throw new Error("refund");
  const maxFee = t.lithosExecFeeErg > t.publicExecFeeErg ? t.lithosExecFeeErg : t.publicExecFeeErg;
  const value = (t.tokenIn === ERG_ID ? t.amountIn : 0n) + maxFee + refundErg;
  checkLong(value, "value", 1n);
  return {
    value,
    ergoTree: LD2_ORDER_TREE,
    assets: heldTokens(t.tokenIn, t.amountIn, t.lithosExecFeeLit),
    additionalRegisters: commonRegisters(t, [
      t.amountIn, t.minOut, BigInt(t.maxDropBps), t.lithosExecFeeErg, t.lithosExecFeeLit, t.publicExecFeeErg,
      BigInt(t.fallbackHeight), BigInt(t.expiryHeight),
    ]),
  };
}

/**
 * The outputs of an owner's cancel besides the miner fee and change: everything the box holds back
 * to the owner tagged R4 = the box id (as LD2Orders.cancel tags it), less `minerFee` and the exit
 * fee; a chain past hop 0 adds the LD2_RollupFeeBox output (no tokens, the fee, R4 = the box id).
 * `refundValue` may be under what a box needs when the order is small: the caller adds a wallet input.
 */
export function ld2CancelOutputs(box: Ld2BoxLike, ownerPk: string, minerFee: bigint): { refund: Ld2Candidate; exitFee: Ld2Candidate | null; shortfall: bigint } {
  const info = ld2CancelInfo(box);
  if (!info) throw new Error("order");
  if (info.ownerPk !== ownerPk) throw new Error("owner");
  const value = BigInt(box.value);
  const assets = (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: BigInt(asset.amount) }));
  const tag = { R4: encodeCollByte(box.boxId) };
  const left = value - minerFee - info.exitFee;
  const refundValue = left >= LD2_PAYOUT_BOX_ERG ? left : LD2_PAYOUT_BOX_ERG;
  return {
    refund: { value: refundValue, ergoTree: ld2OwnerTree(ownerPk), assets, additionalRegisters: tag },
    exitFee: info.exitFee > 0n ? { value: info.exitFee, ergoTree: LD2_ROLLUP_FEE_TREE, assets: [], additionalRegisters: tag } : null,
    shortfall: refundValue - left,
  };
}

/** BLAKE2b-256 of a tree, hex: how the singleton's R6 and the chain's exit fee name a script. */
export function ld2TreeHash(ergoTree: string): string {
  return bytesToHex(blake2b(hexToBytes(ergoTree)));
}

/* ---------------- The singleton and the hubs as the endpoint quotes them (venues.ts) ---------------- */

/**
 * What an order's R5 may name and what a protected fill can be expected to pay, read from live boxes:
 * the settlement singleton (fee minimums, venue kinds, last settlement), V2 full-range pools, the V1
 * hub and the configured ErgoDEX pools. Quotes are single-venue outputs at the settlement's own fee
 * (LithosDex's integration docs, "Exact integer swap arithmetic"); a batch pays at least the best of
 * them plus 65 % of any split saving, before CoW and before other orders on the same side.
 */

/** Venue kinds, as indices of the singleton's R6. */
export const LD2_KIND = { fullRange: 0, cl: 1, ergodexN2T: 2, ergodexT2T: 3, v1Hub: 4, mew: 5 } as const;

export interface Ld2Singleton {
  boxId: string;
  /** R4: the 18 settlement parameters. */
  params: bigint[];
  /** R6: the venue kinds' tree hashes, by kind. */
  venueTypes: string[];
  /** R8._1: the height of the last V2 settlement; 0 until the first. */
  lastSettlementHeight: number;
  /** R4(6): the ERG-only execution fee every order fill pays at least. */
  minLithosFeeErg: bigint;
}

function zigzag32(n: bigint): number {
  return Number((n >> 1n) ^ -(n & 1n));
}

/** The live singleton (the box holding the settlement NFT first), or null when the box is not one. */
export function decodeLd2Singleton(box: NodeBox): Ld2Singleton | null {
  if (box.assets?.[0]?.tokenId !== LD2_SETTLEMENT_NFT) return null;
  const params = decodeCollLong(box.additionalRegisters?.R4);
  const venueTypes = decodeCollCollByte(box.additionalRegisters?.R6);
  if (!params || params.length < 18 || !venueTypes || venueTypes.length < 6) return null;
  // R8: (Int, Coll[Byte]) = 40 0e, the height (zigzag VLQ), then the 32-byte state hash.
  let lastSettlementHeight = -1;
  try {
    const r8 = hexToBytes(String(box.additionalRegisters?.R8 ?? ""));
    if (r8[0] === 0x40 && r8[1] === 0x0e) lastSettlementHeight = zigzag32(readVlq(r8, 2)[0]);
  } catch {
    lastSettlementHeight = -1;
  }
  if (lastSettlementHeight < 0) return null;
  return { boxId: box.boxId, params, venueTypes, lastSettlementHeight, minLithosFeeErg: params[6] };
}

/** A venue an order may name, with the box it was read from. */
export interface Ld2Venue {
  id: string;
  kind: "full-range" | "v1-hub" | "ergodex";
  boxId: string;
  /** Output of the whole amount through this venue alone at the settlement's fee; 0 when it cannot quote. */
  quote(assetIn: string, amountIn: bigint): bigint;
}

export function ld2FullRangeVenue(pool: Ld2FullRangePool): Ld2Venue {
  return { id: pool.poolNft, kind: "full-range", boxId: pool.boxId, quote: (assetIn, amountIn) => ld2FullRangeProtectedOut(pool, assetIn, amountIn) };
}

/**
 * The V1 ERG/LIT hub as a settlement entry: kind 4, its fee numerator dexFee x (10000 - max(side
 * fees)) / 10000 on the pool's reserves (LithosDex's integration docs, "Legacy venues"). Null unless the box is the hub
 * and its tree is the one the singleton lists as kind 4.
 */
export function ld2V1HubVenue(box: NodeBox, singleton: Ld2Singleton): Ld2Venue | null {
  if (ld2TreeHash(box.ergoTree) !== singleton.venueTypes[LD2_KIND.v1Hub]) return null;
  const pool = decodeLithosPool(box);
  if (!pool || !pool.lithos || pool.poolId !== LD2_V1_HUB_POOL_NFT) return null;
  const side = BigInt(Math.max(pool.lithos.ergFeeNum, pool.lithos.tokenFeeNum));
  const feeNum = (BigInt(pool.feeNum) * (10_000n - side)) / 10_000n;
  return {
    id: pool.poolId,
    kind: "v1-hub",
    boxId: box.boxId,
    quote: (assetIn, amountIn) => {
      const xIn = assetIn === pool.xId;
      if (!xIn && assetIn !== pool.yId) return 0n;
      return amountOut(xIn ? pool.xRaw : pool.yRaw, xIn ? pool.yRaw : pool.xRaw, amountIn, Number(feeNum), 10_000);
    },
  };
}
