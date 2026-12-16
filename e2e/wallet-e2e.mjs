// End-to-end check of the built package against a live ErgoDEX MCP endpoint, in DRY RUN, with the
// official MCP client (pinned in this folder's package.json).
//
//   npm run build
//   npm ci --ignore-scripts --prefix e2e
//   ERGODEX_E2E_URL=https://mcp.ergodex.io npm run e2e
//
// Without ERGODEX_E2E_URL it does nothing and says so: it needs the network, so it is no part of
// `npm test`. A throwaway wallet is made in a temp directory with a random password and deleted at
// the end: it is never funded, so this run can only prove the read path and the refusals. Nothing is
// signed or sent: the server runs in dry run, and the one live start below is refused before it serves
// anything. ErgoScan is read a handful of times (balance, boxes, history, headers). No secret is
// printed; of the throwaway address only its first characters.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const URL_MCP = (process.env.ERGODEX_E2E_URL ?? "").trim();
if (!URL_MCP) {
  console.log("skipped: set ERGODEX_E2E_URL to an ErgoDEX MCP endpoint (for example https://mcp.ergodex.io) to run the end-to-end check");
  process.exit(0);
}
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
if (!existsSync(CLI)) {
  console.log("the package is not built: run `npm run build` first");
  process.exit(1);
}
// The official client, from this folder's own node_modules (npm ci --ignore-scripts --prefix e2e).
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { checkHeaders } = await import("../dist/wallet/checks.js");
const { createErgoScan } = await import("../dist/wallet/ergoscan.js");
const { checkSigningContext } = await import("../dist/wallet/key.js");

const ERGOSCAN = (process.env.ERGODEX_E2E_ERGOSCAN ?? "").trim() || "https://api.ergoscan.me";
const SIGUSD = "03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04";
const UNLISTED = "7ba2a85fdb302a181578b1f64cb4a533d89b3f8de4159efece75da41041537f9";
/** RSN: verified, and 0.1 ERG of it is one V2 pool leg (0.1 ERG of SigUSD is under one cent: no route). */
const RSN = "8b08cdd5449a9592a9e79711d7d79249d7a03c535d17efaee83e216e80a44c4b";

const root = mkdtempSync(join(tmpdir(), "agent-wallet-e2e-"));
const dir = join(root, "wallet");
const passwordFile = join(root, "password");
const tokenFile = join(root, "http-token");
writeFileSync(passwordFile, `${randomBytes(24).toString("base64")}\n`, { mode: 0o600 });
const TOKEN = randomBytes(32).toString("hex");
writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
// A home of this run's own: nothing here can reach a real wallet in the home directory.
const baseEnv = { PATH: process.env.PATH ?? "", HOME: root };
const walletEnv = { ...baseEnv, ERGODEX_AGENT_SIGNER: "key", ERGODEX_AGENT_WALLET: dir, ERGODEX_WALLET_PASSWORD_FILE: passwordFile, ERGODEX_AGENT_HTTP_TOKEN_FILE: tokenFile };

let failed = 0;
async function step(name, work) {
  const started = Date.now();
  try {
    const note = await work();
    console.log(`ok    ${name}${note ? `: ${note}` : ""} (${Date.now() - started} ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${String(error?.message ?? error).slice(0, 300)}`);
  }
}
const need = (condition, message) => {
  if (!condition) throw new Error(message);
};
const cli = (args, env = walletEnv) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", input: "" });
const filesHash = () => createHash("sha256").update(readFileSync(join(dir, "policy.json"))).update(readFileSync(join(dir, "keystore.json"))).digest("hex");
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** Starts serve-http; resolves with the child once it listens, or rejects with what it said on stderr. */
function serve(env, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "serve-http", "--port", String(port)], { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    const timer = setTimeout(() => reject(new Error(`no answer in 20 s: ${err.slice(0, 200)}`)), 20_000);
    child.stderr.on("data", (chunk) => {
      err += chunk;
      if (err.includes('"agent_http_listening"')) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`exited ${code}: ${err.trim().slice(0, 200)}`), { code, stderr: err }));
    });
  });
}

async function tool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw Object.assign(new Error(text), { refusal: true });
  return JSON.parse(text);
}
const refusalOf = async (work) => {
  try {
    await work();
  } catch (error) {
    if (error.refusal) return error.message;
    throw error;
  }
  throw new Error("expected a refusal, got an answer");
};

let address = "";
let server = null;
let client = null;
try {
  await step("wallet create: prints only the address; keystore and policy 0600 in a 0700 folder", async () => {
    const made = cli(["wallet", "create", "--dir", dir, "--endpoint", URL_MCP, "--ergoscan", ERGOSCAN]);
    need(made.status === 0, made.stderr);
    const lines = made.stdout.trim().split("\n");
    need(lines.length === 1 && /^9[1-9A-HJ-NP-Za-km-z]{50}$/.test(lines[0]), "stdout is not one address");
    address = lines[0];
    need((statSync(dir).mode & 0o777) === 0o700, "folder mode");
    for (const file of ["keystore.json", "policy.json"]) need((statSync(join(dir, file)).mode & 0o777) === 0o600, `${file} mode`);
    return `${address.slice(0, 6)}..., ${made.stderr.match(/policy [0-9a-f]{16}/)?.[0]}`;
  });

  await step("wallet check: the password opens the keystore and the policy is the sealed one", async () => {
    const checked = cli(["wallet", "check", "--dir", dir]);
    need(checked.status === 0 && checked.stdout.startsWith("ok: 9"), checked.stderr);
  });

  await step("live mode refuses to start on a password file others can read", async () => {
    chmodSync(passwordFile, 0o644);
    try {
      const port = await freePort();
      const error = await serve({ ...walletEnv, ERGODEX_AGENT_MODE: "live" }, port).then(
        (child) => {
          child.kill("SIGTERM");
          throw new Error("it started");
        },
        (refused) => refused,
      );
      need(error.code === 2 && /password file is readable by others/.test(error.stderr), error.message);
    } finally {
      chmodSync(passwordFile, 0o600);
    }
  });

  const port = await freePort();
  const url = `http://127.0.0.1:${port}/mcp`;
  await step("serve-http in dry run on 127.0.0.1", async () => {
    server = await serve({ ...walletEnv, ERGODEX_AGENT_MODE: "dry-run" }, port);
    return `port ${port}, pid ${server.pid}`;
  });

  await step("without the bearer token, or with another, nothing is served", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const none = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    const wrong = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${"0".repeat(64)}` }, body });
    const get = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    need(none.status === 401 && wrong.status === 401 && get.status === 405, `${none.status} ${wrong.status} ${get.status}`);
  });

  client = new Client({ name: "ergodex-wallet-e2e", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));

  await step("tools/list: the wallet's tools, the remote read tools, no tool that sets a limit or pays an address", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const wanted of ["agent_status", "wallet_balance", "wallet_ledger", "swap", "limit_order", "dca_plan", "pool_create", "get_quote", "get_tx_status"]) need(names.includes(wanted), `missing ${wanted}`);
    need(!names.some((n) => /^build_|submit_signed_tx|polic|approve|sweep|export|withdraw|transfer|send/.test(n)), "a raw build, the raw submit or a policy tool is offered");
    return `${names.length} tools`;
  });

  await step("agent_status: the key, dry run, the proposed limits, sealed by the owner", async () => {
    const status = await tool(client, "agent_status");
    need(status.signer === "key" && status.mode === "dry-run" && status.address === address, "signer or mode");
    need(status.maxErgPerTx === "1" && status.maxErgPerDay === "5" && status.maxTxPerDay === 20 && status.maxSlippageBps === 100 && status.maxPriceImpactBps === 300 && status.uncheckedVenues === "refuse", "limits");
    need(status.policyApprovedByOwner === true && status.remaining24h.erg === "5" && status.remaining24h.transactions === 20, "seal or remaining");
    return `policy ${status.policy}, ${status.allowedTokens} tokens allowed`;
  });

  await step("wallet_balance from ErgoScan (live read): an empty new wallet", async () => {
    const balance = await tool(client, "wallet_balance");
    need(balance.source === "ergoscan" && balance.confirmed.erg === "0" && balance.unspentBoxes === 0, JSON.stringify(balance).slice(0, 200));
    return "0 ERG, 0 boxes";
  });

  await step("wallet_ledger: no trades; ErgoScan's history of the address is empty", async () => {
    const ledger = await tool(client, "wallet_ledger");
    need(Array.isArray(ledger.trades) && ledger.trades.length === 0 && Array.isArray(ledger.chain) && ledger.chain.length === 0, JSON.stringify(ledger).slice(0, 200));
  });

  await step("ErgoScan's last 10 headers are one chain and ergo-lib reads them as a signing context (live)", async () => {
    const headers = await createErgoScan({ base: ERGOSCAN }).headers(10);
    checkHeaders(headers, Date.now());
    return `${checkSigningContext(headers)} headers, newest ${headers[0].height}`;
  });

  await step("get_network_status passes through from the endpoint", async () => {
    const status = await tool(client, "get_network_status");
    need(status.healthy === true && status.height > 1_900_000, "not healthy");
    return `height ${status.height}`;
  });

  await step("swap 0.1 ERG to RSN: built remotely for this address, refused there (no funds), nothing signed", async () => {
    const text = await refusalOf(() => tool(client, "swap", { sell: "ERG", buy: RSN, amount: "100000000" }));
    need(/no spendable boxes|wallet has no|not enough|insufficient/i.test(text), text);
    return text.slice(0, 90);
  });

  await step("the owner's limits refuse before any build: amount, token, slippage, a DCA plan", async () => {
    const amount = await refusalOf(() => tool(client, "swap", { sell: "ERG", buy: SIGUSD, amount: "2000000000" }));
    need(/2 ERG out of the wallet before fees; the owner's limit is 1 ERG per transaction/.test(amount), amount);
    const token = await refusalOf(() => tool(client, "swap", { sell: "ERG", buy: UNLISTED, amount: "100000000" }));
    need(/not on the owner's allowlist/.test(token), token);
    const slippage = await refusalOf(() => tool(client, "swap", { sell: "ERG", buy: SIGUSD, amount: "100000000", slippageBps: 300 }));
    need(/over the owner's cap of 100 bps/.test(slippage), slippage);
    const dca = await refusalOf(() => tool(client, "dca_plan", { sell: "ERG", buy: SIGUSD, amount: "10000000000", parts: 168, intervalBlocks: 30 }));
    need(/10 ERG out of the wallet before fees; the owner's limit is 1 ERG per transaction/.test(dca), dca);
  });

  await step("off unless the owner says so: an ErgoPay link, and a stop under the default slippage cap", async () => {
    const link = await refusalOf(() => tool(client, "swap", { sell: "ERG", buy: RSN, amount: "100000000", ergopay: true }));
    need(/ErgoPay links are off for this wallet/.test(link), link);
    const stop = await refusalOf(() => tool(client, "stop_order", { sell: "ERG", buy: RSN, amount: "500000000", stop: "1" }));
    need(/a stop needs room of at least 200 bps under its stop price; the owner's slippage cap is 100 bps/.test(stop), stop);
    const status = await tool(client, "agent_status");
    need(status.ergopayLinks === false, "ergopayLinks");
  });

  await step("limit_order under the market is refused by the key's own check; one above it goes on to the build", async () => {
    const under = await refusalOf(() => tool(client, "limit_order", { sell: "ERG", buy: SIGUSD, amount: "500000000", price: "0.0001" }));
    need(/sells for less than the market pays now/.test(under), under);
    const above = await refusalOf(() => tool(client, "limit_order", { sell: "ERG", buy: SIGUSD, amount: "500000000", price: "5" }));
    need(!/market pays now/.test(above), above);
    return above.slice(0, 80);
  });

  await step("the model cannot change a limit: extra arguments are ignored, policy tools do not exist, the files stay", async () => {
    const before = filesHash();
    const status = await tool(client, "agent_status", { maxErgPerTx: "1000", maxErgPerDay: "1000" });
    need(status.maxErgPerTx === "1", "the limit moved");
    for (const name of ["set_limits", "wallet_policy_set", "approve", "sweep", "export"]) {
      const text = await refusalOf(() => tool(client, name, { maxErgPerTx: "1000" }));
      need(/unknown tool/.test(text), `${name}: ${text}`);
    }
    need(filesHash() === before, "the policy or keystore changed");
  });

  await step("the emergency stop refuses every action; resume asks the owner at a terminal", async () => {
    const stopped = cli(["stop"]);
    need(stopped.status === 0, stopped.stderr);
    const text = await refusalOf(() => tool(client, "swap", { sell: "ERG", buy: SIGUSD, amount: "100000000" }));
    need(/emergency stop/.test(text), text);
    // No terminal here: `resume` refuses, and the agent stays stopped.
    const resumed = cli(["resume"]);
    need(resumed.status === 2 && /asks the owner at a terminal/.test(resumed.stderr), `resume without a terminal: ${resumed.status}`);
    need((await tool(client, "agent_status")).stopped === true, "resumed without the owner");
    // What the owner's RESUME does, on this run's own throwaway wallet directory.
    rmSync(join(dir, "STOP"));
    need((await tool(client, "agent_status")).stopped === false, "still stopped");
  });

  await step("stdio: the same server next to an agent, through the official client", async () => {
    const local = new Client({ name: "ergodex-wallet-e2e-stdio", version: "0.1.0" });
    await local.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "stdio"], env: { ...walletEnv, ERGODEX_AGENT_MODE: "dry-run" }, stderr: "ignore" }));
    try {
      const status = await tool(local, "agent_status");
      need(status.signer === "key" && status.mode === "dry-run" && status.address === address, "status");
    } finally {
      await local.close();
    }
  });
} finally {
  await client?.close().catch(() => {});
  if (server) server.kill("SIGTERM");
  // The throwaway wallet goes: only this run's own temp folder.
  if (root.startsWith(join(tmpdir(), "agent-wallet-e2e-"))) rmSync(root, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall steps passed; the throwaway wallet was deleted" : `\n${failed} step(s) failed; the throwaway wallet was deleted`);
process.exitCode = failed === 0 ? 0 : 1;
