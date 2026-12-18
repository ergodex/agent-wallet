/**
 * A LithosDex pool (version 1) read from its box, and whether its tree is the pinned deployment's. The
 * wallet's price check (wallet/checks.ts) prices a Lithos leg and the V1 Lithos hub of a LithosDex V2
 * order on what this returns.
 * Source: packages/venues/src/lithos/decode.ts of the ErgoDEX application.
 */
import { bigIntFromBytes, bytesToHex, hexToBytes, parseTree, readVlq, templateHex, type ParsedTree } from "../sigma.ts";
import { ERG_ID, type PoolState } from "../types.ts";
import type { NodeBox } from "../amm-v2/decode.ts";
import { LITHOS_POOL_TEMPLATE, LITHOS_POOL_TREE, LITHOS_T2T_POOL_TEMPLATE, LITHOS_T2T_POOL_TREE } from "./constants.ts";

/** A 32-byte Coll[Byte] constant (0x0e, length 0x20, the bytes). */
const isHash32 = (raw: Uint8Array) => raw.length === 34 && raw[0] === 0x0e && raw[1] === 0x20;

const PINNED: readonly { kind: "cfmm" | "n2n"; tree: ParsedTree; proposition: string }[] = [
  { kind: "cfmm", tree: parseTree(LITHOS_POOL_TREE), proposition: LITHOS_POOL_TEMPLATE },
  { kind: "n2n", tree: parseTree(LITHOS_T2T_POOL_TREE), proposition: LITHOS_T2T_POOL_TEMPLATE },
];

/**
 * Whether `ergoTree` is a pool of the pinned LithosDex deployment, not only of its template: the
 * header and every constant equal the pinned tree's (fee denominator, rent floor, locked LP, scale and
 * the rest), except the two that differ from pool to pool, the provision guard hash and the vault NFT
 * (the 32-byte Coll[Byte] constants, read by deposits and flushes, never by a swap), which must stay
 * 32 bytes. The pool's kind, or null for any other tree.
 */
export function lithosPinnedKind(ergoTree: string): "cfmm" | "n2n" | null {
  let tree: ParsedTree;
  try {
    tree = parseTree(ergoTree);
  } catch {
    return null;
  }
  const proposition = bytesToHex(tree.proposition);
  const pinned = PINNED.find((item) => item.proposition === proposition);
  if (!pinned || tree.header !== pinned.tree.header || tree.constants.length !== pinned.tree.constants.length) return null;
  const same = pinned.tree.constants.every(({ raw }, i) => {
    const own = tree.constants[i].raw;
    return isHash32(raw) ? isHash32(own) : bytesToHex(own) === bytesToHex(raw);
  });
  return same ? pinned.kind : null;
}

function zigzagDecode(n: bigint): bigint {
  return (n >> 1n) ^ -(n & 1n);
}

/** SLong register: 0x05 + VLQ zigzag. */
export function readLongReg(registerHex: string): bigint {
  const buf = hexToBytes(registerHex);
  if (buf[0] !== 0x05) throw new Error("long register");
  const [z, end] = readVlq(buf, 1);
  if (end !== buf.length) throw new Error("long register trailing");
  return zigzagDecode(z);
}

/** Coll[Long] register: 0x11 + VLQ count + VLQ zigzag items. */
export function readCollLongReg(registerHex: string): bigint[] {
  const buf = hexToBytes(registerHex);
  if (buf[0] !== 0x11) throw new Error("coll register");
  let [count, i] = readVlq(buf, 1);
  const out: bigint[] = [];
  for (let n = 0n; n < count; n++) {
    const [z, end] = readVlq(buf, i);
    i = end;
    out.push(zigzagDecode(z));
  }
  if (i !== buf.length) throw new Error("coll register trailing");
  return out;
}

/** SBigInt register: 0x06 + VLQ length + two's complement bytes. */
export function readBigIntReg(registerHex: string): bigint {
  const buf = hexToBytes(registerHex);
  if (buf[0] !== 0x06) throw new Error("bigint register");
  const [len, i] = readVlq(buf, 1);
  if (i + Number(len) !== buf.length) throw new Error("bigint register length");
  return bigIntFromBytes(buf.slice(i));
}

/**
 * A LithosDex pool box, either kind:
 * - LD_LiquidityPool (kind "cfmm"): tokens [pool NFT, tokenY, provision token], ERG is token X;
 * - LD_T2T_LiquidityPool (kind "n2n"): tokens [pool NFT, tokenX, tokenY, provision token], the box
 *   value is storage only and never trades.
 * R4 unissued LP remainder, R5 [dexFee, xFee, yFee] over 10000, R6 [pendingX, pendingY],
 * R7/R8 fee accumulators. Reserves are net of pending: the AMM never trades against promised fees.
 * `lithos.ergFeeNum`/`tokenFeeNum` are R5(1)/R5(2): the side fee on X in and on Y in.
 */
export function decodeLithosPool(box: NodeBox): PoolState | null {
  let proposition = "";
  try {
    proposition = templateHex(box.ergoTree);
  } catch {
    return null;
  }
  const t2t = proposition === LITHOS_T2T_POOL_TEMPLATE;
  if (!t2t && proposition !== LITHOS_POOL_TEMPLATE) return null;
  if (box.assets.length !== (t2t ? 4 : 3)) return null;
  try {
    const nft = box.assets[0];
    const prov = box.assets[t2t ? 3 : 2];
    const tokenX = t2t ? box.assets[1] : null;
    const tokenY = box.assets[t2t ? 2 : 1];
    if (BigInt(nft.amount) !== 1n) return null;
    if (new Set(box.assets.map((asset) => asset.tokenId)).size !== box.assets.length) return null;
    const unissued = readLongReg(box.additionalRegisters.R4 ?? "");
    const feeParams = readCollLongReg(box.additionalRegisters.R5 ?? "");
    const pending = readCollLongReg(box.additionalRegisters.R6 ?? "");
    if (feeParams.length !== 3 || pending.length !== 2) return null;
    if (pending[0] < 0n || pending[1] < 0n) return null;
    const accX = readBigIntReg(box.additionalRegisters.R7 ?? "");
    const accY = readBigIntReg(box.additionalRegisters.R8 ?? "");
    const reservesX = BigInt(tokenX ? tokenX.amount : box.value) - pending[0];
    const reservesY = BigInt(tokenY.amount) - pending[1];
    if (reservesX <= 0n || reservesY <= 0n) return null;
    return {
      venueId: "lithos-v1",
      kind: t2t ? "n2n" : "cfmm",
      poolId: nft.tokenId,
      boxId: box.boxId,
      height: box.inclusionHeight ?? box.creationHeight,
      xId: tokenX ? tokenX.tokenId : ERG_ID,
      yId: tokenY.tokenId,
      xRaw: reservesX,
      yRaw: reservesY,
      lpId: prov.tokenId,
      lpUnissued: unissued,
      feeNum: Number(feeParams[0]),
      feeDenom: 10_000,
      lithos: {
        pendingX: pending[0],
        pendingY: pending[1],
        ergFeeNum: Number(feeParams[1]),
        tokenFeeNum: Number(feeParams[2]),
        accX,
        accY,
        provTokensLeft: BigInt(prov.amount),
      },
    };
  } catch {
    return null;
  }
}
