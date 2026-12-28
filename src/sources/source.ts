import type { PumpFunEvent } from "../types.js";

export interface PumpFunSource {
  start(onEvent: (event: PumpFunEvent) => void): void;
  stop(): void;
}
