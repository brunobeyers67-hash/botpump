// Minimal Telegram bot (no dependency): long-polls getUpdates, accepts commands
// ONLY from the authorized chat, and can push messages. Controls real trading.
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
const API = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : "";

export interface TelegramHandlers {
  on(): void;
  off(): void;
  setStrategy(id: string): boolean;
  setDivisor(n: number): boolean;
  status(): string;
}

export function telegramEnabled(): boolean {
  return Boolean(TOKEN && CHAT);
}

export async function sendTelegram(text: string): Promise<void> {
  if (!telegramEnabled()) return;
  try {
    await fetch(`${API}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: CHAT, text, disable_web_page_preview: true })
    });
  } catch {
    // Network hiccup — ignore, next message will retry.
  }
}

export function startTelegram(handlers: TelegramHandlers): void {
  if (!telegramEnabled()) {
    console.warn("[telegram] désactivé (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID manquants).");
    return;
  }
  console.log("[telegram] bot de contrôle actif.");
  void poll(handlers, 0);
}

async function poll(handlers: TelegramHandlers, offset: number): Promise<void> {
  let next = offset;
  try {
    const res = await fetch(`${API}/getUpdates?timeout=30&offset=${next}`);
    const json = (await res.json()) as { result?: TgUpdate[] };
    for (const update of json.result ?? []) {
      next = update.update_id + 1;
      const msg = update.message;
      if (!msg?.text || String(msg.chat?.id) !== String(CHAT)) continue; // auth: only our chat
      handleCommand(handlers, msg.text.trim());
    }
  } catch {
    await new Promise((r) => setTimeout(r, 2_000)); // backoff on error
  }
  void poll(handlers, next);
}

function handleCommand(h: TelegramHandlers, text: string): void {
  const [cmd, ...rest] = text.split(/\s+/);
  const arg = rest.join(" ");
  switch (cmd.toLowerCase().replace(/@.*$/, "")) {
    case "/on":
    case "/start":
      h.on();
      break;
    case "/off":
    case "/stop":
      h.off();
      break;
    case "/strategy":
      if (!arg) void sendTelegram("Usage: /strategy <id ou nom> (ex. /strategy flip30)");
      else if (!h.setStrategy(arg)) void sendTelegram(`Stratégie inconnue: ${arg}`);
      break;
    case "/divisor":
      if (!h.setDivisor(Number(arg))) void sendTelegram("Usage: /divisor <nombre > 0> (ex. /divisor 15 → mise = achat wallet ÷ 15)");
      break;
    case "/status":
      void sendTelegram(h.status());
      break;
    case "/help":
      void sendTelegram("Commandes:\n/on — activer le trading réel\n/off — désactiver\n/strategy <id|nom> — changer de stratégie\n/divisor <n> — mise = achat wallet ÷ n\n/status — état actuel");
      break;
    default:
      void sendTelegram("Commande inconnue. /help pour la liste.");
  }
}

interface TgUpdate {
  update_id: number;
  message?: { text?: string; chat?: { id?: number | string } };
}
