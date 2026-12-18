/**
 * The SigmaUSD bank as a route venue: which bank action a pair is, and what an exact input buys there.
 * Source: packages/venues/src/routing/sigmausd.ts of the ErgoDEX application.
 */
import { isSigmaUsdMint, maxSigmaUsdAmount, quoteSigmaUsd, type SigmaUsdAction, type SigmaUsdQuote } from "../stables/math.ts";
import type { SigmaUsdBankBox, SigmaUsdOracleBox } from "../stables/parse.ts";
import { ERG_ID } from "../types.ts";

export interface SigmaUsdRouteState {
  bank: SigmaUsdBankBox;
  oracle: SigmaUsdOracleBox;
  height: number;
  minValuePerByte: bigint;
}

export function sigmaUsdRouteAction(
  bank: SigmaUsdBankBox,
  assetInId: string,
  assetOutId: string,
): SigmaUsdAction | null {
  if (assetInId === ERG_ID && assetOutId === bank.sigUsdId) return "mintSigUsd";
  if (assetInId === bank.sigUsdId && assetOutId === ERG_ID) return "redeemSigUsd";
  if (assetInId === ERG_ID && assetOutId === bank.sigRsvId) return "mintSigRsv";
  if (assetInId === bank.sigRsvId && assetOutId === ERG_ID) return "redeemSigRsv";
  return null;
}

/** What exactly `amountInRaw` of the taker's asset buys at the bank (a mint: the largest amount whose cost fits it). */
export function exactInputQuote(state: Pick<SigmaUsdRouteState, "bank" | "oracle">, action: SigmaUsdAction, amountInRaw: bigint): SigmaUsdQuote | null {
  if (!isSigmaUsdMint(action)) {
    const quoted = quoteSigmaUsd(state.bank.state, state.oracle.rate, action, amountInRaw);
    return quoted.ok && quoted.quote.takerMoney === amountInRaw ? quoted.quote : null;
  }
  let lower = 1n;
  let upper = maxSigmaUsdAmount(state.bank.state, state.oracle.rate, action);
  let best: SigmaUsdQuote | null = null;
  while (lower <= upper) {
    const middle = lower + (upper - lower) / 2n;
    const quoted = quoteSigmaUsd(state.bank.state, state.oracle.rate, action, middle);
    if (quoted.ok && quoted.quote.takerMoney <= amountInRaw) {
      best = quoted.quote;
      lower = middle + 1n;
    } else {
      upper = middle - 1n;
    }
  }
  return best;
}
