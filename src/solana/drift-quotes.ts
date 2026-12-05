// drift-quotes.ts — read-only Drift devnet perp quotes via the official SDK.
// Reads the on-chain oracle price for a perp market and reports staleness
// against the current devnet slot. No transactions are sent from here;
// order placement (devnet wallet + placePerpOrder) lands in the venue
// adapter once the demo wallet is funded with devnet SOL/USDC.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { DriftClient, Wallet, initialize } from "@drift-labs/sdk";
import type { QuoteSnapshot } from "../decision-log.ts";

export const PERP_MARKETS = {
  "SOL-PERP": 0,
  "BTC-PERP": 1,
  "ETH-PERP": 2,
} as const;

export type PerpSymbol = keyof typeof PERP_MARKETS;

export class DriftQuotes {
  private drift: DriftClient | null = null;

  constructor(
    private connection: Connection,
    private wallet: Wallet = new Wallet(Keypair.generate()),
  ) {}

  async connect(): Promise<void> {
    const sdkConfig = initialize({ env: "devnet" });
    this.drift = new DriftClient({
      connection: this.connection,
      wallet: this.wallet,
      programID: new PublicKey(sdkConfig.DRIFT_PROGRAM_ID),
      env: "devnet",
    });
    await this.drift.subscribe();
  }

  async quote(symbol: PerpSymbol): Promise<QuoteSnapshot> {
    if (!this.drift) throw new Error("DriftQuotes.connect() first");
    const idx = PERP_MARKETS[symbol];
    const oracle = this.drift.getOracleDataForPerpMarket(idx);
    const slot = await this.connection.getSlot();
    return {
      source: "drift-devnet-oracle",
      price: oracle.price.toNumber() / 1e6,
      slot,
      staleSlots: slot - oracle.slot.toNumber(),
    };
  }

  async close(): Promise<void> {
    await this.drift?.unsubscribe();
    this.drift = null;
  }
}
