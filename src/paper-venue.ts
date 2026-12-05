// paper-venue.ts — VenueAdapter over PaperSim: the route-agnostic demo core.
// Uniswap (route A) and Solana perps (route B) adapters implement the same
// interface; this one proves the strategy loop end-to-end offline and gives
// the demo a deterministic paper account to show.
import type { AccountState, Bar, Decision, Fill, VenueAdapter } from "./strategy-core.ts";
import { PaperSim, type SimBar, type SimOrder } from "./sim.ts";

export class PaperVenue implements VenueAdapter {
  private sim: PaperSim;
  private cursor = -1; // last bar index handed to the strategy
  private lastFills = new Map<string, Fill>();
  private pendingOrders: SimOrder[] = [];

  constructor(private bars: SimBar[]) {
    this.sim = new PaperSim(bars, 1.0, 1000.0);
  }

  /** Advance one bar: fill yesterday's orders at this open, return the bar. */
  step(): Bar | null {
    // PaperSim.run drives its own loop; for the adapter loop we re-implement
    // the stepping by delegating to a one-bar decide callback inside run().
    throw new Error("use runLoop() — PaperSim owns stepping");
  }

  async fetchBars(_symbol: string, limit: number): Promise<Bar[]> {
    const end = Math.max(0, this.cursor + 1);
    return this.bars.slice(Math.max(0, end - limit), end).map(toBar);
  }

  async getAccount(): Promise<AccountState> {
    const close = this.bars[Math.max(0, this.cursor)]!.c;
    return {
      cashUsd: this.sim.cash,
      positionQty: this.sim.qty,
      equityUsd: this.sim.equityAt(close),
      barsSeen: this.cursor + 1,
    };
  }

  async place(decision: Decision): Promise<{ clientId: string }> {
    const id = `o${this.cursor}`;
    if (decision.kind === "buy_usd") {
      this.pendingOrders.push({ side: "buy", usd: decision.usd, capBps: decision.maxSlippageBps, id });
    } else if (decision.kind === "sell_frac") {
      this.pendingOrders.push({ side: "sell", frac: decision.frac, capBps: 10000, id });
    }
    return { clientId: id };
  }

  async reconcile(clientId: string): Promise<Fill | null> {
    return this.lastFills.get(clientId) ?? null;
  }

  /**
   * Drive the full window: each bar, fills from the previous bar's orders are
   * reconciled, then `decide` runs against the live account. Returns the sim
   * result so callers can assert it matches the direct backtest.
   */
  runLoop(decide: (bar: Bar, account: AccountState, fills: { client_id: string; status: string }[]) => Decision[]) {
    return this.sim.run((i, bar, fills, s) => {
      this.cursor = i;
      this.lastFills = new Map(
        fills.map((f) => [
          f.client_id,
          {
            clientId: f.client_id,
            status: f.status === "filled" ? ("filled" as const) : ("rejected" as const),
            filledQty: 0,
            avgPrice: 0,
          },
        ]),
      );
      const account: AccountState = {
        cashUsd: s.cash,
        positionQty: s.qty,
        equityUsd: s.equityAt(bar.c),
        barsSeen: i + 1,
      };
      const decisions = decide(toBar(bar), account, fills);
      this.pendingOrders = [];
      for (const d of decisions) void this.place(d);
      return this.pendingOrders;
    });
  }
}

function toBar(b: SimBar): Bar {
  return { ts: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: 0 };
}
