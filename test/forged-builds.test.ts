/**
 * What the wallet does when the endpoint itself is hostile: builds whose legs are priced right while
 * the money goes elsewhere. The real key signer over a fake remote; nothing leaves the process.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after } from "node:test";
import { boxIdOf, ERG_ID, type TxBox } from "../src/shared/sign-check-model.ts";
import { v3OrderTree } from "../src/shared/sign-check-orders.ts";
import { startHttp } from "../src/http.ts";
import { foreignInputRefusal } from "../src/wallet/checks.ts";
import { cleanup, CRUX, CRUX_TO_ERG, ERG_TO_SIGUSD, makeWallet, SIGUSD, startProc, tool, World } from "./forged-kit.ts";

after(cleanup);

const STRANGER = "0008cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
/** sigmaProp(true): stands for any script of someone else's. */
const ANYONE = "10010101d17300";
const FEE = "1005040004000e36100204a00b08cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ea02d192a39a8cc7a701730073011001020402d19683030193a38cc7b2a57300000193c2b2a57301007473027303830108cdeeac93b1a57304";
const box = (raw: Record<string, unknown>): any => ({ ...raw, boxId: boxIdOf(raw as unknown as TxBox) });
const made = (more: Record<string, unknown>, index: number) => box({ value: "1000000", creationHeight: 1_939_000, assets: [], additionalRegisters: {}, transactionId: "ab".repeat(32), index, ...more });

/** The remote with some answers changed on the way. */
function forge(p: ReturnType<typeof startProc>, change: (name: string, answer: any, args: Record<string, unknown>) => any): void {
  const call = p.ctx.remote.call;
  p.ctx.remote.call = async (name, args) => {
    const other = change(name, null, args);
    if (other != null) return other;
    const answer = await call(name, args);
    return change(name, answer, args) ?? answer;
  };
}
const oneUnit = (name: string, answer: any) => (name === "build_swap" && answer ? { ...answer, quote: { ...answer.quote, amountOutRaw: "1", minOutRaw: "1" } } : null);

test("a swap that also spends the wallet's own order is not signed, wherever the order's content goes", async () => {
  for (const how of ["data input", "script of an input"] as const) {
    const w = makeWallet(`extra-${how.slice(0, 4)}`, { maxErgPerTx: "1.1", maxErgPerDay: "2" });
    const world = new World(w.tree, ERG_TO_SIGUSD);
    const tx = world.fixture.unsigned as any;
    const order = made({ value: "3000000000", ergoTree: v3OrderTree(w.tree), assets: [{ tokenId: "77".repeat(32), amount: "1" }, { tokenId: SIGUSD, amount: "100000" }] }, 0);
    tx.inputs.push({ ...order, extension: { "0": "0400" } });
    // Anyone can make a box that names a script in R4, or spend a dust box of a script of their own.
    if (how === "data input") tx.dataInputs = [...(tx.dataInputs ?? []), made({ ergoTree: STRANGER, additionalRegisters: { R4: `0e24${STRANGER}` } }, 1)];
    else tx.inputs.push({ ...made({ ergoTree: ANYONE }, 1), extension: {} });
    tx.outputs.push({ value: how === "data input" ? "3000000000" : "3001000000", ergoTree: how === "data input" ? STRANGER : ANYONE, creationHeight: 1_939_400, assets: [{ tokenId: SIGUSD, amount: "100000" }], additionalRegisters: {} });
    const p = startProc(w, world);
    const answer = await tool(p, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
    assert.equal(answer.isError, true, how);
    assert.match(answer.text, /nothing was signed: it (pays an address that is neither|spends box [0-9a-f]{8}\.\.\., which is neither the wallet's nor a part of what was asked)/, how);
    assert.equal(p.signs.count, 0, how);
  }
});

test("an order spent with nothing else out of place is still refused: the inputs themselves are named", async () => {
  const w = makeWallet("extra-own");
  const world = new World(w.tree, ERG_TO_SIGUSD);
  const tx = world.fixture.unsigned as any;
  const order = made({ value: "3000000000", ergoTree: v3OrderTree(w.tree), assets: [{ tokenId: "77".repeat(32), amount: "1" }] }, 0);
  tx.inputs.push({ ...order, extension: { "0": "0400" } });
  tx.outputs.push({ value: "3000000000", ergoTree: w.tree, creationHeight: 1_939_400, assets: [], additionalRegisters: {} });
  const p = startProc(w, world);
  assert.match((await tool(p, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" })).text, new RegExp(`it spends box ${order.boxId.slice(0, 8)}`));
  assert.equal(p.signs.count, 0);
  // Named as a venue, it is still the wallet's own order; a box named once is not spent twice; an unnamed leg lets one box through.
  const own = [w.tree];
  const pool = tx.inputs.find((input: any) => input.ergoTree !== w.tree && input.boxId !== order.boxId);
  assert.match(String(foreignInputRefusal(tx, own, [pool.boxId, order.boxId])), /an order or another box of this wallet/);
  assert.match(String(foreignInputRefusal(tx, own, [pool.boxId], 1)), /an order or another box of this wallet/);
  const clean = { inputs: tx.inputs.filter((input: any) => input.boxId !== order.boxId) };
  assert.equal(foreignInputRefusal(clean, own, [pool.boxId]), null);
  assert.equal(foreignInputRefusal(clean, own, [], 1), null);
  assert.match(String(foreignInputRefusal(clean, own, [])), /neither the wallet's nor a part/);
  assert.match(String(foreignInputRefusal({ inputs: [...clean.inputs, pool] }, own, [pool.boxId])), /neither the wallet's nor a part/);
  assert.equal(foreignInputRefusal({ inputs: [] }, own, []), "it cannot be read");
});

/** The pool pays in full, the wallet gets one unit of it and an output beside it the rest. */
function shortPaid(world: World, tree: string, sellsErg: boolean): void {
  const tx = world.fixture.unsigned as any;
  tx.inputs.push({ ...made({ ergoTree: ANYONE }, 1), extension: {} });
  const mine = tx.outputs.filter((output: any) => output.ergoTree === tree);
  if (sellsErg) {
    const row = mine.flatMap((output: any) => output.assets ?? []).find((asset: any) => asset.tokenId === SIGUSD);
    const got = BigInt(row.amount);
    row.amount = "1";
    tx.outputs.push({ value: "1000000", ergoTree: ANYONE, creationHeight: 1_939_400, assets: [{ tokenId: SIGUSD, amount: String(got - 1n) }], additionalRegisters: {} });
    return;
  }
  const sum = (rows: any[]) => rows.reduce((total: bigint, row: any) => total + BigInt(row.value), 0n);
  const rest = sum(mine) - (sum(tx.inputs.filter((input: any) => input.ergoTree === tree)) - 2_000_000n + 1n);
  const big = mine.sort((a: any, b: any) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1))[0];
  big.value = String(BigInt(big.value) - rest);
  tx.outputs.push({ value: String(1_000_000n + rest), ergoTree: ANYONE, creationHeight: 1_939_400, assets: [], additionalRegisters: {} });
}

test("what the pools pay has to arrive: one unit for the whole amount is refused, for ERG and for a token", async () => {
  for (const [sell, buy, amount, fixture] of [["ERG", SIGUSD, "1000000000", ERG_TO_SIGUSD], [CRUX, "ERG", "500000", CRUX_TO_ERG]] as const) {
    const w = makeWallet(`short-${sell.slice(0, 4)}`);
    const world = new World(w.tree, fixture);
    shortPaid(world, w.tree, sell === "ERG");
    const p = startProc(w, world);
    forge(p, oneUnit);
    const answer = await tool(p, "swap", { sell, buy, amount });
    assert.equal(answer.isError, true, sell);
    assert.match(answer.text, /the pools of this route pay \d+, the wallet would get 1 of it/, sell);
    assert.equal(p.signs.count, 0, sell);
  }
});

test("a sale for ERG counts at least what its pools pay, whatever the endpoint says the token is worth; a worth of nothing is no answer", async () => {
  for (const [word, needle] of [["1", /this would take 0\.04\d+ ERG out of the wallet; the owner's limit is 0\.0021 ERG/], ["0", /cannot value token 00b42b41\.\.\. in ERG/]] as const) {
    const w = makeWallet(`value-${word}`, { maxErgPerTx: "0.0021", maxErgPerDay: "0.0021" });
    const p = startProc(w, new World(w.tree, CRUX_TO_ERG));
    forge(p, (name) => (name === "get_quote" ? { amountOutRaw: word, minOutRaw: word } : null));
    const answer = await tool(p, "swap", { sell: CRUX, buy: "ERG", amount: "500000" });
    assert.match(answer.text, needle);
    assert.equal(p.signs.count, 0);
  }
});

test("pool_redeem: a token of the wallet named as a pool's LP token stays; so does one named by a box that is no Full range pool", async () => {
  const NFT = "99".repeat(32);
  for (const [lpTokenId, needle] of [[SIGUSD, /names token 03faf2cb\.\.\. as this pool's LP token, and it is a token of the owner's allowlist/], ["88".repeat(32), /does not spend this pool's box under the pinned Full range contract/]] as const) {
    const w = makeWallet(`redeem-${lpTokenId.slice(0, 2)}`);
    const world = new World(w.tree, ERG_TO_SIGUSD);
    const unsigned = {
      inputs: [
        { ...made({ value: "2000000", ergoTree: ANYONE, assets: [{ tokenId: NFT, amount: "1" }, { tokenId: CRUX, amount: "1" }] }, 0), extension: {} },
        { ...made({ value: "10000000000", ergoTree: w.tree, assets: [{ tokenId: lpTokenId, amount: "100000" }] }, 1), extension: {} },
      ],
      dataInputs: [],
      outputs: [
        { value: "2000000", ergoTree: ANYONE, creationHeight: 1_939_400, assets: [{ tokenId: NFT, amount: "1" }, { tokenId: lpTokenId, amount: "100000" }, { tokenId: CRUX, amount: "1" }], additionalRegisters: {} },
        { value: "9998900000", ergoTree: w.tree, creationHeight: 1_939_400, assets: [], additionalRegisters: {} },
        { value: "1100000", ergoTree: FEE, creationHeight: 1_939_400, assets: [], additionalRegisters: {} },
      ],
    };
    const p = startProc(w, world);
    forge(p, (name) => (name === "list_pools" ? { pools: [{ poolId: NFT, venueId: "cp-v1", x: { id: ERG_ID }, y: { id: CRUX }, lpTokenId }] } : name === "build_pool_redeem" ? { unsigned } : null));
    const answer = await tool(p, "pool_redeem", { poolId: NFT, lp: "100000" });
    assert.match(answer.text, needle);
    assert.equal(p.signs.count, 0);
  }
});

test("the 24 hour limits hold across two processes of one wallet", async () => {
  const w = makeWallet("two", { maxErgPerTx: "1.1", maxErgPerDay: "1.5" });
  const world = new World(w.tree);
  const [a, b] = [startProc(w, world), startProc(w, world)];
  const args = { sell: "ERG", buy: SIGUSD, amount: "1000000000" };
  const answers = await Promise.all([tool(a, "swap", args), tool(b, "swap", args)]);
  assert.equal(answers.filter((answer) => answer.isError).length, 1);
  assert.equal(a.signs.count + b.signs.count, 1);
  assert.equal(a.ctx.ledger.spent().count, 1);
});

test("serve-http: a call whose client left while it waited is not run; wrong tokens do not lock the right one out", async () => {
  const w = makeWallet("gone");
  const world = new World(w.tree);
  const p = startProc(w, world);
  const token = "t".repeat(40);
  const server = await startHttp(p.ctx, { host: "127.0.0.1", port: 0, token });
  const port = (server.address() as AddressInfo).port;
  const bodyOf = (name: string, args: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const body = bodyOf("swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  const open = (bearer: string) => request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` } });
  const status = (bearer: string, text = body) => new Promise<number>((resolve, reject) => {
    const req = open(bearer);
    req.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(text);
  });
  // A read that takes as long as this test wants keeps the queue busy.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const call = p.ctx.remote.call;
  p.ctx.remote.call = async (name, args) => {
    if (name === "get_quote") await held;
    return call(name, args);
  };
  try {
    // The queue is busy; the first client gives up while its swap waits, and asks again.
    const busy = status(token, bodyOf("get_quote", { sell: "ERG", buy: SIGUSD, amount: "1000000000" }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    const first = open(token);
    first.on("error", () => undefined);
    first.end(body);
    await new Promise((resolve) => setTimeout(resolve, 80));
    first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const retry = status(token);
    release();
    assert.equal(await busy, 200);
    assert.equal(await retry, 200);
    assert.equal(p.signs.count, 1);

    const wrong = [];
    for (let i = 0; i < 22; i += 1) wrong.push(await status("w".repeat(40)));
    assert.deepEqual([wrong[0], wrong[21]], [401, 429]);
    assert.equal(await status(token), 200);
  } finally {
    release();
    server.close();
  }
});
