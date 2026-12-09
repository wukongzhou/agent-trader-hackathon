// price-feed.ts — real 1-minute bars for the strategy.
// Backfill: Coinbase Exchange public candles (free, no key; the same venue
// family the strategy's dev window was recorded on).
// Live: poll the latest candle close and aggregate into wall-clock 1m bars.
// The Drift devnet oracle price is recorded alongside as the on-chain quote
// cross-check (see solana/drift-quotes.ts); bars themselves come from the
// index venue so OHLC is real market data, not oracle ticks.
import type { Bar } from "./strategy-core.ts";

const COINBASE = "https://api.exchange.coinbase.com";

interface CandleRow extends Array<number> {
  0: number; // time (s)
  1: number; // low
  2: number; // high
  3: number; // open
  4: number; // close
  5: number; // volume
}

/** Fetch one candle page with retries (transient proxy/network blips). */
async function fetchCandlePage(url: string): Promise<CandleRow[]> {
  let lastErr: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "polar-cipher-solana/0.1" } });
      if (!res.ok) throw new Error(`coinbase candles ${res.status}`);
      return (await res.json()) as CandleRow[];
    } catch (e) {
      lastErr = e as Error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw lastErr ?? new Error("coinbase candles failed");
}

/** Fetch up to `count` most recent closed 1m bars, ascending by time. */
export async function fetchCoinbaseBars(product = "BTC-USD", count = 400): Promise<Bar[]> {
  const bars: Bar[] = [];
  let end = Math.floor(Date.now() / 1000);
  while (bars.length < count) {
    const start = end - 300 * 60; // Coinbase caps at 300 candles per call
    const url = `${COINBASE}/products/${product}/candles?granularity=60&start=${start}&end=${end}`;
    const rows = await fetchCandlePage(url);
    if (rows.length === 0) break;
    for (const r of rows) {
      bars.push({ ts: r[0] * 1000, open: r[3], high: r[2], low: r[1], close: r[4], volume: r[5] });
    }
    end = start;
  }
  bars.sort((a, b) => a.ts - b.ts);
  // Dedupe by ts (page boundaries overlap) and keep the most recent `count`.
  const deduped = bars.filter((b, i) => i === 0 || b.ts !== bars[i - 1]!.ts);
  return deduped.slice(-count);
}

/** Latest traded price from the public ticker (free, no key). */
export async function fetchCoinbaseTicker(product = "BTC-USD"): Promise<number> {
  const res = await fetch(`${COINBASE}/products/${product}/ticker`, {
    headers: { "User-Agent": "polar-cipher-solana/0.1" },
  });
  if (!res.ok) throw new Error(`coinbase ticker ${res.status}`);
  const body = (await res.json()) as { price: string };
  return Number(body.price);
}

/** Aggregates polled prices into wall-clock-aligned 1m bars. */
export class BarAggregator {
  private current: Bar | null = null;

  /** Feed one price tick; returns the just-closed bar when a minute rolls. */
  tick(price: number, nowMs = Date.now()): Bar | null {
    const minuteStart = Math.floor(nowMs / 60000) * 60000;
    if (this.current === null || this.current.ts < minuteStart) {
      const closed = this.current;
      this.current = { ts: minuteStart, open: price, high: price, low: price, close: price, volume: 0 };
      return closed;
    }
    this.current.high = Math.max(this.current.high, price);
    this.current.low = Math.min(this.current.low, price);
    this.current.close = price;
    return null;
  }
}
