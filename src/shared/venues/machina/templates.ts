/**
 * Machina Finance E2T grid/limit orders (ERG against one token), ported from
 * crux-boxes src/machina/mod.rs. A taker fills an order by spending its
 * box; prices are integer nanoERG per raw token, partial fills allowed, the
 * successor's output index arrives over context variables.
 *
 * "buy"/"sell" are from the taker's side: buy = taker pays ERG, receives the
 * token; sell = taker pays the token, receives ERG.
 * Source: packages/venues/src/machina/templates.ts of the ErgoDEX application.
 */

/** The quote token id the Machina SDK compiles its templates with. */
export const PLACEHOLDER_TOKEN_ID = "cafe05e06b54b00eb0067c7c5e900c4d394030f4ac2e351f873a28f6158ced6e";

export const E2T_GRID_TEMPLATE_HEX =
  "1af401080e20cafe05e06b54b00eb0067c7c5e900c4d394030f4ac2e351f873a28f6158ced6e0500040004000500040005000402d804d601e30104d6027300d603860272027301d604e4c6a7040895e67201d805d605b2a5e4720100d606b2db630872057302017203d607e4c6a70511d6088cb2db6308a7730301720302d6098c720602d1ededededed93c27205c2a7938c720601720293e4c672050408720493e4c672050511720793e4c67205060ec5a795e4e30001d801d60a99c17205c1a7ed91720a730492720a9c9972087209b27207730500d801d60a9972097208ed91720a7306929c720ab2720773070099c1a7c172057204";

export const E2T_LIMIT_TEMPLATE_HEX =
  "1a9d02080e20cafe05e06b54b00eb0067c7c5e900c4d394030f4ac2e351f873a28f6158ced6e05000400040005000580897a05000500d806d601e30004d6027300d603860272027301d604e4c6a70601d605e4c6a70408d606e4c6a7050595e67201d804d607b2a5e4720100d608b2db630872077302017203d6098c720802d60a8cb2db6308a7730301720302d1ed95957204917209730492c172077305ededededed93c27207c2a7938c720801720293e4c672070408720593e4c672070505720693e4c672070601720493e4c67207070ec5a7ed93c27207d0720593e4c67207040ec5a7957204d801d60b99c17207c1a7ed91720b730692720b9c99720a72097206d801d60b997209720aed91720b7307929c720b720699c1a7c172077205";

/** A limit successor below this value pays the owner out instead (order complete). */
export const SAFE_MIN_BOX_VALUE = 1_000_000n;

export const GRID_ACTION_VAR = 0;
export const GRID_CHILD_INDEX_VAR = 1;
export const LIMIT_CHILD_INDEX_VAR = 0;

export type MachinaKind = "grid" | "limit";
export type Side = "buy" | "sell";

export function templateHexOf(kind: MachinaKind): string {
  return kind === "grid" ? E2T_GRID_TEMPLATE_HEX : E2T_LIMIT_TEMPLATE_HEX;
}
