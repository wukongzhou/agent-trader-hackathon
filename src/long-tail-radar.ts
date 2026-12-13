// long-tail-radar.ts — long-tail token liquidity radar (Long Tail entry).
// Scores CoinGecko market rows for "long-tail" candidates: outside the
// mega-cap head, with enough real volume to trade, positive-but-not-euphoric
// momentum, and a volume/market-cap ratio that signals genuine rotation
// rather than a dead listing. Output rows are plain JSON so the decision
// log can hash and anchor a radar snapshot on Solana exactly like a trade
// decision (see decision-log.ts / solana/anchor.ts).
import type { MarketRow, TrendingCoin } from "./coingecko-feed.ts";

export interface RadarHit {
  id: string;
  symbol: string;
  name: string;
  priceUsd: number;
  marketCapUsd: number;
  volume24hUsd: number;
  /** 24h volume / market cap — rotation intensity. */
  turnover: number;
  change24hPct: number;
  change7dPct: number;
  trending: boolean;
  /** 0..1 composite; higher = stronger long-tail candidate. */
  score: number;
  reasons: string[];
}

export interface RadarOptions {
  /** Skip the mega-cap head (market cap above this is "head", not long tail). */
  maxMarketCapUsd?: number;
  /** Minimum 24h volume for a tradable candidate. */
  minVolumeUsd?: number;
  /** Minimum turnover (volume/mcap) to count as rotating. */
  minTurnover?: number;
  /** Momentum band: exclude crashes and blow-off tops. */
  minChange24hPct?: number;
  maxChange24hPct?: number;
}

const DEFAULTS: Required<RadarOptions> = {
  maxMarketCapUsd: 2_000_000_000,
  minVolumeUsd: 1_000_000,
  minTurnover: 0.05,
  minChange24hPct: -5,
  maxChange24hPct: 40,
};

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

/** Score one market row; returns null when it fails a hard filter. */
export function scoreRow(
  row: MarketRow,
  trendingIds: Set<string>,
  opts: RadarOptions = {},
): RadarHit | null {
  const o = { ...DEFAULTS, ...opts };
  const change24h = row.price_change_percentage_24h ?? 0;
  const change7d = row.price_change_percentage_7d_in_currency ?? 0;
  if (row.market_cap <= 0 || row.market_cap > o.maxMarketCapUsd) return null;
  if (row.total_volume < o.minVolumeUsd) return null;
  const turnover = row.total_volume / row.market_cap;
  if (turnover < o.minTurnover) return null;
  if (change24h < o.minChange24hPct || change24h > o.maxChange24hPct) return null;

  const reasons: string[] = [];
  // Turnover: 0.05 → 0, 0.5+ → 1 (log-ish via sqrt for diminishing returns).
  const turnoverScore = clamp01(Math.sqrt((turnover - o.minTurnover) / 0.45));
  if (turnover >= 0.2) reasons.push(`high turnover ${turnover.toFixed(2)}`);
  // Momentum: sweet spot is a firm but not vertical 24h move.
  const momentumScore = clamp01(1 - Math.abs(change24h - 8) / 32);
  if (change24h >= 3 && change24h <= 20) reasons.push(`firm 24h momentum +${change24h.toFixed(1)}%`);
  // 7d confirmation: trend agrees with the day move.
  const trendScore = clamp01(0.5 + change7d / 60);
  if (change7d > 10) reasons.push(`7d trend +${change7d.toFixed(1)}%`);
  const trending = trendingIds.has(row.id);
  if (trending) reasons.push("CoinGecko trending search");

  const score =
    0.4 * turnoverScore + 0.3 * momentumScore + 0.2 * trendScore + (trending ? 0.1 : 0);
  return {
    id: row.id,
    symbol: row.symbol.toUpperCase(),
    name: row.name,
    priceUsd: row.current_price,
    marketCapUsd: row.market_cap,
    volume24hUsd: row.total_volume,
    turnover: Number(turnover.toFixed(4)),
    change24hPct: Number(change24h.toFixed(2)),
    change7dPct: Number(change7d.toFixed(2)),
    trending,
    score: Number(score.toFixed(4)),
    reasons,
  };
}

/** Run the radar over a markets snapshot; hits sorted by score desc. */
export function runRadar(
  rows: MarketRow[],
  trending: TrendingCoin[] = [],
  opts: RadarOptions = {},
): RadarHit[] {
  const trendingIds = new Set(trending.map((t) => t.id));
  return rows
    .map((r) => scoreRow(r, trendingIds, opts))
    .filter((h): h is RadarHit => h !== null)
    .sort((a, b) => b.score - a.score);
}

/** Snapshot object shaped for the decision log (hashable, anchorable). */
export function radarSnapshot(hits: RadarHit[], nowMs = Date.now()): Record<string, unknown> {
  return {
    kind: "long-tail-radar",
    ts: nowMs,
    source: "coingecko",
    hits: hits.slice(0, 10),
  };
}
