// Shim of the make.fun bars SDK surface used by polar-cipher-reference.ts,
// driving the SAME PaperSim as the port backtest so the two implementations
// can be compared trade-for-trade on the dev window.
import { loadDevBars } from "../../src/bars.ts";
import { PaperSim, type SimOrder } from "../../src/sim.ts";

export interface BuyInput {
  side: "buy";
  symbol: string;
  notional_quote_units: bigint;
  max_slippage_bps: number;
  client_id: string;
}
export interface SellInput {
  side: "sell";
  symbol: string;
  qty: bigint;
  max_slippage_bps: number;
  client_id: string;
}

const SYMBOL = "CBBTC";

export class BarsState {
  hello = {
    symbols: [{ symbol: SYMBOL }],
    fees: { min_notional_quote_units: "1000000" },
  };
  seq = 0;
  warmingUp = false;
  warmupBars = 0;
  cash = 0n;
  equity = 0n;
  positions = new Map<string, { qty: bigint }>();
  private close = 0;

  set(sim: PaperSim, close: number, seq: number): void {
    this.seq = seq;
    this.close = close;
    this.cash = BigInt(Math.round(sim.cash * 1e6));
    this.equity = BigInt(Math.round(sim.equityAt(close) * 1e6));
    this.positions = new Map([[SYMBOL, { qty: BigInt(Math.round(sim.qty * 1e8)) }]]);
  }

  value(_symbol: string, qty: bigint): bigint {
    return BigInt(Math.round((Number(qty) / 1e8) * this.close * 1e6));
  }
}

export async function runBars(opts: {
  onBatch: (
    state: BarsState,
    batch: { bars: { symbol: string; c: number; h: number }[]; fills: { client_id: string; status: string }[] },
  ) => (BuyInput | SellInput)[];
}): Promise<void> {
  const bars = loadDevBars();
  const sim = new PaperSim(bars, 1.0, 1000.0);
  const state = new BarsState();
  const result = sim.run((i, bar, fills, s) => {
    state.set(s, bar.c, i);
    const heldQty8 = Number(state.positions.get(SYMBOL)!.qty);
    const inputs = opts.onBatch(state, {
      bars: [{ symbol: SYMBOL, c: bar.c, h: bar.h }],
      fills,
    });
    const orders: SimOrder[] = [];
    for (const inp of inputs) {
      if (inp.side === "buy") {
        orders.push({ side: "buy", usd: Number(inp.notional_quote_units) / 1e6, capBps: inp.max_slippage_bps, id: inp.client_id });
      } else {
        orders.push({ side: "sell", frac: heldQty8 > 0 ? Number(inp.qty) / heldQty8 : 0, capBps: inp.max_slippage_bps, id: inp.client_id });
      }
    }
    return orders;
  });
  console.log(JSON.stringify({ impl: "reference", bars: bars.length, ...result }, null, 1));
}
