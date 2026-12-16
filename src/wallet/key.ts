/**
 * The agent's own key and its signature, with the WASM build of ergo-lib (ergo-lib-wasm-nodejs, pinned
 * at 0.28.0; the interpreter the Ergo node itself runs): EIP-3 derivation m/44'/429'/0'/0/0 from the
 * BIP39 seed, so the owner restores the same address in any EIP-3 Ergo wallet from the same words, and
 * the prover that signs an EIP-12 unsigned transaction against the boxes and the last block headers.
 *
 * Secret bytes live in Buffers that are zeroed after use; the WASM objects are freed. WASM linear memory
 * is not wiped by free(): a process that can read this one's memory can read the key, which is why the
 * HTTP mode is meant to run under its own OS user (README, the safety model).
 */
import {
  BlockHeader,
  BlockHeaders,
  DerivationPath,
  ErgoBoxes,
  ErgoStateContext,
  ExtSecretKey,
  NetworkAddress,
  NetworkPrefix,
  Parameters,
  PreHeader,
  SecretKey,
  SecretKeys,
  UnsignedTransaction,
  Wallet,
  verify_tx_input_proof,
} from "ergo-lib-wasm-nodejs";
import type { TxBox } from "../shared/sign-check-model.ts";

export const EIP3_PATH = "m/44'/429'/0'/0/0";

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
  const master = ExtSecretKey.derive_master(seed);
  const path = DerivationPath.from_string(EIP3_PATH);
  let child: ExtSecretKey | null = null;
  try {
    child = master.derive(path);
    const pub = child.public_key();
    const address = pub.to_address();
    const network = NetworkAddress.new(NetworkPrefix.Mainnet, address);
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
  const newest = BlockHeader.from_json(JSON.stringify(headers[0]));
  const pre = PreHeader.from_block_header(newest);
  const all = BlockHeaders.from_json(headers);
  const params = Parameters.default_parameters();
  try {
    return new ErgoStateContext(pre, all, params);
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
      key = SecretKey.dlog_from_bytes(copy);
      keys = new SecretKeys();
      keys.add(key);
      wallet = Wallet.from_secrets(keys);
      ctx = stateContext(request.headers);
      tx = UnsignedTransaction.from_json(JSON.stringify(libUnsigned(request.unsigned)));
      boxes = ErgoBoxes.from_boxes_json(request.inputs.map(eip12Box));
      data = ErgoBoxes.from_boxes_json(request.dataInputs.map(eip12Box));
      signed = wallet.sign_transaction(ctx, tx, boxes, data);
    } catch (error) {
      // The WASM build's own text names a script or a box, never a key; it is still cut short.
      throw new Error(`the key could not sign this transaction (${plain(error)})`);
    }
    for (let index = 0; index < request.inputs.length; index += 1) {
      let ok = false;
      try {
        ok = verify_tx_input_proof(index, ctx, signed, boxes, data);
      } catch (error) {
        throw new Error(`input ${index} does not verify after signing (${plain(error)})`);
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

/** A WASM error as one short line: no hex past 16 characters, nothing past 160. */
function plain(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/[0-9a-fA-F]{17,}/g, "<hex>").replace(/\s+/g, " ").slice(0, 160);
}
