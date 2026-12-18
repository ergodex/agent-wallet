/**
 * The register values a V2 order carries, as serialized Sigma constants (type byte, then the value):
 * Coll[Byte] 0e, Coll[Coll[Byte]] 1a, Coll[Long] 11, (Coll[Byte], Coll[Byte]) 3c 0e 0e, SigmaProp 08 cd.
 * Decoders are strict: the whole register is consumed or the value is refused (null).
 * Source: packages/venues/src/lithos-v2-orders/codec.ts of the ErgoDEX application (its decoders).
 */
import { bytesToHex, hexToBytes, readVlq } from "../sigma.ts";

/**
 * The register values a V2 order carries, as serialized Sigma constants (type byte, then the value):
 * Coll[Byte] 0e, Coll[Coll[Byte]] 1a, Coll[Long] 11, (Coll[Byte], Coll[Byte]) 3c 0e 0e, SigmaProp 08 cd.
 * Decoders are strict: the whole register is consumed or the value is refused (null).
 */

const HEX = /^(?:[0-9a-f]{2})*$/;

function unzigzag(n: bigint): bigint {
  return (n >> 1n) ^ -(n & 1n);
}

/** Reads a VLQ-length-prefixed byte string at `at`; null past the end. */
function readBytes(buf: Uint8Array, at: number): [string, number] | null {
  let len: bigint;
  let i: number;
  try {
    [len, i] = readVlq(buf, at);
  } catch {
    return null;
  }
  const end = i + Number(len);
  if (len > BigInt(buf.length) || end > buf.length) return null;
  return [bytesToHex(buf.subarray(i, end)), end];
}

function bufOf(hex: unknown): Uint8Array | null {
  if (typeof hex !== "string" || hex.length < 2 || !HEX.test(hex.toLowerCase())) return null;
  return hexToBytes(hex.toLowerCase());
}

export function decodeCollByte(hex: unknown): string | null {
  const buf = bufOf(hex);
  if (!buf || buf[0] !== 0x0e) return null;
  const read = readBytes(buf, 1);
  return read && read[1] === buf.length ? read[0] : null;
}

export function decodeCollCollByte(hex: unknown, max = 64): string[] | null {
  const buf = bufOf(hex);
  if (!buf || buf[0] !== 0x1a) return null;
  let count: bigint;
  let at: number;
  try {
    [count, at] = readVlq(buf, 1);
  } catch {
    return null;
  }
  if (count > BigInt(max)) return null;
  const out: string[] = [];
  for (let n = 0n; n < count; n++) {
    const read = readBytes(buf, at);
    if (!read) return null;
    out.push(read[0]);
    at = read[1];
  }
  return at === buf.length ? out : null;
}

export function decodeCollLong(hex: unknown, max = 64): bigint[] | null {
  const buf = bufOf(hex);
  if (!buf || buf[0] !== 0x11) return null;
  try {
    let [count, at] = readVlq(buf, 1);
    if (count > BigInt(max)) return null;
    const out: bigint[] = [];
    for (let n = 0n; n < count; n++) {
      const [raw, next] = readVlq(buf, at);
      at = next;
      out.push(unzigzag(raw));
    }
    return at === buf.length ? out : null;
  } catch {
    return null;
  }
}

export function decodePairBytes(hex: unknown): [string, string] | null {
  const buf = bufOf(hex);
  if (!buf || buf.length < 3 || buf[0] !== 0x3c || buf[1] !== 0x0e || buf[2] !== 0x0e) return null;
  const first = readBytes(buf, 3);
  if (!first) return null;
  const second = readBytes(buf, first[1]);
  return second && second[1] === buf.length ? [first[0], second[0]] : null;
}

/** The key of a SigmaProp register that is exactly proveDlog(pk), or null for anything else. */
export function decodeProveDlog(hex: unknown): string | null {
  const text = typeof hex === "string" ? hex.toLowerCase() : "";
  return /^08cd0[23][0-9a-f]{64}$/.test(text) ? text.slice(4) : null;
}
