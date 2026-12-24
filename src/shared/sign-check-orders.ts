/**
 * The order a build places, read before it is signed (sign-check-model.ts).
 *
 * Counting only what leaves the wallet is not enough for an order: a build that paid the amount to
 * another address, or placed the order at another price, for another token, with a higher executor
 * fee or for another executor, would pass. So every output is accounted for:
 *  - the wallet's own (its change), the miner's fee (at most the fee set), and exactly one order box;
 *  - an order v3 (limit, take profit, stop and OCO, smart order, DCA): its tree is the pinned v3
 *    template with the wallet's own tree (refund) and key (owner), its registers what was asked:
 *    R4 the price and the expiry, R5 the executor fee (at most the builder's ceiling), R6 what it
 *    sells and buys (the fee in ERG), R7 payout to the wallet, R8 only executors named here, R9 none,
 *    or the DCA schedule, its conditions or the stop as asked; its first token is its own (one unit, the first
 *    input's id) and it holds the amount sold.
 * The wallet's net change is then read as before (sign-check-ops.ts checkFlows): it gives at most the
 * amount, ERG at most the fees. Pure: no network, no wallet.
 */
import { addressTree, amountOf, ERG_ID, ORDER_PART_FEE_MAX, type TxBox } from "./sign-check-model.ts";
import { blake2b } from "./hash.ts";
import { collLongs, MINER_FEE_TREE, type RuleOf, type WalletView } from "./sign-check-ops.ts";
import { bytesToHex, hexToBytes, readVlq } from "./sigma-tree.ts";

/* ---------------- Order v3 ---------------- */

/**
 * The limit order v3 contract (crux-boxes limit_order/v3/template.rs LIMIT_ORDER_V3_TEMPLATE_HEX):
 * the expression after its two constants, 0 the refund script and 1 the owner's key.
 */
export const V3_ORDER_TEMPLATE = "d803d601e4e30004d602d901020eafa5d9010463afdb63087204d901064d0e948c7206017202d603d901033c630ed802d6058c720302d6068c7203019593b172050400c17206b0db630872060500d90107414d0ed802d6098c720702d60a8c72070195938c72090172059a720a8c720902720a959372010400d801d604db6308a7ea02cd7301d195ed91b172040400938cb27204040000020502da7202018cb27204040000010101959372010402d805d604b2e4c6a70411040400d605db6308a7d606b27205040000d607b2a5e4e3010400d6088c720601d1ededededededed9172040500927ea3057204938c7206020502eded93c272077300e6c67207040e93e4c67207040e7208edefe6c672070505afdb63087207d901094d0eae7205d9010b4d0e938c720b018c720901da7202017208af7205d901094d0ed801d60b8c720901ec93720b720892da72030186027207720bda7203018602a7720b92c1720799c1a705c0a38601d801d604937201040495ec72049372010406d810d605db6308a7d6068cb2720504000001d607e4c6a70411d608b27207040000d609b27207040200d60ae4c6a70505d60bb27207040400d60cb2a5e4e3010400d60de4c6a7061ad60ee4c6a70813d60fb2720d040200d610b2720d040000d611b2720d040400d612d901124d6399da72030186028c72120172109593721072118c7212020500d613060100d614d9011459d803d6168c721401d6178c721402d618d901180e927eda7203018602720c721806dad9011a0e99997eda7203018602a7721a069593721a72107e72160672139593721a72117e7217067213017218ededec93b1720f0400da721801830002af7205d901194d0ed801d61b8c721901ecec93721b720693721b720fda721801721b929c9a997eda7203018602720c720f067eda7203018602a7720f069593720f72117e72170672137e7209069c7e7216067e720806ea02d1ededededed93da7203018602a7720605029172080500917209050092720a0500ec93720b05008f7ea305720b957204d805d615da7212018602a7720ad616e4c6720c0505d617da7212018602720c7216d6189972157217d61999720a7216edededededededededededed93c2720cc2a791b1db6308720c0400938cb2db6308720c040000017206938cb2db6308720c04000002050293da7203018602720c7206050293e4c6720c0411720793e4c6720c061a720d93e4c6720c070ee4c6a7070e93e4c6720c0813720eefe6c6720c090eafdb6308720cd9011a4d0ed801d61c8c721a01ecec93721c720693721c720fae7205d9011d4d0e938c721d01721cedededed917218050091721705009272160500907216720a909c7e7219067e7215069c7e720a067e721806da721401860272187219d801d615da7212018602a7720aedededed9172150500eded93c2720ce4c6a7070ee6c6720c040e93e4c6720c040e7206edefe6c6720c0505afdb6308720cd901164d0ed801d6188c721601ec937218720fae7205d901194d0e938c7219017218da7202017206da72140186027215720acdb2720ee4e3020400d10100";

/** ErgoDEX's executor: the only one of a smart order, a DCA plan and a stop. */
export const OUR_EXECUTOR = "0358f4b5c2fbf9fc145bae24aebccaca64b1a0e403e7a71afa5a99e3afe73e9545";
/** Crux's executor: a limit order's backup. */
export const CRUX_EXECUTOR = "03bef3393790274ab18b064eba941363228a4ee39027fe6df5bcf28c3ddc1b64dc";
/** A limit order's executors. */
export const LIMIT_EXECUTORS: readonly string[] = [OUR_EXECUTOR, CRUX_EXECUTOR];
export const OUR_EXECUTORS: readonly string[] = [OUR_EXECUTOR];

/** A limit order with no expiry chosen waits Crux's longest. */
export const LIMIT_MAX_EXPIRY_BLOCKS = 3 * 262_800;

/** The blocks to expiry a limit, a take profit or a stop is built with: `blocks`, or the longest when none. */
export function limitExpiryBlocks(blocks: unknown): number {
  if (blocks == null || blocks === "" || blocks === 0 || blocks === "0") return LIMIT_MAX_EXPIRY_BLOCKS;
  const n = Number(blocks);
  return Number.isInteger(n) && n > 0 ? n : -1;
}

/** Raw taken per raw given. */
export interface Ratio {
  num: bigint;
  den: bigint;
}

/** a.num x b.den against b.num x a.den: -1, 0 or 1. */
function compare(a: Ratio, b: Ratio): number {
  const left = a.num * b.den;
  const right = b.num * a.den;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * A price as text, as the builder reads it: what one of the given gets, in
 * human units, as raw taken per raw given. Null when it is not a positive decimal of at most 12 places.
 */
export function priceRatio(text: string, givenDecimals: number, takenDecimals: number): Ratio | null {
  const value = typeof text === "string" ? text.trim() : "";
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const [whole, frac = ""] = value.split(".");
  if (frac.length > 12) return null;
  let num = BigInt(whole + frac);
  let den = 10n ** BigInt(frac.length);
  if (num <= 0n) return null;
  const exp = takenDecimals - givenDecimals;
  if (exp >= 0) num *= 10n ** BigInt(exp);
  else den *= 10n ** BigInt(-exp);
  return { num, den };
}

/**
 * A price an agent computed (1 / 0.035) as an order can hold it: at most nine significant digits and the
 * 12 places priceRatio reads. An order keeps its price as two 64-bit numbers, and twelve digits of a price
 * in a token with few decimals (ERG in SigUSD) do not fit them. Nine move it by less than one part in
 * a hundred million. Left as it is when it is no such decimal, or when a very small price would lose more
 * than one part in a million to the 12 places (the caller's own refusal names the limit).
 */
export function shortPrice(text: string): string {
  const match = /^(\d{1,30})(?:\.(\d{1,60}))?$/.exec(text);
  if (!match || match[2] == null) return text;
  const digits = BigInt(match[1] + match[2]);
  const length = digits.toString().length;
  const drop = Math.max(0, match[2].length - 12, Math.min(match[2].length, length - 9));
  if (digits === 0n || drop === 0) return text;
  const cut = 10n ** BigInt(drop);
  const kept = (digits + cut / 2n) / cut;
  const moved = kept * cut > digits ? kept * cut - digits : digits - kept * cut;
  if (kept === 0n || moved * 1_000_000n > digits) return text;
  const places = match[2].length - drop;
  const padded = kept.toString().padStart(places + 1, "0");
  const frac = places ? padded.slice(-places).replace(/0+$/, "") : "";
  return `${places ? padded.slice(0, -places) : padded}${frac ? `.${frac}` : ""}`;
}

/** The tree an order v3 of `ownerTree` (a wallet's P2PK tree) stands under: refund to it, cancel by its key. */
export function v3OrderTree(ownerTree: string): string | null {
  if (!/^0008cd0[23][0-9a-f]{64}$/.test(ownerTree)) return null;
  return `10020e24${ownerTree}07${ownerTree.slice(6)}${V3_ORDER_TEMPLATE}`;
}

/** A register holding a Long (05, ZigZag VLQ), or null. */
function longOf(hex: unknown): bigint | null {
  const bytes = typeof hex === "string" ? hexToBytes(hex) : null;
  if (!bytes || bytes[0] !== 0x05) return null;
  const n = readVlq(bytes, 1);
  if (!n || n[1] !== bytes.length) return null;
  return (n[0] >> 1n) ^ -(n[0] & 1n);
}

/** A register holding a Coll[Byte] (0e), as hex, or null. */
function bytesOf(hex: unknown): string | null {
  const bytes = typeof hex === "string" ? hexToBytes(hex) : null;
  if (!bytes || bytes[0] !== 0x0e) return null;
  const n = readVlq(bytes, 1);
  if (!n || n[1] + Number(n[0]) !== bytes.length) return null;
  return bytesToHex(bytes.subarray(n[1]));
}

/** A register holding a Coll[Coll[Byte]] (1a), each as hex, or null. */
function bytesListOf(hex: unknown): string[] | null {
  const bytes = typeof hex === "string" ? hexToBytes(hex) : null;
  if (!bytes || bytes[0] !== 0x1a) return null;
  const count = readVlq(bytes, 1);
  if (!count || count[0] > 16n) return null;
  const out: string[] = [];
  let at = count[1];
  for (let i = 0n; i < count[0]; i++) {
    const size = readVlq(bytes, at);
    if (!size || size[1] + Number(size[0]) > bytes.length) return null;
    out.push(bytesToHex(bytes.subarray(size[1], size[1] + Number(size[0]))));
    at = size[1] + Number(size[0]);
  }
  return at === bytes.length ? out : null;
}

/** A register holding a Coll[GroupElement] (13), each key as hex, or null. */
function keysOf(hex: unknown): string[] | null {
  const bytes = typeof hex === "string" ? hexToBytes(hex) : null;
  if (!bytes || bytes[0] !== 0x13) return null;
  const count = readVlq(bytes, 1);
  if (!count || count[0] > 16n || count[1] + Number(count[0]) * 33 !== bytes.length) return null;
  const out: string[] = [];
  for (let i = 0; i < Number(count[0]); i++) out.push(bytesToHex(bytes.subarray(count[1] + i * 33, count[1] + (i + 1) * 33)));
  return out;
}

/** An asset id as an order's R6 writes it: ERG is empty. */
const idHex = (assetId: string) => (assetId === ERG_ID ? "" : assetId);

/**
 * The outputs that are not the wallet's: the miner's fee (one, at most `minerFee`) set apart, the rest
 * returned. Null with the reason when the fee output is off.
 */
function strangers(outputs: readonly TxBox[], wallet: WalletView, minerFee: bigint): TxBox[] | { reason: string } {
  const rest: TxBox[] = [];
  let fees = 0;
  for (const output of outputs) {
    if (wallet.isOwn(output)) continue;
    if (output.ergoTree === MINER_FEE_TREE) {
      fees += 1;
      if (fees > 1 || (amountOf(output.value) ?? minerFee + 1n) > minerFee) return { reason: "the network fee is higher than set" };
      continue;
    }
    rest.push(output);
  }
  return rest;
}

/** What was asked of an order v3, as a call site hands it over. */
export interface V3OrderShown {
  /** The address the build was asked for: the order's owner, refund and payout. */
  owner: string;
  givenId: string;
  takenId: string;
  givenRaw: bigint;
  /** The price asked, raw taken per raw given. */
  price: Ratio;
  /**
   * How the build may set it: "exact" (limit, take profit, a stop's floor), "atLeast" (a smart
   * order: no worse than its guarantee), or how far under it may fall in bps (a DCA plan: the
   * builder takes a fresh cap up to 2 % worse).
   */
  priceRule: "exact" | "atLeast" | { underBps: number };
  /** Blocks from the order's creation height to its expiry (limitExpiryBlocks; a smart order's offer; a DCA plan's span). */
  expiryBlocks: number;
  /** The executors it may name: its R8 is a non-empty set of these. */
  executors: readonly string[];
  /** A DCA plan: its R9 schedule. */
  schedule?: { intervalBlocks: number; parts: number };
  /** A conditional DCA plan: its R9 for the order's creation height (dca-conditions.ts condLongs), and its parts. */
  conditional?: { parts: number; longs(height: number): bigint[] | null };
  /** A stop or an OCO: its R9 trigger. */
  protect?: { stop: Ratio; tp: Ratio | null; confirmBlocks: number };
  minerFee: bigint;
  /** nanoERG on top of the miner fee (sign-check-model.ts orderSignErg). */
  ergExtra: bigint;
}

/** The rule of an order v3's creation (see the file comment). */
export function v3OrderRule(shown: V3OrderShown): RuleOf {
  return (tx, wallet) => {
    const ownerTree = addressTree(shown.owner);
    const tree = ownerTree ? v3OrderTree(ownerTree) : null;
    if (!ownerTree || !tree) return { reason: "the owner is not your wallet" };
    const others = strangers(tx.outputs, wallet, shown.minerFee);
    if ("reason" in others) return others;
    if (others.length === 0) return { reason: "it places no order" };
    if (others.length > 1) return { reason: "it pays another address" };
    const order = others[0];
    if (order.ergoTree !== tree) return { reason: "not your order contract" };
    const r = order.additionalRegisters ?? {};

    const terms = collLongs(r.R4);
    if (!terms || terms.length !== 3) return { reason: "its terms cannot be read" };
    const [num, den, expiry] = terms;
    if (num <= 0n || den <= 0n) return { reason: "another price" };
    const side = compare({ num, den }, shown.price);
    const rule = shown.priceRule;
    if (rule === "exact" ? side !== 0 : rule === "atLeast" ? side < 0 : num * shown.price.den * 10_000n < shown.price.num * den * BigInt(10_000 - rule.underBps)) {
      return { reason: "another price" };
    }

    const height = order.creationHeight;
    if (!Number.isSafeInteger(height) || (height as number) <= 0) return { reason: "its terms cannot be read" };
    if (expiry - BigInt(height as number) !== BigInt(shown.expiryBlocks)) return { reason: "another expiry" };

    const fee = longOf(r.R5);
    const parts = BigInt(Math.max(1, shown.schedule?.parts ?? shown.conditional?.parts ?? 1));
    if (fee == null || fee < 0n || fee > ORDER_PART_FEE_MAX * parts) return { reason: "executor fee over the limit" };

    const ids = bytesListOf(r.R6);
    if (!ids || ids.length !== 3 || ids[0] !== idHex(shown.givenId) || ids[1] !== idHex(shown.takenId) || ids[2] !== "") {
      return { reason: "another token" };
    }
    if (bytesOf(r.R7) !== ownerTree) return { reason: "the payout goes to another address" };
    const keys = keysOf(r.R8);
    if (!keys || keys.length === 0 || new Set(keys).size !== keys.length || keys.some((key) => !shown.executors.includes(key))) {
      return { reason: "an executor that is not ours" };
    }

    const plan = r.R9 == null ? null : collLongs(r.R9);
    if (shown.schedule) {
      const want = [1n, BigInt(height as number), BigInt(shown.schedule.intervalBlocks), BigInt(shown.schedule.parts), shown.givenRaw];
      if (!plan || plan.length !== 5 || plan.some((value, i) => value !== want[i])) return { reason: "another schedule" };
    } else if (shown.conditional) {
      const want = shown.conditional.longs(height as number);
      if (!want || !plan || plan.length !== want.length || plan.some((value, i) => value !== want[i])) return { reason: "other conditions" };
    } else if (shown.protect) {
      const p = shown.protect;
      if (!plan || plan.length !== 6 || plan[0] !== 2n || plan[2] <= 0n || compare({ num: plan[1], den: plan[2] }, p.stop) !== 0 || plan[5] !== BigInt(p.confirmBlocks)) {
        return { reason: "another stop price" };
      }
      const tpOk = p.tp ? plan[4] > 0n && compare({ num: plan[3], den: plan[4] }, p.tp) === 0 : plan[3] === 0n && plan[4] === 0n;
      if (!tpOk) return { reason: "another stop price" };
    } else if (r.R9 != null) return { reason: "its terms cannot be read" };

    // Its own token: one unit, minted with the first input's id (crux-boxes v3 create).
    const assets = order.assets ?? [];
    const first = tx.inputs[0]?.boxId;
    if (!assets[0] || assets[0].tokenId !== first || amountOf(assets[0].amount) !== 1n) return { reason: "the order token is not its own" };
    const holds =
      shown.givenId === ERG_ID
        ? assets.length === 1 && (amountOf(order.value) ?? 0n) >= shown.givenRaw
        : assets.length === 2 && assets[1].tokenId === shown.givenId && amountOf(assets[1].amount) === shown.givenRaw;
    if (!holds) return { reason: "another amount" };

    return { gives: [{ assetId: shown.givenId, amount: shown.givenRaw }], minerFee: shown.minerFee, ergExtra: shown.ergExtra };
  };
}

/**
 * The rule of a swap whose bought asset goes straight into a stop or OCO: one box under the
 * owner's own order contract, read exactly as a stop placed on its own (`order`), and a wallet that gives
 * the amount paid and the fees, nothing else. The pools' boxes are theirs: the amounts are the wallet's
 * side and the order box, and the scripts of the inputs hold the rest.
 */
export function boughtOrderRule(shown: { order: V3OrderShown; paid: { assetId: string; amount: bigint }; swapErgExtra: bigint }): RuleOf {
  return (tx, wallet) => {
    const ownerTree = addressTree(shown.order.owner);
    const tree = ownerTree ? v3OrderTree(ownerTree) : null;
    if (!tree) return { reason: "the owner is not your wallet" };
    if (shown.order.takenId !== shown.paid.assetId) return { reason: "another token" };
    const outputs = tx.outputs.filter((box) => box.ergoTree === tree || box.ergoTree === MINER_FEE_TREE || wallet.isOwn(box));
    const read = v3OrderRule(shown.order)({ ...tx, outputs }, wallet);
    if ("reason" in read) return read;
    return {
      gives: [shown.paid],
      minerFee: shown.order.minerFee,
      ergExtra: shown.order.ergExtra + shown.swapErgExtra,
    };
  };
}

/* ---------------- LithosDex V2 order ---------------- */

/**
 * BLAKE2b-256 of the LithosDex V2 order trees (shared/venues/lithos-v2-orders LD2_ORDER_TREE_HASH and
 * LD2_STREAM_TREE_HASH; LithosDex's docs call them hashedPropBytes). None carries a per-order constant:
 * every order of a kind stands under the same tree, so the hash names the contract and the registers
 * carry the terms.
 */
export const LITHOS_V2_TREE_HASH = {
  order: "8e88671913a4d625c2c3f215e6f54fb1481219792edf046637ef499280a3510b",
  stream: "78c26837da3dbc4c4f9441d86e840ffff2c97b9c635942abbae26fd275a36b1e",
} as const;

/** The payout box value an order keeps per fill buying a token, and for its last refund (LD2Streams.PayoutBoxErg). */
export const LITHOS_V2_PAYOUT_ERG = 1_000_000n;

/** What was asked and quoted for a LithosDex V2 order (the endpoint's quote), as the call site hands it over. */
export interface LithosV2OrderShown {
  /** The address the build was asked for: the order's owner (R8), payout and refund (R4). */
  owner: string;
  kind: "swap" | "twap" | "limit";
  assetIn: string;
  assetOut: string;
  /** What the order sells in all (a stream: its chunks together). */
  amountIn: bigint;
  /** The floor shown for the whole amount: a swap's minimum, a stream's chunks' floors together, a limit's limit. */
  minOut: bigint;
  /** The ERG execution fee per fill the quote named (the settlement's R4(6)). */
  feeErg: bigint;
  /** Fills it may take: 1 for a swap, the chunks of a stream, a limit's most fills. */
  fills: number;
  maxDropBps: number;
  /** Pool NFTs the order names (R5), as the quote listed them. */
  venues: readonly string[];
  /** A swap's public fallback: from this height, for this ERG; null without one. */
  publicFallback?: { fromHeight: number; feeErg: bigint } | null;
  minerFee: bigint;
}

const hashHex = (tree: string): string | null => {
  const bytes = hexToBytes(tree);
  return bytes ? bytesToHex(blake2b(bytes)) : null;
};

/**
 * The rule of a LithosDex V2 order's creation: exactly one box leaves the wallet, under the pinned
 * LD2_Order (swap) or LD2_StreamOrder (stream, limit) tree, refunding and paying the wallet's own tree
 * (R4), cancellable by the wallet's own key only (R8), on the pair, venues, amount, floor, fee and fills
 * the call site names, holding exactly what the contract requires (LithosDex's own LD2Orders.fund,
 * LD2Streams.fund, fundLimit) and no LIT fee (the ERG tier is the only one built).
 */
export function lithosV2OrderRule(shown: LithosV2OrderShown): RuleOf {
  return (tx, wallet) => {
    const ownerTree = addressTree(shown.owner);
    if (!ownerTree || !/^0008cd0[23][0-9a-f]{64}$/.test(ownerTree)) return { reason: "the owner is not your wallet" };
    const others = strangers(tx.outputs, wallet, shown.minerFee);
    if ("reason" in others) return others;
    if (others.length === 0) return { reason: "it places no order" };
    if (others.length > 1) return { reason: "it pays another address" };
    const order = others[0];
    const tree = hashHex(order.ergoTree);
    if (tree !== (shown.kind === "swap" ? LITHOS_V2_TREE_HASH.order : LITHOS_V2_TREE_HASH.stream)) return { reason: "not a LithosDex order contract" };
    const r = order.additionalRegisters ?? {};
    if (bytesOf(r.R4) !== ownerTree) return { reason: "the payout goes to another address" };
    if (String(r.R8 ?? "") !== `08cd${ownerTree.slice(6)}`) return { reason: "another key can cancel it" };
    if (r.R9 != null) return { reason: "its terms cannot be read" };
    const pair = typeof r.R7 === "string" ? r.R7 : "";
    const ids = (id: string) => (id === ERG_ID ? "" : id);
    const vlq = (hex: string) => (hex.length / 2).toString(16).padStart(2, "0");
    if (pair !== `3c0e0e${vlq(ids(shown.assetIn))}${ids(shown.assetIn)}${vlq(ids(shown.assetOut))}${ids(shown.assetOut)}`) return { reason: "another token" };
    const venues = bytesListOf(r.R5);
    if (!venues || venues.length !== shown.venues.length || venues.some((id, i) => id !== shown.venues[i])) return { reason: "other pools" };
    const terms = collLongs(r.R6);
    if (!terms) return { reason: "its terms cannot be read" };
    const ergIn = shown.assetIn === ERG_ID;
    const ergOut = shown.assetOut === ERG_ID;
    const fills = BigInt(shown.fills);
    const fee = shown.feeErg;
    const height = order.creationHeight;
    if (!Number.isSafeInteger(height) || (height as number) <= 0) return { reason: "its terms cannot be read" };
    let value: bigint;
    if (shown.kind === "swap") {
      const fallback = shown.publicFallback ?? null;
      const publicFee = fallback ? fallback.feeErg : 0n;
      if (terms.length !== 8) return { reason: "its terms cannot be read" };
      if (terms[0] !== shown.amountIn) return { reason: "another amount" };
      if (terms[1] < shown.minOut) return { reason: "a lower minimum" };
      if (terms[2] !== BigInt(shown.maxDropBps) || terms[3] !== fee || terms[4] !== 0n || terms[5] !== publicFee) return { reason: "other fees" };
      if (terms[6] !== BigInt(fallback ? fallback.fromHeight : 0) || terms[7] <= BigInt(height as number)) return { reason: "another expiry" };
      value = (ergIn ? shown.amountIn : 0n) + (fee > publicFee ? fee : publicFee) + LITHOS_V2_PAYOUT_ERG;
    } else if (shown.kind === "twap") {
      if (terms.length !== 9 || fills <= 0n || terms[5] !== fills || terms[0] * fills !== shown.amountIn) return { reason: "another amount" };
      if (terms[1] * fills < shown.minOut) return { reason: "a lower minimum" };
      if (terms[2] !== BigInt(shown.maxDropBps) || terms[3] !== fee || terms[4] !== 0n) return { reason: "other fees" };
      if (terms[6] < BigInt(height as number) || terms[7] < 1n || terms[8] <= BigInt(height as number)) return { reason: "another expiry" };
      value = fills * ((ergIn ? terms[0] : 0n) + fee + (ergOut ? 0n : LITHOS_V2_PAYOUT_ERG)) + LITHOS_V2_PAYOUT_ERG;
    } else {
      if (terms.length !== 10 || terms[0] !== shown.amountIn || terms[5] !== shown.amountIn) return { reason: "another amount" };
      if (terms[1] < shown.minOut) return { reason: "a lower limit" };
      if (terms[2] !== BigInt(shown.maxDropBps) || terms[3] !== fee || terms[4] !== 0n) return { reason: "other fees" };
      const minFill = terms[9];
      if (minFill <= 0n || (shown.amountIn + minFill - 1n) / minFill !== fills) return { reason: "other fills" };
      if (terms[6] < BigInt(height as number) || terms[7] < 1n || terms[8] <= BigInt(height as number)) return { reason: "another expiry" };
      value = (ergIn ? shown.amountIn : 0n) + fills * (fee + (ergOut ? 0n : LITHOS_V2_PAYOUT_ERG)) + LITHOS_V2_PAYOUT_ERG;
    }
    if (amountOf(order.value) !== value) return { reason: "another amount" };
    const assets = order.assets ?? [];
    const holds = ergIn ? assets.length === 0 : assets.length === 1 && assets[0].tokenId === shown.assetIn && amountOf(assets[0].amount) === shown.amountIn;
    if (!holds) return { reason: "another amount" };
    return { gives: [{ assetId: shown.assetIn, amount: shown.amountIn }], minerFee: shown.minerFee, ergExtra: value - (ergIn ? shown.amountIn : 0n) };
  };
}
