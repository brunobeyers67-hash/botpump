const MAX_TRADES = 300;
const trades = [];
let currentWallet = null;
let socket = null;

const statusEl = document.querySelector("#status");
const statusDot = document.querySelector("#status-dot");
const count = document.querySelector("#count");
const tbody = document.querySelector("#wtrades");
const empty = document.querySelector("#wempty");
const stats = document.querySelector("#wallet-stats");
const form = document.querySelector("#wallet-form");
const input = document.querySelector("#wallet-input");
const ttbody = document.querySelector("#ttrades");
const tempty = document.querySelector("#tempty");
const scannedEl = document.querySelector("#scanned-tokens");
const apiCount = document.querySelector("#api-count");
let apiEvents = 0; // total trade events received from the PumpPortal API
const simMeta = document.querySelector("#sim-meta");
const simRows = document.querySelector("#sim-rows");

// Buy-simulation strategies (paper trading). Each token the wallet buys runs ALL
// strategies in parallel; they exit on their OWN rules (not on the wallet's sell).
// entry: "now" (at the wallet's buy MC) | "dip"/"breakout" at epct% vs ref.
// exits: tp (take-profit %), sl (stop-loss %), trail (trailing stop % from peak),
//        be (arm breakeven after +%), timeSec (max hold then exit at market).
const STRATEGIES = [
  { id: "scalp12", name: "Scalp +12 / −8", entry: "now", tp: 12, sl: 8 },
  { id: "scalp20", name: "Scalp +20 / −12", entry: "now", tp: 20, sl: 12 },
  { id: "run60", name: "Laisser courir +60 / −20", entry: "now", tp: 60, sl: 20 },
  { id: "trail12", name: "Trailing serré 12%", entry: "now", trail: 12 },
  { id: "trail25", name: "Trailing large 25%", entry: "now", trail: 25 },
  { id: "be15t12", name: "Breakeven +15 → trail 12", entry: "now", be: 15, trail: 12 },
  { id: "dip10", name: "Dip −10 → +25 / −10", entry: "dip", epct: -10, tp: 25, sl: 10 },
  { id: "dip20", name: "Dip −20 → +45 / −15", entry: "dip", epct: -20, tp: 45, sl: 15 },
  { id: "dip15tr", name: "Dip −15 trailing 18", entry: "dip", epct: -15, trail: 18 },
  { id: "dip30", name: "Dip −30 moonshot +80 / −20", entry: "dip", epct: -30, tp: 80, sl: 20 },
  { id: "mom15", name: "Momentum +15 trailing 20", entry: "breakout", epct: 15, trail: 20 },
  { id: "mom25", name: "Momentum +25 → +50 / −15", entry: "breakout", epct: 25, tp: 50, sl: 15 },
  { id: "brk10", name: "Breakout +10 → +30 / −12", entry: "breakout", epct: 10, tp: 30, sl: 12 },
  { id: "flip60", name: "Flip 60s", entry: "now", timeSec: 60 },
  { id: "flip30", name: "Flip 30s", entry: "now", timeSec: 30 },
  { id: "pat5", name: "Patient 5min · +30 / −20", entry: "now", tp: 30, sl: 20, timeSec: 300 },
  { id: "moon", name: "Moonshot +150 / −25", entry: "now", tp: 150, sl: 25 },
  { id: "trailXL", name: "Trailing XL 35%", entry: "now", trail: 35 },
  { id: "hf", name: "Scalp HF +8 / −5", entry: "now", tp: 8, sl: 5 },
  { id: "dip7", name: "Dip −7 scalp +15 / −7", entry: "dip", epct: -7, tp: 15, sl: 7 },

  // 20 more, inspired by recurring patterns in public pump.fun bots:
  // laddered/partial take-profits (legs), armed trailing stops (trailArm),
  // moonbags (legs < 100% + a trailing remainder) and momentum/breakout entries.
  { id: "lad40_120", name: "Ladder +40/+120 (50/50)", entry: "now", legs: [{ tp: 40, frac: 0.5 }, { tp: 120, frac: 0.5 }], sl: 16 },
  { id: "lad25_40", name: "Ladder +25/+40 (50/50)", entry: "now", legs: [{ tp: 25, frac: 0.5 }, { tp: 40, frac: 0.5 }], sl: 12 },
  { id: "tide", name: "Tide Rider +80/+200/10×", entry: "now", legs: [{ tp: 80, frac: 1 / 3 }, { tp: 200, frac: 1 / 3 }, { tp: 900, frac: 1 / 3 }], sl: 20 },
  { id: "lad90_220", name: "Ladder +90/+220 (50/50)", entry: "now", legs: [{ tp: 90, frac: 0.5 }, { tp: 220, frac: 0.5 }], sl: 20 },
  { id: "moon75", name: "Moonbag 75% @+50, reste trail 40", entry: "now", legs: [{ tp: 50, frac: 0.75 }], trail: 40, trailArm: 50, sl: 15 },
  { id: "lad30_60_120", name: "3 paliers +30/+60/+120", entry: "now", legs: [{ tp: 30, frac: 1 / 3 }, { tp: 60, frac: 1 / 3 }, { tp: 120, frac: 1 / 3 }], sl: 15 },
  { id: "bank_run", name: "Bank 50% @+20 puis trail 25", entry: "now", legs: [{ tp: 20, frac: 0.5 }], trail: 25, sl: 10 },
  { id: "dbl_moon", name: "50% @+100, 25% @+300, reste trail 50", entry: "now", legs: [{ tp: 100, frac: 0.5 }, { tp: 300, frac: 0.25 }], trail: 50, trailArm: 100, sl: 20 },
  { id: "armtr20", name: "Trailing armé +20 / 15%", entry: "now", trailArm: 20, trail: 15, sl: 12 },
  { id: "armtr30", name: "Trailing armé +30 / 20%", entry: "now", trailArm: 30, trail: 20, sl: 15 },
  { id: "armtr50", name: "Trailing armé +50 / 25%", entry: "now", trailArm: 50, trail: 25, sl: 15 },
  { id: "brk20lad", name: "Breakout +20 → ladder +50/+150", entry: "breakout", epct: 20, legs: [{ tp: 50, frac: 0.5 }, { tp: 150, frac: 0.5 }], sl: 20 },
  { id: "brk30tr", name: "Breakout +30 trailing armé 20", entry: "breakout", epct: 30, trailArm: 40, trail: 20, sl: 15 },
  { id: "brk8sc", name: "Breakout +8 scalp +15/−8", entry: "breakout", epct: 8, tp: 15, sl: 8 },
  { id: "brk50moon", name: "Breakout +50 moonshot +200", entry: "breakout", epct: 50, tp: 200, sl: 25, trail: 40, trailArm: 80 },
  { id: "dip10lad", name: "Dip −10 → ladder +30/+80", entry: "dip", epct: -10, legs: [{ tp: 30, frac: 0.5 }, { tp: 80, frac: 0.5 }], sl: 12 },
  { id: "dip20moon", name: "Dip −20 → moonbag 70% @+50", entry: "dip", epct: -20, legs: [{ tp: 50, frac: 0.7 }], trail: 35, trailArm: 50 },
  { id: "be15lad", name: "Breakeven +15 + ladder +40/+100", entry: "now", be: 15, legs: [{ tp: 40, frac: 0.5 }, { tp: 100, frac: 0.5 }] },
  { id: "sc_be_run", name: "Scalp 50% @+15, breakeven, trail 18", entry: "now", legs: [{ tp: 15, frac: 0.5 }], be: 15, trail: 18, sl: 8 },
  { id: "safe10_25", name: "Prudent +10/+25 (50/50), SL −7", entry: "now", legs: [{ tp: 10, frac: 0.5 }, { tp: 25, frac: 0.5 }], sl: 7 }
];
// Normalize: a plain take-profit becomes a single 100% leg; otherwise legs = [].
for (const s of STRATEGIES) s.legs = s.legs ?? (s.tp != null ? [{ tp: s.tp, frac: 1 }] : []);
const sims = new Map();

// Realistic friction applied to every simulated trade (entry + exit slippage +
// fees). Subtracted from each trade's P&L so the estimates aren't over-optimistic.
const SIM_COST_PCT = 8;

// Closed simulations are recorded server-side (SQLite). The server sends the
// history on connect ({type:"simHistory"}); we persist new ones via {t:"simRecord"}.
let simHistory = [];

const MAX_TOKEN_TRADES = 400;
const tokenTrades = [];
const scannedTokens = new Set(); // mints the wallet currently holds (buy→add, sell→remove)
let solUsd = 0; // SOL/USD from the server's MC ticks, to convert marketCapSol to USD

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const wallet = input.value.trim();
  if (wallet.length < 32) {
    empty.hidden = false;
    empty.textContent = "Adresse de wallet invalide (trop courte).";
    return;
  }
  currentWallet = wallet;
  trades.length = 0;
  tbody.replaceChildren();
  stats.replaceChildren();
  tokenTrades.length = 0;
  ttbody.replaceChildren();
  scannedTokens.clear();
  updateScanned();
  sims.clear(); // live per-token state resets; the recorded grid totals persist
  renderMeta();
  tempty.hidden = false;
  empty.hidden = false;
  empty.textContent = "Scan en cours… en attente de trades.";
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ t: "watchWallet", wallet }));
  }
});

// Token links open the token's Padre trade page.
const padreLink = (mint) =>
  `<a class="ca-link" href="https://trade.padre.gg/trade/solana/${encodeURIComponent(mint)}" target="_blank" rel="noreferrer" title="Trader sur Padre">${escapeHtml(shortKey(mint))} ↗</a>`;

simMeta.addEventListener("click", (event) => {
  if (!event.target.closest("#sim-reset")) return;
  simHistory = [];
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "simReset" }));
  renderGrid();
});

function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/ws`);

  socket.addEventListener("open", () => {
    setConnection(true);
    if (currentWallet) socket.send(JSON.stringify({ t: "watchWallet", wallet: currentWallet }));
  });
  socket.addEventListener("close", () => {
    setConnection(false);
    setTimeout(connect, 1_500);
  });
  socket.addEventListener("error", () => socket.close());
  socket.addEventListener("message", ({ data }) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.type === "walletTrade" || msg.type === "tokenTrade") {
      apiEvents++;
      apiCount.textContent = `${apiEvents.toLocaleString()} events API`;
    }
    if (msg.type === "walletHistory") {
      if (msg.wallet === currentWallet) setTrades(msg.events);
    } else if (msg.type === "walletTrade") {
      if (msg.event.traderPublicKey === currentWallet) {
        addTrade(msg.event);
        // Buy => start the strategies on this token. Sells are ignored: each
        // strategy exits on its own rules (the server keeps feeding the token).
        if (msg.event.txType === "buy") { scannedTokens.add(msg.event.mint); startSim(msg.event.mint, msg.event.marketCapSol); }
        updateScanned();
      }
    } else if (msg.type === "tokenTrade") {
      addTokenTrade(msg.event);
      updateSim(msg.event.mint, msg.event.marketCapSol, msg.event.timestamp);
    } else if (msg.type === "tokenTrackEnd") {
      scannedTokens.delete(msg.mint);
      updateScanned();
      endSim(msg.mint);
    } else if (msg.type === "mc") {
      if (msg.solUsd) solUsd = msg.solUsd;
    } else if (msg.type === "simHistory") {
      simHistory = Array.isArray(msg.trades) ? msg.trades : [];
      renderGrid();
    } else if (msg.type === "walletError") {
      empty.hidden = false;
      empty.textContent = "⚠️ " + msg.message;
    }
    // All other messages (feed creations, MC ticks) are ignored on this page.
  });
}

function setConnection(connected) {
  statusEl.textContent = connected ? "Live" : "Reconnecting";
  statusDot.classList.toggle("offline", !connected);
}

function setTrades(list) {
  trades.length = 0;
  for (const trade of list) trades.push(trade);
  if (trades.length > MAX_TRADES) trades.length = MAX_TRADES;
  tbody.replaceChildren(...trades.map(tradeRow));
  afterRender();
}

function addTrade(event) {
  trades.unshift(event);
  if (trades.length > MAX_TRADES) trades.length = MAX_TRADES;
  tbody.prepend(tradeRow(event));
  afterRender();
}

function afterRender() {
  empty.hidden = trades.length > 0;
  if (!trades.length) empty.textContent = "Scan en cours… en attente de trades.";
  count.textContent = `${trades.length} trade${trades.length === 1 ? "" : "s"}`;
  updateStats();
}

function tradeRow(event) {
  const row = document.createElement("tr");
  const type = event.txType === "buy" ? "Buy" : "Sell";
  row.innerHTML = `
    <td><span class="badge trade ${event.txType || ""}">${type}</span></td>
    <td>
      ${padreLink(event.mint)}
      ${event.pool ? `<span class="pool">${escapeHtml(event.pool)}</span>` : ""}
    </td>
    <td class="num">${formatAmount(event.solAmount)}</td>
    <td class="num">${formatAmount(event.tokenAmount)}</td>
    <td class="num">${mcText(event.marketCapSol)}</td>
    <td title="${new Date(event.timestamp).toLocaleString()}">${relativeTime(event.timestamp)}</td>`;
  return row;
}

// --- Token follow-through (on-chain trades of tokens the wallet holds) ---

function addTokenTrade(event) {
  tokenTrades.unshift(event);
  if (tokenTrades.length > MAX_TOKEN_TRADES) tokenTrades.length = MAX_TOKEN_TRADES;
  ttbody.prepend(tokenTradeRow(event));
  tempty.hidden = true;
}

function tokenTradeRow(event) {
  const row = document.createElement("tr");
  const type = event.txType === "buy" ? "Buy" : "Sell";
  row.innerHTML = `
    <td><span class="badge trade ${event.txType || ""}">${type}</span></td>
    <td>${padreLink(event.mint)}</td>
    <td>${event.traderPublicKey ? `<span class="mono">${escapeHtml(shortKey(event.traderPublicKey))}</span>` : "—"}</td>
    <td class="num">${formatAmount(event.solAmount)}</td>
    <td class="num">${formatAmount(event.tokenAmount)}</td>
    <td class="num">${mcText(event.marketCapSol)}</td>
    <td title="${new Date(event.timestamp).toLocaleString()}">${relativeTime(event.timestamp)}</td>`;
  return row;
}

function updateScanned() {
  if (!scannedTokens.size) { scannedEl.replaceChildren(); return; }
  scannedEl.innerHTML = [...scannedTokens]
    .map((mint) => `<span class="chip net">${escapeHtml(shortKey(mint))}</span>`)
    .join("");
}

// --- Buy-simulation engine (paper trading, 20 strategies in parallel) ---

function startSim(mint, buyMc) {
  const strats = {};
  for (const s of STRATEGIES) {
    strats[s.id] = { status: "waiting", entryMc: null, peak: null, entryTs: 0, beHit: false, remaining: 1, realized: 0, legFilled: [] };
  }
  sims.set(mint, { mint, refMc: buyMc ?? null, currentMc: buyMc ?? null, strats });
  renderGrid();
}

// Close the remaining position of a strategy at `price` and record the total
// realized P&L (weighted across any partial take-profit legs already hit).
function finalizeSim(mint, s, st, price, reason) {
  st.realized += st.remaining * ((price / st.entryMc - 1) * 100);
  st.remaining = 0;
  st.status = "closed";
  recordResult(s.id, { mint, entryMc: st.entryMc, exitMc: price, pnlPct: st.realized, reason });
}

function updateSim(mint, mc, ts) {
  const sim = sims.get(mint);
  if (!sim || mc == null) return;
  if (sim.refMc == null) sim.refMc = mc; // fallback when the buy MC was unknown
  sim.currentMc = mc;
  const now = ts || Date.now();

  for (const s of STRATEGIES) {
    const st = sim.strats[s.id];
    if (st.status === "closed") continue;

    if (st.status === "waiting") {
      let enter = s.entry === "now";
      if (s.entry === "dip") enter = mc <= sim.refMc * (1 + s.epct / 100);
      else if (s.entry === "breakout") enter = mc >= sim.refMc * (1 + s.epct / 100);
      if (!enter) continue;
      st.status = "open";
      st.entryMc = s.entry === "now" ? sim.refMc : mc; // "now" enters at the wallet's buy MC
      st.peak = mc;
      st.entryTs = now;
      st.legFilled = s.legs.map(() => false);
      continue; // don't evaluate exits on the entry tick
    }

    // open position
    st.peak = Math.max(st.peak, mc);
    const chg = (mc / st.entryMc - 1) * 100;
    const peakChg = (st.peak / st.entryMc - 1) * 100;
    if (s.be != null && !st.beHit && peakChg >= s.be) st.beHit = true;

    // 1) Hard stop-loss dumps everything.
    if (s.sl != null && chg <= -s.sl) { finalizeSim(mint, s, st, mc, "sl"); continue; }

    // 2) Partial take-profit legs (sell a fraction at each target).
    for (let i = 0; i < s.legs.length; i++) {
      if (!st.legFilled[i] && chg >= s.legs[i].tp - 1e-9) {
        st.realized += s.legs[i].frac * s.legs[i].tp;
        st.remaining -= s.legs[i].frac;
        st.legFilled[i] = true;
      }
    }
    if (st.remaining <= 1e-9) {
      st.remaining = 0; st.status = "closed";
      recordResult(s.id, { mint, entryMc: st.entryMc, exitMc: st.entryMc * (1 + chg / 100), pnlPct: st.realized, reason: s.legs.length > 1 ? "ladder" : "tp" });
      continue;
    }

    // 3) Exits on the remaining position: breakeven, trailing, time.
    if (st.beHit && mc <= st.entryMc) { finalizeSim(mint, s, st, st.entryMc, "be"); continue; }
    if (s.trail != null && (s.trailArm == null || peakChg >= s.trailArm) && mc <= st.peak * (1 - s.trail / 100)) { finalizeSim(mint, s, st, mc, "trail"); continue; }
    if (s.timeSec != null && now - st.entryTs >= s.timeSec * 1000) { finalizeSim(mint, s, st, mc, "time"); continue; }
  }
}

// Tracking window ended server-side: force-close any still-open positions.
function endSim(mint) {
  const sim = sims.get(mint);
  if (!sim) return;
  for (const s of STRATEGIES) {
    const st = sim.strats[s.id];
    if (st.status === "open") finalizeSim(mint, s, st, sim.currentMc, "end");
  }
  sims.delete(mint);
  renderGrid();
}

function recordResult(combo, rec) {
  // Apply realistic trading friction (entry + exit) to the result.
  const trade = { combo, ...rec, pnlPct: rec.pnlPct - SIM_COST_PCT, closedAt: Date.now() };
  simHistory.push(trade);
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "simRecord", trade }));
  renderGrid();
}

const signedPct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(Math.abs(v) >= 10 ? 0 : 1)}%`;
const pnlCls = (v) => (v >= 0 ? "pos" : "neg");

const REASON_LABELS = {
  tp: ["TP atteint", "tp"], ladder: ["Ladder complet", "tp"], sl: ["Stop-loss", "sell"],
  trail: ["Trailing stop", "tp"], time: ["Temps écoulé", "sell"], be: ["Breakeven", "sell"], end: ["Fin fenêtre", "sell"]
};
const stratName = (id) => STRATEGIES.find((s) => s.id === id)?.name ?? id;

// Aggregate the persisted results per strategy and render the metrics table.
let bestCombo = null;
function renderGrid() {
  const agg = {};
  for (const t of simHistory) {
    const a = (agg[t.combo] ??= { n: 0, wins: 0, sum: 0, best: -Infinity, worst: Infinity });
    a.n++; if (t.pnlPct >= 0) a.wins++; a.sum += t.pnlPct;
    a.best = Math.max(a.best, t.pnlPct); a.worst = Math.min(a.worst, t.pnlPct);
  }
  bestCombo = null;
  for (const key in agg) if (agg[key].n && (!bestCombo || agg[key].sum > agg[bestCombo].sum)) bestCombo = key;

  // Live positions (open/waiting) per strategy across all tracked tokens.
  const live = {};
  for (const [, sim] of sims) {
    for (const id in sim.strats) {
      const s = sim.strats[id].status;
      if (s === "open" || s === "waiting") live[id] = (live[id] || 0) + 1;
    }
  }

  simRows.innerHTML = STRATEGIES.map((strat) => {
    const key = strat.id;
    const a = agg[key];
    const liveN = live[key] || 0;
    const name = escapeHtml(strat.name);
    if ((!a || !a.n) && !liveN) {
      return `<tr class="combo-row empty"><td>${name}</td><td class="num">0</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td></td></tr>`;
    }
    const isBest = key === bestCombo ? " best" : "";
    const liveTag = liveN ? ` <small>+${liveN} live</small>` : "";
    if (!a || !a.n) {
      return `<tr class="combo-row${isBest}" data-combo="${key}"><td>${name}</td><td class="num">0${liveTag}</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num caret">▸</td></tr>`;
    }
    const wr = (a.wins / a.n) * 100;
    return `<tr class="combo-row${isBest}" data-combo="${key}">
      <td>${name}</td>
      <td class="num">${a.n}${liveTag}</td>
      <td class="num">${wr.toFixed(0)}% <small>${a.wins}/${a.n - a.wins}</small></td>
      <td class="num"><b class="${pnlCls(a.sum)}">${signedPct(a.sum)}</b></td>
      <td class="num ${pnlCls(a.sum / a.n)}">${signedPct(a.sum / a.n)}</td>
      <td class="num pos">${signedPct(a.best)}</td>
      <td class="num neg">${signedPct(a.worst)}</td>
      <td class="num caret">▸</td>
    </tr>`;
  }).join("");
  renderMeta();
}

// Expand/collapse a strategy row to show every individual simulated trade.
simRows.addEventListener("click", (event) => {
  const row = event.target.closest(".combo-row[data-combo]");
  if (!row) return;
  const combo = row.dataset.combo;
  const next = row.nextElementSibling;
  if (next && next.classList.contains("combo-detail")) { next.remove(); row.classList.remove("expanded"); return; }
  simRows.querySelectorAll(".combo-detail").forEach((d) => d.remove());
  simRows.querySelectorAll(".combo-row.expanded").forEach((r) => r.classList.remove("expanded"));
  row.classList.add("expanded");

  const rowsHtml = [];
  // Live positions for this strategy (one line per token currently tracked).
  for (const [mint, sim] of sims) {
    const st = sim.strats[combo];
    if (!st) continue;
    if (st.status === "open") {
      // Blended P&L: realized from filled legs + unrealized on the remaining size.
      const pnl = st.realized + st.remaining * ((sim.currentMc / st.entryMc - 1) * 100) - SIM_COST_PCT;
      const partial = st.remaining < 1 ? ` <small>${Math.round(st.remaining * 100)}% restant</small>` : "";
      rowsHtml.push(`<tr><td>${padreLink(mint)}</td><td><span class="status status-open">En position${partial}</span></td><td class="num">${mcText(st.entryMc)}</td><td class="num">${mcText(sim.currentMc)}</td><td class="num ${pnlCls(pnl)}">${signedPct(pnl)}</td><td>en cours</td></tr>`);
    } else if (st.status === "waiting") {
      rowsHtml.push(`<tr><td>${padreLink(mint)}</td><td><span class="status status-wait">En attente d'entrée</span></td><td class="num">—</td><td class="num">${mcText(sim.currentMc)}</td><td class="num">—</td><td>en cours</td></tr>`);
    }
  }
  // Closed trades (persisted), newest first.
  for (const t of simHistory.filter((t) => t.combo === combo).reverse()) {
    const [label, cls] = REASON_LABELS[t.reason] ?? [t.reason, "sell"];
    rowsHtml.push(`<tr><td>${padreLink(t.mint)}</td><td><span class="tag ${cls}">${label}</span></td><td class="num">${mcText(t.entryMc)}</td><td class="num">${mcText(t.exitMc)}</td><td class="num ${pnlCls(t.pnlPct)}">${signedPct(t.pnlPct)}</td><td title="${new Date(t.closedAt).toLocaleString()}">${relativeTime(t.closedAt)}</td></tr>`);
  }

  const detail = document.createElement("tr");
  detail.className = "combo-detail";
  detail.innerHTML = `<td colspan="8">
    <table class="detail-trades">
      <thead><tr><th>Token</th><th>Issue</th><th class="num">Entrée</th><th class="num">Sortie / actuel</th><th class="num">P&amp;L</th><th>Quand</th></tr></thead>
      <tbody>${rowsHtml.join("") || '<tr><td colspan="6" class="cell-empty">Aucun token pour cette stratégie</td></tr>'}</tbody>
    </table>
  </td>`;
  row.after(detail);
});

function renderMeta() {
  const n = simHistory.length;
  const sum = simHistory.reduce((s, t) => s + t.pnlPct, 0);
  const wins = simHistory.filter((t) => t.pnlPct >= 0).length;
  simMeta.innerHTML =
    `<span class="chip">${sims.size} token(s) suivi(s)</span>` +
    `<span class="chip">${n} trades simulés</span>` +
    `<span class="chip">Réussite ${n ? ((wins / n) * 100).toFixed(0) : 0}%</span>` +
    `<span class="chip">P&L cumulé <b class="${sum >= 0 ? "pos" : "neg"}">${sum >= 0 ? "+" : ""}${sum.toFixed(0)}%</b></span>` +
    `<span class="chip">Meilleure stratégie <b>${escapeHtml(bestCombo ? stratName(bestCombo) : "—")}</b></span>` +
    `<a href="/export/simulations.csv" class="sim-reset" download>⬇ Export simulations</a>` +
    `<a href="/export/trades.csv" class="sim-reset" download>⬇ Export trades</a>` +
    `<button type="button" id="sim-reset" class="sim-reset">Réinitialiser</button>`;
}

function updateStats() {
  if (!trades.length) { stats.replaceChildren(); return; }
  const buys = trades.filter((trade) => trade.txType === "buy");
  const sells = trades.filter((trade) => trade.txType === "sell");
  const buyVol = buys.reduce((sum, trade) => sum + (trade.solAmount || 0), 0);
  const sellVol = sells.reduce((sum, trade) => sum + (trade.solAmount || 0), 0);
  stats.innerHTML = [
    `<span class="chip buy">${buys.length} buys · ${formatAmount(buyVol)} SOL</span>`,
    `<span class="chip sell">${sells.length} sells · ${formatAmount(sellVol)} SOL</span>`,
    `<span class="chip net">Net ${formatAmount(buyVol - sellVol)} SOL</span>`
  ].join("");
}

// MC comes from PumpPortal in SOL (marketCapSol). pump.fun's USD market cap is
// simply that × the current SOL price: MC_USD = marketCapSol × SOL/USD.
// Falls back to SOL while the SOL price hasn't loaded yet.
function mcText(mc) {
  if (mc == null) return "—";
  if (solUsd <= 0) return `${mc >= 1000 ? (mc / 1000).toFixed(1) + "K" : mc.toFixed(1)} SOL`;
  const usd = mc * solUsd;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(2)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}
function shortKey(value) { return value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value; }
function formatAmount(value) { return typeof value === "number" ? value.toLocaleString(undefined, { maximumFractionDigits: 4 }) : "—"; }
function relativeTime(timestamp) {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  return seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : `${Math.floor(seconds / 3600)}h ago`;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
}

renderGrid();
connect();
setInterval(() => { if (trades.length) count.textContent = `${trades.length} trade${trades.length === 1 ? "" : "s"}`; }, 15_000);

// Auto-start the scan if a (default) wallet is pre-filled.
if (input.value.trim().length >= 32) form.requestSubmit();
