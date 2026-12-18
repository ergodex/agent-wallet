/**
 * Constant-product arithmetic: the output of a pool for an input at its fee, and a slippage floor.
 * Source: packages/venues/src/amm-v2/quote.ts of the ErgoDEX application.
 */

export function amountOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint, feeNum: number, feeDenom: number): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const num = BigInt(feeNum);
  const den = BigInt(feeDenom);
  const out = (reserveOut * amountIn * num) / (reserveIn * den + amountIn * num);
  if (out <= 0n || out >= reserveOut) return 0n;
  return out;
}

export function applySlippage(amount: bigint, slippageBps: number): bigint {
  if (slippageBps < 0 || slippageBps >= 10_000) throw new Error("slippage");
  return (amount * BigInt(10_000 - slippageBps)) / 10_000n;
}
