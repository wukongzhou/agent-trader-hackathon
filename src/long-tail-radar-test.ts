// long-tail-radar-test.ts — offline smoke test for the radar scoring.
// Run: bun run src/long-tail-radar-test.ts   (no network, no key needed)
import { runRadar, radarSnapshot, scoreRow } from "./long-tail-radar.ts";
import type { MarketRow } from "./coingecko-feed.ts";

function row(partial: Partial<MarketRow>): MarketRow {
  return {
    id: "x",
    symbol: "x",
    name: "X",
    current_price: 1,
    market_cap: 100_000_000,
    total_volume: 10_000_000,
    price_change_percentage_24h: 5,
    price_change_percentage_7d_in_currency: 12,
    circulating_supply: null,
    last_updated: "2026-12-09T00:00:00Z",
    ...partial,
  };
}

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name}`);
  }
}

// Mega-cap head is excluded even with great numbers.
check("head excluded", scoreRow(row({ market_cap: 900_000_000_000 }), new Set()) === null);
// Dead listing (turnover too low) excluded.
check("low turnover excluded", scoreRow(row({ total_volume: 100_000 }), new Set()) === null);
// Blow-off top excluded.
check("blow-off excluded", scoreRow(row({ price_change_percentage_24h: 120 }), new Set()) === null);
// Crash excluded.
check("crash excluded", scoreRow(row({ price_change_percentage_24h: -30 }), new Set()) === null);
// Healthy long-tail candidate passes and scores in range.
const hit = scoreRow(row({ id: "good", symbol: "good" }), new Set(["good"]));
check("candidate passes", hit !== null);
check("score in 0..1", hit !== null && hit.score > 0 && hit.score <= 1);
check("trending flagged", hit?.trending === true);
check("reasons present", (hit?.reasons.length ?? 0) >= 2);

// Sorting: stronger turnover+momentum outranks weaker.
const hits = runRadar(
  [
    row({ id: "weak", total_volume: 6_000_000, price_change_percentage_24h: 1 }),
    row({ id: "strong", total_volume: 40_000_000, price_change_percentage_24h: 9 }),
  ],
  [],
);
check("two hits", hits.length === 2);
check("strong first", hits[0]?.id === "strong");

// Snapshot is JSON-serialisable and capped at 10 hits.
const snap = radarSnapshot(hits, 123);
check("snapshot kind", snap.kind === "long-tail-radar");
check("snapshot json", JSON.stringify(snap).length > 0);

console.log(`long-tail-radar-test: ${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
