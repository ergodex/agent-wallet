/**
 * ErgoScan's public API (https://api.ergoscan.me, explorer v1 shape under /api/v1), the agent wallet's
 * second view of the chain, apart from the ErgoDEX endpoint. Used for four things only: the wallet's
 * own data (balance, unspent boxes, history; `wallet sweep` works when the ErgoDEX endpoint is down),
 * the soft check before sending (inputs unspent, no pending conflict), a second way to submit a signed
 * transaction, and the signing context's headers when the ErgoDEX endpoint cannot give them. A
 * signature never waits for ErgoScan: see checks.ts presendCheck.
 *
 * Gentle by construction: ErgoScan allows 120 reads a minute per IP, so this client keeps to a bucket
 * of 12 requests refilled at 30 a minute, one request at a time, honours 429 with its Retry-After
 * (once, up to 15 s; longer is an error), and caches the headers for 20 s. Amounts past 2^53 are kept
 * exact (JSON.parse with the source text of each number).
 */
import { VERSION } from "../defaults.ts";
import type { TxBox } from "../shared/sign-check-model.ts";

export interface ScanBox extends TxBox {
  boxId: string;
  transactionId: string;
  index: number;
  value: string;
  ergoTree: string;
  creationHeight: number;
  assets: { tokenId: string; amount: string; name?: string | null; decimals?: number | null }[];
  additionalRegisters: Record<string, string>;
  spentTransactionId: string | null;
  mainChain: boolean | null;
  settlementHeight: number | null;
}

export interface ScanHoldings {
  nanoErgs: string;
  tokens: { tokenId: string; amount: string; name: string | null; decimals: number | null }[];
}

/** What a box holds, as far as a balance needs it. */
export type HeldBox = Pick<ScanBox, "boxId" | "value" | "assets">;

/** The pending transactions of an address. */
export interface ScanPending {
  transactions: number;
  /** Ids of the boxes they spend, whoever owns them. */
  spent: Set<string>;
  /** The boxes they pay to the address: a chain's own change included, also when the next one spends it. */
  received: HeldBox[];
  /** False when there are more than ErgoScan lists at once: no total can be told. */
  complete: boolean;
}

/**
 * What an address holds once its pending transactions confirm: its confirmed boxes and the ones it is about
 * to receive, less every box a pending transaction spends. Ten trades in a row pass one change along: it
 * counts once, not ten times.
 */
export function afterPending(unspent: readonly HeldBox[], pending: Pick<ScanPending, "spent" | "received">): ScanHoldings {
  const boxes = new Map([...unspent, ...pending.received].map((box) => [box.boxId, box]));
  const tokens = new Map<string, { amount: bigint; name: string | null; decimals: number | null }>();
  let nano = 0n;
  for (const box of boxes.values()) {
    if (pending.spent.has(box.boxId)) continue;
    nano += BigInt(box.value);
    for (const asset of box.assets) {
      const held = tokens.get(asset.tokenId);
      tokens.set(asset.tokenId, { amount: (held?.amount ?? 0n) + BigInt(asset.amount), name: held?.name ?? asset.name ?? null, decimals: held?.decimals ?? asset.decimals ?? null });
    }
  }
  return { nanoErgs: nano.toString(), tokens: [...tokens].map(([tokenId, held]) => ({ tokenId, amount: held.amount.toString(), name: held.name, decimals: held.decimals })) };
}

export interface ErgoScan {
  readonly base: string;
  /** A box by id (confirmed or in ErgoScan's mempool view); null when ErgoScan does not know it. */
  box(boxId: string): Promise<ScanBox | null>;
  /** The last `count` block headers, newest first, in the shape ergo-lib's BlockHeader reads. */
  headers(count?: number): Promise<Record<string, unknown>[]>;
  /** Box ids that pending transactions of `address` spend. */
  pendingSpends(address: string): Promise<Set<string>>;
  pending(address: string): Promise<ScanPending>;
  /** The confirmed balance. */
  balance(address: string): Promise<ScanHoldings>;
  /** The address's unspent boxes (confirmed), at most 500. */
  unspent(address: string): Promise<ScanBox[]>;
  /** The address's last transactions, newest first. */
  history(address: string, limit?: number): Promise<{ txId: string; height: number | null; timestamp: number | null }[]>;
  /** Submits a signed transaction (JSON text as signed); returns its id. */
  submit(signedText: string): Promise<string>;
  /** confirmed (with height), pending, or missing. */
  txStatus(txId: string): Promise<{ status: "confirmed" | "pending" | "missing"; height: number | null }>;
}

export class ScanError extends Error {}

export interface ScanOptions {
  base: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Bucket size and refill per minute; defaults 12 and 30. */
  burst?: number;
  perMinute?: number;
  timeoutMs?: number;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** JSON with every integer past 2^53 kept as its decimal text. */
export function parseExact(text: string): any {
  return JSON.parse(text, function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) return context.source;
    return value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}

const digits = (value: unknown, what: string): string => {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value : "";
  if (!/^\d{1,20}$/.test(text)) throw new ScanError(`ErgoScan sent ${what} that is not an amount`);
  return text;
};

/** An /api/v1 box as the chain serializes it (registers by their serialized value), with its spent mark. */
export function scanBoxOf(raw: any): ScanBox {
  if (!raw || typeof raw !== "object" || !HEX64.test(String(raw.boxId)) || !HEX64.test(String(raw.transactionId)) || typeof raw.ergoTree !== "string") throw new ScanError("ErgoScan sent a box it does not describe in full");
  const registers: Record<string, string> = {};
  for (const [key, value] of Object.entries((raw.additionalRegisters ?? {}) as Record<string, unknown>)) {
    if (value == null) continue;
    const hex = typeof value === "string" ? value : (value as { serializedValue?: unknown }).serializedValue;
    if (typeof hex !== "string" || !/^[0-9a-f]*$/i.test(hex)) throw new ScanError("ErgoScan sent a register that is not hex");
    registers[key] = hex.toLowerCase();
  }
  return {
    boxId: raw.boxId,
    transactionId: raw.transactionId,
    index: Number(raw.index),
    value: digits(raw.value, "a value"),
    ergoTree: raw.ergoTree,
    creationHeight: Number(raw.creationHeight),
    assets: (Array.isArray(raw.assets) ? raw.assets : []).map((asset: any) => ({ tokenId: String(asset?.tokenId), amount: digits(asset?.amount, "a token amount"), name: asset?.name ?? null, decimals: Number.isInteger(asset?.decimals) ? asset.decimals : null })),
    additionalRegisters: registers,
    spentTransactionId: typeof raw.spentTransactionId === "string" && raw.spentTransactionId ? raw.spentTransactionId : null,
    mainChain: typeof raw.mainChain === "boolean" ? raw.mainChain : null,
    settlementHeight: Number.isInteger(raw.settlementHeight) ? raw.settlementHeight : Number.isInteger(raw.inclusionHeight) ? raw.inclusionHeight : null,
  };
}

export function createErgoScan(options: ScanOptions): ErgoScan {
  const base = options.base.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const burst = options.burst ?? 12;
  const perMinute = options.perMinute ?? 30;
  let tokens = burst;
  let refilled = now();
  let queue: Promise<unknown> = Promise.resolve();
  let headersCache: { at: number; rows: Record<string, unknown>[] } | null = null;

  async function take(): Promise<void> {
    for (;;) {
      const at = now();
      tokens = Math.min(burst, tokens + ((at - refilled) * perMinute) / 60_000);
      refilled = at;
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - tokens) * 60_000) / perMinute));
    }
  }

  /** One request at a time, inside the bucket; a 429 is waited out once when it asks for 15 s or less. */
  function request(method: "GET" | "POST", path: string, body?: string): Promise<{ status: number; text: string }> {
    const run = async () => {
      for (let attempt = 0; ; attempt += 1) {
        await take();
        let response: Response;
        try {
          response = await fetchImpl(`${base}${path}`, {
            method,
            headers: { accept: "application/json", "user-agent": `ergodex-agent-wallet/${VERSION}`, ...(body != null ? { "content-type": "application/json" } : {}) },
            body,
            signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
          });
        } catch (error) {
          throw new ScanError(`ErgoScan is not reachable (${error instanceof Error ? error.name : "error"})`);
        }
        const text = await response.text();
        if (response.status === 429) {
          let wait = Number(response.headers.get("retry-after"));
          try {
            const sec = Number(JSON.parse(text)?.retryAfterSec);
            if (Number.isFinite(sec) && sec > 0) wait = sec;
          } catch {}
          if (!Number.isFinite(wait) || wait <= 0) wait = 60;
          if (attempt === 0 && wait <= 15) {
            await sleep(wait * 1000);
            continue;
          }
          throw new ScanError(`ErgoScan asks to wait ${Math.ceil(wait)} s (rate limit); try again later`);
        }
        return { status: response.status, text };
      }
    };
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  }

  async function getJson(path: string, what: string, missing404 = false): Promise<any> {
    const { status, text } = await request("GET", path);
    if (status === 404 && missing404) return null;
    if (status !== 200) throw new ScanError(`ErgoScan answered ${what} with HTTP ${status}`);
    try {
      return parseExact(text);
    } catch {
      throw new ScanError(`ErgoScan did not answer ${what} with JSON`);
    }
  }

  const address = (text: string) => {
    if (!/^[1-9A-HJ-NP-Za-km-z]{30,120}$/.test(text)) throw new ScanError("not an address");
    return encodeURIComponent(text);
  };
  const id = (text: string) => {
    if (!HEX64.test(text)) throw new ScanError("not an id");
    return text;
  };

  async function pendingOf(who: string): Promise<ScanPending> {
    const body = await getJson(`/api/v1/mempool/transactions/byAddress/${address(who)}?limit=100`, "the pending transactions");
    const items: any[] = Array.isArray(body?.items) ? body.items : [];
    const spent = new Set<string>();
    const received: HeldBox[] = [];
    for (const tx of items) {
      for (const input of Array.isArray(tx?.inputs) ? tx.inputs : []) if (HEX64.test(String(input?.boxId))) spent.add(input.boxId);
      for (const out of Array.isArray(tx?.outputs) ? tx.outputs : []) {
        if (out?.address !== who || !HEX64.test(String(out?.boxId))) continue;
        received.push({ boxId: out.boxId, value: digits(out.value, "a value"), assets: (Array.isArray(out.assets) ? out.assets : []).map((asset: any) => ({ tokenId: String(asset?.tokenId), amount: digits(asset?.amount, "a token amount"), name: typeof asset?.name === "string" ? asset.name : null, decimals: Number.isInteger(asset?.decimals) ? asset.decimals : null })) });
      }
    }
    const total = Number(body?.total);
    return { transactions: Number.isInteger(total) && total > items.length ? total : items.length, spent, received, complete: !(total > items.length) };
  }

  return {
    base,
    async box(boxId) {
      const raw = await getJson(`/api/v1/boxes/${id(boxId)}`, "a box", true);
      if (raw == null) return null;
      const box = scanBoxOf(raw);
      if (box.boxId !== boxId) throw new ScanError("ErgoScan answered with another box");
      return box;
    },
    async headers(count = 10) {
      if (headersCache && now() - headersCache.at < 20_000 && headersCache.rows.length >= count) return headersCache.rows.slice(0, count);
      const body = await getJson(`/api/v1/blocks/headers?limit=${count}`, "the headers");
      const rows = (Array.isArray(body?.items) ? body.items : []) as Record<string, unknown>[];
      if (rows.length !== count) throw new ScanError("ErgoScan sent too few headers");
      headersCache = { at: now(), rows };
      return rows;
    },
    async pendingSpends(who) {
      return (await pendingOf(who)).spent;
    },
    pending: pendingOf,
    async balance(who) {
      const body = await getJson(`/api/v1/addresses/${address(who)}/balance/total`, "the balance");
      // Its `unconfirmed` adds up every pending output, a chain's change once per transaction: see afterPending.
      const row = body?.confirmed;
      return {
        nanoErgs: digits(row?.nanoErgs ?? 0, "a balance"),
        tokens: (Array.isArray(row?.tokens) ? row.tokens : []).map((token: any) => ({ tokenId: String(token?.tokenId), amount: digits(token?.amount, "a token balance"), name: typeof token?.name === "string" ? token.name : null, decimals: Number.isInteger(token?.decimals) ? token.decimals : null })),
      };
    },
    async unspent(who) {
      const body = await getJson(`/api/v1/boxes/unspent/byAddress/${address(who)}?limit=500`, "the unspent boxes");
      const items = Array.isArray(body?.items) ? body.items : [];
      if (body?.hasMore === true || items.length >= 500) throw new ScanError("the wallet holds 500 boxes or more; ErgoScan lists them in pages this tool does not read");
      return items.map(scanBoxOf);
    },
    async history(who, limit = 10) {
      const body = await getJson(`/api/v1/addresses/${address(who)}/transactions?limit=${Math.min(Math.max(limit, 1), 50)}&concise=true`, "the history");
      return (Array.isArray(body?.items) ? body.items : []).filter((tx: any) => HEX64.test(String(tx?.id))).map((tx: any) => ({ txId: tx.id, height: Number.isInteger(tx.inclusionHeight) ? tx.inclusionHeight : null, timestamp: Number.isInteger(tx.timestamp) ? tx.timestamp : null }));
    },
    async submit(signedText) {
      const { status, text } = await request("POST", "/api/v1/mempool/transactions/submit", signedText);
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {}
      if (status !== 200) throw new ScanError(`ErgoScan did not take the transaction (HTTP ${status}${body?.reason || body?.error ? `: ${String(body.reason ?? body.error).replace(/\s+/g, " ").slice(0, 160)}` : ""})`);
      const txId = typeof body === "string" ? body : body?.id;
      if (!HEX64.test(String(txId))) throw new ScanError("ErgoScan took the transaction but sent no id");
      return String(txId);
    },
    async txStatus(txId) {
      const body = await getJson(`/api/v1/transactions/${id(txId)}`, "a transaction", true);
      if (body == null) return { status: "missing", height: null };
      const height = Number.isInteger(body?.inclusionHeight) ? body.inclusionHeight : null;
      return { status: height != null ? "confirmed" : "pending", height };
    },
  };
}
