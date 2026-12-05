// demo-loop.ts — run Polar Cipher through the VenueAdapter interface
// (PaperVenue) and assert it reproduces the direct backtest exactly.
// This is the shared demo core for routes A (Uniswap) and B (Solana):
// swap PaperVenue for the venue adapter, keep this loop.
import { loadDevBars } from "./bars.ts";
import { PaperVenue } from "./paper-venue.ts";
import { PolarCipherStrategy } from "./strategy.ts";

const bars = loadDevBars();
const venue = new PaperVenue(bars);
const strat = new PolarCipherStrategy(0);

const result = venue.runLoop((bar, account, fills) => strat.decide(bar, account, fills));

const expected = { pnl: 38.063203, maxdd: 0.01535, trades: 8 };
const ok =
  Math.abs(result.pnl - expected.pnl) < 1e-4 &&
  Math.abs(result.maxdd - expected.maxdd) < 1e-4 &&
  result.trades === expected.trades;

console.log(JSON.stringify({ impl: "adapter-loop", ok, pnl: result.pnl, ret: result.ret, maxdd: result.maxdd, trades: result.trades, fees: result.fees }, null, 1));
if (!ok) process.exit(1);
