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

/** A constant-product pool as its box holds it: a V2 pool (`amm-v2`) or a Crux Full range pool (`cp-v1`). */
export interface PoolState {
  venueId: "amm-v2" | "cp-v1";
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
  /** Present only when the state was decoded from a Crux CP pool box. */
  cp?: CpExtra;
}
