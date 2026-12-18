// LithosDex V2 orders placed by the agent wallet: a protected swap (lithos_order, the owner's "swap"), a
// TWAP stream (lithos_twap, "dca") and a partial limit (lithos_limit_order, "limit"). The builds are the
// ErgoDEX endpoint's own against real mainnet boxes, the market the real V2 and V1 hub boxes
// (fixtures/lithos-v2.ts); the remote and ErgoScan are fakes, nothing is signed or sent.
import assert from "node:assert/strict";
import test from "node:test";
import { ld2VenueOut } from "../src/wallet/checks.ts";
import { nodeTxId } from "../src/wallet/key.ts";
import { boxIdOf, ERG_ID, type TxBox } from "../src/shared/sign-check-model.ts";
import { LD2_STREAM_TREE } from "../src/shared/venues/lithos-v2-orders/trees.ts";
import { encodeCollByte, encodeProveDlog } from "./fixtures/lithos-v2-api.ts";
import { best, built, CLOSED, context, HEIGHT, LIMIT, limitView, LIT, OTHER_PK, OWNER, placement, run, setTerm, SIGUSD, SWAP, swapView, TWAP, twapView, V1_HUB, V2_HUB, venueRows } from "./fixtures/lithos-v2.ts";
import { RemoteRefusal } from "../src/remote.ts";

/* ---------------- lithos_order: the protected swap ---------------- */

const SWAP_ASK = { sell: "ERG", buy: LIT, amount: "10000000000" };

test("lithos_order: a protected swap is the owner's swap action, checked against the request, the pinned order contract, the wallet's key and the hub boxes", async () => {
  const { ctx, calls } = context({ build_lithos_order: built("swap", swapView(), placement("swap").unsigned) }, { key: true });
  const answer = await run(ctx, "lithos_order", SWAP_ASK);
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "dry-run");
  assert.equal(answer.json.action, "swap");
  assert.deepEqual(calls.remote[0], { name: "build_lithos_order", args: { sell: ERG_ID, buy: LIT, amount: "10000000000", slippageBps: 50, expiryBlocks: 720, publicAfterBlocks: 0, address: OWNER, minerFee: 2_000_000 } });
  // The market from the two hub boxes, read by id from ErgoScan and priced here.
  assert.deepEqual(calls.scan.sort(), [`box ${V1_HUB.boxId.slice(0, 8)}`, `box ${V2_HUB.boxId.slice(0, 8)}`].sort());
  assert.equal(answer.json.priceCheck.marketOutRaw, String(best(venueRows(ERG_ID, SWAP.amountIn))));
  assert.equal(answer.json.priceCheck.minOutRaw, String(SWAP.minOut));
  assert.deepEqual(answer.json.priceCheck.venues.map((v: { checked: boolean }) => v.checked), [true, true]);
  // What leaves the wallet: the order's whole ERG (amount, execution fee, payout box) and the network fee.
  assert.equal(answer.json.valueErg, "10.025");
  assert.equal(answer.json.orderBoxId, boxIdOf({ ...placement("swap").unsigned.outputs[0], transactionId: nodeTxId(placement("swap").unsigned), index: 0 }));
  assert.equal(calls.signed.length, 0);
  // The hub boxes are the endpoint's own: each venue's output by this wallet's math is the quote's.
  for (const row of venueRows(ERG_ID, 10_000_000_000n)) {
    assert.equal(ld2VenueOut(row, (row.kind === "v1-hub" ? V1_HUB : V2_HUB) as never, ERG_ID, LIT, 10_000_000_000n).out, BigInt(row.outRaw), row.kind);
  }
});

test("lithos_order: refused, nothing signed, for a wrong owner, tree, payout or change, a worse minimum, other fees or expiry, and when placing is closed", async () => {
  const refused = async (edit: (unsigned: { outputs: TxBox[] }, view: ReturnType<typeof swapView>) => void, options: Parameters<typeof context>[1] = { key: true }, ask: Record<string, unknown> = SWAP_ASK) => {
    const { unsigned } = placement("swap");
    const view = swapView();
    edit(unsigned, view);
    const { ctx, calls } = context({ build_lithos_order: built("swap", view, unsigned) }, options);
    const answer = await run(ctx, "lithos_order", ask);
    assert.equal(answer.isError, true, "refused");
    assert.equal(calls.signed.length, 0);
    return answer.text;
  };
  const regs = (box: TxBox) => box.additionalRegisters as Record<string, string>;
  assert.match(await refused((tx) => void (regs(tx.outputs[0]).R8 = encodeProveDlog(OTHER_PK))), /another key can cancel it/);
  assert.match(await refused((tx) => void (regs(tx.outputs[0]).R4 = encodeCollByte(`0008cd${OTHER_PK}`))), /the payout goes to another address/);
  assert.match(await refused((tx) => void (tx.outputs[0].ergoTree = LD2_STREAM_TREE)), /not a LithosDex order contract|not the pinned/);
  assert.match(await refused((tx) => void (tx.outputs[tx.outputs.length - 1].ergoTree = `0008cd${OTHER_PK}`)), /pays another address|another address/);
  // A minimum under the quote by more than the slippage asked.
  assert.match(await refused((tx, view) => {
    setTerm(tx.outputs[0], 1, SWAP.minOut * 97n / 100n);
    view.minOutRaw = String(SWAP.minOut * 97n / 100n);
  }), /minimum is further under the quote than the slippage asked/);
  // The quote and the box agree on a minimum 3 % under the market: the hub boxes say so.
  assert.match(await refused((tx, view) => {
    setTerm(tx.outputs[0], 1, SWAP.minOut * 97n / 100n);
    view.minOutRaw = String(SWAP.minOut * 97n / 100n);
    view.expectedOutRaw = String(SWAP.minOut * 97n / 100n);
  }), /under the market the hub boxes pay.*owner's cap of 100 bps/);
  // A minimum other than the one asked for.
  assert.match(await refused(() => undefined, { key: true }, { ...SWAP_ASK, minOutRaw: String(SWAP.minOut + 1n) }), /minimum/);
  // An execution fee other than the quote's, and one over the sane bound even when both say so.
  assert.match(await refused((tx) => setTerm(tx.outputs[0], 3, 23_000_000n)), /fee/);
  assert.match(await refused((tx, view) => {
    setTerm(tx.outputs[0], 3, 60_000_000n);
    tx.outputs[0].value = String(BigInt(tx.outputs[0].value) + 38_000_000n);
    view.executionFeeErgPerFill = "60000000";
  }), /execution fee of 0\.06 ERG per fill is over/);
  // Another expiry or a public fallback that was not asked for.
  assert.match(await refused((tx) => setTerm(tx.outputs[0], 7, BigInt(HEIGHT + 721))), /expiry/);
  assert.match(await refused((tx) => setTerm(tx.outputs[0], 6, BigInt(HEIGHT + 10))), /fallback|expiry/);
  // Placing closed: the remote refuses (its own words), and a quote that says so is refused here too.
  const closed = context({ build_lithos_order: new RemoteRefusal(`not built: ${CLOSED}`) }, { key: true });
  const shut = await run(closed.ctx, "lithos_order", SWAP_ASK);
  assert.equal(shut.isError, true);
  assert.match(shut.text, /no Lithos block has settled/);
  assert.match(await refused((_tx, view) => void (view.lithos = { lastSettlementHeight: null, settledYet: false, blocksSinceSettlement: null } as never)), /not open/);
  // The quote names a venue box ErgoScan does not know, one that is spent, or no ErgoScan at all: the key places nothing it cannot price.
  assert.match(await refused(() => undefined, { key: true, scan: [V1_HUB] }), /cannot be read/);
  assert.match(await refused(() => undefined, { key: true, spent: new Set([V2_HUB.boxId, V1_HUB.boxId]) }), /spent/);
  assert.match(await refused(() => undefined, { key: true, scan: null }), /ErgoScan/);
  // A hub box whose content is not its id.
  const forged = { ...V2_HUB, value: String(BigInt(V2_HUB.value) * 2n) };
  assert.match(await refused(() => undefined, { key: true, scan: [forged, V1_HUB] }), /not the box it names/);
});

test("lithos_order: the owner's limits come first: slippage cap, tokens, the action, and the whole ERG the order locks", async () => {
  const answers = { build_lithos_order: built("swap", swapView(), placement("swap").unsigned) };
  const before = async (args: Record<string, unknown>, env: Record<string, string> = {}) => {
    const { ctx, calls } = context(answers, { key: true, env });
    const answer = await run(ctx, "lithos_order", args);
    assert.equal(answer.isError, true);
    return { text: answer.text, calls };
  };
  const slip = await before({ ...SWAP_ASK, slippageBps: 150 });
  assert.match(slip.text, /slippage 150 bps is over the owner's cap of 100 bps/);
  assert.equal(slip.calls.remote.length, 0);
  assert.match((await before({ ...SWAP_ASK, buy: "7ba2a85fdb302a181578b1f64cb4a533d89b3f8de4159efece75da41041537f9" })).text, /not on the owner's allowlist/);
  assert.match((await before(SWAP_ASK, { ERGODEX_AGENT_ACTIONS: "limit,dca,cancel" })).text, /does not allow this action \(swap\)/);
  assert.match((await before(SWAP_ASK, { ERGODEX_AGENT_MAX_ERG_PER_TX: "8", ERGODEX_AGENT_MAX_ERG_PER_DAY: "100" })).text, /before fees; the owner's limit is 8 ERG per transaction/);
  // The amount fits, the order's fees and payout box do not.
  assert.match((await before(SWAP_ASK, { ERGODEX_AGENT_MAX_ERG_PER_TX: "10.02", ERGODEX_AGENT_MAX_ERG_PER_DAY: "100" })).text, /take 10\.025 ERG out of the wallet; the owner's limit is 10\.02 ERG per transaction/);
});

/* ---------------- lithos_twap: the stream, the owner's dca ---------------- */

const TWAP_ASK = { sell: "ERG", buy: LIT, amount: "24000000005", chunks: 24, intervalBlocks: 3 };

test("lithos_twap: the stream is the owner's dca action; chunks, interval, each chunk's floor and the expiry exactly as asked", async () => {
  const { ctx, calls } = context({ build_lithos_twap: built("twap", twapView(), placement("twap").unsigned) }, { key: true });
  const answer = await run(ctx, "lithos_twap", TWAP_ASK);
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.action, "dca");
  // The default expiry is the reference client's, asked for by number: max(720, chunks x max(interval, 6) x 5).
  assert.deepEqual(calls.remote[0].args, { sell: ERG_ID, buy: LIT, amount: "24000000005", chunks: 24, intervalBlocks: 3, slippageBps: 50, expiryBlocks: 720, address: OWNER, minerFee: 2_000_000 });
  assert.equal(answer.json.priceCheck.minOutRaw, String(TWAP.chunkMinOut));
  assert.equal(answer.json.priceCheck.marketOutRaw, String(best(venueRows(ERG_ID, TWAP.chunkIn))));
  // 24 chunks of 1 ERG, a 0.022 ERG fee and a 0.001 ERG payout box each, the last refund box, the network fee.
  assert.equal(answer.json.valueErg, "24.555");
  const refused = async (edit: (tx: { outputs: TxBox[] }, view: ReturnType<typeof twapView>) => void, ask: Record<string, unknown> = TWAP_ASK, env: Record<string, string> = {}) => {
    const { unsigned } = placement("twap");
    const view = twapView();
    edit(unsigned, view);
    const made = context({ build_lithos_twap: built("twap", view, unsigned) }, { key: true, env });
    const result = await run(made.ctx, "lithos_twap", ask);
    assert.equal(result.isError, true);
    assert.equal(made.calls.signed.length, 0);
    return result.text;
  };
  assert.match(await refused(() => undefined, { ...TWAP_ASK, chunks: 12 }), /chunks|parts|another amount/);
  assert.match(await refused(() => undefined, { ...TWAP_ASK, intervalBlocks: 4 }), /interval/);
  assert.match(await refused(() => undefined, { ...TWAP_ASK, expiryBlocks: 900 }), /expiry/);
  // A chunk floor the quote and the box agree on, 3 % under what the hub boxes pay for a chunk.
  assert.match(await refused((tx, view) => {
    const low = TWAP.chunkMinOut * 97n / 100n;
    setTerm(tx.outputs[0], 1, low);
    view.chunkMinOutRaw = String(low);
    view.minOutRaw = String(low * 24n);
    view.expectedOutRaw = String(low * 24n);
  }), /under the market the hub boxes pay/);
  assert.match(await refused(() => undefined, TWAP_ASK, { ERGODEX_AGENT_ACTIONS: "swap,limit,cancel" }), /does not allow this action \(dca\)/);
});

/* ---------------- lithos_limit_order: the partial limit, the owner's limit ---------------- */

const LIMIT_ASK = { sell: SIGUSD, buy: "ERG", amount: "100000", price: "9" };

test("lithos_limit_order: the partial limit is the owner's limit action; the price is read with the allowlist's decimals, against the market as limit_order is", async () => {
  // 1000 SigUSD at 9 ERG each: 9000 ERG would be far over the market of 600 ERG; the fixture's order asks 900 ERG, i.e. 0.9.
  const answers = (marketRaw: string, view = limitView()) => ({ build_lithos_limit: built("limit", view, placement("limit").unsigned), get_quote: { amountOutRaw: marketRaw } });
  const { ctx, calls } = context(answers("600000000000"), { key: true, env: { ERGODEX_AGENT_MAX_ERG_PER_TX: "700", ERGODEX_AGENT_MAX_ERG_PER_DAY: "700" } });
  const answer = await run(ctx, "lithos_limit_order", { ...LIMIT_ASK, price: "0.9" });
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.action, "limit");
  assert.deepEqual(calls.remote.find((call) => call.name === "build_lithos_limit")?.args, { sell: SIGUSD, buy: ERG_ID, amount: "100000", price: "0.9", maxFills: 10, intervalBlocks: 1, expiryBlocks: 21_600, address: OWNER, minerFee: 2_000_000 });
  assert.equal(calls.signed.length, 0);
  const refused = async (args: Record<string, unknown>, marketRaw = "600000000000", edit: (tx: { outputs: TxBox[] }) => void = () => undefined) => {
    const { unsigned } = placement("limit");
    edit(unsigned);
    const made = context({ build_lithos_limit: built("limit", limitView(), unsigned), get_quote: { amountOutRaw: marketRaw } }, { key: true, env: { ERGODEX_AGENT_MAX_ERG_PER_TX: "700", ERGODEX_AGENT_MAX_ERG_PER_DAY: "700" } });
    const result = await run(made.ctx, "lithos_limit_order", args);
    assert.equal(result.isError, true);
    assert.equal(made.calls.signed.length, 0);
    return result.text;
  };
  // 0.9 ERG per SigUSD when the market pays 1 ERG: a taker would fill it at once at the wallet's loss.
  assert.match(await refused({ ...LIMIT_ASK, price: "0.9" }, "1000000000000"), /sells for less than the market pays now/);
  // The order's limit is not the price asked (9 ERG would be 9000000000000 raw).
  assert.match(await refused(LIMIT_ASK), /limit/);
  assert.match(await refused({ ...LIMIT_ASK, price: "0.9", maxFills: 5 }), /fills/);
  assert.match(await refused({ ...LIMIT_ASK, price: "0.9" }, "600000000000", (tx) => setTerm(tx.outputs[0], 7, 2n)), /interval/);
  assert.match(await refused({ ...LIMIT_ASK, price: "abc" }), /price must be a positive decimal/);
});

/* ---------------- ErgoPay ---------------- */

test("ergopay: the V2 placements hand back a link when the owner allows it, with no wallet address and nothing signed", async () => {
  const link = { kind: "lithos-swap", ergopay: { url: "ergopay://host/x", sessionId: "s" } };
  const { ctx, calls } = context({ build_lithos_order: link, build_lithos_twap: link, build_lithos_limit: link }, { env: { ERGODEX_AGENT_ERGOPAY: "yes" } });
  for (const [name, args] of [["lithos_order", SWAP_ASK], ["lithos_twap", TWAP_ASK], ["lithos_limit_order", { ...LIMIT_ASK, price: "0.9" }]] as const) {
    const answer = await run(ctx, name, { ...args, ergopay: true });
    assert.equal(answer.isError, false, `${name}: ${answer.text}`);
    assert.equal(answer.json.status, "ergopay");
    const call = calls.remote.at(-1) as { args: Record<string, unknown> };
    assert.equal(call.args.via, "ergopay");
    assert.equal("address" in call.args, false);
  }
  assert.deepEqual(calls.remote.map((call) => call.name), ["build_lithos_order", "build_lithos_twap", "build_lithos_limit"]);
  assert.equal(calls.signed.length, 0);
  // Off by default: refused before anything is built.
  const off = context({ build_lithos_order: link });
  assert.match((await run(off.ctx, "lithos_order", { ...SWAP_ASK, ergopay: true })).text, /ErgoPay links are off/);
  assert.equal(off.calls.remote.length, 0);
});
