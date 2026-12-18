/**
 * A LithosDex V2 full-range pool read from its box, and its output at the protected fee a settlement
 * pays an order: the market a V2 order's minimum is held to (wallet/checks.ts ld2VenueOut).
 * Source: packages/venues/src/lithos-v2-orders/venues.ts of the ErgoDEX application (the full-range
 * pool; the settlement singleton and the venue list are left out).
 */
import type { NodeBox } from "../amm-v2/decode.ts";
import { ERG_ID } from "../types.ts";
import { decodeCollCollByte, decodeCollLong } from "./codec.ts";
import { LD2_FULL_RANGE_GUARD_TREE } from "./trees.ts";

/** A V2 full-range pool (LD2_PoolGuard full range), with its tradable reserves. */
export interface Ld2FullRangePool {
  poolNft: string;
  boxId: string;
  tokenX: string;
  tokenY: string;
  realX: bigint;
  realY: bigint;
  publicFeeNum: bigint;
  protectedFeeNum: bigint;
  vaultNft: string;
}

function amountOfToken(box: NodeBox, tokenId: string): bigint {
  return (box.assets ?? []).reduce((sum, asset) => (asset.tokenId === tokenId ? sum + BigInt(asset.amount) : sum), 0n);
}

/** Reads a full-range pool box (LithosDex's integration docs, "Full-range pool box schema"); null for any other box. */
export function decodeLd2FullRange(box: NodeBox): Ld2FullRangePool | null {
  if (box.ergoTree !== LD2_FULL_RANGE_GUARD_TREE) return null;
  const fees = decodeCollLong(box.additionalRegisters?.R4);
  const pending = decodeCollLong(box.additionalRegisters?.R6);
  const ids = decodeCollCollByte(box.additionalRegisters?.R7);
  const nft = box.assets?.[0];
  if (!fees || fees.length !== 4 || !pending || pending.length !== 3 || !ids || ids.length !== 5 || !nft || BigInt(nft.amount) !== 1n) return null;
  const tokenX = ids[0] === "" ? ERG_ID : ids[0];
  const tokenY = ids[1];
  if (!/^[0-9a-f]{64}$/.test(tokenY) || !/^[0-9a-f]{64}$/.test(tokenX)) return null;
  const [pendingX, pendingY, rent] = pending;
  const realX = tokenX === ERG_ID ? BigInt(box.value) - rent - pendingX : amountOfToken(box, tokenX) - pendingX;
  const realY = amountOfToken(box, tokenY) - pendingY;
  if (realX <= 0n || realY <= 0n) return null;
  return { poolNft: nft.tokenId, boxId: box.boxId, tokenX, tokenY, realX, realY, publicFeeNum: fees[0], protectedFeeNum: fees[1], vaultNft: ids[2] };
}

/** True when `pool` trades `a` against `b` (either way round). */
export function ld2OnPair(pool: { tokenX: string; tokenY: string }, a: string, b: string): boolean {
  return (pool.tokenX === a && pool.tokenY === b) || (pool.tokenX === b && pool.tokenY === a);
}

/** Exact-input output of a full-range pool at its protected fee (LD2SwapMath, virtual reserves 0). */
export function ld2FullRangeProtectedOut(pool: Ld2FullRangePool, assetIn: string, amountIn: bigint): bigint {
  if (amountIn <= 0n) return 0n;
  const xIn = assetIn === pool.tokenX;
  if (!xIn && assetIn !== pool.tokenY) throw new Error("pair");
  const [rIn, rOut] = xIn ? [pool.realX, pool.realY] : [pool.realY, pool.realX];
  const fee = pool.protectedFeeNum;
  const curve = (rOut * amountIn * fee) / (rIn * 10_000n + amountIn * fee);
  return curve < rOut ? curve : rOut;
}
