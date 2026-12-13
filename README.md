# Polar Cipher — the perp agent that can't lie about why it traded

An autonomous trading agent that runs the **Polar Cipher** strategy against
Solana perpetual markets: live index bars + on-chain oracle quotes feed a
deterministic decision core; every decision is written to a tamper-evident
JSONL log (signal, account snapshot, risk state, SHA-256 reason hash) so
anyone can audit *why* the agent traded, bar by bar. Most perp bots ask you
to trust a screenshot; this one anchors its reason hashes on Solana, so the
log can be checked against the chain instead of taken on faith.

Built for the Solana Foundation **Perps and Prediction Markets** hackathon
(submission deadline 2026-12-08 16:00 ET).

## Disclosure (what is pre-existing vs built in-window)

- **Pre-existing asset:** the Polar Cipher strategy logic
  (`src/polar-cipher-reference.ts`, `src/final_params.json`) — a BTC
  trend/dip strategy originally built for a 24h paper-trading competition.
  It was ported to a venue-agnostic core (`src/strategy.ts`) and verified
  trade-for-trade against the reference on the published dev window
  (+3.81% net, 1.535% max drawdown, 8 trades — see `src/backtest.ts`).
- **Built during the hackathon window (Dec 1–8):** everything Solana —
  the devnet venue adapter (`src/solana/devnet-venue.ts`), Drift devnet
  oracle quote integration (`src/solana/drift-quotes.ts`), the live loop
  (`src/live-loop.ts`), the decision log (`src/decision-log.ts`), the
  Memo anchoring, the risk-brake injection test, the news entry gate,
  and the demo harness.
- **AI usage:** code was written with an AI coding assistant (Muse);
  strategy parameters were tuned by backtest search in the earlier
  competition and are frozen here.

## How it works

```
Coinbase 1m bars (index) ──> PolarCipherStrategy.decide() ─> Decision[]
Devnet slot (per bar) ─────┘            │
                                        v
                          DevnetVenue (VenueAdapter)
                          simulated perp fills at live index prices
                                        │
                                        v
                          DecisionLog (JSONL, reason-hashed)
                                        │
                                        v
                          Memo anchor tx on Solana devnet
```

Strategy sketch (long-only perp, 1m bars):
- **Swing sleeve:** arms on a ≥62bp pullback from the 120-bar high, enters
  in 3 slices on a 10-bar-high + SMA10 confirmation; exits on volatility
  scaled stops, two-stage trailing take-profit, and a deep-fail rule.
- **Scalp sleeve:** buys 75bp+ dips below SMA30 with RSI-style confirmation,
  exits fast (TP 26bp / SL 50bp / 42-bar cap).
- **Risk brakes:** 4.5% equity-drawdown hard brake (flatten + 150-bar
  cooldown), 1.5% soft brake (entries gated), loss-streak stand-down.
  `bun run risk-test` injects drawdowns through price and asserts all
  three fire as documented — the brake is not a promise, it's in the log.
- **News gate:** with `--news events.jsonl`, high-severity headlines pause
  new entries for 30 minutes (exits always flow); blocked entries are
  logged and anchored like any other decision.

## Run it

```bash
bun install
bun run backtest     # acceptance gate: dev-window replay (+3.81%, 1.535% DD, 8 trades)
bun run demo-loop    # same gate through the VenueAdapter interface
bun run probe        # devnet RPC + Drift oracle quote probe
bun run live -- --replay-only   # backfill + replay recent bars, write decision log
bun run live -- --minutes 10    # live polling session
bun run live -- --minutes 10 --news events.jsonl   # + news entry gate
bun run risk-test               # risk-brake injection test (13 assertions)
bun run news-test               # news-gate unit checks
```

Decision logs land in `logs/decisions-YYYY-MM-DD.jsonl`. News events are
JSONL, one per line: `{"ts": <ms epoch or ISO>, "headline": "...",
"severity": "high"|"normal", "source": "..."}` — only `high` blocks
entries, for 30 minutes after the event.

## Status

- [x] Strategy port verified (backtest + adapter gates green)
- [x] Live quotes feeding the core: Coinbase index 1m bars (real OHLC),
      each bar stamped with the current Solana devnet slot
- [x] Decision log with reason hashes + risk snapshots (JSONL)
- [x] Devnet Memo anchoring of decision hashes — first anchor finalized:
      [tx 5xsME7EK…DhN9e](https://explorer.solana.com/tx/5xsME7EK9WkBH1cXFf3Z6vMHUd7Ank51Wt3YoeVHaGToSCguCYCBKahdaBk92zip5Y8JBk4TzSmZhphs5pxDhN9e?cluster=devnet)
      (slot 529614846); demo wallet funded with 2 devnet SOL
- [x] Risk-brake injection test (`bun run risk-test`, 13/13 assertions:
      hard-brake flatten + 150-bar cooldown, soft-band capitulation
      exception, stand-down shallow-confirm refusal)
- [x] News entry gate (`--news`, `bun run news-test`)
- [x] 6h continuous live run on devnet (2026-12-07, 09:05–15:05 CST):
      14 decisions, 14 Memo anchors finalized, 0 pending, 0 slot failures;
      full anchor list in `logs/anchors-1207.txt`, decision log in
      `logs/decisions-2026-12-07.jsonl` (770 lines). The run survived three
      environment restarts via watchdog resume; every anchor landed.
- [x] Demo video (2:02, `demo/demo.mp4` in this repo; also linked from
      the hackathon submission): hook → problem → end-to-end anchor
      match (log hash vs on-chain Memo) → risk-brake injection → 6h-run
      proof

**Venue note (verified 2026-12-05):** Drift's devnet perp oracles are
frozen (BTC-PERP stuck at $69,000, ~75.8M slots stale; SOL-PERP ~9.5M
slots stale), so no live devnet perp venue exists to execute against.
Fills therefore run on the simulated venue at live index prices
(next-bar-open, slippage-capped, fee-modeled — same semantics as the
backtest simulator), while the audit layer is genuinely on-chain:
decision hashes anchor to Solana devnet via the Memo program. This is
disclosed here rather than dressed up as on-chain execution.

## Long Tail: CoinGecko data layer + long-tail radar (added 2026-12-09)

New functionality built after 2026-12-01 for the Superteam × CoinGecko
Long Tail track (Trading & Financial Markets):

- `src/coingecko-feed.ts` — CoinGecko data layer. OHLC bars
  (`/coins/{id}/ohlc`) in the strategy's `Bar` shape so backtests and the
  live loop can run on CoinGecko data next to the Coinbase layer; latest
  price (`/simple/price`); markets snapshots (`/coins/markets`, 24h/7d
  change fields) and trending search (`/search/trending`) as discovery
  inputs. The API key is read from the `COINGECKO_API_KEY` environment
  variable only (Demo/Analyst via `x-cg-demo-api-key`, Pro via
  `x-cg-pro-api-key` with `COINGECKO_PRO=1`) and is never committed.
- `src/long-tail-radar.ts` — long-tail liquidity radar. Scores CoinGecko
  market rows outside the mega-cap head for tradable long-tail candidates:
  hard filters on market cap, 24h volume, turnover (volume/market-cap)
  and a momentum band that excludes crashes and blow-off tops; composite
  score from turnover, 24h momentum, 7d trend confirmation and trending
  presence, each hit carrying human-readable reasons. Radar snapshots are
  plain JSON shaped for the decision log, so a snapshot hash can anchor
  on Solana through the same Memo audit path as a trade decision.
- `src/long-tail-radar-test.ts` — offline smoke test (12 checks, no
  network or key needed): `bun run radar-test`.

**Role of CoinGecko data:** CoinGecko is the discovery and cross-check
layer — it finds where long-tail rotation is actually happening (volume,
turnover, trending) and supplies independent OHLC/price data for the
majors the strategy trades. **Solana usage:** unchanged audit spine —
every radar snapshot and trade decision is hashed into the JSONL decision
log and anchored to Solana devnet via the Memo program, so the radar's
calls are tamper-evident and reproducible after the fact.

## Repo layout

- `src/strategy.ts` — venue-agnostic Polar Cipher port (frozen logic)
- `src/strategy-core.ts` — Bar / Decision / VenueAdapter contracts
- `src/price-feed.ts` — Coinbase 1m backfill + live bar aggregation
- `src/coingecko-feed.ts` — CoinGecko OHLC / price / markets / trending
- `src/long-tail-radar.ts` — long-tail liquidity radar (Long Tail entry)
- `src/solana/` — Drift devnet quotes, devnet venue adapter, probe
- `src/decision-log.ts` — JSONL audit log
- `src/live-loop.ts` — the running agent
- `src/news-signal.ts` — news-event entry gate (wraps the frozen core)
- `src/risk-injection-test.ts`, `src/news-signal-test.ts` — Day-2 tests
- `src/backtest.ts`, `src/demo-loop.ts` — verification gates
