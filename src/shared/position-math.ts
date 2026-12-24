/**
 * Add / remove math for an existing concentrated (V3) position.
 *
 * Adjust keeps R4 (vx, vy, fee) and only sets new net reserves x/y. The position's own price is
 * (y + vy) / (x + vx) and its range is lo = vy^2 / L^2, hi = L^2 / vx^2 with L^2 = (x + vx)(y + vy).
 * Changing x/y freely would move the position's price away from the market and hand the gap to the
 * first trader who takes it, so in-range changes scale both totals (x + vx, y + vy) by the same
 * factor: the price stays put and the range widens on add, narrows on remove.
 *
 * A drained position (one side is zero, the market left its range) only changes the side it holds:
 * its price then moves further from the market, which no trade can exploit.
 * All amounts are raw integers; prices here are raw "Y per X".
 */

export interface Reserves {
  x: bigint;
  y: bigint;
  vx: bigint;
  vy: bigint;
}

/** One side is empty: the market price is outside the position's range. */
export function isDrained(r: Reserves): boolean {
  return r.x === 0n || r.y === 0n;
}

/** Raw price and range of reserves x/y with the position's fixed virtual offsets. */
export function rawRange(r: Reserves): { lo: number; price: number; hi: number } {
  const X = Number(r.x + r.vx);
  const Y = Number(r.y + r.vy);
  const l2 = X * Y;
  const vx = Number(r.vx);
  const vy = Number(r.vy);
  return {
    lo: vy === 0 ? 0 : (vy * vy) / l2,
    price: Y / X,
    hi: vx === 0 ? Infinity : l2 / (vx * vx),
  };
}

/** Human "Y per X" range; scale = 10^(decimalsX - decimalsY). */
export function humanRange(r: Reserves, scale: number): { lo: number; price: number; hi: number } {
  const raw = rawRange(r);
  return { lo: raw.lo * scale, price: raw.price * scale, hi: raw.hi * scale };
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * Amounts to add when one side is named. In range both sides grow by the same factor of their
 * totals. Drained positions are not topped up in place (the added side would sit at a stale
 * price); the caller offers a new position instead, so this returns null for them.
 */
export function addAmounts(r: Reserves, side: "x" | "y", amount: bigint): { dx: bigint; dy: bigint } | null {
  if (amount <= 0n || isDrained(r)) return null;
  const X = r.x + r.vx;
  const Y = r.y + r.vy;
  return side === "x" ? { dx: amount, dy: ceilDiv(amount * Y, X) } : { dx: ceilDiv(amount * X, Y), dy: amount };
}

/** Value of the reserves in raw Y at the position's own price, as a float (for shares only). */
function valueInY(r: Reserves): number {
  const X = Number(r.x + r.vx);
  const Y = Number(r.y + r.vy);
  return (Number(r.x) * Y) / X + Number(r.y);
}

/**
 * Largest share of the position's value (0..1) that can come out while it stays open.
 * In range: until one side reaches zero. Drained: everything but the last 1%; a full exit is a close.
 */
export function maxRemoveShare(r: Reserves): number {
  if (r.x === 0n && r.y === 0n) return 0;
  if (isDrained(r)) return 0.99;
  const X = Number(r.x + r.vx);
  const Y = Number(r.y + r.vy);
  const c = Math.min(Number(r.x) / X, Number(r.y) / Y);
  return Math.min(0.99, (2 * c * Y) / valueInY(r));
}

const SCALE = 1_000_000_000_000n;

/** Raw amounts that leave the position for a share (0..1) of its value. */
export function removeAmounts(r: Reserves, share: number): { dx: bigint; dy: bigint } {
  const s = Math.max(0, Math.min(share, maxRemoveShare(r)));
  if (s === 0) return { dx: 0n, dy: 0n };
  if (isDrained(r)) {
    const k = BigInt(Math.floor(s * 1e12));
    return { dx: (r.x * k) / SCALE, dy: (r.y * k) / SCALE };
  }
  const X = r.x + r.vx;
  const Y = r.y + r.vy;
  // Removed value is c * X at price Y/X plus c * Y, i.e. 2 * c * Y; solve c for the share.
  const c = (s * valueInY(r)) / (2 * Number(Y));
  const k = BigInt(Math.floor(c * 1e12));
  const dx = (X * k) / SCALE;
  const dy = (Y * k) / SCALE;
  return { dx: dx > r.x ? r.x : dx, dy: dy > r.y ? r.y : dy };
}
