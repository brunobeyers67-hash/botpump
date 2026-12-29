import "./env.js"; // Must be first: loads .env before other modules read process.env.
import express from "express";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

import type { PumpFunEvent } from "./types.js";
import { OnchainSource } from "./sources/onchain.js";
import { PumpPortalWalletFeed } from "./sources/pumpportal-wallet.js";
import { saveCreation, loadCreations, saveTrade, saveSimTrade, loadSimTrades, clearSimTrades, exportSimTrades, exportTrades } from "./db.js";
import * as trader from "./trader.js";
import { startTelegram, sendTelegram } from "./telegram.js";

interface SimTradeMsg {
  combo?: string; mint?: string; entryMc?: number; exitMc?: number;
  pnlPct?: number; reason?: string; closedAt?: number;
}

const PORT = Number(process.env.PORT ?? 3000);
const MAX_EVENTS = 200; // Creations kept for the main feed (replayed to new clients).
const HISTORY_MINTS = 400; // How many recent tokens we keep a per-mint timeline for.
const HISTORY_PER_MINT = 300; // Max events kept per token (newest first).

// Restore the recent creations from the DB so the feed isn't empty after a restart.
const feed: PumpFunEvent[] = loadCreations(MAX_EVENTS);
// Per-token timeline (create + trades + bond), only for recently created mints.
const histories = new Map<string, PumpFunEvent[]>();
// Which mint each connected client is currently viewing in its detail panel.
const watching = new Map<WebSocket, string>();
// Which wallet each client is scanning on the wallet page (its trades only).
// Wallet trades come from PumpPortal (paid API key), not the on-chain feed.
const walletWatching = new Map<WebSocket, string>();
// Per client: the mints it is currently scanning on-chain because its tracked
// wallet bought them (and hasn't sold yet). NOT from PumpPortal — fed on-chain
// via a per-token logsSubscribe (covers bonding curve AND PumpSwap/AMM).
const tokenScans = new Map<WebSocket, Set<string>>();
const walletFeed = new PumpPortalWalletFeed();
// Wallet mirrored for REAL trading, independent of any open browser tab.
const TRADE_WALLET = process.env.TRADE_WALLET?.trim() || "";

// Once the wallet buys a token we keep streaming its trades for this long —
// regardless of when the wallet sells — so client-side strategies can play out
// (TP/SL/trailing/time exits). Then we unsubscribe and tell clients to close.
const TRACK_WINDOW_MS = 10 * 60_000;
const trackTimers = new Map<string, NodeJS.Timeout>();

function startTracking(mint: string): void {
  const existing = trackTimers.get(mint);
  if (existing) clearTimeout(existing);
  else walletFeed.watchToken(mint); // first buy of this token => subscribe
  trackTimers.set(mint, setTimeout(() => endTracking(mint), TRACK_WINDOW_MS));
}

function endTracking(mint: string): void {
  trackTimers.delete(mint);
  walletFeed.unwatchToken(mint);
  void trader.onTrackEnd(mint); // close any open real position at market
  const message = JSON.stringify({ type: "tokenTrackEnd", mint });
  for (const [client, mints] of tokenScans) {
    if (mints.delete(mint) && client.readyState === WebSocket.OPEN) client.send(message);
  }
}

function clearClientScans(client: WebSocket): void {
  // Drop the client's interest; global tracking timers clean up on their own.
  tokenScans.delete(client);
}

walletFeed.handlers(
  (trade) => {
    // All wallet-page trade data comes from PumpPortal (reliable market cap).
    saveTrade(trade); // persist every wallet/token trade
    const walletMsg = JSON.stringify({ type: "walletTrade", event: trade });
    const tokenMsg = JSON.stringify({ type: "tokenTrade", event: trade });
    for (const client of browserServer.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;

      // 1) The tracked wallet's own trade.
      if (walletWatching.get(client) === trade.traderPublicKey) {
        client.send(walletMsg);
        // Buy => start following that token for a fixed window (for the strategies).
        // Sells are NOT acted upon: strategies decide their own exits.
        if (trade.txType === "buy") {
          let mints = tokenScans.get(client);
          if (!mints) tokenScans.set(client, (mints = new Set()));
          mints.add(trade.mint);
          startTracking(trade.mint);
        }
      }

      // 2) A trade (by anyone) of a token the wallet currently holds.
      if (tokenScans.get(client)?.has(trade.mint)) client.send(tokenMsg);
    }

    // Real trading (global, OFF by default). Mirror the configured TRADE_WALLET
    // (browser-independent) if set, else any wallet a browser is watching.
    void trader.onPrice(trade.mint, trade.marketCapSol as number, Date.now());
    const mirror = TRADE_WALLET ? trade.traderPublicKey === TRADE_WALLET : [...walletWatching.values()].includes(trade.traderPublicKey);
    if (trade.txType === "buy" && mirror) {
      startTracking(trade.mint); // ensure the price feed for exits runs even with no browser open
      void trader.onWalletBuy(trade.mint, trade.marketCapSol, trade.solAmount, trade.pool, trade.signature);
    }
  },
  (notice) => {
    const message = JSON.stringify({ type: "walletError", message: notice });
    for (const client of browserServer.clients) {
      if (client.readyState === WebSocket.OPEN && walletWatching.has(client)) client.send(message);
    }
  }
);
// Latest market cap (in SOL) per tracked mint, and which ones changed since the
// last broadcast tick — so the browser gets throttled real-time MC updates.
const marketCaps = new Map<string, number>();
const mcDirty = new Set<string>();
// Seed MC from the restored feed so the main page shows it right after a restart.
for (const event of feed) if (typeof event.marketCapSol === "number") marketCaps.set(event.mint, event.marketCapSol);

// Rug-risk tracking. Sole signal: a heavy snipe/bundle — more than
// SNIPE_RISK_TOKENS bought within the first second after creation.
const riskByMint = new Map<string, string[]>(); // mint -> risk reason codes
const createdAt = new Map<string, number>(); // mint -> creation timestamp (ms)
const firstSecBuy = new Map<string, number>(); // mint -> tokens bought in the first second

const SNIPE_WINDOW_MS = 1_000;
const SNIPE_RISK_TOKENS = 100_000_000; // >100M tokens sniped in 1s => rug disclaimer

// SOL/USD from a free public price API (CoinGecko), refreshed periodically.
let solUsd = 0;
let lastSolUsd = -1;
const SOL_MINT = "solana";

async function refreshSolPrice(): Promise<void> {
  try {
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${SOL_MINT}&vs_currencies=usd`);
    const json = (await res.json()) as { solana?: { usd?: number } };
    const price = json?.solana?.usd;
    if (typeof price === "number" && price > 0) solUsd = price;
  } catch {
    // Keep the previous price on failure.
  }
}
void refreshSolPrice();
setInterval(() => void refreshSolPrice(), 30_000);

const app = express();
app.use(express.static("public"));

// CSV exports for later analysis (all rows, archived included).
const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function sendCsv(res: express.Response, filename: string, header: string[], rows: unknown[][]): void {
  const body = [header.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(body);
}
app.get("/export/simulations.csv", (_req, res) => {
  const rows = exportSimTrades().map((r) => [r.id, r.combo, r.mint, r.entryMc, r.exitMc, r.pnlPct, r.reason, r.closedAt, new Date(r.closedAt).toISOString(), r.active]);
  sendCsv(res, "simulations.csv", ["id", "strategie", "mint", "entryMc", "exitMc", "pnlPct", "issue", "closedAt", "date", "active"], rows);
});
app.get("/export/trades.csv", (_req, res) => {
  const rows = exportTrades().map((r) => [r.id, r.signature, r.mint, r.trader, r.txType, r.solAmount, r.tokenAmount, r.marketCapSol, r.pool, r.timestamp, new Date(r.timestamp).toISOString()]);
  sendCsv(res, "trades.csv", ["id", "signature", "mint", "trader", "txType", "solAmount", "tokenAmount", "marketCapSol", "pool", "timestamp", "date"], rows);
});

const server = createServer(app);
const browserServer = new WebSocketServer({ server, path: "/ws" });

browserServer.on("connection", (client) => {
  // Replay the recent creations so a fresh page isn't empty.
  for (const event of feed) client.send(JSON.stringify(event));

  // Seed the current MC + risk state for those creations in one snapshot.
  const prices: Record<string, number> = {};
  const risk: Record<string, string[]> = {};
  const snipe: Record<string, number> = {};
  for (const event of feed) {
    const mc = marketCaps.get(event.mint);
    if (mc !== undefined) prices[event.mint] = mc;
    const reasons = riskByMint.get(event.mint);
    if (reasons?.length) risk[event.mint] = reasons;
    const sniped = firstSecBuy.get(event.mint);
    if (sniped !== undefined) snipe[event.mint] = sniped;
  }
  client.send(JSON.stringify({ type: "mc", solUsd, prices, risk, snipe }));

  // Simulation history (copy trading) persisted server-side — the wallet page
  // renders its grid from this instead of browser localStorage.
  client.send(JSON.stringify({ type: "simHistory", trades: loadSimTrades() }));

  client.on("message", (raw) => {
    let msg: { t?: string; mint?: string; wallet?: string; trade?: SimTradeMsg };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.t === "watch" && typeof msg.mint === "string") {
      watching.set(client, msg.mint);
      const events = histories.get(msg.mint) ?? [];
      client.send(JSON.stringify({ type: "history", mint: msg.mint, events }));
    } else if (msg.t === "unwatch") {
      watching.delete(client);
    } else if (msg.t === "watchWallet" && typeof msg.wallet === "string") {
      const previous = walletWatching.get(client);
      if (previous && previous !== msg.wallet) walletFeed.unwatchAccount(previous);
      walletWatching.set(client, msg.wallet);
      clearClientScans(client); // reset token follow-through for the new wallet
      // PumpPortal streams live only (no backlog), so reset the client's list.
      client.send(JSON.stringify({ type: "walletHistory", wallet: msg.wallet, events: [] }));
      if (walletFeed.enabled) {
        walletFeed.watchAccount(msg.wallet);
      } else {
        client.send(JSON.stringify({ type: "walletError", message: "Clé API PumpPortal requise : définis PUMPPORTAL_API_KEY (clé financée ≥ 0,02 SOL) pour suivre un wallet." }));
      }
    } else if (msg.t === "unwatchWallet") {
      const previous = walletWatching.get(client);
      if (previous) walletFeed.unwatchAccount(previous);
      walletWatching.delete(client);
      clearClientScans(client);
    } else if (msg.t === "simRecord" && msg.trade) {
      const r = msg.trade;
      if (typeof r.combo === "string" && typeof r.pnlPct === "number" && typeof r.closedAt === "number") {
        saveSimTrade({
          combo: r.combo, mint: r.mint ?? null, entryMc: r.entryMc ?? null,
          exitMc: r.exitMc ?? null, pnlPct: r.pnlPct, reason: r.reason ?? null, closedAt: r.closedAt
        });
      }
    } else if (msg.t === "simReset") {
      clearSimTrades();
    }
  });

  client.on("close", () => {
    watching.delete(client);
    const wallet = walletWatching.get(client);
    if (wallet) walletFeed.unwatchAccount(wallet);
    walletWatching.delete(client);
    clearClientScans(client);
  });
});

const source = new OnchainSource();

source.start((event) => {
  if (event.kind === "new_token") {
    saveCreation(event); // persist to DB
    if (typeof event.marketCapSol === "number") {
      marketCaps.set(event.mint, event.marketCapSol);
      mcDirty.add(event.mint);
    }
    // Start a fresh timeline for this token and bound the number we keep.
    histories.set(event.mint, [event]);
    createdAt.set(event.mint, event.timestamp);
    firstSecBuy.set(event.mint, 0);
    mcDirty.add(event.mint);
    if (histories.size > HISTORY_MINTS) {
      const oldest = histories.keys().next().value;
      if (oldest !== undefined) {
        histories.delete(oldest);
        marketCaps.delete(oldest);
        riskByMint.delete(oldest);
        createdAt.delete(oldest);
        firstSecBuy.delete(oldest);
      }
    }

    feed.unshift(event);
    if (feed.length > MAX_EVENTS) feed.length = MAX_EVENTS;

    const message = JSON.stringify(event);
    for (const client of browserServer.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(message);
    }
    return;
  }

  // Trade / bond: only relevant for a token we're already tracking.
  const timeline = histories.get(event.mint);
  if (!timeline) return;

  if (typeof event.marketCapSol === "number") {
    marketCaps.set(event.mint, event.marketCapSol);
    mcDirty.add(event.mint);
  }
  timeline.unshift(event);
  if (timeline.length > HISTORY_PER_MINT) timeline.length = HISTORY_PER_MINT;

  // Accumulate tokens bought within the first second after creation (snipe/bundle window).
  const start = createdAt.get(event.mint);
  if (event.kind === "trade" && event.txType === "buy" && typeof event.tokenAmount === "number"
    && start !== undefined && event.timestamp - start <= SNIPE_WINDOW_MS) {
    const total = (firstSecBuy.get(event.mint) ?? 0) + event.tokenAmount;
    firstSecBuy.set(event.mint, total);
    mcDirty.add(event.mint);
    // Sole rug signal: heavy snipe/bundle in the first second.
    if (total > SNIPE_RISK_TOKENS && !riskByMint.has(event.mint)) {
      riskByMint.set(event.mint, ["bundle"]);
    }
  }

  // Live-push to any client currently viewing this token's panel.
  const message = JSON.stringify({ type: "detail", mint: event.mint, event });
  for (const client of browserServer.clients) {
    if (client.readyState === WebSocket.OPEN && watching.get(client) === event.mint) {
      client.send(message);
    }
  }
});

// Throttled real-time MC tick: push the SOL price + changed market caps so the
// browser updates the table without being flooded by the trade firehose.
setInterval(() => {
  const priceChanged = solUsd !== lastSolUsd;
  if (!mcDirty.size && !priceChanged) return;

  const prices: Record<string, number> = {};
  const risk: Record<string, string[]> = {};
  const snipe: Record<string, number> = {};
  for (const mint of mcDirty) {
    const mc = marketCaps.get(mint);
    if (mc !== undefined) prices[mint] = mc;
    const reasons = riskByMint.get(mint);
    if (reasons?.length) risk[mint] = reasons;
    const sniped = firstSecBuy.get(mint);
    if (sniped !== undefined) snipe[mint] = sniped;
  }
  mcDirty.clear();
  lastSolUsd = solUsd;

  const message = JSON.stringify({ type: "mc", solUsd, prices, risk, snipe });
  for (const client of browserServer.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(message);
  }
}, 1_500);

// Telegram control for real trading (OFF by default; only the authorized chat).
trader.setNotifier((text) => void sendTelegram(text));
startTelegram({
  on: () => trader.setEnabled(true),
  off: () => trader.setEnabled(false),
  setStrategy: (id) => trader.setStrategy(id),
  setDivisor: (n) => trader.setDivisor(n),
  status: () => trader.status()
});

// Mirror a fixed wallet 24/7 (no browser needed): subscribe its trades on boot.
if (TRADE_WALLET && walletFeed.enabled) {
  walletFeed.watchAccount(TRADE_WALLET);
  console.log(`[trade] wallet copié en continu: ${TRADE_WALLET}`);
}

server.listen(PORT, () => {
  console.log(`pump.fun live is running at http://localhost:${PORT}`);
});

function shutdown(): void {
  source.stop();
  browserServer.close();
  server.close(() => process.exit(0));
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
