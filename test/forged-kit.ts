// What the hostile endpoint tests stand on: a throwaway key wallet in a temp directory, a real swap build
// re-keyed to it, and a fake endpoint, ErgoScan and relay. Nothing here touches the network; nothing is sent.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionContext } from "../src/actions.ts";
import { ACTIONS, readConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { Ledger } from "../src/ledger.ts";
import { RemoteRefusal, type Remote } from "../src/remote.ts";
import { callTool } from "../src/server.ts";
import { generateEntropy } from "../src/wallet/bip39.ts";
import type { ErgoScan, ScanBox } from "../src/wallet/ergoscan.ts";
import { eip12Box } from "../src/wallet/key.ts";
import { createWallet } from "../src/wallet/store.ts";
import { decodePool } from "../src/shared/venues/amm-v2/decode.ts";
import { addressTree, boxIdOf, type TxBox } from "../src/shared/sign-check-model.ts";
import { fixturePath } from "./paths.ts";
import { atMinFee } from "./fixtures/min-fee.ts";

export const SIGUSD = "03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04";
export const CRUX = "00b42b41cb438c41d0139aa8432eb5eeb70d5a02d3df891f880d5fe08670c365";
export const ERG_TO_SIGUSD = "ERG to SigUSD 1 ERG";
/** A token as the sold asset: 50 CRUX sold for ERG. */
export const CRUX_TO_ERG = "Pool: CRUX to ERG 50 CRUX";

const PREFIX = "agent-forged-test-";
const SCRATCH: string[] = [];
/** Removes what this file made, and only that: temp directories with its own prefix. */
export function cleanup(): void {
  for (const dir of SCRATCH) if (dir.startsWith(join(tmpdir(), PREFIX))) rmSync(dir, { recursive: true, force: true });
}

const PASSWORD = `pw-${randomBytes(12).toString("hex")}`;

export interface Made {
  dir: string;
  tree: string;
  env: Record<string, string>;
}

export function makeWallet(label: string, policy: Parameters<typeof createWallet>[1]["policy"] = {}): Made {
  const root = mkdtempSync(join(tmpdir(), `${PREFIX}${label.replace(/[^a-z0-9-]/gi, "-")}-`));
  SCRATCH.push(root);
  const dir = join(root, "wallet");
  const made = createWallet(dir, { password: PASSWORD, policy: { maxErgPerTx: "5", maxErgPerDay: "20", actions: [...ACTIONS], ...policy }, entropy: generateEntropy(), scryptN: 1 << 14 });
  const passwordFile = join(root, "password");
  writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  return { dir, tree: addressTree(made.address) as string, env: { ERGODEX_AGENT_SIGNER: "key", ERGODEX_AGENT_WALLET: dir, ERGODEX_AGENT_MODE: "live", ERGODEX_WALLET_PASSWORD_FILE: passwordFile } };
}

interface Fixture {
  label: string;
  shown: { assetIn: string; amountIn: string; assetOut: string | null; minOut: string | null; venues: string[] };
  unsigned: { inputs: (TxBox & { extension?: Record<string, string> })[]; dataInputs: TxBox[]; outputs: TxBox[] };
}
const FIXTURES: Fixture[] = JSON.parse(readFileSync(fixturePath("swap-builds.json"), "utf8"));
const HEADERS = (JSON.parse(readFileSync(fixturePath("ergoscan-headers-1939488.json"), "utf8")) as { items: Record<string, unknown>[] }).items;
const NOW = Number(HEADERS[0].timestamp) + 60_000;
const FIXTURE_WALLET = `0008cd02${"5e".repeat(32)}`;

function rekey(tree: string, label: string): Fixture {
  const f = structuredClone(FIXTURES.find((item) => item.label === label) as Fixture);
  for (const input of f.unsigned.inputs) {
    if (input.ergoTree !== FIXTURE_WALLET) continue;
    input.ergoTree = tree;
    input.boxId = boxIdOf(input) as string;
  }
  for (const output of f.unsigned.outputs) if (output.ergoTree === FIXTURE_WALLET) output.ergoTree = tree;
  f.unsigned = atMinFee(f.unsigned, tree);
  return f;
}

function swapBuild(f: Fixture) {
  const legs = [];
  for (const input of f.unsigned.inputs) {
    const shape = (box: TxBox, boxId: string) => ({ ...box, boxId, value: String(box.value), creationHeight: Number(box.creationHeight), assets: (box.assets ?? []).map((a) => ({ tokenId: a.tokenId, amount: String(a.amount) })), additionalRegisters: box.additionalRegisters ?? {} });
    const pool = decodePool(shape(input, String(input.boxId)));
    if (!pool) continue;
    const after = decodePool(shape(f.unsigned.outputs.find((box) => box.assets?.[0]?.tokenId === pool.poolId) as TxBox, "0".repeat(64)));
    const dx = (after?.xRaw ?? 0n) - pool.xRaw;
    const dy = (after?.yRaw ?? 0n) - pool.yRaw;
    legs.push({ venueId: pool.venueId, poolId: pool.poolId, amountInRaw: f.shown.amountIn, amountOutRaw: (dx > 0n ? -dy : -dx).toString(), priceImpactBps: 4 });
  }
  const out = legs.reduce((sum, leg) => sum + BigInt(leg.amountOutRaw), 0n);
  return { kind: "swap", quote: { assetIn: f.shown.assetIn, assetOut: f.shown.assetOut, amountInRaw: f.shown.amountIn, amountOutRaw: out.toString(), minOutRaw: f.shown.minOut, slippageBps: 50, legs }, unsigned: f.unsigned };
}

/** The endpoint, ErgoScan and the relay around one build. */
export class World {
  readonly fixture: Fixture;
  submits: string[] = [];

  constructor(tree: string, label: string = ERG_TO_SIGUSD) {
    this.fixture = rekey(tree, label);
  }

  remote(): Remote {
    const build = swapBuild(this.fixture);
    const answer = (name: string, args: Record<string, unknown>): unknown => {
      if (name === "get_quote") return { amountOutRaw: build.quote.amountOutRaw, minOutRaw: build.quote.minOutRaw };
      if (name === "build_swap") return structuredClone(build);
      if (name === "get_block_headers") return { headers: HEADERS };
      if (name === "submit_signed_tx") {
        const txId = (JSON.parse(String(args.tx)) as { id: string }).id;
        this.submits.push(txId);
        return { txId };
      }
      if (name === "get_tx_status") return { status: "pending", height: null };
      throw new RemoteRefusal(`${name}: not here`);
    };
    return {
      tools: async () => [{ name: "get_quote", annotations: { readOnlyHint: true } }, { name: "build_swap" }, { name: "submit_signed_tx" }],
      call: async (name, args) => {
        // A turn of the event loop, as a real call takes: two callers that are not serialized would overlap here.
        await new Promise((resolve) => setImmediate(resolve));
        return answer(name, args);
      },
    };
  }

  scan(): ErgoScan {
    const boxes = this.fixture.unsigned.inputs;
    const view = (box: TxBox): ScanBox => ({ ...eip12Box(box), spentTransactionId: null, mainChain: true, settlementHeight: 1_939_000 });
    return {
      base: "https://scan.example",
      box: async (id) => {
        const box = boxes.find((item) => item.boxId === id);
        return box ? view(box) : null;
      },
      headers: async () => HEADERS,
      pendingSpends: async () => new Set(),
      balance: async () => ({ nanoErgs: "100000000000", tokens: [] }),
      pending: async () => ({ transactions: 0, spent: new Set<string>(), received: [], complete: true }),
      unspent: async () => boxes.map(view),
      history: async () => [],
      submit: async (text) => (JSON.parse(text) as { id: string }).id,
      txStatus: async () => ({ status: "pending", height: null }),
    };
  }
}

export interface Proc {
  ctx: ActionContext;
  /** Signatures this process asked its signer for. */
  signs: { count: number };
}

/** The real wiring of context.ts for the wallet over the world's fakes. */
export function startProc(w: Made, world: World): Proc {
  const ctx = createContext(w.env, readConfig(w.env), { remote: world.remote(), scan: world.scan(), now: () => NOW, write: () => undefined });
  ctx.ledger = new Ledger(ctx.config.stateDir, () => NOW);
  const signs = { count: 0 };
  const sign = ctx.sign;
  ctx.sign = (unsigned, prepared, more) => {
    signs.count += 1;
    return sign(unsigned, prepared, more);
  };
  return { ctx, signs };
}

export async function tool(p: Proc, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const answer = await callTool(p.ctx, name, args);
  return { isError: answer.isError, text: answer.content[0].text };
}
