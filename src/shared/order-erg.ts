/**
 * What an order v3 (limit, stop, smart order, DCA plan) takes in ERG besides the amount it sells: the
 * builder funds the order box with the sold amount, the executor fee, the miner fee, ORDER_BOX_RESERVE
 * and, on a token sale, ORDER_EXPIRY_RESERVE.
 */

const ERG = "0".repeat(64);

/**
 * nanoERG the order v3 funding takes on top of the sold ERG, the executor fee and the miner fee: room
 * for the order box's and the change box's minimum value.
 */
export const ORDER_BOX_RESERVE = 3_000_000n;

/** nanoERG an order v3 that sells a token keeps for its own expiry refund, returned on fill or cancel. */
export const ORDER_EXPIRY_RESERVE = 1_100_000n;

/**
 * nanoERG a limit order or a DCA plan v3 takes besides the sold amount: the executor fee (null while
 * it is not known for this amount: the check then counts what is), the miner fee, the box reserve
 * and, when it sells a token (`sellId`), the expiry reserve.
 */
export function orderErgExtra(feeRaw: bigint | null, minerFee: bigint, sellId: string = ERG): bigint {
  return (feeRaw ?? 0n) + minerFee + ORDER_BOX_RESERVE + (sellId === ERG ? 0n : ORDER_EXPIRY_RESERVE);
}
