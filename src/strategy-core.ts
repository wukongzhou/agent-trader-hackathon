// strategy-core.ts — venue-agnostic interfaces for porting Polar Cipher.
// Source of truth for the strategy logic: polar-cipher-reference.ts (entry-v2).
// The decision loop there depends only on bars + account state; the three
// venue touchpoints are price feed, order placement, and fill reconcile.

export interface Bar {
  ts: number; // bar close time, ms epoch
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface AccountState {
  cashUsd: number;
  positionQty: number; // base-asset quantity held
  equityUsd: number; // cash + position marked at last close
  barsSeen: number;
}

export type Decision =
  | { kind: "buy_usd"; usd: number; maxSlippageBps: number; tag: string }
  | { kind: "sell_frac"; frac: number; tag: string }
  | { kind: "hold"; tag: string };

export interface Fill {
  clientId: string;
  status: "filled" | "partial" | "rejected" | "expired";
  filledQty: number;
  avgPrice: number;
}

// One implementation per venue (Uniswap testnet / Solana perps / paper).
export interface VenueAdapter {
  fetchBars(symbol: string, limit: number): Promise<Bar[]>;
  getAccount(): Promise<AccountState>;
  place(decision: Decision): Promise<{ clientId: string }>;
  reconcile(clientId: string): Promise<Fill | null>;
}

// Port map (reference -> core), to be filled during the port:
// - smaAt / volBp            -> pure helpers, copy as-is
// - buyUsd / sellFrac        -> emit Decision instead of harness inputs
// - reconcile(batch)         -> VenueAdapter.reconcile
// - swing/scalp state machine -> unchanged; reads Bar[] + AccountState only
// - constants block          -> final_params.json values, unchanged
// Acceptance gate: ported core on the same dev window reproduces the
// reference backtest (+3.81% net, 1.53% max drawdown, 9 trades) within
// rounding before any venue wiring is trusted.
