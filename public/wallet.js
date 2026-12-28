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

// Buy-simulation grid (paper trading). For each token the wallet buys we run a
// grid of strategies: enter when the MC drops to one of ENTRIES (% vs the buy
// MC), take-profit at one of EXITS (% vs the entry). If the wallet sells first,
// the position closes at the current price. `sims` holds live per-token state.
const ENTRIES = [-2, -7, -10, -20];
const EXITS = [7, 10, 15, 20, 30, 50];
const comboKey = (entry, exit) => `${entry}_${exit}`;
const sims = new Map();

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
        // Buy => the server starts scanning this token's trades; sell => stops.
        if (msg.event.txType === "buy") { scannedTokens.add(msg.event.mint); startSim(msg.event.mint, msg.event.marketCapSol); }
        else if (msg.event.txType === "sell") { scannedTokens.delete(msg.event.mint); closeSim(msg.event.mint); }
        updateScanned();
      }
    } else if (msg.type === "tokenTrade") {
      addTokenTrade(msg.event);
      updateSim(msg.event.mint, msg.event.marketCapSol);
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

// --- Buy-simulation grid (paper trading) ---

function startSim(mint, buyMc) {
  // Reference = the wallet's actual buy MC (PumpPortal). Each (entry, exit) combo
  // starts "waiting"; falls back to the first observed trade if buy MC is missing.
  const combos = {};
  for (const e of ENTRIES) for (const x of EXITS) combos[comboKey(e, x)] = { status: "waiting", entryMc: null };
  sims.set(mint, { mint, refMc: buyMc ?? null, currentMc: buyMc ?? null, combos });
  renderGrid();
}

function updateSim(mint, mc) {
  const sim = sims.get(mint);
  if (!sim || mc == null) return;
  if (sim.refMc == null) sim.refMc = mc; // fallback when the buy MC was unknown
  sim.currentMc = mc;
  for (const e of ENTRIES) {
    const entryTarget = sim.refMc * (1 + e / 100);
    for (const x of EXITS) {
      const c = sim.combos[comboKey(e, x)];
      if (c.status === "waiting" && mc <= entryTarget) { c.status = "open"; c.entryMc = entryTarget; }
      if (c.status === "open" && mc >= c.entryMc * (1 + x / 100)) {
        c.status = "closed";
        // Take-profit hit => exactly +x% at the TP target.
        recordResult(comboKey(e, x), { mint: sim.mint, entryMc: c.entryMc, exitMc: c.entryMc * (1 + x / 100), pnlPct: x, reason: "tp" });
      }
    }
  }
}

function closeSim(mint) {
  const sim = sims.get(mint);
  if (!sim) return;
  // Wallet sold => we lose the price feed: close every open position at market.
  for (const [e, x] of ENTRIES.flatMap((e) => EXITS.map((x) => [e, x]))) {
    const c = sim.combos[comboKey(e, x)];
    if (c.status === "open") {
      recordResult(comboKey(e, x), { mint, entryMc: c.entryMc, exitMc: sim.currentMc, pnlPct: (sim.currentMc / c.entryMc - 1) * 100, reason: "sell" });
    }
  }
  sims.delete(mint);
  renderGrid();
}

function recordResult(combo, rec) {
  const trade = { combo, ...rec, closedAt: Date.now() };
  simHistory.push(trade);
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "simRecord", trade }));
  renderGrid();
}

const signedPct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(Math.abs(v) >= 10 ? 0 : 1)}%`;
const pnlCls = (v) => (v >= 0 ? "pos" : "neg");

// Aggregate the persisted results per combo and render the metrics table.
let bestCombo = null;
function renderGrid() {
  const agg = {};
  for (const t of simHistory) {
    const a = (agg[t.combo] ??= { n: 0, wins: 0, sum: 0, best: -Infinity, worst: Infinity });
    a.n++; if (t.pnlPct >= 0) a.wins++; a.sum += t.pnlPct;
    a.best = Math.max(a.best, t.pnlPct); a.worst = Math.min(a.worst, t.pnlPct);
  }
  bestCombo = null;
  for (const key in agg) if (!bestCombo || agg[key].sum > agg[bestCombo].sum) bestCombo = key;

  // Live positions per combo (open/waiting) across all currently tracked tokens.
  const live = {};
  for (const [, sim] of sims) {
    for (const key in sim.combos) {
      const s = sim.combos[key].status;
      if (s === "open" || s === "waiting") ((live[key] ??= 0), (live[key]++));
    }
  }

  const rows = [];
  for (const e of ENTRIES) for (const x of EXITS) {
    const key = comboKey(e, x);
    const a = agg[key];
    const liveN = live[key] || 0;
    if ((!a || !a.n) && !liveN) {
      rows.push(`<tr class="combo-row empty"><td>${e}%</td><td>+${x}%</td><td class="num">0</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td></td></tr>`);
      continue;
    }
    const isBest = key === bestCombo ? " best" : "";
    const liveTag = liveN ? ` <small>+${liveN} live</small>` : "";
    if (!a || !a.n) {
      // Only live positions, no closed trades yet.
      rows.push(`<tr class="combo-row${isBest}" data-combo="${key}">
        <td>${e}%</td><td>+${x}%</td>
        <td class="num">0${liveTag}</td>
        <td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td>
        <td class="num caret">▸</td>
      </tr>`);
      continue;
    }
    const wr = (a.wins / a.n) * 100;
    rows.push(`<tr class="combo-row${isBest}" data-combo="${key}">
      <td>${e}%</td>
      <td>+${x}%</td>
      <td class="num">${a.n}${liveTag}</td>
      <td class="num">${wr.toFixed(0)}% <small>${a.wins}/${a.n - a.wins}</small></td>
      <td class="num"><b class="${pnlCls(a.sum)}">${signedPct(a.sum)}</b></td>
      <td class="num ${pnlCls(a.sum / a.n)}">${signedPct(a.sum / a.n)}</td>
      <td class="num pos">${signedPct(a.best)}</td>
      <td class="num neg">${signedPct(a.worst)}</td>
      <td class="num caret">▸</td>
    </tr>`);
  }
  simRows.innerHTML = rows.join("");
  renderMeta();
}

// Expand/collapse a combo row to show every individual simulated trade.
simRows.addEventListener("click", (event) => {
  const row = event.target.closest(".combo-row[data-combo]");
  if (!row) return;
  const combo = row.dataset.combo;
  const next = row.nextElementSibling;
  if (next && next.classList.contains("combo-detail")) { next.remove(); row.classList.remove("expanded"); return; }
  // Collapse any other open detail first.
  simRows.querySelectorAll(".combo-detail").forEach((d) => d.remove());
  simRows.querySelectorAll(".combo-row.expanded").forEach((r) => r.classList.remove("expanded"));
  row.classList.add("expanded");

  const [e, x] = combo.split("_").map(Number);
  const tokenCell = (mint) => padreLink(mint);
  const rowsHtml = [];

  // Live positions for this combo (one line per token currently tracked).
  for (const [mint, sim] of sims) {
    const c = sim.combos[combo];
    if (!c) continue;
    if (c.status === "open") {
      const pnl = (sim.currentMc / c.entryMc - 1) * 100;
      rowsHtml.push(`<tr>
        <td>${tokenCell(mint)}</td>
        <td><span class="status status-open">En position</span></td>
        <td class="num">${mcText(c.entryMc)}</td>
        <td class="num">${mcText(sim.currentMc)}</td>
        <td class="num ${pnlCls(pnl)}">${signedPct(pnl)}</td>
        <td>en cours</td>
      </tr>`);
    } else if (c.status === "waiting") {
      rowsHtml.push(`<tr>
        <td>${tokenCell(mint)}</td>
        <td><span class="status status-wait">Attente ${e}%</span></td>
        <td class="num">—</td>
        <td class="num">${mcText(sim.currentMc)}</td>
        <td class="num">—</td>
        <td>en cours</td>
      </tr>`);
    }
  }

  // Closed trades (persisted), newest first.
  for (const t of simHistory.filter((t) => t.combo === combo).reverse()) {
    rowsHtml.push(`<tr>
      <td>${tokenCell(t.mint)}</td>
      <td>${t.reason === "tp" ? '<span class="tag tp">TP atteint</span>' : '<span class="tag sell">Vente wallet</span>'}</td>
      <td class="num">${mcText(t.entryMc)}</td>
      <td class="num">${mcText(t.exitMc)}</td>
      <td class="num ${pnlCls(t.pnlPct)}">${signedPct(t.pnlPct)}</td>
      <td title="${new Date(t.closedAt).toLocaleString()}">${relativeTime(t.closedAt)}</td>
    </tr>`);
  }

  const detail = document.createElement("tr");
  detail.className = "combo-detail";
  detail.innerHTML = `<td colspan="9">
    <table class="detail-trades">
      <thead><tr><th>Token</th><th>Statut / issue</th><th class="num">Entrée</th><th class="num">Sortie / actuel</th><th class="num">P&amp;L</th><th>Quand</th></tr></thead>
      <tbody>${rowsHtml.join("") || '<tr><td colspan="6" class="cell-empty">Aucun token pour cette combinaison</td></tr>'}</tbody>
    </table>
  </td>`;
  row.after(detail);
});

function renderMeta() {
  const n = simHistory.length;
  const sum = simHistory.reduce((s, t) => s + t.pnlPct, 0);
  const wins = simHistory.filter((t) => t.pnlPct >= 0).length;
  const sumCls = sum >= 0 ? "pos" : "neg";
  const best = bestCombo
    ? bestCombo.replace("_", "% → +") + "%"
    : "—";
  simMeta.innerHTML =
    `<span class="chip">${sims.size} token(s) suivi(s)</span>` +
    `<span class="chip">${n} trades simulés</span>` +
    `<span class="chip">Réussite ${n ? ((wins / n) * 100).toFixed(0) : 0}%</span>` +
    `<span class="chip">P&L cumulé <b class="${sumCls}">${sum >= 0 ? "+" : ""}${sum.toFixed(0)}%</b></span>` +
    `<span class="chip">Meilleure combo <b>${best}</b></span>` +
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
