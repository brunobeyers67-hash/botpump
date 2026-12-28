import WebSocket from "ws";

// Wallet trades come from PumpPortal's paid `subscribeAccountTrade` (requires an
// API key funded with >= 0.02 SOL). Used ONLY by the wallet-scanner page — the
// main feed / MC / rug detection stay fully on-chain. Set PUMPPORTAL_API_KEY.
const BASE_URL = "wss://pumpportal.fun/api/data";
const RECONNECT_MS = 2_000;

export interface WalletTrade {
  signature?: string;
  mint: string;
  traderPublicKey: string;
  txType: "buy" | "sell";
  solAmount?: number;
  tokenAmount?: number;
  marketCapSol?: number;
  pool?: string;
  timestamp: number;
}

export class PumpPortalWalletFeed {
  readonly enabled = Boolean(process.env.PUMPPORTAL_API_KEY);
  private readonly url = process.env.PUMPPORTAL_API_KEY
    ? `${BASE_URL}?api-key=${encodeURIComponent(process.env.PUMPPORTAL_API_KEY)}`
    : BASE_URL;
  private socket?: WebSocket;
  private reconnectTimer?: NodeJS.Timeout;
  private readonly accountCounts = new Map<string, number>(); // wallet -> #watchers
  private readonly tokenCounts = new Map<string, number>(); // mint -> #watchers (for simulations)
  private onTrade?: (trade: WalletTrade) => void;
  private onNotice?: (message: string) => void;

  handlers(onTrade: (trade: WalletTrade) => void, onNotice: (message: string) => void): void {
    this.onTrade = onTrade;
    this.onNotice = onNotice;
  }

  // Follow a wallet's trades (ref-counted, one subscription per wallet).
  watchAccount(wallet: string): void {
    const count = (this.accountCounts.get(wallet) ?? 0) + 1;
    this.accountCounts.set(wallet, count);
    if (count === 1) {
      this.ensureConnected();
      this.send({ method: "subscribeAccountTrade", keys: [wallet] });
    }
  }

  unwatchAccount(wallet: string): void {
    const count = (this.accountCounts.get(wallet) ?? 0) - 1;
    if (count <= 0) {
      this.accountCounts.delete(wallet);
      this.send({ method: "unsubscribeAccountTrade", keys: [wallet] });
      this.maybeDisconnect();
    } else {
      this.accountCounts.set(wallet, count);
    }
  }

  // Follow ALL trades of a token (ref-counted). Used by the buy-simulation so it
  // gets PumpPortal's reliable market cap per trade (NOT the on-chain feed).
  watchToken(mint: string): void {
    const count = (this.tokenCounts.get(mint) ?? 0) + 1;
    this.tokenCounts.set(mint, count);
    if (count === 1) {
      this.ensureConnected();
      this.send({ method: "subscribeTokenTrade", keys: [mint] });
    }
  }

  unwatchToken(mint: string): void {
    const count = (this.tokenCounts.get(mint) ?? 0) - 1;
    if (count <= 0) {
      this.tokenCounts.delete(mint);
      this.send({ method: "unsubscribeTokenTrade", keys: [mint] });
      this.maybeDisconnect();
    } else {
      this.tokenCounts.set(mint, count);
    }
  }

  private maybeDisconnect(): void {
    if (this.accountCounts.size === 0 && this.tokenCounts.size === 0) this.disconnect();
  }

  private ensureConnected(): void {
    if (!this.socket) this.connect();
  }

  private connect(): void {
    console.log(`[wallet-feed] connexion PumpPortal ${this.url.replace(/api-key=[^&]+/, "api-key=***")}`);
    const socket = new WebSocket(this.url);
    this.socket = socket;

    socket.on("open", () => {
      // (Re)subscribe everything currently watched after a (re)connect.
      const wallets = [...this.accountCounts.keys()];
      const tokens = [...this.tokenCounts.keys()];
      console.log(`[wallet-feed] connecté — ${wallets.length} wallet(s), ${tokens.length} token(s)`);
      if (wallets.length) this.send({ method: "subscribeAccountTrade", keys: wallets });
      if (tokens.length) this.send({ method: "subscribeTokenTrade", keys: tokens });
    });
    socket.on("message", (data) => this.handle(data.toString()));
    socket.on("error", (error) => console.warn("[wallet-feed] erreur socket:", error.message));
    socket.on("close", () => {
      this.socket = undefined;
      this.scheduleReconnect();
    });
  }

  private handle(payload: string): void {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(payload);
    } catch {
      return;
    }

    // Subscription acks arrive as { message: "..." }.
    if (typeof raw.message === "string") {
      if (/api[- ]?key|funded/i.test(raw.message)) this.onNotice?.(raw.message);
      return;
    }

    const txType = raw.txType;
    if ((txType !== "buy" && txType !== "sell") || typeof raw.mint !== "string" || typeof raw.traderPublicKey !== "string") {
      return;
    }
    this.onTrade?.({
      signature: typeof raw.signature === "string" ? raw.signature : undefined,
      mint: raw.mint,
      traderPublicKey: raw.traderPublicKey,
      txType,
      solAmount: num(raw.solAmount),
      tokenAmount: num(raw.tokenAmount),
      marketCapSol: num(raw.marketCapSol),
      pool: typeof raw.pool === "string" ? raw.pool : undefined,
      timestamp: Date.now()
    });
  }

  private send(message: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private scheduleReconnect(): void {
    if ((this.accountCounts.size === 0 && this.tokenCounts.size === 0) || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, RECONNECT_MS);
  }

  private disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.socket?.close();
    this.socket = undefined;
  }
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}
