/**
 * The SigmaUSD bank's own quote: what a mint or a redemption pays at the oracle's rate, the 2 % fee and
 * the reserve ratio limits included.
 * Source: packages/venues/src/stables/math.ts of the ErgoDEX application.
 */
import {
  SIGMAUSD_DEFAULT_RC_PRICE,
  SIGMAUSD_FEE_PERCENT,
  SIGMAUSD_MAX_RESERVE_RATIO_PERCENT,
  SIGMAUSD_MIN_RESERVE_NANOERG,
  SIGMAUSD_MIN_RESERVE_RATIO_PERCENT,
} from "./constants.ts";

export const I64_MIN = -9_223_372_036_854_775_808n;
export const I64_MAX = 9_223_372_036_854_775_807n;

export type SigmaUsdAction = "mintSigUsd" | "redeemSigUsd" | "mintSigRsv" | "redeemSigRsv";
export type SigmaUsdBlocked =
  | "nonPositiveAmount"
  | "nonPositiveRate"
  | "reserveRatioTooLow"
  | "reserveRatioTooHigh"
  | "exceedsBankTokens"
  | "exceedsCirculation"
  | "reserveBelowMinimum"
  | "overflow";

export interface SigmaUsdBankState {
  reserve: bigint;
  scCirc: bigint;
  rcCirc: bigint;
  scTokens: bigint;
  rcTokens: bigint;
}

export interface SigmaUsdQuote {
  action: SigmaUsdAction;
  delta: bigint;
  reserveDelta: bigint;
  newReserve: bigint;
  newScCirc: bigint;
  newRcCirc: bigint;
  newScTokens: bigint;
  newRcTokens: bigint;
  nominal: bigint;
  fee: bigint;
  takerMoney: bigint;
  output: bigint;
}

export type SigmaUsdQuoteResult = { ok: true; quote: SigmaUsdQuote } | { ok: false; reason: SigmaUsdBlocked };

export function isSigmaUsdMint(action: SigmaUsdAction): boolean {
  return action === "mintSigUsd" || action === "mintSigRsv";
}

export function isSigmaUsdStablecoin(action: SigmaUsdAction): boolean {
  return action === "mintSigUsd" || action === "redeemSigUsd";
}

export function sigmaUsdRateFromOracle(oracleNanoErgPerUsd: bigint): bigint {
  return oracleNanoErgPerUsd / 100n;
}

function fit(value: bigint): bigint {
  if (value > I64_MAX || value < I64_MIN) throw "overflow" as SigmaUsdBlocked;
  return value;
}

function price(state: SigmaUsdBankState, rate: bigint, action: SigmaUsdAction, amount: bigint): SigmaUsdQuote {
  if (amount <= 0n) throw "nonPositiveAmount" as SigmaUsdBlocked;
  if (rate <= 0n) throw "nonPositiveRate" as SigmaUsdBlocked;
  fit(amount);
  fit(rate);
  const res = state.reserve;
  const sc = state.scCirc;
  const rc = state.rcCirc;
  const delta = isSigmaUsdMint(action) ? amount : -amount;
  const needIn = fit(sc * rate);
  const liabilities = needIn < res ? (needIn > 0n ? needIn : 0n) : (res > 0n ? res : 0n);

  let nominal: bigint;
  if (isSigmaUsdStablecoin(action)) {
    const liableRate = sc === 0n ? I64_MAX : liabilities / sc;
    nominal = rate < liableRate ? rate : liableRate;
  } else {
    const equity = res - liabilities;
    nominal = equity === 0n || rc === 0n ? SIGMAUSD_DEFAULT_RC_PRICE : equity / rc;
  }
  const d = fit(nominal * delta);
  const fee = d * SIGMAUSD_FEE_PERCENT / 100n;
  const reserveDelta = fit(d + (fee < 0n ? -fee : fee));
  const newSc = isSigmaUsdStablecoin(action) ? sc + delta : sc;
  const newRc = isSigmaUsdStablecoin(action) ? rc : rc + delta;
  const newScTokens = isSigmaUsdStablecoin(action) ? state.scTokens - delta : state.scTokens;
  const newRcTokens = isSigmaUsdStablecoin(action) ? state.rcTokens : state.rcTokens - delta;
  return {
    action,
    delta: fit(delta),
    reserveDelta,
    newReserve: fit(res + reserveDelta),
    newScCirc: fit(newSc),
    newRcCirc: fit(newRc),
    newScTokens: fit(newScTokens),
    newRcTokens: fit(newRcTokens),
    nominal: d,
    fee,
    takerMoney: isSigmaUsdMint(action) ? reserveDelta : -delta,
    output: isSigmaUsdMint(action) ? delta : -reserveDelta,
  };
}

function checkLimits(rate: bigint, q: SigmaUsdQuote): void {
  if (q.newScCirc < 0n || q.newRcCirc < 0n) throw "exceedsCirculation" as SigmaUsdBlocked;
  if (q.newScTokens < 0n || q.newRcTokens < 0n) throw "exceedsBankTokens" as SigmaUsdBlocked;
  if (q.newReserve < SIGMAUSD_MIN_RESERVE_NANOERG) throw "reserveBelowMinimum" as SigmaUsdBlocked;
  const needOut = fit(q.newScCirc * rate);
  const ratioOut = needOut === 0n ? SIGMAUSD_MAX_RESERVE_RATIO_PERCENT : fit(q.newReserve * 100n) / needOut;
  if ((q.action === "mintSigUsd" || q.action === "redeemSigRsv") && ratioOut < SIGMAUSD_MIN_RESERVE_RATIO_PERCENT) {
    throw "reserveRatioTooLow" as SigmaUsdBlocked;
  }
  if (q.action === "mintSigRsv" && ratioOut > SIGMAUSD_MAX_RESERVE_RATIO_PERCENT) {
    throw "reserveRatioTooHigh" as SigmaUsdBlocked;
  }
}

export function quoteSigmaUsd(state: SigmaUsdBankState, rate: bigint, action: SigmaUsdAction, amount: bigint): SigmaUsdQuoteResult {
  try {
    const quote = price(state, rate, action, amount);
    checkLimits(rate, quote);
    return { ok: true, quote };
  } catch (reason) {
    if (typeof reason === "string") return { ok: false, reason: reason as SigmaUsdBlocked };
    throw reason;
  }
}

export function maxSigmaUsdAmount(state: SigmaUsdBankState, rate: bigint, action: SigmaUsdAction): bigint {
  let hi = isSigmaUsdMint(action)
    ? isSigmaUsdStablecoin(action) ? state.scTokens : state.rcTokens
    : isSigmaUsdStablecoin(action) ? state.scCirc : state.rcCirc;
  let lo = 0n;
  while (lo < hi) {
    const mid = lo + (hi - lo + 1n) / 2n;
    if (quoteSigmaUsd(state, rate, action, mid).ok) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}
