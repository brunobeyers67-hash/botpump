import { DatabaseSync } from "node:sqlite";

import type { PumpFunEvent } from "./types.js";

// Local file-based persistence (node:sqlite, no native module). Survives restarts.
// Requires running Node with --experimental-sqlite (see package.json scripts).
// Statements are prepared per call: module-level StatementSync objects can be
// finalized unexpectedly (GC / ESM-require interop), so we re-prepare each time.
const db = new DatabaseSync(process.env.DB_PATH ?? "data.db");
db.exec("PRAGMA journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS creations (
    signature TEXT PRIMARY KEY, mint TEXT, name TEXT, symbol TEXT,
    creator TEXT, mayhem INTEGER, marketCapSol REAL, timestamp INTEGER
  );
  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT, signature TEXT, mint TEXT, trader TEXT,
    txType TEXT, solAmount REAL, tokenAmount REAL, marketCapSol REAL, pool TEXT, timestamp INTEGER
  );
  CREATE TABLE IF NOT EXISTS sim_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT, combo TEXT, mint TEXT,
    entryMc REAL, exitMc REAL, pnlPct REAL, reason TEXT, closedAt INTEGER,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_trades_mint ON trades (mint);
  CREATE INDEX IF NOT EXISTS idx_sim_combo ON sim_trades (combo);
`);

// Migration: add `active` to older DBs so "reset" can archive (not delete).
const simCols = db.prepare("PRAGMA table_info(sim_trades)").all() as unknown as { name: string }[];
if (!simCols.some((c) => c.name === "active")) {
  db.exec("ALTER TABLE sim_trades ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
}

const nn = (v: unknown): string | number | null =>
  v === undefined || v === null ? null : (v as string | number);

// --- Creations (main feed) ---
export function saveCreation(e: PumpFunEvent): void {
  db.prepare(
    "INSERT OR IGNORE INTO creations (signature,mint,name,symbol,creator,mayhem,marketCapSol,timestamp) VALUES (?,?,?,?,?,?,?,?)"
  ).run(e.signature, e.mint, nn(e.name), nn(e.symbol), nn(e.traderPublicKey), e.mayhem ? 1 : 0, nn(e.marketCapSol), e.timestamp);
}

interface CreationRow {
  signature: string; mint: string; name: string | null; symbol: string | null;
  creator: string | null; mayhem: number; marketCapSol: number | null; timestamp: number;
}

export function loadCreations(limit: number): PumpFunEvent[] {
  const rows = db.prepare("SELECT * FROM creations ORDER BY timestamp DESC LIMIT ?").all(limit) as unknown as CreationRow[];
  return rows.map((r) => ({
    kind: "new_token",
    signature: r.signature,
    mint: r.mint,
    name: r.name ?? undefined,
    symbol: r.symbol ?? undefined,
    traderPublicKey: r.creator ?? undefined,
    mayhem: r.mayhem === 1 ? true : undefined,
    marketCapSol: r.marketCapSol ?? undefined,
    timestamp: r.timestamp
  }));
}

// --- Trades (PumpPortal: wallet + held tokens) ---
export function saveTrade(t: {
  signature?: string; mint: string; traderPublicKey?: string; txType?: string;
  solAmount?: number; tokenAmount?: number; marketCapSol?: number; pool?: string; timestamp: number;
}): void {
  db.prepare(
    "INSERT INTO trades (signature,mint,trader,txType,solAmount,tokenAmount,marketCapSol,pool,timestamp) VALUES (?,?,?,?,?,?,?,?,?)"
  ).run(nn(t.signature), t.mint, nn(t.traderPublicKey), nn(t.txType), nn(t.solAmount), nn(t.tokenAmount), nn(t.marketCapSol), nn(t.pool), t.timestamp);
}

// --- Simulation results (copy trading) ---
export interface SimTrade {
  combo: string; mint: string | null; entryMc: number | null; exitMc: number | null;
  pnlPct: number; reason: string | null; closedAt: number;
}

export function saveSimTrade(t: SimTrade): void {
  db.prepare(
    "INSERT INTO sim_trades (combo,mint,entryMc,exitMc,pnlPct,reason,closedAt) VALUES (?,?,?,?,?,?,?)"
  ).run(t.combo, nn(t.mint), nn(t.entryMc), nn(t.exitMc), t.pnlPct, nn(t.reason), t.closedAt);
}

export function loadSimTrades(): SimTrade[] {
  // Only the active (non-archived) trades feed the live grid.
  return db.prepare("SELECT combo,mint,entryMc,exitMc,pnlPct,reason,closedAt FROM sim_trades WHERE active = 1 ORDER BY closedAt ASC").all() as unknown as SimTrade[];
}

export function clearSimTrades(): void {
  // Archive instead of delete: the grid resets but every trade stays for study.
  db.prepare("UPDATE sim_trades SET active = 0").run();
}

export interface SimTradeRow extends SimTrade { id: number; active: number; }
export function exportSimTrades(): SimTradeRow[] {
  return db.prepare("SELECT id,combo,mint,entryMc,exitMc,pnlPct,reason,closedAt,active FROM sim_trades ORDER BY closedAt ASC").all() as unknown as SimTradeRow[];
}

export interface TradeRow {
  id: number; signature: string | null; mint: string; trader: string | null; txType: string | null;
  solAmount: number | null; tokenAmount: number | null; marketCapSol: number | null; pool: string | null; timestamp: number;
}
export function exportTrades(): TradeRow[] {
  return db.prepare("SELECT id,signature,mint,trader,txType,solAmount,tokenAmount,marketCapSol,pool,timestamp FROM trades ORDER BY timestamp ASC").all() as unknown as TradeRow[];
}
