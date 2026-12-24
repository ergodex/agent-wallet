// The builds in the fixtures were made while an order and a cancel paid the miner 0.002 ERG. Since 0.6.3
// they pay 0.001 ERG: the same build as it is made today, the rest of the old fee left in the wallet's change.
import type { TxBox } from "../../src/shared/sign-check-model.ts";
import { MINER_FEE_TREE } from "../../src/shared/sign-check-ops.ts";

export const ORDER_FEE = 1_000_000n;

export function atOrderFee<T extends { outputs: TxBox[] }>(unsigned: T, ownTree: string): T {
  const tx = structuredClone(unsigned);
  const fee = tx.outputs.find((box) => box.ergoTree === MINER_FEE_TREE);
  const own = tx.outputs.filter((box) => box.ergoTree === ownTree);
  if (!fee || own.length === 0) throw new Error("no fee or no change in the fixture");
  const over = BigInt(fee.value as string) - ORDER_FEE;
  if (over < 0n) throw new Error("the fixture already pays less");
  const change = own[own.length - 1];
  fee.value = ORDER_FEE.toString();
  change.value = (BigInt(change.value as string) + over).toString();
  return tx;
}
