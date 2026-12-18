// The package as a user gets it: its defaults, the command's own words, the stdio server started the
// way an AI app starts it, and the code brought in under src/shared. No network: the stdio run only
// calls what answers locally. Every wallet here is a throwaway in a temp directory, never funded.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readConfig } from "../src/config.ts";
import { DEFAULT_ENDPOINT, DEFAULT_ERGOSCAN, VERSION, walletDirOf } from "../src/defaults.ts";
import { blake2b } from "../src/shared/hash.ts";
import { CL_SHELL_TREE_HASH, CP_POOL_TREE_HASH } from "../src/shared/sign-check-ops.ts";
import { cpDeployment } from "../src/shared/venues/cp-v1/templates.ts";
import { LITHOS_V2_CHAIN_TREE_HASH, LITHOS_V2_ROLLUP_FEE_TREE_HASH } from "../src/shared/sign-check-ops.ts";
import { LITHOS_V2_TREE_HASH } from "../src/shared/sign-check-orders.ts";
import { LITHOS_POOL_TEMPLATE, LITHOS_POOL_TEMPLATE_HASH, LITHOS_T2T_POOL_TEMPLATE, LITHOS_T2T_POOL_TEMPLATE_HASH } from "../src/shared/venues/lithos/constants.ts";
import { LD2_CHAIN_TREE_HASH, LD2_FULL_RANGE_GUARD_HASH, LD2_ORDER_TREE_HASH, LD2_ROLLUP_FEE_TREE_HASH, LD2_STREAM_TREE_HASH } from "../src/shared/venues/lithos-v2-orders/constants.ts";
import { LD2_CHAIN_TREE, LD2_FULL_RANGE_GUARD_TREE, LD2_ORDER_TREE, LD2_STREAM_TREE } from "../src/shared/venues/lithos-v2-orders/trees.ts";
import { longRegister } from "../src/shared/venues/stables/parse.ts";
import { LD2_ROLLUP_FEE_TREE } from "./fixtures/lithos-v2-api.ts";
import { ERG_ID, VERIFIED_TOKENS } from "../src/shared/verified-tokens.ts";
import { createWallet, openWallet } from "../src/wallet/store.ts";
import { CLI, CLI_FLAGS, ROOT } from "./paths.ts";

const SCRATCH: string[] = [];
const scratch = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `agent-wallet-pkg-${label}-`));
  SCRATCH.push(dir);
  return dir;
};
after(() => {
  for (const dir of SCRATCH) {
    // Only what this file made: a temp directory with this file's prefix.
    if (dir.startsWith(join(tmpdir(), "agent-wallet-pkg-"))) rmSync(dir, { recursive: true, force: true });
  }
});

const PASSWORD = `pw-${randomBytes(12).toString("hex")}`;
const cli = (args: string[], env: Record<string, string>) => {
  const result = spawnSync(process.execPath, [...CLI_FLAGS, CLI, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 60_000 });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

/* ---------------- Defaults ---------------- */

test("defaults: the hosted endpoint, the public ErgoScan API, the wallet directory in the home directory", () => {
  assert.equal(DEFAULT_ENDPOINT, "https://mcp.ergodex.io");
  assert.equal(DEFAULT_ERGOSCAN, "https://api.ergoscan.me");
  assert.equal(walletDirOf({ ERGODEX_AGENT_WALLET: "/somewhere/wallet" }), "/somewhere/wallet");
  assert.match(walletDirOf({}), /\.ergodex-agent-wallet$/);
});

test("defaults: a new wallet is sealed with small limits, refuses unchecked venues and points at the hosted endpoint", () => {
  const dir = join(scratch("policy"), "wallet");
  const made = createWallet(dir, { password: PASSWORD, scryptN: 1 << 14 });
  const { policy, sealed } = openWallet(dir);
  assert.equal(sealed, true);
  assert.equal(policy.address, made.address);
  assert.deepEqual(
    [policy.endpoint, policy.ergoscan, policy.owner, policy.maxErgPerTx, policy.maxErgPerDay, policy.maxTxPerDay, policy.maxSlippageBps, policy.maxPriceImpactBps, policy.uncheckedVenues, policy.tokens.verified],
    ["https://mcp.ergodex.io", "https://api.ergoscan.me", null, "1", "5", 20, 100, 300, "refuse", true],
  );
});

test("defaults: the agent's own key is the signer and dry run the mode unless the owner says otherwise", () => {
  const dir = join(scratch("signer"), "wallet");
  createWallet(dir, { password: PASSWORD, scryptN: 1 << 14 });
  const config = readConfig({ ERGODEX_AGENT_WALLET: dir });
  assert.deepEqual([config.signer, config.mode, config.mcpUrl, config.ergoscanUrl, config.linkDir], ["key", "dry-run", "https://mcp.ergodex.io", "https://api.ergoscan.me", undefined]);
  assert.equal(readConfig({ ERGODEX_AGENT_WALLET: dir, ERGODEX_AGENT_MODE: "live" }).mode, "live");
  // No wallet yet: the error says how to make one, and a limit in the environment is never taken silently.
  assert.throws(() => readConfig({ ERGODEX_AGENT_WALLET: join(dir, "missing") }), /no wallet in .*wallet create/);
  assert.throws(() => readConfig({ ERGODEX_AGENT_WALLET: dir, ERGODEX_AGENT_MAX_ERG_PER_TX: "100" }), /sealed policy file; remove ERGODEX_AGENT_MAX_ERG_PER_TX/);
});

/* ---------------- The command ---------------- */

test("command: version is the package's, help names every command, an unknown command exits 2", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string; bin: Record<string, string>; dependencies: Record<string, string> };
  assert.equal(VERSION, pkg.version);
  assert.deepEqual(Object.keys(pkg.bin), ["ergodex-agent-wallet"]);
  // One dependency, pinned to an exact version: the signer.
  assert.deepEqual(pkg.dependencies, { "ergo-lib-wasm-nodejs": "0.29.0-alpha-2f840d3" });
  const home = scratch("help");
  assert.equal(cli(["version"], { HOME: home }).out.trim(), pkg.version);
  assert.equal(cli(["--version"], { HOME: home }).out.trim(), pkg.version);
  const help = cli(["help"], { HOME: home });
  assert.equal(help.code, 0);
  for (const word of ["wallet create", "wallet policy-set", "wallet sweep", "stdio", "serve-http", "stop | resume", "ERGODEX_AGENT_MODE=live"]) assert.ok(help.out.includes(word), word);
  const unknown = cli(["send-all"], { HOME: home });
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /^usage: ergodex-agent-wallet/);
});

test("command: with nothing set the wallet lives in ~/.ergodex-agent-wallet, private, and every later command finds it", () => {
  const home = scratch("home");
  const passwordFile = join(home, "password");
  writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  const env = { HOME: home, ERGODEX_WALLET_PASSWORD_FILE: passwordFile };
  const created = cli(["wallet", "create"], env);
  assert.equal(created.code, 0, created.err);
  const address = created.out.trim();
  assert.match(address, /^9[1-9A-HJ-NP-Za-km-z]{50}$/);
  const dir = join(home, ".ergodex-agent-wallet");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir).sort(), ["keystore.json", "policy.json"]);
  for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name);
  assert.equal(cli(["wallet", "address"], env).out.trim(), address);
  const policy = JSON.parse(cli(["policy"], { HOME: home }).out) as Record<string, unknown>;
  assert.deepEqual([policy.address, policy.mode, policy.signer, policy.endpoint, policy.policyApprovedByOwner, policy.stopped], [address, "dry-run", "key", "https://mcp.ergodex.io", true, false]);
  // A second create never replaces the wallet.
  assert.match(cli(["wallet", "create"], env).err, /never overwritten/);
  // Without a wallet the servers do not start, and say how to make one.
  const empty = scratch("empty");
  const none = cli(["policy"], { HOME: empty });
  assert.equal(none.code, 2);
  assert.match(none.err, /no wallet in .*\.ergodex-agent-wallet: create one with `ergodex-agent-wallet wallet create`/);
});

test("stdio: started as an AI app starts it, it answers initialize and agent_status in dry run, without a password", async () => {
  const home = scratch("stdio");
  const dir = join(home, ".ergodex-agent-wallet");
  const made = createWallet(dir, { password: PASSWORD, scryptN: 1 << 14 });
  const child = spawn(process.execPath, [...CLI_FLAGS, CLI, "stdio"], { env: { PATH: process.env.PATH ?? "", HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  const done = new Promise<number | null>((resolve) => child.on("close", resolve));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_status", arguments: {} } })}\n`);
  child.stdin.write("not json\n");
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 30_000);
  const code = await done;
  clearTimeout(timer);
  assert.equal(code, 0, err);
  const answers = out.trim().split("\n").map((line) => JSON.parse(line) as { id: unknown; result?: any; error?: { code: number } });
  assert.equal(answers.length, 3, out);
  assert.deepEqual([answers[0].id, answers[0].result.serverInfo.name, answers[0].result.serverInfo.version, answers[0].result.protocolVersion], [1, "ergodex-agent-wallet", VERSION, "2025-06-18"]);
  assert.doesNotMatch(answers[0].result.instructions, /link_telegram/);
  const status = JSON.parse(answers[1].result.content[0].text) as Record<string, unknown>;
  assert.deepEqual([status.address, status.mode, status.signer, status.maxErgPerTx, status.maxErgPerDay, status.policyApprovedByOwner], [made.address, "dry-run", "key", "1", "5", true]);
  assert.equal(answers[2].error?.code, -32700);
});

/* ---------------- The code under src/shared ---------------- */

test("shared: BLAKE2b is the standard one (the RFC's vector, and node:crypto on 64 bytes)", () => {
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
  assert.equal(hex(blake2b(Buffer.from("abc"))), "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319");
  for (const size of [0, 1, 127, 128, 129, 255, 256, 1000]) {
    const input = randomBytes(size);
    assert.equal(hex(blake2b(input, 64)), createHash("blake2b512").update(input).digest("hex"), `size ${size}`);
  }
});

test("shared: the pool trees derived here are the ones a new pool is pinned to", () => {
  const deployment = cpDeployment("mainnet-staging");
  assert.ok(deployment);
  assert.equal(deployment.n2t.scriptHash, CP_POOL_TREE_HASH.n2t);
  assert.equal(deployment.t2t.scriptHash, CP_POOL_TREE_HASH.t2t);
  assert.match(CL_SHELL_TREE_HASH, /^[0-9a-f]{64}$/);
});

test("shared: the LithosDex pool templates and the V2 order trees are the pinned ones", () => {
  const hash = (hex: string) => Buffer.from(blake2b(Buffer.from(hex, "hex"))).toString("hex");
  assert.equal(hash(LITHOS_POOL_TEMPLATE), LITHOS_POOL_TEMPLATE_HASH);
  assert.equal(hash(LITHOS_T2T_POOL_TEMPLATE), LITHOS_T2T_POOL_TEMPLATE_HASH);
  // The trees a V2 order box is recognised by, and the hashes the order and cancel rules compare with.
  assert.equal(hash(LD2_ORDER_TREE), LD2_ORDER_TREE_HASH);
  assert.equal(hash(LD2_ORDER_TREE), LITHOS_V2_TREE_HASH.order);
  assert.equal(hash(LD2_STREAM_TREE), LD2_STREAM_TREE_HASH);
  assert.equal(hash(LD2_STREAM_TREE), LITHOS_V2_TREE_HASH.stream);
  assert.equal(hash(LD2_CHAIN_TREE), LD2_CHAIN_TREE_HASH);
  assert.equal(hash(LD2_CHAIN_TREE), LITHOS_V2_CHAIN_TREE_HASH);
  assert.equal(hash(LD2_FULL_RANGE_GUARD_TREE), LD2_FULL_RANGE_GUARD_HASH);
  assert.equal(hash(LD2_ROLLUP_FEE_TREE), LD2_ROLLUP_FEE_TREE_HASH);
  assert.equal(hash(LD2_ROLLUP_FEE_TREE), LITHOS_V2_ROLLUP_FEE_TREE_HASH);
});

test("shared: a SigmaUSD register is read as exactly one Long, as the library the source uses reads it", () => {
  const box = (R4: string) => ({ boxId: "0".repeat(64), value: "0", ergoTree: "", creationHeight: 0, assets: [], additionalRegisters: { R4 } });
  // The oracle's real R4 (nanoERG per USD), zero, the signs, and the ends of a Long.
  for (const [hex, value] of [["05b4dd838132", 6_711_965_530n], ["0580f085da2c", 6_000_000_000n], ["0500", 0n], ["0501", -1n], ["0502", 1n], ["05feffffffffffffffff01", (1n << 63n) - 1n], ["05ffffffffffffffffff01", -(1n << 63n)]] as const) {
    assert.equal(longRegister(box(hex), "R4"), value, hex);
  }
  // A longer encoding of the same value, bytes past the end, another type, upper case, past a Long, nothing.
  for (const hex of ["058000", "0500ff", "0400", "05B4DD838132", "0580808080808080808002", "05", ""]) {
    assert.throws(() => longRegister(box(hex), "R4"), /R4/, hex);
  }
});

test("shared: the verified list is ERG first, then tokens with one id each and sane decimals", () => {
  assert.deepEqual(VERIFIED_TOKENS[0], { id: ERG_ID, ticker: "ERG", decimals: 9 });
  const ids = new Set(VERIFIED_TOKENS.map((token) => token.id));
  assert.equal(ids.size, VERIFIED_TOKENS.length);
  for (const token of VERIFIED_TOKENS) {
    assert.match(token.id, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(token.decimals) && token.decimals >= 0 && token.decimals <= 18, token.ticker);
    assert.match(token.ticker, /^[\x20-\x7e]{1,20}$/);
  }
});

/* ---------------- Plain text ---------------- */

test("text: the sources and the documents hold no typographic dashes, bullets, middle dots or curly quotes", () => {
  // En and em dash, bullet, middle dot, curly quotes, ellipsis, arrow, multiplication sign: by code point, so this file stays plain too.
  const banned = new RegExp(`[${[0x2013, 0x2014, 0x2022, 0xb7, 0x2018, 0x2019, 0x201c, 0x201d, 0x2026, 0x2192, 0xd7].map((point) => String.fromCodePoint(point)).join("")}]`);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name === "node_modules") continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|mjs|md|json|yml|service|sh)$/.test(name) || name === "Caddyfile") files.push(path);
    }
  };
  for (const dir of ["src", "test", "e2e", "examples", "scripts", ".github"]) if (existsSync(join(ROOT, dir))) walk(join(ROOT, dir));
  for (const name of ["README.md", "SECURITY.md", "CHANGELOG.md", "LICENSE", "package.json"]) if (existsSync(join(ROOT, name))) files.push(join(ROOT, name));
  assert.ok(files.length > 30);
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => assert.doesNotMatch(line, banned, `${file.slice(ROOT.length + 1)}:${i + 1}`));
  }
});
