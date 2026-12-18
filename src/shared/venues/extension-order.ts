/**
 * The order the Ergo node serializes an input's context variables in, which fixes the transaction's
 * bytes, its id and the message every signature signs. The node keeps them in a Scala 2.12 immutable
 * Map: up to four entries keep their insertion order (Map1..Map4), five or more become a HashMap that
 * iterates in hash-trie order whatever order the JSON listed them in. ergo-lib's WASM builds keep the
 * JSON order instead, so for five or more variables their id differs from the node's unless the JSON
 * already lists them in the node's order (wallet/key.ts nodeTxId hands them the JSON in that order).
 * Source: packages/venues/src/extension-order.ts of the ErgoDEX application.
 */

/** Scala 2.12 HashMap's `improve` on a key's hash (a Byte's hash is its value). */
function improve(hc: number): number {
  let h = (hc + ~(hc << 9)) | 0;
  h ^= h >>> 14;
  h = (h + (h << 4)) | 0;
  return h ^ (h >>> 10);
}

/** Sort key of the hash-trie iteration: 5 bits per level, outermost level most significant. */
function trieKey(key: number): bigint {
  const hash = improve(key) >>> 0;
  let sortKey = 0n;
  for (let level = 0; level < 7; level++) {
    sortKey = (sortKey << 5n) | BigInt((hash >>> (level * 5)) & 0x1f);
  }
  return sortKey;
}

/** Context variable ids in the node's serialization order (the given order below five). */
export function nodeExtensionOrder(keys: readonly number[]): number[] {
  if (keys.length < 5) return [...keys];
  return [...keys].sort((a, b) => (trieKey(a) < trieKey(b) ? -1 : trieKey(a) > trieKey(b) ? 1 : 0));
}

/**
 * JSON text of an unsigned transaction (EIP-12 or node shape) with every input's `extension` listed
 * in the node's order: a JS object always lists integer keys ascending, so the text is written by
 * hand. Parsed by ergo-lib's WASM build it yields the id the node computes.
 */
export function unsignedJsonInNodeOrder(unsigned: { inputs: unknown[] } & Record<string, unknown>): string {
  const inputs = unsigned.inputs.map((input) => {
    const row = input as Record<string, unknown>;
    const extension = (row.extension ?? {}) as Record<string, unknown>;
    const keys = Object.keys(extension).map(Number);
    const ordered = nodeExtensionOrder(keys)
      .map((key) => `${JSON.stringify(String(key))}:${JSON.stringify(extension[String(key)])}`)
      .join(",");
    const rest = Object.entries(row)
      .filter(([name]) => name !== "extension")
      .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`);
    return `{${[...rest, `"extension":{${ordered}}`].join(",")}}`;
  });
  const others = Object.entries(unsigned)
    .filter(([name]) => name !== "inputs")
    .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`);
  return `{${[`"inputs":[${inputs.join(",")}]`, ...others].join(",")}}`;
}
