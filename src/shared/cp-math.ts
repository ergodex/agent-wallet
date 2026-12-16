/**
 * Full range (Crux CP) pool arithmetic, the same rules as crux-boxes cp/lifecycle.rs: a deposit is
 * the least pair that unlocks floor(dx * S / X) shares; a redeem pays floor(lp * X / S) and
 * floor(lp * Y / S). The deposit and redeem checks (sign-check-ops.ts) compute their floors with it.
 */

export const MAX_LP = 9_223_372_036_854_775_807n;

export interface CpReserves {
  x: bigint;
  y: bigint;
  /** LP in circulation: MAX - the pool's locked LP. */
  supply: bigint;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

export interface DepositPlan {
  lp: bigint;
  x: bigint;
  y: bigint;
}

function minimalPair(pool: CpReserves, shares: bigint): DepositPlan | null {
  if (shares <= 0n) return null;
  return { lp: shares, x: ceilDiv(shares * pool.x, pool.supply), y: ceilDiv(shares * pool.y, pool.supply) };
}

/** Add up to `dx` of X: the shares it buys and the least pair that unlocks them. */
export function depositByX(pool: CpReserves, dx: bigint): DepositPlan | null {
  return dx > 0n ? minimalPair(pool, (dx * pool.supply) / pool.x) : null;
}

export function depositByY(pool: CpReserves, dy: bigint): DepositPlan | null {
  return dy > 0n ? minimalPair(pool, (dy * pool.supply) / pool.y) : null;
}

export function redeem(pool: CpReserves, lp: bigint): { x: bigint; y: bigint } {
  return { x: (lp * pool.x) / pool.supply, y: (lp * pool.y) / pool.supply };
}
