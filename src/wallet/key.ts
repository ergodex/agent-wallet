/**
 * The agent's own key and its signature, with the WASM build of ergo-lib (ergo-lib-wasm-nodejs, pinned
 * at 0.29.0-alpha-2f840d3, an alpha build: 0.28.0 cannot read ErgoTree version 3 scripts such as the
 * Lithos pools; the interpreter the Ergo node itself runs): EIP-3 derivation m/44'/429'/0'/0/0 from the
 * BIP39 seed, so the owner restores the same address in any EIP-3 Ergo wallet from the same words, and
 * the prover that signs an EIP-12 unsigned transaction against the boxes and the last block headers. A
 * transaction this build cannot reduce (a LithosDex V2 order cancel: Sigma 6.0's computed register
 * index) is signed in the reduced form the ErgoDEX endpoint makes for it, after it is read as the same
 * transaction (reducedOf, signReducedWithKey).
 *
 * Secret bytes live in Buffers that are zeroed after use; the WASM objects are freed. WASM linear memory
 * is not wiped by free(): a process that can read this one's memory can read the key, which is why the
 * HTTP mode is meant to run under its own OS user (README, the safety model).
 */
import { createRequire } from "node:module";
import type {
  ErgoBoxes,
  ErgoStateContext,
  ErgoTree,
  ExtSecretKey,
  ReducedTransaction,
  SecretKey,
  SecretKeys,
  Transaction,
  UnsignedTransaction,
  Wallet,
} from "ergo-lib-wasm-nodejs";
import { unsignedJsonInNodeOrder } from "../shared/venues/extension-order.ts";
import type { TxBox } from "../shared/sign-check-model.ts";

export const EIP3_PATH = "m/44'/429'/0'/0/0";

type Library = typeof import("ergo-lib-wasm-nodejs");
const require = createRequire(import.meta.url);
let lib: Library = require("ergo-lib-wasm-nodejs") as Library;

/** Whether an error stopped the WASM code in the middle: a stack that ran out, memory out of bounds, a panic. */
function trapped(error: unknown): boolean {
  return error instanceof RangeError || (error instanceof Error && error.name === "RuntimeError");
}

/**
 * Loads the library anew. A trap leaves its instance's memory half-written: from then on it fails every
 * signature, a plain transfer too, until the process ends (2026-12-25: a V3 position's change ran the stack
 * out, and the wallet could sign nothing after it).
 */
function renewLibrary(): void {
  const file = require.resolve("ergo-lib-wasm-nodejs");
  delete require.cache[file];
  lib = require(file) as Library;
}

/** A free() that never throws: cleanup must not hide the real outcome. */
function release(...items: ({ free(): void } | null | undefined)[]): void {
  for (const item of items) {
    try {
      item?.free();
    } catch {}
  }
}

/** The address (mainnet P2PK) and the secret scalar of EIP-3 index 0 for a BIP39 seed. The caller zeroes `secret`. */
export function deriveKey(seed: Uint8Array): { address: string; secret: Buffer } {
  const master = lib.ExtSecretKey.derive_master(seed);
  const path = lib.DerivationPath.from_string(EIP3_PATH);
  let child: ExtSecretKey | null = null;
  try {
    child = master.derive(path);
    const pub = child.public_key();
    const address = pub.to_address();
    const network = lib.NetworkAddress.new(lib.NetworkPrefix.Mainnet, address);
    const text = network.to_base58();
    release(network, address, pub);
    const raw = child.secret_key_bytes();
    const secret = Buffer.from(raw);
    raw.fill(0);
    return { address: text, secret };
  } finally {
    release(child, path, master);
  }
}

/** An Ergo box in the EIP-12 shape the WASM build reads: amounts as decimal strings. */
export interface Eip12Box {
  boxId: string;
  transactionId: string;
  index: number;
  value: string;
  ergoTree: string;
  creationHeight: number;
  assets: { tokenId: string; amount: string }[];
  additionalRegisters: Record<string, string>;
}

export function eip12Box(box: TxBox): Eip12Box {
  return {
    boxId: String(box.boxId),
    transactionId: String(box.transactionId),
    index: Number(box.index),
    value: String(box.value),
    ergoTree: box.ergoTree,
    creationHeight: Number(box.creationHeight),
    assets: (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: String(asset.amount) })),
    additionalRegisters: { ...(box.additionalRegisters ?? {}) },
  };
}

export interface SignRequest {
  /** The EIP-12 unsigned transaction as built (inputs carry boxId and extension). */
  unsigned: { inputs: { boxId?: string; extension?: Record<string, string> }[]; dataInputs?: { boxId?: string }[]; outputs: unknown[] };
  /** The input boxes as ErgoScan holds them, in the transaction's order. */
  inputs: TxBox[];
  dataInputs: TxBox[];
  /** The last block headers, newest first (ErgoScan /api/v1/blocks/headers). */
  headers: unknown[];
  /**
   * The inputs this key signs, by index; without it every input is proven. The others go out with an empty
   * proof, as the site's wallets leave a contract that asks no key: their scripts are not run here, and the
   * node judges them.
   */
  only?: readonly number[];
}

/**
 * The unsigned transaction as the WASM build reads it (EIP-12): inputs by id with their context
 * variables (none: an empty extension), data inputs by id, outputs with amounts as decimal strings.
 * The same transaction, written the one way the parser takes.
 */
function libUnsigned(unsigned: SignRequest["unsigned"]): unknown {
  return {
    inputs: unsigned.inputs.map((input) => ({ boxId: String(input.boxId), extension: { ...(input.extension ?? {}) } })),
    dataInputs: (unsigned.dataInputs ?? []).map((input) => ({ boxId: String(input.boxId) })),
    outputs: (unsigned.outputs as TxBox[]).map((box) => ({
      value: String(box.value),
      ergoTree: box.ergoTree,
      creationHeight: Number(box.creationHeight),
      assets: (box.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: String(asset.amount) })),
      additionalRegisters: { ...(box.additionalRegisters ?? {}) },
    })),
  };
}

function stateContext(headers: unknown[]): ErgoStateContext {
  const newest = lib.BlockHeader.from_json(JSON.stringify(headers[0]));
  const pre = lib.PreHeader.from_block_header(newest);
  const all = lib.BlockHeaders.from_json(headers);
  const params = lib.Parameters.default_parameters();
  try {
    return new lib.ErgoStateContext(pre, all, params);
  } finally {
    release(params, all, pre, newest);
  }
}

/** Builds and drops a signing context from `headers`: whether the WASM build reads them (the e2e asks it of ErgoScan's live headers). */
export function checkSigningContext(headers: unknown[]): number {
  release(stateContext(headers));
  return headers.length;
}

/**
 * Signs `request.unsigned` with the secret scalar, then verifies every input's proof against the same
 * boxes and context before the transaction leaves this function. Returns the signed transaction as the
 * WASM build writes it (the node's JSON) and its id. Errors carry no key material: they are replaced by
 * a plain sentence before they leave.
 */
export function signWithKey(secret: Uint8Array, request: SignRequest): { text: string; txId: string } {
  const ids = (rows: { boxId?: string }[]) => rows.map((row) => String(row.boxId));
  if (ids(request.unsigned.inputs).join() !== ids(request.inputs).join()) throw new Error("the input boxes are not the transaction's inputs");
  if (ids(request.unsigned.dataInputs ?? []).join() !== ids(request.dataInputs).join()) throw new Error("the data input boxes are not the transaction's data inputs");
  if (request.headers.length < 1 || request.headers.length > 10) throw new Error("the signing context needs 1 to 10 headers");
  const all = request.inputs.map((_, index) => index);
  const proven = request.only ? all.filter((index) => request.only?.includes(index)) : all;
  if (proven.length === 0 || (request.only && proven.length !== request.only.length)) throw new Error("no such inputs to sign");
  const copy = Uint8Array.from(secret);
  let key: SecretKey | null = null;
  let keys: SecretKeys | null = null;
  let wallet: Wallet | null = null;
  let ctx: ErgoStateContext | null = null;
  let tx: UnsignedTransaction | null = null;
  let boxes: ErgoBoxes | null = null;
  let data: ErgoBoxes | null = null;
  let signed: ReturnType<Wallet["sign_transaction"]> | null = null;
  try {
    try {
      key = lib.SecretKey.dlog_from_bytes(copy);
      keys = new lib.SecretKeys();
      keys.add(key);
      wallet = lib.Wallet.from_secrets(keys);
      ctx = stateContext(request.headers);
      tx = lib.UnsignedTransaction.from_json(JSON.stringify(libUnsigned(request.unsigned)));
      boxes = lib.ErgoBoxes.from_boxes_json(request.inputs.map(eip12Box));
      data = lib.ErgoBoxes.from_boxes_json(request.dataInputs.map(eip12Box));
      signed = request.only ? signInputs(wallet, ctx, tx, boxes, data, proven, all.length) : wallet.sign_transaction(ctx, tx, boxes, data);
    } catch (error) {
      // The WASM build's own text names a script or a box, never a key; it is still cut short.
      throw new Error(`the key could not sign this transaction (${told(error)})`);
    }
    for (const index of proven) {
      let ok = false;
      try {
        ok = lib.verify_tx_input_proof(index, ctx, signed, boxes, data);
      } catch (error) {
        throw new Error(`input ${index} does not verify after signing (${told(error)})`);
      }
      if (!ok) throw new Error(`input ${index} does not verify after signing`);
    }
    const id = signed.id();
    const txId = id.to_str();
    release(id);
    return { text: signed.to_json(), txId };
  } finally {
    copy.fill(0);
    release(signed, data, boxes, tx, ctx, wallet, keys, key);
  }
}

/** The transaction with a proof of this wallet at each of `proven` and an empty one at every other input. */
function signInputs(wallet: Wallet, ctx: ErgoStateContext, tx: UnsignedTransaction, boxes: ErgoBoxes, data: ErgoBoxes, proven: readonly number[], count: number): Transaction {
  const proofs = Array.from({ length: count }, () => new Uint8Array(0));
  for (const index of proven) {
    const input = wallet.sign_tx_input(index, ctx, tx, boxes, data);
    const result = input.spending_proof();
    proofs[index] = Uint8Array.from(result.proof());
    release(result, input);
  }
  return lib.Transaction.from_unsigned_tx(tx, proofs);
}

/**
 * The first box whose ErgoTree this WASM build cannot read (its script does not parse: a contract of a
 * newer ErgoTree version than the build knows, for one), with the build's words; null when it reads
 * them all. The prover would stop at such an input with nothing signed. Asked of the library itself, not
 * of a list of venues, so a newer build that reads the contract signs it with no change here.
 */
export function unreadableTree(boxes: readonly { ergoTree: string }[]): { index: number; reason: string } | null {
  for (let index = 0; index < boxes.length; index += 1) {
    let tree: ErgoTree | null = null;
    try {
      tree = lib.ErgoTree.from_base16_bytes(String(boxes[index].ergoTree));
      // One build parses the script when the tree loads, another only when it is first read: both are asked.
      tree.constants_len();
    } catch (error) {
      return { index, reason: told(error) };
    } finally {
      release(tree);
    }
  }
  return null;
}

/** `plain`, and a library that trapped is loaded anew: the next signature starts clean. */
function told(error: unknown): string {
  if (trapped(error)) renewLibrary();
  return plain(error);
}

/** A WASM error as one short line: no hex past 16 characters, nothing past 160. */
function plain(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/[0-9a-fA-F]{17,}/g, "<hex>").replace(/\s+/g, " ").slice(0, 160);
}

/* ---------------- A reduced transaction (a LithosDex V2 order cancel) ---------------- */

/**
 * The id the node gives an EIP-12 unsigned transaction: the transaction's bytes with every input's
 * context variables in the node's own order (shared/venues/extension-order.ts: five or more per input
 * are serialized in hash order whatever order the JSON lists them in; a V2 order input has one).
 */
export function nodeTxId(unsigned: unknown): string {
  let tx: UnsignedTransaction | null = null;
  let id: ReturnType<UnsignedTransaction["id"]> | null = null;
  try {
    tx = lib.UnsignedTransaction.from_json(unsignedJsonInNodeOrder(libUnsigned(unsigned as SignRequest["unsigned"]) as { inputs: unknown[] }));
    id = tx.id();
    return id.to_str();
  } catch (error) {
    throw new Error(`the transaction cannot be read (${told(error)})`);
  } finally {
    release(id, tx);
  }
}

/** An unsigned VLQ at `at`: the value and where the next field starts. */
function vlqAt(bytes: Uint8Array, at: number): [number, number] {
  let value = 0;
  for (let shift = 0; shift < 63; shift += 7) {
    if (at >= bytes.length) throw new Error("the reduced transaction ends early");
    const byte = bytes[at++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, at];
  }
  throw new Error("the reduced transaction cannot be read");
}

/** The transaction of a reduced form, by its id; throws a plain sentence when the bytes are not one. */
function reducedTxId(bytes: Uint8Array): string {
  let reduced: ReducedTransaction | null = null;
  let tx: UnsignedTransaction | null = null;
  let id: ReturnType<UnsignedTransaction["id"]> | null = null;
  try {
    reduced = lib.ReducedTransaction.sigma_parse_bytes(bytes);
    tx = reduced.unsigned_tx();
    id = tx.id();
    return id.to_str();
  } catch (error) {
    throw new Error(`the reduced transaction cannot be read (${told(error)})`);
  } finally {
    release(id, tx, reduced);
  }
}

/**
 * The reduced form of a transaction (EIP-19: its bytes to sign, then each input's reduced proposition and
 * cost) as the ErgoDEX endpoint returns it for a LithosDex V2 cancel (base64url; base64 reads too), checked
 * before any key is near it: its transaction must be exactly `unsigned`, the one the checks read, by the id
 * the node computes, and `txId` when the endpoint names one. With `pk` every input must reduce to that key alone, so
 * the form asks the wallet for its own signature of this transaction and nothing else. Returns the bytes.
 * This build reads a V2 order box's tree (ErgoTree v3, Sigma 6.0) but cannot evaluate it; the ErgoDEX
 * endpoint reduces it as it does for ErgoPay, and the key signs the reduced form (signReducedWithKey).
 */
export function reducedOf(unsigned: unknown, text: unknown, txId?: unknown, pk?: string): Uint8Array {
  if (typeof text !== "string" || text.length < 8 || text.length > 2_000_000 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw new Error("no reduced transaction came with it, or it cannot be read as base64");
  const bytes = Uint8Array.from(Buffer.from(text, "base64"));
  const expected = nodeTxId(unsigned);
  if (reducedTxId(bytes) !== expected) throw new Error("the reduced transaction is not the checked one: its id is another");
  if (txId != null && txId !== expected) throw new Error("the id the API names for the reduced transaction is not the checked transaction's");
  if (pk != null) {
    const inputs = (unsigned as { inputs?: unknown[] } | null)?.inputs?.length ?? 0;
    const [length, start] = vlqAt(bytes, 0);
    let at = start + length;
    for (let index = 0; index < inputs; index += 1) {
      // ProveDlog: its op code 0xcd and the 33-byte key; then the input's cost.
      if (bytes[at] !== 0xcd || Buffer.from(bytes.subarray(at + 1, at + 34)).toString("hex") !== pk) throw new Error(`the reduced transaction asks another key than this wallet's to sign input ${index}`);
      [, at] = vlqAt(bytes, at + 34);
    }
    [, at] = vlqAt(bytes, at);
    if (at !== bytes.length) throw new Error("the reduced transaction has bytes past its end");
  }
  return bytes;
}

/**
 * Signs a reduced transaction with the secret scalar, after reducedOf read it against `unsigned`, then
 * verifies every input's proof as this key's signature of the transaction's bytes (the bytes the node
 * hashes for its id) before the transaction leaves this function: the reduced form cannot have asked the
 * key for anything else. Returns the signed transaction as the WASM build writes it and its id.
 */
export function signReducedWithKey(secret: Uint8Array, request: { unsigned: unknown; reduced: Uint8Array }): { text: string; txId: string } {
  const expected = nodeTxId(request.unsigned);
  if (reducedTxId(request.reduced) !== expected) throw new Error("the reduced transaction is not the checked one: its id is another");
  const copy = Uint8Array.from(secret);
  let key: SecretKey | null = null;
  let keys: SecretKeys | null = null;
  let wallet: Wallet | null = null;
  let reduced: ReducedTransaction | null = null;
  let signed: Transaction | null = null;
  let empty: Transaction | null = null;
  let address: ReturnType<SecretKey["get_address"]> | null = null;
  try {
    try {
      key = lib.SecretKey.dlog_from_bytes(copy);
      keys = new lib.SecretKeys();
      keys.add(key);
      wallet = lib.Wallet.from_secrets(keys);
      reduced = lib.ReducedTransaction.sigma_parse_bytes(request.reduced);
      signed = wallet.sign_reduced_transaction(reduced);
    } catch (error) {
      throw new Error(`the key could not sign this transaction (${told(error)})`);
    }
    const signedId = signed.id();
    const sameId = signedId.to_str() === expected;
    release(signedId);
    if (!sameId) throw new Error("the signed transaction is not the checked one");
    // The bytes every input's proof signs: the transaction with empty proofs (its id is their hash).
    const inputs = signed.inputs();
    const count = inputs.len();
    empty = lib.Transaction.from_unsigned_tx(reduced.unsigned_tx(), Array.from({ length: count }, () => new Uint8Array(0)));
    const emptyId = empty.id();
    const sameBytes = emptyId.to_str() === expected;
    release(emptyId);
    if (!sameBytes) throw new Error("the signed transaction's bytes are not the checked one's");
    const message = empty.sigma_serialize_bytes();
    address = key.get_address();
    try {
      for (let index = 0; index < count; index += 1) {
        const input = inputs.get(index);
        const proof = input.spending_proof();
        let ok = false;
        try {
          ok = lib.verify_signature(address, message, proof.proof());
        } catch (error) {
          throw new Error(`input ${index} does not verify after signing (${told(error)})`);
        } finally {
          release(proof, input);
        }
        if (!ok) throw new Error(`input ${index} does not verify after signing`);
      }
    } finally {
      release(inputs);
    }
    return { text: signed.to_json(), txId: expected };
  } finally {
    copy.fill(0);
    release(address, empty, signed, reduced, wallet, keys, key);
  }
}
