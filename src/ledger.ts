/**
 * What the agent has signed in the last 24 hours, kept in a file of the owner's machine so the daily
 * limits hold across restarts. A reservation is written BEFORE the signer is asked and removed only
 * when nothing was signed: a crash between the two counts against the day, never for it. Two processes on
 * one wallet directory (serve-http and a stdio server) share the file: every change is made under a lock,
 * and the day's limits are asked again there, right where the reservation is written.
 */
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface LedgerEntry {
  at: number;
  kind: string;
  /** nanoERG the transaction took out of the wallet, tokens valued in ERG. */
  erg: string;
  txId: string | null;
}

const DAY_MS = 24 * 3600_000;
/** How long a change waits for another process's, and the age at which a lock left by a crash is taken over. */
const LOCK = { waitMs: 5_000, staleMs: 10_000, stepMs: 20 } as const;
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class Ledger {
  private readonly file: string;
  private readonly now: () => number;

  constructor(dir: string, now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "ledger.json");
    this.now = now;
  }

  /** Entries of the last 24 hours. An unreadable file is an error, never an empty day. */
  day(): LedgerEntry[] {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const rows = JSON.parse(text) as LedgerEntry[];
    if (!Array.isArray(rows) || rows.some((row) => typeof row?.at !== "number" || !/^\d+$/.test(String(row?.erg)))) throw new Error("the ledger file cannot be read; fix or remove it by hand");
    const since = this.now() - DAY_MS;
    return rows.filter((row) => row.at >= since);
  }

  spent(): { erg: bigint; count: number } {
    const rows = this.day();
    return { erg: rows.reduce((sum, row) => sum + BigInt(row.erg), 0n), count: rows.length };
  }

  private write(rows: LedgerEntry[]): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Runs `work` while no other process changes the file (each change takes a few milliseconds). */
  private locked<T>(work: () => T): T {
    const lock = `${this.file}.lock`;
    const until = Date.now() + LOCK.waitMs;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      let age = 0;
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {}
      if (age > LOCK.staleMs) rmSync(lock, { force: true });
      else if (Date.now() > until) throw new Error("the ledger is held by another process; nothing was signed");
      else pause(LOCK.stepMs);
    }
    try {
      return work();
    } finally {
      rmSync(lock, { force: true });
    }
  }

  /**
   * Counts a transaction about to be signed; returns the entry to settle or release, or null when the day
   * has no room for it any more (`limits`).
   */
  reserve(kind: string, erg: bigint): LedgerEntry;
  reserve(kind: string, erg: bigint, limits: { maxErg: bigint; maxCount: number }): LedgerEntry | null;
  reserve(kind: string, erg: bigint, limits?: { maxErg: bigint; maxCount: number }): LedgerEntry | null {
    return this.locked(() => {
      const rows = this.day();
      const spent = rows.reduce((sum, row) => sum + BigInt(row.erg), 0n);
      if (limits && (spent + erg > limits.maxErg || rows.length + 1 > limits.maxCount)) return null;
      const entry: LedgerEntry = { at: this.now(), kind, erg: erg.toString(), txId: null };
      this.write([...rows, entry]);
      return entry;
    });
  }

  settle(entry: LedgerEntry, txId: string): void {
    this.locked(() => this.write(this.day().map((row) => (row.at === entry.at && row.kind === entry.kind && row.txId === null ? { ...row, txId } : row))));
  }

  /** Nothing was signed: the reservation goes. */
  release(entry: LedgerEntry): void {
    let done = false;
    this.locked(() => this.write(this.day().filter((row) => {
      if (!done && row.at === entry.at && row.kind === entry.kind && row.txId === null && row.erg === entry.erg) {
        done = true;
        return false;
      }
      return true;
    })));
  }
}

/** One line of the wallet's own trade history: what was signed and where it went. */
export interface HistoryEntry {
  at: string;
  kind: string;
  summary: string;
  /** nanoERG the transaction took out of the wallet, tokens valued in ERG (as the ledger counts it). */
  erg: string;
  txId: string | null;
  /** sent: relayed; unsent: signed, both relays refused or failed (the day still counts it). */
  status: "sent" | "unsent";
  via: "ergodex" | "ergoscan" | null;
}

/**
 * Every transaction this agent signed, one JSON line each, in history.jsonl next to the ledger
 * (0600). Kept for good, unlike the ledger's 24 hours; the agent reads its tail (wallet_ledger).
 */
export class History {
  private readonly file: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "history.jsonl");
  }

  add(entry: HistoryEntry): void {
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  /** The last `count` entries, newest first; lines that do not parse are skipped. */
  last(count = 50): HistoryEntry[] {
    let text = "";
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const rows: HistoryEntry[] = [];
    for (const line of text.split("\n").reverse()) {
      if (rows.length >= count) break;
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as HistoryEntry);
      } catch {}
    }
    return rows;
  }
}
