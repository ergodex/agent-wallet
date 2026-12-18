/**
 * The agent wallet on disk: a directory (0700) with
 *   keystore.json  the BIP39 entropy, encrypted: scrypt (N 2^17, r 8, p 1) derives an AES-256-GCM key
 *                  from the owner's password; the address, the derivation path and the policy's
 *                  fingerprint are the cipher's additional data, so none of them changes without the
 *                  password (a changed limit breaks the seal and live mode refuses);
 *   policy.json    the owner's limits, written at creation (`wallet create`), changed only by
 *                  `wallet policy-set` at a terminal with the password; no MCP tool writes it;
 *   ledger.json, history.jsonl, STOP  the day's count, the trade history, the emergency stop.
 * Every file is the owner's alone (0600): a keystore, password or token file that others can read
 * refuses to load, and so does a policy or directory others can write.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addressTree } from "../shared/sign-check-model.ts";
import { ACTIONS, endpointAllowed, ENDPOINT_RULE, ergToNano, type ActionKind } from "../config.ts";
import { DEFAULT_ENDPOINT, DEFAULT_ERGOSCAN } from "../defaults.ts";
import { generateEntropy, seedOf } from "./bip39.ts";
import { deriveKey, EIP3_PATH } from "./key.ts";

export const KEYSTORE_FILE = "keystore.json";
export const POLICY_FILE = "policy.json";

/** scrypt cost: 2^17 x 128 x 8 bytes = 128 MiB, about half a second here. Tests pass a smaller N. */
export const SCRYPT_N = 1 << 17;
const SCRYPT = { r: 8, p: 1 };
const MIN_PASSWORD = 12;

/** A wallet file that cannot be used as it is: wrong mode, wrong password, broken seal. Never carries a secret. */
export class WalletError extends Error {}

/* ---------------- The policy ---------------- */

export interface WalletPolicy {
  v: 1;
  /** The wallet's own address (EIP-3 index 0): every build pays its change and its proceeds here. */
  address: string;
  /** Where `wallet sweep` pays everything back; fixed at creation, null when the owner set none. */
  owner: string | null;
  /** The ErgoDEX MCP endpoint that builds the transactions. */
  endpoint: string;
  /** ErgoScan's API: the independent source of boxes, headers and balances. */
  ergoscan: string;
  actions: ActionKind[];
  /** ERG, the verified list of shared/verified-tokens.ts when `verified`, and the owner's extra ids. */
  tokens: { verified: boolean; extra: { id: string; decimals: number }[] };
  /** When not empty, a swap may only spend these pools (by NFT id). */
  pools: string[];
  maxErgPerTx: string;
  maxErgPerDay: string;
  maxTxPerDay: number;
  maxSlippageBps: number;
  maxPriceImpactBps: number;
  maxDcaCapBps: number;
  /**
   * A swap leg on a venue whose price the wallet cannot read from the boxes the transaction spends
   * (any venue but V2, Full range, Lithos and V3 pools, the SigmaUSD bank and Machina orders, see
   * checks.ts), or a leg that names no box: refused or allowed.
   */
  uncheckedVenues: "refuse" | "allow";
  /**
   * Whether an action may hand back an ErgoPay link for a person to sign in their own wallet, outside
   * these limits. Not written at creation: absent means off, and a policy without it is the policy it
   * was before the field existed (the same fingerprint, the same seal).
   */
  ergopay?: boolean;
}

/** The limits proposed at creation: small enough that a mistake costs little. */
export function defaultPolicy(address: string, more: Partial<WalletPolicy> = {}): WalletPolicy {
  return checkPolicy({
    v: 1,
    address,
    owner: null,
    endpoint: DEFAULT_ENDPOINT,
    ergoscan: DEFAULT_ERGOSCAN,
    actions: [...ACTIONS],
    tokens: { verified: true, extra: [] },
    pools: [],
    maxErgPerTx: "1",
    maxErgPerDay: "5",
    maxTxPerDay: 20,
    maxSlippageBps: 100,
    maxPriceImpactBps: 300,
    maxDcaCapBps: 2_500,
    uncheckedVenues: "refuse",
    ...more,
  });
}

const P2PK_MAINNET = (address: unknown) => typeof address === "string" && address.startsWith("9") && /^0008cd/.test(addressTree(address) ?? "");
const whole = (value: unknown, min: number, max: number) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** The policy as it must be; throws WalletError naming the first field that is not. */
export function checkPolicy(policy: WalletPolicy): WalletPolicy {
  const fail = (what: string) => {
    throw new WalletError(`policy: ${what}`);
  };
  if (!policy || policy.v !== 1) fail("unknown version");
  if (!P2PK_MAINNET(policy.address)) fail("address must be a mainnet wallet address (starts with 9)");
  if (policy.owner !== null && !P2PK_MAINNET(policy.owner)) fail("owner must be a mainnet wallet address (starts with 9) or null");
  if (policy.owner === policy.address) fail("owner must be another wallet than the agent's own");
  if (!endpointAllowed(policy.endpoint)) fail(`endpoint must be ${ENDPOINT_RULE}`);
  if (typeof policy.ergoscan !== "string" || !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(policy.ergoscan)) fail("ergoscan must be an http(s) URL");
  if (!Array.isArray(policy.actions) || policy.actions.some((item) => !(ACTIONS as readonly string[]).includes(item))) fail(`actions must be some of ${ACTIONS.join(", ")}`);
  if (!policy.tokens || typeof policy.tokens.verified !== "boolean" || !Array.isArray(policy.tokens.extra)) fail("tokens must be { verified, extra }");
  for (const token of policy.tokens.extra) if (!/^[0-9a-f]{64}$/.test(String(token?.id)) || !whole(token?.decimals, 0, 18)) fail("tokens.extra entries must be { id: 64 hex, decimals: 0..18 }");
  if (!Array.isArray(policy.pools) || policy.pools.some((id) => !/^[0-9a-f]{64}$/.test(String(id)))) fail("pools must be pool ids (64 hex)");
  let perTx = 0n;
  let perDay = 0n;
  try {
    perTx = ergToNano(String(policy.maxErgPerTx), "maxErgPerTx");
    perDay = ergToNano(String(policy.maxErgPerDay), "maxErgPerDay");
  } catch (error) {
    fail(error instanceof Error ? error.message : "amounts");
  }
  if (perDay < perTx) fail("maxErgPerDay is under maxErgPerTx");
  if (!whole(policy.maxTxPerDay, 0, 10_000)) fail("maxTxPerDay must be 0..10000");
  if (!whole(policy.maxSlippageBps, 0, 5_000)) fail("maxSlippageBps must be 0..5000");
  if (!whole(policy.maxPriceImpactBps, 0, 10_000)) fail("maxPriceImpactBps must be 0..10000");
  if (!whole(policy.maxDcaCapBps, 0, 5_000)) fail("maxDcaCapBps must be 0..5000");
  if (policy.uncheckedVenues !== "refuse" && policy.uncheckedVenues !== "allow") fail("uncheckedVenues must be refuse or allow");
  if (policy.ergopay !== undefined && typeof policy.ergopay !== "boolean") fail("ergopay must be true or false");
  return policy;
}

/** The policy in one canonical line: fixed key order, sorted lists. Its SHA-256 is the fingerprint. */
function canonical(policy: WalletPolicy): string {
  return JSON.stringify({
    v: policy.v,
    address: policy.address,
    owner: policy.owner,
    endpoint: policy.endpoint,
    ergoscan: policy.ergoscan,
    actions: [...policy.actions].sort(),
    tokens: { verified: policy.tokens.verified, extra: [...policy.tokens.extra].map((t) => [t.id, t.decimals]).sort() },
    pools: [...policy.pools].sort(),
    maxErgPerTx: ergToNano(policy.maxErgPerTx, "maxErgPerTx").toString(),
    maxErgPerDay: ergToNano(policy.maxErgPerDay, "maxErgPerDay").toString(),
    maxTxPerDay: policy.maxTxPerDay,
    maxSlippageBps: policy.maxSlippageBps,
    maxPriceImpactBps: policy.maxPriceImpactBps,
    maxDcaCapBps: policy.maxDcaCapBps,
    uncheckedVenues: policy.uncheckedVenues,
    // Named only when on: every policy sealed before the field existed keeps its fingerprint.
    ...(policy.ergopay === true ? { ergopay: true } : {}),
  });
}

export function policyFingerprint(policy: WalletPolicy): string {
  return createHash("sha256").update(canonical(policy)).digest("hex").slice(0, 16);
}

/* ---------------- File modes ---------------- */

/**
 * A file only its owner may touch: a regular file (no link), no access for group or others when
 * `secret`, no write for them otherwise. Read through one descriptor, so the checked file is the read one.
 */
export function readPrivateFile(path: string, what: string, secret: boolean, systemdCredential = false): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new WalletError(`${what} not found: ${path}`);
    if (code === "ELOOP") throw new WalletError(`${what} is a symbolic link; use the file itself: ${path}`);
    throw new WalletError(`${what} cannot be opened (${code ?? "error"}): ${path}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new WalletError(`${what} is not a regular file: ${path}`);
    if (systemdCredential) {
      // A systemd credential (LoadCredential=): systemd writes it read-only, root:root 0440 in the unit's
      // private /run/credentials/<unit>/ (0550) and lets the unit's user in by an ACL. Accept exactly that:
      // owned by root or by us, nobody can write it, and no access for others.
      const ownerOk = stat.uid === 0 || (typeof process.getuid === "function" && stat.uid === process.getuid());
      if (!ownerOk || (stat.mode & 0o227) !== 0) {
        throw new WalletError(`${what} is not a private systemd credential (mode ${(stat.mode & 0o777).toString(8)}): ${path}`);
      }
      return readFileSync(fd, "utf8");
    }
    const mask = secret ? 0o077 : 0o022;
    if ((stat.mode & mask) !== 0) {
      throw new WalletError(`${what} is ${secret ? "readable" : "writable"} by others (mode ${(stat.mode & 0o777).toString(8)}); run chmod 600 ${path}`);
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid() && process.getuid() !== 0) {
      throw new WalletError(`${what} belongs to another user: ${path}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** The wallet directory: a real directory nobody else may write into (they could swap a file). */
export function checkWalletDir(dir: string): void {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    throw new WalletError(`the wallet directory does not exist: ${dir}`);
  }
  if (!stat.isDirectory()) throw new WalletError(`the wallet directory is not a directory: ${dir}`);
  if ((stat.mode & 0o022) !== 0) throw new WalletError(`the wallet directory is writable by others (mode ${(stat.mode & 0o777).toString(8)}); run chmod 700 ${dir}`);
}

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "w" });
  renameSync(tmp, path);
}

/* ---------------- The keystore ---------------- */

export interface Keystore {
  kind: "ergodex-agent-keystore";
  v: 1;
  address: string;
  path: string;
  policy: string;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: { name: "aes-256-gcm"; iv: string; tag: string };
  secret: string;
  createdAt: string;
}

const aad = (store: Pick<Keystore, "address" | "path" | "policy">) => Buffer.from(`ergodex-agent-keystore/v1|${store.address}|${store.path}|${store.policy}`, "utf8");

function keyOf(password: string, kdf: Keystore["kdf"]): Buffer {
  if (kdf.name !== "scrypt" || !Number.isInteger(kdf.N) || kdf.N < 1 << 14 || kdf.N > 1 << 20 || (kdf.N & (kdf.N - 1)) !== 0 || kdf.r !== SCRYPT.r || kdf.p !== SCRYPT.p || !/^[0-9a-f]{64}$/.test(kdf.salt)) {
    throw new WalletError("the keystore's key derivation settings are not ones this program writes");
  }
  return scryptSync(Buffer.from(password, "utf8"), Buffer.from(kdf.salt, "hex"), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 });
}

function seal(entropy: Uint8Array, password: string, head: Pick<Keystore, "address" | "path" | "policy">, n: number, createdAt: string): Keystore {
  const kdf = { name: "scrypt" as const, N: n, ...SCRYPT, salt: randomBytes(32).toString("hex") };
  const key = keyOf(password, kdf);
  const iv = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(head));
    const secret = Buffer.concat([cipher.update(entropy), cipher.final()]);
    return { kind: "ergodex-agent-keystore", v: 1, ...head, kdf, cipher: { name: "aes-256-gcm", iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex") }, secret: secret.toString("hex"), createdAt };
  } finally {
    key.fill(0);
  }
}

/** The entropy of a keystore; WalletError for a wrong password or a broken seal (the two look the same on purpose). */
export function unseal(store: Keystore, password: string): Buffer {
  if (store?.kind !== "ergodex-agent-keystore" || store.v !== 1 || store.cipher?.name !== "aes-256-gcm") throw new WalletError("this is not an agent keystore");
  if (!/^[0-9a-f]{24}$/.test(store.cipher.iv) || !/^[0-9a-f]{32}$/.test(store.cipher.tag) || !/^[0-9a-f]{32,64}$/.test(store.secret)) throw new WalletError("the keystore is damaged");
  const key = keyOf(password, store.kdf);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(store.cipher.iv, "hex"));
    decipher.setAAD(aad(store));
    decipher.setAuthTag(Buffer.from(store.cipher.tag, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(store.secret, "hex")), decipher.final()]);
  } catch {
    throw new WalletError("the keystore does not open: wrong password, or the keystore or its policy seal was changed");
  } finally {
    key.fill(0);
  }
}

/**
 * Runs `work` with the secret scalar of the wallet, then zeroes it. Checks on the way that the key is
 * the keystore's address: a keystore whose address was edited does not sign for another key.
 */
export function withSecret<T>(store: Keystore, password: string, work: (secret: Buffer) => T): T {
  const entropy = unseal(store, password);
  let seed: Buffer | null = null;
  let secret: Buffer | null = null;
  try {
    seed = seedOf(entropy);
    const derived = deriveKey(seed);
    secret = derived.secret;
    if (derived.address !== store.address) throw new WalletError("the keystore's key is not its address");
    return work(secret);
  } finally {
    entropy.fill(0);
    seed?.fill(0);
    secret?.fill(0);
  }
}

export function readKeystore(dir: string): Keystore {
  const text = readPrivateFile(join(dir, KEYSTORE_FILE), "the keystore", true);
  try {
    return JSON.parse(text) as Keystore;
  } catch {
    throw new WalletError("the keystore is not JSON");
  }
}

export function readPolicy(dir: string): WalletPolicy {
  const text = readPrivateFile(join(dir, POLICY_FILE), "the policy file", false);
  let policy: WalletPolicy;
  try {
    policy = JSON.parse(text) as WalletPolicy;
  } catch {
    throw new WalletError("the policy file is not JSON");
  }
  return checkPolicy(policy);
}

/** The wallet as it can be shown without the password: address, policy, whether the policy is the one sealed. */
export function openWallet(dir: string): { store: Keystore; policy: WalletPolicy; fingerprint: string; sealed: boolean } {
  checkWalletDir(dir);
  const store = readKeystore(dir);
  const policy = readPolicy(dir);
  if (policy.address !== store.address) throw new WalletError("the policy file is for another wallet than the keystore");
  const fingerprint = policyFingerprint(policy);
  return { store, policy, fingerprint, sealed: store.policy === fingerprint };
}

/** The password is the keystore's and the policy is the one sealed with it; WalletError otherwise. */
export function assertSealed(dir: string, password: string): { store: Keystore; policy: WalletPolicy; fingerprint: string } {
  const opened = openWallet(dir);
  if (!opened.sealed) throw new WalletError(`the policy file was changed after the owner sealed it (policy ${opened.fingerprint}, sealed ${opened.store.policy}); the owner runs \`ergodex-agent-wallet wallet policy-set\``);
  withSecret(opened.store, password, () => undefined);
  return opened;
}

export interface CreateOptions {
  password: string;
  /** Limits and settings other than the proposed ones; address is always the new key's. */
  policy?: Partial<Omit<WalletPolicy, "address" | "v">>;
  /** A phrase's entropy to import instead of a new one (`wallet import`). */
  entropy?: Uint8Array;
  scryptN?: number;
  now?: () => Date;
}

/**
 * A new wallet in `dir` (created 0700; refused when a keystore is already there). Returns only the
 * address and the policy: the words are never returned or written anywhere but the encrypted keystore.
 */
export function createWallet(dir: string, options: CreateOptions): { address: string; policy: WalletPolicy; fingerprint: string } {
  if (typeof options.password !== "string" || options.password.length < MIN_PASSWORD) throw new WalletError(`the password must have at least ${MIN_PASSWORD} characters`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkWalletDir(dir);
  if (existsSync(join(dir, KEYSTORE_FILE))) throw new WalletError(`a keystore is already in ${dir}; a wallet is never overwritten`);
  const entropy = options.entropy ? Buffer.from(options.entropy) : generateEntropy();
  let seed: Buffer | null = null;
  try {
    seed = seedOf(entropy);
    const { address, secret } = deriveKey(seed);
    secret.fill(0);
    const policy = defaultPolicy(address, { ...(options.policy ?? {}), address } as Partial<WalletPolicy>);
    const fingerprint = policyFingerprint(policy);
    const store = seal(entropy, options.password, { address, path: EIP3_PATH, policy: fingerprint }, options.scryptN ?? SCRYPT_N, (options.now ?? (() => new Date()))().toISOString());
    writePrivate(join(dir, POLICY_FILE), `${JSON.stringify(policy, null, 1)}\n`);
    // The keystore last: a directory with a keystore always has its policy.
    writePrivate(join(dir, KEYSTORE_FILE), `${JSON.stringify(store, null, 1)}\n`);
    return { address, policy, fingerprint };
  } finally {
    entropy.fill(0);
    seed?.fill(0);
  }
}

/**
 * The owner changes the limits (`wallet policy-set`): the address and the sweep address stay as
 * created; the keystore is sealed again with the new fingerprint under the same password.
 */
export function resealPolicy(dir: string, password: string, change: Partial<WalletPolicy>, scryptN?: number): { policy: WalletPolicy; fingerprint: string } {
  checkWalletDir(dir);
  const store = readKeystore(dir);
  const current = readPolicy(dir);
  const policy = checkPolicy({ ...current, ...change, v: 1, address: current.address, owner: current.owner });
  const fingerprint = policyFingerprint(policy);
  const entropy = unseal(store, password);
  try {
    const next = seal(entropy, password, { address: store.address, path: store.path, policy: fingerprint }, scryptN ?? store.kdf.N, store.createdAt);
    writePrivate(join(dir, POLICY_FILE), `${JSON.stringify(policy, null, 1)}\n`);
    writePrivate(join(dir, KEYSTORE_FILE), `${JSON.stringify(next, null, 1)}\n`);
    return { policy, fingerprint };
  } finally {
    entropy.fill(0);
  }
}

/**
 * The keystore password of the systemd credential `wallet-password` when the command runs with it
 * (`systemd-run -p LoadCredential=wallet-password:...`), else null. For the owner's own commands at a
 * terminal (policy-set, sweep): they still need the terminal and the typed confirmation; only the
 * password is read from the root-only file the service itself uses, so it is never pasted by hand.
 */
export function credentialPassword(env: Record<string, string | undefined>): string | null {
  const dir = (env.CREDENTIALS_DIRECTORY ?? "").trim();
  if (!dir || !existsSync(join(dir, "wallet-password"))) return null;
  return loadPassword({ CREDENTIALS_DIRECTORY: dir });
}

/** The password file of this environment: ERGODEX_WALLET_PASSWORD_FILE, else the systemd credential when it is there; "" for none. */
function passwordFile(env: Record<string, string | undefined>): { file: string; explicit: boolean } {
  const explicit = (env.ERGODEX_WALLET_PASSWORD_FILE ?? "").trim();
  if (explicit) return { file: explicit, explicit: true };
  const credential = env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, "wallet-password") : "";
  return { file: credential && existsSync(credential) ? credential : "", explicit: false };
}

/** Whether this environment names a password file at all (the command asks at the terminal when it does not). */
export function passwordConfigured(env: Record<string, string | undefined>): boolean {
  return passwordFile(env).file !== "";
}

/**
 * The keystore password: a file the owner alone can read (ERGODEX_WALLET_PASSWORD_FILE, or the systemd
 * credential `wallet-password`). One trailing newline is dropped. Never an environment variable: a
 * process's environment is open to its user's other processes, is copied into every child and ends up
 * in configuration files; a variable that used to be read (ERGODEX_WALLET_PASSWORD) is refused by name.
 */
export function loadPassword(env: Record<string, string | undefined>): string {
  const { file, explicit } = passwordFile(env);
  if (file) return readPrivateFile(file, "the password file", true, !explicit).replace(/\r?\n$/, "");
  if ((env.ERGODEX_WALLET_PASSWORD ?? "") !== "") throw new WalletError("ERGODEX_WALLET_PASSWORD is not read: the keystore password comes from a file only its owner can read (ERGODEX_WALLET_PASSWORD_FILE, mode 0600) or from the systemd credential wallet-password; take the variable out of the environment");
  throw new WalletError("no keystore password: set ERGODEX_WALLET_PASSWORD_FILE (a 0600 file) or the systemd credential wallet-password");
}
