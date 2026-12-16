/**
 * What the agent has signed in the last 24 hours, kept in a file of the owner's machine so the daily
 * limits hold across restarts. A reservation is written BEFORE the signer is asked and removed only
 * when nothing was signed: a crash between the two counts against the day, never for it.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface LedgerEntry {
  at: number;
  kind: string;
  /** nanoERG the transaction took out of the wallet, tokens valued in ERG. */
  erg: string;
  txId: string | null;
}

const DAY_MS = 24 * 3600_000;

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

  /** Counts a transaction about to be signed; returns the entry to settle or release. */
  reserve(kind: string, erg: bigint): LedgerEntry {
    const entry: LedgerEntry = { at: this.now(), kind, erg: erg.toString(), txId: null };
    this.write([...this.day(), entry]);
    return entry;
  }

  settle(entry: LedgerEntry, txId: string): void {
    this.write(this.day().map((row) => (row.at === entry.at && row.kind === entry.kind && row.txId === null ? { ...row, txId } : row)));
  }

  /** Nothing was signed: the reservation goes. */
  release(entry: LedgerEntry): void {
    let done = false;
    this.write(this.day().filter((row) => {
      if (!done && row.at === entry.at && row.kind === entry.kind && row.txId === null && row.erg === entry.erg) {
        done = true;
        return false;
      }
      return true;
    }));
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
