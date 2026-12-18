/**
 * A constant-product pool read from its box: a V2 pool (the two mainnet templates), a Crux Full range
 * pool (cp-v1, an exact known tree) or a LithosDex pool (lithos/decode.ts). The wallet's price check
 * (wallet/checks.ts) prices a V2 or Full range leg on what this returns; a box that is none of them is
 * null.
 */
import { templateHex, hexToBytes, readVlq } from "../sigma.ts";
import { ERG_ID, FEE_DENOM, type PoolState } from "../types.ts";
import { CFMM_TEMPLATE, N2N_TEMPLATE } from "./templates.ts";
import { decodeLithosPool } from "../lithos/decode.ts";
import { decodeCpPool } from "../cp-v1/decode.ts";
import { cpTreeOf } from "../cp-v1/templates.ts";

export interface NodeAsset {
  tokenId: string;
  amount: number | string;
}

export interface NodeBox {
  boxId: string;
  value: number | string;
  ergoTree: string;
  creationHeight: number;
  inclusionHeight?: number;
  transactionId?: string;
  spentTransactionId?: string | null;
  assets: NodeAsset[];
  additionalRegisters: Record<string, string>;
}

function zigzagDecode(n: bigint): bigint {
  return (n >> 1n) ^ -(n & 1n);
}

/** R4 of these two templates is the fee numerator. Live boxes use Int. The t2t source also allows Long. */
export function feeNumerator(registerHex: string): number {
  const buf = hexToBytes(registerHex);
  if (buf[0] !== 0x04 && buf[0] !== 0x05) throw new Error("fee register");
  const [z] = readVlq(buf, 1);
  const n = Number(zigzagDecode(z));
  if (!Number.isInteger(n) || n <= 0 || n > FEE_DENOM) throw new Error("fee numerator");
  return n;
}

export function decodePool(box: NodeBox): PoolState | null {
  // Crux CP pools: exact trees of a known network (cp-v1/templates.ts), checked before parsing.
  if (cpTreeOf(box.ergoTree)) return decodeCpPool(box);
  let proposition = "";
  try {
    proposition = templateHex(box.ergoTree);
  } catch {
    return null;
  }
  const height = box.inclusionHeight ?? box.creationHeight;
  if (proposition !== CFMM_TEMPLATE && proposition !== N2N_TEMPLATE) return decodeLithosPool(box);
  if (proposition === CFMM_TEMPLATE) {
    if (box.assets.length !== 3) return null;
    const feeNum = feeNumerator(box.additionalRegisters.R4 ?? "");
    const [nft, lp, y] = box.assets;
    return {
      venueId: "amm-v2",
      kind: "cfmm",
      poolId: nft.tokenId,
      boxId: box.boxId,
      height,
      xId: ERG_ID,
      yId: y.tokenId,
      xRaw: BigInt(box.value),
      yRaw: BigInt(y.amount),
      lpId: lp.tokenId,
      lpUnissued: BigInt(lp.amount),
      feeNum,
      feeDenom: FEE_DENOM,
    };
  }
  if (proposition === N2N_TEMPLATE) {
    if (box.assets.length !== 4) return null;
    const feeNum = feeNumerator(box.additionalRegisters.R4 ?? "");
    const [nft, lp, x, y] = box.assets;
    return {
      venueId: "amm-v2",
      kind: "n2n",
      poolId: nft.tokenId,
      boxId: box.boxId,
      height,
      xId: x.tokenId,
      yId: y.tokenId,
      xRaw: BigInt(x.amount),
      yRaw: BigInt(y.amount),
      lpId: lp.tokenId,
      lpUnissued: BigInt(lp.amount),
      feeNum,
      feeDenom: FEE_DENOM,
    };
  }
  return null;
}
