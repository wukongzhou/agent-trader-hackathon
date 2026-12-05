// backtest.ts — acceptance gate for the Polar Cipher port.
// Runs PolarCipherStrategy on the published dev window under PaperSim and
// prints the result JSON. Gate: net +3.81% (+$38.1 on $1000), max drawdown
// 1.53%, 9 trades (reference header, polar-cipher-reference.ts).
import { loadDevBars } from "./bars.ts";
import { PaperSim, type SimOrder } from "./sim.ts";
import { PolarCipherStrategy } from "./strategy.ts";
import type { AccountState, Bar, Decision } from "./strategy-core.ts";

const bars = loadDevBars();
const strat = new PolarCipherStrategy(0);
const sim = new PaperSim(bars, 1.0, 1000.0);

function toOrders(decisions: Decision[], i: number): SimOrder[] {
  const out: SimOrder[] = [];
  for (const d of decisions) {
    if (d.kind === "buy_usd") out.push({ side: "buy", usd: d.usd, capBps: d.maxSlippageBps, id: `o${i}` });
    else if (d.kind === "sell_frac") out.push({ side: "sell", frac: d.frac, capBps: 10000, id: `o${i}` });
  }
  return out;
}

const result = sim.run((i, bar, fills, s) => {
  const b: Bar = { ts: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: 0 };
  const account: AccountState = {
    cashUsd: s.cash,
    positionQty: s.qty,
    equityUsd: s.equityAt(bar.c),
    barsSeen: i + 1,
  };
  return toOrders(strat.decide(b, account, fills), i);
});

console.log(JSON.stringify({ impl: "port", bars: bars.length, ...result }, null, 1));
