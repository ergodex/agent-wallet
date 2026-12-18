/**
 * What one fill of a Machina order exchanges, and the box the contract expects after it.
 * Source: packages/venues/src/machina/exchange.ts of the ErgoDEX application.
 */
import { booleanConstant, bytesToHex, collByteConstant, hexToBytes, intConstant } from "../sigma.ts";
import type { MachinaOrder } from "./decode.ts";
import {
  GRID_ACTION_VAR,
  GRID_CHILD_INDEX_VAR,
  LIMIT_CHILD_INDEX_VAR,
  SAFE_MIN_BOX_VALUE,
  type Side,
} from "./templates.ts";

const MAX_I64 = (1n << 63n) - 1n;

/**
 * Conservative stand-in for the Rust port's exact `min_candidate_value` of the
 * post-sell box (successor or owner payout, measured at max width). 0.002 ERG
 * is above any realistic serialized minimum, so sell capacity shrinks slightly
 * versus the contract's true bound. Side effect: a limit sell fill can never
 * leave less than SAFE_MIN_BOX_VALUE behind, so the limit+sell PayOwner rule
 * is unreachable under this reserve: such orders drain by successor fills
 * until the remainder no longer covers one token.
 */
export const MIN_RESERVE = 2_000_000n;

export type Outcome = "successor" | "payOwner";

export interface Exchange {
  side: Side;
  tokens: bigint;
  /** nanoERG that change hands, always tokens * price. */
  erg: bigint;
  outcome: Outcome;
}

/** Positive price for `side`, if the order trades that way. */
export function price(order: MachinaOrder, side: Side): bigint | null {
  const p = side === "buy" ? order.buyPrice : order.sellPrice;
  return p !== null && p > 0n ? p : null;
}

/** Most tokens a taker can move on `side` in one fill. */
export function maxTokens(order: MachinaOrder, side: Side): bigint {
  const p = price(order, side);
  if (p === null) return 0n;
  let limit: bigint;
  if (side === "buy") {
    const byValue = (MAX_I64 - order.value) / p;
    limit = order.tokenAmount < byValue ? order.tokenAmount : byValue;
  } else {
    const headroom = order.value - MIN_RESERVE;
    const byErg = (headroom > 0n ? headroom : 0n) / p;
    const byAmount = MAX_I64 - order.tokenAmount;
    limit = byErg < byAmount ? byErg : byAmount;
  }
  return limit > 0n ? limit : 0n;
}

/** The exchange for `tokens` on `side`; null if the contract would reject it. */
export function exchange(order: MachinaOrder, side: Side, tokens: bigint): Exchange | null {
  const p = price(order, side);
  if (p === null || tokens <= 0n || tokens > maxTokens(order, side)) return null;
  const erg = tokens * p;
  let outcome: Outcome = "successor";
  if (order.kind === "limit" && side === "buy" && tokens === order.tokenAmount) outcome = "payOwner";
  else if (order.kind === "limit" && side === "sell" && order.value - erg < SAFE_MIN_BOX_VALUE) outcome = "payOwner";
  return { side, tokens, erg, outcome };
}

/** Value and token amount of the box the contract expects after `ex`. */
export function successorOf(order: MachinaOrder, ex: Exchange): { value: bigint; tokenAmount: bigint; payout: boolean } {
  const payout = ex.outcome === "payOwner";
  if (ex.side === "buy") {
    return { value: order.value + ex.erg, tokenAmount: order.tokenAmount - ex.tokens, payout };
  }
  return { value: order.value - ex.erg, tokenAmount: order.tokenAmount + ex.tokens, payout };
}

/**
 * Registers of the expected output: a payout box carries only R4 = spent box
 * id; a successor carries the order's registers forward and records the spent
 * box id in grid R6 / limit R7.
 */
export function successorRegisters(order: MachinaOrder, ex: Exchange): Record<string, string> {
  const spentId = bytesToHex(collByteConstant(hexToBytes(order.boxId)));
  if (ex.outcome === "payOwner") return { R4: spentId };
  const carried: Record<string, string> =
    order.kind === "grid"
      ? { R4: order.registers.R4, R5: order.registers.R5 }
      : { R4: order.registers.R4, R5: order.registers.R5, R6: order.registers.R6 };
  carried[order.kind === "grid" ? "R6" : "R7"] = spentId;
  return carried;
}

/** Context variables that point the contract at output `outIdx`. */
export function contextExtension(order: MachinaOrder, ex: Exchange, outIdx: number): Record<number, string> {
  if (order.kind === "grid") {
    return {
      [GRID_ACTION_VAR]: bytesToHex(booleanConstant(ex.side === "buy")),
      [GRID_CHILD_INDEX_VAR]: bytesToHex(intConstant(outIdx)),
    };
  }
  return { [LIMIT_CHILD_INDEX_VAR]: bytesToHex(intConstant(outIdx)) };
}
