import WebSocket from "ws";

import type { PumpFunEvent } from "../types.js";
import type { PumpFunSource } from "./source.js";

// pump.fun bonding-curve program. Every token creation touches this program.
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const DEFAULT_RPC_WS = "wss://api.mainnet-beta.solana.com";
const RECONNECT_MAX_DELAY_MS = 30_000;
const SEEN_LIMIT = 2_000;

// Anchor event discriminators (first 8 bytes of each "Program data:" log line).
const CREATE_DISCRIMINATOR = Buffer.from("G3KpTd7rY3Y=", "base64");
const TRADE_DISCRIMINATOR = Buffer.from("vdt/007mYe4=", "base64"); // bonding-curve trade
const COMPLETE_DISCRIMINATOR = Buffer.from("X3JhnNQumAg=", "base64");
// PumpSwap (AMM) trade events — used for per-token scanning of migrated tokens.
const AMM_BUY_DISCRIMINATOR = Buffer.from("Z/RSHyz1d3c=", "base64");
const AMM_SELL_DISCRIMINATOR = Buffer.from("Pi83CqUD3Co=", "base64");

/**
 * Reads pump.fun activity straight from Solana, with no third-party data vendor:
 * it subscribes to the pump.fun program's logs over a (swappable, free) RPC
 * endpoint and decodes the on-chain events — token creations (CreateEvent),
 * buys/sells (TradeEvent) and bonding-curve completions (CompleteEvent).
 * Set SOLANA_RPC_WS to use a different RPC provider.
 */
export class OnchainSource implements PumpFunSource {
  private socket?: WebSocket;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private stopped = true;
  private onEvent?: (event: PumpFunEvent) => void;
  private readonly seen = new Set<string>();
  // Accept http(s) endpoints too and upgrade them to ws(s): a WebSocket needs a
  // ws:// or wss:// URL, so `https://…` would otherwise crash on connect.
  private readonly rpcUrl = (process.env.SOLANA_RPC_WS ?? DEFAULT_RPC_WS).replace(/^http/, "ws");

  // Per-token scanning: dynamic logsSubscribe(mentions:[mint]) to follow ALL
  // trades of a token (bonding curve AND PumpSwap/AMM), used by the wallet page.
  private mainSubId?: number;
  private nextReqId = 2; // id 1 is the main feed subscription
  private onTokenTrade?: (trade: PumpFunEvent) => void;
  private readonly watchedMints = new Set<string>();
  private readonly reqToMint = new Map<number, string>(); // subscribe request id -> mint
  private readonly subToMint = new Map<number, string>(); // subscription id -> mint
  private readonly mintToSub = new Map<string, number>(); // mint -> subscription id
  private readonly seenToken = new Set<string>();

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
    this.watchedMints.clear();
    this.reqToMint.clear();
    this.subToMint.clear();
    this.mintToSub.clear();
    this.socket?.close();
    this.socket = undefined;
  }

  private connect(): void {
    if (this.stopped) return;

    const socket = new WebSocket(this.rpcUrl);
    this.socket = socket;

    socket.on("open", () => {
      this.reconnectAttempt = 0;
      this.send({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [PUMP_PROGRAM] }, { commitment: "confirmed" }] });
      // Re-subscribe watched tokens (subscription ids are stale after a reconnect).
      this.reqToMint.clear();
      this.subToMint.clear();
      this.mintToSub.clear();
      for (const mint of this.watchedMints) this.subscribeToken(mint);
    });

    socket.on("message", (data) => this.handleMessage(data.toString()));
    socket.on("error", (error) => console.warn("Solana RPC socket error:", error.message));
    socket.on("close", () => this.scheduleReconnect());
  }

  private send(message: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** Register a handler for trades of watched tokens (see watchToken). */
  setTokenTradeHandler(handler: (trade: PumpFunEvent) => void): void {
    this.onTokenTrade = handler;
  }

  /** Start following EVERY on-chain trade of a token (bonding curve + AMM). */
  watchToken(mint: string): void {
    if (this.watchedMints.has(mint)) return;
    this.watchedMints.add(mint);
    this.subscribeToken(mint);
  }

  /** Stop following a token. */
  unwatchToken(mint: string): void {
    if (!this.watchedMints.delete(mint)) return;
    const subId = this.mintToSub.get(mint);
    if (subId !== undefined) {
      this.send({ jsonrpc: "2.0", id: this.nextReqId++, method: "logsUnsubscribe", params: [subId] });
      this.subToMint.delete(subId);
      this.mintToSub.delete(mint);
    }
  }

  private subscribeToken(mint: string): void {
    const id = this.nextReqId++;
    this.reqToMint.set(id, mint);
    this.send({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [mint] }, { commitment: "confirmed" }] });
  }

  private handleMessage(payload: string): void {
    let message: {
      id?: number;
      method?: string;
      result?: unknown;
      error?: unknown;
      params?: { subscription?: number; result?: { value?: RpcLogValue } };
    };
    try {
      message = JSON.parse(payload);
    } catch {
      return;
    }

    // Subscribe/unsubscribe acks (have an `id`).
    if (typeof message.id === "number") {
      if (message.id === 1) {
        if (message.error) console.error("Solana RPC a rejeté l'abonnement:", JSON.stringify(message.error));
        else if (typeof message.result === "number") this.mainSubId = message.result;
        return;
      }
      const mint = this.reqToMint.get(message.id);
      if (mint !== undefined) {
        this.reqToMint.delete(message.id);
        if (typeof message.result === "number" && this.watchedMints.has(mint)) {
          this.subToMint.set(message.result, mint);
          this.mintToSub.set(mint, message.result);
        }
      }
      return;
    }

    if (message.method !== "logsNotification") return;

    const value = message.params?.result?.value;
    if (!value || value.err) return;

    // Route per-token subscriptions (wallet-page follow-through) separately.
    const tokenMint = message.params?.subscription !== undefined ? this.subToMint.get(message.params.subscription) : undefined;
    if (tokenMint !== undefined) {
      this.handleTokenNotification(tokenMint, value);
      return;
    }

    if (this.seen.has(value.signature)) return;
    this.remember(value.signature);

    // A single transaction can emit several events (e.g. a create + its dev buy).
    for (const line of value.logs) {
      if (!line.startsWith("Program data:")) continue;
      const buffer = decodeBase64(line.slice("Program data:".length).trim());
      if (!buffer || buffer.length < 8) continue;
      const discriminator = buffer.subarray(0, 8);

      if (discriminator.equals(CREATE_DISCRIMINATOR)) {
        const created = decodeCreateEvent(buffer);
        if (!created) continue;
        this.onEvent?.({
          kind: "new_token",
          signature: value.signature,
          mint: created.mint,
          name: created.name || undefined,
          symbol: created.symbol || undefined,
          traderPublicKey: created.creator,
          mayhem: created.mayhem,
          marketCapSol: created.marketCapSol,
          timestamp: Date.now()
        });
      } else if (discriminator.equals(TRADE_DISCRIMINATOR)) {
        const trade = decodeTradeEvent(buffer);
        if (!trade) continue;
        this.onEvent?.({
          kind: "trade",
          signature: value.signature,
          mint: trade.mint,
          txType: trade.isBuy ? "buy" : "sell",
          traderPublicKey: trade.user,
          solAmount: trade.solAmount,
          tokenAmount: trade.tokenAmount,
          marketCapSol: trade.marketCapSol,
          timestamp: Date.now()
        });
      } else if (discriminator.equals(COMPLETE_DISCRIMINATOR)) {
        const complete = decodeCompleteEvent(buffer);
        if (!complete) continue;
        this.onEvent?.({
          kind: "migration",
          signature: value.signature,
          mint: complete.mint,
          traderPublicKey: complete.user,
          timestamp: Date.now()
        });
      }
    }
  }

  // Per-token subscription notifications: every trade of the watched mint, from
  // the bonding curve (TradeEvent) or PumpSwap/AMM (Buy/SellEvent). The mint is
  // known from the subscription (it is NOT in the AMM event), so we pass it in.
  private handleTokenNotification(mint: string, value: RpcLogValue): void {
    const key = `${mint}:${value.signature}`;
    if (this.seenToken.has(key)) return;
    this.seenToken.add(key);
    if (this.seenToken.size > SEEN_LIMIT) {
      let drop = this.seenToken.size - SEEN_LIMIT / 2;
      for (const k of this.seenToken) { if (drop-- <= 0) break; this.seenToken.delete(k); }
    }

    // Collect trade events. The AMM event has NO mint, so a routing/arbitrage tx
    // that merely references our mint but swaps OTHER tokens on PumpSwap would be
    // misattributed (wrong pool reserves => wrong MC). Guard against that:
    //  - bonding curve TradeEvent carries the mint => accept only if it matches;
    //  - AMM Buy/Sell => accept only when it is the SOLE swap event in the tx.
    const emit = (txType: "buy" | "sell", t: { user: string; solAmount: number; tokenAmount: number; marketCapSol?: number }) =>
      this.onTokenTrade?.({
        kind: "trade", signature: value.signature, mint, txType,
        traderPublicKey: t.user, solAmount: t.solAmount, tokenAmount: t.tokenAmount,
        marketCapSol: t.marketCapSol, timestamp: Date.now()
      });

    let ammCount = 0;
    let ammTrade: { isBuy: boolean; user: string; solAmount: number; tokenAmount: number; marketCapSol?: number } | undefined;
    for (const line of value.logs) {
      if (!line.startsWith("Program data:")) continue;
      const buffer = decodeBase64(line.slice("Program data:".length).trim());
      if (!buffer || buffer.length < 8) continue;
      const discriminator = buffer.subarray(0, 8);

      if (discriminator.equals(TRADE_DISCRIMINATOR)) {
        const decoded = decodeTradeEvent(buffer);
        if (decoded && decoded.mint === mint) emit(decoded.isBuy ? "buy" : "sell", decoded);
      } else if (discriminator.equals(AMM_BUY_DISCRIMINATOR) || discriminator.equals(AMM_SELL_DISCRIMINATOR)) {
        ammCount++;
        const decoded = decodePumpSwapTrade(buffer);
        if (decoded) ammTrade = { isBuy: discriminator.equals(AMM_BUY_DISCRIMINATOR), ...decoded };
      }
    }
    if (ammCount === 1 && ammTrade) emit(ammTrade.isBuy ? "buy" : "sell", ammTrade);
  }

  private remember(signature: string): void {
    this.seen.add(signature);
    if (this.seen.size > SEEN_LIMIT) {
      // Drop the oldest half; insertion order is preserved by Set iteration.
      let drop = this.seen.size - SEEN_LIMIT / 2;
      for (const key of this.seen) {
        if (drop-- <= 0) break;
        this.seen.delete(key);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(1_000 * 2 ** this.reconnectAttempt, RECONNECT_MAX_DELAY_MS);
    this.reconnectAttempt += 1;
    console.warn(`Solana RPC disconnected; reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }
}

interface RpcLogValue {
  signature: string;
  logs: string[];
  err: unknown;
}

interface CreateEvent {
  name: string;
  symbol: string;
  mint: string;
  creator: string;
  mayhem?: boolean;
  marketCapSol?: number;
}

interface TradeEvent {
  mint: string;
  solAmount: number;
  tokenAmount: number;
  isBuy: boolean;
  user: string;
  marketCapSol?: number;
}

interface CompleteEvent {
  mint: string;
  user: string;
}

function decodeBase64(text: string): Buffer | undefined {
  try {
    return Buffer.from(text, "base64");
  } catch {
    return undefined;
  }
}

const LAMPORTS_PER_SOL = 1_000_000_000;
const TOKEN_DECIMALS = 1_000_000; // pump.fun tokens use 6 decimals.
const TOTAL_SUPPLY_TOKENS = 1_000_000_000; // pump.fun always mints 1e9 tokens.

// Market cap in SOL from the two virtual reserves. Order-independent: the token
// reserve (base units) is always orders of magnitude larger than the lamport one.
function marketCapSol(reserveA: number, reserveB: number): number | undefined {
  const solReserve = Math.min(reserveA, reserveB) / LAMPORTS_PER_SOL;
  const tokenReserve = Math.max(reserveA, reserveB) / TOKEN_DECIMALS;
  if (!tokenReserve) return undefined;
  return (solReserve / tokenReserve) * TOTAL_SUPPLY_TOKENS;
}

function decodeCreateEvent(buffer: Buffer): CreateEvent | undefined {
  let offset = 8;
  const readString = (): string => {
    const length = buffer.readUInt32LE(offset);
    offset += 4;
    const text = buffer.toString("utf8", offset, offset + length);
    offset += length;
    return text;
  };
  const readPubkey = (): string => {
    const key = base58(buffer.subarray(offset, offset + 32));
    offset += 32;
    return key;
  };

  try {
    const name = readString();
    const symbol = readString();
    readString(); // uri (unused)
    const mint = readPubkey();
    readPubkey(); // bondingCurve (unused)
    const user = readPubkey();
    // "creator" was added to the event later; fall back to the signer if absent.
    const creator = offset + 32 <= buffer.length ? readPubkey() : user;
    // Trailing fixed-size fields: i64 timestamp + 4×u64 reserves (40B), then a
    // 32B pubkey, then the mayhem flag (1 byte: 01 = mayhem). Verified by
    // cross-referencing PumpPortal's is_mayhem_mode. Absent on older events.
    const mayhemOffset = offset + 40 + 32;
    const mayhem = mayhemOffset < buffer.length ? buffer[mayhemOffset] === 1 : undefined;
    // After creator: i64 timestamp (8B) then the two virtual reserves (u64 each).
    const marketCap = offset + 24 <= buffer.length
      ? marketCapSol(Number(buffer.readBigUInt64LE(offset + 8)), Number(buffer.readBigUInt64LE(offset + 16)))
      : undefined;
    return { name, symbol, mint, creator, mayhem, marketCapSol: marketCap };
  } catch {
    return undefined;
  }
}

// TradeEvent: disc(8) · mint(32) · solAmount u64 · tokenAmount u64 · isBuy u8 · user(32) · …
function decodeTradeEvent(buffer: Buffer): TradeEvent | undefined {
  if (buffer.length < 8 + 32 + 8 + 8 + 1 + 32) return undefined;
  try {
    let offset = 8;
    const mint = base58(buffer.subarray(offset, offset + 32));
    offset += 32;
    const solAmount = Number(buffer.readBigUInt64LE(offset)) / LAMPORTS_PER_SOL;
    offset += 8;
    const tokenAmount = Number(buffer.readBigUInt64LE(offset)) / TOKEN_DECIMALS;
    offset += 8;
    const isBuy = buffer[offset] === 1;
    offset += 1;
    const user = base58(buffer.subarray(offset, offset + 32));
    offset += 32; // past user
    offset += 8; // past i64 timestamp
    // Then: virtualSolReserves (u64) · virtualTokenReserves (u64) · …
    const marketCap = offset + 16 <= buffer.length
      ? marketCapSol(Number(buffer.readBigUInt64LE(offset)), Number(buffer.readBigUInt64LE(offset + 8)))
      : undefined;
    return { mint, solAmount, tokenAmount, isBuy, user, marketCapSol: marketCap };
  } catch {
    return undefined;
  }
}

// PumpSwap (AMM) Buy/SellEvent. The mint is NOT in the event (known from the
// subscription). Offsets found by cross-referencing PumpPortal: base token
// amount @16 (raw/1e6), quote SOL amount @64 (lamports/1e9), pool base/quote
// reserves @48/@56 (for market cap), user pubkey @152.
function decodePumpSwapTrade(buffer: Buffer): { user: string; solAmount: number; tokenAmount: number; marketCapSol?: number } | undefined {
  if (buffer.length < 152 + 32) return undefined;
  try {
    const tokenAmount = Number(buffer.readBigUInt64LE(16)) / TOKEN_DECIMALS;
    const solAmount = Number(buffer.readBigUInt64LE(64)) / LAMPORTS_PER_SOL;
    const marketCap = marketCapSol(Number(buffer.readBigUInt64LE(48)), Number(buffer.readBigUInt64LE(56)));
    const user = base58(buffer.subarray(152, 184));
    return { user, solAmount, tokenAmount, marketCapSol: marketCap };
  } catch {
    return undefined;
  }
}

// CompleteEvent (bonding curve filled): disc(8) · user(32) · mint(32) · bondingCurve(32) · …
function decodeCompleteEvent(buffer: Buffer): CompleteEvent | undefined {
  if (buffer.length < 8 + 32 + 32) return undefined;
  try {
    const user = base58(buffer.subarray(8, 40));
    const mint = base58(buffer.subarray(40, 72));
    return { mint, user };
  } catch {
    return undefined;
  }
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(buffer: Buffer): string {
  const digits = [0];
  for (const byte of buffer) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let result = "";
  for (const byte of buffer) {
    if (byte === 0) result += "1";
    else break;
  }
  for (let i = digits.length - 1; i >= 0; i--) result += BASE58_ALPHABET[digits[i]];
  return result;
}
