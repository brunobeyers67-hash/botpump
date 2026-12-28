// Exit parameters for the strategies (mirror of public/wallet.js STRATEGIES,
// kept here so the real-trade executor can run the chosen strategy's EXIT rules
// server-side). Real trades always ENTER on the wallet's buy; only exits apply.
export interface Strategy {
  id: string;
  name: string;
  tp?: number;
  sl?: number;
  trail?: number;
  trailArm?: number;
  be?: number;
  timeSec?: number;
  legs: { tp: number; frac: number }[];
}

type RawStrategy = Omit<Strategy, "legs"> & { legs?: { tp: number; frac: number }[] };
const RAW: RawStrategy[] = [
  { id: "scalp12", name: "Scalp +12 / −8", tp: 12, sl: 8 },
  { id: "scalp20", name: "Scalp +20 / −12", tp: 20, sl: 12 },
  { id: "run60", name: "Laisser courir +60 / −20", tp: 60, sl: 20 },
  { id: "trail12", name: "Trailing serré 12%", trail: 12 },
  { id: "trail25", name: "Trailing large 25%", trail: 25 },
  { id: "be15t12", name: "Breakeven +15 → trail 12", be: 15, trail: 12 },
  { id: "dip10", name: "Dip −10 → +25 / −10", tp: 25, sl: 10 },
  { id: "dip20", name: "Dip −20 → +45 / −15", tp: 45, sl: 15 },
  { id: "dip15tr", name: "Dip −15 trailing 18", trail: 18 },
  { id: "dip30", name: "Dip −30 moonshot +80 / −20", tp: 80, sl: 20 },
  { id: "mom15", name: "Momentum +15 trailing 20", trail: 20 },
  { id: "mom25", name: "Momentum +25 → +50 / −15", tp: 50, sl: 15 },
  { id: "brk10", name: "Breakout +10 → +30 / −12", tp: 30, sl: 12 },
  { id: "flip60", name: "Flip 60s", timeSec: 60 },
  { id: "flip30", name: "Flip 30s", timeSec: 30 },
  { id: "pat5", name: "Patient 5min · +30 / −20", tp: 30, sl: 20, timeSec: 300 },
  { id: "moon", name: "Moonshot +150 / −25", tp: 150, sl: 25 },
  { id: "trailXL", name: "Trailing XL 35%", trail: 35 },
  { id: "hf", name: "Scalp HF +8 / −5", tp: 8, sl: 5 },
  { id: "dip7", name: "Dip −7 scalp +15 / −7", tp: 15, sl: 7 },
  { id: "lad40_120", name: "Ladder +40/+120 (50/50)", legs: [{ tp: 40, frac: 0.5 }, { tp: 120, frac: 0.5 }], sl: 16 },
  { id: "lad25_40", name: "Ladder +25/+40 (50/50)", legs: [{ tp: 25, frac: 0.5 }, { tp: 40, frac: 0.5 }], sl: 12 },
  { id: "tide", name: "Tide Rider +80/+200/10×", legs: [{ tp: 80, frac: 1 / 3 }, { tp: 200, frac: 1 / 3 }, { tp: 900, frac: 1 / 3 }], sl: 20 },
  { id: "lad90_220", name: "Ladder +90/+220 (50/50)", legs: [{ tp: 90, frac: 0.5 }, { tp: 220, frac: 0.5 }], sl: 20 },
  { id: "moon75", name: "Moonbag 75% @+50, reste trail 40", legs: [{ tp: 50, frac: 0.75 }], trail: 40, trailArm: 50, sl: 15 },
  { id: "lad30_60_120", name: "3 paliers +30/+60/+120", legs: [{ tp: 30, frac: 1 / 3 }, { tp: 60, frac: 1 / 3 }, { tp: 120, frac: 1 / 3 }], sl: 15 },
  { id: "bank_run", name: "Bank 50% @+20 puis trail 25", legs: [{ tp: 20, frac: 0.5 }], trail: 25, sl: 10 },
  { id: "dbl_moon", name: "50% @+100, 25% @+300, reste trail 50", legs: [{ tp: 100, frac: 0.5 }, { tp: 300, frac: 0.25 }], trail: 50, trailArm: 100, sl: 20 },
  { id: "armtr20", name: "Trailing armé +20 / 15%", trailArm: 20, trail: 15, sl: 12 },
  { id: "armtr30", name: "Trailing armé +30 / 20%", trailArm: 30, trail: 20, sl: 15 },
  { id: "armtr50", name: "Trailing armé +50 / 25%", trailArm: 50, trail: 25, sl: 15 },
  { id: "brk20lad", name: "Breakout +20 → ladder +50/+150", legs: [{ tp: 50, frac: 0.5 }, { tp: 150, frac: 0.5 }], sl: 20 },
  { id: "brk30tr", name: "Breakout +30 trailing armé 20", trailArm: 40, trail: 20, sl: 15 },
  { id: "brk8sc", name: "Breakout +8 scalp +15/−8", tp: 15, sl: 8 },
  { id: "brk50moon", name: "Breakout +50 moonshot +200", tp: 200, sl: 25, trail: 40, trailArm: 80 },
  { id: "dip10lad", name: "Dip −10 → ladder +30/+80", legs: [{ tp: 30, frac: 0.5 }, { tp: 80, frac: 0.5 }], sl: 12 },
  { id: "dip20moon", name: "Dip −20 → moonbag 70% @+50", legs: [{ tp: 50, frac: 0.7 }], trail: 35, trailArm: 50 },
  { id: "be15lad", name: "Breakeven +15 + ladder +40/+100", be: 15, legs: [{ tp: 40, frac: 0.5 }, { tp: 100, frac: 0.5 }] },
  { id: "sc_be_run", name: "Scalp 50% @+15, breakeven, trail 18", legs: [{ tp: 15, frac: 0.5 }], be: 15, trail: 18, sl: 8 },
  { id: "safe10_25", name: "Prudent +10/+25 (50/50), SL −7", legs: [{ tp: 10, frac: 0.5 }, { tp: 25, frac: 0.5 }], sl: 7 }
];

export const STRATEGIES: Strategy[] = RAW.map((s) => ({
  ...s,
  legs: s.legs ?? (s.tp != null ? [{ tp: s.tp, frac: 1 }] : [])
}));

export function strategyById(id: string): Strategy | undefined {
  return STRATEGIES.find((s) => s.id === id);
}

// Stateful position tracker for ONE real trade following a strategy's exits.
export interface Position {
  strategy: Strategy;
  entryMc: number;
  peak: number;
  entryTs: number;
  remaining: number; // fraction of the original position still held
  beHit: boolean;
  legFilled: boolean[];
}

export function openPosition(strategy: Strategy, entryMc: number, now: number): Position {
  return { strategy, entryMc, peak: entryMc, entryTs: now, remaining: 1, beHit: false, legFilled: strategy.legs.map(() => false) };
}

// Evaluate a price update. Returns how much of THIS position (fraction of its
// original size) to sell now + whether it is fully closed, or null. The caller
// converts the fraction to a % of the wallet's total holdings of the mint.
export function stepPosition(p: Position, mc: number, now: number): { sellFrac: number; closed: boolean; reason: string } | null {
  const s = p.strategy;
  p.peak = Math.max(p.peak, mc);
  const chg = (mc / p.entryMc - 1) * 100;
  const peakChg = (p.peak / p.entryMc - 1) * 100;
  if (s.be != null && !p.beHit && peakChg >= s.be) p.beHit = true;

  // Hard stop-loss dumps everything remaining.
  if (s.sl != null && chg <= -s.sl) { const f = p.remaining; p.remaining = 0; return { sellFrac: f, closed: true, reason: "sl" }; }

  // Partial take-profit legs.
  let soldFrac = 0;
  for (let i = 0; i < s.legs.length; i++) {
    if (!p.legFilled[i] && chg >= s.legs[i].tp - 1e-9) { soldFrac += s.legs[i].frac; p.legFilled[i] = true; }
  }
  if (soldFrac > 0) {
    p.remaining = Math.max(0, p.remaining - soldFrac);
    if (p.remaining <= 1e-9) { p.remaining = 0; return { sellFrac: soldFrac, closed: true, reason: s.legs.length > 1 ? "ladder" : "tp" }; }
    return { sellFrac: soldFrac, closed: false, reason: "tp-partiel" };
  }

  // Exits on the remaining position.
  if (p.beHit && mc <= p.entryMc) { const f = p.remaining; p.remaining = 0; return { sellFrac: f, closed: true, reason: "be" }; }
  if (s.trail != null && (s.trailArm == null || peakChg >= s.trailArm) && mc <= p.peak * (1 - s.trail / 100)) { const f = p.remaining; p.remaining = 0; return { sellFrac: f, closed: true, reason: "trail" }; }
  if (s.timeSec != null && now - p.entryTs >= s.timeSec * 1000) { const f = p.remaining; p.remaining = 0; return { sellFrac: f, closed: true, reason: "time" }; }
  return null;
}
