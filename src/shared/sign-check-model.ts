/**
 * The wallet's own reading of a swap before it is signed. The endpoint that builds a transaction
 * checks its builds itself; this is the independent check on the signer's side: a builder bug or a
 * broken endpoint is stopped here, before the signature, with "nothing was signed".
 *
 * What is checked, from the unsigned transaction (EIP-12) alone:
 *  1. every input is the box it names: its BLAKE2b-256 is its box id. The transaction spends
 *     inputs by id, so the values and trees the build describes are the chain's, not the endpoint's word;
 *  2. the wallet's net change per asset (its outputs minus its inputs, the change included): it
 *     gives at most the amount sold, ERG at most the miner fee and the declared costs on top, no
 *     other token, and gets at least the minimum of the quote;
 *  3. with a recipient: exactly one output pays that address, and it holds at least the minimum.
 *
 * The wallet's boxes are those on its own addresses; its outputs are those on its own addresses.
 */
import { base58Decode, blake2b } from "./hash.ts";
import { orderErgExtra } from "./order-erg.ts";

export const ERG_ID = "0".repeat(64);

/**
 * nanoERG one Crux protocol-fee output may cost the wallet beyond the fee itself (a CP pool has its
 * own, the CL ranges of a transaction share one per fee asset). The output holds the box minimum,
 * 360 nanoERG per byte, and the wallet's change pays the part above the due (crux-boxes
 * `cp_fee_output_value`, `cl_fee_output_value`): about 40,000 to 54,000 nanoERG for today's
 * receiver. 0.001 ERG is room for a fee receiver script of about 2,500 bytes, so a new receiver in
 * the config box never blocks an honest swap.
 */
export const CRUX_FEE_OUTPUT_ERG = 1_000_000n;

/** The most ERG a token payout box to another address carries. */
export const RECIPIENT_BOX_ERG = 2_000_000n;

/**
 * The most executor fee an order v3 locks per part: the builder's own ceiling (a limit's and a stop's
 * fee is one part). The fee is quoted again when the order is built, so it may differ from an
 * earlier quote; it stays in the owner's own order box (paid only for what fills, back on cancel),
 * so a moved fee is no reason to stop, while anything above the ceiling is.
 */
export const ORDER_PART_FEE_MAX = 50_000_000n;

export interface TxAsset {
  tokenId: string;
  amount: string | number | bigint;
}

export interface TxBox {
  boxId?: string;
  transactionId?: string;
  index?: number;
  value: string | number | bigint;
  ergoTree: string;
  creationHeight?: number;
  assets?: TxAsset[] | null;
  additionalRegisters?: Record<string, string> | null;
}

export interface UnsignedTx {
  inputs: TxBox[];
  outputs: TxBox[];
}

export interface SignExpect {
  /** The ErgoTrees of the wallet's own addresses. */
  ownTrees: Iterable<string>;
  /** Box ids handed to the builder as the wallet's: spent, they count as the wallet's. */
  offered?: Iterable<string>;
  /** What the wallet gives: the asset sold and the amount asked (raw units). */
  spend: { assetId: string; amount: bigint };
  /** What this transaction pays: the asset bought and the quote's minimum. None for an order. */
  receive?: { assetId: string; min: bigint } | null;
  /** A recipient: the tree of its address; the bought asset goes there. */
  recipientTree?: string | null;
  minerFee: bigint;
  /** nanoERG declared on top of the miner fee: fee outputs, an order box's fee and reserve. */
  ergExtra?: bigint;
}

/** The box that pays the recipient, as the transaction holds it. */
export interface PaidOutput {
  index: number;
  value: string;
  assets: { tokenId: string; amount: string }[];
}

export type SignCheck =
  | { ok: true; paid: PaidOutput | null; net: Map<string, bigint> }
  | { ok: false; reason: string };
/* ---------------- Box ids ---------------- */

const HEX = /^(?:[0-9a-f]{2})*$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REGISTERS = ["R4", "R5", "R6", "R7", "R8", "R9"] as const;

export function amountOf(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === "string" && /^\d{1,20}$/.test(value)) return BigInt(value);
  return null;
}

function vlq(out: number[], value: bigint): void {
  let rest = value;
  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    out.push(rest > 0n ? low | 0x80 : low);
  } while (rest > 0n);
}

function pushHex(out: number[], hex: string): void {
  for (let i = 0; i < hex.length; i += 2) out.push(Number.parseInt(hex.slice(i, i + 2), 16));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A box serialized as the chain keeps it: value, tree, creation height, tokens with full ids,
 * registers R4.., then transaction id and index, the numbers as VLQ. Null when the box is not
 * described in full. Its BLAKE2b-256 is the box id (boxIdOf); a signer that is handed boxes in
 * serialized form takes these bytes (signer.ts, the node's inputsRaw).
 */
export function boxBytesOf(box: TxBox): Uint8Array | null {
  const value = amountOf(box.value);
  if (value == null || typeof box.ergoTree !== "string" || !box.ergoTree || !HEX.test(box.ergoTree)) return null;
  if (!Number.isSafeInteger(box.creationHeight) || (box.creationHeight as number) < 0) return null;
  if (typeof box.transactionId !== "string" || !HEX64.test(box.transactionId)) return null;
  if (!Number.isSafeInteger(box.index) || (box.index as number) < 0 || (box.index as number) > 0xffff) return null;
  const assets = box.assets ?? [];
  if (!Array.isArray(assets) || assets.length > 255) return null;
  const registers = box.additionalRegisters ?? {};
  if (typeof registers !== "object") return null;
  const keys = Object.keys(registers);
  // R4.. without a gap: the chain has no other shape.
  if (keys.some((key) => !REGISTERS.includes(key as (typeof REGISTERS)[number]))) return null;
  const present = REGISTERS.filter((key) => key in registers);
  if (present.some((key, i) => key !== REGISTERS[i])) return null;
  const out: number[] = [];
  vlq(out, value);
  pushHex(out, box.ergoTree);
  vlq(out, BigInt(box.creationHeight as number));
  out.push(assets.length);
  for (const asset of assets) {
    const amount = amountOf(asset?.amount);
    if (!asset || typeof asset.tokenId !== "string" || !HEX64.test(asset.tokenId) || amount == null) return null;
    pushHex(out, asset.tokenId);
    vlq(out, amount);
  }
  out.push(present.length);
  for (const key of present) {
    const register = registers[key];
    if (typeof register !== "string" || !register || !HEX.test(register)) return null;
    pushHex(out, register);
  }
  pushHex(out, box.transactionId as string);
  vlq(out, BigInt(box.index as number));
  return Uint8Array.from(out);
}

/** The id of a box as the chain computes it: BLAKE2b-256 of the box serialized on its own (boxBytesOf). Null when the box is not described in full. */
export function boxIdOf(box: TxBox): string | null {
  const bytes = boxBytesOf(box);
  return bytes ? toHex(blake2b(bytes)) : null;
}

/* ---------------- Addresses ---------------- */

/**
 * The ErgoTree of an address: a wallet (P2PK) address pays `0008cd` + its key, a script (P2S)
 * address is its tree. Null for anything else (a script-hash address, a bad checksum).
 */
export function addressTree(address: string): string | null {
  const text = typeof address === "string" ? address.trim() : "";
  if (!text || text.length > 4096) return null;
  const bytes = base58Decode(text);
  if (!bytes || bytes.length < 6) return null;
  const body = bytes.subarray(0, bytes.length - 4);
  const sum = blake2b(body).subarray(0, 4);
  if (!sum.every((byte, i) => byte === bytes[bytes.length - 4 + i])) return null;
  const type = bytes[0] & 0x0f;
  if (type === 1) return body.length === 34 && (body[1] === 2 || body[1] === 3) ? `0008cd${toHex(body.subarray(1))}` : null;
  if (type === 3) return toHex(body.subarray(1));
  return null;
}

/* ---------------- The check ---------------- */

function add(map: Map<string, bigint>, id: string, amount: bigint): void {
  map.set(id, (map.get(id) ?? 0n) + amount);
}

/** ERG and tokens of a box, or null when an amount is not a number. */
export function holdings(box: TxBox): [string, bigint][] | null {
  const value = amountOf(box.value);
  if (value == null) return null;
  const rows: [string, bigint][] = [[ERG_ID, value]];
  for (const asset of box.assets ?? []) {
    const amount = amountOf(asset?.amount);
    if (amount == null || typeof asset.tokenId !== "string") return null;
    rows.push([asset.tokenId, amount]);
  }
  return rows;
}

/**
 * Whether `tx` does what was asked (see the file comment). A pure function of the
 * transaction and the expectation: no network, no wallet.
 */
export function checkSignature(tx: unknown, expect: SignExpect): SignCheck {
  const draft = tx as Partial<UnsignedTx> | null;
  if (!draft || !Array.isArray(draft.inputs) || draft.inputs.length === 0 || !Array.isArray(draft.outputs) || draft.outputs.length === 0) {
    return { ok: false, reason: "it cannot be read" };
  }
  const recipientTree = expect.recipientTree || null;
  const own = new Set(expect.ownTrees);
  if (recipientTree) own.delete(recipientTree);
  const offered = new Set(expect.offered ?? []);

  const net = new Map<string, bigint>();
  let ownInputs = 0;
  for (const input of draft.inputs) {
    if (!input || typeof input !== "object" || typeof input.boxId !== "string") return { ok: false, reason: "it cannot be read" };
    const id = boxIdOf(input);
    if (id == null) return { ok: false, reason: "an input is not described in full" };
    if (id !== input.boxId) return { ok: false, reason: "an input is not the box it names" };
    if (!own.has(input.ergoTree) && !offered.has(input.boxId)) continue;
    const rows = holdings(input);
    if (!rows) return { ok: false, reason: "it cannot be read" };
    ownInputs += 1;
    for (const [assetId, amount] of rows) add(net, assetId, -amount);
  }
  if (ownInputs === 0) return { ok: false, reason: "it spends nothing from this wallet" };

  const paidTo: number[] = [];
  for (const [index, output] of draft.outputs.entries()) {
    if (!output || typeof output !== "object" || typeof output.ergoTree !== "string") return { ok: false, reason: "it cannot be read" };
    const rows = holdings(output);
    if (!rows) return { ok: false, reason: "it cannot be read" };
    if (recipientTree && output.ergoTree === recipientTree) paidTo.push(index);
    if (!own.has(output.ergoTree)) continue;
    for (const [assetId, amount] of rows) add(net, assetId, amount);
  }

  const receive = expect.receive ?? null;
  let paid: PaidOutput | null = null;
  if (recipientTree) {
    // The bought asset in one box to the recipient.
    if (!receive || paidTo.length !== 1) return { ok: false, reason: "it does not pay the address you entered" };
    const box = draft.outputs[paidTo[0]];
    const rows = holdings(box) ?? [];
    const got = rows.filter(([assetId]) => assetId === receive.assetId).reduce((sum, [, amount]) => sum + amount, 0n);
    if (got <= 0n) return { ok: false, reason: "it does not pay the address you entered" };
    if (got < receive.min) return { ok: false, reason: "it pays less than the minimum" };
    paid = {
      index: paidTo[0],
      value: String(amountOf(box.value)),
      assets: (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: String(amountOf(asset.amount)) })),
    };
  }

  // The least the wallet may end with, per asset: minus the amount sold, minus the fees in ERG,
  // plus the minimum when it is the wallet that receives.
  const floor = new Map<string, bigint>();
  add(floor, expect.spend.assetId, -expect.spend.amount);
  add(floor, ERG_ID, -(expect.minerFee + (expect.ergExtra ?? 0n)));
  if (receive && !recipientTree) add(floor, receive.assetId, receive.min);
  const ids = new Set([...net.keys(), ...floor.keys()]);
  // The bought asset first: a short payout reads as a short payout, even when it is ERG.
  const ordered = [...ids].sort((a, b) => Number(b === receive?.assetId) - Number(a === receive?.assetId));
  for (const assetId of ordered) {
    const have = net.get(assetId) ?? 0n;
    const least = floor.get(assetId) ?? 0n;
    if (have >= least) continue;
    if (receive && !recipientTree && assetId === receive.assetId) return { ok: false, reason: "it pays less than the minimum" };
    if (assetId === expect.spend.assetId) {
      return { ok: false, reason: assetId === ERG_ID ? "it spends more ERG than the amount and fees" : "it spends more than the amount" };
    }
    if (assetId === ERG_ID) return { ok: false, reason: "it spends more ERG than the fees" };
    return { ok: false, reason: "it takes another token from the wallet" };
  }
  return { ok: true, paid, net };
}

/**
 * nanoERG a market swap may cost on top of the miner fee: one Crux fee output per CP pool and one
 * for the CL ranges (their minimum value beyond the fee paid), and the payout box to another
 * address when the bought asset is a token. The other venues add nothing: their outputs are paid
 * from the swap itself.
 */
export function swapErgExtra(venueIds: readonly string[], recipient: boolean, assetOutId: string): bigint {
  const outputs = BigInt(venueIds.filter((venueId) => venueId === "cp-v1").length + (venueIds.includes("cl-v1") ? 1 : 0));
  return outputs * CRUX_FEE_OUTPUT_ERG + (recipient && assetOutId !== ERG_ID ? RECIPIENT_BOX_ERG : 0n);
}

/**
 * nanoERG an order v3 (limit, stop / OCO, smart order, DCA plan of `parts`) may take on top of the
 * miner fee: the executor fee up to its ceiling, the box reserve and, selling a token, the expiry
 * reserve (order-erg.ts orderErgExtra).
 */
export function orderSignErg(sellId: string, parts = 1): bigint {
  return orderErgExtra(ORDER_PART_FEE_MAX * BigInt(Math.max(1, Math.floor(parts))), 0n, sellId);
}
