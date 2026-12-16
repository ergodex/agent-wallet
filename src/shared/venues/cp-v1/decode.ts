import type { NodeBox } from "../amm-v2/decode.ts";
import { hexToBytes, readVlq } from "../sigma.ts";
import { ERG_ID, type PoolState } from "../types.ts";
import { CP_FEE_DENOM, cpTreeOf, type CpKind } from "./templates.ts";

export const CP_VENUE = "cp-v1";

/** R4 of a CP pool: `Int` feeNum. Not range-checked, as crux-boxes `CpPool::try_from_box`: a pool
 *  created with a fee outside 1..=10000 still parses (its LPs can redeem) but cannot swap. */
function intRegister(hex: string): number | null {
  if (!/^04[0-9a-f]+$/.test(hex)) return null;
  const [z] = readVlq(hexToBytes(hex), 1);
  const n = Number((z >> 1n) ^ -(z & 1n));
  return Number.isSafeInteger(n) && n >= -(2 ** 31) && n < 2 ** 31 ? n : null;
}

/**
 * A Crux CP pool box (crux-boxes `cp/parse.rs`): the script is a known network's N2T or T2T tree,
 * tokens exactly [NFT (amount 1), LP, Y] (N2T, X = the box's ERG) or [NFT, LP, X, Y] (T2T, the ERG
 * is no reserve) and an Int in R4. Null for any other box. Kind "cfmm" is N2T, "n2n" T2T, as for
 * the V2 pools; `cp` keeps what only CP has.
 */
export function decodeCpPool(box: NodeBox): PoolState | null {
  const found = cpTreeOf(box.ergoTree);
  if (!found) return null;
  const kind: CpKind = found.tree.kind;
  const assets = box.assets ?? [];
  if (assets.length !== (kind === "n2t" ? 3 : 4)) return null;
  if (BigInt(assets[0].amount) !== 1n) return null;
  const feeNum = intRegister(box.additionalRegisters?.R4 ?? "");
  if (feeNum === null) return null;
  const value = BigInt(box.value);
  const [nft, lp] = assets;
  const x = kind === "n2t" ? { id: ERG_ID, raw: value } : { id: assets[2].tokenId, raw: BigInt(assets[2].amount) };
  const y = assets[assets.length - 1];
  return {
    venueId: CP_VENUE,
    kind: kind === "n2t" ? "cfmm" : "n2n",
    poolId: nft.tokenId,
    boxId: box.boxId,
    height: box.inclusionHeight ?? box.creationHeight,
    xId: x.id,
    yId: y.tokenId,
    xRaw: x.raw,
    yRaw: BigInt(y.amount),
    lpId: lp.tokenId,
    lpUnissued: BigInt(lp.amount),
    feeNum,
    feeDenom: CP_FEE_DENOM,
    cp: { network: found.deployment.network, kind, scriptHash: found.tree.scriptHash, ergValue: value },
  };
}
