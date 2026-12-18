/**
 * One leg of a route as the router quotes it (the shape quoteMachinaRoute answers in).
 * Source: packages/venues/src/routing/types.ts of the ErgoDEX application.
 */
export interface RouteSource<T = unknown> {
  venueId: string;
  sourceId: string;
  state: T;
}

export interface RouteLegRequest {
  assetInId: string;
  assetOutId: string;
  amountInRaw: bigint;
  slippageBps: number;
  quotedAt: number;
}

export interface RouteExecution {
  kind: "direct";
  signing: "full" | "partial";
}

export interface RouteLegMetadata {
  bankBoxId: string;
  oracleBoxId: string;
  action: "mintSigUsd" | "redeemSigUsd" | "mintSigRsv" | "redeemSigRsv";
}

export interface RouteLegQuote {
  venueId: string;
  sourceId: string;
  boxId: string;
  assetInId: string;
  assetOutId: string;
  amountInRaw: bigint;
  amountOutRaw: bigint;
  minOutRaw: bigint;
  slippageBps: number;
  priceImpactBps: number;
  roundingLossBps: number;
  feeNum: number;
  feeDenom: number;
  height: number;
  quotedAt: number;
  execution: RouteExecution;
  metadata?: RouteLegMetadata;
}
