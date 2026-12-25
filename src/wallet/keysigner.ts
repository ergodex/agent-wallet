/**
 * The agent's own key at work (the default signer): what actions.ts calls between a checked
 * transaction and the network.
 *
 *   prepare  the signing context (the last 10 headers from the ErgoDEX endpoint, from ErgoScan when the
 *            endpoint cannot give them) and the soft check on ErgoScan that the inputs are still unspent;
 *   sign     the keystore is opened with the password for this one signature: the policy on disk must
 *            still be the one sealed in the keystore and the one this process runs with; ergo-lib
 *            signs with the transaction's own input boxes (their ids proven by hash in checks.ts) and
 *            verifies every input's proof; the signed outputs must be the checked ones;
 *   signReduced  the same gates for a transaction the ErgoDEX endpoint reduced (a LithosDex V2 order
 *            cancel: the library cannot evaluate the order box's Sigma 6.0 script): the reduced form must be the
 *            checked transaction by the node's id and ask only this wallet's key; every proof is verified
 *            as the key's signature of the transaction's bytes.
 * The key exists in memory only inside `withSecret`; nothing here returns, logs or throws it.
 */
import { assertSameTx } from "../signer.ts";
import { fromPolicy, policyHash, stopRefusal, type AgentConfig } from "../config.ts";
import type { Remote } from "../remote.ts";
import { assertOwnIds, checkHeaders, CheckRefusal, presendCheck } from "./checks.ts";
import type { ErgoScan } from "./ergoscan.ts";
import { eip12Box, reducedOf, signReducedWithKey, signWithKey } from "./key.ts";
import { assertSealed, loadPassword, openWallet, WalletError, withSecret } from "./store.ts";
import { ENGLISH } from "./words.ts";
import { addressTree, type TxBox } from "../shared/sign-check-model.ts";

export interface Prepared {
  headers: Record<string, unknown>[];
  headersFrom: "ergodex" | "ergoscan";
  presend: { checked: number; skipped: string | null };
}

export interface KeySigner {
  prepare(unsigned: unknown): Promise<Prepared>;
  /** `ownInputs`: only the wallet's own boxes are signed, the contracts beside them stay unproven (key.ts SignRequest.only). */
  sign(unsigned: unknown, prepared: Prepared, ownInputs?: boolean): Promise<string>;
  /** Signs the reduced form (base64) of the checked `unsigned`, which this library cannot reduce itself. */
  signReduced(unsigned: unknown, reduced: string, prepared: Prepared): Promise<string>;
  /** Removes the password and anything that reads like a recovery phrase from a text that leaves the process. */
  redact(text: string): string;
}

/** The signing context: ErgoDEX's API first (get_block_headers), ErgoScan when the API cannot give it. */
export async function signingHeaders(remote: Remote, scan: ErgoScan | null, now: () => number, log?: (line: Record<string, unknown>) => void): Promise<{ headers: Record<string, unknown>[]; from: "ergodex" | "ergoscan" }> {
  let first = "";
  try {
    const body = await remote.call("get_block_headers", {});
    return { headers: checkHeaders(body?.headers, now()), from: "ergodex" };
  } catch (error) {
    first = error instanceof Error ? error.message.slice(0, 120) : "error";
  }
  if (!scan) throw new CheckRefusal(`no block headers for the signing context: ErgoDEX's API (${first}) and no ErgoScan`);
  try {
    const headers = checkHeaders(await scan.headers(10), now());
    log?.({ type: "agent_headers_from_ergoscan", reason: first });
    return { headers, from: "ergoscan" };
  } catch (error) {
    throw new CheckRefusal(`no block headers for the signing context: ErgoDEX's API (${first}), ErgoScan (${error instanceof Error ? error.message.slice(0, 120) : "error"})`);
  }
}

const WORDS = new Set(ENGLISH);

/** Twelve or more BIP39 words in a row, anywhere in a text, become one mark. */
export function redactPhrases(text: string): string {
  const tokens = text.split(/(\s+)/);
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    const words = run.filter((token) => !/^\s+$/.test(token));
    if (words.length >= 12) out.push("<redacted words>");
    else out.push(...run);
    run = [];
  };
  for (const token of tokens) {
    if (/^\s+$/.test(token) ? run.length > 0 : WORDS.has(token.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, ""))) {
      run.push(token);
    } else {
      flush();
      out.push(token);
    }
  }
  flush();
  return out.join("");
}

export function createKeySigner(config: AgentConfig, env: Record<string, string | undefined>, remote: Remote, scan: ErgoScan | null, options: { now?: () => number; log?: (line: Record<string, unknown>) => void } = {}): KeySigner {
  if (config.signer !== "key" || !config.walletDir) throw new Error("not a key wallet");
  const dir = config.walletDir;
  const now = options.now ?? Date.now;
  const running = policyHash(config);
  // Live mode: the password must open the keystore and the policy must be the sealed one, before any
  // tool is offered. Files that others can read refuse to load (store.ts readPrivateFile).
  if (config.mode === "live") assertSealed(dir, loadPassword(env));
  /** The gates before the keystore opens for one signature: the stop, the boxes, the seal and the running policy. */
  const opened = (unsigned: unknown) => {
    // The innermost gate: the keystore is not opened while the owner's stop is on.
    const stop = stopRefusal(config);
    if (stop) throw new CheckRefusal(stop);
    assertOwnIds(unsigned);
    const wallet = openWallet(dir);
    if (!wallet.sealed) throw new WalletError("the policy file is not the one sealed in the keystore: nothing is signed until the owner runs `ergodex-agent-wallet wallet policy-set`");
    if (policyHash(fromPolicy(wallet.policy, dir, config.mode, config.mcpAuth)) !== running) throw new WalletError("the policy changed since this agent started: restart it so it runs with the policy the owner sealed");
    return wallet;
  };
  return {
    async prepare(unsigned) {
      assertOwnIds(unsigned);
      const { headers, from } = await signingHeaders(remote, scan, now, options.log);
      const presend = scan ? await presendCheck(unsigned, scan, config.address, options.log) : { checked: 0, skipped: "no ErgoScan configured" };
      return { headers, headersFrom: from, presend };
    },
    async sign(unsigned, prepared, ownInputs) {
      const wallet = opened(unsigned);
      const tx = unsigned as { inputs: TxBox[]; dataInputs?: TxBox[]; outputs: unknown[] };
      const tree = addressTree(config.address);
      const only = ownInputs ? tx.inputs.flatMap((box, index) => (box.ergoTree === tree ? [index] : [])) : undefined;
      const text = withSecret(wallet.store, loadPassword(env), (secret) => signWithKey(secret, { unsigned: tx, inputs: tx.inputs.map(eip12Box), dataInputs: (tx.dataInputs ?? []).map(eip12Box), headers: prepared.headers, only }).text);
      assertSameTx(unsigned, text);
      return text;
    },
    async signReduced(unsigned, reduced) {
      const wallet = opened(unsigned);
      // Read again here, as the box ids are: the reduced form is the checked transaction and asks only this wallet's key.
      const pk = /^0008cd(0[23][0-9a-f]{64})$/.exec(addressTree(config.address) ?? "")?.[1];
      if (!pk) throw new CheckRefusal("the wallet's address is not a key's");
      let bytes: Uint8Array;
      try {
        bytes = reducedOf(unsigned, reduced, undefined, pk);
      } catch (error) {
        throw new CheckRefusal(error instanceof Error ? error.message : "the reduced transaction cannot be read");
      }
      const text = withSecret(wallet.store, loadPassword(env), (secret) => signReducedWithKey(secret, { unsigned, reduced: bytes }).text);
      assertSameTx(unsigned, text);
      return text;
    },
    redact(text) {
      let out = redactPhrases(text);
      try {
        const password = loadPassword(env);
        if (password.length >= 8) out = out.split(password).join("<redacted>");
      } catch {}
      return out;
    },
  };
}
