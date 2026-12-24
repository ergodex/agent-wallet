// Shared by the LithosDex V2 tests (lithos-v2-orders.test.ts, lithos-v2-cancel.test.ts): the ErgoDEX
// endpoint's own builds against real mainnet boxes (lithos-v2/orders-built.json, owner = the generator
// point, secret 1: no one's wallet), the real V2 and V1 hub boxes and the settlement singleton
// (lithos-v2/*.json), the reduced cancels the endpoint returns for them (lithos-v2/cancels-reduced.json),
// and fakes of the remote and ErgoScan.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionContext } from "../../src/actions.ts";
import { approvalFile, policyHash, readConfig } from "../../src/config.ts";
import { Ledger } from "../../src/ledger.ts";
import { RemoteRefusal, type Remote } from "../../src/remote.ts";
import { callTool } from "../../src/server.ts";
import { parseExact, scanBoxOf, type ErgoScan, type ScanBox } from "../../src/wallet/ergoscan.ts";
import { eip12Box } from "../../src/wallet/key.ts";
import { base58Encode, blake2b } from "../../src/shared/hash.ts";
import { ERG_ID, type TxBox } from "../../src/shared/sign-check-model.ts";
import { atOrderFee } from "./order-fee.ts";
import { decodeCollLong } from "../../src/shared/venues/lithos-v2-orders/codec.ts";
import { decodeLd2Order, type Ld2LimitOrder, type Ld2SwapOrder, type Ld2TwapOrder } from "../../src/shared/venues/lithos-v2-orders/orders.ts";
import { decodeLd2FullRange } from "../../src/shared/venues/lithos-v2-orders/venues.ts";
import { decodeLd2Singleton, encodeCollLong, LD2_LIT_ID, ld2FullRangeVenue, ld2V1HubVenue } from "./lithos-v2-api.ts";
import { fixturePath } from "../paths.ts";

export const text = (name: string) => readFileSync(fixturePath(name), "utf8");
export const BUILT = JSON.parse(text("lithos-v2/orders-built.json"));
export const REDUCED = JSON.parse(text("lithos-v2/cancels-reduced.json"));
export const FIX = "lithos-v2/";
export const V2_HUB = scanBoxOf(parseExact(text(`${FIX}v2-hub.json`)));
export const V1_HUB = scanBoxOf(parseExact(text(`${FIX}v1-hub.json`)));
export const SINGLETON = parseExact(text(`${FIX}singleton.json`));
export const MAINNET_ORDERS = parseExact(text(`${FIX}mainnet-orders.json`)) as TxBox[];
export const HEADERS = (JSON.parse(text("ergoscan-headers-1939488.json")) as { items: Record<string, unknown>[] }).items;
export const NOW = Number(HEADERS[0].timestamp) + 60_000;

export const HEIGHT: number = BUILT.height;
export const OWNER_PK: string = BUILT.ownerPk;
export const OWNER_TREE = `0008cd${OWNER_PK}`;
export const p2pk = (tree: string) => {
  const head = Uint8Array.from([0x01, ...Buffer.from(tree.slice(6), "hex")]);
  return base58Encode(Uint8Array.from([...head, ...blake2b(head).subarray(0, 4)]));
};
export const OWNER = p2pk(OWNER_TREE);
/** Another valid key (a point on the curve): no one's wallet here. */
export const OTHER_PK = "038ccc29bc485996ae85aeaea1743ab8707c7681929aa214b40f924ab1bf8b24ee";
export const LIT = LD2_LIT_ID;
export const SIGUSD = "03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04";
export const CLOSED = "LithosDex V2 orders are not open yet: no Lithos block has settled a LithosDex V2 batch, so an order would only wait. Use a Smart Route swap now; placing opens by itself after the first settlement";

/* ---------------- What the remote answers ---------------- */

/** The venues a quote names for `amount` of `assetIn`, by the endpoint's own math (lithos-v2-api.ts). */
export function venueRows(assetIn: string, amount: bigint) {
  const fr = ld2FullRangeVenue(decodeLd2FullRange(V2_HUB as never)!);
  const v1 = ld2V1HubVenue(V1_HUB as never, decodeLd2Singleton(SINGLETON)!)!;
  return [fr, v1].map((v) => ({ id: v.id, kind: v.kind, outRaw: String(v.quote(assetIn, amount)), boxId: v.boxId }));
}
export const best = (rows: { outRaw: string }[]) => rows.map((row) => BigInt(row.outRaw)).reduce((a, b) => (a > b ? a : b));
export const LITHOS = { lastSettlementHeight: HEIGHT - 4, settledYet: true, blocksSinceSettlement: 4 };

export const placement = (kind: "swap" | "twap" | "limit") => {
  const { unsigned, orderBox } = BUILT.placements[kind] as { unsigned: { inputs: TxBox[]; dataInputs: TxBox[]; outputs: TxBox[] }; orderBox: TxBox };
  return { unsigned: atOrderFee(unsigned, OWNER_TREE), orderBox: structuredClone(orderBox) };
};
export const SWAP = decodeLd2Order(BUILT.placements.swap.orderBox) as Ld2SwapOrder;
export const TWAP = decodeLd2Order(BUILT.placements.twap.orderBox) as Ld2TwapOrder;
export const LIMIT = decodeLd2Order(BUILT.placements.limit.orderBox) as Ld2LimitOrder;

/** The view build_lithos_order hands back (the endpoint's view of its quote), for the fixture's swap. */
export function swapView() {
  const venues = venueRows(ERG_ID, SWAP.amountIn);
  return { kind: "swap", assetIn: ERG_ID, assetOut: LIT, amountInRaw: String(SWAP.amountIn), expectedOutRaw: String(best(venues)), minOutRaw: String(SWAP.minOut), fillsNow: true, slippageBps: 50, maxDropBps: 200, fills: 1, executionFeeErgPerFill: "22000000", executionFeesErg: "22000000", publicFallback: null, height: HEIGHT, expiryHeight: SWAP.expiryHeight, venues, lithos: LITHOS };
}
export function twapView() {
  const venues = venueRows(ERG_ID, TWAP.chunkIn);
  return { kind: "twap", assetIn: ERG_ID, assetOut: LIT, amountInRaw: String(TWAP.chunkIn * 24n), chunks: 24, chunkInRaw: String(TWAP.chunkIn), chunkMinOutRaw: String(TWAP.chunkMinOut), expectedOutRaw: String(best(venues) * 24n), minOutRaw: String(TWAP.chunkMinOut * 24n), slippageBps: 50, maxDropBps: 200, intervalBlocks: 3, fills: 24, executionFeeErgPerFill: "22000000", executionFeesErg: String(22_000_000n * 24n), height: HEIGHT, expiryHeight: TWAP.expiryHeight, venues, lithos: LITHOS };
}
export function limitView() {
  return { kind: "limit", assetIn: SIGUSD, assetOut: ERG_ID, amountInRaw: "100000", minOutRaw: String(LIMIT.limitOut), marketOutRaw: "600000000000", fillsNow: false, maxDropBps: 200, maxFills: 10, minFillRaw: String(LIMIT.minFill), intervalBlocks: 1, fills: 10, executionFeeErgPerFill: "22000000", executionFeesErg: "220000000", height: HEIGHT, expiryHeight: LIMIT.expiryHeight, venues: [{ id: "9916d75132593c8b07fe18bd8d583bda1652eed7565cf41a4738ddd90fc992ec", kind: "ergodex", outRaw: "600000000000", boxId: "050f2a52f6d541f717c5ec7b1c4c80aa0ef9685b1c967572296c16abca735d0c" }], lithos: LITHOS };
}
export const built = (kind: string, view: unknown, unsigned: unknown) => ({ kind: `lithos-${kind}`, order: view, address: OWNER, txId: "b".repeat(64), orderBoxId: "c".repeat(64), unsigned });

/* ---------------- Fakes ---------------- */

export interface Calls {
  remote: { name: string; args: Record<string, unknown> }[];
  scan: string[];
  signed: { unsigned: unknown; more?: unknown }[];
}

export function fakeRemote(answers: Record<string, unknown>, calls: Calls): Remote {
  return {
    tools: async () => [{ name: "get_quote" }, { name: "list_orders" }],
    call: async (name, args) => {
      calls.remote.push({ name, args });
      const answer = answers[name];
      if (answer === undefined) throw new RemoteRefusal(`${name}: no route`);
      if (answer instanceof RemoteRefusal) throw answer;
      return typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args) : structuredClone(answer);
    },
  };
}

/** ErgoScan with `boxes` by id (a box in `spent` reads as spent). */
export function fakeScan(boxes: TxBox[], calls: Calls, spent: Set<string> = new Set()): ErgoScan {
  const scanBox = (box: TxBox): ScanBox => ({ ...eip12Box(box), spentTransactionId: spent.has(String(box.boxId)) ? "f".repeat(64) : null, mainChain: true, settlementHeight: HEIGHT });
  const no = () => {
    throw new Error("not in this fake");
  };
  return {
    base: "https://scan.example",
    async box(id) {
      calls.scan.push(`box ${id.slice(0, 8)}`);
      const box = boxes.find((item) => item.boxId === id);
      return box ? scanBox(box) : null;
    },
    async headers() {
      calls.scan.push("headers");
      return HEADERS;
    },
    async pendingSpends() {
      calls.scan.push("pending");
      return new Set();
    },
    async pending() {
      return { transactions: 0, spent: new Set<string>(), received: [], complete: true };
    },
    balance: no,
    unspent: no,
    history: no,
    async submit(signed) {
      calls.scan.push("submit");
      return (JSON.parse(signed) as { id: string }).id;
    },
    async txStatus() {
      return { status: "pending", height: null };
    },
  };
}

/**
 * A context with the fixtures' owner as the wallet. `key`: the agent's own key's checks (the hub prices,
 * the reduced cancel) in dry-run, where no keystore is opened. Limits large enough for the 10 ERG builds.
 */
export function context(answers: Record<string, unknown>, options: { key?: boolean; env?: Record<string, string>; scan?: TxBox[] | null; spent?: Set<string> } = {}): { ctx: ActionContext; calls: Calls } {
  const config = readConfig({ ERGODEX_AGENT_SIGNER: "none", ERGODEX_MCP_URL: "https://endpoint.example/mcp", ERGODEX_AGENT_ADDRESS: OWNER, ERGODEX_AGENT_STATE: mkdtempSync(join(tmpdir(), "agent-ld2-")), ERGODEX_AGENT_MAX_ERG_PER_TX: "30", ERGODEX_AGENT_MAX_ERG_PER_DAY: "100", ...(options.env ?? {}) });
  if (options.key) config.signer = "key";
  writeFileSync(approvalFile(config), policyHash(config));
  const calls: Calls = { remote: [], scan: [], signed: [] };
  const scanBoxes = options.scan === undefined ? [V2_HUB, V1_HUB] : options.scan;
  const ctx: ActionContext = {
    config,
    remote: fakeRemote(answers, calls),
    ledger: new Ledger(config.stateDir),
    scan: scanBoxes ? fakeScan(scanBoxes, calls, options.spent) : null,
    sign: async (unsigned, _prepared, more) => (calls.signed.push({ unsigned, more }), '{"id":"signed"}'),
  };
  return { ctx, calls };
}

export const run = async (ctx: ActionContext, name: string, args: Record<string, unknown>) => {
  const answer = await callTool(ctx, name, args);
  return { isError: answer.isError, text: answer.content[0].text, json: answer.isError ? null : JSON.parse(answer.content[0].text) };
};

/** An order output's R6 with term `index` set to `value`. */
export function setTerm(box: TxBox, index: number, value: bigint): void {
  const regs = box.additionalRegisters as Record<string, string>;
  const terms = decodeCollLong(regs.R6) as bigint[];
  terms[index] = value;
  regs.R6 = encodeCollLong(terms);
}

/* ---------------- V2 cancels ---------------- */

export const CANCELS = ["swap", "twap", "limit", "chainHop0", "chainHop1", "chainHop1Funded"] as const;
export const cancelOf = (kind: (typeof CANCELS)[number]) => structuredClone(BUILT.cancels[kind]) as { unsigned: { inputs: (TxBox & { extension?: Record<string, string> })[]; dataInputs: TxBox[]; outputs: TxBox[] }; orderBox: TxBox };
/** The same cancel as the API makes it today (order-fee.ts). */
export const cancelToday = (kind: (typeof CANCELS)[number]) => atOrderFee(cancelOf(kind).unsigned, OWNER_TREE);
export const cancelAnswer = (kind: (typeof CANCELS)[number], more: Record<string, unknown> = {}) => {
  const { orderBox } = cancelOf(kind);
  const unsigned = cancelToday(kind);
  const exitFeeRaw = unsigned.outputs.some((box) => box.value === "22000000" && box.ergoTree !== OWNER_TREE) ? "22000000" : "0";
  return { kind: "cancel", venue: "lithos-v2", boxId: orderBox.boxId, exitFeeRaw, txId: "b".repeat(64), unsigned, ...more };
};
