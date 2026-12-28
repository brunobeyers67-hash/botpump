import { STRATEGIES, strategyById, openPosition, stepPosition, type Position, type Strategy } from "./strategies.js";

// Real-money trade executor via PumpPortal Lightning. Mirrors the tracked
// wallet's BUYS (fixed size) and exits per the selected strategy's rules.
// OFF by default — only turned on from Telegram. Small fixed size for safety.
const TRADE_URL = "https://pumpportal.fun/api/trade";
const TRADE_SOL = Number(process.env.TRADE_SOL ?? 0.1); // SOL per position
const MAX_POSITIONS = Number(process.env.TRADE_MAX_POSITIONS ?? 5);
const SLIPPAGE = Number(process.env.TRADE_SLIPPAGE ?? 15);
const PRIORITY_FEE = Number(process.env.TRADE_PRIORITY_FEE ?? 0.00005);

let enabled = false;
let strategyId = process.env.TRADE_STRATEGY ?? "flip30";
let notify: (text: string) => void = () => {};

const positions = new Map<string, Position>();

export function setNotifier(fn: (text: string) => void): void { notify = fn; }
export function isEnabled(): boolean { return enabled; }
export function setEnabled(on: boolean): void {
  enabled = on;
  notify(on ? `🟢 Trading réel ACTIVÉ · stratégie: ${currentName()} · ${TRADE_SOL} SOL/trade` : "🔴 Trading réel DÉSACTIVÉ (positions ouvertes gérées jusqu'à leur sortie).");
}
export function setStrategy(id: string): boolean {
  const s = strategyById(id) ?? STRATEGIES.find((x) => x.name.toLowerCase() === id.toLowerCase());
  if (!s) return false;
  strategyId = s.id;
  notify(`⚙️ Stratégie des trades réels: ${s.name}`);
  return true;
}
function currentStrategy(): Strategy { return strategyById(strategyId) ?? STRATEGIES[0]; }
function currentName(): string { return currentStrategy().name; }

export function status(): string {
  const lines = [
    `État: ${enabled ? "🟢 ON" : "🔴 OFF"}`,
    `Stratégie: ${currentName()}`,
    `Taille: ${TRADE_SOL} SOL/trade · max ${MAX_POSITIONS} positions`,
    `Positions ouvertes: ${positions.size}`
  ];
  return lines.join("\n");
}

async function pumpTrade(body: Record<string, unknown>): Promise<{ signature?: string; error?: string }> {
  const key = process.env.PUMPPORTAL_API_KEY;
  if (!key) return { error: "PUMPPORTAL_API_KEY manquante" };
  try {
    const res = await fetch(`${TRADE_URL}?api-key=${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const json = (await res.json()) as { signature?: string; errors?: unknown };
    if (json.signature) return { signature: json.signature };
    return { error: JSON.stringify(json.errors ?? json) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

// The wallet bought `mint` at `refMc` (SOL market cap). Mirror with a real buy.
export async function onWalletBuy(mint: string, refMc: number | undefined): Promise<void> {
  if (!enabled || positions.has(mint) || refMc == null) return;
  if (positions.size >= MAX_POSITIONS) { notify(`⚠️ Max positions (${MAX_POSITIONS}) atteint — achat de ${short(mint)} ignoré.`); return; }
  // Reserve the slot immediately to avoid double-buys from rapid events.
  positions.set(mint, openPosition(currentStrategy(), refMc, Date.now()));
  const r = await pumpTrade({ action: "buy", mint, amount: TRADE_SOL, denominatedInSol: "true", slippage: SLIPPAGE, priorityFee: PRIORITY_FEE, pool: "auto" });
  if (r.error) {
    positions.delete(mint);
    notify(`❌ Achat ${short(mint)} échoué: ${r.error}`);
    return;
  }
  notify(`🟩 ACHAT ${TRADE_SOL} SOL · ${short(mint)} · ${currentName()}\nhttps://solscan.io/tx/${r.signature}`);
}

// New price for a held token: evaluate exits and sell if triggered.
export async function onPrice(mint: string, mc: number, now: number): Promise<void> {
  const pos = positions.get(mint);
  if (!pos || mc == null) return;
  const action = stepPosition(pos, mc, now);
  if (!action) return;
  if (action.closed) positions.delete(mint);
  await executeSell(mint, action.sellPct, action.reason, (mc / pos.entryMc - 1) * 100);
}

// Server tracking window ended: force-close any open real position.
export async function onTrackEnd(mint: string): Promise<void> {
  const pos = positions.get(mint);
  if (!pos) return;
  positions.delete(mint);
  await executeSell(mint, 100, "fin fenêtre", 0);
}

async function executeSell(mint: string, pct: number, reason: string, pnlPct: number): Promise<void> {
  const r = await pumpTrade({ action: "sell", mint, amount: `${Math.min(100, Math.round(pct))}%`, denominatedInSol: "false", slippage: SLIPPAGE, priorityFee: PRIORITY_FEE, pool: "auto" });
  if (r.error) { notify(`❌ Vente ${short(mint)} (${reason}) échouée: ${r.error}`); return; }
  notify(`🟥 VENTE ${Math.round(pct)}% · ${short(mint)} · ${reason} · ~${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%\nhttps://solscan.io/tx/${r.signature}`);
}

function short(mint: string): string { return `${mint.slice(0, 4)}…${mint.slice(-4)}`; }
