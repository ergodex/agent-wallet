/**
 * A Machina order as a route venue: which side a pair takes, and what an exact input gets from the order.
 * Source: packages/venues/src/routing/machina.ts of the ErgoDEX application.
 */
import type { NodeBox } from "../amm-v2/decode.ts";
import { applySlippage } from "../amm-v2/quote.ts";
import type { MachinaOrder } from "../machina/decode.ts";
import { planMachinaFill } from "../machina/fill.ts";
import { ERG_ID } from "../types.ts";
import type { RouteLegQuote, RouteLegRequest, RouteSource } from "./types.ts";

const DIRECT_CHECK_TREE = `0008cd03${"ab".repeat(32)}`;

export interface MachinaSourceState {
  box: NodeBox;
  order: MachinaOrder;
  height: number;
}

export function machinaSide(assetInId: string, tokenId: string): "buy" | "sell" | null {
  if (tokenId === ERG_ID) return null;
  if (assetInId === ERG_ID) return "buy";
  if (assetInId === tokenId) return "sell";
  return null;
}

function supportedSide(source: RouteSource<MachinaSourceState>, request: RouteLegRequest): "buy" | "sell" | null {
  const { box, order } = source.state;
  if (source.venueId !== "machina-v1" || source.sourceId !== order.boxId || box.boxId !== order.boxId) return null;
  const side = machinaSide(request.assetInId, order.tokenId);
  if (!side || request.assetOutId !== (side === "buy" ? order.tokenId : ERG_ID)) return null;
  return side;
}

export function quoteMachinaRoute(source: RouteSource<MachinaSourceState>, request: RouteLegRequest): RouteLegQuote | null {
  const side = supportedSide(source, request);
  if (!side || request.amountInRaw <= 0n) return null;
  try {
    const plan = planMachinaFill(source.state.order, side, request.amountInRaw, DIRECT_CHECK_TREE);
    if (!plan) return null;
    const amountOutRaw = side === "buy" ? plan.exchange.tokens : plan.exchange.erg;
    const minOutRaw = applySlippage(amountOutRaw, request.slippageBps);
    if (minOutRaw <= 0n) return null;
    return {
      venueId: "machina-v1",
      sourceId: source.sourceId,
      boxId: source.state.order.boxId,
      assetInId: request.assetInId,
      assetOutId: request.assetOutId,
      amountInRaw: request.amountInRaw,
      amountOutRaw,
      minOutRaw,
      slippageBps: request.slippageBps,
      priceImpactBps: 0,
      roundingLossBps: 0,
      feeNum: 1,
      feeDenom: 1,
      height: source.state.height,
      quotedAt: request.quotedAt,
      execution: { kind: "direct", signing: "partial" },
    };
  } catch {
    return null;
  }
}
