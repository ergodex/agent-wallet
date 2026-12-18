/**
 * The wallet's own reading of a build before it is signed (sign-check-model.ts), for what is not a
 * swap or an order: Full range pools (mint, create, deposit, redeem), V3 positions (create, add or
 * remove, collect, close), and every cancel.
 *
 * One reading for all, as for a swap: every input is the box it names (its BLAKE2b-256 is its id),
 * then the wallet's net change per asset (its outputs minus its inputs, on its own addresses)
 * reaches a floor: it gives at most what was asked, gets at least what was asked, pays in ERG at
 * most the miner fee and the costs named here, and no other token leaves it. Where what the wallet
 * gets back is a box of the chain the transaction spends (a pool, a position, an order), the floor is
 * read from that box, never from the endpoint's answer. A new box the wallet's funds go into (a new pool, a
 * new position) must stand under the contract pinned here, hold exactly what was asked and give the
 * wallet its LP or its key. Pure: no network, no wallet.
 */
import { depositByX, depositByY, MAX_LP, redeem, type CpReserves } from "./cp-math.ts";
import { blake2b } from "./hash.ts";
import { amountOf, boxIdOf, ERG_ID, holdings, type TxBox, type UnsignedTx } from "./sign-check-model.ts";

/* ---------------- Costs the builders add, in nanoERG ---------------- */

/** The miner fee of a build that is asked for without one: the pool and V3 builders' default. */
export const API_MINER_FEE = 1_100_000n;

/** The miner fee of an order v3 and of its cancel. */
export const ORDER_MINER_FEE = 2_000_000n;

/** A cancel allows the fee its miner output holds, up to this. */
export const CANCEL_MINER_FEE = ORDER_MINER_FEE;

/** The standard miner-fee contract every Ergo transaction pays its fee to. */
export const MINER_FEE_TREE =
  "1005040004000e36100204a00b08cd0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798ea02d192a39a8cc7a701730073011001020402d19683030193a38cc7b2a57300000193c2b2a57301007473027303830108cdeeac93b1a57304";

/**
 * The ERG a V3 position keeps for good beside its ERG reserve (crux-boxes cl/constants.rs FLOOR): an
 * ERG/token position holds x + FLOOR, a token/token one FLOOR. Each token side holds one raw unit
 * above its reserve (the contract reads the reserve as amount - 1). Both come back on close.
 */
export const CL_FLOOR = 1_000_000n;

/** A new token/token Full range pool keeps its rent floor and one nanoERG for good (crux-boxes cp/create.rs). */
export const CP_T2T_POOL_ERG = 2_600_000_001n;

/* ---------------- Contracts a new box must stand under ---------------- */

/**
 * BLAKE2b-256 of the trees the funds of a new pool or position go into (the mainnet-staging
 * deployment of crux-boxes db375fb). A new deployment changes them: until this list knows the new
 * tree, a new pool or a new V3 position stops here with "nothing was signed" (existing ones are read
 * from the chain). The agent's own key prices a V3 swap leg only on a position under CL_SHELL_TREE_HASH
 * (wallet/checks.ts).
 */
export const CP_POOL_TREE_HASH = {
  n2t: "497b5aeb74b8b0ce8e9edfb5e4e35453b429c8bbf2cfde4e9b033819d78690db",
  t2t: "b365df9a2eb485ca4d4d71bc8fafb170c08255a5607ac439713fea8bace6cf3e",
} as const;
export const CL_SHELL_TREE_HASH = "24d04308b40bfd6a6c65ea07b1b26ab6023995592872d818e3eeb7224f37a9d7";

/* ---------------- The rule ---------------- */

export interface Flow {
  assetId: string;
  amount: bigint;
}

/** What one operation may do to the wallet, read from the transaction and what was asked. */
export interface FlowRule {
  /** The most the wallet gives, per asset. */
  gives?: readonly Flow[];
  /** The least the wallet gets, per asset. */
  gets?: readonly Flow[];
  minerFee: bigint;
  /** nanoERG declared on top of the miner fee (a pool's or a position's floor). */
  ergExtra?: bigint;
  /** A cancel the order pays for: the wallet need not put in a box. */
  walletOptional?: boolean;
}

/** The wallet's side of a transaction as a rule reads it. */
export interface WalletView {
  isOwn(box: TxBox): boolean;
}

/** Reads the transaction (its inputs already proven to be the boxes they name) into a rule, or the reason it cannot. */
export type RuleOf = (tx: UnsignedTx, wallet: WalletView) => FlowRule | { reason: string };

export type FlowCheck = { ok: true; net: Map<string, bigint> } | { ok: false; reason: string };

function add(map: Map<string, bigint>, id: string, amount: bigint): void {
  map.set(id, (map.get(id) ?? 0n) + amount);
}

/**
 * Whether `tx` does what was asked, by `rule` (see the file comment). `ownTrees`: the trees of
 * the wallet's addresses; `offered`: box ids handed to the builder as the wallet's.
 */
export function checkFlows(tx: unknown, ownTrees: Iterable<string>, offered: Iterable<string>, rule: RuleOf): FlowCheck {
  const draft = tx as Partial<UnsignedTx> | null;
  if (!draft || !Array.isArray(draft.inputs) || draft.inputs.length === 0 || !Array.isArray(draft.outputs) || draft.outputs.length === 0) {
    return { ok: false, reason: "it cannot be read" };
  }
  for (const input of draft.inputs) {
    if (!input || typeof input !== "object" || typeof input.boxId !== "string") return { ok: false, reason: "it cannot be read" };
    const id = boxIdOf(input);
    if (id == null) return { ok: false, reason: "an input is not described in full" };
    if (id !== input.boxId) return { ok: false, reason: "an input is not the box it names" };
  }
  for (const output of draft.outputs) {
    if (!output || typeof output !== "object" || typeof output.ergoTree !== "string" || !holdings(output)) return { ok: false, reason: "it cannot be read" };
  }
  const own = new Set(ownTrees);
  const ids = new Set(offered);
  const wallet: WalletView = { isOwn: (box) => own.has(box.ergoTree) || (typeof box.boxId === "string" && ids.has(box.boxId)) };
  const read = rule(draft as UnsignedTx, wallet);
  if ("reason" in read) return { ok: false, reason: read.reason };

  const net = new Map<string, bigint>();
  let ownInputs = 0;
  for (const input of draft.inputs) {
    if (!wallet.isOwn(input)) continue;
    const rows = holdings(input);
    if (!rows) return { ok: false, reason: "it cannot be read" };
    ownInputs += 1;
    for (const [assetId, amount] of rows) add(net, assetId, -amount);
  }
  if (ownInputs === 0 && !read.walletOptional) return { ok: false, reason: "it spends nothing from this wallet" };
  for (const output of draft.outputs) {
    if (!own.has(output.ergoTree)) continue;
    for (const [assetId, amount] of holdings(output) ?? []) add(net, assetId, amount);
  }

  const floor = new Map<string, bigint>();
  const given = new Set<string>();
  for (const flow of read.gives ?? []) {
    add(floor, flow.assetId, -flow.amount);
    given.add(flow.assetId);
  }
  for (const flow of read.gets ?? []) add(floor, flow.assetId, flow.amount);
  add(floor, ERG_ID, -(read.minerFee + (read.ergExtra ?? 0n)));
  const assets = [...new Set([...net.keys(), ...floor.keys()])];
  // What the wallet should get first: a short payout reads as a short payout, even in ERG.
  const gets = new Set((read.gets ?? []).map((flow) => flow.assetId));
  assets.sort((a, b) => Number(gets.has(b)) - Number(gets.has(a)));
  for (const assetId of assets) {
    const have = net.get(assetId) ?? 0n;
    const least = floor.get(assetId) ?? 0n;
    if (have >= least) continue;
    if (gets.has(assetId)) return { ok: false, reason: "it pays less than shown" };
    if (given.has(assetId)) return { ok: false, reason: assetId === ERG_ID ? "it spends more ERG than shown and the fees" : "it spends more than shown" };
    if (assetId === ERG_ID) return { ok: false, reason: "it spends more ERG than the fees" };
    return { ok: false, reason: "it takes another token from the wallet" };
  }
  return { ok: true, net };
}

/* ---------------- Reading boxes ---------------- */

/** What a box holds of one asset: ERG is its value. */
export function amountIn(box: TxBox, assetId: string): bigint {
  if (assetId === ERG_ID) return amountOf(box.value) ?? 0n;
  let sum = 0n;
  for (const asset of box.assets ?? []) if (asset?.tokenId === assetId) sum += amountOf(asset.amount) ?? 0n;
  return sum;
}

/** The first box whose first token is `tokenId` (a pool's NFT, a position's key), on a tree `onTree` accepts. */
function firstTokenBox(boxes: readonly TxBox[], tokenId: string, amount?: bigint, onTree: (tree: string) => boolean = () => true): TxBox | null {
  return boxes.find((box) => box.assets?.[0]?.tokenId === tokenId && (amount == null || amountOf(box.assets[0].amount) === amount) && onTree(box.ergoTree)) ?? null;
}

function treeHash(tree: string): string {
  const bytes = new Uint8Array(tree.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(tree.slice(i * 2, i * 2 + 2), 16);
  return [...blake2b(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Reads one VLQ number at `at`: [value, next position], or null past the end. */
function readVlq(bytes: Uint8Array, at: number): [bigint, number] | null {
  let value = 0n;
  let shift = 0n;
  for (let i = at; i < bytes.length && i < at + 10; i++) {
    value |= BigInt(bytes[i] & 0x7f) << shift;
    if ((bytes[i] & 0x80) === 0) return [value, i + 1];
    shift += 7n;
  }
  return null;
}

function hexBytes(hex: unknown): Uint8Array | null {
  if (typeof hex !== "string" || !/^(?:[0-9a-f]{2})+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** A register holding a Coll[Long] (type 0x11, a VLQ count, ZigZag VLQ longs), or null. */
export function collLongs(hex: unknown): bigint[] | null {
  const bytes = hexBytes(hex);
  if (!bytes || bytes[0] !== 0x11) return null;
  const head = readVlq(bytes, 1);
  if (!head || head[0] > 64n) return null;
  const out: bigint[] = [];
  let at = head[1];
  for (let i = 0n; i < head[0]; i++) {
    const item = readVlq(bytes, at);
    if (!item) return null;
    out.push((item[0] >> 1n) ^ -(item[0] & 1n));
    at = item[1];
  }
  return at === bytes.length ? out : null;
}

/** A pool's three assets. */
export interface PoolIds {
  /** The pool's NFT: its box's first token. */
  poolId: string;
  xId: string;
  yId: string;
  lpId: string;
}

/* ---------------- Full range (Crux CP) ---------------- */

/** A pool's reserves as its box holds them (an ERG side is the box's value, as cp-math reads it). */
export function poolReserves(box: TxBox, pool: PoolIds): CpReserves | null {
  const x = amountIn(box, pool.xId);
  const y = amountIn(box, pool.yId);
  const supply = MAX_LP - amountIn(box, pool.lpId);
  return x > 0n && y > 0n && supply > 0n ? { x, y, supply } : null;
}

/** The input that is this pool's box (its NFT first, not a wallet box), with its reserves. */
function spentPool(tx: UnsignedTx, pool: PoolIds, wallet: WalletView): { box: TxBox; reserves: CpReserves } | null {
  const box = firstTokenBox(tx.inputs.filter((input) => !wallet.isOwn(input)), pool.poolId, 1n);
  const reserves = box ? poolReserves(box, pool) : null;
  return box && reserves ? { box, reserves } : null;
}

/**
 * A Full range deposit of `typed` on one side: the pool takes both at its ratio (crux-boxes
 * cp/lifecycle.rs, cp-math.ts). Read on the pool box the transaction spends, which may be newer than
 * the one a quote read: the wallet gives at most that plan's X and Y and gets at least its LP.
 */
export function cpDepositRule(pool: PoolIds, side: "x" | "y", typed: bigint): RuleOf {
  return (tx, wallet) => {
    const spent = spentPool(tx, pool, wallet);
    if (!spent) return { reason: "it does not spend the pool shown" };
    const plan = side === "x" ? depositByX(spent.reserves, typed) : depositByY(spent.reserves, typed);
    if (!plan) return { reason: "it does not fit the pool" };
    return {
      gives: [{ assetId: pool.xId, amount: plan.x }, { assetId: pool.yId, amount: plan.y }],
      gets: [{ assetId: pool.lpId, amount: plan.lp }],
      minerFee: API_MINER_FEE,
    };
  };
}

/** A Full range withdrawal of `lp`: at least floor(lp * X / S) and floor(lp * Y / S) of the pool box it spends. */
export function cpRedeemRule(pool: PoolIds, lp: bigint): RuleOf {
  return (tx, wallet) => {
    const spent = spentPool(tx, pool, wallet);
    if (!spent) return { reason: "it does not spend the pool shown" };
    const out = redeem(spent.reserves, lp);
    return {
      gives: [{ assetId: pool.lpId, amount: lp }],
      gets: [{ assetId: pool.xId, amount: out.x }, { assetId: pool.yId, amount: out.y }],
      minerFee: API_MINER_FEE,
    };
  };
}

/** Step 1 of a new Full range pool: the pool NFT (its id is the first input's) comes to the wallet; only the fee leaves. */
export function cpMintRule(): RuleOf {
  return (tx) => ({ gets: [{ assetId: tx.inputs[0].boxId as string, amount: 1n }], minerFee: API_MINER_FEE });
}

/** The integer square root (rounded down) of a non-negative integer. */
export function isqrt(n: bigint): bigint {
  if (n < 2n) return n < 0n ? 0n : n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  while (x * x > n) x -= 1n;
  while ((x + 1n) * (x + 1n) <= n) x += 1n;
  return x;
}

/**
 * Step 2 of a new Full range pool: the pool box (the NFT first, under a pinned CP pool contract)
 * holds exactly the X and Y asked; the wallet gives those, the NFT and, for a token/token pool, the
 * 2.6 ERG floor; it gets the new LP token (the first input's id), at least the integer square root
 * of x * y, as crux-boxes cp/create.rs mints it.
 */
export function cpCreateRule(typed: { xId: string; yId: string; x: bigint; y: bigint; nftId: string }): RuleOf {
  // ERG is X of an ERG pool whichever side it was named on.
  const shown = typed.yId === ERG_ID ? { xId: typed.yId, yId: typed.xId, x: typed.y, y: typed.x, nftId: typed.nftId } : typed;
  return (tx) => {
    const lpId = tx.inputs[0].boxId as string;
    const n2t = shown.xId === ERG_ID;
    const contract = n2t ? CP_POOL_TREE_HASH.n2t : CP_POOL_TREE_HASH.t2t;
    const box = firstTokenBox(tx.outputs, shown.nftId, 1n, (tree) => treeHash(tree) === contract);
    if (!box) return { reason: "the pool is not under the pool contract" };
    const ids = new Set((box.assets ?? []).map((asset) => asset.tokenId));
    const tokens = n2t ? [shown.nftId, lpId, shown.yId] : [shown.nftId, lpId, shown.xId, shown.yId];
    if (ids.size !== tokens.length || tokens.some((id) => !ids.has(id))) return { reason: "the pool does not hold what is shown" };
    const shares = isqrt(shown.x * shown.y);
    if (amountIn(box, shown.xId) !== shown.x || amountIn(box, shown.yId) !== shown.y || amountIn(box, lpId) !== MAX_LP - shares
      || (!n2t && amountOf(box.value) !== CP_T2T_POOL_ERG)) {
      return { reason: "the pool does not hold what is shown" };
    }
    return {
      gives: [
        { assetId: shown.xId, amount: shown.x },
        { assetId: shown.yId, amount: shown.y },
        { assetId: shown.nftId, amount: 1n },
      ],
      gets: [{ assetId: lpId, amount: shares }],
      minerFee: API_MINER_FEE,
      ergExtra: n2t ? 0n : CP_T2T_POOL_ERG,
    };
  };
}

/* ---------------- V3 (Crux CL) positions ---------------- */

/** A position box read as the contract reads it (crux-boxes cl/parse.rs). */
export interface ClBox {
  key: string;
  xId: string;
  yId: string;
  x: bigint;
  y: bigint;
  feeX: bigint;
  feeY: bigint;
  /** R4: vx, vy and the LP fee in ppm. */
  r4: bigint[];
}

/**
 * The reserves of a position box: the key first; ERG/token x = value - FLOOR - feeX, y = tokens(1) -
 * 1 - feeY; token/token x = tokens(1) - 1 - feeX, y = tokens(2) - 1 - feeY; fees in R5. Null for
 * anything else.
 */
export function clBox(box: TxBox): ClBox | null {
  const assets = box.assets ?? [];
  const r4 = collLongs(box.additionalRegisters?.R4);
  const r5 = collLongs(box.additionalRegisters?.R5);
  const value = amountOf(box.value);
  if (!r4 || r4.length !== 3 || !r5 || r5.length !== 2 || value == null || r5.some((fee) => fee < 0n)) return null;
  if (assets.length < 2 || assets.length > 3 || amountOf(assets[0].amount) !== 1n) return null;
  const [feeX, feeY] = r5;
  const t = assets.map((asset) => amountOf(asset.amount) ?? -1n);
  const erg = assets.length === 2;
  const x = erg ? value - CL_FLOOR - feeX : t[1] - 1n - feeX;
  const y = (erg ? t[1] : t[2]) - 1n - feeY;
  if (x < 0n || y < 0n) return null;
  return { key: assets[0].tokenId, xId: erg ? ERG_ID : assets[1].tokenId, yId: assets[assets.length - 1].tokenId, x, y, feeX, feeY, r4 };
}

/** The position box the transaction spends: its key first, not a wallet box (the wallet's key box may hold the key first too). */
function spentPosition(tx: UnsignedTx, positionId: string, wallet: WalletView): { box: TxBox; read: ClBox } | null {
  const box = firstTokenBox(tx.inputs.filter((input) => !wallet.isOwn(input)), positionId, 1n);
  const read = box ? clBox(box) : null;
  return box && read ? { box, read } : null;
}

/**
 * A new V3 position: the position box (a newly minted key first: the first input's id) under the
 * pinned range contract holds exactly the plan's X and Y with no fees, at the plan's range and
 * fee (R4: vx, vy, ppm); the wallet gives those, a raw unit of each token and the ERG floor, and
 * gets the key.
 */
export function clCreateRule(shown: { tokenX: string; tokenY: string; x: bigint; y: bigint; vx: bigint; vy: bigint; feePpm: bigint }, minerFee: bigint): RuleOf {
  return (tx) => {
    const key = tx.inputs[0].boxId as string;
    // The wallet's own key box also holds the key first: the position is the one under the contract.
    const box = firstTokenBox(tx.outputs, key, 1n, (tree) => treeHash(tree) === CL_SHELL_TREE_HASH);
    if (!box) return { reason: "the position is not under the range contract" };
    const read = clBox(box);
    if (!read || read.xId !== shown.tokenX || read.yId !== shown.tokenY || read.x !== shown.x || read.y !== shown.y || read.feeX !== 0n || read.feeY !== 0n
      || read.r4[0] !== shown.vx || read.r4[1] !== shown.vy || read.r4[2] !== shown.feePpm) {
      return { reason: "the position is not the one shown" };
    }
    const unit = (id: string) => (id === ERG_ID ? 0n : 1n);
    return {
      gives: [{ assetId: shown.tokenX, amount: shown.x + unit(shown.tokenX) }, { assetId: shown.tokenY, amount: shown.y + 1n }],
      gets: [{ assetId: key, amount: 1n }],
      minerFee,
      ergExtra: CL_FLOOR,
    };
  };
}

/**
 * Collect (no `next`) or add / remove (`next` = the new reserves asked for): the position box it
 * spends goes on, under the same contract and range, as the next one with no fees and exactly `next`
 * (or the reserves it had); the wallet gets what the old box held above the next one (the fees, what
 * comes out) and gives at most what the next one holds above the old one (what goes in).
 */
export function clChangeRule(positionId: string, minerFee: bigint, next?: { x: bigint; y: bigint }): RuleOf {
  return (tx, wallet) => {
    const spent = spentPosition(tx, positionId, wallet);
    if (!spent) return { reason: "it does not spend the position" };
    const box = firstTokenBox(tx.outputs, positionId, 1n, (tree) => tree === spent.box.ergoTree);
    const read = box ? clBox(box) : null;
    const want = next ?? { x: spent.read.x, y: spent.read.y };
    if (!box || !read || read.xId !== spent.read.xId || read.yId !== spent.read.yId || read.feeX !== 0n || read.feeY !== 0n
      || read.x !== want.x || read.y !== want.y || read.r4.join() !== spent.read.r4.join() || (box.assets ?? []).length !== (spent.box.assets ?? []).length) {
      return { reason: "it changes the position otherwise than shown" };
    }
    const gives: Flow[] = [];
    const gets: Flow[] = [];
    for (const assetId of [spent.read.xId, spent.read.yId]) {
      const delta = amountIn(spent.box, assetId) - amountIn(box, assetId);
      if (delta > 0n) gets.push({ assetId, amount: delta });
      if (delta < 0n) gives.push({ assetId, amount: -delta });
    }
    return { gives, gets, minerFee };
  };
}

/** Close: the position box it spends comes back whole (but its key), and the wallet's key is burnt. */
export function clWithdrawRule(positionId: string, minerFee: bigint): RuleOf {
  return (tx, wallet) => {
    const box = firstTokenBox(tx.inputs.filter((input) => !wallet.isOwn(input)), positionId, 1n);
    if (!box) return { reason: "it does not spend the position" };
    const gets = (holdings(box) ?? []).filter(([assetId]) => assetId !== positionId).map(([assetId, amount]) => ({ assetId, amount }));
    return { gives: [{ assetId: positionId, amount: 1n }], gets, minerFee };
  };
}

/* ---------------- Cancels ---------------- */

/**
 * A cancel (limit, stop / OCO, smart order, DCA plan): it spends the order box that was named, and
 * everything it spends that is not the wallet's (the order, a fee box) comes back to the wallet,
 * less the miner fee: what the transaction's miner output holds, at most `minerFee` (the rest of
 * the room is no one's to take). One thing may go nowhere: an order v3's own token (its first, one
 * unit, the order id), which its cancel burns; burnt, it is in no output.
 */
export function cancelRule(orderBoxId: string, minerFee: bigint): RuleOf {
  return (tx, wallet) => {
    const order = tx.inputs.find((box) => box.boxId === orderBoxId);
    if (!order) return { reason: "it does not spend the order" };
    const back = new Map<string, bigint>();
    for (const box of tx.inputs) {
      if (wallet.isOwn(box)) continue;
      for (const [assetId, amount] of holdings(box) ?? []) add(back, assetId, amount);
    }
    const marker = order.assets?.[0];
    if (marker && amountOf(marker.amount) === 1n && tx.outputs.every((box) => amountIn(box, marker.tokenId) === 0n)) back.delete(marker.tokenId);
    const paid = tx.outputs.filter((box) => box.ergoTree === MINER_FEE_TREE).reduce((sum, box) => sum + (amountOf(box.value) ?? 0n), 0n);
    return { gets: [...back].map(([assetId, amount]) => ({ assetId, amount })), minerFee: paid < minerFee ? paid : minerFee, walletOptional: true };
  };
}

/**
 * LithosDex V2 (shared/venues/lithos-v2-orders): a chain past its first hop pays a 0.022 ERG exit fee on
 * cancel into an LD2_RollupFeeBox output tagged with the chain's id (LD2_ChainOrder CONST_EXIT_FEE).
 */
export const LITHOS_V2_CHAIN_TREE_HASH = "2cb061e51301b337d52a585fca2775408d4ac226ad7bbddda7758216d53bc17a";
export const LITHOS_V2_ROLLUP_FEE_TREE_HASH = "98237308ac7048b937357e2a3fcb8d708d9e45fd92c9debbc9f8066eab5d7fb8";
export const LITHOS_V2_EXIT_FEE = 22_000_000n;

/**
 * The cancel of a LithosDex V2 order (as the ErgoDEX endpoint builds it): `cancelRule`, and one cost more
 * only for a chain past hop 0: exactly one exit fee box under LD2_RollupFeeBox, no token, 0.022 ERG, its
 * R4 the chain's id. Any such box beside another order is paying someone else.
 */
export function lithosV2CancelRule(orderBoxId: string, minerFee: bigint): RuleOf {
  const base = cancelRule(orderBoxId, minerFee);
  return (tx, wallet) => {
    const rule = base(tx, wallet);
    if ("reason" in rule) return rule;
    const fees = tx.outputs.filter((box) => treeHash(box.ergoTree) === LITHOS_V2_ROLLUP_FEE_TREE_HASH);
    if (fees.length === 0) return rule;
    const order = tx.inputs.find((box) => box.boxId === orderBoxId);
    const terms = order ? collLongs(order.additionalRegisters?.R6) : null;
    const pastHop0 = !!order && treeHash(order.ergoTree) === LITHOS_V2_CHAIN_TREE_HASH && terms != null && (terms[6] ?? 0n) > 0n;
    const fee = fees[0];
    if (!pastHop0 || fees.length !== 1 || (fee.assets ?? []).length > 0 || amountOf(fee.value) !== LITHOS_V2_EXIT_FEE
      || fee.additionalRegisters?.R4 !== `0e20${orderBoxId}`) {
      return { reason: "it pays another address" };
    }
    return { ...rule, gets: (rule.gets ?? []).map((flow) => (flow.assetId === ERG_ID ? { ...flow, amount: flow.amount - LITHOS_V2_EXIT_FEE } : flow)) };
  };
}
