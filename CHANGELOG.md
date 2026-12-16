# Changelog

Releases that change what the wallet checks before a signature say so under **Checks**.

## 0.1.0 (2026-12-16)

The first public release.

- The agent's own key: BIP39 (24 words), EIP-3 derivation, a keystore encrypted with scrypt and
  AES-256-GCM, with the owner's limits sealed into it. Signing with ergo-lib-wasm-nodejs 0.28.0.
- An MCP server over stdio (`ergodex-agent-wallet stdio`) and over HTTP on the loopback address with a
  bearer token (`ergodex-agent-wallet serve-http`).
- Actions: swap, limit order, stop and OCO, smart order, DCA plan, cancel, Full range pool create,
  deposit and redeem, a Concentrated (V3) position. Status tools: agent_status, wallet_balance,
  wallet_ledger. The endpoint's read tools pass through.
- Defaults: the hosted endpoint `https://mcp.ergodex.io`, the public ErgoScan API, dry run, the
  wallet in `~/.ergodex-agent-wallet`, 1 ERG a transaction, 5 ERG and 20 transactions a day, slippage
  1 %, price impact 3 %, verified tokens only, unchecked venues refused.
- The owner's side at a terminal: `wallet create`, `import`, `export`, `policy-set`, `check`,
  `sweep`, and `stop` / `resume`.
- The Telegram link (notifications and a remote stop) is included but off unless
  `ERGODEX_AGENT_LINK` is set; it needs a Telegram bot on the same machine.

**Checks**

- Every input and data input is hashed again to its box id.
- The wallet's net change per asset is held to the request and the fees; a swap's outputs go only to
  the wallet, the network fee, the route's pools and their protocol fee receiver.
- An order must be the pinned order v3 contract with the terms asked for and the known executors.
- A new pool or V3 position must stand under the pinned contract.
- A swap leg on a V2 or Full range pool is priced from the pool box the transaction spends.
- The limits, the seal of the policy and the emergency stop are read before every signature, and the
  signed transaction is compared with the checked one.
