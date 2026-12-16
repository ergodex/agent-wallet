/**
 * Hex and VLQ readers for the registers the order check reads (sign-check-orders.ts). They return
 * null for anything they cannot read: a register is refused, never guessed.
 */

export function hexToBytes(hex: string): Uint8Array | null {
  if (typeof hex !== "string" || !/^(?:[0-9a-f]{2})*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}

/** One VLQ number at `at`: [value, next position], or null past the end or over 64 bits. */
export function readVlq(bytes: Uint8Array, at: number): [bigint, number] | null {
  let value = 0n;
  let shift = 0n;
  for (let i = at; i < bytes.length && shift <= 63n; i++) {
    value |= BigInt(bytes[i] & 0x7f) << shift;
    if ((bytes[i] & 0x80) === 0) return [value, i + 1];
    shift += 7n;
  }
  return null;
}
