# Polar Cipher — Autonomous Perp Agent on Solana

An autonomous trading agent that runs the **Polar Cipher** strategy against
Solana perpetual markets: live index bars + on-chain oracle quotes feed a
deterministic decision core; every decision is written to a tamper-evident
JSONL log (signal, account snapshot, risk state, SHA-256 reason hash) so
anyone can audit *why* the agent traded, bar by bar.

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
  (`src/live-loop.ts`), the decision log (`src/decision-log.ts`), and the
  demo harness.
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
  These are the rules the demo injects a drawdown into to prove live.

## Run it

```bash
bun install
bun run backtest     # acceptance gate: dev-window replay (+3.81%, 1.535% DD, 8 trades)
bun run demo-loop    # same gate through the VenueAdapter interface
bun run probe        # devnet RPC + Drift oracle quote probe
bun run live -- --replay-only   # backfill + replay recent bars, write decision log
bun run live -- --minutes 10    # live polling session
```

Decision logs land in `logs/decisions-YYYY-MM-DD.jsonl`.

## Status

- [x] Strategy port verified (backtest + adapter gates green)
- [x] Live quotes feeding the core: Coinbase index 1m bars (real OHLC),
      each bar stamped with the current Solana devnet slot
- [x] Decision log with reason hashes + risk snapshots (JSONL)
- [x] Devnet Memo anchoring of decision hashes (code complete; demo
      wallet awaiting faucet SOL — anchors log as `unfunded` until then)
- [ ] Risk-brake injection test
- [ ] 6h continuous run + demo video

**Venue note (verified 2026-12-05):** Drift's devnet perp oracles are
frozen (BTC-PERP stuck at $69,000, ~75.8M slots stale; SOL-PERP ~9.5M
slots stale), so no live devnet perp venue exists to execute against.
Fills therefore run on the simulated venue at live index prices
(next-bar-open, slippage-capped, fee-modeled — same semantics as the
backtest simulator), while the audit layer is genuinely on-chain:
decision hashes anchor to Solana devnet via the Memo program. This is
disclosed here rather than dressed up as on-chain execution.

## Repo layout

- `src/strategy.ts` — venue-agnostic Polar Cipher port (frozen logic)
- `src/strategy-core.ts` — Bar / Decision / VenueAdapter contracts
- `src/price-feed.ts` — Coinbase 1m backfill + live bar aggregation
- `src/solana/` — Drift devnet quotes, devnet venue adapter, probe
- `src/decision-log.ts` — JSONL audit log
- `src/live-loop.ts` — the running agent
- `src/backtest.ts`, `src/demo-loop.ts` — verification gates
