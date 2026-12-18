/**
 * LithosDex V2 order boxes read back from any box, and what their owner's cancel (mode 1) needs. The
 * registers: R4 recipient tree, R5 venue ids, R6 terms (Coll[Long]), R7 (tokenIn, tokenOut) with empty
 * bytes for ERG, R8 the cancel SigmaProp, R9 (streams) the first box's id on every successor.
 * Source: packages/venues/src/lithos-v2-orders/orders.ts of the ErgoDEX application (reading and
 * cancelling; the builders are left out).
 */
import { ERG_ID } from "../types.ts";
import { decodeCollByte, decodeCollCollByte, decodeCollLong, decodePairBytes, decodeProveDlog } from "./codec.ts";
import { LD2_CHAIN_EXIT_FEE, LD2_MODE } from "./constants.ts";
import { LD2_CHAIN_TREE, LD2_ORDER_TREE, LD2_STREAM_TREE } from "./trees.ts";

const INT_MAX = 2_147_483_647;
const HEX64 = /^[0-9a-f]{64}$/;
function assetOfReg(bytes: string): string | null {
  if (bytes === "") return ERG_ID;
  return HEX64.test(bytes) ? bytes : null;
}

/* ---------------- Reading a box ---------------- */

export interface Ld2BoxLike {
  boxId: string;
  value: bigint | number | string;
  ergoTree: string;
  creationHeight?: number;
  assets?: { tokenId: string; amount: bigint | number | string }[] | null;
  additionalRegisters?: Record<string, string> | null;
}

/** Which V2 order tree a box stands under, by its whole tree; null for anything else. */
export function ld2KindOfTree(ergoTree: string): "swap" | "stream" | "chain" | null {
  if (ergoTree === LD2_ORDER_TREE) return "swap";
  if (ergoTree === LD2_STREAM_TREE) return "stream";
  if (ergoTree === LD2_CHAIN_TREE) return "chain";
  return null;
}

interface Ld2Decoded {
  boxId: string;
  value: bigint;
  assets: { tokenId: string; amount: bigint }[];
  creationHeight: number | null;
  /** The cancel key when R8 is exactly proveDlog(key); null for any other SigmaProp. */
  ownerPk: string | null;
  /** R4: where payouts and refunds go. */
  recipientTree: string;
  venues: string[];
  tokenIn: string;
  tokenOut: string;
  maxDropBps: number;
  lithosExecFeeErg: bigint;
  lithosExecFeeLit: bigint;
  expiryHeight: number;
  /** The first box of this order: payouts carry it in R4 (R9 of a stream successor, else this box). */
  origin: string;
}

export interface Ld2SwapOrder extends Ld2Decoded {
  kind: "swap";
  amountIn: bigint;
  minOut: bigint;
  publicExecFeeErg: bigint;
  fallbackHeight: number;
}

export interface Ld2TwapOrder extends Ld2Decoded {
  kind: "twap";
  chunkIn: bigint;
  chunkMinOut: bigint;
  chunksLeft: number;
  nextFillHeight: number;
  minInterval: number;
}

export interface Ld2LimitOrder extends Ld2Decoded {
  kind: "limit";
  left: bigint;
  limitOut: bigint;
  limitIn: bigint;
  minFill: bigint;
  nextFillHeight: number;
  minInterval: number;
}

/** A chain read for listing and cancel only: this hop's pair and amounts. */
export interface Ld2ChainOrder extends Ld2Decoded {
  kind: "chain";
  /** What this hop sells. */
  amountIn: bigint;
  /** The least of the next asset. */
  minOut: bigint;
  originalAmountIn: bigint;
  hop: number;
}

export type Ld2Order = Ld2SwapOrder | Ld2TwapOrder | Ld2LimitOrder | Ld2ChainOrder;

function asHeight(value: bigint): number | null {
  return value >= 0n && value <= BigInt(INT_MAX) ? Number(value) : null;
}

/**
 * Reads a V2 order box (a box of one of the three pinned trees with well-formed registers), or null.
 * It does not judge whether the box can fill: listing shows it, the contract decides.
 */
export function decodeLd2Order(box: Ld2BoxLike): Ld2Order | null {
  const tree = ld2KindOfTree(box.ergoTree);
  if (!tree || !HEX64.test(box.boxId)) return null;
  const regs = box.additionalRegisters ?? {};
  const recipientTree = decodeCollByte(regs.R4);
  const venues = decodeCollCollByte(regs.R5);
  const terms = decodeCollLong(regs.R6);
  const pair = decodePairBytes(regs.R7);
  if (recipientTree == null || !venues || !terms || !pair || typeof regs.R8 !== "string") return null;
  const tokenIn = assetOfReg(pair[0]);
  const tokenOut = assetOfReg(pair[1]);
  if (!tokenIn || !tokenOut) return null;
  let value: bigint;
  let assets: { tokenId: string; amount: bigint }[];
  try {
    value = BigInt(box.value);
    assets = (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: BigInt(asset.amount) }));
  } catch {
    return null;
  }
  const origin = tree === "stream" && regs.R9 != null ? decodeCollByte(regs.R9) : box.boxId;
  if (!origin || !HEX64.test(origin)) return null;
  const common = {
    boxId: box.boxId,
    value,
    assets,
    creationHeight: Number.isSafeInteger(box.creationHeight) ? (box.creationHeight as number) : null,
    ownerPk: decodeProveDlog(regs.R8),
    recipientTree,
    venues,
    tokenIn,
    tokenOut,
    maxDropBps: Number(terms[2] ?? -1n),
    lithosExecFeeErg: terms[3] ?? -1n,
    lithosExecFeeLit: terms[4] ?? -1n,
    origin,
  };
  if (tree === "swap" && terms.length === 8) {
    const fallbackHeight = asHeight(terms[6]);
    const expiryHeight = asHeight(terms[7]);
    if (fallbackHeight == null || expiryHeight == null) return null;
    return { ...common, kind: "swap", amountIn: terms[0], minOut: terms[1], publicExecFeeErg: terms[5], fallbackHeight, expiryHeight };
  }
  if (tree === "stream" && (terms.length === 9 || terms.length === 10)) {
    const nextFillHeight = asHeight(terms[6]);
    const minInterval = asHeight(terms[7]);
    const expiryHeight = asHeight(terms[8]);
    if (nextFillHeight == null || minInterval == null || expiryHeight == null) return null;
    if (terms.length === 9) {
      const chunksLeft = asHeight(terms[5]);
      if (chunksLeft == null) return null;
      return { ...common, kind: "twap", chunkIn: terms[0], chunkMinOut: terms[1], chunksLeft, nextFillHeight, minInterval, expiryHeight };
    }
    return { ...common, kind: "limit", left: terms[0], limitOut: terms[1], limitIn: terms[5], minFill: terms[9], nextFillHeight, minInterval, expiryHeight };
  }
  if (tree === "chain" && terms.length === 8) {
    const hop = asHeight(terms[6]);
    const expiryHeight = asHeight(terms[7]);
    if (hop == null || expiryHeight == null) return null;
    return { ...common, kind: "chain", amountIn: terms[0], minOut: terms[1], originalAmountIn: terms[5], hop, expiryHeight };
  }
  return null;
}

/* ---------------- Cancel ---------------- */

/** CTX(0) = 1 (cancel), as the input's context extension: a Byte constant. */
export const LD2_CANCEL_EXTENSION: Readonly<Record<string, string>> = Object.freeze({ "0": `02${LD2_MODE.cancel.toString(16).padStart(2, "0")}` });

/**
 * What a cancel needs of a box, read as the contract reads it: only R8 (and, for a chain, R6(6) and
 * whether it has R6 at all), so a box whose other registers are malformed still cancels.
 */
export interface Ld2CancelInfo {
  tree: "swap" | "stream" | "chain";
  ownerPk: string | null;
  /** A chain past hop 0 pays the exit fee; an absent R6 reads as hop 0 (LD2_ChainOrder). */
  exitFee: bigint;
}

export function ld2CancelInfo(box: Pick<Ld2BoxLike, "ergoTree" | "additionalRegisters">): Ld2CancelInfo | null {
  const tree = ld2KindOfTree(box.ergoTree);
  if (!tree) return null;
  const regs = box.additionalRegisters ?? {};
  const ownerPk = decodeProveDlog(regs.R8);
  let exitFee = 0n;
  if (tree === "chain") {
    const terms = regs.R6 == null ? [] : decodeCollLong(regs.R6);
    // An R6 that is there but not a Coll[Long] cannot be read by the contract either: such a box
    // cancels only by paying the fee, which is always accepted.
    const hop = terms == null ? -1n : terms[6] ?? 0n;
    if (hop !== 0n) exitFee = LD2_CHAIN_EXIT_FEE;
  }
  return { tree, ownerPk, exitFee };
}
