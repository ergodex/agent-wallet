/**
 * An ErgoTree read just far enough to find its template: the expression after the segregated
 * constants, by which a pool contract is recognised (amm-v2/decode.ts). Only the constant types the
 * known pool trees use are read; anything else throws.
 */

const PROVE_DLOG = 0xcd;
const TRIVIAL_FALSE = 0xd2;
const TRIVIAL_TRUE = 0xd3;

export interface ConstantSlice {
  raw: Uint8Array;
}

export interface ParsedTree {
  header: number;
  constants: ConstantSlice[];
  proposition: Uint8Array;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("odd hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export function readVlq(buf: Uint8Array, i: number): [bigint, number] {
  let n = 0n;
  let shift = 0n;
  while (i < buf.length && shift <= 63n) {
    const b = buf[i++];
    n |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [n, i];
    shift += 7n;
  }
  throw new Error("vlq");
}

function parseConstant(buf: Uint8Array, i: number): { raw: Uint8Array; end: number } {
  const start = i;
  if (i >= buf.length) throw new Error("constant eof");
  const t = buf[i++];
  if (t === 0x01 || t === 0x02) {
    i += 1;
  } else if (t === 0x03 || t === 0x04 || t === 0x05) {
    [, i] = readVlq(buf, i);
  } else if (t === 0x06 || t === 0x0e) {
    let len: bigint;
    [len, i] = readVlq(buf, i);
    i += Number(len);
  } else if (t === 0x07) {
    i += 33;
  } else if (t === 0x08) {
    const op = buf[i++];
    if (op === PROVE_DLOG) i += 33;
    else if (op !== TRIVIAL_FALSE && op !== TRIVIAL_TRUE) {
      throw new Error(`sigma prop ${op.toString(16)}`);
    }
  } else {
    throw new Error(`type ${t.toString(16)} at ${start}`);
  }
  if (i > buf.length) throw new Error("constant overrun");
  return { raw: buf.slice(start, i), end: i };
}

export function parseTree(hex: string): ParsedTree {
  const buf = hexToBytes(hex);
  const header = buf[0];
  if ((header & 0x10) === 0) throw new Error("tree header");
  let i = 1;
  let bodyEnd = buf.length;
  if ((header & 0x08) !== 0) {
    let size: bigint;
    [size, i] = readVlq(buf, i);
    bodyEnd = i + Number(size);
    if (bodyEnd !== buf.length) throw new Error("tree size");
  }
  let count: bigint;
  [count, i] = readVlq(buf, i);
  const constants: ConstantSlice[] = [];
  for (let c = 0; c < Number(count); c++) {
    const parsed = parseConstant(buf, i);
    constants.push({ raw: parsed.raw });
    i = parsed.end;
  }
  return { header, constants, proposition: buf.slice(i, bodyEnd) };
}

export function templateHex(treeHex: string): string {
  return bytesToHex(parseTree(treeHex).proposition);
}
