import { STRATEGIES, strategyById, openPosition, stepPosition, type Position, type Strategy } from "./strategies.js";

// Real-money trade executor via PumpPortal Lightning. Mirrors the tracked
// wallet's BUYS (fixed size) and exits per the selected strategy's rules.
// OFF by default — only turned on from Telegram. Small fixed size for safety.
const TRADE_URL = "https://pumpportal.fun/api/trade";
const MAX_POSITIONS = Number(process.env.TRADE_MAX_POSITIONS ?? 5);
const MAX_SOL = Number(process.env.TRADE_MAX_SOL ?? 0); // optional hard cap per trade (0 = none)
const SLIPPAGE = Number(process.env.TRADE_SLIPPAGE ?? 30); // % — memecoins move fast
const PRIORITY_FEE = Number(process.env.TRADE_PRIORITY_FEE ?? 0.00005);

let enabled = false;
let strategyId = process.env.TRADE_STRATEGY ?? "flip30";
// Position size = the wallet's buy amount divided by this (configurable via Telegram).
let divisor = Number(process.env.TRADE_DIVISOR ?? 15);
let notify: (text: string) => void = () => {};

const positions = new Map<string, Position>();

export function setNotifier(fn: (text: string) => void): void { notify = fn; }
export function isEnabled(): boolean { return enabled; }
export function setEnabled(on: boolean): void {
  enabled = on;
  notify(on ? `🟢 Trading réel ACTIVÉ · stratégie: ${currentName()} · taille = achat wallet ÷ ${divisor}` : "🔴 Trading réel DÉSACTIVÉ (positions ouvertes gérées jusqu'à leur sortie).");
}

export function setDivisor(n: number): boolean {
  if (!(n > 0) || !Number.isFinite(n)) return false;
  divisor = n;
  notify(`⚙️ Diviseur de mise: ÷${divisor} (taille = montant acheté par le wallet ÷ ${divisor})`);
  return true;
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
    `Mise: achat wallet ÷ ${divisor}${MAX_SOL > 0 ? ` (plafond ${MAX_SOL} SOL)` : ""} · max ${MAX_POSITIONS} positions`,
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

// Which pool a token is on changes at migration (bonding curve -> AMM/Raydium).
// We mirror the wallet's pool, and fall back across venues if a tx reverts
// because the curve migrated between the quote and our execution.
const dedupe = (a: string[]) => [...new Set(a)];
const venueError = (e: string) => /6005|6004|migrat|bonding curve|ExceededSlippage|not found|no pool/i.test(e);
const positionPool = new Map<string, string>(); // mint -> pool used at buy

async function tradeWithFallback(base: Record<string, unknown>, pools: string[]): Promise<{ signature?: string; error?: string; pool?: string }> {
  let last: { signature?: string; error?: string } = { error: "aucun pool" };
  for (const pool of pools) {
    last = await pumpTrade({ ...base, pool });
    if (!last.error) return { ...last, pool };
    if (!venueError(last.error)) return last; // genuine error (funds, etc.): stop retrying
  }
  return last;
}

// The wallet bought `mint` at `refMc`, spending `walletSol`, on `pool`.
// Mirror with a real buy sized at walletSol / divisor, on the same venue.
export async function onWalletBuy(mint: string, refMc: number | undefined, walletSol: number | undefined, pool?: string): Promise<void> {
  if (!enabled || refMc == null) return;

  // Already holding this token and the wallet buys it AGAIN (sell+rebuy or add):
  // re-arm the position instead of ignoring it — fresh entry reference and a
  // reset exit clock, so we keep following the wallet instead of exiting too early.
  const existing = positions.get(mint);
  if (existing) {
    existing.entryMc = refMc;
    existing.peak = refMc;
    existing.entryTs = Date.now();
    existing.beHit = false;
    existing.legFilled = existing.strategy.legs.map(() => false);
    notify(`🔁 ${short(mint)} ré-armé (le wallet a racheté) · ${currentName()}`);
    return;
  }

  if (!(walletSol && walletSol > 0)) return; // need the wallet's buy size to scale ours
  if (positions.size >= MAX_POSITIONS) { notify(`⚠️ Max positions (${MAX_POSITIONS}) atteint — achat de ${short(mint)} ignoré.`); return; }

  let amount = walletSol / divisor;
  if (MAX_SOL > 0) amount = Math.min(amount, MAX_SOL);
  amount = Math.max(0.000001, Math.round(amount * 1e6) / 1e6); // round, tiny floor

  // Reserve the slot immediately to avoid double-buys from rapid events.
  positions.set(mint, openPosition(currentStrategy(), refMc, Date.now()));
  const r = await tradeWithFallback(
    { action: "buy", mint, amount, denominatedInSol: "true", slippage: SLIPPAGE, priorityFee: PRIORITY_FEE },
    dedupe([pool || "auto", "auto", "pump-amm", "raydium"])
  );
  if (r.error) {
    positions.delete(mint);
    notify(`❌ Achat ${short(mint)} échoué: ${r.error}`);
    return;
  }
  positionPool.set(mint, r.pool ?? "auto");
  notify(`🟩 ACHAT ${amount} SOL (wallet ${walletSol.toFixed(3)} ÷ ${divisor}) · ${short(mint)} · ${r.pool} · ${currentName()}\nhttps://solscan.io/tx/${r.signature}`);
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
  const buyPool = positionPool.get(mint) ?? "auto";
  const r = await tradeWithFallback(
    { action: "sell", mint, amount: `${Math.min(100, Math.round(pct))}%`, denominatedInSol: "false", slippage: SLIPPAGE, priorityFee: PRIORITY_FEE },
    dedupe([buyPool, "auto", "pump-amm", "raydium"])
  );
  if (pct >= 100) positionPool.delete(mint);
  if (r.error) { notify(`❌ Vente ${short(mint)} (${reason}) échouée: ${r.error}`); return; }
  notify(`🟥 VENTE ${Math.round(pct)}% · ${short(mint)} · ${reason} · ~${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%\nhttps://solscan.io/tx/${r.signature}`);
}

function short(mint: string): string { return `${mint.slice(0, 4)}…${mint.slice(-4)}`; }
