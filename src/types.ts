export type PumpFunEventKind = "new_token" | "trade" | "migration";

export interface PumpFunEvent {
  kind: PumpFunEventKind;
  signature: string;
  mint: string;
  name?: string;
  symbol?: string;
  traderPublicKey?: string;
  txType?: "buy" | "sell";
  solAmount?: number;
  tokenAmount?: number;
  marketCapSol?: number;
  mayhem?: boolean;
  timestamp: number;
}
