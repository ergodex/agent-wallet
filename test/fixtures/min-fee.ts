// The builds in the fixtures were made while the default network fee was 0.0011 or 0.002 ERG. Since 0.6.6 every
// build pays the network's minimum: the same build as it is made today, the rest of the old fee left in the wallet's change.
import type { TxBox } from "../../src/shared/sign-check-model.ts";
import { API_MINER_FEE, MINER_FEE_TREE } from "../../src/shared/sign-check-ops.ts";

export function atMinFee<T extends { outputs: TxBox[] }>(unsigned: T, ownTree: string): T {
  const tx = structuredClone(unsigned);
  const fee = tx.outputs.find((box) => box.ergoTree === MINER_FEE_TREE);
  const own = tx.outputs.filter((box) => box.ergoTree === ownTree);
  if (!fee || own.length === 0) throw new Error("no fee or no change in the fixture");
  const over = BigInt(fee.value as string) - API_MINER_FEE;
  if (over < 0n) throw new Error("the fixture already pays less");
  const change = own[own.length - 1];
  fee.value = API_MINER_FEE.toString();
  change.value = (BigInt(change.value as string) + over).toString();
  return tx;
}
