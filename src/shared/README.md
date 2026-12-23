# Code shared with the ErgoDEX application

The checks in this folder were not written for this package: they are the same code the ErgoDEX web
application runs before a person signs a transaction, and the same pool, position, bank and order
decoders the ErgoDEX router uses. They were brought here from the private ErgoDEX repository (commit
`6ce5fa0c`, 2026-12-16; the V3 additions of 0.2.0 from commit `857ecaad`, 2026-12-17; the venue price
checks and LithosDex V2 orders of 0.3.0 from commit `a54b2f0f`, 2026-12-18; the DCA conditions of 0.4.0
from commit `dcc3f787`, 2026-12-23) so that the wallet reads a
transaction the way the application does.

What "the same" means here: the logic of every function kept is unchanged, line for line. Three kinds
of edits were made, and nothing else:

1. Parts the wallet never calls were left out (browser wallet helpers, the checks of screens an agent
   has no tool for, venues the wallet does not price, the builders of transactions it only reads).
2. Imports point at this folder.
3. Comments were rewritten for readers outside the project.

| File here | Comes from | What was kept |
| --- | --- | --- |
| `sign-check-model.ts` | `apps/web/app/sign-check-model.ts` | Box ids and bytes, address to tree, the swap check `checkSignature`, the fee allowances |
| `sign-check-ops.ts` | `apps/web/app/sign-check-ops.ts` | `checkFlows` and the rules for Full range pools (mint, create, deposit, redeem), V3 positions (create, collect, add or remove, close), a cancel and a LithosDex V2 cancel |
| `sign-check-orders.ts` | `apps/web/app/sign-check-orders.ts` | The order v3 rule (limit, stop, smart order, DCA) with the pinned order contract, and the LithosDex V2 order rule |
| `sigma-tree.ts` | `apps/web/app/sigma-tree.ts` | Hex and VLQ readers |
| `hash.ts` | `apps/web/app/recipient-model.ts` | BLAKE2b and Base58 |
| `order-erg.ts` | `apps/web/app/balance-check.ts` | The ERG an order v3 takes besides its amount |
| `cp-math.ts` | `apps/web/app/liquidity/cp-math.ts` | Deposit and redeem arithmetic of a Full range pool |
| `position-math.ts` | `apps/web/app/liquidity/position-math.ts` | Add and remove arithmetic of a V3 position |
| `pool-floor.ts` | `apps/web/app/liquidity/fee-ladder-model.ts` | One constant: the ERG a Full range pool keeps |
| `dca.ts` | `apps/api/src/dca3.ts` | Two constants and `graceBlocks` |
| `dca-conditions.ts` | `apps/api/src/conditions.ts`, `dca3-conditions.ts`, `indicators.ts` | The grammar of a plan's conditions, its tool schema and `condLongs`, the register it is written to; the reading of candles is left out |
| `verified-tokens.ts` | `apps/web/app/verified-tokens.ts` | The token ids, tickers and decimals of the verified list |
| `venues/sigma.ts` | `packages/venues/src/sigma.ts` | Reading an ErgoTree's template |
| `venues/types.ts` | `packages/venues/src/types.ts` | The pool state of a constant-product pool |
| `venues/amm-v2/` | `packages/venues/src/amm-v2/` | The V2 pool decoder and its two templates; `amountOut` and `applySlippage` of the quote |
| `venues/cp-v1/` | `packages/venues/src/cp-v1/` | The Crux Full range pool decoder and its trees |
| `venues/lithos/` | `packages/venues/src/lithos/` | The LithosDex pool decoder, its pinned trees and the swap math (`lithosSwapOut`) |
| `venues/clmm-v3/` | `packages/venues/src/clmm-v3/` | The V3 position reader, the curve (`quoteExactIn`) and the protocol fee (`parseClProtocolConfig`, `quoteForBudget`) |
| `venues/stables/` | `packages/venues/src/stables/` | The SigmaUSD bank and oracle readers and the bank's own quote |
| `venues/machina/` | `packages/venues/src/machina/` | The Machina order reader and the fill planner (`planMachinaFill`) |
| `venues/routing/` | `packages/venues/src/routing/` | The bank and Machina as route venues: `sigmaUsdRouteAction`, `exactInputQuote`, `machinaSide`, `quoteMachinaRoute` |
| `venues/lithos-v2-orders/` | `packages/venues/src/lithos-v2-orders/` | The LithosDex V2 order trees, the register decoders, the order reader and cancel info, the full-range pool reader and its protected-fee output |
| `venues/extension-order.ts` | `packages/venues/src/extension-order.ts` | Context variables in the Ergo node's order, for the id the node gives a transaction |

Three things differ from their source on purpose:

- `venues/cp-v1/templates.ts`: BLAKE2b comes from `hash.ts` instead of a library, so the package
  keeps one dependency. `test/package.test.ts` checks the hashes it gives against the pinned ones.
- `venues/stables/parse.ts`: `longRegister` reads a register's Long and encodes the value again with
  `sigma.ts`, where the source decodes and encodes with `@fleet-sdk/serializer`, so the package keeps
  one dependency. It takes and refuses the same registers: the value in its one shortest encoding,
  nothing after it. `test/package.test.ts` runs it on real and malformed registers.
- `venues/lithos-v2-orders/constants.ts`: the V2 hub's NFT is declared here; the source takes it from
  the LithosDex V2 pools module, which the wallet does not need.

The tests carry the endpoint's side of LithosDex V2 orders in `test/fixtures/lithos-v2-api.ts` (how an
order box and a cancel are built, the settlement singleton, the hubs' quotes), from the same source:
the wallet only reads those, so they are not in this folder.

The Crux contracts and the constants named after crux-boxes come from Crux Finance's code.

When the application's checks change, this folder is updated from them and the change is noted in
`CHANGELOG.md`.
