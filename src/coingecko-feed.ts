// coingecko-feed.ts — CoinGecko data layer (Long Tail entry, added 2026-12-09).
// Provides (a) OHLC bars compatible with the strategy's Bar type so the
// backtest/live loops can run on CoinGecko data alongside the Coinbase layer,
// and (b) long-tail market snapshots (trending + markets) consumed by
// long-tail-radar.ts.
//
// Key handling: the CoinGecko API key is read from the COINGECKO_API_KEY
// environment variable only — never committed. With a Demo/Analyst key the
// requests go to api.coingecko.com with the x-cg-demo-api-key header; a Pro
// key (COINGECKO_PRO=1) uses pro-api.coingecko.com with x-cg-pro-api-key.
// Without a key the module still runs in keyless mode against the public
// endpoints (rate-limited), which is enough for smoke tests.
import type { Bar } from "./strategy-core.ts";

const KEY = process.env.COINGECKO_API_KEY ?? "";
const PRO = process.env.COINGECKO_PRO === "1";
const BASE = PRO ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";

function headers(): Record<string, string> {
  const h: Record<string, string> = { "User-Agent": "polar-cipher-solana/0.2" };
  if (KEY) h[PRO ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = KEY;
  return h;
}

async function cgGet<T>(path: string): Promise<T> {
  let lastErr: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${BASE}${path}`, { headers: headers() });
      if (res.status === 429) throw new Error("coingecko 429 rate-limited");
      if (!res.ok) throw new Error(`coingecko ${res.status} ${path}`);
      return (await res.json()) as T;
    } catch (e) {
      lastErr = e as Error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw lastErr ?? new Error("coingecko request failed");
}

/** CoinGecko coin id for the majors the strategy trades. */
export const COINGECKO_IDS: Record<string, string> = {
  BTC: "bitcoin",
  ETH: "ethereum",
  SOL: "solana",
  BNB: "binancecoin",
  XRP: "ripple",
};

/**
 * OHLC bars from CoinGecko /coins/{id}/ohlc. Granularity is chosen by the
 * API from the day window (1d→30m, 7-30d→4h, 31d+→4d); bars are returned
 * ascending, deduped, in the strategy's Bar shape (volume is not provided
 * by this endpoint and is reported as 0).
 */
export async function fetchCoinGeckoBars(coinId = "bitcoin", days = 7): Promise<Bar[]> {
  const rows = await cgGet<number[][]>(`/coins/${coinId}/ohlc?vs_currency=usd&days=${days}`);
  const bars: Bar[] = rows.map((r) => ({
    ts: r[0]!,
    open: r[1]!,
    high: r[2]!,
    low: r[3]!,
    close: r[4]!,
    volume: 0,
  }));
  bars.sort((a, b) => a.ts - b.ts);
  return bars.filter((b, i) => i === 0 || b.ts !== bars[i - 1]!.ts);
}

/** Latest USD price via /simple/price. */
export async function fetchCoinGeckoPrice(coinId = "bitcoin"): Promise<number> {
  const body = await cgGet<Record<string, { usd: number }>>(
    `/simple/price?ids=${coinId}&vs_currencies=usd`,
  );
  const px = body[coinId]?.usd;
  if (typeof px !== "number") throw new Error(`coingecko price missing for ${coinId}`);
  return px;
}

export interface MarketRow {
  id: string;
  symbol: string;
  name: string;
  current_price: number;
  market_cap: number;
  total_volume: number;
  price_change_percentage_24h: number | null;
  price_change_percentage_7d_in_currency?: number | null;
  circulating_supply: number | null;
  last_updated: string;
}

/** Top-N markets snapshot (market-cap order) with 24h/7d change fields. */
export async function fetchMarkets(perPage = 100, page = 1): Promise<MarketRow[]> {
  return cgGet<MarketRow[]>(
    `/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${perPage}&page=${page}` +
      `&price_change_percentage=24h,7d`,
  );
}

export interface TrendingCoin {
  id: string;
  symbol: string;
  name: string;
  market_cap_rank: number | null;
  score: number;
}

/** Trending search coins — the long-tail discovery input for the radar. */
export async function fetchTrending(): Promise<TrendingCoin[]> {
  const body = await cgGet<{ coins: { item: TrendingCoin }[] }>(`/search/trending`);
  return body.coins.map((c) => c.item);
}
