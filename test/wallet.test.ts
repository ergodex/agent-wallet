// The agent's own key. Every key here is a throwaway made in a temp directory that is deleted after the
// run; the fixed phrases are public test vectors (the BIP39 reference vectors and ergo-lib's own),
// never funded. Nothing is sent anywhere: the remote, ErgoScan and the network are fakes; transactions
// are signed only to verify the signature here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createECDH, createHash, createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ErgoBoxes, Transaction } from "ergo-lib-wasm-nodejs";
import type { ActionContext } from "../src/actions.ts";
import { publicConfig, readConfig, stopFile, stopState } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { bearerMatches, loadHttpToken, startHttp } from "../src/http.ts";
import { History, Ledger } from "../src/ledger.ts";
import { RemoteRefusal, type Remote } from "../src/remote.ts";
import { callTool, listTools } from "../src/server.ts";
import { entropyToWords, generateEntropy, PhraseError, seedOf, wordsToEntropy } from "../src/wallet/bip39.ts";
import { assertOwnIds, checkHeaders, checkSwapPrice, CheckRefusal, constantProductOut } from "../src/wallet/checks.ts";
import { afterPending, createErgoScan, parseExact, ScanError, type ErgoScan, type ScanBox, type ScanPending } from "../src/wallet/ergoscan.ts";
import { deriveKey, eip12Box, signWithKey, unreadableTree } from "../src/wallet/key.ts";
import { createKeySigner, redactPhrases } from "../src/wallet/keysigner.ts";
import { assertSealed, checkWalletDir, createWallet, credentialPassword, defaultPolicy, loadPassword, openWallet, policyFingerprint, readKeystore, resealPolicy, unseal, WalletError, withSecret } from "../src/wallet/store.ts";
import { executeSweep, planSweep, prepareSweep } from "../src/wallet/sweep.ts";
import { ENGLISH, ENGLISH_SHA256 } from "../src/wallet/words.ts";
import { decodePool } from "../src/shared/venues/amm-v2/decode.ts";
import { bytesToHex, intConstant, parseTree, templateHex, writeVlq } from "../src/shared/venues/sigma.ts";
import { base58Encode, blake2b } from "../src/shared/hash.ts";
import { addressTree, boxIdOf, ERG_ID, type TxBox } from "../src/shared/sign-check-model.ts";
import { MINER_FEE_TREE } from "../src/shared/sign-check-ops.ts";
import { CLI, CLI_FLAGS, fixturePath } from "./paths.ts";
import { atMinFee } from "./fixtures/min-fee.ts";


/* ---------------- Throwaway directories, deleted after the run ---------------- */

const SCRATCH: string[] = [];
const scratch = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `agent-wallet-test-${label}-`));
  SCRATCH.push(dir);
  return dir;
};
after(() => {
  for (const dir of SCRATCH) {
    // Only what this file made: a temp directory with this file's prefix.
    if (dir.startsWith(join(tmpdir(), "agent-wallet-test-"))) rmSync(dir, { recursive: true, force: true });
  }
});

const FAST = 1 << 14;
const PASSWORD = `pw-${randomBytes(12).toString("hex")}`;

interface Made {
  dir: string;
  address: string;
  tree: string;
  entropy: Buffer;
  passwordFile: string;
  env: Record<string, string>;
}

/** A throwaway wallet in a temp dir: its entropy is kept by the test only to prove it never leaks. */
function makeWallet(label: string, policy: Parameters<typeof createWallet>[1]["policy"] = {}, mode: "live" | "dry-run" = "live"): Made {
  const root = scratch(label);
  const dir = join(root, "wallet");
  const entropy = generateEntropy();
  const made = createWallet(dir, { password: PASSWORD, policy: { maxErgPerTx: "5", maxErgPerDay: "20", ...policy }, entropy, scryptN: FAST });
  const passwordFile = join(root, "password");
  writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  const env = { ERGODEX_AGENT_SIGNER: "key", ERGODEX_AGENT_WALLET: dir, ERGODEX_AGENT_MODE: mode, ERGODEX_WALLET_PASSWORD_FILE: passwordFile };
  return { dir, address: made.address, tree: addressTree(made.address) as string, entropy, passwordFile, env };
}

/* ---------------- An independent BIP32 (node:crypto only), to cross-check EIP-3 ---------------- */

const CURVE_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const pubOf = (key: Buffer) => {
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(key);
  return ecdh.getPublicKey(null, "compressed") as Buffer;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
function bip32(seed: Buffer, path: number[]): Buffer {
  let I = createHmac("sha512", "Bitcoin seed").update(seed).digest();
  let key = I.subarray(0, 32);
  let chain = I.subarray(32);
  for (const index of path) {
    const data = index >= 0x80000000 ? Buffer.concat([Buffer.from([0]), key, u32(index)]) : Buffer.concat([pubOf(key), u32(index)]);
    I = createHmac("sha512", chain).update(data).digest();
    const child = (BigInt(`0x${I.subarray(0, 32).toString("hex")}`) + BigInt(`0x${key.toString("hex")}`)) % CURVE_N;
    key = Buffer.from(child.toString(16).padStart(64, "0"), "hex");
    chain = I.subarray(32);
  }
  return key;
}
const H = 0x80000000;
const EIP3 = [44 + H, 429 + H, 0 + H, 0, 0];
const p2pkOf = (pub: Buffer) => {
  const head = Uint8Array.from([0x01, ...pub]);
  return base58Encode(Uint8Array.from([...head, ...blake2b(head).subarray(0, 4)]));
};

/* ---------------- Fixtures: real swap builds, re-keyed to a throwaway wallet ---------------- */

interface Fixture {
  label: string;
  shown: { assetIn: string; amountIn: string; assetOut: string | null; minOut: string | null; venues: string[] };
  unsigned: { inputs: (TxBox & { extension?: Record<string, string> })[]; dataInputs: TxBox[]; outputs: TxBox[] };
}
const FIXTURES: Fixture[] = JSON.parse(readFileSync(fixturePath("swap-builds.json"), "utf8"));
const HEADERS = (JSON.parse(readFileSync(fixturePath("ergoscan-headers-1939488.json"), "utf8")) as { items: Record<string, unknown>[] }).items;
const NOW = Number(HEADERS[0].timestamp) + 60_000;
const FIXTURE_WALLET = `0008cd02${"5e".repeat(32)}`;
const SIGUSD = "03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04";
const LIT = "c1980d829988229516430a47a5eca376060b6ce859616db0936e78ab25cb6de7";
const BURN = "a399dcd79a68eea82df4e9b30a11c61a96a671e767924c0cef2148fec9270df6";
/** The V3 config box's NFT (the mainnet-staging deployment the pinned V3 shell reads). */
const CL_CONFIG_NFT = "289c9c0e8a394769cf5b9622546e58b263d20dd2504eabdcaa01515bf149da8b";

/** A fixture's build with the synthetic wallet replaced by `tree`: wallet inputs get the ids of their new content. */
function rekey(label: string, tree: string): Fixture {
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

/** The quote's legs as the remote writes them, read from the pool boxes and their successors in the build. */
function legsOf(f: Fixture): { venueId: string; poolId: string; amountInRaw: string; amountOutRaw: string; priceImpactBps: number }[] {
  const legs = [];
  for (const input of f.unsigned.inputs) {
    const pool = decodePool({ ...input, boxId: String(input.boxId), value: String(input.value), creationHeight: Number(input.creationHeight), assets: (input.assets ?? []).map((a) => ({ tokenId: a.tokenId, amount: String(a.amount) })), additionalRegisters: input.additionalRegisters ?? {} });
    if (!pool) continue;
    const next = f.unsigned.outputs.find((box) => box.assets?.[0]?.tokenId === pool.poolId) as TxBox;
    const after = decodePool({ ...next, boxId: "0".repeat(64), value: String(next.value), creationHeight: Number(next.creationHeight), assets: (next.assets ?? []).map((a) => ({ tokenId: a.tokenId, amount: String(a.amount) })), additionalRegisters: next.additionalRegisters ?? {} });
    const dx = (after?.xRaw ?? 0n) - pool.xRaw;
    const dy = (after?.yRaw ?? 0n) - pool.yRaw;
    legs.push({ venueId: pool.venueId, poolId: pool.poolId, amountInRaw: (dx > 0n ? dx : dy).toString(), amountOutRaw: (dx > 0n ? -dy : -dx).toString(), priceImpactBps: 4 });
  }
  return legs;
}

function swapBuild(f: Fixture, legs = legsOf(f)) {
  // A single-leg swap's leg sells the whole amount (fees on top count against the limits, not the pool).
  if (legs.length === 1) legs[0].amountInRaw = f.shown.amountIn;
  const out = legs.reduce((sum, leg) => sum + BigInt(leg.amountOutRaw), 0n);
  return { kind: "swap", quote: { assetIn: f.shown.assetIn, assetOut: f.shown.assetOut, amountInRaw: f.shown.amountIn, amountOutRaw: out.toString(), minOutRaw: f.shown.minOut, slippageBps: 50, legs }, unsigned: f.unsigned };
}

/* ---------------- Fakes: the remote endpoint and ErgoScan ---------------- */

interface Calls {
  remote: { name: string; args: Record<string, unknown> }[];
  scan: string[];
}

function fakeRemote(answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>, calls: Calls): Remote {
  return {
    tools: async () => [{ name: "get_quote" }, { name: "get_balances" }, { name: "build_swap" }, { name: "submit_signed_tx" }, { name: "get_tx_status" }, { name: "get_block_headers" }],
    call: async (name, args) => {
      calls.remote.push({ name, args });
      const answer = answers[name];
      if (answer === undefined) throw new RemoteRefusal(`${name}: not here`);
      return typeof answer === "function" ? (answer as (a: Record<string, unknown>) => unknown)(args) : answer;
    },
  };
}

const scanBox = (box: TxBox, spent: string | null = null): ScanBox => ({
  ...eip12Box(box),
  spentTransactionId: spent,
  mainChain: true,
  settlementHeight: 1_939_000,
});

function fakeScan(boxes: TxBox[], calls: Calls, more: { spent?: Set<string>; pending?: Set<string>; waiting?: ScanPending; down?: boolean; submit?: (text: string) => string } = {}): ErgoScan {
  const fail = () => {
    if (more.down) throw new ScanError("ErgoScan is not reachable (TimeoutError)");
  };
  return {
    base: "https://scan.example",
    async box(id) {
      calls.scan.push(`box ${id.slice(0, 6)}`);
      fail();
      const box = boxes.find((item) => item.boxId === id);
      return box ? scanBox(box, more.spent?.has(id) ? "f".repeat(64) : null) : null;
    },
    async headers() {
      calls.scan.push("headers");
      fail();
      return HEADERS;
    },
    async pendingSpends() {
      calls.scan.push("pending");
      fail();
      return more.pending ?? new Set();
    },
    async pending() {
      calls.scan.push("waiting");
      fail();
      return more.waiting ?? { transactions: 0, spent: new Set<string>(), received: [], complete: true };
    },
    async balance() {
      calls.scan.push("balance");
      fail();
      return { nanoErgs: "1500000000", tokens: [{ tokenId: SIGUSD, amount: "250", name: "SigUSD", decimals: 2 }] };
    },
    async unspent() {
      calls.scan.push("unspent");
      fail();
      return boxes.map((box) => scanBox(box));
    },
    async history() {
      calls.scan.push("history");
      fail();
      return [{ txId: "c".repeat(64), height: 1_939_400, timestamp: 1 }];
    },
    async submit(text) {
      calls.scan.push("submit");
      fail();
      if (more.submit) return more.submit(text);
      return (JSON.parse(text) as { id: string }).id;
    },
    async txStatus() {
      calls.scan.push("status");
      fail();
      return { status: "pending", height: null };
    },
  };
}

interface KeyRun {
  ctx: ActionContext;
  calls: Calls;
  logs: Record<string, unknown>[];
}

/** The real wiring of context.ts for a key wallet, over fakes. */
function keyContext(w: Made, answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>, scanBoxes: TxBox[] | null, scanMore: Parameters<typeof fakeScan>[2] = {}): KeyRun {
  const calls: Calls = { remote: [], scan: [] };
  const logs: Record<string, unknown>[] = [];
  const remote = fakeRemote(answers, calls);
  const scan = scanBoxes ? fakeScan(scanBoxes, calls, scanMore) : null;
  const ctx = createContext(w.env, readConfig(w.env), { remote, scan, now: () => NOW, write: (line) => void logs.push(line) });
  return { ctx, calls, logs };
}

const run = async (ctx: ActionContext, name: string, args: Record<string, unknown>) => {
  const answer = await callTool(ctx, name, args);
  return { isError: answer.isError, text: answer.content[0].text, json: answer.isError ? null : JSON.parse(answer.content[0].text) };
};

/** Answers of the remote for a live key-wallet swap: the build, the headers, the relay, the status. */
const liveAnswers = (build: unknown) => ({
  build_swap: build,
  get_block_headers: { headers: HEADERS },
  submit_signed_tx: (args: Record<string, unknown>) => ({ txId: (JSON.parse(String(args.tx)) as { id: string }).id }),
  get_tx_status: { status: "pending", height: null },
});

/* ---------------- BIP39 ---------------- */

test("bip39: the English list is the published one, checked by hash", () => {
  assert.equal(ENGLISH.length, 2048);
  assert.equal(createHash("sha256").update(`${ENGLISH.join("\n")}\n`).digest("hex"), ENGLISH_SHA256);
  assert.equal(ENGLISH_SHA256, "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda");
});

test("bip39: the reference vectors (entropy, words, seed with their passphrase), 12 to 24 words", () => {
  // From BIP39's reference vectors, as ergo-lib carries them.
  const vectors = [
    ["c0ba5a8e914111210f2bd131f3d5e08d", "scheme spot photo card baby mountain device kick cradle pact join borrow", "ea725895aaae8d4c1cf682c1bfd2d358d52ed9f0f0591131b559e2724bb234fca05aa9c02c57407e04ee9dc3b454aa63fbff483a8b11de949624b9f1831a9612"],
    ["6d9be1ee6ebd27a258115aad99b7317b9c8d28b6d76431c3", "horn tenant knee talent sponsor spell gate clip pulse soap slush warm silver nephew swap uncle crack brave", "fd579828af3da1d32544ce4db5c73d53fc8acc4ddb1e3b251a31179cdb71e853c56d2fcb11aed39898ce6c34b10b5382772db8796e52837b54468aeb312cfc3d"],
    ["9f6a2878b2520799a44ef18bc7df394e7061a224d2c33cd015b157d746869863", "panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside", "72be8e052fc4919d2adf28d5306b5474b0069df35b02303de8c1729c9538dbb6fc2d731d5f832193cd9fb6aeecbc469594a70e3dd50811b5067f3b88b28c3e8d"],
    ["68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c", "hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length", "64c87cde7e12ecf6704ab95bb1408bef047c22db4cc7491c4271d170a1b213d20b385bc1588d9c7b38f1b39d415665b8a9030c9ec653d75e65f847d8fc1fc440"],
  ];
  for (const [entropy, words, seed] of vectors) {
    assert.equal(entropyToWords(Buffer.from(entropy, "hex")).join(" "), words);
    assert.equal(wordsToEntropy(words).toString("hex"), entropy);
    assert.equal(seedOf(Buffer.from(entropy, "hex"), "TREZOR").toString("hex"), seed);
  }
  // A new wallet: 32 bytes, 24 words, and back.
  const fresh = generateEntropy();
  assert.equal(fresh.length, 32);
  assert.equal(entropyToWords(fresh).length, 24);
  assert.deepEqual(wordsToEntropy(`  ${entropyToWords(fresh).join("   ").toUpperCase()}\n`), fresh);
});

test("bip39: a wrong phrase is refused by count, word place or checksum, never echoing a word", () => {
  // Five BIP39 words stand inside the messages themselves ("recovery phrase", "wrong checksum", "out of
  // order"): a phrase that holds one of them would look echoed when it is not, so take one without them.
  const inMessages = ["check", "cover", "order", "phrase", "wrong"];
  let words = entropyToWords(generateEntropy());
  while (words.some((word) => inMessages.includes(word))) words = entropyToWords(generateEntropy());
  const errors: string[] = [];
  for (const phrase of [words.slice(0, 23).join(" "), [...words.slice(0, 5), "zzzzz", ...words.slice(6)].join(" "), [words[1], words[0], ...words.slice(2)].join(" ")]) {
    try {
      wordsToEntropy(phrase);
      // A swap of two words can keep the checksum by chance (1 in 256): then it is a valid phrase.
      errors.push("");
    } catch (error) {
      assert.ok(error instanceof PhraseError);
      errors.push((error as Error).message);
    }
  }
  assert.match(errors[0], /has 23/);
  assert.match(errors[1], /word 6 of the phrase is not a BIP39 English word/);
  // The messages' own wording holds a few BIP39 words ("phrase", "wrong", "order"): a phrase word is not
  // echoed when it is one of those (the test failed about 1 run in 12 when the random phrase had one).
  const wording = "a recovery phrase has or words; this one has word of the phrase is not a BIP39 English word the recovery phrase has a wrong checksum: a word is mistyped or out of order";
  for (const text of errors) for (const word of [...words, "zzzzz"]) if (word.length > 4 && !wording.includes(word)) assert.ok(!text.includes(word), "an error repeats a word");
});

/* ---------------- EIP-3 ---------------- */

test("eip-3: known phrases give their known addresses (public test vectors of Ergo libraries)", () => {
  const known = deriveKey(seedOf(wordsToEntropy("slow silly start wash bundle suffer bulb ancient height spin express remind today effort helmet")));
  assert.equal(known.address, "9eatpGQdYNjTi5ZZLK7Bo7C3ms6oECPnxbQTRn6sDcBNLMYSCa8");
  known.secret.fill(0);
  // The phrase that hit the old node wallet's BIP32 bug (ergo#1627): EIP-3 wallets give this address.
  const fixed = deriveKey(seedOf(wordsToEntropy("race relax argue hair sorry riot there spirit ready fetch food hedgehog hybrid mobile pretty")));
  assert.equal(fixed.address, "9eYMpbGgBf42bCcnB2nG3wQdqPzpCCw5eB1YaWUUen9uCaW3wwm");
  fixed.secret.fill(0);
});

test("eip-3: ergo-lib's derivation equals an independent BIP32 written on node:crypto", () => {
  for (let i = 0; i < 6; i += 1) {
    const seed = seedOf(generateEntropy());
    const mine = deriveKey(seed);
    const key = bip32(seed, EIP3);
    assert.equal(mine.secret.toString("hex"), key.toString("hex"));
    assert.equal(mine.address, p2pkOf(pubOf(key)));
    mine.secret.fill(0);
  }
});

/* ---------------- Keystore and policy ---------------- */

test("keystore: round trip; only the address is in clear; files 0600 in a 0700 directory", () => {
  const w = makeWallet("roundtrip");
  assert.equal(statSync(w.dir).mode & 0o777, 0o700);
  for (const file of readdirSync(w.dir)) assert.equal(statSync(join(w.dir, file)).mode & 0o777, 0o600, file);
  const store = readKeystore(w.dir);
  assert.equal(store.address, w.address);
  assert.equal(store.path, "m/44'/429'/0'/0/0");
  assert.deepEqual(unseal(store, PASSWORD), w.entropy);
  const text = readFileSync(join(w.dir, "keystore.json"), "utf8") + readFileSync(join(w.dir, "policy.json"), "utf8");
  assert.ok(!text.includes(w.entropy.toString("hex")));
  assert.ok(!text.includes(entropyToWords(w.entropy).slice(0, 3).join(" ")));
  assert.ok(!text.includes(PASSWORD));
  assert.equal(withSecret(store, PASSWORD, (secret) => p2pkOf(pubOf(secret))), w.address);
  // The proposed limits, unless the owner says otherwise.
  const proposed = defaultPolicy(w.address);
  assert.deepEqual([proposed.maxErgPerTx, proposed.maxErgPerDay, proposed.maxTxPerDay, proposed.maxSlippageBps, proposed.maxPriceImpactBps, proposed.tokens.verified, proposed.tokens.extra.length, proposed.uncheckedVenues], ["1", "5", 20, 100, 300, true, 0, "refuse"]);
});

test("keystore: a wrong password, a changed policy, a changed seal and an edited address all refuse", () => {
  const w = makeWallet("tamper");
  const store = readKeystore(w.dir);
  assert.throws(() => unseal(store, `${PASSWORD}x`), (error: Error) => error instanceof WalletError && /wrong password/.test(error.message) && !error.message.includes(PASSWORD));
  assert.equal(openWallet(w.dir).sealed, true);
  assert.doesNotThrow(() => assertSealed(w.dir, PASSWORD));
  // The model (or anyone without the password) raises the limit in policy.json.
  const policyPath = join(w.dir, "policy.json");
  const original = readFileSync(policyPath, "utf8");
  writeFileSync(policyPath, original.replace('"maxErgPerTx": "5"', '"maxErgPerTx": "500"').replace('"maxErgPerDay": "20"', '"maxErgPerDay": "500"'), { mode: 0o600 });
  assert.equal(openWallet(w.dir).sealed, false);
  assert.throws(() => assertSealed(w.dir, PASSWORD), /changed after the owner sealed it/);
  // ... and writes the new fingerprint into the keystore too: the cipher's additional data no longer matches.
  const forged = { ...store, policy: policyFingerprint(openWallet(w.dir).policy) };
  writeFileSync(join(w.dir, "keystore.json"), JSON.stringify(forged), { mode: 0o600 });
  assert.equal(openWallet(w.dir).sealed, true);
  assert.throws(() => assertSealed(w.dir, PASSWORD), /does not open/);
  // An edited address: the key is not the address.
  const moved = { ...store, address: "9eatpGQdYNjTi5ZZLK7Bo7C3ms6oECPnxbQTRn6sDcBNLMYSCa8" };
  assert.throws(() => withSecret(moved, PASSWORD, () => 1), /does not open/);
  // Never overwritten; a short password is refused.
  writeFileSync(policyPath, original, { mode: 0o600 });
  writeFileSync(join(w.dir, "keystore.json"), JSON.stringify(store), { mode: 0o600 });
  assert.throws(() => createWallet(w.dir, { password: PASSWORD, scryptN: FAST }), /never overwritten/);
  assert.throws(() => createWallet(join(scratch("short"), "w"), { password: "short", scryptN: FAST }), /at least 12/);
});

test("keystore: files and directories others can read or write refuse to load", () => {
  const w = makeWallet("modes");
  const keystore = join(w.dir, "keystore.json");
  chmodSync(keystore, 0o644);
  assert.throws(() => openWallet(w.dir), /keystore is readable by others \(mode 644\)/);
  chmodSync(keystore, 0o600);
  chmodSync(join(w.dir, "policy.json"), 0o666);
  assert.throws(() => openWallet(w.dir), /policy file is writable by others/);
  chmodSync(join(w.dir, "policy.json"), 0o600);
  chmodSync(w.dir, 0o777);
  assert.throws(() => checkWalletDir(w.dir), /directory is writable by others/);
  chmodSync(w.dir, 0o700);
  chmodSync(w.passwordFile, 0o640);
  assert.throws(() => loadPassword(w.env), /password file is readable by others/);
  // Live mode does not start on such a file.
  assert.throws(() => createContext(w.env, readConfig(w.env), { remote: fakeRemote({}, { remote: [], scan: [] }), scan: null }), /password file is readable by others/);
  chmodSync(w.passwordFile, 0o600);
  assert.equal(loadPassword(w.env), PASSWORD);
  // A systemd credential (LoadCredential=) is root:root 0440 in the unit's private directory: accepted
  // there, and only without write or access for others. An explicit password file keeps the 0600 rule.
  const credentials = scratch("credentials");
  const credential = join(credentials, "wallet-password");
  writeFileSync(credential, `${PASSWORD}\n`, { mode: 0o440 });
  chmodSync(credential, 0o440);
  assert.equal(loadPassword({ CREDENTIALS_DIRECTORY: credentials }), PASSWORD);
  assert.throws(() => loadPassword({ ERGODEX_WALLET_PASSWORD_FILE: credential }), /readable by others \(mode 440\)/);
  chmodSync(credential, 0o444);
  assert.throws(() => loadPassword({ CREDENTIALS_DIRECTORY: credentials }), /not a private systemd credential \(mode 444\)/);
  chmodSync(credential, 0o460);
  assert.throws(() => loadPassword({ CREDENTIALS_DIRECTORY: credentials }), /not a private systemd credential/);
  const tokenCredential = join(credentials, "http-token");
  writeFileSync(tokenCredential, `${"ab".repeat(32)}\n`, { mode: 0o440 });
  chmodSync(tokenCredential, 0o440);
  assert.equal(loadHttpToken({ CREDENTIALS_DIRECTORY: credentials }), "ab".repeat(32));
  // The owner's terminal commands (policy-set, sweep) take the password from that credential when they
  // run with it, and ask for it otherwise.
  chmodSync(credential, 0o440);
  assert.equal(credentialPassword({ CREDENTIALS_DIRECTORY: credentials }), PASSWORD);
  assert.equal(credentialPassword({}), null);
  assert.equal(credentialPassword({ CREDENTIALS_DIRECTORY: scratch("no-credential") }), null);
  chmodSync(credential, 0o444);
  assert.throws(() => credentialPassword({ CREDENTIALS_DIRECTORY: credentials }), /not a private systemd credential/);
  // A link in place of the keystore is not followed.
  const linked = join(scratch("link"), "wallet");
  createWallet(linked, { password: PASSWORD, scryptN: FAST });
  const real = join(linked, "keystore.json");
  const moved = join(linked, "elsewhere.json");
  writeFileSync(moved, readFileSync(real), { mode: 0o600 });
  rmSync(real);
  symlinkSync(moved, real);
  assert.throws(() => readKeystore(linked), /symbolic link/);
  // The environment cannot carry limits for a key wallet.
  assert.throws(() => readConfig({ ...w.env, ERGODEX_AGENT_MAX_ERG_PER_TX: "100" }), /sealed policy file; remove ERGODEX_AGENT_MAX_ERG_PER_TX/);
});

test("policy-set: the owner reseals new limits with the password; the address and the sweep address stay", () => {
  const owner = deriveKey(seedOf(generateEntropy()));
  owner.secret.fill(0);
  const w = makeWallet("reseal", { owner: owner.address });
  const sealed = resealPolicy(w.dir, PASSWORD, { maxErgPerTx: "2", maxErgPerDay: "8", owner: "9eatpGQdYNjTi5ZZLK7Bo7C3ms6oECPnxbQTRn6sDcBNLMYSCa8", address: "9eatpGQdYNjTi5ZZLK7Bo7C3ms6oECPnxbQTRn6sDcBNLMYSCa8" });
  assert.equal(sealed.policy.maxErgPerTx, "2");
  assert.equal(sealed.policy.owner, owner.address);
  assert.equal(sealed.policy.address, w.address);
  assert.doesNotThrow(() => assertSealed(w.dir, PASSWORD));
  assert.throws(() => resealPolicy(w.dir, "wrong password!!", { maxErgPerTx: "3" }), /does not open/);
});

/* ---------------- Signing ---------------- */

test("signing: a synthetic transaction is signed and every proof verifies; another key cannot sign it", () => {
  const w = makeWallet("sign");
  const box = { transactionId: "ab".repeat(32), index: 1, value: "3000000000", ergoTree: w.tree, creationHeight: 1_939_000, assets: [{ tokenId: SIGUSD, amount: "1234" }], additionalRegisters: {} } as TxBox;
  box.boxId = boxIdOf(box) as string;
  const unsigned = {
    inputs: [{ ...box, extension: {} }],
    dataInputs: [],
    outputs: [
      { value: "2998000000", ergoTree: w.tree, creationHeight: 1_939_488, assets: [{ tokenId: SIGUSD, amount: "1234" }], additionalRegisters: {} },
      { value: "2000000", ergoTree: MINER_FEE_TREE, creationHeight: 1_939_488, assets: [], additionalRegisters: {} },
    ],
  };
  const signed = withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned, inputs: [eip12Box(box)], dataInputs: [], headers: HEADERS }));
  const tx = Transaction.from_json(signed.text);
  assert.equal(tx.id().to_str(), signed.txId);
  assert.equal(tx.inputs().len(), 1);
  // Another throwaway key holds no secret for this box.
  const other = makeWallet("sign-other");
  assert.throws(() => withSecret(readKeystore(other.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned, inputs: [eip12Box(box)], dataInputs: [], headers: HEADERS })), (error: Error) => /could not sign/.test(error.message) && !/[0-9a-f]{64}/.test(error.message));
});

/** The fixture headers moved to `height` (newest): the context of a build made at that height. */
const headersAt = (height: number) => HEADERS.map((header, i) => ({ ...header, height: height - i }));

test("signing: a real swap build re-keyed to a throwaway wallet signs, pool input and all, and verifies", () => {
  const w = makeWallet("swap-sign");
  for (const label of ["ERG to SigUSD 1 ERG", "CRUX to SigUSD 2000 CRUX", "ERG to CRUX 4 ERG"]) {
    const f = rekey(label, w.tree);
    // A Full range pool takes its successor only within a few blocks of HEIGHT: the context is the build's own time.
    const built = Math.max(...f.unsigned.outputs.map((box) => Number(box.creationHeight)));
    const signed = withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned: f.unsigned, inputs: f.unsigned.inputs.map(eip12Box), dataInputs: f.unsigned.dataInputs.map(eip12Box), headers: headersAt(built + 1) }));
    assert.match(signed.txId, /^[0-9a-f]{64}$/, label);
    assert.equal(Transaction.from_json(signed.text).inputs().len(), f.unsigned.inputs.length);
  }
  // The same CP build against today's headers, months later: the pool's own script says no, and nothing is signed.
  const late = rekey("CRUX to SigUSD 2000 CRUX", w.tree);
  assert.throws(() => withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned: late.unsigned, inputs: late.unsigned.inputs.map(eip12Box), dataInputs: late.unsigned.dataInputs.map(eip12Box), headers: HEADERS })), /could not sign this transaction \(.*reduced to false/);
});

test("box ids: a box whose content is not its id is refused here, and by ergo-lib when it parses", () => {
  const w = makeWallet("ids");
  const f = rekey("CRUX to SigUSD 2000 CRUX", w.tree);
  assert.doesNotThrow(() => assertOwnIds(f.unsigned));
  const lied = structuredClone(f.unsigned);
  lied.inputs[1].value = String(BigInt(lied.inputs[1].value) + 1n);
  assert.throws(() => assertOwnIds(lied), (error: Error) => error instanceof CheckRefusal && /input 1 is not the box it names/.test(error.message));
  const data = structuredClone(f.unsigned);
  data.dataInputs[0].additionalRegisters = { ...data.dataInputs[0].additionalRegisters, R4: "0400" };
  assert.throws(() => assertOwnIds(data), /data input 0 is not the box it names/);
  assert.throws(() => ErgoBoxes.from_boxes_json([eip12Box(lied.inputs[1])]));
  assert.throws(() => withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned: lied, inputs: lied.inputs.map(eip12Box), dataInputs: lied.dataInputs.map(eip12Box), headers: HEADERS })), /could not sign/);
});

test("price: each constant-product leg is the pool box's own output, real V2 and Full range builds included", () => {
  for (const label of ["ERG to SigUSD 1 ERG", "ERG to RSN 3 ERG", "CRUX to ERG 10 CRUX", "GORT to DORT 50 GORT", "CRUX to SigUSD 2000 CRUX"]) {
    const f = rekey(label, FIXTURE_WALLET);
    const build = swapBuild(f);
    const checked = checkSwapPrice(build.quote, f.unsigned.inputs, 100, "refuse");
    assert.ok(checked.legs.every((leg) => leg.checked && leg.deviationBps !== null && leg.deviationBps <= 1), label);
  }
  const f = rekey("ERG to RSN 3 ERG", FIXTURE_WALLET);
  const quote = swapBuild(f).quote;
  const leg = quote.legs[0];
  const under = { ...quote, legs: [{ ...leg, amountOutRaw: ((BigInt(leg.amountOutRaw) * 97n) / 100n).toString() }] };
  assert.throws(() => checkSwapPrice(under, f.unsigned.inputs, 100, "refuse"), /bps under it, over the owner's cap of 100 bps/);
  assert.doesNotThrow(() => checkSwapPrice(under, f.unsigned.inputs, 500, "refuse"));
  const over = { ...quote, legs: [{ ...leg, amountOutRaw: (BigInt(leg.amountOutRaw) + 50n).toString() }] };
  assert.throws(() => checkSwapPrice(over, f.unsigned.inputs, 100, "refuse"), /more than the pool box the transaction spends pays/);
  const elsewhere = { ...quote, legs: [{ ...leg, poolId: "e".repeat(64) }] };
  assert.throws(() => checkSwapPrice(elsewhere, f.unsigned.inputs, 100, "refuse"), /does not spend pool/);
  // A V3 leg that names no position: refused by the key wallet's default policy, passed (and marked unchecked) when the owner allows it.
  const mixed = rekey("ERG to CRUX 4 ERG", FIXTURE_WALLET);
  const legs = [...legsOf(mixed), { venueId: "cl-v1", poolId: null as unknown as string, amountInRaw: "0", amountOutRaw: "0", priceImpactBps: 4 }];
  const total = legs.reduce((sum, item) => sum + BigInt(item.amountInRaw), 0n);
  const mixedQuote = { assetIn: ERG_ID, assetOut: mixed.shown.assetOut, amountInRaw: total.toString(), legs };
  assert.throws(() => checkSwapPrice(mixedQuote, mixed.unsigned.inputs, 100, "refuse"), /the quote's cl-v1 leg names no pool or amounts to check/);
  assert.deepEqual(checkSwapPrice(mixedQuote, mixed.unsigned.inputs, 100, "allow").legs.map((row) => [row.venueId, row.checked]), [["amm-v2", true], ["cp-v1", true], ["cl-v1", false]]);
  assert.equal(constantProductOut(1000n, 1000n, 10n, 997, 1000), 9n);
});

/* ---------------- Real builds through Lithos, V3 ranges and the SigmaUSD bank ---------------- */

interface VenueBuild {
  label: string;
  quote: { assetIn: string; assetOut: string; amountInRaw: string; amountOutRaw: string; minOutRaw: string; legs: { venueId: string; poolId: string; amountInRaw: string; amountOutRaw: string }[] };
  inputs: TxBox[];
  dataInputs: TxBox[];
  successors: TxBox[];
}
const VENUE_BUILDS: VenueBuild[] = (JSON.parse(readFileSync(fixturePath("route-venues-2026-12-17.json"), "utf8")) as { builds: VenueBuild[] }).builds;
/** `tree` with constant `index` replaced by `raw` (the size rewritten): the same template, one constant changed. */
function withConstant(tree: string, index: number, raw: Uint8Array): string {
  const parsed = parseTree(tree);
  const constants = parsed.constants.map((constant, i) => (i === index ? raw : constant.raw));
  const body = [...writeVlq(BigInt(constants.length)), ...constants.flatMap((constant) => [...constant]), ...parsed.proposition];
  const size = (parsed.header & 0x08) !== 0 ? [...writeVlq(BigInt(body.length))] : [];
  return bytesToHex(Uint8Array.from([parsed.header, ...size, ...body]));
}
const venueBuild = (label: string) => structuredClone(VENUE_BUILDS.find((item) => item.label === label) as VenueBuild);
const withLeg = (b: VenueBuild, index: number, change: Record<string, string>) => ({ ...b.quote, legs: b.quote.legs.map((leg, i) => (i === index ? { ...leg, ...change } : leg)) });
const times = (raw: string, num: bigint, den: bigint) => ((BigInt(raw) * num) / den).toString();

test("price: real Lithos, V3 and bank legs of real builds are the outputs of the boxes those transactions spend", () => {
  assert.equal(VENUE_BUILDS.length, 7);
  for (const b of VENUE_BUILDS) {
    // The fixture's boxes are the chain's: each hashes to its id.
    assert.doesNotThrow(() => assertOwnIds({ inputs: b.inputs, dataInputs: b.dataInputs }), b.label);
    const checked = checkSwapPrice(b.quote, b.inputs, 100, "refuse", b.dataInputs);
    assert.deepEqual(checked.legs.map((row) => [row.venueId, row.checked, row.poolOutRaw]), b.quote.legs.map((leg) => [leg.venueId, true, leg.amountOutRaw]), b.label);
  }
  // The ERG to LIT 0.5 ERG the agent refused: the pool pays 109.975452923 LIT, and the real transaction's
  // pool successor gives exactly that much LIT away.
  const lit = venueBuild("ERG to LIT 0.5 ERG");
  assert.equal(lit.quote.legs[0].venueId, "lithos-v1");
  const before = BigInt(lit.inputs[0].assets?.[1].amount as string);
  const after = BigInt(lit.successors[0].assets?.[1].amount as string);
  assert.equal((before - after).toString(), "109975452923");
  assert.equal(checkSwapPrice(lit.quote, lit.inputs, 100, "refuse").legs[0].deviationBps, 0);
});

test("price: a Lithos leg that pays more than its pool, too far under it, or on another contract is refused", () => {
  for (const label of ["ERG to LIT 0.5 ERG", "LIT to ERG 100 LIT", "LIT to RSN 1000 LIT"]) {
    const b = venueBuild(label);
    const out = b.quote.legs[0].amountOutRaw;
    assert.throws(() => checkSwapPrice(withLeg(b, 0, { amountOutRaw: (BigInt(out) + 2n).toString() }), b.inputs, 100, "refuse"), /on Lithos pool [0-9a-f]{8}\.\.\., more than the pool box the transaction spends pays/, label);
    assert.throws(() => checkSwapPrice(withLeg(b, 0, { amountOutRaw: times(out, 97n, 100n) }), b.inputs, 100, "refuse"), /bps under it, over the owner's cap of 100 bps/, label);
    assert.doesNotThrow(() => checkSwapPrice(withLeg(b, 0, { amountOutRaw: times(out, 97n, 100n) }), b.inputs, 500, "refuse"), label);
    // One raw unit over is rounding.
    assert.doesNotThrow(() => checkSwapPrice(withLeg(b, 0, { amountOutRaw: (BigInt(out) + 1n).toString() }), b.inputs, 100, "refuse"), label);
  }
  const b = venueBuild("ERG to LIT 0.5 ERG");
  // The same template with another fee denominator (10000 to 1000): not the pinned contract.
  const forged = structuredClone(b.inputs);
  const denominator = parseTree(forged[0].ergoTree).constants.findIndex((constant) => bytesToHex(constant.raw) === "04a09c01");
  forged[0].ergoTree = withConstant(forged[0].ergoTree, denominator, intConstant(1000));
  assert.equal(templateHex(forged[0].ergoTree), templateHex(b.inputs[0].ergoTree));
  assert.throws(() => checkSwapPrice(b.quote, forged, 100, "refuse"), /Lithos pool c0b21ac5\.\.\. the transaction spends is not a pool of the pinned Lithos contract/);
  // A V2 pool named as a Lithos leg, and a Lithos pool named as a V2 leg.
  const v2 = rekey("ERG to RSN 3 ERG", FIXTURE_WALLET);
  const v2Pool = v2.unsigned.inputs.find((input) => input.ergoTree !== FIXTURE_WALLET) as TxBox;
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { poolId: v2Pool.assets?.[0].tokenId as string }), [v2Pool], 100, "refuse"), /is not a pool of the pinned Lithos contract/);
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { venueId: "amm-v2" }), b.inputs, 100, "refuse"), /pool c0b21ac5\.\.\. the transaction spends is not a amm-v2 pool/);
  // A pool the transaction does not spend, a pair the pool does not trade.
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { poolId: "e".repeat(64) }), b.inputs, 100, "refuse"), /does not spend Lithos pool eeeeeeee\.\.\./);
  assert.throws(() => checkSwapPrice({ ...b.quote, assetOut: SIGUSD }, b.inputs, 100, "refuse"), /Lithos pool c0b21ac5\.\.\. does not trade ERG for 03faf2cb\.\.\./);
});

test("price: a V3 leg is read on its position under the pinned shell, with the config box's protocol fee", () => {
  for (const label of ["ERG to BURN 1 ERG", "ERG to BURN 50 ERG", "ERG to rsBTC 300 ERG"]) {
    const b = venueBuild(label);
    const at = b.quote.legs.findIndex((leg) => leg.venueId === "cl-v1");
    const out = b.quote.legs[at].amountOutRaw;
    assert.throws(() => checkSwapPrice(withLeg(b, at, { amountOutRaw: (BigInt(out) + 2n).toString() }), b.inputs, 100, "refuse", b.dataInputs), /on V3 position [0-9a-f]{8}\.\.\., more than the position box the transaction spends pays/, label);
    assert.throws(() => checkSwapPrice(withLeg(b, at, { amountOutRaw: times(out, 97n, 100n) }), b.inputs, 100, "refuse", b.dataInputs), /bps under it, over the owner's cap of 100 bps/, label);
  }
  const b = venueBuild("ERG to BURN 1 ERG");
  // Without the config box (the protocol fee) nothing is priced; a config box without its NFT is no config.
  assert.throws(() => checkSwapPrice(b.quote, b.inputs, 100, "refuse"), /does not read the V3 config box/);
  const unnamed = structuredClone(b.dataInputs);
  unnamed[0].assets = [];
  assert.throws(() => checkSwapPrice(b.quote, b.inputs, 100, "refuse", unnamed), /does not read the V3 config box/);
  // The protocol fee is read from the config box, not assumed: at no fee the position pays about 10 bps more.
  assert.equal(checkSwapPrice(b.quote, b.inputs, 5, "refuse", b.dataInputs).legs[0].deviationBps, 0);
  const free = structuredClone(b.dataInputs);
  free[0].additionalRegisters = { ...free[0].additionalRegisters, R5: "1106000000000000" };
  assert.throws(() => checkSwapPrice(b.quote, b.inputs, 5, "refuse", free), /bps under it, over the owner's cap of 5 bps/);
  // The same position under another tree (a retired shell): refused.
  const retired = structuredClone(b.inputs);
  retired[0].ergoTree = `${retired[0].ergoTree.slice(0, -2)}00`;
  assert.throws(() => checkSwapPrice(b.quote, retired, 100, "refuse", b.dataInputs), /V3 position 8d0ac661\.\.\. the transaction spends is not a position of the pinned V3 range contract/);
  assert.throws(() => checkSwapPrice({ ...b.quote, assetOut: SIGUSD }, b.inputs, 100, "refuse", b.dataInputs), /V3 position 8d0ac661\.\.\. does not trade ERG for 03faf2cb/);
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { poolId: "e".repeat(64) }), b.inputs, 100, "refuse", b.dataInputs), /does not spend V3 position eeeeeeee/);
});

test("price: a SigmaUSD bank leg is the bank box's own quote at the oracle's rate", () => {
  const b = venueBuild("SigUSD to ERG 3000 SigUSD");
  const out = b.quote.legs[0].amountOutRaw;
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { amountOutRaw: (BigInt(out) + 2n).toString() }), b.inputs, 100, "refuse", b.dataInputs), /on the SigmaUSD bank, more than the bank box the transaction spends pays/);
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { amountOutRaw: times(out, 97n, 100n) }), b.inputs, 100, "refuse", b.dataInputs), /bps under it, over the owner's cap of 100 bps/);
  assert.throws(() => checkSwapPrice(b.quote, b.inputs, 100, "refuse"), /does not read the oracle box the SigmaUSD bank prices by/);
  // Another oracle rate is another price: 6 ERG per USD instead of 6.71 pays less ERG per SigUSD than the quote.
  const oracle = structuredClone(b.dataInputs);
  assert.equal(oracle[0].additionalRegisters?.R4, "05b4dd838132");
  oracle[0].additionalRegisters = { ...oracle[0].additionalRegisters, R4: "0580f085da2c" };
  assert.throws(() => checkSwapPrice(b.quote, b.inputs, 100, "refuse", oracle), /on the SigmaUSD bank, more than the bank box the transaction spends pays/);
  const fake = structuredClone(b.inputs);
  fake[0].assets = fake[0].assets?.slice(0, 2);
  assert.throws(() => checkSwapPrice(b.quote, fake, 100, "refuse", b.dataInputs), /does not spend the SigmaUSD bank/);
  // Minting where the reserve ratio forbids it: the bank pays nothing.
  assert.throws(() => checkSwapPrice({ assetIn: ERG_ID, assetOut: SIGUSD, amountInRaw: "1000000000", legs: [{ venueId: "sigmausd", poolId: b.quote.legs[0].poolId, amountInRaw: "1000000000", amountOutRaw: "10" }] }, b.inputs, 100, "refuse", b.dataInputs), /the SigmaUSD bank pays nothing for this amount/);
});

test("price: a Machina leg is the order box's own fixed price", () => {
  const order = (JSON.parse(readFileSync(fixturePath("route-venues-2026-12-17.json"), "utf8")) as { machinaOrder: { box: TxBox } }).machinaOrder.box;
  assert.doesNotThrow(() => assertOwnIds({ inputs: [order], dataInputs: [] }));
  const FAKU = order.assets?.[0].tokenId as string;
  // 1 ERG at 32850000 nanoERG per raw unit: 30 units (30.44, floored).
  const buy = (out: string) => ({ assetIn: ERG_ID, assetOut: FAKU, amountInRaw: "1000000000", legs: [{ venueId: "machina-v1", poolId: order.boxId, amountInRaw: "1000000000", amountOutRaw: out }] });
  assert.deepEqual(checkSwapPrice(buy("30"), [order], 100, "refuse").legs.map((row) => [row.venueId, row.checked, row.poolOutRaw]), [["machina-v1", true, "30"]]);
  assert.throws(() => checkSwapPrice(buy("32"), [order], 100, "refuse"), /on Machina order 48dfa8ef\.\.\., more than the order box the transaction spends pays \(30\)/);
  // One raw unit under is forgiven as rounding, two are 6.7 % here.
  assert.doesNotThrow(() => checkSwapPrice(buy("29"), [order], 100, "refuse"));
  assert.throws(() => checkSwapPrice(buy("28"), [order], 100, "refuse"), /666 bps under it, over the owner's cap of 100 bps/);
  // Another script, an order the transaction does not spend, a side the order cannot take (it holds 0.001 ERG).
  assert.throws(() => checkSwapPrice(buy("30"), [{ ...order, ergoTree: `${order.ergoTree.slice(0, -2)}05` }], 100, "refuse"), /Machina order 48dfa8ef\.\.\. the transaction spends is not an order of the pinned Machina contract/);
  assert.throws(() => checkSwapPrice(buy("30"), [], 100, "refuse"), /does not spend Machina order 48dfa8ef/);
  assert.throws(() => checkSwapPrice({ assetIn: FAKU, assetOut: ERG_ID, amountInRaw: "10", legs: [{ venueId: "machina-v1", poolId: order.boxId, amountInRaw: "10", amountOutRaw: "300000000" }] }, [order], 100, "refuse"), /Machina order 48dfa8ef\.\.\. pays nothing for this amount/);
});

test("price: a venue this wallet does not price is named, and refused unless the owner allows unchecked venues", () => {
  const b = venueBuild("ERG to LIT 0.5 ERG");
  const other = withLeg(b, 0, { venueId: "future-v9" });
  assert.throws(() => checkSwapPrice(other, b.inputs, 100, "refuse"), /a leg of this route is on future-v9, a venue whose price this wallet cannot read .*owner's policy refuses unchecked venues \(try a smaller amount or another pair/);
  assert.deepEqual(checkSwapPrice(other, b.inputs, 100, "allow").legs.map((row) => [row.venueId, row.checked]), [["future-v9", false]]);
  // A known venue whose leg names nothing to check.
  assert.throws(() => checkSwapPrice(withLeg(b, 0, { poolId: "" }), b.inputs, 100, "refuse"), /the quote's lithos-v1 leg names no pool or amounts to check/);
});

/** A real venue build around a throwaway wallet: one wallet box in, the venue successors, any V3 protocol fee, the payout, the miner fee. */
function walletSwap(b: VenueBuild, tree: string): { kind: string; quote: VenueBuild["quote"]; unsigned: { inputs: TxBox[]; dataInputs: TxBox[]; outputs: TxBox[] } } {
  const spend = BigInt(b.quote.amountInRaw);
  const wallet: TxBox = { transactionId: "ab".repeat(32), index: 0, value: (spend + 10_000_000_000n).toString(), ergoTree: tree, creationHeight: 1_940_000, assets: [], additionalRegisters: {} };
  wallet.boxId = boxIdOf(wallet) as string;
  const venueIn = b.inputs.reduce((sum, box) => sum + BigInt(box.value), 0n);
  const venueOut = b.successors.reduce((sum, box) => sum + BigInt(box.value), 0n);
  const protocolFee = spend - (venueOut - venueIn);
  const receiver = String(b.dataInputs.find((box) => box.assets?.[0]?.tokenId === CL_CONFIG_NFT)?.additionalRegisters?.R4 ?? "").slice(4);
  const fees = protocolFee > 0n ? [{ value: protocolFee.toString(), ergoTree: receiver, creationHeight: 1_940_000, assets: [], additionalRegisters: {} }] : [];
  const payout = { value: (BigInt(wallet.value) - spend - 1_000_000n).toString(), ergoTree: tree, creationHeight: 1_940_000, assets: [{ tokenId: b.quote.assetOut, amount: b.quote.amountOutRaw }], additionalRegisters: {} };
  const miner = { value: "1000000", ergoTree: MINER_FEE_TREE, creationHeight: 1_940_000, assets: [], additionalRegisters: {} };
  return { kind: "swap", quote: b.quote, unsigned: { inputs: [...b.inputs, wallet], dataInputs: b.dataInputs, outputs: [...b.successors, ...fees, payout, miner] } };
}

/** The words the agent's key refuses a route with when its library cannot read a contract the route spends. */
const UNREADABLE = /nothing was signed: this route spends a Concentrated \(V3\) range \(8d0ac661\.\.\., input 0\), a contract this wallet's signing library cannot read yet \(a newer contract version\)\. What works instead: the same swap with ergopay: true, which a person approves in a phone wallet.*; or a smaller amount or another pair, which may route elsewhere/;
/** A tree the bundled library cannot read: a valid header byte (constants segregated), no constants, then a cut-off script. */
const BROKEN_TREE = "1000ff";

test("dry run: the swap action reads real Lithos and V3 legs on their boxes, the V3 config from the data inputs", async () => {
  const w = makeWallet("venues", { tokens: { verified: true, extra: [{ id: BURN, decimals: 0 }] } }, "dry-run");
  for (const [label, args] of [["ERG to LIT 0.5 ERG", { sell: "ERG", buy: LIT, amount: "500000000" }], ["ERG to BURN 1 ERG", { sell: "ERG", buy: BURN, amount: "1000000000" }]] as const) {
    const build = walletSwap(venueBuild(label), w.tree);
    const { ctx, calls } = keyContext(w, liveAnswers(build), build.unsigned.inputs);
    const answer = await run(ctx, "swap", args);
    assert.equal(answer.isError, false, `${label}: ${answer.text}`);
    assert.equal(answer.json.status, "dry-run");
    assert.deepEqual(answer.json.priceCheck.map((row: { venueId: string; checked: boolean; deviationBps: number }) => [row.venueId, row.checked, row.deviationBps]), [[build.quote.legs[0].venueId, true, 0]]);
    assert.equal(calls.remote.some((call) => call.name === "submit_signed_tx"), false);
  }
});

interface SignableBuild {
  label: string;
  inputs: ((TxBox & { extension: Record<string, string> }) | { wallet: true; value: string; assets: { tokenId: string; amount: string | number }[] })[];
  dataInputs: TxBox[];
  outputs: TxBox[];
}

/** A whole real build (context extensions included) with its wallet inputs as boxes of `tree` and its wallet outputs paid to `tree`. */
function signableSwap(label: string, tree: string) {
  const whole = (JSON.parse(readFileSync(fixturePath("route-venues-2026-12-17.json"), "utf8")) as { signable: { builds: SignableBuild[] } }).signable.builds.find((b) => b.label === label) as SignableBuild;
  const inputs = whole.inputs.map((input, index) => {
    if (!("wallet" in input)) return input;
    const box: TxBox & { extension: Record<string, string> } = { transactionId: "cd".repeat(32), index, value: input.value, ergoTree: tree, creationHeight: 1_940_000, assets: input.assets.map((a) => ({ tokenId: a.tokenId, amount: String(a.amount) })), additionalRegisters: {}, extension: {} };
    box.boxId = boxIdOf(box) as string;
    return box;
  });
  const outputs = whole.outputs.map((box) => (box.ergoTree === "WALLET" ? { ...box, ergoTree: tree } : box));
  return { kind: "swap", quote: venueBuild(label).quote, unsigned: atMinFee({ inputs, dataInputs: whole.dataInputs, outputs }, tree) };
}

test("live: real Lithos and V3 routes sign and are sent; a route through a contract the key's library cannot read is refused before limits and signing", async () => {
  const w = makeWallet("unreadable", { maxErgPerTx: "5", tokens: { verified: true, extra: [{ id: BURN, decimals: 0 }] } });
  // The real ERG to BURN 1 ERG build with the position's tree cut short: the library throws on it (asked
  // directly here), so the route stops right after the build, naming the venue of that box.
  assert.ok(unreadableTree([{ ergoTree: BROKEN_TREE }]));
  const broken = signableSwap("ERG to BURN 1 ERG", w.tree);
  broken.unsigned.inputs[0] = { ...broken.unsigned.inputs[0], ergoTree: BROKEN_TREE };
  broken.unsigned.inputs[0].boxId = boxIdOf(broken.unsigned.inputs[0]) as string;
  const refused = keyContext(w, liveAnswers(broken), broken.unsigned.inputs);
  const no = await run(refused.ctx, "swap", { sell: "ERG", buy: BURN, amount: "1000000000" });
  assert.equal(no.isError, true);
  assert.match(no.text, UNREADABLE);
  assert.deepEqual(refused.calls.remote.map((call) => call.name), ["build_swap"]);
  assert.equal(refused.ctx.ledger.spent().count, 0);
  assert.equal(refused.ctx.history?.last(1).length ?? 0, 0);
  assert.ok(refused.logs.some((line) => line.type === "agent_unreadable_contract" && line.index === 0 && line.venueId === "cl-v1"));
  // ERG to LIT 0.5 ERG through Lithos pool c0b21ac5 (ErgoTree version 3, context var 0 = swap), then ERG to BURN
  // 1 ERG through V3 position 8d0ac661 (its validator in context var 1, the config box as data input).
  let count = 0;
  for (const [label, args] of [["ERG to LIT 0.5 ERG", { sell: "ERG", buy: LIT, amount: "500000000" }], ["ERG to BURN 1 ERG", { sell: "ERG", buy: BURN, amount: "1000000000" }]] as const) {
    const build = signableSwap(label, w.tree);
    const built = Math.max(...build.unsigned.outputs.map((box) => Number(box.creationHeight)));
    const sent = keyContext(w, { ...liveAnswers(build), get_block_headers: { headers: headersAt(built + 1) } }, build.unsigned.inputs);
    const yes = await run(sent.ctx, "swap", args);
    assert.equal(yes.isError, false, `${label}: ${yes.text}`);
    assert.equal(yes.json.status, "sent", label);
    assert.deepEqual(yes.json.priceCheck.map((row: { venueId: string; checked: boolean; deviationBps: number }) => [row.venueId, row.checked, row.deviationBps]), [[build.quote.legs[0].venueId, true, 0]], label);
    assert.equal(Transaction.from_json(sent.calls.remote.find((call) => call.name === "submit_signed_tx")?.args.tx as string).inputs().len(), build.unsigned.inputs.length, label);
    count += 1;
    assert.equal(sent.ctx.ledger.spent().count, count, label);
  }
});

test("headers: one chain, newest first, not stale", () => {
  assert.equal(checkHeaders(HEADERS, NOW).length, 10);
  assert.throws(() => checkHeaders([...HEADERS].reverse(), NOW), /not one chain/);
  assert.throws(() => checkHeaders(HEADERS, NOW + 3_600_000), /minutes old/);
  assert.throws(() => checkHeaders([], NOW), /1 to 10/);
  // ErgoScan's amounts past 2^53 stay exact.
  assert.deepEqual(parseExact('{"a":9223372022206195001,"b":5,"c":2.5}'), { a: "9223372022206195001", b: 5, c: 2.5 });
});

/* ---------------- The key wallet at work: live, over fakes ---------------- */

const SWAP = { sell: "ERG", buy: SIGUSD, amount: "1000000000" };

test("live: the agent's key signs a checked swap by itself, relays it, counts it and keeps it in its history", async () => {
  const w = makeWallet("live");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const { ctx, calls, logs } = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  const answer = await run(ctx, "swap", SWAP);
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.status, "sent");
  assert.equal(answer.json.relayedBy, "ergodex");
  assert.equal(answer.json.signingContext, "ergodex");
  assert.deepEqual(answer.json.ergoscanPresend, { checked: 2, skipped: null });
  assert.equal(answer.json.txStatus.status, "pending");
  assert.equal(answer.json.priceCheck[0].checked, true);
  const relayed = calls.remote.find((call) => call.name === "submit_signed_tx")?.args.tx as string;
  const tx = Transaction.from_json(relayed);
  assert.equal(tx.id().to_str(), answer.json.txId);
  assert.deepEqual(calls.scan.sort(), ["box " + f.unsigned.inputs[0].boxId!.slice(0, 6), "box " + f.unsigned.inputs[1].boxId!.slice(0, 6), "pending"].sort());
  assert.equal(ctx.ledger.spent().count, 1);
  assert.equal(ctx.history?.last(5)[0].txId, answer.json.txId);
  assert.equal(logs.find((line) => line.type === "agent_sent")?.txId, answer.json.txId);
  const ledger = await run(ctx, "wallet_ledger", {});
  assert.equal(ledger.json.trades[0].status, "sent");
  assert.equal(ledger.json.last24h.transactions, 1);
  const status = await run(ctx, "agent_status", {});
  assert.equal(status.json.signer, "key");
  assert.equal(status.json.policyApprovedByOwner, true);
  assert.equal(status.json.remaining24h.transactions, 19);
});

test("live: signing never waits for ErgoScan; its headers take their place when the ErgoDEX endpoint has none", async () => {
  const w = makeWallet("soft");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  // ErgoScan down: logged, signed anyway, relayed by ErgoDEX.
  const down = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs, { down: true });
  const sent = await run(down.ctx, "swap", SWAP);
  assert.equal(sent.json.status, "sent", sent.text);
  assert.match(String(sent.json.ergoscanPresend.skipped), /not reachable/);
  assert.ok(down.logs.some((line) => line.type === "agent_ergoscan_skipped"));
  // No get_block_headers on the remote (an API before this tool): ErgoScan's headers.
  const w2 = makeWallet("soft-headers2");
  const f2 = rekey("ERG to SigUSD 1 ERG", w2.tree);
  const a2: Record<string, unknown> = liveAnswers(swapBuild(f2));
  delete a2.get_block_headers;
  const viaScan = keyContext(w2, a2, f2.unsigned.inputs);
  const second = await run(viaScan.ctx, "swap", SWAP);
  assert.equal(second.json.status, "sent", second.text);
  assert.equal(second.json.signingContext, "ergoscan");
  // Neither has headers: nothing is signed.
  const w3 = makeWallet("soft-none");
  const f3 = rekey("ERG to SigUSD 1 ERG", w3.tree);
  const a3: Record<string, unknown> = liveAnswers(swapBuild(f3));
  delete a3.get_block_headers;
  const none = keyContext(w3, a3, f3.unsigned.inputs, { down: true });
  const refused = await run(none.ctx, "swap", SWAP);
  assert.match(refused.text, /no block headers for the signing context/);
  assert.equal(none.ctx.ledger.spent().count, 0);
});

test("live: ErgoScan's definite word stops it: an input already spent, or spent by a pending transaction", async () => {
  for (const which of ["spent", "pending"] as const) {
    const w = makeWallet(`stop-${which}`);
    const f = rekey("ERG to SigUSD 1 ERG", w.tree);
    const mine = f.unsigned.inputs.find((input) => input.ergoTree === w.tree)?.boxId as string;
    const { ctx, calls } = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs, which === "spent" ? { spent: new Set([mine]) } : { pending: new Set([mine]) });
    const answer = await run(ctx, "swap", SWAP);
    assert.equal(answer.isError, true);
    assert.match(answer.text, which === "spent" ? /already spent on chain \(ErgoScan\)/ : /already being spent by a pending transaction/);
    assert.equal(calls.remote.some((call) => call.name === "submit_signed_tx"), false);
    assert.equal(ctx.ledger.spent().count, 0);
  }
});

test("live: ErgoScan relays when ErgoDEX's relay fails; when both fail the day still counts the signed transaction", async () => {
  const w = makeWallet("relay");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const answers: Record<string, unknown> = { ...liveAnswers(swapBuild(f)) };
  delete answers.submit_signed_tx;
  const fallback = keyContext(w, answers, f.unsigned.inputs);
  const sent = await run(fallback.ctx, "swap", SWAP);
  assert.equal(sent.json.relayedBy, "ergoscan", sent.text);
  assert.ok(fallback.calls.scan.includes("submit"));
  const w2 = makeWallet("relay-none");
  const f2 = rekey("ERG to SigUSD 1 ERG", w2.tree);
  const a2: Record<string, unknown> = { ...liveAnswers(swapBuild(f2)) };
  delete a2.submit_signed_tx;
  const failed = keyContext(w2, a2, f2.unsigned.inputs, {
    submit: () => {
      throw new ScanError("ErgoScan did not take the transaction (HTTP 400)");
    },
  });
  const answer = await run(failed.ctx, "swap", SWAP);
  assert.match(answer.text, /signed but not sent/);
  assert.equal(failed.ctx.ledger.spent().count, 1);
  assert.equal(failed.ctx.history?.last(1)[0].status, "unsent");
});

test("live refusals: foreign input, price, unchecked venue, limits, stop, a policy changed while running", async () => {
  const w = makeWallet("refuse");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const attempt = async (build: unknown, args: Record<string, unknown> = SWAP, before: (ctx: ActionContext) => void = () => {}) => {
    const made = keyContext(w, liveAnswers(build), f.unsigned.inputs);
    before(made.ctx);
    const answer = await run(made.ctx, "swap", args);
    assert.equal(answer.isError, true, answer.text);
    assert.equal(made.calls.remote.some((call) => call.name === "submit_signed_tx"), false);
    return answer.text;
  };
  // An input that is not the box it names (the swap check sees the wallet input; checks.ts every box).
  const foreign = structuredClone(f);
  foreign.unsigned.inputs[0].value = String(BigInt(foreign.unsigned.inputs[0].value) + 1n);
  assert.match(await attempt(swapBuild(foreign, legsOf(f))), /is not the box it names/);
  // The quote under the pool box: 16 where the pool pays 18 (one raw unit is forgiven as rounding).
  const cheap = swapBuild(f);
  cheap.quote.legs[0].amountOutRaw = "16";
  cheap.quote.amountOutRaw = "16";
  assert.match(await attempt(cheap), /bps under it, over the owner's cap of 100 bps/);
  // A leg on a venue this wallet cannot price; a V3 leg whose box is no V3 position.
  const unknown = swapBuild(f);
  unknown.quote.legs[0].venueId = "future-v9";
  assert.match(await attempt(unknown), /owner's policy refuses unchecked venues/);
  const v3 = swapBuild(f);
  v3.quote.legs[0].venueId = "cl-v1";
  assert.match(await attempt(v3), /is not a position of the pinned V3 range contract/);
  // Limits: before the build, by the amount; the count of the day.
  assert.match(await attempt(swapBuild(f), { ...SWAP, amount: "6000000000" }), /6 ERG out of the wallet before fees; the owner's limit is 5 ERG per transaction/);
  assert.match(await attempt(swapBuild(f), SWAP, (ctx) => {
    for (let i = 0; i < 20; i += 1) ctx.ledger.reserve("swap", 1n);
  }), /limit of 20 transactions per 24 hours/);
  rmSync(join(w.dir, "ledger.json"));
  // The emergency stop.
  assert.match(await attempt(swapBuild(f), SWAP, (ctx) => writeFileSync(join(ctx.config.stateDir, "STOP"), "now")), /emergency stop/);
  rmSync(join(w.dir, "STOP"));
  // The policy file raised while the agent runs: nothing is signed with it.
  const policyPath = join(w.dir, "policy.json");
  const original = readFileSync(policyPath, "utf8");
  assert.match(await attempt(swapBuild(f), SWAP, () => writeFileSync(policyPath, original.replace('"maxTxPerDay": 20', '"maxTxPerDay": 2000'), { mode: 0o600 })), /policy file is not the one the owner sealed/);
  writeFileSync(policyPath, original, { mode: 0o600 });
});

test("the model cannot change a limit or pay an address of its choosing through any tool", async () => {
  const w = makeWallet("model");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const { ctx } = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  const before = readFileSync(join(w.dir, "policy.json"), "utf8") + readFileSync(join(w.dir, "keystore.json"), "utf8");
  const names = ((await listTools(ctx)) as { name: string }[]).map((tool) => tool.name);
  assert.ok(!names.some((name) => /polic|approve|sweep|export|withdraw|send|transfer|set_|limit(?!_order)/.test(name)), names.join());
  for (const name of ["set_limits", "approve", "wallet_policy_set", "sweep", "export", "submit_signed_tx", "build_swap"]) {
    const answer = await run(ctx, name, { maxErgPerTx: "1000" });
    assert.equal(answer.isError, true, name);
    assert.match(answer.text, /unknown tool/);
  }
  const status = await run(ctx, "agent_status", { maxErgPerTx: "1000", maxErgPerDay: "1000" });
  assert.equal(status.json.maxErgPerTx, "5");
  // An extra argument on an action changes nothing: the limit stands.
  const raised = await run(ctx, "swap", { ...SWAP, amount: "6000000000", maxErgPerTx: "1000", address: "9eatpGQdYNjTi5ZZLK7Bo7C3ms6oECPnxbQTRn6sDcBNLMYSCa8" });
  assert.match(raised.text, /owner's limit is 5 ERG per transaction/);
  assert.equal(readFileSync(join(w.dir, "policy.json"), "utf8") + readFileSync(join(w.dir, "keystore.json"), "utf8"), before);
});

test("dry run with the key: checked and priced, no password needed, nothing signed", async () => {
  const w = makeWallet("dry", {}, "dry-run");
  rmSync(w.passwordFile);
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const { ctx, calls } = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  const answer = await run(ctx, "swap", SWAP);
  assert.equal(answer.json.status, "dry-run", answer.text);
  assert.equal(answer.json.priceCheck[0].checked, true);
  assert.equal(calls.remote.some((call) => call.name === "submit_signed_tx" || call.name === "get_block_headers"), false);
  assert.equal(calls.scan.length, 0);
});

test("read tools: the balance and the history come from ErgoScan", async () => {
  const w = makeWallet("read");
  const { ctx } = keyContext(w, {}, []);
  const balance = await run(ctx, "wallet_balance", {});
  assert.equal(balance.json.source, "ergoscan");
  assert.equal(balance.json.confirmed.erg, "1.5");
  assert.deepEqual([balance.json.pendingTransactions, balance.json.afterPending], [0, null]);
  assert.deepEqual(balance.json.confirmed.tokens[0], { tokenId: SIGUSD, name: "SigUSD", raw: "250", decimals: 2, amount: "2.5", allowed: true });
  const ledger = await run(ctx, "wallet_ledger", { limit: 5 });
  assert.equal(ledger.json.chain[0].txId, "c".repeat(64));
});

test("the balance while a chain of trades is pending: the change passed along counts once", async () => {
  const id = (n: number) => n.toString(16).padStart(64, "0");
  const me = "9".repeat(51);
  // 5 ERG and 250 raw SigUSD in one box; three trades in a row spend it, then each other's change.
  const change = (n: number, value: string, sigusd: string) => ({ boxId: id(n), value, address: me, assets: [{ tokenId: SIGUSD, amount: sigusd, name: "SigUSD", decimals: 2 }] });
  const items = [
    { inputs: [{ boxId: id(1) }, { boxId: id(90) }], outputs: [{ boxId: id(91), value: "7", address: "pool", assets: [] }, change(2, "4900000000", "260")] },
    { inputs: [{ boxId: id(2) }, { boxId: id(91) }], outputs: [change(3, "4800000000", "270")] },
    { inputs: [{ boxId: id(3) }], outputs: [change(4, "4700000000", "280"), { boxId: id(92), value: "1000000", address: "order", assets: [{ tokenId: SIGUSD, amount: "5" }] }] },
  ];
  const answer = (total: number) => createErgoScan({ base: "https://scan.example", fetchImpl: (async () => new Response(JSON.stringify({ items, total }))) as unknown as typeof fetch });
  const waiting = await answer(3).pending(me);
  assert.deepEqual([waiting.transactions, waiting.complete, waiting.received.map((box) => box.boxId)], [3, true, [id(2), id(3), id(4)]]);
  assert.deepEqual([...(await answer(3).pendingSpends(me))].sort(), [id(1), id(2), id(3), id(90), id(91)]);
  const held = [{ boxId: id(1), value: "5000000000", assets: [{ tokenId: SIGUSD, amount: "250", name: "SigUSD", decimals: 2 }] }, { boxId: id(5), value: "1000000", assets: [] }];
  assert.deepEqual(afterPending(held, waiting), { nanoErgs: "4701000000", tokens: [{ tokenId: SIGUSD, amount: "280", name: "SigUSD", decimals: 2 }] });
  // Mined between the two reads: its box is in both lists and counts once.
  assert.equal(afterPending([...held, { boxId: id(4), value: "4700000000", assets: [] }], waiting).nanoErgs, "4701000000");
  assert.deepEqual([(await answer(140).pending(me)).complete, (await answer(140).pending(me)).transactions], [false, 140]);

  // The tool: the last block and what the pending trades leave, never the sum of every change.
  const w = makeWallet("chain");
  const { ctx } = keyContext(w, {}, [], { waiting });
  const { json } = await run(ctx, "wallet_balance", {});
  assert.deepEqual([json.confirmed.erg, json.pendingTransactions, json.afterPending.erg, json.afterPending.tokens[0].amount], ["1.5", 3, "4.7", "2.8"]);
  assert.equal(json.pending, undefined);
  // More pending than one answer lists: no total is told.
  const many = keyContext(makeWallet("many"), {}, [], { waiting: { ...waiting, transactions: 140, complete: false } });
  assert.deepEqual([(await run(many.ctx, "wallet_balance", {})).json.pendingTransactions, (await run(many.ctx, "wallet_balance", {})).json.afterPending], [140, null]);
});

test("redaction: no answer, log, error, file or stack carries the phrase, the entropy, the seed, the key or the password", async () => {
  const w = makeWallet("redact");
  const seed = seedOf(w.entropy);
  const secret = bip32(seed, EIP3);
  const words = entropyToWords(w.entropy);
  const needles = [w.entropy.toString("hex"), seed.toString("hex"), secret.toString("hex"), PASSWORD, words.slice(0, 3).join(" "), words.slice(10, 13).join(" ")];
  const seen: string[] = [];
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  // A full live swap, a failing signer (wrong password at sign time), a signer handed a box it has no key for.
  const ok = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  seen.push((await run(ok.ctx, "swap", SWAP)).text, JSON.stringify(ok.logs));
  // The password file changed under a running agent: the signature fails, and says nothing of the key.
  const wrong = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  writeFileSync(w.passwordFile, "a-wrong-password-for-this\n", { mode: 0o600 });
  const failed = await run(wrong.ctx, "swap", SWAP);
  assert.match(failed.text, /does not open/);
  seen.push(failed.text, JSON.stringify(wrong.logs));
  // ... and a live agent does not start with it.
  try {
    keyContext(w, {}, null);
    assert.fail("started with a wrong password");
  } catch (error) {
    seen.push(String((error as Error).stack));
  }
  writeFileSync(w.passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  const foreign = rekey("ERG to SigUSD 1 ERG", `0008cd03${"21".repeat(32)}`);
  try {
    withSecret(readKeystore(w.dir), PASSWORD, (key) => signWithKey(key, { unsigned: foreign.unsigned, inputs: foreign.unsigned.inputs.map(eip12Box), dataInputs: [], headers: HEADERS }));
  } catch (error) {
    seen.push(String((error as Error).message), String((error as Error).stack));
  }
  try {
    unseal(readKeystore(w.dir), "not the password at all");
  } catch (error) {
    seen.push(String((error as Error).stack));
  }
  // Every status and read tool, and the files next to the key.
  for (const name of ["agent_status", "wallet_ledger"]) seen.push((await run(ok.ctx, name, {})).text);
  for (const file of readdirSync(w.dir)) seen.push(readFileSync(join(w.dir, file), "utf8"));
  const all = seen.join("\n");
  for (const needle of needles) assert.ok(!all.includes(needle), "a secret leaked");
  // The last line of defence: a text that carries a phrase or the password is cleaned before it leaves.
  assert.equal(redactPhrases(`xyz: "${words.join(" ")}".`), "xyz: <redacted words>");
  assert.equal(ok.ctx.redact?.(`it was ${PASSWORD} here`), "it was <redacted> here");
  assert.equal(redactPhrases("the swap of 12 tokens can make a wallet happy"), "the swap of 12 tokens can make a wallet happy");
});

/* ---------------- Sweep ---------------- */

test("sweep: everything to the owner address fixed at creation, signed and verified; never elsewhere", async () => {
  const owner = deriveKey(seedOf(generateEntropy()));
  owner.secret.fill(0);
  const w = makeWallet("sweep", { owner: owner.address });
  const boxes: TxBox[] = [0, 1].map((index) => {
    const box = { transactionId: "cd".repeat(32), index, value: index ? "700000000" : "1300000000", ergoTree: w.tree, creationHeight: 1_939_000, assets: index ? [{ tokenId: SIGUSD, amount: "250" }] : [], additionalRegisters: {} } as TxBox;
    box.boxId = boxIdOf(box) as string;
    return box;
  });
  const calls: Calls = { remote: [], scan: [] };
  const opened = openWallet(w.dir);
  const deps = { remote: fakeRemote({ get_block_headers: { headers: HEADERS } }, calls), scan: fakeScan(boxes, calls), now: () => NOW };
  const prepared = await prepareSweep(opened.policy, deps);
  assert.equal(prepared.plan.nanoErg, 2_000_000_000n);
  assert.deepEqual(prepared.plan.unsigned.outputs.map((box) => [box.ergoTree === addressTree(owner.address), box.value, box.assets.length]), [[true, "1999000000", 1], [false, "1000000", 0]]);
  const sent = await executeSweep(opened.store, PASSWORD, opened.policy, prepared, deps);
  assert.equal(sent.via, "ergoscan");
  assert.match(sent.txId, /^[0-9a-f]{64}$/);
  // A wallet made without --owner has nowhere to sweep; a plan to another address is refused.
  const bare = makeWallet("sweep-bare");
  await assert.rejects(() => prepareSweep(openWallet(bare.dir).policy, deps), /without a sweep address/);
  const plan = planSweep(boxes.map((box) => ({ ...eip12Box(box), spentTransactionId: null, mainChain: true, settlementHeight: 1 })), owner.address, 1_939_488);
  plan.unsigned.outputs[0].ergoTree = `0008cd03${"21".repeat(32)}`;
  await assert.rejects(() => executeSweep(opened.store, PASSWORD, opened.policy, { plan, headers: HEADERS }, deps), /someone other than the owner/);
  const pending = { ...deps, scan: fakeScan(boxes, calls, { pending: new Set([boxes[0].boxId as string]) }) };
  await assert.rejects(() => prepareSweep(opened.policy, pending), /pending transactions/);
});

/* ---------------- serve-http ---------------- */

test("serve-http: loopback only, bearer token in constant time, POST JSON only, no browser origin", async () => {
  const token = randomBytes(32).toString("hex");
  assert.equal(bearerMatches(`Bearer ${token}`, token), true);
  assert.equal(bearerMatches(`Bearer ${token}x`, token), false);
  assert.equal(bearerMatches(undefined, token), false);
  assert.equal(bearerMatches("Basic abc", token), false);
  const w = makeWallet("http", {}, "dry-run");
  const { ctx } = keyContext(w, {}, []);
  assert.throws(() => startHttp(ctx, { host: "0.0.0.0", port: 0, token }), /loopback address only/);
  const server = await startHttp(ctx, { host: "127.0.0.1", port: 0, token });
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method, headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const json = { "content-type": "application/json" };
  const auth = { ...json, authorization: `Bearer ${token}` };
  const rpc = (method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  try {
    assert.equal((await call("POST", json, rpc("tools/list"))).status, 401);
    assert.equal((await call("POST", { ...json, authorization: `Bearer ${token.slice(1)}` }, rpc("tools/list"))).status, 401);
    assert.equal((await call("GET", {})).status, 401);
    assert.equal((await call("GET", { authorization: `Bearer ${token}` })).status, 405);
    assert.equal((await call("POST", { ...auth, origin: "https://evil.example" }, rpc("tools/list"))).status, 403);
    assert.equal((await call("POST", { authorization: `Bearer ${token}`, "content-type": "text/plain" }, rpc("ping"))).status, 415);
    assert.equal((await call("POST", auth, `[${rpc("ping")}]`)).status, 400);
    assert.equal((await call("POST", auth, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).status, 202);
    const init = await call("POST", auth, rpc("initialize", { protocolVersion: "2025-06-18" }));
    assert.equal(init.status, 200);
    assert.equal(JSON.parse(init.text).result.serverInfo.name, "ergodex-agent-wallet");
    const status = await call("POST", auth, rpc("tools/call", { name: "agent_status", arguments: {} }));
    assert.equal(JSON.parse(JSON.parse(status.text).result.content[0].text).signer, "key");
  } finally {
    server.close();
  }
  // The token comes from a file only this user reads.
  const file = join(scratch("token"), "http-token");
  writeFileSync(file, `${token}\n`, { mode: 0o644 });
  assert.throws(() => loadHttpToken({ ERGODEX_AGENT_HTTP_TOKEN_FILE: file }), /readable by others/);
  chmodSync(file, 0o600);
  assert.equal(loadHttpToken({ ERGODEX_AGENT_HTTP_TOKEN_FILE: file }), token);
  writeFileSync(file, "short", { mode: 0o600 });
  assert.throws(() => loadHttpToken({ ERGODEX_AGENT_HTTP_TOKEN_FILE: file }), /at least 32 characters/);
});

/* ---------------- The CLI, as a program without a terminal ---------------- */

/** A home directory of the tests' own: the command's default wallet directory is in the home directory. */
const CLI_HOME = scratch("cli-home");
const cli = (args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [...CLI_FLAGS, CLI, ...args], { env: { PATH: process.env.PATH ?? "", HOME: CLI_HOME, ...env }, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "" });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

test("cli: create prints only the address; import, export, policy-set and sweep need the owner at a terminal; no phrase in argv", () => {
  const root = scratch("cli");
  const dir = join(root, "wallet");
  const passwordFile = join(root, "password");
  writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  const env = { ERGODEX_WALLET_PASSWORD_FILE: passwordFile };
  const created = cli(["wallet", "create", "--dir", dir, "--max-erg-per-tx", "0.5", "--max-erg-per-day", "2"], env);
  assert.equal(created.code, 0, created.err);
  const lines = created.out.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^9[1-9A-HJ-NP-Za-km-z]{50}$/);
  assert.match(created.err, /policy [0-9a-f]{16} sealed/);
  assert.equal(cli(["wallet", "address", "--dir", dir]).out.trim(), lines[0]);
  const policy = JSON.parse(cli(["wallet", "policy", "--dir", dir]).out);
  assert.equal(policy.sealedInKeystore, true);
  assert.equal(policy.policy.maxErgPerTx, "0.5");
  assert.match(cli(["wallet", "check", "--dir", dir], env).out, /^ok: 9/);
  const entropy = unseal(readKeystore(dir), PASSWORD);
  const words = entropyToWords(entropy);
  for (const text of [created.out, created.err]) assert.ok(!text.includes(words.slice(0, 3).join(" ")) && !text.includes(entropy.toString("hex")));
  for (const sub of ["import", "export", "policy-set", "sweep"]) {
    const refused = cli(["wallet", sub, "--dir", dir], env);
    assert.equal(refused.code, 2, sub);
    assert.match(refused.err, /asks the owner at a terminal/, sub);
  }
  const argv = cli(["wallet", "import", "--dir", join(root, "other"), ...words], env);
  assert.match(argv.err, /never read from the command line/);
  assert.equal(existsSync(join(root, "other")), false);
  assert.match(cli(["wallet", "create", "--dir", dir], env).err, /never overwritten/);
  assert.match(cli(["wallet", "create", "--dir", join(root, "x"), "--max-erg-per-tx", "9", "--max-erg-per-day", "1"], env).err, /maxErgPerDay is under maxErgPerTx/);
  // A key wallet's limits are not approved by `approve`: they are sealed.
  assert.match(cli(["approve"], { ERGODEX_AGENT_SIGNER: "key", ERGODEX_AGENT_WALLET: dir }).err, /wallet policy-set/);
});

/* ---------------- the owner's Telegram chat (link.ts, optional) ---------------- */

/** A link directory next to the wallet, as the install makes it. */
function linkOf(w: Made): { w: Made; dir: string } {
  const dir = join(w.dir, "..", "link");
  for (const name of ["events", "control"]) {
    mkdirSync(join(dir, name), { recursive: true });
    chmodSync(join(dir, name), 0o770);
  }
  return { w: { ...w, env: { ...w.env, ERGODEX_AGENT_LINK: dir } }, dir };
}

const eventsOf = (dir: string) => readdirSync(join(dir, "events")).sort().map((name) => JSON.parse(readFileSync(join(dir, "events", name), "utf8")) as Record<string, any>);

test("telegram stop, key wallet: it lands while the last checks run and the key signs nothing; the keystore is not opened while it is on", async () => {
  const { w, dir } = linkOf(makeWallet("tg-stop"));
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const answers = liveAnswers(swapBuild(f));
  // The signing context is asked from the network right before the signature: the owner's /stop arrives then.
  const { ctx, calls } = keyContext(w, { ...answers, get_block_headers: () => (writeFileSync(join(dir, "control", "STOP"), "{}"), { headers: HEADERS }) }, f.unsigned.inputs);
  const answer = await run(ctx, "swap", SWAP);
  assert.equal(answer.isError, true, answer.text);
  assert.match(answer.text, /nothing was signed: the owner has stopped this agent/);
  assert.equal(calls.remote.some((call) => call.name === "submit_signed_tx"), false);
  assert.equal(ctx.ledger.spent().count, 0);
  assert.deepEqual(stopState(ctx.config), { stopped: true, by: "telegram" });
  // The innermost gate, on its own: the signer itself refuses before it reads the password (its file is gone by then).
  const passwordCopy = join(w.dir, "..", "password-copy");
  writeFileSync(passwordCopy, `${PASSWORD}\n`, { mode: 0o600 });
  const signer = createKeySigner(ctx.config, { ...w.env, ERGODEX_WALLET_PASSWORD_FILE: passwordCopy }, fakeRemote(answers, { remote: [], scan: [] }), null, { now: () => NOW });
  rmSync(passwordCopy);
  await assert.rejects(signer.sign(f.unsigned, { headers: HEADERS, headersFrom: "ergodex", presend: { checked: 0, skipped: null } }), (error: Error) => error instanceof CheckRefusal && /owner has stopped this agent/.test(error.message));
  // The owner resumes (the CLI's `resume` removes the file at a terminal): the same agent signs again.
  rmSync(stopFile(ctx.config));
  const again = keyContext(w, answers, f.unsigned.inputs);
  assert.equal((await run(again.ctx, "swap", SWAP)).json.status, "sent");
});

test("told, key wallet: a signed swap and a refusal reach the events directory as files, with no secret in them", async () => {
  const { w, dir } = linkOf(makeWallet("tg-told"));
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const { ctx } = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  const sent = await run(ctx, "swap", SWAP);
  assert.equal(sent.json.status, "sent", sent.text);
  const over = await run(ctx, "swap", { ...SWAP, amount: "6000000000" });
  assert.equal(over.isError, true);
  await run(ctx, "agent_status", {});
  const events = eventsOf(dir);
  assert.deepEqual(events.map((event) => [event.type, event.outcome, event.wallet]), [["action", "sent", w.address], ["action", "refused", w.address]]);
  assert.deepEqual(events[0].txs.map((tx: Record<string, unknown>) => [tx.txId, tx.sent, tx.via]), [[sent.json.txId, true, "ergodex"]]);
  assert.equal(events[0].txs[0].gives[0].asset, "ERG");
  assert.equal(events[0].day.tx, 1);
  assert.equal(events[0].limits.perTx, "5000000000");
  assert.match(events[1].reason, /6 ERG out of the wallet before fees; the owner's limit is 5 ERG per transaction/);
  assert.deepEqual(events[1].asked, { sell: "ERG", buy: SIGUSD, amount: "6000000000" });
  const text = readdirSync(join(dir, "events")).map((name) => readFileSync(join(dir, "events", name), "utf8")).join("\n");
  const words = entropyToWords(w.entropy);
  for (const secret of [PASSWORD, w.entropy.toString("hex"), words.slice(0, 3).join(" "), seedOf(w.entropy).toString("hex")]) assert.equal(text.includes(secret), false);
  // A model that puts the password or a phrase into its own arguments does not get it into the feed either.
  await run(ctx, "limit_order", { sell: "ERG", buy: SIGUSD, amount: "1", price: `${PASSWORD} ${words.join(" ")}` });
  const last = readFileSync(join(dir, "events", readdirSync(join(dir, "events")).sort().at(-1) as string), "utf8");
  assert.equal(last.includes(PASSWORD), false);
  assert.equal(last.includes(words.slice(0, 12).join(" ").slice(0, 80)), false);
});

test("cli: stopping is one command anywhere; resuming and the Telegram link ask the owner at a terminal", () => {
  const { w, dir } = linkOf(makeWallet("tg-cli", {}, "dry-run"));
  assert.match(cli(["stop"], w.env).out, /^stopped: every action is refused/);
  assert.match(readFileSync(join(w.dir, "STOP"), "utf8"), / terminal\n$/);
  writeFileSync(join(dir, "control", "STOP"), "{}");
  for (const args of [["resume"], ["telegram", "link"], ["telegram", "unlink"]]) {
    const refused = cli(args, w.env);
    assert.equal(refused.code, 2, args.join(" "));
    assert.match(refused.err, /asks the owner at a terminal/, args.join(" "));
  }
  assert.equal(existsSync(join(w.dir, "STOP")), true);
  assert.equal(existsSync(join(dir, "control", "STOP")), true);
  assert.deepEqual(readdirSync(join(dir, "events")), [], "no code and no event without a terminal");
  assert.match(cli(["telegram", "bind"], w.env).err, /usage: ergodex-agent-wallet telegram link \| unlink/);
  assert.equal(JSON.parse(cli(["policy"], w.env).out).stopped, true);
});

/* ---------------- Hardening of 2026-12-16: what changed, and what must stay as it was ---------------- */

/** The password of the fixture wallet: a public test phrase's key, made by the code before these changes. */
const OLD_PASSWORD = "public test password, never a real one";

/** The fixture wallet as its owner has it on disk: a private directory with the two files. */
function oldWallet(label: string): { dir: string; passwordFile: string; env: Record<string, string> } {
  const root = scratch(label);
  const dir = join(root, "wallet");
  mkdirSync(dir, { mode: 0o700 });
  for (const name of ["keystore.json", "policy.json"]) {
    copyFileSync(fixturePath(join("wallet-before-harden", `old-${name}`)), join(dir, name));
    chmodSync(join(dir, name), 0o600);
  }
  const passwordFile = join(root, "password");
  writeFileSync(passwordFile, `${OLD_PASSWORD}\n`, { mode: 0o600 });
  return { dir, passwordFile, env: { ERGODEX_AGENT_SIGNER: "key", ERGODEX_AGENT_WALLET: dir, ERGODEX_AGENT_MODE: "live", ERGODEX_WALLET_PASSWORD_FILE: passwordFile } };
}

test("compatibility: a wallet sealed before these changes opens, is still sealed and signs on, with nothing re-run", async () => {
  const old = oldWallet("old-wallet");
  const before = [readFileSync(join(old.dir, "keystore.json"), "utf8"), readFileSync(join(old.dir, "policy.json"), "utf8")];
  // The policy file has no field of today's, and its fingerprint is the one the old code sealed.
  assert.equal("ergopay" in JSON.parse(before[1]), false);
  const opened = assertSealed(old.dir, OLD_PASSWORD);
  assert.equal(opened.fingerprint, "4c5a22f0e4c67996");
  assert.equal(opened.store.policy, "4c5a22f0e4c67996");
  assert.equal(opened.store.address, "9eatpGQdYNjTi5ZZLK7Bo7C3ms6oECPnxbQTRn6sDcBNLMYSCa8");
  // Its endpoint is plain http on this machine: still taken.
  assert.equal(opened.policy.endpoint, "http://127.0.0.1:8080/v1/mcp");
  const config = readConfig(old.env);
  assert.deepEqual([config.signer, config.mode, config.ergopay, config.mcpUrl], ["key", "live", false, "http://127.0.0.1:8080/v1/mcp"]);
  assert.equal(publicConfig(config).policyApprovedByOwner, true);
  // Live: the signer starts (the password opens the keystore, the seal holds) and signs a checked swap.
  const tree = addressTree(opened.store.address) as string;
  // 10 CRUX for ERG, worth 0.1 ERG here: inside the old policy's 1 ERG a transaction.
  const f = rekey("CRUX to ERG 10 CRUX", tree);
  const calls: Calls = { remote: [], scan: [] };
  const ctx = createContext(old.env, config, { remote: fakeRemote({ ...liveAnswers(swapBuild(f)), get_quote: { amountOutRaw: "100000000" } }, calls), scan: fakeScan(f.unsigned.inputs, calls), now: () => NOW, write: () => undefined });
  const sent = await run(ctx, "swap", { sell: f.shown.assetIn, buy: "ERG", amount: f.shown.amountIn });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(sent.json.status, "sent");
  // Nothing rewrote the owner's files.
  assert.deepEqual([readFileSync(join(old.dir, "keystore.json"), "utf8"), readFileSync(join(old.dir, "policy.json"), "utf8")], before);
});

test("ergopay in the sealed policy: absent means off and seals as before; the owner turns it on with the password, a hand edit breaks the seal", async () => {
  const w = makeWallet("ergopay");
  const made = JSON.parse(readFileSync(join(w.dir, "policy.json"), "utf8"));
  assert.equal("ergopay" in made, false, "a new wallet's policy file has the fields it always had");
  const sealed = policyFingerprint(made);
  // Off, said or unsaid, is one policy; on is another.
  assert.equal(policyFingerprint({ ...made, ergopay: false }), sealed);
  assert.notEqual(policyFingerprint({ ...made, ergopay: true }), sealed);
  assert.throws(() => policyFingerprint(defaultPolicy(w.address, { ergopay: "yes" as never })), /ergopay must be true or false/);
  const link = { build_swap: { kind: "swap", ergopay: { url: "ergopay://host/x" } } };
  const off = keyContext(w, link, []);
  assert.equal(off.ctx.config.ergopay, false);
  const refused = await run(off.ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000", ergopay: true });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /ErgoPay links are off for this wallet.*wallet policy-set --ergopay yes.*Nothing was built/);
  assert.equal(off.calls.remote.length, 0);
  // Written into the file by hand (the model, or anyone without the password): the seal is broken, nothing is signed.
  writeFileSync(join(w.dir, "policy.json"), JSON.stringify({ ...made, ergopay: true }), { mode: 0o600 });
  assert.equal(openWallet(w.dir).sealed, false);
  assert.throws(() => assertSealed(w.dir, PASSWORD), /changed after the owner sealed it/);
  writeFileSync(join(w.dir, "policy.json"), JSON.stringify(made, null, 1), { mode: 0o600 });
  // The owner's own word, with the password: sealed, and then a link is made.
  assert.throws(() => resealPolicy(w.dir, "not the password", { ergopay: true }, FAST), /does not open/);
  const on = resealPolicy(w.dir, PASSWORD, { ergopay: true }, FAST);
  assert.equal(on.policy.ergopay, true);
  assert.notEqual(on.fingerprint, sealed);
  assert.equal(assertSealed(w.dir, PASSWORD).fingerprint, on.fingerprint);
  const allowed = keyContext(w, link, []);
  assert.equal(allowed.ctx.config.ergopay, true);
  const answer = await run(allowed.ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000", ergopay: true });
  assert.equal(answer.json.status, "ergopay");
  assert.equal("address" in allowed.calls.remote[0].args, false, "the agent's own address is not what signs a link");
  // And off again is the policy it was at first.
  assert.equal(resealPolicy(w.dir, PASSWORD, { ergopay: false }, FAST).fingerprint, sealed);
  // The environment cannot turn it on for a key wallet.
  assert.throws(() => readConfig({ ...w.env, ERGODEX_AGENT_ERGOPAY: "yes" }), /sealed policy file; remove ERGODEX_AGENT_ERGOPAY/);
});

test("endpoint: a policy names an https endpoint, or plain http on this machine only", () => {
  const w = makeWallet("endpoint");
  for (const endpoint of ["http://endpoint.example/mcp", "http://127.0.0.1.evil.example/mcp", "http://192.0.2.10:8080/mcp", "ws://127.0.0.1/mcp"]) {
    assert.throws(() => defaultPolicy(w.address, { endpoint }), /endpoint must be an https URL/, endpoint);
    assert.throws(() => resealPolicy(w.dir, PASSWORD, { endpoint }, FAST), /endpoint must be an https URL/, endpoint);
    assert.throws(() => createWallet(join(scratch("endpoint-new"), "w"), { password: PASSWORD, policy: { endpoint }, scryptN: FAST }), /endpoint must be an https URL/, endpoint);
  }
  for (const endpoint of ["https://endpoint.example/mcp", "http://127.0.0.1:8080/mcp", "http://localhost:8080/mcp", "http://[::1]:8080/mcp"]) assert.equal(defaultPolicy(w.address, { endpoint }).endpoint, endpoint);
});

test("password: from a private file or the systemd credential, never from an environment variable", async () => {
  const w = makeWallet("no-env-password");
  // The variable that used to be read is refused by name, and its value is in no error.
  for (const env of [{ ERGODEX_WALLET_PASSWORD: PASSWORD }, { ...w.env, ERGODEX_WALLET_PASSWORD_FILE: "", ERGODEX_WALLET_PASSWORD: PASSWORD }]) {
    assert.throws(() => loadPassword(env), (error: unknown) => error instanceof WalletError && /ERGODEX_WALLET_PASSWORD is not read/.test(error.message) && !error.message.includes(PASSWORD));
  }
  assert.throws(() => loadPassword({}), /no keystore password: set ERGODEX_WALLET_PASSWORD_FILE/);
  // Live mode does not start on it, whatever the variable holds.
  const { ERGODEX_WALLET_PASSWORD_FILE: _file, ...noFile } = w.env;
  assert.throws(() => createContext({ ...noFile, ERGODEX_WALLET_PASSWORD: PASSWORD }, readConfig(noFile), { remote: fakeRemote({}, { remote: [], scan: [] }), scan: null }), /ERGODEX_WALLET_PASSWORD is not read/);
  // The command without a terminal: a file, or nothing.
  const refused = cli(["wallet", "check", "--dir", w.dir], { ERGODEX_WALLET_PASSWORD: PASSWORD });
  assert.equal(refused.code, 2);
  assert.match(refused.err, /ERGODEX_WALLET_PASSWORD is not read/);
  assert.equal(refused.err.includes(PASSWORD), false);
  assert.match(cli(["wallet", "check", "--dir", w.dir], { ERGODEX_WALLET_PASSWORD_FILE: w.passwordFile }).out, /^ok: 9/);
  const created = cli(["wallet", "create", "--dir", join(scratch("no-env-create"), "w")], { ERGODEX_WALLET_PASSWORD: PASSWORD });
  assert.equal(created.code, 2);
  assert.match(created.err, /ERGODEX_WALLET_PASSWORD is not read/);
});

test("paths, key wallet: a refusal about a file of this machine reaches the model without where the file is", async () => {
  const w = makeWallet("paths");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const { ctx } = keyContext(w, liveAnswers(swapBuild(f)), f.unsigned.inputs);
  // The password file opens to others after the start: the signature is refused, and the text names no path.
  chmodSync(w.passwordFile, 0o644);
  const refused = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /password file is readable by others/);
  for (const part of [w.passwordFile, w.dir, tmpdir()]) assert.equal(refused.text.includes(part), false, refused.text);
  chmodSync(w.passwordFile, 0o600);
  // The keystore gone: the same.
  rmSync(join(w.dir, "keystore.json"));
  const gone = await run(ctx, "swap", { sell: "ERG", buy: SIGUSD, amount: "1000000000" });
  assert.equal(gone.isError, true);
  for (const part of [w.dir, tmpdir()]) assert.equal(gone.text.includes(part), false, gone.text);
  assert.equal(JSON.stringify(await callTool(ctx, "agent_status", {})).includes(w.dir), false);
});

test("bip39: the seed is made from word bytes that are zeroed, each one, before it returns", () => {
  const entropy = generateEntropy();
  const expected = seedOf(entropy).toString("hex");
  const made: Buffer[] = [];
  const from = Buffer.from;
  // Every buffer made from a word while the seed is derived, kept to look at afterwards.
  (Buffer as { from: unknown }).from = function (this: unknown, ...args: unknown[]) {
    const buffer = (from as (...a: unknown[]) => Buffer).apply(Buffer, args);
    if (args[1] === "ascii") made.push(buffer);
    return buffer;
  };
  let seed: Buffer;
  try {
    seed = seedOf(entropy);
  } finally {
    (Buffer as { from: unknown }).from = from;
  }
  assert.equal(seed.toString("hex"), expected, "the seed is the same seed");
  assert.equal(made.length, 24);
  for (const buffer of made) assert.ok(buffer.every((byte) => byte === 0), "a word's bytes are left in memory");
});

test("cli: --ergopay is a limit like the others: set at creation or by policy-set, yes or no", () => {
  const root = scratch("cli-ergopay");
  const passwordFile = join(root, "password");
  writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  const env = { ERGODEX_WALLET_PASSWORD_FILE: passwordFile };
  const plain = join(root, "plain");
  assert.equal(cli(["wallet", "create", "--dir", plain], env).code, 0);
  assert.equal("ergopay" in JSON.parse(cli(["wallet", "policy", "--dir", plain]).out).policy, false);
  const on = join(root, "on");
  assert.equal(cli(["wallet", "create", "--dir", on, "--ergopay", "yes"], env).code, 0);
  assert.equal(JSON.parse(cli(["wallet", "policy", "--dir", on]).out).policy.ergopay, true);
  assert.match(cli(["wallet", "check", "--dir", on], env).out, /^ok: 9/);
  assert.match(cli(["wallet", "create", "--dir", join(root, "bad"), "--ergopay", "maybe"], env).err, /--ergopay must be yes or no/);
  // Changing it is the owner's, at a terminal.
  const set = cli(["wallet", "policy-set", "--dir", plain, "--ergopay", "yes"], env);
  assert.equal(set.code, 2);
  assert.match(set.err, /asks the owner at a terminal/);
});

/* ---------------- a V3 position's change ---------------- */

const OPS = (JSON.parse(readFileSync(fixturePath("ops-builds.json"), "utf8")) as { name: string; args: { positionId: string }; unsigned: Fixture["unsigned"] }[]);

test("live: a V3 position is collected, changed and closed with the wallet's own boxes signed and the contract left to the node", async () => {
  for (const [label, action, args] of [["cl-collect-t2t", "v3_collect", {}], ["cl-remove-t2t", "v3_adjust", { removePercent: 10 }], ["cl-close-t2t", "v3_close", {}]] as const) {
    const f = structuredClone(OPS.find((item) => item.name === label) as (typeof OPS)[number]);
    const positionId = f.args.positionId;
    const at = f.unsigned.inputs.findIndex((box) => box.additionalRegisters?.R4 != null && box.assets?.[0]?.tokenId === positionId);
    const position = f.unsigned.inputs[at];
    const [xId, yId] = [position.assets?.[1].tokenId as string, position.assets?.[2].tokenId as string];
    const w = makeWallet(`position-${action}`, { maxErgPerTx: "5", actions: ["pool"], tokens: { verified: true, extra: [xId, yId].map((id) => ({ id, decimals: 0 })) } });
    const owner = f.unsigned.inputs.find((_, index) => index !== at)?.ergoTree;
    for (const input of f.unsigned.inputs) {
      if (input.ergoTree === owner) input.ergoTree = w.tree;
      input.boxId = boxIdOf(input) as string;
    }
    for (const output of f.unsigned.outputs) if (output.ergoTree === owner) output.ergoTree = w.tree;
    f.unsigned = atMinFee(f.unsigned, w.tree);
    const height = Math.max(...f.unsigned.outputs.map((box) => Number(box.creationHeight)));
    const answers = { ...liveAnswers(null), [`build_${action}`]: { unsigned: f.unsigned, positionId }, list_v3_positions: { positions: [{ positionId, tokenX: { id: xId }, tokenY: { id: yId } }] }, get_block_headers: { headers: headersAt(height + 1) } };
    const made = keyContext(w, answers, f.unsigned.inputs);
    const answer = await run(made.ctx, action, { positionId, ...args });
    assert.equal(answer.isError, false, `${action}: ${answer.text}`);
    assert.equal(answer.json.status, "sent", action);
    const sent = JSON.parse(made.calls.remote.find((call) => call.name === "submit_signed_tx")?.args.tx as string) as { inputs: { boxId: string; spendingProof: { proofBytes: string; extension: Record<string, string> } }[] };
    assert.deepEqual(sent.inputs.map((input) => input.boxId), f.unsigned.inputs.map((input) => input.boxId), action);
    // The wallet's boxes carry its signature (56 bytes); the position's box an empty proof with the context variables of the build.
    assert.deepEqual(sent.inputs.map((input) => input.spendingProof.proofBytes.length), f.unsigned.inputs.map((_, index) => (index === at ? 0 : 112)), action);
    assert.deepEqual(sent.inputs[at].spendingProof.extension, (position as { extension?: Record<string, string> }).extension ?? {}, action);
  }
});

test("signing: only the inputs named are proven; a wrong list signs nothing", () => {
  const w = makeWallet("only-inputs");
  const f = rekey("ERG to SigUSD 1 ERG", w.tree);
  const at = f.unsigned.inputs.flatMap((box, index) => (box.ergoTree === w.tree ? [index] : []));
  const built = Math.max(...f.unsigned.outputs.map((box) => Number(box.creationHeight)));
  const sign = (only: number[]) => withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned: f.unsigned, inputs: f.unsigned.inputs.map(eip12Box), dataInputs: f.unsigned.dataInputs.map(eip12Box), headers: headersAt(built + 1), only }));
  const signed = sign(at);
  assert.deepEqual((JSON.parse(signed.text) as { inputs: { spendingProof: { proofBytes: string } }[] }).inputs.map((input) => input.spendingProof.proofBytes.length > 0), f.unsigned.inputs.map((_, index) => at.includes(index)));
  assert.throws(() => sign([]), /no such inputs to sign/);
  assert.throws(() => sign([99]), /no such inputs to sign/);
});

test("signing: a build that runs the library's stack out does not take the next signatures with it", () => {
  const w = makeWallet("trap");
  const f = structuredClone(OPS.find((item) => item.name === "cl-remove-t2t") as (typeof OPS)[number]);
  const owner = f.unsigned.inputs.find((box) => box.ergoTree.startsWith("0008cd"))?.ergoTree;
  for (const input of f.unsigned.inputs) {
    if (input.ergoTree === owner) input.ergoTree = w.tree;
    input.boxId = boxIdOf(input) as string;
  }
  for (const output of f.unsigned.outputs) if (output.ergoTree === owner) output.ergoTree = w.tree;
  const plain = rekey("ERG to SigUSD 1 ERG", w.tree);
  const built = Math.max(...plain.unsigned.outputs.map((box) => Number(box.creationHeight)));
  // Every input proven, the position's contract too: it stops for want of stack on some engines and passes on others.
  for (let turn = 0; turn < 3; turn += 1) {
    try {
      withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned: f.unsigned, inputs: f.unsigned.inputs.map(eip12Box), dataInputs: f.unsigned.dataInputs.map(eip12Box), headers: headersAt(Number(f.unsigned.outputs[0].creationHeight) + 1) }));
    } catch (error) {
      assert.match((error as Error).message, /could not sign this transaction|does not verify/);
    }
    const signed = withSecret(readKeystore(w.dir), PASSWORD, (secret) => signWithKey(secret, { unsigned: plain.unsigned, inputs: plain.unsigned.inputs.map(eip12Box), dataInputs: plain.unsigned.dataInputs.map(eip12Box), headers: headersAt(built + 1) }));
    assert.match(signed.txId, /^[0-9a-f]{64}$/, `turn ${turn}`);
  }
});
