/**
 * The SigmaUSD bank box and its oracle box, read strictly: a box that is not exactly the bank or the
 * oracle throws.
 * Source: packages/venues/src/stables/parse.ts of the ErgoDEX application.
 */
import type { NodeBox } from "../amm-v2/decode.ts";
import { bytesToHex, hexToBytes, longConstant, readVlq } from "../sigma.ts";
import { I64_MAX, I64_MIN, sigmaUsdRateFromOracle, type SigmaUsdBankState } from "./math.ts";
import { SIGMAUSD_BANK_NFT_ID, SIGMAUSD_ORACLE_NFT_ID, SIGRSV_TOKEN_ID, SIGUSD_TOKEN_ID } from "./constants.ts";

export interface SigmaUsdBankBox {
  box: NodeBox;
  state: SigmaUsdBankState;
  sigUsdId: string;
  sigRsvId: string;
  nftId: string;
}

export interface SigmaUsdOracleBox {
  box: NodeBox;
  nanoErgPerUsd: bigint;
  rate: bigint;
  nftId: string;
}

function integer(value: number | string, name: string): bigint {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || !Number.isFinite(value))) throw new Error(name);
  if (typeof value === "string" && !/^-?\d+$/.test(value)) throw new Error(name);
  const result = BigInt(value);
  if (result < I64_MIN || result > I64_MAX) throw new Error(name);
  return result;
}

/**
 * A register that is exactly one Long constant: type 0x05, then the value in its one shortest encoding,
 * nothing after it. The source decodes it with @fleet-sdk/serializer and requires that the value encoded
 * again gives back the register; here the value is read and encoded again with sigma.ts, so the package
 * keeps one dependency. The same registers are taken and refused (test/package.test.ts).
 */
export function longRegister(box: NodeBox, register: string): bigint {
  const hex = box.additionalRegisters?.[register];
  if (!hex || !/^(?:[0-9a-f]{2})+$/.test(hex)) throw new Error(`${register}`);
  let data: bigint;
  try {
    const bytes = hexToBytes(hex);
    if (bytes[0] !== 0x05) throw new Error(`${register}`);
    const [zigzag] = readVlq(bytes, 1);
    data = (zigzag >> 1n) ^ -(zigzag & 1n);
  } catch {
    throw new Error(`${register}`);
  }
  if (data < I64_MIN || data > I64_MAX || bytesToHex(longConstant(data)) !== hex) {
    throw new Error(`${register}`);
  }
  return data;
}

function asset(asset: { tokenId: string; amount: number | string }, id: string, name: string): bigint {
  if (asset.tokenId !== id) throw new Error(name);
  const amount = integer(asset.amount, name);
  if (amount <= 0n) throw new Error(name);
  return amount;
}

export function parseSigmaUsdBank(box: NodeBox): SigmaUsdBankBox {
  if (!/^[0-9a-f]{64}$/.test(box.boxId) || !box.ergoTree || !Array.isArray(box.assets) || box.assets.length !== 3) {
    throw new Error("bank");
  }
  if (box.spentTransactionId) throw new Error("bankSpent");
  const registers = Object.keys(box.additionalRegisters ?? {});
  if (registers.length !== 2 || !registers.includes("R4") || !registers.includes("R5")) throw new Error("bankRegisters");
  const scTokens = asset(box.assets[0], SIGUSD_TOKEN_ID, "bankTokens");
  const rcTokens = asset(box.assets[1], SIGRSV_TOKEN_ID, "bankTokens");
  const nft = asset(box.assets[2], SIGMAUSD_BANK_NFT_ID, "bankNft");
  if (nft !== 1n) throw new Error("bankNft");
  const reserve = integer(box.value, "bankValue");
  const scCirc = longRegister(box, "R4");
  const rcCirc = longRegister(box, "R5");
  if (reserve < 0n || scCirc < 0n || rcCirc < 0n) throw new Error("bankState");
  return {
    box,
    state: { reserve, scCirc, rcCirc, scTokens, rcTokens },
    sigUsdId: SIGUSD_TOKEN_ID,
    sigRsvId: SIGRSV_TOKEN_ID,
    nftId: SIGMAUSD_BANK_NFT_ID,
  };
}

export function parseSigmaUsdOracle(box: NodeBox): SigmaUsdOracleBox {
  if (!/^[0-9a-f]{64}$/.test(box.boxId) || !box.ergoTree || !Array.isArray(box.assets) || box.assets.length !== 1) {
    throw new Error("oracle");
  }
  if (box.spentTransactionId) throw new Error("oracleSpent");
  if (asset(box.assets[0], SIGMAUSD_ORACLE_NFT_ID, "oracleNft") !== 1n) throw new Error("oracleNft");
  const nanoErgPerUsd = longRegister(box, "R4");
  const rate = sigmaUsdRateFromOracle(nanoErgPerUsd);
  if (rate <= 0n) throw new Error("oracleRate");
  return { box, nanoErgPerUsd, rate, nftId: SIGMAUSD_ORACLE_NFT_ID };
}
