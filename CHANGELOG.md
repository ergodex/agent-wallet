# Changelog

Releases that change what the wallet checks before a signature say so under **Checks**.

## 0.6.6 (2026-12-27)

- Every transaction pays the network 0.001 ERG, the least it takes: swaps, protected buys, V3 positions and
  the sweep too (0.002 ERG before), and pool actions (0.0011 ERG before). Orders and cancels already did.

**Checks**

- A transaction that would pay the network more than that 0.001 ERG is not signed.

## 0.6.5 (2026-12-25)

- `v3_collect`, `v3_adjust` and `v3_close` work with the wallet's own key. Before, the signer also ran the
  position's contract and stopped there ("Maximum call stack size exceeded", "memory access out of bounds"),
  so a position opened by the wallet could be changed only with another wallet. Nothing was sent and no funds
  were at risk.
- After such a stop the wallet signs the next transaction as usual. Before, it could sign nothing until it was
  started again.

**Checks**

- In these three actions the wallet signs its own boxes and leaves the position's contract to the node, as
  browser wallets do. What the transaction may do is checked here as before: the position it spends, its new
  amounts, and everything that leaves the wallet.

## 0.6.4 (2026-12-25)

- When the endpoint answers that too many requests came in a minute and names a wait of up to 25 seconds,
  the wallet waits that long once and asks again by itself. The 16th order of a minute no longer fails. A
  longer wait goes to the model as before, and a signed transaction is never sent a second time. The log
  names each wait (`remote_wait`).

No check changed.

## 0.6.3 (2026-12-24)

- Limit, stop, DCA, smart and LithosDex orders and every cancel pay the network 0.001 ERG instead of
  0.002 ERG. Swaps, protected buys and V3 positions keep 0.002 ERG.

**Checks**

- An order or a cancel that would pay the network more than that 0.001 ERG is not signed.

## 0.6.2 (2026-12-24)

- The read tools that ask for an address (`list_orders`, `get_order_history`, `get_portfolio_pnl`,
  `get_balances`, the pool and V3 positions) read this wallet when the call names none.

## 0.6.1 (2026-12-24)

- `wallet_balance`: while transactions wait in the mempool it answers `pendingTransactions` and
  `afterPending`, what the wallet holds once they confirm. Before, `pending` added up the change of every
  waiting transaction, also the change the next one had already spent, so ten trades in a row could read as
  many times the wallet's ERG. No check and no limit used that number.

## 0.6.0 (2026-12-24)

Stricter checks against an endpoint that builds something else than was asked. The hosted ErgoDEX
endpoint does not build such transactions, but the wallet should not have to trust it: please update.

- Another process of the same wallet (the server and a command at the terminal) now shares the 24 hour
  count, held by a lock file beside `ledger.json`.
- `serve-http`: a call whose client left while it waited in the queue is not run, so a retry cannot
  trade twice. Wrong tokens no longer lock out a client with the right one.
- `v3_position` is refused when the planned range is not the one asked for: within 1 %, and the rounding
  to whole raw units that a small position in a token of few decimals cannot avoid.

**Checks**

- Beside the wallet's own boxes a transaction spends exactly the boxes the action names. Before, a build
  could also spend one of the wallet's own open orders, which the same key opens. A cancel takes back the
  one order it names, and with a limit order of the old contracts its own fee box.
- What the pools of a route pay must arrive in the wallet, less at most the slippage cap. A quote with a
  minimum of nothing is refused, and `minOutRaw` of a swap is held here too, not only by the endpoint.
- The protocol fee receiver is read only from the protocol's own config box, known by its NFT.
- `pool_deposit` and `pool_redeem` read the pool box the transaction spends: the pinned pool contract,
  the same pair and LP token as named. A token of your allowlist is never taken for an LP token.
- A sale for ERG counts against the limits at least what its pools pay. A quote of zero is no value.
- A stop may wait for a small number of confirmed blocks only, so it cannot be built never to fire, and a
  smart order may stand for a day at most: its price is of now, and its guarantee stays within the
  slippage asked for.

## 0.5.0 (2026-12-24)

Buy and protect in one transaction.

- New action `protected_buy`: a market buy whose bought asset goes straight into a stop, or a stop with a
  take profit (OCO). One signature, all of it or nothing. The bought asset stands in the order until it
  sells or `cancel_order` returns it. It needs both action kinds, `swap` and `stop`: a policy without one of
  them refuses it, and no policy has to be sealed again.
- A price with an endless decimal (1 / 0.035) is rounded to nine significant digits, what an order can
  hold, instead of being refused. The same rounded price is asked for and checked.

**Checks**

- Every leg of the buy pays what the venue box it spends pays; the order box is the pinned order contract
  of this wallet, holds exactly what the swap buys, and carries the stop, take profit and floor asked
  for, with the ErgoDEX executor alone; the wallet gives the amount and the fees, nothing else.

## 0.4.0 (2026-12-23)

DCA plans by conditions.

- `dca_plan` takes `conditions` (up to 6, all of which must hold: price, RSI, SMA or EMA on 15 minute to
  weekly candles, against a number or each other), `priceOf` (whose price they read) and `waitBlocks`
  (how long the plan may wait, up to a year). The ErgoDEX executor judges them before each part, so this
  wallet need not stay online. The contract itself holds the price cap, the end date and the refund, not
  the conditions.
- Such a plan can wait for a year with its whole amount locked and may trade nothing. The tool asks the
  agent to read `get_dca_quote` first and to tell the owner what its `tellTheOwner` says, and the answer
  carries the same lines.

**Checks**

- The order's register of conditions is written here from what was asked, and the order is signed only
  when it carries exactly that: another level, side, indicator, period or pace is refused, and so is a
  plan by time returned for a request with conditions.
- The expiry must be the wait that was asked for.

## 0.3.0 (2026-12-18)

Every venue's swap legs priced on their own boxes, LithosDex V2 orders, and a new signer build.

- **Signer: ergo-lib-wasm-nodejs `0.29.0-alpha-2f840d3`**, in place of `0.28.0`, pinned exactly. This
  is an alpha build (npm tag `alpha`), chosen on purpose: `0.28.0` cannot read ErgoTree version 3
  scripts, and the Lithos pools are such scripts, so the wallet's key could not sign any route through
  them. The alpha reads them: the tests sign real Lithos (both pool kinds) and V3 route builds offline
  with a throwaway key and verify every proof. It still cannot evaluate a LithosDex V2 order's script,
  so a V2 cancel is signed in its reduced form (below). The package keeps this one dependency.
- New tools: `lithos_order` (a LithosDex V2 protected swap), `lithos_twap` (a TWAP stream) and
  `lithos_limit_order` (a partial limit), built by the endpoint's `build_lithos_order`,
  `build_lithos_twap` and `build_lithos_limit`. They are the owner's existing `swap`, `dca` and `limit`
  actions, so no sealed policy changes; the whole ERG an order locks counts against the limits.
- `cancel_order` takes `venue: "lithos-v2"` for a V2 order; `auto` finds one too.
- A swap leg on a Lithos pool, a V3 range, the SigmaUSD bank or a Machina order is now priced on its
  box instead of being refused as an unchecked venue. A leg on any other venue is still refused under
  the default policy; the refusal names the venue and suggests a smaller amount or another pair.
- A route through a box whose script the signer cannot read is refused right after the build, before
  the limits and any signature, with the venue named and what works instead.
- `src/shared` gains, from the ErgoDEX application: the Lithos, V3, SigmaUSD bank and Machina readers
  and their math, the LithosDex V2 order readers, the node's order of context variables, and the
  LithosDex V2 order and cancel rules of `sign-check-orders.ts` and `sign-check-ops.ts`.
  `venues/amm-v2/decode.ts` now hands a Lithos box to the Lithos reader, as its source does. One
  function is written here instead of copied: the SigmaUSD Long register reader, which its source
  takes from a library (see `src/shared/README.md`).

**Checks**

- Every swap leg is priced on the box the transaction spends, with that venue's own math, and the box
  must stand under its pinned contract: x * y = k for V2 Legacy and Full range pools; for a Lithos pool,
  every constant of the pinned deployment's tree but the per-pool ones, the side fee off the input,
  then the curve on reserves net of pending fees; for a V3 range, a position under the pinned shell
  tree, with the protocol fee of the config box the transaction reads as a data input; for the
  SigmaUSD bank, the bank's own quote at the rate of the oracle box the transaction reads; for a
  Machina order, the order's own fixed price. A leg further under that than the slippage cap, or one
  that pays more than the box can, is refused.
- A LithosDex V2 placement: exactly one output under the pinned V2 order tree of the kind asked, its
  cancel key and payout this wallet's, the amount, minimum, chunks, price, fills, interval, expiry
  (exactly the blocks asked from the order's height), public fallback, price drop guard (200 bps) and
  pools exactly as asked or quoted, the execution fee the quote's and at most 0.05 ERG a fill, the
  quote for this request with placing open, and nothing else moved but change to the wallet and one
  network fee. With the wallet's key, a swap's minimum and a stream's chunk floor are held to the
  market the hub pool boxes the quote names pay now (the V2 and V1 ERG/LIT hubs, or a listed ErgoDEX
  pool, each pinned by its NFT), read by id on ErgoScan, proven by their ids, unspent, priced here,
  within the slippage cap. A partial limit is held to the market as `limit_order` is.
- A LithosDex V2 cancel: the order (its key this wallet's) spent by its cancel path as the only box
  that is not the wallet's, everything it holds back to the wallet but the network fee and a chain's
  own exit fee, and the exit fee named the order's own. With the wallet's key the reduced form the
  endpoint returns must be the checked transaction by the id the Ergo node gives it (and by the id the
  endpoint names), every input must reduce to this wallet's key alone, and no bytes may follow; it is
  read again inside the signer, behind the same stop, seal and policy gates as any signature. After
  signing, every input's proof is verified as this key's signature of the transaction's bytes, and the
  signed outputs are compared with the checked ones.

## 0.2.0 (2026-12-17)

Manage the wallet's own Concentrated (V3) positions after they are opened.

- New tools: `v3_positions` lists the positions this wallet holds (range, current price, pooled
  amounts, uncollected fees, how much can come out); `v3_collect` collects a position's fees;
  `v3_adjust` adds liquidity to or removes liquidity from a position; `v3_close` takes everything
  back and burns the position's key. The last three take the `positionId` of `v3_positions` and
  need the `pool` action kind. `v3_position` now points to them.
- ErgoPay follow-up: after an ErgoPay link the agent tells the person to say when they have
  approved it, then calls `get_ergopay_status` with the session id and reports whether the
  transaction was sent or confirmed, with its id.
- Refusals and the handshake in step with the endpoint: a ticker in place of a token id names
  `find_tokens`, `v3_position` says ERG is tokenX and `feePpm` is a tier of `get_pool_fee_tiers`,
  `pool_deposit` and `pool_redeem` name a V2 Legacy pool for what it is, and an unknown protocol
  revision gets the newest one (2025-11-25).
- `src/shared/position-math.ts` added from the ErgoDEX application (the add and remove math of a V3
  position); `src/shared/sign-check-ops.ts` gains the application's V3 change and close rules.

**Checks**

- A position is one of the wallet's own (by the endpoint's list for the wallet's addresses) and both
  of its tokens are on the allowlist, before anything is built.
- Collect: the transaction spends this position, the position goes on under the same contract, range
  and fee with exactly its amounts and no fees left, and the wallet only gets the fees.
- Add or remove: the new amounts are computed on this machine from the position box the transaction
  spends, and the position must go on with exactly those amounts under the same contract, range and
  fee. A removal is capped at the share that can come out while the position stays open; a position
  out of its range takes no add. The ERG of an add counts against the limits like any other.
- Close: the transaction spends this position, and the wallet gets everything it holds but the key
  and gives only the key and the network fee.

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
