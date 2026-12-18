export const ERG_ID = "0000000000000000000000000000000000000000000000000000000000000000";
export const FEE_DENOM = 1000;

/** Crux constant-product pool state that does not fit the shared CPMM shape (cp-v1/decode.ts). */
export interface CpExtra {
  /** crux-boxes `cl-deployments.toml` network whose pool script the box carries. */
  network: string;
  kind: "n2t" | "t2t";
  /** blake2b256 of the pool script: the config box's R8 must list it for the pool to trade. */
  scriptHash: string;
  /** The box's ERG: the X reserve of an N2T pool, no reserve in a T2T one. */
  ergValue: bigint;
}

/**
 * LithosDex pool state that does not fit the shared CPMM shape. Registers of the live box.
 * X is ERG in an ERG/token pool (kind "cfmm") and tokens(1) in a token/token pool (kind "n2n").
 */
export interface LithosExtra {
  /** R6(0): X fees accrued, not yet flushed to the vault. xRaw is already net of this. */
  pendingX: bigint;
  /** R6(1): Y side of the same. yRaw is already net of this. */
  pendingY: bigint;
  /** R5(1): protocol fee numerator on X in (ERG in for kind "cfmm"), over feeDenom. */
  ergFeeNum: number;
  /** R5(2): protocol fee numerator on Y in, over feeDenom. */
  tokenFeeNum: number;
  /** R7: cumulative X fee per share, scaled by 1e27. */
  accX: bigint;
  /** R8: cumulative Y fee per share, same scale. */
  accY: bigint;
  /** Provision tokens still in the pool; one leaves per deposit. */
  provTokensLeft: bigint;
}

/**
 * A constant-product pool as its box holds it: a V2 pool (`amm-v2`), a Crux Full range pool (`cp-v1`)
 * or a LithosDex pool (`lithos-v1`).
 */
export interface PoolState {
  venueId: "amm-v2" | "lithos-v1" | "cp-v1";
  kind: "cfmm" | "n2n";
  poolId: string;
  boxId: string;
  height: number;
  xId: string;
  yId: string;
  xRaw: bigint;
  yRaw: bigint;
  lpId: string;
  lpUnissued: bigint;
  feeNum: number;
  feeDenom: number;
  /** Present only when the state was decoded from a live Lithos pool box. */
  lithos?: LithosExtra;
  /** Present only when the state was decoded from a Crux CP pool box. */
  cp?: CpExtra;
}
