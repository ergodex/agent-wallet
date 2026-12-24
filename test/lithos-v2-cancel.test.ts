// Cancelling a LithosDex V2 order with the agent wallet (cancel_order, the owner's "cancel"). The cancels
// are the ErgoDEX endpoint's own builds of real-layout order boxes (fixtures/lithos-v2.ts), their reduced
// forms the endpoint's too. The agent's key (ergo-lib-wasm 0.29) reads a V2 order tree but cannot evaluate
// it: it signs the reduced form, once that is read as the very transaction checked. The live test signs
// with a throwaway key made here; the remote and ErgoScan are fakes, nothing is sent anywhere.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Address, SecretKey, Transaction, UnsignedTransaction, verify_signature } from "ergo-lib-wasm-nodejs";
import { readConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { nodeTxId, reducedOf, signReducedWithKey } from "../src/wallet/key.ts";
import { createWallet } from "../src/wallet/store.ts";
import { addressTree, boxIdOf, ERG_ID, type TxBox } from "../src/shared/sign-check-model.ts";
import { MINER_FEE_TREE } from "../src/shared/sign-check-ops.ts";
import { LD2_HUB_POOL_NFT, LD2_V1_HUB_POOL_NFT } from "../src/shared/venues/lithos-v2-orders/constants.ts";
import { LD2_ORDER_TREE } from "../src/shared/venues/lithos-v2-orders/trees.ts";
import { ld2CancelOutputs, ld2SwapBox } from "./fixtures/lithos-v2-api.ts";
import { CANCELS, cancelAnswer, cancelOf, cancelToday, context, fakeRemote, fakeScan, HEADERS, LIT, MAINNET_ORDERS, NOW, OTHER_PK, OWNER, OWNER_PK, OWNER_TREE, REDUCED, run, SWAP, V2_HUB, type Calls } from "./fixtures/lithos-v2.ts";

test("cancel_order on a V2 order: everything it holds comes back but the network fee and a chain's own exit fee; for each kind", async () => {
  for (const kind of CANCELS) {
    const { ctx, calls } = context({ build_cancel_order: cancelAnswer(kind) });
    const boxId = cancelOf(kind).orderBox.boxId as string;
    const answer = await run(ctx, "cancel_order", { boxId, venue: "lithos-v2" });
    assert.equal(answer.isError, false, `${kind}: ${answer.text}`);
    assert.equal(answer.json.status, "dry-run");
    assert.equal(answer.json.action, "cancel");
    assert.equal(answer.json.venue, "lithos-v2");
    // Not the key signer: no reduced form is asked for.
    assert.deepEqual(calls.remote[0].args, { boxId, venue: "lithos-v2", address: OWNER, minerFee: 1_000_000 });
  }
});

test("cancel_order on a V2 order: refused when it pays a stranger, spends a box that is not the wallet's, is another key's order, or names another exit fee", async () => {
  const refused = async (answer: Record<string, unknown>, boxId: string) => {
    const { ctx, calls } = context({ build_cancel_order: answer });
    const result = await run(ctx, "cancel_order", { boxId, venue: "lithos-v2" });
    assert.equal(result.isError, true);
    assert.equal(calls.signed.length, 0);
    return result.text;
  };
  const swap = cancelAnswer("swap");
  const stolen = structuredClone(swap);
  stolen.unsigned.outputs[0].ergoTree = `0008cd${OTHER_PK}`;
  assert.match(await refused(stolen, SWAP.boxId), /does not match the cancel/);
  // A box of someone else beside the order: its holdings would come back, still not this wallet's to spend.
  const stranger = structuredClone(swap);
  const theirs = MAINNET_ORDERS.find((box) => box.ergoTree === LD2_ORDER_TREE) as TxBox;
  stranger.unsigned.inputs.push({ ...theirs, extension: {} } as never);
  assert.match(await refused(stranger, SWAP.boxId), /only box it spends that is not the wallet's|not the wallet's/);
  // Another key's order, cancelled to this wallet: the key is not this wallet's.
  const other = { ...swap, unsigned: { ...swap.unsigned, inputs: [{ ...theirs, extension: { 0: "0201" } }] } };
  assert.match(await refused(other, theirs.boxId as string), /not this wallet's/);
  // Without the cancel mode.
  const mode = structuredClone(swap);
  mode.unsigned.inputs[0].extension = { 0: "0202" };
  assert.match(await refused(mode, SWAP.boxId), /cancel path|mode/);
  // A chain past hop 0 whose answer says no exit fee.
  assert.match(await refused({ ...cancelAnswer("chainHop1"), exitFeeRaw: "0" }, cancelOf("chainHop1").orderBox.boxId as string), /exit fee/);
});

test("cancel_order, the agent's key: the reduced form is asked for and must be the checked cancel, by the id the node gives it", async () => {
  for (const kind of CANCELS) {
    const boxId = cancelOf(kind).orderBox.boxId as string;
    const { ctx, calls } = context({ build_cancel_order: cancelAnswer(kind, reducedToday(kind)) }, { key: true });
    const answer = await run(ctx, "cancel_order", { boxId, venue: "lithos-v2" });
    assert.equal(answer.isError, false, `${kind}: ${answer.text}`);
    assert.equal(answer.json.reducedTxId, reducedToday(kind).reducedTxId);
    assert.deepEqual(calls.remote[0].args, { boxId, venue: "lithos-v2", reduced: true, address: OWNER, minerFee: 1_000_000 });
  }
  const refused = async (answer: Record<string, unknown>, boxId = SWAP.boxId) => {
    const { ctx, calls } = context({ build_cancel_order: answer }, { key: true });
    const result = await run(ctx, "cancel_order", { boxId, venue: "lithos-v2" });
    assert.equal(result.isError, true);
    assert.equal(calls.signed.length, 0);
    return result.text;
  };
  assert.match(await refused(cancelAnswer("swap")), /nothing was signed: .*reduced/);
  // The reduced form of another cancel, bytes that are no transaction, and an id the bytes do not have.
  assert.match(await refused(cancelAnswer("swap", reducedToday("twap"))), /not the checked/);
  assert.match(await refused(cancelAnswer("swap", { ...reducedToday("swap"), reduced: "AAEC" })), /reduced/);
  assert.match(await refused(cancelAnswer("swap", { ...reducedToday("swap"), reducedTxId: "ab".repeat(32) })), /not the checked|id/);
  // The checked transaction is not the one reduced: its refund is dated a block earlier (the cancel rule does not read that).
  const moved = cancelAnswer("swap", reducedToday("swap"));
  moved.unsigned.outputs[0].creationHeight = Number(moved.unsigned.outputs[0].creationHeight) - 1;
  assert.match(await refused(moved), /not the checked/);
  // A reduced form that asks another key for an input: refused before any key is used.
  assert.throws(() => reducedOf(cancelOf("swap").unsigned, REDUCED.cancels.swap.reduced, REDUCED.cancels.swap.txId, OTHER_PK), /another key/);
});

test("cancel_order auto: a V2 order found by the remote is built again for its reduced form when the key signs; other cancels ask as before", async () => {
  const boxId = SWAP.boxId;
  const answers = {
    build_cancel_order: (args: Record<string, unknown>) => (args.reduced === true ? cancelAnswer("swap", reducedToday("swap")) : cancelAnswer("swap")),
  };
  const { ctx, calls } = context(answers, { key: true });
  const answer = await run(ctx, "cancel_order", { boxId });
  assert.equal(answer.isError, false, answer.text);
  assert.deepEqual(calls.remote.map((call) => call.args), [{ boxId, address: OWNER, minerFee: 1_000_000 }, { boxId, venue: "lithos-v2", reduced: true, address: OWNER, minerFee: 1_000_000 }]);
  // venue lithos-v2 on a box that is not a V2 order is refused.
  const notV2 = context({ build_cancel_order: { ...cancelAnswer("swap"), unsigned: { ...cancelAnswer("swap").unsigned, inputs: [V2_HUB] } } });
  assert.match((await run(notV2.ctx, "cancel_order", { boxId: V2_HUB.boxId, venue: "lithos-v2" })).text, /not a LithosDex V2 order/);
  assert.match((await run(notV2.ctx, "cancel_order", { boxId, venue: "lithos-v9" })).text, /venue must be/);
});

/* ---------------- The key signs the reduced form ---------------- */

const ONE = (() => {
  const secret = new Uint8Array(32);
  secret[31] = 1;
  return secret;
})();

/** Bytes to sign of an EIP-12 unsigned transaction: the transaction with empty proofs, serialized (ergo-lib 0.29). */
function bytesToSign(unsigned: { inputs: unknown[] }): Uint8Array {
  const tx = UnsignedTransaction.from_json(JSON.stringify(unsigned));
  return Transaction.from_unsigned_tx(tx, unsigned.inputs.map(() => new Uint8Array(0))).sigma_serialize_bytes();
}

const vlq = (value: number | bigint) => {
  const out: number[] = [];
  let n = BigInt(value);
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
};

/**
 * A test stand-in for the endpoint's answer: the reduced form (EIP-19) of a transaction every input of
 * which reduces to proveDlog(`pk`), with the given costs. The first test below proves it is byte for byte
 * what the endpoint returns for the fixture's cancels, so it can stand in for a key made in this file.
 */
function reducedFor(unsigned: { inputs: unknown[] }, pk: string, costs: number[]): Buffer {
  const message = bytesToSign(unsigned);
  return Buffer.concat([vlq(message.length), Buffer.from(message), ...costs.flatMap((cost) => [Buffer.from(`cd${pk}`, "hex"), vlq(cost)]), vlq(0)]);
}
/** What each input of the fixture's cancels costs, as the validator counted it. */
const COSTS: Record<(typeof CANCELS)[number], number[]> = { swap: [90], twap: [104], limit: [104], chainHop0: [197], chainHop1: [208], chainHop1Funded: [208, 5] };
/** The reduced form the API hands back beside `cancelAnswer(kind)`. */
function reducedToday(kind: (typeof CANCELS)[number]): { reduced: string; reducedTxId: string } {
  const unsigned = cancelToday(kind);
  return { reduced: reducedFor(unsigned, OWNER_PK, COSTS[kind]).toString("base64url"), reducedTxId: nodeTxId(unsigned) };
}

test("reduced: the endpoint's bytes are the cancel it built, by the node's id; the stand-in above makes the same bytes", () => {
  for (const kind of CANCELS) {
    const { unsigned } = cancelOf(kind);
    const bytes = reducedOf(unsigned, REDUCED.cancels[kind].reduced, REDUCED.cancels[kind].txId);
    assert.equal(nodeTxId(unsigned), REDUCED.cancels[kind].txId, kind);
    assert.deepEqual(Buffer.from(bytes), reducedFor(unsigned, OWNER_PK, COSTS[kind]), kind);
    // Base64 with the standard alphabet reads the same.
    assert.deepEqual(reducedOf(unsigned, Buffer.from(bytes).toString("base64")), bytes, kind);
  }
  const swap = cancelOf("swap").unsigned;
  assert.throws(() => reducedOf(swap, REDUCED.cancels.twap.reduced), /not the checked/);
  assert.throws(() => reducedOf(swap, REDUCED.cancels.swap.reduced, "ab".repeat(32)), /id/);
  assert.throws(() => reducedOf(swap, "!!"), /reduced/);
  assert.throws(() => reducedOf(swap, undefined), /reduced/);
});

test("signer: the key signs each reduced V2 cancel offline and every input's proof verifies over the transaction's bytes; another key cannot", () => {
  const owner = SecretKey.dlog_from_bytes(Uint8Array.from(ONE));
  const address = owner.get_address();
  for (const kind of CANCELS) {
    const { unsigned } = cancelOf(kind);
    const reduced = reducedOf(unsigned, REDUCED.cancels[kind].reduced);
    const signed = signReducedWithKey(ONE, { unsigned, reduced });
    assert.equal(signed.txId, REDUCED.cancels[kind].txId, kind);
    const tx = Transaction.from_json(signed.text);
    assert.equal(tx.id().to_str(), signed.txId, kind);
    // CTX(0) = 1 is kept on the order input.
    assert.deepEqual(JSON.parse(signed.text).inputs[0].spendingProof.extension, { 0: "0201" }, kind);
    const message = bytesToSign(unsigned);
    for (let i = 0; i < tx.inputs().len(); i++) assert.equal(verify_signature(address, message, tx.inputs().get(i).spending_proof().proof()), true, `${kind} input ${i}`);
    const altered = Uint8Array.from(message);
    altered[altered.length - 1] ^= 1;
    assert.equal(verify_signature(address, altered, tx.inputs().get(0).spending_proof().proof()), false, kind);
  }
  const two = Uint8Array.from(ONE);
  two[31] = 2;
  const { unsigned } = cancelOf("swap");
  assert.throws(() => signReducedWithKey(two, { unsigned, reduced: reducedOf(unsigned, REDUCED.cancels.swap.reduced) }), /could not sign/);
  // Bytes of another transaction are refused before any key is used.
  assert.throws(() => signReducedWithKey(ONE, { unsigned, reduced: reducedOf(cancelOf("twap").unsigned, REDUCED.cancels.twap.reduced) }), /not the checked/);
});

/* ---------------- Live with a throwaway key ---------------- */

const SCRATCH: string[] = [];
after(() => {
  for (const dir of SCRATCH) if (dir.startsWith(join(tmpdir(), "agent-ld2-live-"))) rmSync(dir, { recursive: true, force: true });
});

test("live with the agent's own key: a V2 cancel's reduced form is checked, signed here, relayed and counted; its proof is the wallet key's", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-ld2-live-"));
  SCRATCH.push(root);
  const password = `pw-${randomBytes(12).toString("hex")}`;
  const dir = join(root, "wallet");
  const made = createWallet(dir, { password, policy: { maxErgPerTx: "5", maxErgPerDay: "20" }, scryptN: 1 << 14 });
  writeFileSync(join(root, "password"), `${password}\n`, { mode: 0o600 });
  const env = { ERGODEX_AGENT_SIGNER: "key", ERGODEX_AGENT_WALLET: dir, ERGODEX_AGENT_MODE: "live", ERGODEX_WALLET_PASSWORD_FILE: join(root, "password") };
  const tree = addressTree(made.address) as string;
  const pk = tree.slice(6);
  const height = Number(HEADERS[0].height);
  // A protected swap of this wallet, as ld2SwapBox places it, and its cancel as the endpoint builds it.
  const candidate = ld2SwapBox({ owner: pk, tokenIn: ERG_ID, tokenOut: LIT, maxDropBps: 200, lithosExecFeeErg: 22_000_000n, lithosExecFeeLit: 0n, expiryHeight: height + 720, venues: [LD2_HUB_POOL_NFT, LD2_V1_HUB_POOL_NFT], amountIn: 1_000_000_000n, minOut: 1n, publicExecFeeErg: 0n, fallbackHeight: 0 });
  const order: TxBox = { transactionId: randomBytes(32).toString("hex"), index: 0, value: String(candidate.value), ergoTree: candidate.ergoTree, creationHeight: height - 3, assets: [], additionalRegisters: candidate.additionalRegisters };
  order.boxId = boxIdOf(order) as string;
  const { refund } = ld2CancelOutputs(order as never, pk, 1_000_000n);
  const unsigned = {
    inputs: [{ ...order, extension: { 0: "0201" } }],
    dataInputs: [],
    outputs: [
      { value: String(refund.value), ergoTree: refund.ergoTree, creationHeight: height, assets: [], additionalRegisters: refund.additionalRegisters },
      { value: "1000000", ergoTree: MINER_FEE_TREE, creationHeight: height, assets: [], additionalRegisters: {} },
    ],
  };
  const txId = nodeTxId(unsigned);
  const calls: Calls = { remote: [], scan: [], signed: [] };
  const remote = fakeRemote({
    build_cancel_order: { kind: "cancel", venue: "lithos-v2", exitFeeRaw: "0", txId, unsigned, reduced: reducedFor(unsigned, pk, [90]).toString("base64url"), reducedTxId: txId },
    get_block_headers: { headers: HEADERS },
    submit_signed_tx: (args: Record<string, unknown>) => ({ txId: (JSON.parse(String(args.tx)) as { id: string }).id }),
    get_tx_status: { status: "pending", height: null },
  }, calls);
  const ctx = createContext(env, readConfig(env), { remote, scan: fakeScan([order], calls), now: () => NOW, write: () => undefined });
  const answer = await run(ctx, "cancel_order", { boxId: order.boxId, venue: "lithos-v2" });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "sent");
  assert.equal(answer.json.txId, txId);
  assert.deepEqual(answer.json.ergoscanPresend, { checked: 1, skipped: null });
  const relayed = calls.remote.find((call) => call.name === "submit_signed_tx")?.args.tx as string;
  const tx = Transaction.from_json(relayed);
  assert.equal(tx.id().to_str(), txId);
  assert.equal(verify_signature(Address.from_base58(made.address), bytesToSign(unsigned), tx.inputs().get(0).spending_proof().proof()), true);
  assert.equal(ctx.ledger.spent().count, 1);
  assert.equal(ctx.history?.last(1)[0].kind, "cancel");
  // A reduced form for another key: nothing is relayed, the day is not counted.
  const wrong = fakeRemote({ build_cancel_order: { kind: "cancel", venue: "lithos-v2", exitFeeRaw: "0", txId, unsigned, reduced: reducedFor(unsigned, OWNER_PK, [90]).toString("base64url"), reducedTxId: txId }, get_block_headers: { headers: HEADERS } }, calls);
  const before = calls.remote.filter((call) => call.name === "submit_signed_tx").length;
  const second = createContext(env, readConfig(env), { remote: wrong, scan: fakeScan([order], calls), now: () => NOW, write: () => undefined });
  const refused = await run(second, "cancel_order", { boxId: order.boxId, venue: "lithos-v2" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /nothing was signed: .*another key/);
  assert.equal(calls.remote.filter((call) => call.name === "submit_signed_tx").length, before);
  assert.equal(second.ledger.spent().count, 1);
});

test("ergopay: a V2 cancel hands back a link when the owner allows it, by venue lithos-v2, with no wallet address", async () => {
  const link = { kind: "cancel", ergopay: { url: "ergopay://host/x", sessionId: "s" } };
  const { ctx, calls } = context({ build_cancel_order: link }, { env: { ERGODEX_AGENT_ERGOPAY: "yes" } });
  const answer = await run(ctx, "cancel_order", { boxId: SWAP.boxId, venue: "lithos-v2", ergopay: true });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "ergopay");
  assert.deepEqual(calls.remote[0].args, { boxId: SWAP.boxId, venue: "lithos-v2", via: "ergopay" });
  assert.equal(calls.signed.length, 0);
});
