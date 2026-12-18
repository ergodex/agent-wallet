/**
 * A fill of a Machina order planned as the contract takes it.
 * Source: packages/venues/src/machina/fill.ts of the ErgoDEX application.
 */
import type { Side } from "./templates.ts";
import { exchange, contextExtension, successorOf, successorRegisters, type Exchange } from "./exchange.ts";
import type { MachinaOrder } from "./decode.ts";

/**
 * Machina fill planner and exactness verifier: the pure half of the live
 * Machina leg. A fill tx spends the order box plus the taker's funding and
 * has exactly two planned outputs: the contract's child at index 0 (the
 * successor order box, or the owner's payout on a completing limit order)
 * and the taker's proceeds at index 1. The child index travels in the order
 * input's context extension, so fleet's fee/change appending is safe.
 *
 * Failure mode of a wrong plan is a rejected transaction, never a loss: the
 * contract either gets its exact child or refuses the spend.
 */

export const MACHINA_MIN_BOX = 1_000_000n;

export interface MachinaPlanOutput {
  value: bigint;
  ergoTree: string;
  assets: { tokenId: string; amount: bigint }[];
  additionalRegisters: Record<string, string>;
}

export interface MachinaFillPlan {
  side: Side;
  exchange: Exchange;
  /** Outputs in tx order, before the miner fee and change are appended. */
  outputs: MachinaPlanOutput[];
  /** Context extension of the order input (child index 0). */
  extension: Record<number, string>;
  /** ERG the taker's funding must supply on top of the miner fee (buy only). */
  takerErgNeeded: bigint;
}

/** Full ErgoTree hex of the order owner: header + the R4 SigmaProp constant. */
function ownerErgoTree(order: MachinaOrder): string {
  const raw = order.registers.R4;
  if (!raw) throw new Error("machina: order lacks R4");
  return "00" + raw;
}

/**
 * Plan a fill of `order` on `side` for `amountIn` of the taker's asset
 * (nanoERG on buy, raw tokens on sell). Null when the contract would refuse
 * the fill or the taker's proceeds don't make a legal box.
 */
export function planMachinaFill(order: MachinaOrder, side: Side, amountIn: bigint, takerTree: string, childIdx = 0): MachinaFillPlan | null {
  const tokens = side === "buy" ? (order.buyPrice && order.buyPrice > 0n ? amountIn / order.buyPrice : 0n) : amountIn;
  const ex = exchange(order, side, tokens);
  if (!ex || ex.tokens <= 0n) return null;

  const succ = successorOf(order, ex);
  const successor: MachinaPlanOutput = {
    value: succ.value,
    ergoTree: succ.payout ? ownerErgoTree(order) : order.ergoTree,
    assets: succ.tokenAmount > 0n ? [{ tokenId: order.tokenId, amount: succ.tokenAmount }] : [],
    additionalRegisters: successorRegisters(order, ex),
  };

  const taker: MachinaPlanOutput =
    side === "buy"
      ? { value: MACHINA_MIN_BOX, ergoTree: takerTree, assets: [{ tokenId: order.tokenId, amount: ex.tokens }], additionalRegisters: {} }
      : { value: ex.erg, ergoTree: takerTree, assets: [], additionalRegisters: {} };
  if (side === "sell" && ex.erg < MACHINA_MIN_BOX) return null;

  return {
    side,
    exchange: ex,
    outputs: [successor, taker],
    extension: contextExtension(order, ex, childIdx),
    takerErgNeeded: side === "buy" ? ex.erg + MACHINA_MIN_BOX : 0n,
  };
}
