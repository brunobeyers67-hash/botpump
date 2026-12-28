const MAX_EVENTS = 200;
const events = [];
let filter = "all";

const feed = document.querySelector("#feed");
const empty = document.querySelector("#empty");
const count = document.querySelector("#count");
const status = document.querySelector("#status");
const statusDot = document.querySelector("#status-dot");
const scanToggle = document.querySelector("#scan-toggle");

// When off, incoming new-token creations are ignored (the feed is frozen).
// Off by default: the user must turn the scan on to start seeing new tokens.
let scanning = false;

// --- Detail panel elements ---
const detail = document.querySelector("#detail");
const backdrop = document.querySelector("#detail-backdrop");
const detailTitle = document.querySelector("#detail-title");
const detailCopy = document.querySelector("#detail-copy");
const detailStats = document.querySelector("#detail-stats");
const detailBody = document.querySelector("#detail-body");
const detailEmpty = document.querySelector("#detail-empty");
const detailClose = document.querySelector("#detail-close");

let socket = null;
let currentMint = null; // the token whose panel is open (null = closed)
let detailEvents = [];
const detailKeys = new Set();

// Real-time market cap: latest MC (in SOL) per mint + current SOL/USD price.
const mcByMint = new Map();
let solUsd = 0;

// Rug-risk reasons per mint (pushed live by the server).
const riskByMint = new Map();
const RISK_LABELS = { bundle: "Bundle suspect : plus de 100M tokens achetés dans la 1ʳᵉ seconde" };

// Tokens bought in the first second after creation (snipe/bundle), per mint.
const snipeByMint = new Map();

document.querySelector(".filters").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-filter]");
  if (!button) return;
  filter = button.dataset.filter;
  document.querySelectorAll(".filters button").forEach((item) => item.classList.toggle("active", item === button));
  render();
});

if (scanToggle) {
  scanToggle.addEventListener("click", () => {
    scanning = !scanning;
    scanToggle.textContent = scanning ? "⏸ Scan ON" : "▶ Scan OFF";
    scanToggle.classList.toggle("off", !scanning);
    scanToggle.setAttribute("aria-pressed", String(scanning));
  });
}

feed.addEventListener("click", (event) => {
  const open = event.target.closest(".token-open");
  if (open) openDetail(open.dataset.mint);
});

// Wire the detail panel only if its markup is present, so a stale/missing
// panel (e.g. cached index.html) can never break the main feed.
if (detail && backdrop && detailClose && detailCopy) {
  detailClose.addEventListener("click", closeDetail);
  backdrop.addEventListener("click", closeDetail);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeDetail(); });
}

function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/ws`);

  socket.addEventListener("open", () => {
    setConnection(true);
    // Re-subscribe to the open token after a reconnect.
    if (currentMint) socket.send(JSON.stringify({ t: "watch", mint: currentMint }));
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
    if (msg.type === "history") {
      if (msg.mint === currentMint) renderHistory(msg.events);
      return;
    }
    if (msg.type === "detail") {
      if (msg.mint === currentMint) appendDetailEvent(msg.event);
      return;
    }
    if (msg.type === "mc") {
      solUsd = msg.solUsd || solUsd;
      for (const mint in msg.prices) mcByMint.set(mint, msg.prices[mint]);
      if (msg.risk) for (const mint in msg.risk) riskByMint.set(mint, msg.risk[mint]);
      if (msg.snipe) for (const mint in msg.snipe) snipeByMint.set(mint, msg.snipe[mint]);
      updateMcCells();
      updateRiskCells();
      updateSnipeCells();
      return;
    }
    // Otherwise it's a feed creation.
    if (!scanning) return; // Scan paused: freeze the feed, drop new tokens.
    if (!msg.signature || events.some((event) => event.signature === msg.signature)) return;
    if (typeof msg.marketCapSol === "number") mcByMint.set(msg.mint, msg.marketCapSol);
    events.unshift(msg);
    if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
    render();
  });
}

function setConnection(connected) {
  status.textContent = connected ? "Live" : "Reconnecting";
  statusDot.classList.toggle("offline", !connected);
}

// Only "create" events carry is_mayhem_mode; remember which mints are mayhem.
const mayhemMints = new Set();

function render() {
  for (const event of events) if (event.mayhem) mayhemMints.add(event.mint);
  const visible = events.filter(matchesFilter);
  count.textContent = `${events.length} event${events.length === 1 ? "" : "s"}`;
  empty.hidden = visible.length > 0;
  feed.replaceChildren(...visible.map(createRow));
}

function isMayhem(event) {
  return event.mayhem === true || mayhemMints.has(event.mint);
}

function matchesFilter(event) {
  if (filter === "all") return true;
  if (filter === "mayhem") return isMayhem(event);
  if (filter === "classic") return !isMayhem(event);
  if (filter === "risky") return (riskByMint.get(event.mint) || []).length > 0;
  return true;
}

function createRow(event) {
  const row = document.createElement("tr");
  const mayhem = isMayhem(event);
  const label = event.kind === "new_token" ? "New token" : event.kind === "migration" ? "Migration" : event.txType;
  const title = [event.name, event.symbol ? `$${event.symbol}` : ""].filter(Boolean).join(" ") || "Unknown token";

  const mode = mayhem
    ? `<span class="badge mayhem" title="Launched in Mayhem mode">⚡ Mayhem</span>`
    : `<span class="badge classic" title="Standard launch (not Mayhem)">Classic</span>`;

  row.innerHTML = `
    <td><span class="badge ${event.kind} ${event.txType || ""}">${label}</span></td>
    <td>${mode}</td>
    <td>
      <button type="button" class="token-open" data-mint="${escapeHtml(event.mint)}" title="View token activity">${escapeHtml(title)}</button>
      <span class="risk" data-mint="${escapeHtml(event.mint)}">${riskBadge(riskByMint.get(event.mint))}</span>
      <span class="token-sub">
        <a class="ca-link" href="https://trade.padre.gg/trade/solana/${encodeURIComponent(event.mint)}" target="_blank" rel="noreferrer" title="Trader sur Padre">${escapeHtml(shortKey(event.mint))} ↗</a>
      </span>
    </td>
    <td>${event.traderPublicKey ? `<span class="mono">${escapeHtml(shortKey(event.traderPublicKey))}</span>` : "—"}</td>
    <td><a href="https://solscan.io/tx/${encodeURIComponent(event.signature)}" target="_blank" rel="noreferrer" class="activity">tx ↗</a></td>
    <td class="mc num" data-mint="${escapeHtml(event.mint)}">${mcText(event.mint)}</td>
    <td class="snipe num" data-mint="${escapeHtml(event.mint)}">${snipeText(event.mint)}</td>
    <td title="${new Date(event.timestamp).toLocaleString()}">${relativeTime(event.timestamp)}</td>`;
  return row;
}

function snipeText(mint) {
  const tokens = snipeByMint.get(mint);
  if (tokens == null) return "—";
  const millions = tokens / 1e6;
  if (millions <= 0) return "0";
  return millions >= 10 ? `${Math.round(millions)}M` : `${millions.toFixed(1)}M`;
}

function updateSnipeCells() {
  feed.querySelectorAll("td.snipe").forEach((cell) => { cell.textContent = snipeText(cell.dataset.mint); });
}

function mcText(mint) {
  const sol = mcByMint.get(mint);
  if (sol == null) return "—";
  return solUsd > 0 ? formatUsd(sol * solUsd) : `${formatAmount(sol)} SOL`;
}

function updateMcCells() {
  feed.querySelectorAll("td.mc").forEach((cell) => { cell.textContent = mcText(cell.dataset.mint); });
}

function riskBadge(reasons) {
  if (!reasons || !reasons.length) return "";
  const title = reasons.map((code) => RISK_LABELS[code] || code).join(" · ");
  return `<span class="badge risk" title="${escapeHtml(title)}">⚠️ Rug?</span>`;
}

function updateRiskCells() {
  feed.querySelectorAll(".risk").forEach((slot) => {
    const reasons = riskByMint.get(slot.dataset.mint);
    slot.innerHTML = riskBadge(reasons);
    const row = slot.closest("tr");
    if (row) row.classList.toggle("risky", !!(reasons && reasons.length));
  });
}

function formatUsd(value) {
  if (!value || !isFinite(value)) return "—";
  if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

// --- Detail panel ---

function openDetail(mint) {
  if (!detail) return;
  currentMint = mint;
  detailEvents = [];
  detailKeys.clear();

  const meta = events.find((event) => event.mint === mint);
  const title = meta ? [meta.name, meta.symbol ? `$${meta.symbol}` : ""].filter(Boolean).join(" ") : "Token";
  detailTitle.textContent = title || "Token";
  detailCopy.textContent = `${shortKey(mint)} ↗`;
  detailCopy.href = `https://trade.padre.gg/trade/solana/${encodeURIComponent(mint)}`;
  detailBody.replaceChildren();
  detailStats.replaceChildren();
  detailEmpty.hidden = false;
  detailEmpty.textContent = "Chargement de l'activité…";

  detail.hidden = false;
  backdrop.hidden = false;
  requestAnimationFrame(() => detail.classList.add("open"));

  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ t: "watch", mint }));
  }
}

function closeDetail() {
  if (!currentMint) return;
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: "unwatch" }));
  currentMint = null;
  detail.classList.remove("open");
  backdrop.hidden = true;
  setTimeout(() => { if (!currentMint) detail.hidden = true; }, 200);
}

function renderHistory(history) {
  detailEvents = history.slice();
  detailKeys.clear();
  for (const event of detailEvents) detailKeys.add(keyOf(event));
  detailBody.replaceChildren(...detailEvents.map(detailRow));
  detailEmpty.hidden = detailEvents.length > 0;
  if (!detailEvents.length) detailEmpty.textContent = "Aucune activité pour l'instant.";
  updateStats();
}

function appendDetailEvent(event) {
  const key = keyOf(event);
  if (detailKeys.has(key)) return;
  detailKeys.add(key);
  detailEvents.unshift(event);
  detailBody.prepend(detailRow(event));
  detailEmpty.hidden = true;
  updateStats();
}

function keyOf(event) {
  return `${event.signature}:${event.kind}:${event.txType || ""}`;
}

function detailRow(event) {
  const row = document.createElement("tr");
  const kind = event.kind === "new_token" ? "Create" : event.kind === "migration" ? "Bond" : event.txType;
  const badgeClass = event.kind === "trade" ? `trade ${event.txType}` : event.kind;
  row.innerHTML = `
    <td><span class="badge ${badgeClass}">${escapeHtml(kind)}</span></td>
    <td class="num">${event.kind === "trade" ? formatAmount(event.solAmount) : "—"}</td>
    <td class="num">${event.kind === "trade" ? formatAmount(event.tokenAmount) : "—"}</td>
    <td>${event.traderPublicKey ? `<span class="mono">${escapeHtml(shortKey(event.traderPublicKey))}</span>` : "—"}</td>
    <td title="${new Date(event.timestamp).toLocaleString()}">${relativeTime(event.timestamp)}</td>`;
  return row;
}

function updateStats() {
  const trades = detailEvents.filter((event) => event.kind === "trade");
  const buys = trades.filter((event) => event.txType === "buy");
  const sells = trades.filter((event) => event.txType === "sell");
  const buyVol = buys.reduce((sum, event) => sum + (event.solAmount || 0), 0);
  const sellVol = sells.reduce((sum, event) => sum + (event.solAmount || 0), 0);
  const bonded = detailEvents.some((event) => event.kind === "migration");

  const chips = [
    `<span class="chip buy">${buys.length} buys · ${formatAmount(buyVol)} SOL</span>`,
    `<span class="chip sell">${sells.length} sells · ${formatAmount(sellVol)} SOL</span>`,
    `<span class="chip net">Net ${formatAmount(buyVol - sellVol)} SOL</span>`
  ];
  if (bonded) chips.push(`<span class="chip bonded">Bonded ✓</span>`);
  detailStats.innerHTML = chips.join("");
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

connect();
setInterval(render, 15_000);
