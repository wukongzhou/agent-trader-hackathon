// devnet-venue.ts — VenueAdapter for the Solana devnet demo.
//
// TODAY (read-only milestone): bars come from the real index feed
// (price-feed.ts); each bar records the current devnet slot; orders fill
// on a paper ledger at the next bar's open with the strategy's slippage
// cap enforced — mirroring PaperSim semantics.
// Venue note (verified 2026-12-05): Drift devnet perp oracles are frozen
// (BTC-PERP $69,000, ~75.8M slots stale), so devnet perp execution is not
// available from Drift; fills stay simulated (disclosed) while decision
// hashes anchor on devnet via the Memo program (anchor.ts). If a live
// devnet perp venue appears, place() swaps the paper fill for its order
// transaction; the loop, log format, and strategy do not change.
import type { AccountState, Bar, Decision, Fill, VenueAdapter } from "../strategy-core.ts";
import type { QuoteSnapshot } from "../decision-log.ts";

interface PendingOrder {
  clientId: string;
  decision: Decision;
  decisionClose: number;
}

const FEE_BPS = 5; // modeled taker fee on paper fills

export class DevnetVenue implements VenueAdapter {
  private bars: Bar[] = [];
  private cursor = -1;
  private cashUsd: number;
  private positionQty = 0;
  private pending: PendingOrder[] = [];
  private fills = new Map<string, Fill>();
  private lastQuote: QuoteSnapshot | null = null;
  readonly fillLog: { clientId: string; fill: Fill; atBarTs: number }[] = [];

  constructor(startCashUsd = 1000) {
    this.cashUsd = startCashUsd;
  }

  /** Seed history (backfill) without trading on it. */
  seedBars(bars: Bar[]): void {
    this.bars = [...bars];
    this.cursor = bars.length - 1;
  }

  /**
   * Append a newly closed bar: first execute yesterday's pending orders at
   * this bar's open, then make the bar visible. Returns fills to hand to
   * the strategy's next decide() call.
   */
  appendBar(bar: Bar, quote: QuoteSnapshot): { client_id: string; status: string }[] {
    const out: { client_id: string; status: string }[] = [];
    for (const p of this.pending) {
      const fill = this.execute(p, bar.open);
      this.fills.set(p.clientId, fill);
      this.fillLog.push({ clientId: p.clientId, fill, atBarTs: bar.ts });
      out.push({ client_id: p.clientId, status: fill.status });
    }
    this.pending = [];
    this.bars.push(bar);
    this.cursor = this.bars.length - 1;
    this.lastQuote = quote;
    return out;
  }

  private execute(p: PendingOrder, openPrice: number): Fill {
    const d = p.decision;
    if (d.kind === "buy_usd") {
      const slipBp = Math.abs(openPrice / p.decisionClose - 1) * 10000;
      if (slipBp > d.maxSlippageBps || d.usd > this.cashUsd) {
        return { clientId: p.clientId, status: "rejected", filledQty: 0, avgPrice: 0 };
      }
      const fee = (d.usd * FEE_BPS) / 10000;
      const qty = (d.usd - fee) / openPrice;
      this.cashUsd -= d.usd;
      this.positionQty += qty;
      return { clientId: p.clientId, status: "filled", filledQty: qty, avgPrice: openPrice };
    }
    if (d.kind === "sell_frac") {
      const qty = this.positionQty * d.frac;
      if (qty <= 0) return { clientId: p.clientId, status: "rejected", filledQty: 0, avgPrice: 0 };
      const proceeds = qty * openPrice;
      const fee = (proceeds * FEE_BPS) / 10000;
      this.cashUsd += proceeds - fee;
      this.positionQty -= qty;
      return { clientId: p.clientId, status: "filled", filledQty: qty, avgPrice: openPrice };
    }
    return { clientId: p.clientId, status: "expired", filledQty: 0, avgPrice: 0 };
  }

  async fetchBars(_symbol: string, limit: number): Promise<Bar[]> {
    return this.bars.slice(-limit);
  }

  async getAccount(): Promise<AccountState> {
    const mark = this.lastQuote?.price ?? this.bars[this.cursor]?.close ?? 0;
    return {
      cashUsd: this.cashUsd,
      positionQty: this.positionQty,
      equityUsd: this.cashUsd + this.positionQty * mark,
      barsSeen: this.cursor + 1,
    };
  }

  async place(decision: Decision): Promise<{ clientId: string }> {
    const clientId = `o${this.cursor}`;
    const decisionClose = this.bars[this.cursor]?.close ?? this.lastQuote?.price ?? 0;
    this.pending.push({ clientId, decision, decisionClose });
    return { clientId };
  }

  async reconcile(clientId: string): Promise<Fill | null> {
    return this.fills.get(clientId) ?? null;
  }
}
