/**
 * What the package does when the owner sets nothing: where the wallet lives, which endpoint builds the
 * transactions and which API gives the second view of the chain. Every one of them can be changed, the
 * endpoint and the ErgoScan address only by the owner (they are part of the sealed policy).
 */
import { homedir } from "node:os";
import { join } from "node:path";

/** The package's version, as package.json has it (test/package.test.ts keeps the two equal). */
export const VERSION = "0.6.1";

/** The hosted ErgoDEX MCP endpoint: it reads the market and builds unsigned transactions; it never sees a key. */
export const DEFAULT_ENDPOINT = "https://mcp.ergodex.io";

/** The public ErgoScan API: the wallet's balance and boxes, the check before sending, the second relay. */
export const DEFAULT_ERGOSCAN = "https://api.ergoscan.me";

/** The wallet directory: ERGODEX_AGENT_WALLET, else `.ergodex-agent-wallet` in the home directory. */
export function walletDirOf(env: Record<string, string | undefined> = process.env): string {
  return (env.ERGODEX_AGENT_WALLET ?? "").trim() || join(homedir(), ".ergodex-agent-wallet");
}
