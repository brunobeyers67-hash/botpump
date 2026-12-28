import WebSocket from "ws";

import type { PumpFunEvent, PumpFunEventKind } from "../types.js";
import type { PumpFunSource } from "./source.js";

const PUMP_PORTAL_URL = "wss://pumpportal.fun/api/data";
const MAX_TRACKED_MINTS = 50;
const RECONNECT_MAX_DELAY_MS = 30_000;

type RawPumpPortalEvent = Record<string, unknown>;

export class PumpPortalSource implements PumpFunSource {
  private socket?: WebSocket;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private stopped = true;
  private onEvent?: (event: PumpFunEvent) => void;
  private readonly trackedMints: string[] = [];

  start(onEvent: (event: PumpFunEvent) => void): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.onEvent = onEvent;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.onEvent = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.socket?.close();
    this.socket = undefined;
  }

  private connect(): void {
    if (this.stopped) return;

    const socket = new WebSocket(PUMP_PORTAL_URL);
    this.socket = socket;

    socket.on("open", () => {
      this.reconnectAttempt = 0;
      this.send({ method: "subscribeNewToken" });
      this.send({ method: "subscribeMigration" });

      // Re-subscribe after a reconnect, retaining the current watch list.
      for (const mint of this.trackedMints) {
        this.send({ method: "subscribeTokenTrade", keys: [mint] });
      }
    });

    socket.on("message", (data) => this.handleMessage(data.toString()));
    socket.on("error", (error) => console.warn("PumpPortal socket error:", error.message));
    socket.on("close", () => this.scheduleReconnect());
  }

  private send(message: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  private handleMessage(payload: string): void {
    let raw: RawPumpPortalEvent;
    try {
      raw = JSON.parse(payload) as RawPumpPortalEvent;
    } catch {
      return;
    }

    const event = this.normalize(raw);
    if (!event) return;

    if (event.kind === "new_token" && event.mint) this.trackMint(event.mint);
    this.onEvent?.(event);
  }

  private trackMint(mint: string): void {
    const existing = this.trackedMints.indexOf(mint);
    if (existing >= 0) this.trackedMints.splice(existing, 1);
    this.trackedMints.push(mint);
    this.send({ method: "subscribeTokenTrade", keys: [mint] });

    const forgotten = this.trackedMints.splice(0, Math.max(0, this.trackedMints.length - MAX_TRACKED_MINTS));
    if (forgotten.length > 0) {
      this.send({ method: "unsubscribeTokenTrade", keys: forgotten });
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(1_000 * 2 ** this.reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    this.reconnectAttempt += 1;
    console.warn(`PumpPortal disconnected; reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private normalize(raw: RawPumpPortalEvent): PumpFunEvent | undefined {
    const mint = stringValue(raw.mint);
    const signature = stringValue(raw.signature);
    if (!mint || !signature) return undefined;

    const rawType = stringValue(raw.txType)?.toLowerCase();
    const signal = [rawType, stringValue(raw.eventType), stringValue(raw.type), stringValue(raw.method)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const kind: PumpFunEventKind = signal.includes("migration")
      ? "migration"
      : rawType === "buy" || rawType === "sell"
        ? "trade"
        : "new_token";

    return {
      kind,
      signature,
      mint,
      name: stringValue(raw.name),
      symbol: stringValue(raw.symbol),
      traderPublicKey: stringValue(raw.traderPublicKey),
      txType: rawType === "buy" || rawType === "sell" ? rawType : undefined,
      solAmount: numberValue(raw.solAmount),
      tokenAmount: numberValue(raw.tokenAmount),
      marketCapSol: numberValue(raw.marketCapSol),
      mayhem: typeof raw.is_mayhem_mode === "boolean" ? raw.is_mayhem_mode : undefined,
      timestamp: timestampValue(raw.timestamp) ?? Date.now()
    };
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function timestampValue(value: unknown): number | undefined {
  const timestamp = numberValue(value);
  if (timestamp === undefined) return undefined;
  return timestamp < 10_000_000_000 ? timestamp * 1_000 : timestamp;
}
