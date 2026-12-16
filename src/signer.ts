/**
 * The signer: the owner's OWN Ergo node wallet, over its REST (POST /wallet/transaction/sign with the
 * node's api_key). The key stays in that node; this process never reads a seed or a private key, and
 * ErgoDEX's servers see only the signed transaction.
 */
import { boxBytesOf, type TxBox } from "./shared/sign-check-model.ts";

export interface SignerOptions {
  nodeUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

interface Eip12Input extends TxBox {
  extension?: Record<string, string>;
}
interface Eip12Tx {
  inputs: Eip12Input[];
  dataInputs?: TxBox[];
  outputs: TxBox[];
}

const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * Amounts as JSON numbers with every digit kept: the node reads a Long, and a token amount can be
 * past 2^53, where JSON.stringify of a JS number would round it.
 */
const big = (value: unknown) => `@@n${String(value)}@@`;
const bare = (text: string) => text.replace(/"@@n(\d+)@@"/g, "$1");

/** The request body of POST /wallet/transaction/sign for an EIP-12 unsigned transaction. */
export function signRequest(unsigned: unknown): string {
  const tx = unsigned as Eip12Tx;
  if (!tx || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) throw new Error("the unsigned transaction cannot be read");
  const raw = (box: TxBox) => {
    const bytes = boxBytesOf(box);
    if (!bytes) throw new Error("a box of the transaction is not described in full");
    return toHex(bytes);
  };
  const body = {
    tx: {
      inputs: tx.inputs.map((input) => ({ boxId: input.boxId, extension: input.extension ?? {} })),
      dataInputs: (tx.dataInputs ?? []).map((box) => ({ boxId: box.boxId })),
      outputs: tx.outputs.map((output) => ({
        value: big(output.value),
        ergoTree: output.ergoTree,
        assets: (output.assets ?? []).map((asset) => ({ tokenId: asset.tokenId, amount: big(asset.amount) })),
        creationHeight: output.creationHeight,
        additionalRegisters: output.additionalRegisters ?? {},
      })),
    },
    // The boxes themselves: the node need not hold them in its own UTXO set (a pool box that is still
    // in the mempool, a change box of the wallet's last transaction).
    inputsRaw: tx.inputs.map(raw),
    dataInputsRaw: (tx.dataInputs ?? []).map(raw),
  };
  return bare(JSON.stringify(body));
}

/**
 * Whether the signed transaction is the one that was checked: the same inputs in the same order, the
 * same data inputs, the same outputs. Throws when it is not; the signed text is then never sent.
 */
export function assertSameTx(unsigned: unknown, signedText: string): void {
  const tx = unsigned as Eip12Tx;
  // Amounts past 2^53 are compared as text: quote long numbers before parsing.
  const signed = JSON.parse(signedText.replace(/([:\[,]\s*)(\d{15,})(?=\s*[,}\]])/g, '$1"$2"')) as { inputs?: { boxId?: string }[]; dataInputs?: { boxId?: string }[]; outputs?: TxBox[] };
  const ids = (rows: { boxId?: string }[] | undefined) => (rows ?? []).map((row) => String(row?.boxId)).join(",");
  if (ids(signed.inputs) !== ids(tx.inputs)) throw new Error("the signer returned other inputs");
  if (ids(signed.dataInputs) !== ids(tx.dataInputs)) throw new Error("the signer returned other data inputs");
  const outputs = signed.outputs ?? [];
  if (outputs.length !== tx.outputs.length) throw new Error("the signer returned other outputs");
  const shape = (box: TxBox) => JSON.stringify([
    String(box.value),
    box.ergoTree,
    box.creationHeight,
    (box.assets ?? []).map((asset) => [asset.tokenId, String(asset.amount)]),
    Object.entries(box.additionalRegisters ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);
  tx.outputs.forEach((box, index) => {
    if (shape(box) !== shape(outputs[index])) throw new Error("the signer returned other outputs");
  });
}

/** Signs `unsigned` in the owner's node wallet; returns the signed transaction as the node's own JSON text. */
export async function nodeSign(options: SignerOptions, unsigned: unknown): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${options.nodeUrl}/wallet/transaction/sign`, {
    method: "POST",
    headers: { "content-type": "application/json", api_key: options.apiKey },
    body: signRequest(unsigned),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    let detail = "";
    try {
      detail = String((JSON.parse(text) as { detail?: unknown }).detail ?? "");
    } catch {}
    throw new Error(`the node wallet did not sign (HTTP ${response.status})${detail ? `: ${detail.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
  }
  assertSameTx(unsigned, text);
  return text;
}
