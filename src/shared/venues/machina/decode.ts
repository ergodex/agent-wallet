/**
 * A Machina order box read: its kind (grid or limit) by its whole script, its token, prices and owner.
 * Source: packages/venues/src/machina/decode.ts of the ErgoDEX application.
 */
import type { NodeBox } from "../amm-v2/decode.ts";
import { bytesToHex, hexToBytes, parseTree, readVlq } from "../sigma.ts";
import { PLACEHOLDER_TOKEN_ID, templateHexOf, type MachinaKind } from "./templates.ts";

export interface MachinaOrder {
  kind: MachinaKind;
  boxId: string;
  tokenId: string;
  tokenAmount: bigint;
  value: bigint;
  buyPrice: bigint | null;
  sellPrice: bigint | null;
  /** Proposition bytes of the owner's payout box (R4 SigmaProp without its type byte). */
  ownerTree: string;
  ergoTree: string;
  registers: Record<string, string>;
}

function zigzagDecode(n: bigint): bigint {
  return (n >> 1n) ^ -(n & 1n);
}

/** The template's ErgoTree for `kind` with `tokenIdHex` as constant 0. */
export function orderTreeHex(kind: MachinaKind, tokenIdHex: string): string {
  const token = hexToBytes(tokenIdHex);
  if (token.length !== 32) throw new Error("machina: token id must be 32 bytes");
  const bytes = hexToBytes(templateHexOf(kind));
  const placeholder = hexToBytes(PLACEHOLDER_TOKEN_ID);
  let at = -1;
  for (let i = 0; i + 32 <= bytes.length; i++) {
    if (placeholder.every((b, j) => bytes[i + j] === b)) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new Error("machina template lacks the placeholder");
  bytes.set(token, at);
  return bytesToHex(bytes);
}

/** Quote token id in constant 0 of a Machina-shaped tree (Coll[Byte], 0x0e 0x20 + 32 bytes). */
export function quoteTokenOfTree(treeHex: string): string | null {
  try {
    const c0 = parseTree(treeHex).constants[0]?.raw;
    if (!c0 || c0.length !== 34 || c0[0] !== 0x0e || c0[1] !== 0x20) return null;
    return bytesToHex(c0.slice(2, 34));
  } catch {
    return null;
  }
}

/** Equal apart from the ErgoTree version bits of the header (mainnet orders are version 2). */
function sameScript(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length || (a[0] & ~0x07) !== (b[0] & ~0x07)) return false;
  for (let i = 1; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function kindOfTree(tree: Uint8Array, quote: string): MachinaKind | null {
  for (const kind of ["grid", "limit"] as const) {
    if (sameScript(hexToBytes(orderTreeHex(kind, quote)), tree)) return kind;
  }
  return null;
}

function collLongs(hex: string): bigint[] | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x11) return null;
  let at = 1;
  let count: bigint;
  [count, at] = readVlq(buf, at);
  const out: bigint[] = [];
  for (let i = 0; i < Number(count); i++) {
    let z: bigint;
    [z, at] = readVlq(buf, at);
    out.push(zigzagDecode(z));
  }
  return out;
}

function longValue(hex: string): bigint | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x05) return null;
  const [z] = readVlq(buf, 1);
  return zigzagDecode(z);
}

/** SBoolean constant: type 0x01, data byte 0x01 = true / 0x00 = false. */
function boolValue(hex: string): boolean | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x01 || buf.length !== 2) return null;
  if (buf[1] === 0x01) return true;
  if (buf[1] === 0x00) return false;
  return null;
}

/** Parse an order box; null for any other script and for boxes a taker could not spend. */
export function decodeMachinaOrder(box: NodeBox): MachinaOrder | null {
  try {
    const tree = hexToBytes(box.ergoTree);
    // Fills are checked under a version 1 header, equivalent only for versions 0..=2.
    if ((tree[0] & 0x07) > 2) return null;
    const quote = quoteTokenOfTree(box.ergoTree);
    if (!quote) return null;
    const kind = kindOfTree(tree, quote);
    if (!kind) return null;

    const assets = box.assets ?? [];
    if (assets.length > 1 || (assets.length === 1 && assets[0].tokenId !== quote)) return null;
    const tokenAmount = assets.length === 1 ? BigInt(assets[0].amount) : 0n;

    const regs = box.additionalRegisters ?? {};
    const ownerRaw = hexToBytes(regs.R4 ?? "");
    if (ownerRaw.length < 2 || ownerRaw[0] !== 0x08) return null;
    const ownerTree = bytesToHex(ownerRaw.slice(1));

    let buyPrice: bigint | null;
    let sellPrice: bigint | null;
    if (kind === "grid") {
      const prices = collLongs(regs.R5 ?? "");
      if (!prices || prices.length !== 2) return null;
      buyPrice = prices[0];
      sellPrice = prices[1];
    } else {
      const price = longValue(regs.R5 ?? "");
      const isBuy = boolValue(regs.R6 ?? "");
      // Legacy limit boxes carry no R6 and cannot be spent by a taker.
      if (price === null || isBuy === null) return null;
      buyPrice = isBuy ? price : null;
      sellPrice = isBuy ? null : price;
    }

    return {
      kind,
      boxId: box.boxId,
      tokenId: quote,
      tokenAmount,
      value: BigInt(box.value),
      buyPrice,
      sellPrice,
      ownerTree,
      ergoTree: box.ergoTree,
      registers: { ...regs },
    };
  } catch {
    return null;
  }
}
