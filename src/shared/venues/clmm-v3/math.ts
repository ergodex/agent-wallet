/**
 * The curve of a Concentrated (V3) position: what an exact input buys from it.
 * Source: packages/venues/src/clmm-v3/math.ts of the ErgoDEX application.
 */
import { CL_FEE_DENOM, type ClmmDirection, type ClmmState } from "./types.ts";

/**
 * Curve math for CL positions, bigint throughout: a port of crux-boxes
 * `cl/math.rs`, matching cl-validator.es's BigInt arithmetic.
 *
 * With X = x + vx, Y = y + vy a swap is valid iff X'*Y' >= X*Y on net
 * reserves and both post-trade net reserves stay >= 0. For the asset whose
 * net reserve grows by d > 0 the accrued-fee counter must grow by df with
 * df*(FEE_DENOM - feePpm) >= d*feePpm; the smallest such df is feeDue(d).
 * Gross input paid by the taker is d + df.
 *
 * Every function rounds in the position's favour: outputs down, required fee
 * accrual up, and gross-input searches never pick a split the validator
 * would reject.
 */

export interface ClQuote {
  /** Amount of the output asset the taker receives. */
  amountOut: bigint;
  /** Net reserve growth on the input side (d). */
  netIn: bigint;
  /** Fee accrual on the input side (df). */
  fee: bigint;
  /** Gross amount the taker pays in (netIn + fee). */
  grossIn: bigint;
  newX: bigint;
  newY: bigint;
  newFeeX: bigint;
  newFeeY: bigint;
}

/** ceil(num / den) for non-negative num and strictly positive den. */
function ceilDiv(num: bigint, den: bigint): bigint {
  const q = num / den;
  return num % den === 0n ? q : q + 1n;
}

/**
 * Minimum legal fee accrual df for a net reserve growth d >= 0:
 * ceil(d * feePpm / (FEE_DENOM - feePpm)). feePpm >= FEE_DENOM degrades to
 * zero instead of dividing by zero (unreachable via parseClPosition).
 */
export function feeDue(d: bigint, feePpm: bigint): bigint {
  if (d === 0n) return 0n;
  const denom = CL_FEE_DENOM - feePpm;
  if (denom <= 0n) return 0n;
  return ceilDiv(d * feePpm, denom);
}

interface Sides {
  inNet: bigint;
  inV: bigint;
  outNet: bigint;
  outV: bigint;
}

function sides(pos: ClmmState, direction: ClmmDirection): Sides {
  return direction === "x-for-y"
    ? { inNet: pos.x, inV: pos.vx, outNet: pos.y, outV: pos.vy }
    : { inNet: pos.y, inV: pos.vy, outNet: pos.x, outV: pos.vx };
}

function buildQuote(pos: ClmmState, direction: ClmmDirection, d: bigint, df: bigint, outNetPrime: bigint): ClQuote {
  const s = sides(pos, direction);
  if (outNetPrime < 0n) throw new Error("range exhausted");
  const amountOut = s.outNet - outNetPrime;
  if (amountOut < 0n) throw new Error("range exhausted");
  const inNetPrime = s.inNet + d;
  const xForY = direction === "x-for-y";
  return {
    amountOut,
    netIn: d,
    fee: df,
    grossIn: d + df,
    newX: xForY ? inNetPrime : outNetPrime,
    newY: xForY ? outNetPrime : inNetPrime,
    newFeeX: xForY ? pos.feeX + df : pos.feeX,
    newFeeY: xForY ? pos.feeY : pos.feeY + df,
  };
}

/** Largest d >= 0 with d + feeDue(d, feePpm) <= gross. feeDue is non-decreasing in d, so the binary search is exact. */
function maxDForGross(gross: bigint, feePpm: bigint): bigint {
  let lo = 0n;
  let hi = gross;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (mid + feeDue(mid, feePpm) <= gross) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/**
 * Quote a swap given the exact gross amount the taker pays in. Finds the
 * largest d payable from amountInGross, then the smallest legal output-side
 * successor Y' = max(ceil(K/X'), outV); the clamp to outV is the rangeOk
 * floor (K can sit below outV on a degenerate input side). Throws "range
 * exhausted" when the position lacks liquidity for the requested gross.
 */
export function quoteExactIn(pos: ClmmState, direction: ClmmDirection, amountInGross: bigint): ClQuote {
  if (amountInGross <= 0n) throw new Error("amountInGross must be positive");
  const s = sides(pos, direction);
  const d = maxDForGross(amountInGross, pos.feePpm);
  const df = feeDue(d, pos.feePpm);

  const k = (s.inNet + s.inV) * (s.outNet + s.outV);
  const xPrime = s.inNet + s.inV + d;
  if (xPrime === 0n) throw new Error("range exhausted");
  const outVPrime = ceilDiv(k, xPrime) > s.outV ? ceilDiv(k, xPrime) : s.outV;
  const outNetPrime = outVPrime - s.outV;
  return buildQuote(pos, direction, d, df, outNetPrime);
}
