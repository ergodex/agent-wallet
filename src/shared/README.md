# Code shared with the ErgoDEX application

The checks in this folder were not written for this package: they are the same code the ErgoDEX web
application runs before a person signs a transaction, and the same pool decoders the ErgoDEX router
uses. They were brought here from the private ErgoDEX repository (commit `6ce5fa0c`, 2026-12-16; the
V3 additions of 0.2.0 from commit `857ecaad`, 2026-12-17) so that the wallet reads a transaction the
way the application does.

What "the same" means here: the logic of every function kept is unchanged, line for line. Three kinds
of edits were made, and nothing else:

1. Parts the wallet never calls were left out (browser wallet helpers, the checks of screens an agent
   has no tool for, venues the wallet does not price).
2. Imports point at this folder.
3. Comments were rewritten for readers outside the project.

| File here | Comes from | What was kept |
| --- | --- | --- |
| `sign-check-model.ts` | `apps/web/app/sign-check-model.ts` | Box ids and bytes, address to tree, the swap check `checkSignature`, the fee allowances |
| `sign-check-ops.ts` | `apps/web/app/sign-check-ops.ts` | `checkFlows` and the rules for Full range pools (mint, create, deposit, redeem), V3 positions (create, collect, add or remove, close) and a cancel |
| `sign-check-orders.ts` | `apps/web/app/sign-check-orders.ts` | The order v3 rule (limit, stop, smart order, DCA) with the pinned order contract |
| `sigma-tree.ts` | `apps/web/app/sigma-tree.ts` | Hex and VLQ readers |
| `hash.ts` | `apps/web/app/recipient-model.ts` | BLAKE2b and Base58 |
| `order-erg.ts` | `apps/web/app/balance-check.ts` | The ERG an order v3 takes besides its amount |
| `cp-math.ts` | `apps/web/app/liquidity/cp-math.ts` | Deposit and redeem arithmetic of a Full range pool |
| `position-math.ts` | `apps/web/app/liquidity/position-math.ts` | Add and remove arithmetic of a V3 position |
| `pool-floor.ts` | `apps/web/app/liquidity/fee-ladder-model.ts` | One constant: the ERG a Full range pool keeps |
| `dca.ts` | `apps/api/src/dca3.ts` | Two constants and `graceBlocks` |
| `verified-tokens.ts` | `apps/web/app/verified-tokens.ts` | The token ids, tickers and decimals of the verified list |
| `venues/sigma.ts` | `packages/venues/src/sigma.ts` | Reading an ErgoTree's template |
| `venues/types.ts` | `packages/venues/src/types.ts` | The pool state of a constant-product pool |
| `venues/amm-v2/` | `packages/venues/src/amm-v2/` | The V2 pool decoder and its two templates |
| `venues/cp-v1/` | `packages/venues/src/cp-v1/` | The Crux Full range pool decoder and its trees |

Three lines of code differ from their source on purpose:

- `venues/amm-v2/decode.ts`: a box under any other contract decodes to `null`. The source goes on to
  try one more venue there; the wallet's price check takes only V2 and Full range pools, so the
  answer for such a box is a refusal either way.
- `venues/types.ts`: the pool state's `venueId` names the two venues kept.
- `venues/cp-v1/templates.ts`: BLAKE2b comes from `hash.ts` instead of a library, so the package
  keeps one dependency. `test/package.test.ts` checks the hashes it gives against the pinned ones.

The Crux contracts and the constants named after crux-boxes come from Crux Finance's code.

When the application's checks change, this folder is updated from them and the change is noted in
`CHANGELOG.md`.
