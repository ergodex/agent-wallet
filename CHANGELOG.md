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
- The keystore password comes from a private file, a systemd credential or the keyboard. It is
  never read from an environment variable; `ERGODEX_WALLET_PASSWORD` is refused by name.
- ErgoPay links (`ergopay: true`) are off unless the owner seals `--ergopay yes` into the policy.
  A policy without the field is off and keeps the fingerprint it had.
- The endpoint must be https; plain http is taken only on the machine itself.
- Of the endpoint's tools only the read ones (`get_`, `find_`, `list_`) pass through.
- Errors that go back to the model carry no local file paths.
- The Telegram link (notifications and a remote stop) is included but off unless
  `ERGODEX_AGENT_LINK` is set; it needs a Telegram bot on the same machine.

**Checks**

- Every input and data input is hashed again to its box id.
- The wallet's net change per asset is held to the request and the fees; a swap's outputs go only to
  the wallet, the network fee, the route's pools and their protocol fee receiver.
- An order must be the pinned order v3 contract with the terms asked for and the known executors.
- A stop: its slippage is capped by the owner's slippage cap (a stop needs 200 bps or more, so none
  is placed under the default cap of 100); the stop and the take profit are the prices asked; the
  floor is the stop less the slippage; the stop is below and the take profit above the quoted market.
- A new pool or V3 position must stand under the pinned contract.
- A swap leg on a V2 or Full range pool is priced from the pool box the transaction spends.
- The limits, the seal of the policy and the emergency stop are read before every signature, and the
  signed transaction is compared with the checked one.
