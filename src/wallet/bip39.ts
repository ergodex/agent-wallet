/**
 * BIP39 for the agent's own key: entropy from node:crypto, the English list of words.ts, the seed by
 * PBKDF2-HMAC-SHA512 as BIP39 sets it (2048 rounds, salt "mnemonic"). The keystore keeps the entropy,
 * never the words: they are rebuilt only for `wallet export`, and the seed is made from bytes that are
 * zeroed after use. No error here repeats a word of the phrase.
 */
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { ENGLISH } from "./words.ts";

/** 24 words: 256 bits of entropy, what Ergo wallets make for a new wallet. */
export const NEW_WALLET_BYTES = 32;
const SIZES = new Set([16, 20, 24, 28, 32]);

export class PhraseError extends Error {}

export function generateEntropy(): Buffer {
  return randomBytes(NEW_WALLET_BYTES);
}

function bitsOf(entropy: Uint8Array): number[] {
  const bits: number[] = [];
  for (const byte of entropy) for (let i = 7; i >= 0; i -= 1) bits.push((byte >> i) & 1);
  return bits;
}

/** The phrase of an entropy, as word indexes into ENGLISH. */
export function entropyToIndexes(entropy: Uint8Array): number[] {
  if (!SIZES.has(entropy.length)) throw new PhraseError("entropy must be 16 to 32 bytes, in steps of 4");
  const hash = createHash("sha256").update(entropy).digest();
  const bits = [...bitsOf(entropy), ...bitsOf(hash).slice(0, entropy.length / 4)];
  const indexes: number[] = [];
  for (let at = 0; at < bits.length; at += 11) indexes.push(bits.slice(at, at + 11).reduce((sum, bit) => sum * 2 + bit, 0));
  bits.fill(0);
  return indexes;
}

export function entropyToWords(entropy: Uint8Array): string[] {
  return entropyToIndexes(entropy).map((index) => ENGLISH[index]);
}

/**
 * The entropy of a phrase: 12 to 24 English words with a valid checksum. Spaces, case and line breaks
 * are forgiven; a wrong word is named by its place only.
 */
export function wordsToEntropy(phrase: string): Buffer {
  const words = phrase.normalize("NFKD").toLowerCase().split(/\s+/).filter(Boolean);
  if (![12, 15, 18, 21, 24].includes(words.length)) throw new PhraseError(`a recovery phrase has 12, 15, 18, 21 or 24 words; this one has ${words.length}`);
  const bits: number[] = [];
  words.forEach((word, place) => {
    const index = ENGLISH.indexOf(word);
    if (index < 0) throw new PhraseError(`word ${place + 1} of the phrase is not a BIP39 English word`);
    for (let i = 10; i >= 0; i -= 1) bits.push((index >> i) & 1);
  });
  const checksumBits = words.length / 3;
  const entropy = Buffer.alloc(((bits.length - checksumBits) / 8) | 0);
  for (let i = 0; i < entropy.length; i += 1) entropy[i] = bits.slice(i * 8, i * 8 + 8).reduce((sum, bit) => sum * 2 + bit, 0);
  const expected = bitsOf(createHash("sha256").update(entropy).digest()).slice(0, checksumBits);
  const given = bits.slice(entropy.length * 8);
  bits.fill(0);
  if (expected.some((bit, i) => bit !== given[i])) {
    entropy.fill(0);
    throw new PhraseError("the recovery phrase has a wrong checksum: a word is mistyped or out of order");
  }
  return entropy;
}

/**
 * The BIP39 seed (64 bytes) of an entropy: PBKDF2-HMAC-SHA512 over the phrase, salt "mnemonic" +
 * passphrase, 2048 rounds. The phrase is assembled as bytes and zeroed; English words are ASCII, so
 * NFKD changes nothing. The empty passphrase is what Ergo wallets use by default.
 */
export function seedOf(entropy: Uint8Array, passphrase = ""): Buffer {
  const indexes = entropyToIndexes(entropy);
  const parts = indexes.map((index) => Buffer.from(ENGLISH[index], "ascii"));
  const phrase = Buffer.alloc(parts.reduce((sum, part) => sum + part.length, 0) + parts.length - 1, 0x20);
  let at = 0;
  for (const part of parts) {
    part.copy(phrase, at);
    at += part.length + 1;
  }
  indexes.fill(0);
  // Each word's own bytes too: in order they are the phrase.
  for (const part of parts) part.fill(0);
  try {
    return pbkdf2Sync(phrase, Buffer.from(`mnemonic${passphrase.normalize("NFKD")}`, "utf8"), 2048, 64, "sha512");
  } finally {
    phrase.fill(0);
  }
}
