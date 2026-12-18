/**
 * The V3 protocol fee: the config box that sets it, the fee due on a swap, and what a whole budget buys
 * from one position once that fee is paid on top.
 * Source: packages/venues/src/clmm-v3/protocol-fee.ts of the ErgoDEX application.
 */
import type { NodeBox } from "../amm-v2/decode.ts";
import { bytesToHex, hexToBytes, readVlq } from "../sigma.ts";
import { CL_FEE_DENOM, type ClmmDirection, type ClmmState, type ClProtocolConfig } from "./types.ts";
import { collLongs } from "./parse.ts";
import { quoteExactIn, type ClQuote } from "./math.ts";

/** cl-validator.es PHI_CAP (raised from 2500 in the ceiling round): a config box may set more; the
 *  validator clamps instead of rejecting. */
export const PHI_CAP = 10000n;

/** cl-validator.es FLOOR_CAP (50 bps; the intended floor is 10, the cap leaves room to tune). Same
 *  clamp-not-reject treatment as PHI_CAP. crux-boxes protocol_fee.rs has the same 50. */
export const FLOOR_CAP = 50n;

/** cl-validator.es CEIL_CAP: the protocol fee never exceeds this many bps of the amount. A legacy
 *  four-entry table has no ceiling of its own and quotes with this cap (crux-boxes does the same). */
export const CEIL_CAP = 50n;

/** cl-validator.es: phi and the caps are bps, the LP fee ppm, so `due` divides by 10^4 x 10^6. */
const RATE_DENOM = 10_000n * CL_FEE_DENOM;

function zigzagDecode(n: bigint): bigint {
  return (n >> 1n) ^ -(n & 1n);
}

/** Serialized Coll[Byte] register value. */
function collBytes(hex: string): Uint8Array | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x0e) return null;
  const [len, at] = readVlq(buf, 1);
  return buf.slice(at, at + Number(len));
}

/** Serialized Coll[GroupElement] register value: 33-byte points, as hex. */
function collGroupElements(hex: string): string[] | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x13) return null;
  let at = 1;
  let count: bigint;
  [count, at] = readVlq(buf, at);
  const out: string[] = [];
  for (let i = 0; i < Number(count); i++) {
    out.push(bytesToHex(buf.slice(at, at + 33)));
    at += 33;
  }
  return out;
}

/** Serialized Int register value. */
function intValue(hex: string): number | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x04) return null;
  const [z] = readVlq(buf, 1);
  return Number(zigzagDecode(z));
}

function clamp(v: bigint, cap: bigint): bigint {
  if (v < 0n) return 0n;
  return v > cap ? cap : v;
}

/**
 * Parse a CL protocol-fee config box (cl-config.es), mirroring crux-boxes
 * `cl/protocol_fee.rs`. `configNftId` and `configTreeHex` are the deployment's
 * config NFT id and the config script bytes (mainnet has neither yet), so the
 * caller supplies them explicitly. R5 is the six-entry table (CL phi, floor, ceiling, then the
 * same for CP) or the legacy four (no ceilings). Out-of-range rates clamp to their caps, never
 * reject; the raw values stay for audit.
 */
export function parseClProtocolConfig(box: NodeBox, configNftId: string, configTreeHex: string): ClProtocolConfig | null {
  if (box.ergoTree !== configTreeHex) return null;
  const nft = box.assets?.[0];
  if (!nft || nft.tokenId !== configNftId) return null;

  const regs = box.additionalRegisters ?? {};
  const receiver = collBytes(regs.R4 ?? "");
  if (!receiver) return null;
  const r5 = collLongs(regs.R5 ?? "");
  if (!r5 || (r5.length !== 6 && r5.length !== 4)) return null;
  const signers = collGroupElements(regs.R6 ?? "");
  if (!signers) return null;
  const threshold = intValue(regs.R7 ?? "");
  if (threshold === null) return null;

  const [phiRaw, floorBpsRaw] = r5;
  const ceilBpsRaw = r5.length === 6 ? r5[2] : null;
  return {
    receiverPropBytes: bytesToHex(receiver),
    phiRaw,
    floorBpsRaw,
    ceilBpsRaw,
    phi: clamp(phiRaw, PHI_CAP),
    floorBps: clamp(floorBpsRaw, FLOOR_CAP),
    ceilBps: ceilBpsRaw === null ? CEIL_CAP : clamp(ceilBpsRaw, CEIL_CAP),
    signers,
    threshold,
  };
}

/**
 * cl-validator.es's protocol-fee due formula, exactly:
 *   rateScaled = min(max(phi * lpFeePpm, floorBps * FEE_DENOM), ceilBps * FEE_DENOM)
 *   due        = floor(d * rateScaled / 10^10)
 * using the config's already-clamped phi/floorBps/ceilBps. d <= 0 pays nothing
 * (the side that didn't grow). Paid on top of the position's gross input,
 * never netted against it.
 */
export function protocolFeeDue(d: bigint, lpFeePpm: bigint, config: ClProtocolConfig): bigint {
  if (d <= 0n) return 0n;
  const share = config.phi * lpFeePpm;
  const floor = config.floorBps * CL_FEE_DENOM;
  const ceil = config.ceilBps * CL_FEE_DENOM;
  const atLeast = share > floor ? share : floor;
  const rateScaled = atLeast < ceil ? atLeast : ceil;
  return (d * rateScaled) / RATE_DENOM;
}

/**
 * What a taker's whole `budget` buys from one position (crux-boxes `protocol_fee.rs`
 * `quote_for_budget_reference`): the largest position gross input g with g + the protocol fee due on
 * its net growth <= budget, and that quote. `g + due` never decreases as g grows, so the binary search
 * is exact. A route leg's input on a CL range is this budget (the router's taker money). Null when the
 * budget buys nothing.
 */
export function quoteForBudget(pos: ClmmState, direction: ClmmDirection, budget: bigint, config: ClProtocolConfig): { quote: ClQuote; protocolFee: bigint } | null {
  if (budget <= 0n) return null;
  const fits = (gross: bigint): boolean => {
    try {
      return gross + protocolFeeDue(quoteExactIn(pos, direction, gross).netIn, pos.feePpm, config) <= budget;
    } catch {
      return false;
    }
  };
  let lo = 0n;
  let hi = budget;
  while (lo < hi) {
    const mid = lo + (hi - lo + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  if (lo === 0n) return null;
  const quote = quoteExactIn(pos, direction, lo);
  return { quote, protocolFee: protocolFeeDue(quote.netIn, pos.feePpm, config) };
}
