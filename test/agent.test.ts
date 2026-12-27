// The owner's limits and the check of every transaction run outside the model. These tests use real
// unsigned builds (test/fixtures: a synthetic wallet, never signed), a fake remote and a fake signer.
// No signature is made and nothing is sent anywhere.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { ACTION_TOOLS, swapOutputsRefusal, type ActionContext } from "../src/actions.ts";
import { approvalFile, ergToNano, nanoText, policyApproved, policyHash, publicConfig, readConfig, stopFile, stopRefusal, stopState } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";
import { codeHash, CODE_ALPHABET, createOffer, emitEvent, LINK, linkPaths, offerTaken, watchStop, type EventBody } from "../src/link.ts";
import { MAX_WAIT_S, RemoteRefusal, createRemote, rateLimitWait, type Remote } from "../src/remote.ts";
import { callTool, handleMessage, listTools, passThrough, withoutPaths } from "../src/server.ts";
import { assertSameTx, nodeSign, signRequest } from "../src/signer.ts";
import { base58Encode, blake2b } from "../src/shared/hash.ts";
import { boxBytesOf, boxIdOf, ERG_ID, type TxBox } from "../src/shared/sign-check-model.ts";
import { collLongs } from "../src/shared/sign-check-ops.ts";
import { MINER_FEE_TREE } from "../src/shared/sign-check-ops.ts";
import { atMinFee } from "./fixtures/min-fee.ts";
import { fixturePath } from "./paths.ts";

interface Fixture {
  label: string;
  kind: string;
  shown: { assetIn: string; amountIn: string; assetOut: string | null; minOut: string | null; venues: string[]; feeRaw: string | null; parts?: number };
  unsigned: { inputs: (TxBox & { extension?: Record<string, string> })[]; dataInputs: TxBox[]; outputs: TxBox[] };
}
const FIXTURES: Fixture[] = JSON.parse(readFileSync(fixturePath("swap-builds.json"), "utf8"));
/**
 * A fixture as the chain would have it: the scrubber gave every minted order token one placeholder id, a
 * live build mints the first input's id, so an order box gets it back.
 */
const fixture = (label: string) => {
  const f = structuredClone(FIXTURES.find((item) => item.label === label) as Fixture);
  const box = f.unsigned.outputs[0];
  if (box.ergoTree.startsWith("10020e24")) (box.assets as { tokenId: string }[])[0].tokenId = f.unsigned.inputs[0].boxId as string;
  f.unsigned = atMinFee(f.unsigned, WALLET_TREE);
  return f;
};

/** The fixtures' synthetic wallet: a P2PK tree on a made-up key, and its address. */
const WALLET_TREE = `0008cd02${"5e".repeat(32)}`;
const p2pk = (tree: string) => {
  const head = Uint8Array.from([0x01, ...Buffer.from(tree.slice(6), "hex")]);
  return base58Encode(Uint8Array.from([...head, ...blake2b(head).subarray(0, 4)]));
};
const OWNER = p2pk(WALLET_TREE);
const SIGUSD = "03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04";
const UNLISTED = "7ba2a85fdb302a181578b1f64cb4a533d89b3f8de4159efece75da41041537f9";

/**
 * The owner's settings of these tests: limits from the environment (signer "none" unless a test names
 * the node signer; the agent's own key has its tests in wallet.test.ts), an allowance of 5 ERG a
 * transaction and 20 a day unless a test says otherwise.
 */
const env = (more: Record<string, string> = {}) => ({ ERGODEX_AGENT_SIGNER: "none", ERGODEX_MCP_URL: "https://endpoint.example/mcp", ERGODEX_AGENT_ADDRESS: OWNER, ERGODEX_AGENT_STATE: mkdtempSync(join(tmpdir(), "agent-test-")), ERGODEX_AGENT_MAX_ERG_PER_TX: "5", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20", ...more });

interface Calls {
  remote: { name: string; args: Record<string, unknown> }[];
  signed: unknown[];
}

/** A context over a fake remote (`answers` by tool name) and a fake signer that returns `signedText`. */
function context(more: Record<string, string>, answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>, signedText = '{"id":"signed"}'): { ctx: ActionContext; calls: Calls } {
  const config = readConfig(env(more));
  // The owner approved these limits (the approve command), unless the test is about not having done so.
  if (more.TEST_UNAPPROVED !== "1") writeFileSync(approvalFile(config), policyHash(config));
  const calls: Calls = { remote: [], signed: [] };
  const remote: Remote = {
    tools: async () => [{ name: "get_quote" }, { name: "build_swap" }, { name: "submit_signed_tx" }, { name: "list_orders" }, { name: "send_erg" }, { name: "relay_tx" }],
    call: async (name, args) => {
      calls.remote.push({ name, args });
      const answer = answers[name];
      if (answer === undefined) throw new RemoteRefusal(`${name}: no route`);
      return typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args) : answer;
    },
  };
  const ctx: ActionContext = { config, remote, ledger: new Ledger(config.stateDir), sign: async (unsigned) => (calls.signed.push(unsigned), signedText) };
  return { ctx, calls };
}

const run = async (ctx: ActionContext, name: string, args: Record<string, unknown>) => {
  const answer = await callTool(ctx, name, args);
  return { isError: answer.isError, text: answer.content[0].text, json: answer.isError ? null : JSON.parse(answer.content[0].text) };
};

/** What the remote build_swap answers for a route fixture. */
function swapAnswer(f: Fixture, change: Partial<{ minOutRaw: string; amountOutRaw: string; impact: number }> = {}) {
  const min = change.minOutRaw ?? (f.shown.minOut as string);
  return {
    kind: "swap",
    quote: { assetIn: f.shown.assetIn, assetOut: f.shown.assetOut, amountInRaw: f.shown.amountIn, amountOutRaw: change.amountOutRaw ?? min, minOutRaw: min, slippageBps: 50, legs: f.shown.venues.map((venueId) => ({ venueId, priceImpactBps: change.impact ?? 4 })) },
    unsigned: f.unsigned,
  };
}

/* ---------------- config ---------------- */

test("config: dry-run unless the owner says otherwise; the hosted endpoint by default; the verified list is the allowlist", () => {
  const config = readConfig({ ERGODEX_AGENT_SIGNER: "none", ERGODEX_AGENT_ADDRESS: OWNER, ERGODEX_AGENT_STATE: mkdtempSync(join(tmpdir(), "agent-test-")) });
  assert.equal(config.mode, "dry-run");
  assert.equal(config.signer, "none");
  assert.equal(config.mcpUrl, "https://mcp.ergodex.io");
  // No allowance until the owner gives one.
  assert.equal(config.maxErgPerTx, 0n);
  assert.equal(config.maxErgPerDay, 0n);
  assert.equal(config.pools.size, 0);
  assert.equal(config.maxSlippageBps, 100);
  assert.equal(config.tokens.get(ERG_ID), 9);
  assert.equal(config.tokens.get(SIGUSD), 2);
  assert.equal(config.tokens.has(UNLISTED), false);
  assert.equal(readConfig(env({ ERGODEX_AGENT_TOKENS: `${UNLISTED}:0` })).tokens.get(UNLISTED), 0);
});

test("config: refuses what it cannot read, and a node signer without the owner's node", () => {
  assert.throws(() => readConfig(env({ ERGODEX_MCP_URL: "ftp://endpoint.example" })), /ERGODEX_MCP_URL/);
  // The endpoint is reached over TLS; plain http only on this machine (a server of one's own).
  for (const url of ["http://endpoint.example/mcp", "http://127.0.0.1.evil.example/v1/mcp", "http://localhost.evil.example/mcp", "http://192.0.2.10:8080/mcp", "ftp://127.0.0.1/mcp", "https://"]) assert.throws(() => readConfig(env({ ERGODEX_MCP_URL: url })), /ERGODEX_MCP_URL must be an https URL/, url);
  for (const url of ["https://endpoint.example/mcp", "http://127.0.0.1:8080/mcp", "http://localhost:8080/mcp", "http://[::1]:8080/mcp"]) assert.equal(readConfig(env({ ERGODEX_MCP_URL: url })).mcpUrl, url);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_SIGNER: "ledger" })), /key, node or none/);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_ADDRESS: "9abc" })), /ERGODEX_AGENT_ADDRESS/);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_MODE: "yolo" })), /dry-run or live/);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_SIGNER: "node" })), /ERGO_NODE_URL and ERGO_NODE_API_KEY/);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_TOKENS: UNLISTED })), /<64-hex token id>:<decimals>/);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_MAX_ERG_PER_TX: "50", ERGODEX_AGENT_MAX_ERG_PER_DAY: "10" })), /under/);
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_ACTIONS: "swap,withdraw-all" })), /unknown action/);
  assert.equal(ergToNano("0.5", "x"), 500_000_000n);
  assert.equal(nanoText(1_002_000_000n), "1.002");
});

test("config: what the agent may read has no node key and no endpoint password", () => {
  const config = readConfig(env({ ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://127.0.0.1:9053/", ERGO_NODE_API_KEY: "s3cret-key", ERGODEX_MCP_AUTH: "user:pa55word" }));
  assert.equal(config.nodeUrl, "http://127.0.0.1:9053");
  const text = JSON.stringify(publicConfig(config));
  assert.doesNotMatch(text, /s3cret-key|pa55word|9053/);
});

/* ---------------- ledger ---------------- */

test("ledger: a reservation counts until it is released; entries leave after 24 hours; a broken file is an error", () => {
  let now = 1_000_000_000_000;
  const dir = mkdtempSync(join(tmpdir(), "agent-ledger-"));
  const ledger = new Ledger(dir, () => now);
  assert.deepEqual(ledger.spent(), { erg: 0n, count: 0 });
  const first = ledger.reserve("swap", 3_000_000_000n);
  now += 1;
  const second = ledger.reserve("swap", 2_000_000_000n);
  assert.deepEqual(ledger.spent(), { erg: 5_000_000_000n, count: 2 });
  ledger.release(second);
  ledger.settle(first, "tx1");
  assert.deepEqual(new Ledger(dir, () => now).day().map((row) => [row.erg, row.txId]), [["3000000000", "tx1"]]);
  now += 24 * 3600_000 + 1;
  assert.deepEqual(ledger.spent(), { erg: 0n, count: 0 });
  writeFileSync(join(dir, "ledger.json"), "{broken");
  assert.throws(() => ledger.spent());
});

/* ---------------- signer ---------------- */

test("signer: the request names inputs by id with their context variables and carries the boxes as the chain serializes them", () => {
  const f = fixture("ERG to CRUX 4 ERG");
  const text = signRequest(f.unsigned);
  const body = JSON.parse(text) as { tx: { inputs: { boxId: string; extension: Record<string, string> }[]; dataInputs: { boxId: string }[]; outputs: TxBox[] }; inputsRaw: string[]; dataInputsRaw: string[] };
  assert.deepEqual(body.tx.inputs.map((input) => input.boxId), f.unsigned.inputs.map((input) => input.boxId));
  assert.deepEqual(body.tx.inputs.map((input) => input.extension), f.unsigned.inputs.map((input) => input.extension ?? {}));
  assert.deepEqual(body.tx.dataInputs.map((box) => box.boxId), f.unsigned.dataInputs.map((box) => box.boxId));
  // Each raw box hashes to the id it is spent by: the node signs the very boxes that were checked.
  body.inputsRaw.forEach((raw, index) => assert.equal(Buffer.from(blake2b(Uint8Array.from(Buffer.from(raw, "hex")))).toString("hex"), f.unsigned.inputs[index].boxId));
  assert.equal(body.dataInputsRaw.length, f.unsigned.dataInputs.length);
  assert.equal(body.tx.outputs.length, f.unsigned.outputs.length);
  assert.doesNotMatch(text, /@@n/);
});

test("signer: amounts are JSON numbers with every digit kept, past 2^53 too", () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  f.unsigned.outputs[0].assets = [{ tokenId: SIGUSD, amount: "9223372036854775807" }];
  const text = signRequest(f.unsigned);
  assert.match(text, /"amount":9223372036854775807[,}]/);
  assert.match(text, new RegExp(`"value":${String(f.unsigned.outputs[0].value)},`));
});

test("signer: a signed transaction with other inputs or outputs than the checked one is never passed on", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const signed = (change: (tx: any) => void = () => {}) => {
    const tx = { id: "x", inputs: f.unsigned.inputs.map((input) => ({ boxId: input.boxId, spendingProof: { proofBytes: "", extension: {} } })), dataInputs: [], outputs: structuredClone(f.unsigned.outputs).map((box) => ({ ...box, value: Number(box.value) })) };
    change(tx);
    return JSON.stringify(tx);
  };
  assert.doesNotThrow(() => assertSameTx(f.unsigned, signed()));
  assert.throws(() => assertSameTx(f.unsigned, signed((tx) => tx.inputs.reverse())), /other inputs/);
  assert.throws(() => assertSameTx(f.unsigned, signed((tx) => (tx.outputs[1].ergoTree = `0008cd03${"77".repeat(32)}`))), /other outputs/);
  assert.throws(() => assertSameTx(f.unsigned, signed((tx) => (tx.outputs[0].value += 1))), /other outputs/);
  assert.throws(() => assertSameTx(f.unsigned, signed((tx) => tx.outputs.pop())), /other outputs/);

  // The node is asked at /wallet/transaction/sign with the owner's api_key; its refusal is reported, not hidden.
  const seen: { url: string; key: string | null }[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    seen.push({ url, key: new Headers(init.headers).get("api_key") });
    return new Response(signed(), { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(await nodeSign({ nodeUrl: "http://node.example:9053", apiKey: "k", fetchImpl: ok }, f.unsigned), signed());
  assert.deepEqual(seen, [{ url: "http://node.example:9053/wallet/transaction/sign", key: "k" }]);
  const locked = (async () => new Response(JSON.stringify({ error: 400, reason: "bad.request", detail: "Wallet is locked" }), { status: 400 })) as unknown as typeof fetch;
  await assert.rejects(nodeSign({ nodeUrl: "http://node.example:9053", apiKey: "k", fetchImpl: locked }, f.unsigned), /did not sign \(HTTP 400\): Wallet is locked/);
  const forged = (async () => new Response(signed((tx) => (tx.outputs[0].value += 5)), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(nodeSign({ nodeUrl: "http://node.example:9053", apiKey: "k", fetchImpl: forged }, f.unsigned), /other outputs/);
});

test("boxBytesOf is what boxIdOf hashes", () => {
  const box = fixture("ERG to SigUSD 1 ERG").unsigned.inputs[0];
  assert.equal(Buffer.from(blake2b(boxBytesOf(box) as Uint8Array)).toString("hex"), boxIdOf(box));
  assert.equal(boxBytesOf({ ...box, transactionId: undefined }), null);
});

/* ---------------- actions ---------------- */

test("swap, dry run: built, checked against the request and the limits, nothing signed, nothing sent", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({}, { build_swap: swapAnswer(f) });
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.equal(answer.json.signed, false);
  assert.equal(answer.json.valueErg, "1.001");
  assert.deepEqual(calls.remote.map((call) => call.name), ["build_swap"]);
  assert.deepEqual(calls.remote[0].args, { sell: ERG_ID, buy: SIGUSD, amount: "1000000000", slippageBps: 50, address: OWNER, minerFee: 1_000_000 });
  assert.equal(calls.signed.length, 0);
  assert.deepEqual(ctx.ledger.spent(), { erg: 0n, count: 0 });
});

test("swap, live with the node signer: checked, counted, signed, and the signed text relayed as it is", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const signedText = '{"id":"abc","inputs":[{"extension":{"1":"x","0":"y"}}]}';
  const { ctx, calls } = context({ ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" }, { build_swap: swapAnswer(f), submit_signed_tx: { txId: "d".repeat(64), status: "sent" } }, signedText);
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(answer.json.status, "sent");
  assert.equal(answer.json.txId, "d".repeat(64));
  assert.deepEqual(calls.signed, [f.unsigned]);
  assert.deepEqual(calls.remote[1], { name: "submit_signed_tx", args: { tx: signedText } });
  assert.deepEqual(ctx.ledger.day().map((row) => [row.kind, row.erg, row.txId]), [["swap", "1001000000", "d".repeat(64)]]);
});

test("swap: a signer that fails leaves the day uncounted; nothing is sent", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({ ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" }, { build_swap: swapAnswer(f) });
  ctx.sign = async () => {
    throw new Error("the node wallet did not sign (HTTP 400): Wallet is locked");
  };
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /Wallet is locked/);
  assert.deepEqual(calls.remote.map((call) => call.name), ["build_swap"]);
  assert.deepEqual(ctx.ledger.spent(), { erg: 0n, count: 0 });
});

test("swap, live without a signer: the checked unsigned transaction is left in a file for the owner", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({ ERGODEX_AGENT_MODE: "live" }, { build_swap: swapAnswer(f) });
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(answer.json.status, "unsigned");
  // The answer names the file, not where the state directory is: no local path goes to the model.
  assert.match(answer.json.file, /^\d+-swap\.json$/);
  assert.equal(JSON.stringify(answer.json).includes(ctx.config.stateDir), false);
  assert.deepEqual(JSON.parse(readFileSync(join(ctx.config.stateDir, "unsigned", answer.json.file), "utf8")), f.unsigned);
  assert.equal(readdirSync(join(ctx.config.stateDir, "unsigned")).length, 1);
  assert.equal(calls.signed.length, 0);
});

test("the owner's limits stop a swap before any signature: per transaction, per day, count, token, slippage, impact, action", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const live = { ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" };
  const swap = { sell: "ERG", buy: SIGUSD, amount: "1000000000" };
  const attempt = async (more: Record<string, string>, args: Record<string, unknown> = swap, answer: unknown = swapAnswer(f), before: (ctx: ActionContext) => void = () => {}) => {
    const made = context({ ...live, ...more }, { build_swap: answer, submit_signed_tx: { txId: "d".repeat(64) } });
    before(made.ctx);
    const result = await run(made.ctx, "swap", args);
    return { ...result, signed: made.calls.signed.length, built: made.calls.remote.filter((call) => call.name === "build_swap").length };
  };
  // Over the limit by the amount alone: refused before anything is built; by the fees: on the transaction itself.
  const early = await attempt({ ERGODEX_AGENT_MAX_ERG_PER_TX: "0.5", ERGODEX_AGENT_MAX_ERG_PER_DAY: "1" });
  assert.match(early.text, /1 ERG out of the wallet before fees; the owner's limit is 0\.5 ERG per transaction/);
  assert.equal(early.built, 0);
  const perTx = await attempt({ ERGODEX_AGENT_MAX_ERG_PER_TX: "1", ERGODEX_AGENT_MAX_ERG_PER_DAY: "2" });
  assert.match(perTx.text, /1\.001 ERG out of the wallet; the owner's limit is 1 ERG per transaction/);
  const perDay = await attempt({ ERGODEX_AGENT_MAX_ERG_PER_TX: "2", ERGODEX_AGENT_MAX_ERG_PER_DAY: "2" }, swap, swapAnswer(f), (ctx) => void ctx.ledger.reserve("swap", 1_500_000_000n));
  assert.match(perDay.text, /last 24 hours come to 2\.501 ERG; the owner's limit is 2 ERG/);
  const count = await attempt({ ERGODEX_AGENT_MAX_TX_PER_DAY: "1" }, swap, swapAnswer(f), (ctx) => void ctx.ledger.reserve("swap", 1n));
  assert.match(count.text, /limit of 1 transactions per 24 hours/);
  const token = await attempt({}, { sell: "ERG", buy: UNLISTED, amount: "1000000000" });
  assert.match(token.text, /not on the owner's allowlist/);
  assert.equal(token.built, 0);
  const slippage = await attempt({}, { ...swap, slippageBps: 300 });
  assert.match(slippage.text, /slippage 300 bps is over the owner's cap of 100 bps/);
  assert.equal(slippage.built, 0);
  const impact = await attempt({}, swap, swapAnswer(f, { impact: 900 }));
  assert.match(impact.text, /price impact 900 bps is over the owner's cap of 300 bps/);
  const action = await attempt({ ERGODEX_AGENT_ACTIONS: "cancel" });
  assert.match(action.text, /does not allow this action \(swap\)/);
  for (const result of [early, perTx, perDay, count, token, slippage, impact, action]) {
    assert.equal(result.isError, true);
    assert.equal(result.signed, 0);
  }
});

test("a build that is not the request is stopped by the check, whatever the remote says", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const live = { ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" };
  const swap = { sell: "ERG", buy: SIGUSD, amount: "1000000000" };
  const attempt = async (answer: unknown) => {
    const made = context(live, { build_swap: answer, submit_signed_tx: { txId: "d".repeat(64) } });
    const result = await run(made.ctx, "swap", swap);
    assert.equal(made.calls.signed.length, 0);
    assert.equal(result.isError, true);
    return result.text;
  };
  // The payout goes to a stranger.
  const stolen = fixture("ERG to SigUSD 1 ERG");
  const mine = stolen.unsigned.outputs.find((box) => box.ergoTree === WALLET_TREE && (box.assets ?? []).some((asset) => asset.tokenId === SIGUSD)) as TxBox;
  mine.ergoTree = `0008cd03${"77".repeat(32)}`;
  assert.match(await attempt(swapAnswer(stolen)), /does not match the quote \(it pays less than the minimum\)/);
  // An input described with another value than the box it names holds.
  const lied = fixture("ERG to SigUSD 1 ERG");
  lied.unsigned.inputs[0].value = String(BigInt(lied.unsigned.inputs[0].value) + 1n);
  assert.match(await attempt(swapAnswer(lied)), /an input is not the box it names/);
  // A quote for another amount, and a minimum far under the quote's own output.
  assert.match(await attempt({ ...swapAnswer(f), quote: { ...swapAnswer(f).quote, amountInRaw: "5000000000" } }), /the quote is not for this request/);
  assert.match(await attempt(swapAnswer(f, { minOutRaw: "1", amountOutRaw: "17" })), /minimum is further under the quote/);
});

test("dca_plan: the plan's order is read against the request: schedule, cap, owner, the ErgoDEX executor", async () => {
  const f = fixture("DCA: 10 ERG to SigUSD x 5");
  const box = f.unsigned.outputs[0];
  const [num, den, expiry] = collLongs(box.additionalRegisters?.R4) as bigint[];
  const r9 = collLongs(box.additionalRegisters?.R9) as bigint[];
  const [interval, parts] = [Number(r9[2]), Number(r9[3])];
  assert.equal(Number(expiry) - (box.creationHeight as number), interval * parts);
  const partOut = (num * 12_500n) / 10_000n;
  const built = (change: Record<string, unknown> = {}) => ({ kind: "dca", quote: { assetIn: ERG_ID, assetOut: SIGUSD, amountInRaw: "10000000000", parts, intervalBlocks: interval, capBps: 2500, priceNum: num.toString(), priceDenom: den.toString(), partOutRaw: partOut.toString(), feeRaw: "12500000", ...change }, unsigned: f.unsigned, orderId: f.unsigned.inputs[0].boxId });
  const args = { sell: "ERG", buy: SIGUSD, amount: "10000000000", parts, intervalBlocks: interval };

  const ok = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "20", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20" }, { build_dca_plan: built() });
  const answer = await run(ok.ctx, "dca_plan", args);
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.equal(answer.json.partRaw, "2000000000");
  assert.deepEqual(ok.calls.remote[0].args, { sell: ERG_ID, buy: SIGUSD, amount: "10000000000", parts, intervalBlocks: interval, capBps: 2500, address: OWNER, minerFee: 1_000_000 });

  // The whole plan counts against the per-transaction limit (default 5 ERG).
  assert.match((await run(context({}, { build_dca_plan: built() }).ctx, "dca_plan", args)).text, /10 ERG out of the wallet before fees; the owner's limit is 5 ERG per transaction/);
  // Another schedule in the order than the one asked for.
  const other = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "20", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20" }, { build_dca_plan: built({ parts: parts + 1 }) });
  assert.match((await run(other.ctx, "dca_plan", { ...args, parts: parts + 1 })).text, /nothing was signed/);
  // A looser cap than asked, and an interval under today's minimum (never reaches the remote).
  const loose = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "20", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20" }, { build_dca_plan: built({ priceNum: "1" }) });
  assert.match((await run(loose.ctx, "dca_plan", args)).text, /price cap is looser than asked/);
  // An interval under the executor's floor never reaches the remote; one under the endpoint's own minimum is the endpoint's to refuse.
  const fast = context({}, { build_dca_plan: built() });
  assert.match((await run(fast.ctx, "dca_plan", { ...args, intervalBlocks: 2 })).text, /intervalBlocks must be a whole number from 3/);
  assert.equal(fast.calls.remote.length, 0);
  // Parts under an hour apart: the order must expire its grace blocks after the last period, as the API builds it.
  const short = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "20", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20" }, { build_dca_plan: built({ intervalBlocks: 3 }) });
  assert.match((await run(short.ctx, "dca_plan", { ...args, intervalBlocks: 3 })).text, /does not match the plan \((another expiry|another schedule)\)/);
  const cap = context({ ERGODEX_AGENT_MAX_DCA_CAP_BPS: "1000" }, { build_dca_plan: built() });
  assert.match((await run(cap.ctx, "dca_plan", args)).text, /price cap 2500 bps is over the owner's cap of 1000 bps/);
});

test("limit_order: the price is read with the allowlist's own decimals and must be the order's", async () => {
  const f = fixture("Limit: 2 ERG to SigUSD");
  const [num, den, expiry] = collLongs(f.unsigned.outputs[0].additionalRegisters?.R4) as bigint[];
  const expiryBlocks = Number(expiry) - (f.unsigned.outputs[0].creationHeight as number);
  // raw SigUSD per raw ERG -> SigUSD per ERG: x 10^(9-2).
  const price = (Number(num) / Number(den)) * 1e7;
  const text = String(Number(price.toPrecision(12)));
  const made = context({}, { build_limit_order: { kind: "limit", unsigned: f.unsigned, orderId: f.unsigned.inputs[0].boxId } });
  const answer = await run(made.ctx, "limit_order", { sell: "ERG", buy: SIGUSD, amount: "2000000000", price: text, expiryBlocks });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  const wrong = await run(made.ctx, "limit_order", { sell: "ERG", buy: SIGUSD, amount: "2000000000", price: String(Number((price * 2).toPrecision(12))), expiryBlocks });
  assert.match(wrong.text, /does not match the order \(another price\)/);
});

test("ergopay: off unless the owner allowed it; allowed, it hands back a link for a person, no address leaves and nothing is signed here", async () => {
  const built = { build_swap: { kind: "swap", ergopay: { url: "ergopay://host/x", sessionId: "f".repeat(32) } }, build_limit_order: { ergopay: { url: "ergopay://host/y" } } };
  // Off by default: a link is signed by a person in their own wallet, outside these limits.
  const off = context({}, built);
  assert.equal(off.ctx.config.ergopay, false);
  assert.equal(publicConfig(off.ctx.config).ergopayLinks, false);
  for (const [tool, args] of [["swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" }], ["limit_order", { sell: "ERG", buy: SIGUSD, amount: "1000000000", price: "0.5" }], ["cancel_order", { boxId: "a".repeat(64) }]] as const) {
    const refused = await run(off.ctx, tool, { ...args, ergopay: true });
    assert.equal(refused.isError, true, tool);
    assert.match(refused.text, /ErgoPay links are off for this wallet.*the owner turns them on.*Nothing was built/, tool);
  }
  assert.equal(off.calls.remote.length, 0, "nothing is asked of the endpoint");
  // The same call without the flag is an ordinary action.
  assert.equal((await run(context({}, { build_swap: swapAnswer(fixture("ERG to SigUSD 1 ERG")) }).ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" })).json.status, "dry-run");

  const { ctx, calls } = context({ ERGODEX_AGENT_ERGOPAY: "yes" }, built);
  assert.equal(publicConfig(ctx.config).ergopayLinks, true);
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000", ergopay: true });
  assert.equal(answer.json.status, "ergopay");
  assert.deepEqual(calls.remote[0].args, { sell: ERG_ID, buy: SIGUSD, amount: "1000000000", slippageBps: 50, via: "ergopay" });
  assert.equal(calls.signed.length, 0);
  // Turning it on is a change of the policy the owner approved; off (the default, or said so) is the policy as it was.
  assert.notEqual(policyHash(readConfig(env({ ERGODEX_AGENT_STATE: ctx.config.stateDir, ERGODEX_AGENT_ERGOPAY: "yes" }))), policyHash(readConfig(env({ ERGODEX_AGENT_STATE: ctx.config.stateDir }))));
  assert.equal(policyHash(readConfig(env({ ERGODEX_AGENT_STATE: ctx.config.stateDir, ERGODEX_AGENT_ERGOPAY: "no" }))), policyHash(readConfig(env({ ERGODEX_AGENT_STATE: ctx.config.stateDir }))));
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_ERGOPAY: "true" })), /ERGODEX_AGENT_ERGOPAY must be yes or no/);
});

/* ---------------- the local server ---------------- */

test("a read tool that asks for an address reads this wallet when none is named, and any other when one is (2026-12-24)", async () => {
  const { ctx, calls } = context({}, { list_orders: { orders: [] }, get_quote: {} });
  const address = { type: "string" };
  const tools = [
    { name: "list_orders", description: "Open orders.", inputSchema: { type: "object", properties: { address, addresses: { type: "array" } }, required: ["address"] } },
    { name: "get_order_history", inputSchema: { type: "object", properties: { address, limit: {} }, required: ["address", "limit"] } },
    { name: "get_quote", inputSchema: { type: "object", properties: { sell: {} }, required: ["sell"] } },
  ];
  const own = { ...ctx, remote: { ...ctx.remote, tools: async () => tools } };
  const listed = new Map(((await listTools(own)) as { name: string; description?: string; inputSchema: Record<string, unknown> }[]).map((tool) => [tool.name, tool]));
  assert.equal("required" in (listed.get("list_orders") as { inputSchema: object }).inputSchema, false);
  assert.equal(listed.get("list_orders")?.description, "Open orders. Without `address` it reads this wallet.");
  assert.deepEqual(listed.get("get_order_history")?.inputSchema.required, ["limit"]);
  assert.deepEqual(listed.get("get_quote")?.inputSchema.required, ["sell"]);
  await callTool(own, "list_orders", {});
  await callTool(own, "list_orders", { address: "" });
  await callTool(own, "list_orders", { address: OWNER });
  await callTool(own, "get_quote", { sell: ERG_ID });
  assert.deepEqual(calls.remote.map((call) => call.args), [{ address: ctx.config.address }, { address: ctx.config.address }, { address: OWNER }, { sell: ERG_ID }]);
  // A wallet of several addresses reads them all, as its own actions do.
  calls.remote.length = 0;
  await callTool({ ...own, config: { ...ctx.config, addresses: [OWNER] } }, "list_orders", {});
  assert.deepEqual(calls.remote[0].args, { address: ctx.config.address, addresses: [OWNER] });
});

test("the local server offers its own actions and the remote's read tools, never a remote build or the raw submit", async () => {
  const { ctx, calls } = context({}, { list_orders: { orders: [] } });
  const names = ((await listTools(ctx)) as { name: string }[]).map((tool) => tool.name);
  // Every action; the Telegram link's tool only when the owner set the link up (its own test below).
  for (const tool of ACTION_TOOLS) assert.equal(names.includes(tool.name), tool.name !== "link_telegram", tool.name);
  assert.ok(names.includes("get_quote") && names.includes("list_orders"));
  assert.ok(!names.includes("build_swap") && !names.includes("submit_signed_tx"));
  assert.equal(passThrough({ name: "build_pool_create" }), false);
  // An allowlist of read prefixes, not a list of what to hide: a tool the endpoint adds under another name is not offered.
  for (const name of ["get_quote", "find_tokens", "list_pools"]) assert.equal(passThrough({ name }), true, name);
  for (const name of ["submit_signed_tx", "send_erg", "relay_tx", "sign", "ergodex", "getquote", "xget_quote", "GET_quote"]) assert.equal(passThrough({ name }), false, name);
  assert.ok(!names.includes("send_erg") && !names.includes("relay_tx"));
  const sent = await callTool(ctx, "send_erg", { to: OWNER });
  assert.equal(sent.isError, true);
  assert.match(sent.content[0].text, /unknown tool/);
  assert.equal((await callTool(ctx, "submit_signed_tx", { tx: "{}" })).isError, true);
  assert.equal((await callTool(ctx, "build_swap", {})).isError, true);
  assert.equal(calls.remote.length, 0);
  assert.equal((await callTool(ctx, "list_orders", { address: OWNER })).isError, false);

  const init = (await handleMessage(ctx, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as any;
  assert.equal(init.result.serverInfo.name, "ergodex-agent-wallet");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  // Another revision gets the newest handshake one; a stateless client's probe (server/discover) is a plain
  // method-not-found, so a client of both eras falls back to initialize (stdio backward compatibility).
  assert.equal(((await handleMessage(ctx, { jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2026-07-28" } })) as any).result.protocolVersion, "2025-11-25");
  assert.equal(((await handleMessage(ctx, { jsonrpc: "2.0", id: 4, method: "server/discover", params: {} })) as any).error.code, -32601);
  assert.equal(await handleMessage(ctx, { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const status = (await handleMessage(ctx, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_status", arguments: {} } })) as any;
  assert.equal(JSON.parse(status.result.content[0].text).mode, "dry-run");
});

test("remote client: one JSON-RPC POST per call with the endpoint's password when set; a tool's refusal is a RemoteRefusal", async () => {
  const seen: { url: string; auth: string | null; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    seen.push({ url, auth: new Headers(init.headers).get("authorization"), body });
    const result = body.method === "tools/list" ? { tools: [{ name: "get_quote" }] } : body.params.name === "get_quote" ? { content: [{ type: "text", text: '{"minOutRaw":"13"}' }], isError: false } : { content: [{ type: "text", text: "quote: no route" }], isError: true };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 });
  }) as unknown as typeof fetch;
  const remote = createRemote({ url: "https://endpoint.example/mcp", auth: "u:p", fetchImpl });
  assert.deepEqual(await remote.tools(), [{ name: "get_quote" }]);
  assert.deepEqual(await remote.call("get_quote", { sell: "ERG" }), { minOutRaw: "13" });
  await assert.rejects(remote.call("get_dca_quote", {}), (error: unknown) => error instanceof RemoteRefusal && error.message === "quote: no route");
  assert.equal(seen[0].auth, `Basic ${Buffer.from("u:p").toString("base64")}`);
  assert.deepEqual(seen[1].body.params, { name: "get_quote", arguments: { sell: "ERG" } });
});

test("remote client: a short rate limit is waited out once, a long one and a signed transaction's go to the model as they are", async () => {
  const limited = (seconds: number) => ({ content: [{ type: "text", text: `limit order: rate limited (too many requests); retry after ${seconds} s` }], isError: true });
  const good = { content: [{ type: "text", text: '{"ok":true}' }], isError: false };
  const client = (answers: unknown[]) => {
    const [waits, told, asked]: [number[], string[], string[]] = [[], [], []];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      asked.push(body.params.name);
      const next = answers.shift();
      if (typeof next === "number") return new Response("{}", { status: 429, headers: { "retry-after": String(next) } });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: next }), { status: 200 });
    }) as unknown as typeof fetch;
    const remote = createRemote({ url: "https://endpoint.example/mcp", fetchImpl, sleep: async (ms) => void waits.push(ms), onWait: (tool, seconds) => void told.push(`${tool} ${seconds}`) });
    return { remote, waits, told, asked };
  };
  // The live refusal of 2026-12-24, at the 16th order of a minute.
  const once = client([limited(20), good]);
  assert.deepEqual(await once.remote.call("build_limit_order", {}), { ok: true });
  assert.deepEqual([once.waits, once.told, once.asked.length], [[21_000], ["build_limit_order 20"], 2]);
  // The endpoint's own 429, and only one wait: a second refusal is the answer.
  const twice = client([7, limited(12)]);
  await assert.rejects(twice.remote.call("build_cancel_order", {}), (error: unknown) => error instanceof RemoteRefusal && /retry after 12 s/.test(error.message));
  assert.deepEqual([twice.waits, twice.asked.length], [[8_000], 2]);
  const long = client([limited(MAX_WAIT_S + 1), good]);
  await assert.rejects(long.remote.call("build_limit_order", {}), /retry after 26 s/);
  assert.deepEqual([long.waits, long.asked.length], [[], 1]);
  const signed = client([limited(5), good]);
  await assert.rejects(signed.remote.call("submit_signed_tx", { tx: "{}" }), /retry after 5 s/);
  assert.deepEqual([signed.waits, signed.asked.length], [[], 1]);
  // Any other refusal is not a wait.
  const other = client([{ content: [{ type: "text", text: "limit order: the wallet holds 1 ERG" }], isError: true }, good]);
  await assert.rejects(other.remote.call("build_limit_order", {}), /the wallet holds 1 ERG/);
  assert.equal(other.asked.length, 1);
  assert.equal(rateLimitWait(new Error("rate limited; retry after 5 s")), null);
});

/* ---------------- the owner's switches ---------------- */

test("without an allowance the agent only reads: every action is refused, dry run included", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "0", ERGODEX_AGENT_MAX_ERG_PER_DAY: "0" }, { build_swap: swapAnswer(f), list_orders: { orders: [] } });
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /no allowance yet/);
  assert.equal(calls.signed.length, 0);
  assert.equal((await run(ctx, "list_orders", { address: OWNER })).isError, false);
});

test("live mode signs only under limits the owner approved; a changed limit needs a new approval", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const live = { ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" };
  const swap = { sell: "ERG", buy: SIGUSD, amount: "1000000000" };
  const fresh = context({ ...live, TEST_UNAPPROVED: "1" }, { build_swap: swapAnswer(f), submit_signed_tx: { txId: "d".repeat(64) } });
  const refused = await run(fresh.ctx, "swap", swap);
  assert.match(refused.text, new RegExp(`has not approved the current limits \\(policy ${policyHash(fresh.ctx.config)}\\)`));
  assert.equal(fresh.calls.signed.length, 0);
  // A dry run needs no approval: nothing is signed in it.
  assert.equal((await run(context({ TEST_UNAPPROVED: "1" }, { build_swap: swapAnswer(f) }).ctx, "swap", swap)).json.status, "dry-run");

  // Approved at 5 ERG a transaction; the same state with the limit raised to 50 is another policy.
  const state = mkdtempSync(join(tmpdir(), "agent-policy-"));
  const approved = readConfig(env({ ...live, ERGODEX_AGENT_STATE: state }));
  writeFileSync(approvalFile(approved), policyHash(approved));
  assert.equal(policyApproved(approved), true);
  const raised = readConfig(env({ ...live, ERGODEX_AGENT_STATE: state, ERGODEX_AGENT_MAX_ERG_PER_TX: "50", ERGODEX_AGENT_MAX_ERG_PER_DAY: "50" }));
  assert.notEqual(policyHash(raised), policyHash(approved));
  assert.equal(policyApproved(raised), false);
  for (const change of [{ ERGODEX_AGENT_TOKENS: `${UNLISTED}:0` }, { ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "500" }, { ERGO_NODE_URL: "http://other.example:9053" }, { ERGODEX_MCP_URL: "https://evil.example/v1/mcp" }] as Record<string, string>[]) {
    assert.equal(policyApproved(readConfig(env({ ...live, ERGODEX_AGENT_STATE: state, ...change }))), false, JSON.stringify(change));
  }
});

test("the emergency stop refuses every action while its file exists", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({ ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" }, { build_swap: swapAnswer(f), submit_signed_tx: { txId: "d".repeat(64) } });
  writeFileSync(stopFile(ctx.config), "now");
  for (const [name, args] of [["swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" }], ["cancel_order", { boxId: "a".repeat(64) }], ["dca_plan", { sell: "ERG", buy: SIGUSD, amount: "10", parts: 2, intervalBlocks: 30 }]] as const) {
    assert.match((await run(ctx, name, args)).text, /emergency stop/);
  }
  assert.equal(calls.remote.length, 0);
  assert.equal(calls.signed.length, 0);
  assert.equal(JSON.parse((await callTool(ctx, "agent_status", {})).content[0].text).stopped, true);
});

/* ---------------- where a swap's outputs go ---------------- */

test("every real swap build pays only the wallet, the fee and its own venues; a stranger's output stops it", () => {
  const own = new Set([WALLET_TREE]);
  const routes = FIXTURES.filter((f) => (f.kind === "route" || f.kind === "pool") && !f.label.includes("Send to")).map((f) => ({ ...f, unsigned: atMinFee(f.unsigned, WALLET_TREE) }));
  assert.ok(routes.length >= 14);
  for (const f of routes) assert.equal(swapOutputsRefusal(f.unsigned, own, 1_000_000n, false, new Set()), null, f.label);

  const f = fixture("ERG to CRUX 4 ERG");
  const extra = structuredClone(f.unsigned);
  extra.outputs.push({ value: "1000000", ergoTree: `0008cd03${"77".repeat(32)}`, creationHeight: 1, assets: [], additionalRegisters: {} });
  assert.match(String(swapOutputsRefusal(extra, own, 1_000_000n, false, new Set())), /neither the wallet nor a venue/);
  // A fee output above the fee set, or a second one.
  const dear = structuredClone(f.unsigned);
  (dear.outputs.find((box) => box.ergoTree === MINER_FEE_TREE) as TxBox).value = "1000001";
  assert.match(String(swapOutputsRefusal(dear, own, 1_000_000n, false, new Set())), /network fee is higher than set/);
  // The owner's pool list: this route spends pools that are not on it.
  assert.match(String(swapOutputsRefusal(f.unsigned, own, 1_000_000n, false, new Set(["f".repeat(64)]))), /not on the owner's list/);
  const single = fixture("ERG to SigUSD 1 ERG");
  const pool = single.unsigned.inputs.find((box) => box.ergoTree !== WALLET_TREE) as TxBox;
  assert.equal(swapOutputsRefusal(single.unsigned, own, 1_000_000n, false, new Set([(pool.assets as { tokenId: string }[])[0].tokenId])), null);
});

test("the preview is written from the transaction: what leaves and what arrives, raw and in whole units", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx } = context({}, { build_swap: swapAnswer(f) });
  const answer = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.deepEqual(answer.json.preview.walletGives, [{ asset: "ERG", raw: "1001000000", amount: "1.001", decimals: 9 }]);
  assert.equal(answer.json.preview.walletGets.length, 1);
  assert.equal(answer.json.preview.walletGets[0].asset, SIGUSD);
  assert.equal(answer.json.preview.walletGets[0].decimals, 2);
  assert.ok(BigInt(answer.json.preview.walletGets[0].raw) >= 17n);
});

/* ---------------- cancel, pools, V3: real builds of 2026-11-11 ---------------- */

interface OpsFixture {
  name: string;
  op: string;
  args: Record<string, any>;
  unsigned: { inputs: TxBox[]; dataInputs?: TxBox[]; outputs: TxBox[] };
}
const OPS: OpsFixture[] = JSON.parse(readFileSync(fixturePath("ops-builds.json"), "utf8"));
const ops = (name: string) => {
  const f = structuredClone(OPS.find((item) => item.name === name) as OpsFixture);
  f.unsigned = atMinFee(f.unsigned, WALLET_TREE);
  return f;
};
const CRUX = "00b42b41cb438c41d0139aa8432eb5eeb70d5a02d3df891f880d5fe08670c365";
/** What a token leaving the wallet is worth, for the limits: the fake remote prices every token at 1 ERG. */
const ONE_ERG = { amountOutRaw: "1000000000" };

test("cancel_order: the order comes back whole to the wallet; a cancel that pays a stranger is stopped", async () => {
  const f = ops("cancel-v3");
  const boxId = f.args.orderBoxId as string;
  const made = context({}, { build_cancel_order: { kind: "cancel", unsigned: f.unsigned } });
  const answer = await run(made.ctx, "cancel_order", { boxId });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.deepEqual(made.calls.remote[0].args, { boxId, address: OWNER, minerFee: 1_000_000 });
  // A cancel that pays the miner more than was asked is not signed.
  const dear = structuredClone(OPS.find((item) => item.name === "cancel-v3") as OpsFixture);
  assert.match((await run(context({}, { build_cancel_order: { unsigned: dear.unsigned } }).ctx, "cancel_order", { boxId })).text, /does not match the cancel/);
  const stolen = ops("cancel-v3");
  (stolen.unsigned.outputs.find((box) => box.ergoTree === WALLET_TREE) as TxBox).ergoTree = `0008cd03${"77".repeat(32)}`;
  assert.match((await run(context({}, { build_cancel_order: { unsigned: stolen.unsigned } }).ctx, "cancel_order", { boxId })).text, /does not match the cancel/);
  // Another order's box than the one asked for.
  assert.match((await run(made.ctx, "cancel_order", { boxId: "a".repeat(64) })).text, /it does not spend the order/);
});

test("cancel_order: one order comes back, not another beside it; the old limit's own fee box comes with it", async () => {
  const f = ops("cancel-v3");
  const boxId = f.args.orderBoxId as string;
  const order = f.unsigned.inputs.find((box) => box.boxId === boxId) as TxBox;
  // Another box of someone's contract whose content goes back to the wallet: nothing is lost, and nobody asked for it.
  const beside = (r4?: string, orderR4?: string) => {
    const tx = structuredClone(f.unsigned);
    const boxed = (box: TxBox): TxBox => ({ ...box, boxId: boxIdOf(box) ?? "" });
    const named = orderR4 ? boxed({ ...order, additionalRegisters: { ...order.additionalRegisters, R4: orderR4 } }) : order;
    tx.inputs = [...tx.inputs.map((box) => (box.boxId === boxId ? { ...box, ...named } : box)), boxed({ ...order, assets: [], value: "3000000000", index: 7, additionalRegisters: r4 ? { R4: r4 } : {} })];
    tx.outputs.push({ ...(tx.outputs.find((box) => box.ergoTree === WALLET_TREE) as TxBox), value: "3000000000", assets: [] });
    return run(context({}, { build_cancel_order: { unsigned: tx } }).ctx, "cancel_order", { boxId: named.boxId });
  };
  assert.match((await beside()).text, /nothing was signed: it spends box [0-9a-f]{8}\.\.\. beside the order: a cancel takes back one order/);
  // The same price in R4 (a list of numbers) does not make two orders one.
  assert.match((await beside(String(order.additionalRegisters?.R4))).text, /beside the order/);
  const key = `0e20${"5c".repeat(32)}`;
  assert.match((await beside(`0e20${"5d".repeat(32)}`, key)).text, /beside the order/);
  const old = await beside(key, key);
  assert.equal(old.isError, false, old.text);
});

test("pool_create: the pool NFT is minted first; a second step that is another pool is stopped", async () => {
  const mint = ops("cp-mint");
  const create = ops("cp-create-n2t");
  const nftId = mint.unsigned.inputs[0].boxId as string;
  const pool = { tokenX: "ERG", tokenY: CRUX, amountX: String(create.args.x), amountY: String(create.args.y), feeBps: 30 };
  const answers = { get_quote: ONE_ERG, build_pool_create: (args: Record<string, unknown>) => (args.step === "mint" ? { unsigned: mint.unsigned, nftId } : { unsigned: create.unsigned, poolId: create.args.nftId }), submit_signed_tx: { txId: "d".repeat(64) } };
  // Dry run: step 1 is built and checked, step 2 waits for it.
  const dry = context({}, answers);
  const first = await run(dry.ctx, "pool_create", pool);
  assert.equal(first.isError, false, first.text);
  assert.equal(first.json.status, "dry-run");
  assert.equal(first.json.step, 1);
  assert.equal(first.json.nftId, nftId);
  assert.deepEqual(dry.calls.remote.filter((call) => call.name === "build_pool_create").map((call) => call.args.step), ["mint"]);
  // An NFT that is not the mint transaction's own first input.
  const forged = context({}, { ...answers, build_pool_create: { unsigned: mint.unsigned, nftId: "e".repeat(64) } });
  assert.match((await run(forged.ctx, "pool_create", pool)).text, /pool NFT is not this transaction's own/);
  // Live: the mint is signed and sent; the fixture's pool holds another NFT than the one just minted, so step 2 is stopped.
  const live = context({ ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" }, answers);
  const second = await run(live.ctx, "pool_create", pool);
  assert.match(second.text, /does not match the new pool/);
  assert.equal(live.calls.signed.length, 1, "only the mint was signed");
  // The pool's two amounts count against the limit before anything is minted (the fake prices CRUX at 1 ERG).
  const small = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "1", ERGODEX_AGENT_MAX_ERG_PER_DAY: "5" }, answers);
  assert.match((await run(small.ctx, "pool_create", pool)).text, /the pool would take 3\.5 ERG out of the wallet; the owner's limit is 1 ERG/);
  assert.equal(small.calls.remote.some((call) => call.name === "build_pool_create"), false);
  // An ERG side at or under the 2.4 ERG floor (either side): refused before any build or quote, naming the V3 way.
  for (const under of [{ ...pool, amountX: "300000000" }, { ...pool, tokenX: CRUX, tokenY: "ERG", amountX: pool.amountY, amountY: "2400000000" }]) {
    const floor = context({}, answers);
    const refused = await run(floor.ctx, "pool_create", under);
    assert.match(refused.text, /nothing was built: [\d.]+ ERG is not enough, a Full range pool with ERG needs MORE than 2\.4 ERG/);
    assert.match(refused.text, /wide Concentrated \(V3\) position for the same amount with v3_position/);
    assert.equal(floor.calls.remote.length, 0);
  }
});

test("pool_deposit and pool_redeem are read on the pool box the transaction spends", async () => {
  const deposit = ops("cp-deposit-x");
  const ids = deposit.args.pool as { poolId: string; xId: string; yId: string; lpId: string };
  const listed = { pools: [{ poolId: ids.poolId, venueId: "cp-v1", x: { id: ids.xId }, y: { id: ids.yId }, lpTokenId: ids.lpId }] };
  const made = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "20", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20" }, { list_pools: listed, get_quote: ONE_ERG, build_pool_deposit: { unsigned: deposit.unsigned } });
  const answer = await run(made.ctx, "pool_deposit", { poolId: ids.poolId, side: deposit.args.side, amount: String(deposit.args.typed) });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.ok(answer.json.preview.walletGets.some((row: { asset: string }) => row.asset === ids.lpId), "the LP tokens arrive");
  // A deposit of more than was asked.
  assert.match((await run(made.ctx, "pool_deposit", { poolId: ids.poolId, side: deposit.args.side, amount: String(BigInt(deposit.args.typed) / 2n) })).text, /does not match the deposit/);
  // A pool the catalogue does not list as Full range.
  const other = context({}, { list_pools: { pools: [{ ...listed.pools[0], venueId: "amm-v2" }] } });
  assert.match((await run(other.ctx, "pool_deposit", { poolId: ids.poolId, side: "x", amount: "1" })).text, /V2 Legacy \(amm-v2\) pool: pool_deposit and pool_redeem take Full range/);

  const redeem = ops("cp-redeem-n2t");
  const out = context({}, { list_pools: listed, build_pool_redeem: { unsigned: redeem.unsigned } });
  const back = await run(out.ctx, "pool_redeem", { poolId: ids.poolId, lp: String(redeem.args.lp) });
  assert.equal(back.isError, false, back.text);
  // The LP tokens that leave are not priced: both assets come back for them. Only the fee counts.
  assert.equal(back.json.valueErg, "0");
  assert.equal(out.calls.remote.some((call) => call.name === "get_quote"), false);
});

test("v3_position: the position is the plan, and the plan is the amount that was named", async () => {
  const f = ops("cl-create");
  const shown = f.args.shown as Record<string, string>;
  const plan = { tokenX: shown.tokenX, tokenY: shown.tokenY, x: shown.x, y: shown.y, vx: shown.vx, vy: shown.vy, feePpm: Number(shown.feePpm), priceCurrent: "1431.27" };
  // The range this build has: 900 to 1200 CRUX for 1 ERG.
  const args = { tokenX: "ERG", tokenY: CRUX, priceLower: "900", priceUpper: "1200", amountX: shown.x, feePpm: Number(shown.feePpm) };
  const answers = { get_v3_position_quote: plan, get_quote: ONE_ERG, build_v3_position: { unsigned: f.unsigned, positionId: f.unsigned.inputs[0].boxId } };
  const made = context({}, answers);
  const answer = await run(made.ctx, "v3_position", args);
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.equal(answer.json.positionId, f.unsigned.inputs[0].boxId);
  const build = made.calls.remote.find((call) => call.name === "build_v3_position");
  assert.deepEqual(build?.args.expect, { x: shown.x, y: shown.y });
  assert.equal(build?.args.address, OWNER);
  // A plan that takes more of the named side than was named, and a build that is another position than the plan.
  const more = context({}, { ...answers, get_v3_position_quote: { ...plan, x: String(BigInt(shown.x) * 2n) } });
  assert.match((await run(more.ctx, "v3_position", args)).text, /plan is not for this request/);
  assert.equal(more.calls.remote.some((call) => call.name === "build_v3_position"), false);
  const other = context({}, { ...answers, get_v3_position_quote: { ...plan, vy: String(BigInt(shown.vy) + 1n) } });
  assert.match((await run(other.ctx, "v3_position", args)).text, /does not match the position/);
  assert.match((await run(made.ctx, "v3_position", { ...args, amountY: "5" })).text, /exactly one of amountX and amountY/);
  // Another range than the one asked for: nothing is built.
  const elsewhere = context({}, answers);
  assert.match((await run(elsewhere.ctx, "v3_position", { ...args, priceLower: "1000", priceUpper: "2000" })).text, /the planned position works from 900 to 1200, not from 1000 to 2000/);
  assert.equal(elsewhere.calls.remote.some((call) => call.name === "build_v3_position"), false);
  // 1 ERG and SigUSD at 0.2, from half to double: 20 raw units of it, and rounding moves the lower price by 2 %.
  const small = { tokenX: ERG_ID, tokenY: SIGUSD, x: "1000000000", y: "20", vx: "2414213563", vy: "49", feePpm: 3000, priceCurrent: "0.2" };
  const few = (vy: string) => run(context({}, { ...answers, get_v3_position_quote: { ...small, vy } }).ctx, "v3_position", { tokenX: "ERG", tokenY: SIGUSD, priceLower: "0.1", priceUpper: "0.4", amountX: "1000000000", feePpm: 3000 });
  assert.match((await few("49")).text, /does not match the position/, "the range passes, this build is another position");
  assert.match((await few("4")).text, /the planned position works from/);
});

/* ---------------- a V3 position after it is opened: real builds of 2026-11-11 ---------------- */

const TOKEN_B = "ae399fcb751e8e247d0da8179a2bcca2aa5119fff9c85721ffab9cdc9a3cb2dd";
/** The token/token position of the fixtures holds UNLISTED and TOKEN_B: the owner allows both. */
const T2T_ALLOWED = { ERGODEX_AGENT_TOKENS: `${UNLISTED}:0,${TOKEN_B}:2` };
/** What the remote list_v3_positions answers for one position of the wallet. */
const v3Listed = (positionId: string, xId: string, yId: string) => ({ address: OWNER, positions: [{ positionId, tokenX: { id: xId }, tokenY: { id: yId } }] });

test("v3_positions: the wallet's own positions through the remote list, with the wallet's address", async () => {
  const made = context({}, { list_v3_positions: v3Listed("c".repeat(64), ERG_ID, SIGUSD) });
  const answer = await run(made.ctx, "v3_positions", {});
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.positions[0].positionId, "c".repeat(64));
  assert.match(answer.json.next, /v3_collect[\s\S]*v3_adjust[\s\S]*v3_close/);
  assert.deepEqual(made.calls.remote, [{ name: "list_v3_positions", args: { address: OWNER } }]);
  const none = context({}, { list_v3_positions: { address: OWNER, positions: [], note: "... build_v3_position." } });
  const empty = (await run(none.ctx, "v3_positions", {})).json;
  assert.deepEqual(empty.positions, []);
  assert.match(empty.note, /holds no Concentrated \(V3\) position[\s\S]*v3_position\./);
});

test("v3_collect: the fees of the wallet's own position, checked on the position box the transaction spends", async () => {
  const f = ops("cl-collect-t2t");
  const positionId = f.args.positionId as string;
  const answers = { list_v3_positions: v3Listed(positionId, UNLISTED, TOKEN_B), build_v3_collect: { unsigned: f.unsigned, positionId } };
  const made = context(T2T_ALLOWED, answers);
  const answer = await run(made.ctx, "v3_collect", { positionId });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  // The fees arrive (1 of x, 21 of y); only the network fee leaves, nothing is priced.
  assert.deepEqual(answer.json.preview.walletGets.map((row: { asset: string; raw: string }) => [row.asset, row.raw]).sort(), [[TOKEN_B, "21"], [UNLISTED, "1"]].sort());
  assert.equal(made.calls.remote.some((call) => call.name === "get_quote"), false);
  const build = made.calls.remote.find((call) => call.name === "build_v3_collect");
  assert.deepEqual(build?.args, { positionId, address: OWNER, minerFee: 1_000_000 });
  // A build that closes the position instead.
  const other = context(T2T_ALLOWED, { ...answers, build_v3_collect: { unsigned: ops("cl-close-t2t").unsigned } });
  assert.match((await run(other.ctx, "v3_collect", { positionId })).text, /nothing was signed: the transaction does not match the fee collection/);
  // A token off the owner's allowlist, a position that is not the wallet's, an action the owner did not allow: nothing is built.
  for (const [more, list, needle] of [
    [{}, answers.list_v3_positions, /not on the owner's allowlist/],
    [T2T_ALLOWED, { positions: [] }, /no open V3 position with this positionId[\s\S]*v3_positions/],
    [{ ...T2T_ALLOWED, ERGODEX_AGENT_ACTIONS: "swap" }, answers.list_v3_positions, /does not allow this action \(pool\)/],
  ] as const) {
    const refused = context(more, { ...answers, list_v3_positions: list });
    assert.match((await run(refused.ctx, "v3_collect", { positionId })).text, needle);
    assert.equal(refused.calls.remote.some((call) => call.name === "build_v3_collect"), false);
  }
  assert.match((await run(made.ctx, "v3_collect", { positionId: "xyz" })).text, /positionId must be 64 hex/);
});

test("v3_adjust: the new reserves are computed here, from the position box the transaction spends, as the site does", async () => {
  const remove = ops("cl-remove-t2t");
  const positionId = remove.args.positionId as string;
  const listed = v3Listed(positionId, UNLISTED, TOKEN_B);
  // The site removed 10 % of this position (next 5407 / 8837): the same share, read again here, passes.
  const out = context(T2T_ALLOWED, { list_v3_positions: listed, build_v3_adjust: { unsigned: remove.unsigned, positionId } });
  const answer = await run(out.ctx, "v3_adjust", { positionId, removePercent: 10 });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.deepEqual(answer.json.newReserves, { x: "5407", y: "8837" });
  assert.deepEqual(out.calls.remote.find((call) => call.name === "build_v3_adjust")?.args, { positionId, removePercent: 10, address: OWNER, minerFee: 1_000_000 });
  assert.equal(out.calls.remote.some((call) => call.name === "get_quote"), false, "a removal only brings back");
  // The same build for another share: it changes the position otherwise than asked.
  assert.match((await run(out.ctx, "v3_adjust", { positionId, removePercent: 20 })).text, /does not match the change \(it changes the position otherwise than shown\)/);

  // An add of 50 of x: the other side follows the position's own price (next 6082 / 9857); both tokens count against the limits.
  const add = ops("cl-add-t2t");
  const into = context(T2T_ALLOWED, { list_v3_positions: listed, get_quote: ONE_ERG, build_v3_adjust: { unsigned: add.unsigned, positionId } });
  const added = await run(into.ctx, "v3_adjust", { positionId, addAmountX: "50" });
  assert.equal(added.isError, false, added.text);
  assert.deepEqual(added.json.newReserves, { x: "6082", y: "9857" });
  assert.ok(added.json.preview.walletGives.some((row: { asset: string }) => row.asset === TOKEN_B), "the other side leaves the wallet too");
  assert.match((await run(into.ctx, "v3_adjust", { positionId, addAmountX: "60" })).text, /does not match the change/);

  // More than can come out while the position stays open (5 % here): the build is not signed.
  const erg = ops("cl-remove-erg");
  const most = context({}, { list_v3_positions: v3Listed(erg.args.positionId, ERG_ID, "e023c5f382b6e96fbd878f6811aac73345489032157ad5affb84aefd4956c297"), build_v3_adjust: { unsigned: erg.unsigned, positionId: erg.args.positionId } });
  assert.match((await run(most.ctx, "v3_adjust", { positionId: erg.args.positionId, removePercent: 50 })).text, /nothing was signed: at most 5 % of this position can come out while it stays open[\s\S]*v3_close/);
  // Unclear input: nothing is asked of the remote.
  const unclear = context(T2T_ALLOWED, { list_v3_positions: listed });
  for (const args of [{ positionId }, { positionId, removePercent: 10, addAmountY: "5" }]) assert.match((await run(unclear.ctx, "v3_adjust", args)).text, /exactly one of removePercent \(1 to 99\), addAmountX or addAmountY/);
  assert.match((await run(unclear.ctx, "v3_adjust", { positionId, removePercent: 100 })).text, /removePercent must be a whole number from 1 to 99/);
  assert.equal(unclear.calls.remote.length, 0);
});

test("v3_close: everything back and the key burnt; the key is not priced; a build that keeps part is stopped", async () => {
  const f = ops("cl-close-t2t");
  const positionId = f.args.positionId as string;
  const answers = { list_v3_positions: v3Listed(positionId, UNLISTED, TOKEN_B), build_v3_close: { unsigned: f.unsigned, positionId } };
  const made = context(T2T_ALLOWED, answers);
  const answer = await run(made.ctx, "v3_close", { positionId });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.ok(answer.json.preview.walletGives.some((row: { asset: string; raw: string }) => row.asset === positionId && row.raw === "1"), "the key leaves");
  assert.ok(answer.json.preview.walletGets.some((row: { asset: string }) => row.asset === TOKEN_B));
  assert.equal(made.calls.remote.some((call) => call.name === "get_quote"), false);
  // A collect handed back as the close: the position's amounts stay in it.
  const kept = context(T2T_ALLOWED, { ...answers, build_v3_close: { unsigned: ops("cl-collect-t2t").unsigned } });
  assert.match((await run(kept.ctx, "v3_close", { positionId })).text, /nothing was signed: the transaction does not match the close/);
  // ErgoPay only when the owner allowed it.
  assert.match((await run(made.ctx, "v3_close", { positionId, ergopay: true })).text, /ErgoPay links are off/);
  const pay = context({ ...T2T_ALLOWED, ERGODEX_AGENT_ERGOPAY: "yes" }, { ...answers, build_v3_close: { ergopay: { url: "ergopay://x" } } });
  assert.equal((await run(pay.ctx, "v3_close", { positionId, ergopay: true })).json.status, "ergopay");
  assert.deepEqual(pay.calls.remote.find((call) => call.name === "build_v3_close")?.args, { positionId, via: "ergopay" });
});

/* ---------------- the owner's Telegram chat (link.ts, optional) ---------------- */

/** A link directory as the install makes it: `events` and `control`, closed to everybody else. Removed after the run. */
const LINK_DIRS: string[] = [];
after(() => {
  for (const dir of LINK_DIRS) if (dir.startsWith(join(tmpdir(), "agent-link-test-"))) rmSync(dir, { recursive: true, force: true });
});
function linkDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-link-test-"));
  LINK_DIRS.push(dir);
  for (const name of ["events", "control"]) {
    mkdirSync(join(dir, name));
    chmodSync(join(dir, name), 0o770);
  }
  return dir;
}

const LIVE_NODE = { ERGODEX_AGENT_MODE: "live", ERGODEX_AGENT_SIGNER: "node", ERGO_NODE_URL: "http://node.example:9053", ERGO_NODE_API_KEY: "k" };
const SWAP_1 = { sell: "ERG", buy: SIGUSD, amount: "1000000000" };

/** The context of `context()` with the events an action tells caught in a list instead of files. */
function told(more: Record<string, string>, answers: Parameters<typeof context>[1], signedText?: string) {
  const made = context(more, answers, signedText);
  const events: EventBody[] = [];
  made.ctx.notify = (body) => void events.push(body);
  return { ...made, events };
}

test("link: ERGODEX_AGENT_LINK is an absolute directory, for any signer, and no part of the policy", () => {
  assert.equal(readConfig(env()).linkDir, undefined);
  assert.equal(readConfig(env({ ERGODEX_AGENT_LINK: "/srv/agent-link/" })).linkDir, "/srv/agent-link");
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_LINK: "relative/dir" })), /absolute path/);
  const state = mkdtempSync(join(tmpdir(), "agent-test-"));
  assert.equal(policyHash(readConfig(env({ ERGODEX_AGENT_STATE: state }))), policyHash(readConfig(env({ ERGODEX_AGENT_STATE: state, ERGODEX_AGENT_LINK: "/x" }))));
});

test("stop from Telegram: the stop file of the link stops at once, moves into the agent's own STOP, and only the agent's side takes it away", async () => {
  const dir = linkDir();
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({ ...LIVE_NODE, ERGODEX_AGENT_LINK: dir }, { build_swap: swapAnswer(f), submit_signed_tx: { txId: "d".repeat(64) } });
  assert.deepEqual(stopState(ctx.config), { stopped: false, by: null });
  const request = join(dir, "control", "STOP");
  writeFileSync(request, '{"v":1,"by":"telegram"}\n');
  assert.match((await run(ctx, "swap", SWAP_1)).text, /owner has stopped this agent \(emergency stop\).*resumes it at the terminal/);
  assert.equal(calls.remote.length, 0, "refused before anything was built");
  assert.equal(existsSync(request), false, "the request was taken");
  assert.match(readFileSync(stopFile(ctx.config), "utf8"), / telegram\n$/);
  assert.equal(statSync(stopFile(ctx.config)).mode & 0o777, 0o600);
  assert.deepEqual(stopState(ctx.config), { stopped: true, by: "telegram" });
  // Whatever happens on the other side afterwards, the stop stays: it lives where that side cannot write.
  rmSync(join(dir, "control"), { recursive: true });
  mkdirSync(join(dir, "control"));
  assert.equal(stopState(ctx.config).stopped, true);
  assert.equal(JSON.parse((await callTool(ctx, "agent_status", {})).content[0].text).stopped, true);
  // A new process (a restart) reads the same file.
  assert.deepEqual(stopState(readConfig(env({ ...LIVE_NODE, ERGODEX_AGENT_LINK: dir, ERGODEX_AGENT_STATE: ctx.config.stateDir }))), { stopped: true, by: "telegram" });
  rmSync(stopFile(ctx.config));
  assert.equal((await run(ctx, "swap", SWAP_1)).json.status, "sent");
});

test("stop: a stop channel that cannot be read is a stop; a stop made by hand is the terminal's", async () => {
  const dir = linkDir();
  const { ctx } = context({ ...LIVE_NODE, ERGODEX_AGENT_LINK: dir }, {});
  rmSync(join(dir, "control"), { recursive: true });
  assert.deepEqual(stopState(ctx.config), { stopped: true, by: "unreadable" });
  assert.match(stopRefusal(ctx.config) ?? "", /stop cannot be read/);
  assert.equal(existsSync(stopFile(ctx.config)), false, "nothing is latched for a directory that may come back");
  writeFileSync(join(dir, "control"), "a file, not a directory");
  assert.equal(stopState(ctx.config).by, "unreadable");
  rmSync(join(dir, "control"));
  mkdirSync(join(dir, "control"));
  assert.equal(stopState(ctx.config).stopped, false);
  writeFileSync(stopFile(ctx.config), "now");
  assert.deepEqual(stopState(ctx.config), { stopped: true, by: "terminal" });
  // Without a link directory only the own file counts.
  const plain = context(LIVE_NODE, {}).ctx;
  assert.equal(stopState(plain.config).stopped, false);
});

test("stop: one that arrives while the last checks run is read again right before the signature; the day is not counted", async () => {
  const dir = linkDir();
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, calls } = context({ ...LIVE_NODE, ERGODEX_AGENT_LINK: dir }, { build_swap: swapAnswer(f), submit_signed_tx: { txId: "d".repeat(64) } });
  // The signer's own last checks ask the network; the owner's stop lands meanwhile.
  ctx.prepare = async () => void writeFileSync(join(dir, "control", "STOP"), "x");
  const answer = await run(ctx, "swap", SWAP_1);
  assert.equal(answer.isError, true);
  assert.match(answer.text, /nothing was signed: the owner has stopped this agent/);
  assert.equal(calls.signed.length, 0);
  assert.equal(ctx.ledger.spent().count, 0);
  assert.equal(calls.remote.some((call) => call.name === "submit_signed_tx"), false);
});

test("told: a refusal by a limit names what was asked, the reason in its own words and what is left of the day", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, events, calls } = told({ ...LIVE_NODE, ERGODEX_AGENT_MAX_ERG_PER_TX: "0.2", ERGODEX_AGENT_MAX_ERG_PER_DAY: "5", ERGODEX_AGENT_MAX_TX_PER_DAY: "20" }, { build_swap: swapAnswer(f) });
  ctx.ledger.reserve("swap", 400_000_000n);
  const answer = await run(ctx, "swap", { ...SWAP_1, slippageBps: 50, junk: { deep: true }, minOutRaw: "x".repeat(500) });
  assert.equal(answer.isError, true);
  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(event.type === "action");
  assert.equal(event.outcome, "refused");
  assert.equal(event.tool, "swap");
  assert.match(event.reason ?? "", /1 ERG out of the wallet before fees; the owner's limit is 0\.2 ERG per transaction/);
  // What was asked: the schema's own names, short values; nothing else of what the model sent.
  assert.deepEqual(event.asked, { sell: "ERG", buy: SIGUSD, amount: "1000000000", slippageBps: 50, minOutRaw: "x".repeat(80) });
  assert.deepEqual(event.limits, { perTx: "200000000", perDay: "5000000000", txPerDay: 20 });
  assert.deepEqual(event.day, { erg: "400000000", tx: 1 });
  assert.deepEqual(event.txs, []);
  assert.equal(calls.signed.length, 0);
});

test("told: a dry run says what it would move; a live swap says what was signed and sent, and the day already counts it", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const dry = told({}, { build_swap: swapAnswer(f) });
  assert.equal((await run(dry.ctx, "swap", SWAP_1)).json.status, "dry-run");
  const first = dry.events[0];
  assert.ok(first.type === "action");
  assert.equal(first.outcome, "dry-run");
  assert.equal(first.mode, "dry-run");
  assert.deepEqual(first.gives, [{ asset: "ERG", raw: "1001000000", decimals: 9 }]);
  assert.equal(first.gets?.[0].asset, SIGUSD);
  assert.equal(first.valueErg, "1001000000");
  assert.deepEqual(first.day, { erg: "0", tx: 0 });

  const txId = "d".repeat(64);
  const live = told(LIVE_NODE, { build_swap: swapAnswer(f), submit_signed_tx: { txId }, get_tx_status: { status: "pending" } });
  assert.equal((await run(live.ctx, "swap", SWAP_1)).json.txId, txId);
  const sent = live.events[0];
  assert.ok(sent.type === "action");
  assert.equal(sent.outcome, "sent");
  assert.deepEqual(sent.txs.map((tx) => [tx.txId, tx.sent, tx.via, tx.kind, tx.valueErg]), [[txId, true, "ergodex", "swap", "1001000000"]]);
  assert.deepEqual(sent.txs[0].gives, [{ asset: "ERG", raw: "1001000000", decimals: 9 }]);
  assert.deepEqual(sent.day, { erg: "1001000000", tx: 1 });
  assert.equal(sent.gives, undefined, "the signed transaction's own rows say it");
});

test("told: signed but not relayed, a remote that cannot build, an ErgoPay link; reading tools tell nothing", async () => {
  const f = fixture("ERG to SigUSD 1 ERG");
  const unsent = told(LIVE_NODE, { build_swap: swapAnswer(f) }, JSON.stringify({ id: "e".repeat(64), inputs: f.unsigned.inputs.map((box) => ({ boxId: box.boxId })), outputs: f.unsigned.outputs }));
  const failed = await run(unsent.ctx, "swap", SWAP_1);
  assert.match(failed.text, /signed but not sent/);
  const event = unsent.events[0];
  assert.ok(event.type === "action");
  assert.equal(event.outcome, "unsent");
  assert.deepEqual(event.txs.map((tx) => [tx.txId, tx.sent]), [["e".repeat(64), false]]);
  assert.equal(event.day?.tx, 1, "the day counts what was signed");

  const none = told({}, {});
  await run(none.ctx, "swap", SWAP_1);
  assert.ok(none.events[0].type === "action" && none.events[0].outcome === "rejected" && /no route/.test(none.events[0].reason ?? ""));

  const pay = told({ ERGODEX_AGENT_ERGOPAY: "yes" }, { build_swap: { ergopay: { url: "ergopay://x" } } });
  await run(pay.ctx, "swap", { ...SWAP_1, ergopay: true });
  assert.ok(pay.events[0].type === "action" && pay.events[0].outcome === "ergopay" && pay.events[0].asked.ergopay === true);

  const reads = told({}, { get_quote: { amountOutRaw: "1" } });
  await run(reads.ctx, "agent_status", {});
  await run(reads.ctx, "get_quote", { sell: "ERG", buy: SIGUSD, amount: "1" });
  assert.deepEqual(reads.events, []);
  // A notifier that throws changes no answer.
  reads.ctx.notify = () => {
    throw new Error("the link is broken");
  };
  assert.match((await run(reads.ctx, "swap", { sell: "ERG", buy: UNLISTED, amount: "1" })).text, /not on the owner's allowlist/);
});

test("events: one whole file each, readable by the reader's group only through the closed directory; a full or open directory drops, never throws", () => {
  const dir = linkDir();
  const config = readConfig(env({ ERGODEX_AGENT_LINK: dir }));
  const logs: Record<string, unknown>[] = [];
  const options = { log: (line: Record<string, unknown>) => void logs.push(line), now: () => 1_800_000_000_000, redact: (text: string) => text.replace("hunter2hunter2", "<redacted>") };
  assert.equal(emitEvent(config, { type: "state", stopped: false, by: null, mode: "dry-run", start: true }, options), true);
  assert.equal(emitEvent(config, { type: "action", mode: "live", tool: "swap", asked: { sell: "hunter2hunter2" }, outcome: "refused", reason: "said hunter2hunter2", txs: [], limits: { perTx: "1", perDay: "1", txPerDay: 1 }, day: null }, options), true);
  const names = readdirSync(join(dir, "events")).sort();
  assert.equal(names.length, 2);
  for (const name of names) assert.match(name, /^001800000000000-\d+-\d{4}\.json$/);
  assert.equal(statSync(join(dir, "events", names[0])).mode & 0o777, 0o644);
  const second = JSON.parse(readFileSync(join(dir, "events", names[1]), "utf8"));
  assert.equal(second.v, 1);
  assert.equal(second.wallet, OWNER);
  assert.equal(second.id, names[1].replace(".json", ""));
  assert.equal(second.at, "2027-01-15T08:00:00.000Z");
  assert.deepEqual([second.asked.sell, second.reason], ["<redacted>", "said <redacted>"]);
  // Full: counted, and the next one that fits says how many were lost.
  for (let i = names.length; i < LINK.spoolMax; i += 1) writeFileSync(join(dir, "events", `${String(i).padStart(15, "0")}-1-0000.json`), "{}");
  assert.equal(emitEvent(config, { type: "unlink" }, options), false);
  assert.equal(emitEvent(config, { type: "unlink" }, options), false);
  assert.equal(logs.at(-1)?.type, "agent_link_full");
  rmSync(join(dir, "events", names[0]));
  assert.equal(emitEvent(config, { type: "unlink" }, options), true);
  const last = readdirSync(join(dir, "events")).filter((name) => name.startsWith("0018")).sort().at(-1) as string;
  assert.equal(JSON.parse(readFileSync(join(dir, "events", last), "utf8")).dropped, 2);
  // A directory other users can enter is not written to; no directory, no link: false, no throw.
  chmodSync(join(dir, "events"), 0o775);
  assert.equal(emitEvent(config, { type: "unlink" }, options), false);
  assert.match(String(logs.at(-1)?.error), /open to other users/);
  assert.equal(emitEvent(readConfig(env({ ERGODEX_AGENT_LINK: join(dir, "missing") })), { type: "unlink" }, options), false);
  assert.equal(emitEvent(readConfig(env()), { type: "unlink" }, options), false);
  assert.equal(readdirSync(join(dir, "events")).some((name) => name.startsWith(".")), false, "no half-written file is left");
});

test("watch: the agent says when it starts and whenever the stop goes on or off, whoever set it", () => {
  const dir = linkDir();
  const config = readConfig(env({ ERGODEX_AGENT_LINK: dir }));
  const events: EventBody[] = [];
  const watch = watchStop(config, (body) => void events.push(body), 3_600_000);
  try {
    assert.deepEqual(events, [{ type: "state", stopped: false, by: null, mode: "dry-run", start: true }]);
    watch.check();
    assert.equal(events.length, 1, "nothing new, nothing said");
    writeFileSync(join(dir, "control", "STOP"), "x");
    watch.check();
    assert.deepEqual(events.at(-1), { type: "state", stopped: true, by: "telegram", mode: "dry-run", start: false });
    assert.equal(existsSync(join(dir, "control", "STOP")), false);
    rmSync(stopFile(config));
    watch.check();
    assert.deepEqual(events.at(-1), { type: "state", stopped: false, by: null, mode: "dry-run", start: false });
    writeFileSync(stopFile(config), "now terminal");
    watch.check();
    const last = events.at(-1);
    assert.equal(last?.type === "state" && last.by, "terminal");
    assert.equal(events.length, 4);
  } finally {
    watch.end();
  }
});

test("link code: ten unambiguous characters shown once; only its hash, bound to the wallet, leaves the process", () => {
  const dir = linkDir();
  const config = readConfig(env({ ERGODEX_AGENT_LINK: dir }));
  const { code, offer } = createOffer(config, 1_800_000_000_000);
  assert.match(code, new RegExp(`^[${CODE_ALPHABET}]{10}$`));
  assert.doesNotMatch(CODE_ALPHABET, /[IO01]/);
  const file = readFileSync(linkPaths(dir).offer, "utf8");
  assert.equal(file.includes(code), false);
  assert.deepEqual(JSON.parse(file), { v: 1, id: offer.id, wallet: OWNER, hash: codeHash(OWNER, code), expiresAt: 1_800_000_000_000 + LINK.offerMs, stopped: false, via: "terminal" });
  writeFileSync(stopFile(config), "now");
  assert.equal(createOffer(config).offer.stopped, true, "a chat linked to a stopped agent starts with the truth");
  rmSync(stopFile(config));
  assert.notEqual(codeHash(OWNER, code), codeHash(p2pk(`0008cd03${"5e".repeat(32)}`), code), "a code is for one wallet");
  assert.notEqual(createOffer(config).code, code);
  // The answer names the offer that was taken and the chat by four digits.
  assert.equal(offerTaken(config, offer.id), null);
  writeFileSync(linkPaths(dir).bound, JSON.stringify({ v: 1, offer: offer.id, chat: "4242", at: "2027-01-15T08:00:05.000Z" }));
  assert.deepEqual(offerTaken(config, offer.id), { chat: "4242", at: "2027-01-15T08:00:05.000Z" });
  assert.equal(offerTaken(config, "another"), null);
  assert.throws(() => createOffer(readConfig(env())), /ERGODEX_AGENT_LINK/);
});

test("link_telegram: a one-tap link for the owner, the same one-time code as the terminal's, marked as the tool's; no limit used, nothing told, no password", async () => {
  const dir = linkDir();
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx, events, calls } = told({ ...LIVE_NODE, ERGODEX_AGENT_LINK: dir, ERGODEX_AGENT_MAX_TX_PER_DAY: "1" }, { build_swap: swapAnswer(f), submit_signed_tx: { txId: "d".repeat(64) } });
  // In the tool list, plainly, and not as a tool that only reads.
  const listed = ((await listTools(ctx)) as { name: string; description: string; inputSchema: { properties: object }; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[]).find((tool) => tool.name === "link_telegram")!;
  assert.match(listed.description, /one-time link for the wallet's owner/);
  assert.match(listed.description, /moves no funds, uses none of the limits/);
  assert.deepEqual(listed.inputSchema.properties, {});
  assert.deepEqual([listed.annotations.readOnlyHint, listed.annotations.destructiveHint], [false, false]);
  const status = ((await listTools(ctx)) as { name: string; annotations: { readOnlyHint: boolean } }[]).find((tool) => tool.name === "agent_status")!;
  assert.equal(status.annotations.readOnlyHint, true);

  const answer = await run(ctx, "link_telegram", {});
  assert.equal(answer.isError, false, answer.text);
  const start = /^https:\/\/t\.me\/ergodex_app\?start=(agent-([A-HJ-NP-Z2-9]{10}))$/.exec(answer.json.link);
  assert.ok(start, answer.json.link);
  // Telegram's rule for a start parameter: [A-Za-z0-9_-], 64 characters at most.
  assert.match(start[1], /^[A-Za-z0-9_-]{1,64}$/);
  const code = start[2];
  assert.equal(answer.json.code, `${code.slice(0, 5)}-${code.slice(5)}`);
  assert.equal(answer.json.byHand, `/agent ${answer.json.code}`);
  assert.deepEqual([answer.json.bot, answer.json.expiresInMinutes], ["@ergodex_app", 10]);
  assert.match(answer.json.note, /works once/);
  const offer = JSON.parse(readFileSync(linkPaths(dir).offer, "utf8"));
  assert.equal(offer.hash, codeHash(OWNER, code));
  assert.deepEqual([offer.v, offer.wallet, offer.via, offer.stopped], [1, OWNER, "mcp", false]);
  assert.ok(offer.expiresAt > Date.now() + LINK.offerMs - 5_000 && offer.expiresAt <= Date.now() + LINK.offerMs);
  assert.equal(readFileSync(linkPaths(dir).offer, "utf8").includes(code), false, "only the hash leaves the process");
  // A second call is a new code; the first no longer has an offer.
  const again = await run(ctx, "link_telegram", {});
  assert.notEqual(again.json.link, answer.json.link);
  assert.notEqual(JSON.parse(readFileSync(linkPaths(dir).offer, "utf8")).hash, offer.hash);
  // Not an action: the owner's chat is told nothing, the day counts nothing, nothing was built or signed.
  assert.deepEqual(events, []);
  assert.deepEqual(ctx.ledger.spent(), { erg: 0n, count: 0 });
  assert.equal(calls.remote.length + calls.signed.length, 0);
  assert.equal((await run(ctx, "swap", SWAP_1)).json.status, "sent", "the one transaction of the day is still there");
  // A stopped agent can still be linked (the owner wants its messages and its state), and the offer says it is stopped.
  writeFileSync(stopFile(ctx.config), "now");
  const stopped = await run(ctx, "link_telegram", {});
  assert.equal(stopped.isError, false);
  assert.equal(JSON.parse(readFileSync(linkPaths(dir).offer, "utf8")).stopped, true);
  // The tool resumes nothing.
  assert.equal(stopState(ctx.config).stopped, true);
});

test("link_telegram: off by default: not offered and refused in plain words without a link directory, or when it cannot be written; the Telegram name comes from the environment", async () => {
  const none = context({}, {}).ctx;
  // Off unless the owner set the link up: the tool is not in the list and the instructions do not name it.
  assert.equal(((await listTools(none)) as { name: string }[]).some((tool) => tool.name === "link_telegram"), false);
  const hello = (await handleMessage(none, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as { result: { instructions: string } };
  assert.doesNotMatch(hello.result.instructions, /link_telegram/);
  const refused = await run(none, "link_telegram", {});
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Telegram is not set up for this agent wallet.*No link was made\./);
  const dir = linkDir();
  const { ctx } = context({ ERGODEX_AGENT_LINK: dir, ERGODEX_AGENT_TELEGRAM_BOT: "@my_test_bot" }, {});
  assert.match((await run(ctx, "link_telegram", {})).json.link, /^https:\/\/t\.me\/my_test_bot\?start=agent-[A-Z2-9]{10}$/);
  const linkedHello = (await handleMessage(ctx, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as { result: { instructions: string } };
  assert.match(linkedHello.result.instructions, /link_telegram gives the owner a one-tap link/);
  chmodSync(join(dir, "events"), 0o777);
  const open = await run(ctx, "link_telegram", {});
  assert.equal(open.isError, true);
  assert.match(open.text, /cannot be written on the server right now\. No link was made/);
  assert.doesNotMatch(open.text, new RegExp(dir), "the server's paths are not the model's business");
  assert.equal(readConfig(env()).telegramBot, "ergodex_app");
  assert.throws(() => readConfig(env({ ERGODEX_AGENT_TELEGRAM_BOT: "t.me/x?start=" })), /ERGODEX_AGENT_TELEGRAM_BOT/);
});

/* ---------------- stop_order: the owner's slippage cap, and the stop read on its own quote ---------------- */

const STOP_CRUX = "00b42b41cb438c41d0139aa8432eb5eeb70d5a02d3df891f880d5fe08670c365";
const STOP_RSN = "8b08cdd5449a9592a9e79711d7d79249d7a03c535d17efaee83e216e80a44c4b";
type RatioText = { num: string; den: string };

/**
 * What the remote build_stop_order answers for a stop fixture: the quote in raw taken per given, as the
 * order holds it (floor < stop < market < take profit both ways). Both fixtures were built with 500 bps.
 */
function stopAnswer(f: Fixture, terms: { stop: RatioText; floor: RatioText; market: RatioText | null; tp?: RatioText | null; slippageBps?: number }) {
  return {
    kind: "stop",
    orderId: f.unsigned.inputs[0].boxId,
    quote: { assetIn: f.shown.assetIn, assetOut: f.shown.assetIn === ERG_ID ? STOP_RSN : ERG_ID, amountInRaw: f.shown.amountIn, confirmBlocks: 3, slippageBps: terms.slippageBps ?? 500, market: terms.market, stop: terms.stop, floor: terms.floor, tp: terms.tp ?? null, stopPrice: "shown", floorPrice: "shown", tpPrice: null },
    unsigned: f.unsigned,
  };
}
/** Stop: sell 400 CRUX, stop 1164.41 CRUX per ERG (10000000 / 116441 nanoERG per raw CRUX), floor 5 % under it. */
const CRUX_STOP = { stop: { num: "10000000", den: "116441" }, floor: { num: "9500000", den: "116441" }, market: { num: "11000000", den: "116441" } };
const CRUX_ARGS = { sell: STOP_CRUX, buy: "ERG", amount: "4000000", stop: "1164.41", expiryBlocks: 5040 };
/** OCO: buy RSN with 4 ERG, stop 24.4164 and take profit 32.2296 RSN per ERG. */
const RSN_OCO = { stop: { num: "61041", den: "2500000000" }, floor: { num: "1159779", den: "50000000000" }, market: { num: "70000", den: "2500000000" }, tp: { num: "40287", den: "1250000000" } };
const RSN_ARGS = { sell: "ERG", buy: STOP_RSN, amount: "4000000000", stop: "24.4164", takeProfit: "32.2296", expiryBlocks: 5040 };
/** 400 CRUX are worth 3 ERG here: inside the tests' 5 ERG a transaction. */
const CRUX_WORTH = { get_quote: { amountOutRaw: "3000000000" } };

test("stop_order: the room under the stop is the owner's slippage cap, never more; with the default cap of 100 bps no stop is placed", async () => {
  const f = fixture("Stop: sell 400 CRUX");
  // The owner allows 500 bps: the stop's default room is asked for by number, never left to the endpoint.
  const open = context({ ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "500" }, { ...CRUX_WORTH, build_stop_order: stopAnswer(f, CRUX_STOP) });
  const placed = await run(open.ctx, "stop_order", CRUX_ARGS);
  assert.equal(placed.isError, false, placed.text);
  assert.equal(placed.json.status, "dry-run");
  assert.equal(placed.json.slippageBps, 500);
  assert.equal(open.calls.remote.find((call) => call.name === "build_stop_order")?.args.slippageBps, 500);
  // More room than the owner allows is refused before anything is built.
  for (const slippageBps of [1000, 2000, 5000]) {
    const over = context({ ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "500" }, { ...CRUX_WORTH, build_stop_order: stopAnswer(f, CRUX_STOP) });
    const refused = await run(over.ctx, "stop_order", { ...CRUX_ARGS, slippageBps });
    assert.equal(refused.isError, true);
    assert.match(refused.text, new RegExp(`slippage ${slippageBps} bps is over the owner's cap of 500 bps`));
    assert.equal(over.calls.remote.length, 0);
  }
  // The default cap (100 bps) is under the endpoint's smallest step: a stop needs the owner's word.
  const tight = context({}, { ...CRUX_WORTH, build_stop_order: stopAnswer(f, CRUX_STOP) });
  const none = await run(tight.ctx, "stop_order", CRUX_ARGS);
  assert.equal(none.isError, true);
  assert.match(none.text, /a stop needs room of at least 200 bps under its stop price; the owner's slippage cap is 100 bps/);
  assert.equal(tight.calls.remote.length, 0);
  // Between two steps the largest one under the cap is asked for: 200 with a cap of 300.
  const low = context({ ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "300" }, { ...CRUX_WORTH, build_stop_order: stopAnswer(f, CRUX_STOP) });
  const mismatch = await run(low.ctx, "stop_order", CRUX_ARGS);
  assert.equal(low.calls.remote.find((call) => call.name === "build_stop_order")?.args.slippageBps, 200);
  // ...and a quote made with another room than the one asked for (this build's 500) is not signed.
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.text, /nothing was signed: the stop's quote is not for this request/);
});

test("stop_order: a stop that would wait for more than a few confirmed blocks never fires, and is not signed", async () => {
  for (const confirmBlocks of [0, 11, 100_000]) {
    const answer = stopAnswer(fixture("Stop: sell 400 CRUX"), CRUX_STOP);
    answer.quote.confirmBlocks = confirmBlocks;
    const refused = await run(context({ ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "500" }, { ...CRUX_WORTH, build_stop_order: answer }).ctx, "stop_order", CRUX_ARGS);
    assert.match(refused.text, new RegExp(`the stop would wait for ${confirmBlocks} confirmed blocks, not 1 to 10`));
  }
});

test("smart_order: the guarantee stays within the slippage asked for and the order within a day", async () => {
  const offer = { minOutRaw: "99500", amountOutRaw: "100000", expiryBlocks: 30 };
  const answer = async (more: Partial<typeof offer>) => (await run(context({}, { build_smart_order: { offer: { ...offer, ...more }, order: { sell: ERG_ID, buy: SIGUSD, amountRaw: "1000000000" }, unsigned: { inputs: [], outputs: [] } } }).ctx, "smart_order", { sell: "ERG", buy: SIGUSD, amount: "1000000000", slippageBps: 50 })).text;
  assert.match(await answer({ minOutRaw: "99498" }), /the guaranteed minimum is further under the offer than the slippage asked for/);
  assert.match(await answer({ expiryBlocks: 721 }), /the order would stand for 721 blocks, over 720/);
  assert.doesNotMatch(await answer({}), /guaranteed minimum|would stand/);
});

test("stop_order: the stop is the price asked, the floor is the stop less the slippage, and both are on the right side of the quote's market", async () => {
  const f = fixture("Stop: sell 400 CRUX");
  const open = { ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "500" };
  const refusal = async (terms: Parameters<typeof stopAnswer>[1], args: Record<string, unknown> = CRUX_ARGS) => {
    const answer = await run(context(open, { ...CRUX_WORTH, build_stop_order: stopAnswer(f, terms) }).ctx, "stop_order", args);
    assert.equal(answer.isError, true, "it was not refused");
    return answer.text;
  };
  // A floor further under the stop than the room asked for: the order would sell for less than the owner allowed.
  assert.match(await refusal({ ...CRUX_STOP, floor: { num: "9000000", den: "116441" } }), /nothing was signed: the floor is not the stop less 500 bps/);
  assert.match(await refusal({ ...CRUX_STOP, floor: { num: "1", den: "116441" } }), /the floor is not the stop less 500 bps/);
  // The stop of the quote is not the one the agent asked for.
  assert.match(await refusal(CRUX_STOP, { ...CRUX_ARGS, stop: "1200" }), /nothing was signed: the stop of the quote is not the price asked/);
  // A stop the market has already crossed would trigger at once: floor < stop < market, raw taken per given.
  assert.match(await refusal({ ...CRUX_STOP, market: { num: "9900000", den: "116441" } }), /nothing was signed: the stop is not below the market/);
  assert.match(await refusal({ ...CRUX_STOP, market: CRUX_STOP.stop }), /the stop is not below the market/);
  assert.match(await refusal({ ...CRUX_STOP, market: null }), /nothing was signed: the quote names no market price to compare the stop with/);
  assert.match(await refusal({ ...CRUX_STOP, market: { num: "0", den: "1" } }), /names no market price/);
  // The same quote, unchanged, passes; an equal ratio written another way is the same price.
  const same = await run(context(open, { ...CRUX_WORTH, build_stop_order: stopAnswer(f, { ...CRUX_STOP, market: { num: "22000000", den: "232882" } }) }).ctx, "stop_order", { ...CRUX_ARGS, slippageBps: 500 });
  assert.equal(same.isError, false, same.text);

  // An OCO selling ERG: the take profit is the price asked and stands above the market.
  const oco = fixture("OCO: buy RSN with 4 ERG");
  const ok = await run(context(open, { build_stop_order: stopAnswer(oco, RSN_OCO) }).ctx, "stop_order", RSN_ARGS);
  assert.equal(ok.isError, false, ok.text);
  const ocoRefusal = async (terms: Parameters<typeof stopAnswer>[1], args: Record<string, unknown> = RSN_ARGS) => (await run(context(open, { build_stop_order: stopAnswer(oco, terms) }).ctx, "stop_order", args)).text;
  assert.match(await ocoRefusal({ ...RSN_OCO, market: { num: "81000", den: "2500000000" } }), /nothing was signed: the take profit is not above the market/);
  assert.match(await ocoRefusal(RSN_OCO, { ...RSN_ARGS, takeProfit: "40" }), /nothing was signed: the take profit of the quote is not the price asked/);
  assert.match(await ocoRefusal({ ...RSN_OCO, market: { num: "61000", den: "2500000000" } }), /the stop is not below the market/);
});

/* ---------------- protected_buy: the swap and its stop in one transaction ---------------- */

/** A live build of the endpoint (2 ERG into RSN with an OCO), its wallet replaced by the synthetic one. */
const BUY: { args: Record<string, unknown>; built: any } = JSON.parse(readFileSync(fixturePath("protected-buy.json"), "utf8"));
BUY.built.unsigned = atMinFee(BUY.built.unsigned, WALLET_TREE);
const BUY_OPEN = { ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "500" };
const protectedBuy = async (change: (built: any) => void = () => {}, more: Record<string, string> = {}, args: Record<string, unknown> = {}) => {
  const built = structuredClone(BUY.built);
  change(built);
  const c = context({ ...BUY_OPEN, ...more }, { build_protected_buy: built });
  return { ...(await run(c.ctx, "protected_buy", { ...BUY.args, ...args })), calls: c.calls };
};

test("protected_buy: a live build passes every check in dry run; the prices with endless decimals are rounded once, for the request and the check alike", async () => {
  const ok = await protectedBuy();
  assert.equal(ok.isError, false, ok.text);
  assert.equal(ok.json.status, "dry-run");
  assert.equal(ok.json.priceCheck[0].deviationBps, 0);
  assert.equal(ok.json.preview.walletGets.length, 0, "what is bought stands in the order");
  assert.deepEqual(ok.json.preview.walletGives.map((row: any) => row.asset), ["ERG"]);
  assert.equal(ok.calls.signed.length, 0);
  const asked = ok.calls.remote.find((call) => call.name === "build_protected_buy")?.args as Record<string, string>;
  assert.ok(String(BUY.args.stop).length > 14 && asked.stop.replace(".", "").length <= 9, asked.stop);
  assert.equal(asked.stopSlippageBps, 500);
});

test("protected_buy: a build that is not the one asked for is never signed", async () => {
  const RSN_ID = String(BUY.args.buy);
  const orderOf = (b: any) => b.unsigned.outputs.find((box: TxBox) => box.ergoTree.startsWith("10020e24"));
  const changeOf = (b: any) => b.unsigned.outputs.find((box: TxBox) => box.ergoTree === WALLET_TREE);
  const cases: [string, (b: any) => void, RegExp][] = [
    ["the order is a stranger's", (b) => { orderOf(b).ergoTree = orderOf(b).ergoTree.split("5e".repeat(32)).join("6f".repeat(32)); }, /places no order/],
    ["the payout goes elsewhere", (b) => { orderOf(b).additionalRegisters.R7 = orderOf(b).additionalRegisters.R7.replace("5e".repeat(32), "6f".repeat(32)); }, /payout goes to another address/],
    ["no order at all", (b) => { b.unsigned.outputs = b.unsigned.outputs.filter((box: TxBox) => box !== orderOf(b)); }, /places no order/],
    ["the order holds less than the swap buys", (b) => { orderOf(b).assets[1].amount = String(BigInt(orderOf(b).assets[1].amount) - 1n); }, /another amount/],
    ["a stranger is paid out of the change", (b) => { changeOf(b).value = String(BigInt(changeOf(b).value) - 1_000_000_000n); b.unsigned.outputs.push({ value: "1000000000", ergoTree: `0008cd02${"6f".repeat(32)}`, creationHeight: 1, assets: [] }); }, /more ERG|neither the wallet nor a venue/],
    ["the quote's output is under the pool's", (b) => { const out = "70000"; b.quote.amountOutRaw = out; b.quote.legs[0].amountOutRaw = out; b.protect.amountInRaw = out; orderOf(b).assets[1].amount = out; }, /over the owner's cap of 500 bps/],
    ["the legs do not add up", (b) => { b.quote.legs[0].amountOutRaw = "1"; }, /do not add up/],
    ["the stop is another price", (b) => { b.protect.stop.den = String(BigInt(b.protect.stop.den) + 1n); }, /stop of the quote is not the price asked/],
    ["the floor is lower", (b) => { b.protect.floor = { num: "1", den: "1" }; }, /floor is not the stop less 500 bps/],
    ["the take profit is dropped", (b) => { b.protect.tp = null; }, /not for this request/],
    ["the stop is for another amount", (b) => { b.protect.amountInRaw = "1"; }, /not for this request/],
    ["another token is bought", (b) => { b.quote.assetOut = SIGUSD; }, /quote is not for this request/],
  ];
  for (const [label, change, reason] of cases) {
    const answer = await protectedBuy(change);
    assert.equal(answer.isError, true, label);
    assert.match(answer.text, reason, label);
    assert.match(answer.text, /nothing was signed/, label);
  }
  assert.match((await protectedBuy(() => {}, {}, { minOutRaw: "99999999" })).text, /it now buys \d+, under your floor 99999999/);
  assert.match((await protectedBuy(() => {}, {}, { stop: "50" })).text, /stop of the quote is not the price asked/);
  assert.match((await protectedBuy(() => {}, {}, { buy: "ERG", sell: "ERG" })).text, /one side must be ERG/);
  assert.equal(RSN_ID.length, 64);
});

test("protected_buy: needs the owner's word for swaps and for stops, and stays inside the limits", async () => {
  for (const actions of ["swap", "stop"]) {
    const answer = await protectedBuy(() => {}, { ERGODEX_AGENT_ACTIONS: actions });
    assert.match(answer.text, /the owner does not allow this action/, actions);
    assert.equal(answer.calls.remote.length, 0);
  }
  assert.match((await protectedBuy(() => {}, { ERGODEX_AGENT_MAX_ERG_PER_TX: "1" })).text, /the owner's limit is 1 ERG per transaction/);
  assert.match((await protectedBuy(() => {}, { ERGODEX_AGENT_MAX_SLIPPAGE_BPS: "100" })).text, /a stop needs room of at least 200 bps/);
});

/* ---------------- No local path goes back to the model ---------------- */

test("paths: an error that names a file of this machine reaches the model without the path", async () => {
  assert.equal(withoutPaths("the password file is readable by others (mode 644); run chmod 600 /etc/agent/wallet-password"), "the password file is readable by others (mode 644); run chmod 600 <path>");
  assert.equal(withoutPaths("EEXIST: file already exists, mkdir '/var/lib/agent/state/unsigned'"), "EEXIST: file already exists, mkdir '<path>'");
  assert.equal(withoutPaths("the keystore not found: ~/.agent/wallet/keystore.json"), "the keystore not found: <path>");
  assert.equal(withoutPaths("open ./relative/dir/file.json and ../up/one/file"), "open <path> and <path>");
  // What is not a local path stays: addresses of the network, pairs, fractions, a tool's own words.
  for (const text of ["the endpoint https://mcp.example.org/v1/mcp did not answer JSON (HTTP 502)", "quote: no route for ERG/SigUSD", "price 1/2 of 3/4", "ergopay://host/x/y", "stop / OCO", "retry after 60 s", "http://127.0.0.1:8080/mcp"]) assert.equal(withoutPaths(text), text);

  // Live without a signer, and the place for the unsigned file is taken: the fs error names its path.
  const f = fixture("ERG to SigUSD 1 ERG");
  const { ctx } = context({ ERGODEX_AGENT_MODE: "live" }, { build_swap: swapAnswer(f) });
  writeFileSync(join(ctx.config.stateDir, "unsigned"), "in the way");
  const failed = await run(ctx, "swap", SWAP_1);
  assert.equal(failed.isError, true);
  assert.match(failed.text, /^failed: /);
  assert.equal(failed.text.includes(ctx.config.stateDir), false, failed.text);
  assert.doesNotMatch(failed.text, /\/tmp\/|agent-test-/);
  // The same through JSON-RPC, where an error outside a tool call is answered.
  const rpc = (await handleMessage({ ...ctx, remote: { tools: async () => { throw new Error(`ENOENT: no such file or directory, open '${ctx.config.stateDir}/x.json'`); }, call: ctx.remote.call } }, { jsonrpc: "2.0", id: 7, method: "tools/list" })) as { error: { message: string } };
  assert.equal(rpc.error.message.includes(ctx.config.stateDir), false, rpc.error.message);
});

test("dca_plan with conditions: signed only when the order carries exactly the conditions asked for", async () => {
  const zz = (n: bigint) => n << 1n;
  const vlq = (n: bigint): string => (n < 128n ? n.toString(16).padStart(2, "0") : (Number(n & 127n) | 128).toString(16).padStart(2, "0") + vlq(n >> 7n));
  const hex = (longs: bigint[]) => `11${vlq(BigInt(longs.length))}${longs.map((v) => vlq(zz(v))).join("")}`;
  const conditions = [
    { indicator: "rsi", timeframe: "1D", period: 14, op: "<", value: 25 },
    { indicator: "price", timeframe: "1W", op: ">", than: { indicator: "sma", timeframe: "1W", period: 100 } },
  ];
  const attempt = async (change: (longs: bigint[]) => void, more: Record<string, unknown> = {}) => {
    const f = fixture("DCA: 10 ERG to SigUSD x 5");
    const box = f.unsigned.outputs[0];
    const [num, den, expiry] = collLongs(box.additionalRegisters?.R4) as bigint[];
    const old = collLongs(box.additionalRegisters?.R9) as bigint[];
    const [interval, parts] = [Number(old[2]), Number(old[3])];
    const longs = [3n, BigInt(box.creationHeight as number), old[2], old[3], 10_000_000_000n, 0n, 2n, 0n, 1n, 3n, 14n, 0n, 25n, 0n, 1n, 0n, 4n, 0n, 3n, 4n, 100n];
    change(longs);
    (box.additionalRegisters as Record<string, string>).R9 = hex(longs);
    const built = { quote: { assetIn: ERG_ID, assetOut: SIGUSD, amountInRaw: "10000000000", parts, intervalBlocks: interval, priceNum: num.toString(), priceDenom: den.toString(), partOutRaw: ((num * 12_500n) / 10_000n).toString(), feeRaw: "12500000" }, unsigned: f.unsigned, orderId: f.unsigned.inputs[0].boxId };
    const made = context({ ERGODEX_AGENT_MAX_ERG_PER_TX: "20", ERGODEX_AGENT_MAX_ERG_PER_DAY: "20" }, { build_dca_plan: built });
    const waitBlocks = Number(expiry) - (box.creationHeight as number);
    return { made, answer: await run(made.ctx, "dca_plan", { sell: "ERG", buy: SIGUSD, amount: "10000000000", parts, intervalBlocks: interval, conditions, waitBlocks, ...more }) };
  };
  const ok = await attempt(() => {});
  assert.equal(ok.answer.isError, false, ok.answer.text);
  assert.deepEqual((ok.made.calls.remote[0].args as any).conditions, conditions);
  assert.equal((ok.made.calls.remote[0].args as any).priceOf, "bought");
  // Another level, another side, another average, a plan by time under the same words: none is signed.
  for (const change of [(l: bigint[]) => { l[12] = 90n; }, (l: bigint[]) => { l[7] = 1n; }, (l: bigint[]) => { l[20] = 10n; }, (l: bigint[]) => { l[5] = 1n; }, (l: bigint[]) => { l.splice(0, l.length, 1n, l[1], l[2], l[3], l[4]); }]) {
    assert.match((await attempt(change)).answer.text, /nothing was signed.*other conditions|other conditions/s);
  }
  assert.match((await attempt(() => {}, { waitBlocks: 262_800 })).answer.text, /another expiry/);
  // What is not the grammar never reaches the remote.
  const odd = await attempt(() => {}, { conditions: [{ indicator: "macd", timeframe: "1D", op: ">", value: 1 }] });
  assert.equal(odd.answer.isError, true);
  assert.equal(odd.made.calls.remote.length, 0);
  assert.match((await attempt(() => {}, { conditions: undefined })).answer.text, /go with conditions/);
});
