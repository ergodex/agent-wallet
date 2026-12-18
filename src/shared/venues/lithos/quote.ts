/**
 * The exact output of a swap on a LithosDex pool (version 1).
 * Source: packages/venues/src/lithos/quote.ts of the ErgoDEX application.
 */

export interface LithosSwapMath {
  /** Part of the input set aside into pending for the vault. */
  protocolFee: bigint;
  /** What actually reaches the curve: amountIn - protocolFee. */
  traded: bigint;
  /** Curve output, floored exactly as the contract's inequality allows. */
  out: bigint;
}

/**
 * The exact arithmetic LD_LiquidityPool enforces on a swap, ported 1:1 from
 * LDLiquidityPool.simSwap: the side fee comes off the input first, the
 * remainder trades on the curve at dexFee over 10000. The ERG/token pool
 * truncates the side fee; the token/token pool (LDT2TLiquidityPool.simSwap)
 * rounds it up, so pass `sideFeeRoundsUp` for a pool of kind "n2n".
 */
export function lithosSwapOut(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  dexFeeNum: number,
  sideFeeNum: number,
  sideFeeRoundsUp = false,
): LithosSwapMath {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return { protocolFee: 0n, traded: 0n, out: 0n };
  const protocolFee = (amountIn * BigInt(sideFeeNum) + (sideFeeRoundsUp ? 9_999n : 0n)) / 10_000n;
  const traded = amountIn - protocolFee;
  if (traded <= 0n) return { protocolFee, traded, out: 0n };
  const num = BigInt(dexFeeNum);
  const out = (reserveOut * traded * num) / (reserveIn * 10_000n + traded * num);
  if (out <= 0n || out >= reserveOut) return { protocolFee, traded, out: 0n };
  return { protocolFee, traded, out };
}
