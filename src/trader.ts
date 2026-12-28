import { STRATEGIES, strategyById, openPosition, stepPosition, type Position, type Strategy } from "./strategies.js";

// Real-money trade executor via PumpPortal Lightning. Mirrors the tracked
// wallet's BUYS (fixed size) and exits per the selected strategy's rules.
// OFF by default — only turned on from Telegram. Small fixed size for safety.
const TRADE_URL = "https://pumpportal.fun/api/trade";
const MAX_POSITIONS = Number(process.env.TRADE_MAX_POSITIONS ?? 5);
const MAX_SOL = Number(process.env.TRADE_MAX_SOL ?? 0); // optional hard cap per trade (0 = none)
const SLIPPAGE = Number(process.env.TRADE_SLIPPAGE ?? 50); // % — memecoins move fast
const PRIORITY_FEE = Number(process.env.TRADE_PRIORITY_FEE ?? 0.0005); // faster landing = less drift

let enabled = false;
let strategyId = process.env.TRADE_STRATEGY ?? "flip30";
// Position size = the wallet's buy amount divided by this (configurable via Telegram).
let divisor = Number(process.env.TRADE_DIVISOR ?? 15);
let notify: (text: string) => void = () => {};

// Independent positions: each wallet BUY opens its own position (even on the
// same mint), managed by the strategy and sold on its own. Since PumpPortal
// sells by % of the bot wallet's balance, each position carries its estimated
// token amount so we can sell its share of the total holdings.
interface Rec {
  mint: string;
  pos: Position;
  tokensBought: number; // estimated tokens this buy received
  pool: string;
}
const positions: Rec[] = [];
const seenBuys = new Set<string>(); // dedupe duplicate buy deliveries (account+token subs)

const mintTokensHeld = (mint: string) =>
  positions.filter((r) => r.mint === mint).reduce((sum, r) => sum + r.pos.remaining * r.tokensBought, 0);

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
    `Positions ouvertes: ${positions.length}`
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
const venueError = (e: string) => /6005|6004|migrat|bonding curve|ExceededSlippage|slippage|not found|no pool/i.test(e);

interface Attempt { pool: string; slippage: number; }

// Build retry attempts: mirror the wallet's pool first, fall back across venues,
// and ESCALATE slippage (memecoins can move more than the base tolerance between
// the quote and execution). Dedupes identical (pool, slippage) pairs.
function attempts(preferredPool: string | undefined): Attempt[] {
  const p = preferredPool || "auto";
  const list: Attempt[] = [
    { pool: p, slippage: SLIPPAGE },
    { pool: "auto", slippage: SLIPPAGE },
    { pool: p, slippage: Math.min(99, SLIPPAGE * 2) },
    { pool: "auto", slippage: Math.min(99, SLIPPAGE * 2) },
    { pool: "pump-amm", slippage: Math.min(99, SLIPPAGE * 2) },
    { pool: "raydium", slippage: Math.min(99, SLIPPAGE * 2) }
  ];
  const seen = new Set<string>();
  return list.filter((a) => { const k = `${a.pool}:${a.slippage}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

async function tradeWithFallback(base: Record<string, unknown>, tries: Attempt[]): Promise<{ signature?: string; error?: string; pool?: string }> {
  let last: { signature?: string; error?: string } = { error: "aucun essai" };
  for (const a of tries) {
    last = await pumpTrade({ ...base, pool: a.pool, slippage: a.slippage, priorityFee: PRIORITY_FEE });
    if (!last.error) return { ...last, pool: a.pool };
    if (!venueError(last.error)) return last; // genuine error (funds, etc.): stop retrying
  }
  return last;
}

// Each wallet BUY opens its OWN position (sized by that buy), even on a token we
// already hold. `sig` dedupes duplicate deliveries of the same trade.
export async function onWalletBuy(mint: string, refMc: number | undefined, walletSol: number | undefined, pool?: string, sig?: string): Promise<void> {
  if (!enabled || refMc == null || !(walletSol && walletSol > 0)) return;
  if (sig) { if (seenBuys.has(sig)) return; seenBuys.add(sig); if (seenBuys.size > 5000) seenBuys.clear(); }
  if (positions.length >= MAX_POSITIONS) { notify(`⚠️ Max positions (${MAX_POSITIONS}) atteint — achat de ${short(mint)} ignoré.`); return; }

  let amount = walletSol / divisor;
  if (MAX_SOL > 0) amount = Math.min(amount, MAX_SOL);
  amount = Math.max(0.000001, Math.round(amount * 1e6) / 1e6); // round, tiny floor

  const r = await tradeWithFallback(
    { action: "buy", mint, amount, denominatedInSol: "true" },
    attempts(pool)
  );
  if (r.error) { notify(`❌ Achat ${short(mint)} échoué: ${r.error}`); return; }

  // Estimate tokens received: tokens = SOL / priceInSol, price = marketCapSol / 1e9 supply.
  const tokensBought = (amount * 1_000_000_000) / refMc;
  positions.push({ mint, pos: openPosition(currentStrategy(), refMc, Date.now()), tokensBought, pool: r.pool ?? "auto" });
  notify(`🟩 ACHAT ${amount} SOL (wallet ${walletSol.toFixed(3)} ÷ ${divisor}) · ${short(mint)} · ${r.pool} · ${currentName()} · position #${positions.length}\nhttps://solscan.io/tx/${r.signature}`);
}

// New price for a held token: step every open position of this mint; each that
// exits sells its SHARE of the current holdings (its tokens / total held).
export async function onPrice(mint: string, mc: number, now: number): Promise<void> {
  if (mc == null) return;
  const recs = positions.filter((r) => r.mint === mint);
  if (!recs.length) return;
  for (const rec of recs) {
    const action = stepPosition(rec.pos, mc, now);
    if (!action) continue;
    const sold = action.sellFrac * rec.tokensBought;
    const held = mintTokensHeld(mint); // post-step (rec.remaining already reduced)
    const pct = sold + held > 0 ? (sold / (sold + held)) * 100 : 100;
    if (action.closed) positions.splice(positions.indexOf(rec), 1);
    await executeSell(mint, pct, action.reason, (mc / rec.pos.entryMc - 1) * 100, rec.pool);
  }
}

// Server tracking window ended: force-close every open position of this mint.
export async function onTrackEnd(mint: string): Promise<void> {
  const recs = positions.filter((r) => r.mint === mint);
  if (!recs.length) return;
  const pool = recs[0].pool;
  for (let i = positions.length - 1; i >= 0; i--) if (positions[i].mint === mint) positions.splice(i, 1);
  await executeSell(mint, 100, "fin fenêtre", 0, pool);
}

async function executeSell(mint: string, pct: number, reason: string, pnlPct: number, buyPool: string): Promise<void> {
  const amount = `${Math.max(1, Math.min(100, Math.round(pct)))}%`;
  const r = await tradeWithFallback(
    { action: "sell", mint, amount, denominatedInSol: "false" },
    attempts(buyPool)
  );
  if (r.error) { notify(`❌ Vente ${short(mint)} (${reason}) échouée: ${r.error}`); return; }
  notify(`🟥 VENTE ${amount} · ${short(mint)} · ${reason} · ~${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%\nhttps://solscan.io/tx/${r.signature}`);
}

function short(mint: string): string { return `${mint.slice(0, 4)}…${mint.slice(-4)}`; }
