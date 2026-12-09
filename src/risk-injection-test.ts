// risk-injection-test.ts — Day-2 risk-brake injection test (2026-12-06).
//
// Drives the REAL stack (PolarCipherStrategy + DevnetVenue + DecisionLog)
// with synthetic 1m bars and injects drawdowns through price, then asserts
// the three brakes behave as documented:
//
//   Scenario 1 (hard brake, isolated): enter on a swing confirm, run the
//   price up so equity peaks, then gap down -6% in ONE bar. Equity DD
//   crosses 4.5% while holding -> the strategy must flatten everything on
//   that bar (sell_frac 1.0) and refuse new entries for the 150-bar brake
//   cooldown, even when a fresh arm+confirm setup appears. After the
//   cooldown, the same setup must trade again.
//
//   Scenario 2 (soft brake + loss-streak gate): enter, exit at a loss so
//   equity DD sits in the 1.5%..4.5% soft band. A capitulation confirm
//   (armed drop >= 175bp) must still enter (the documented exception); a
//   second losing exit arms the loss-streak stand-down, under which a
//   shallow confirm (armed drop < 175bp) must be refused, while a fresh
//   capitulation confirm that reclaims the slow average must enter.
//
// Bars are deterministic; no network. The decision log written here is the
// same JSONL the demo shows on screen (logs/risk-test-2026-12-06.jsonl).
// Exit code 0 only if every assertion passes.
import { PolarCipherStrategy } from "./strategy.ts";
import { DevnetVenue } from "./solana/devnet-venue.ts";
import { DecisionLog } from "./decision-log.ts";
import type { Bar, Decision } from "./strategy-core.ts";

const WARMUP = 300;
const T0 = Date.UTC(2026, 11, 6, 0, 0, 0);

function bar(ts: number, open: number, close: number): Bar {
  return {
    ts,
    open,
    close,
    high: Math.max(open, close) * 1.0002,
    low: Math.min(open, close) * 0.9998,
    volume: 1,
  };
}

/** Build bars from close-price segments: [bars, endClose] linear ramps. */
function buildBars(segments: [number, number][], startClose = 100): Bar[] {
  const bars: Bar[] = [];
  let prev = startClose;
  let ts = T0;
  for (const [n, end] of segments) {
    for (let k = 1; k <= n; k++) {
      const close = prev + ((end - prev) * k) / n;
      bars.push(bar(ts, bars.length ? bars[bars.length - 1]!.close : startClose, close));
      ts += 60_000;
    }
    prev = end;
  }
  return bars;
}

interface RunResult {
  decisionsByBar: Map<number, Decision[]>;
  equityByBar: number[];
  positionByBar: number[];
  logPath: string;
}

async function runScenario(name: string, bars: Bar[]): Promise<RunResult> {
  const venue = new DevnetVenue(1000);
  const strat = new PolarCipherStrategy(WARMUP);
  const logPath = `logs/risk-test-${name}.jsonl`;
  const log = new DecisionLog(logPath);
  venue.seedBars(bars.slice(0, WARMUP));
  const empty = await venue.getAccount();
  for (let i = 0; i < WARMUP; i++) strat.decide(bars[i]!, empty, []);

  const decisionsByBar = new Map<number, Decision[]>();
  const equityByBar: number[] = [];
  const positionByBar: number[] = [];
  for (let i = WARMUP; i < bars.length; i++) {
    const b = bars[i]!;
    const quote = { source: "risk-test-synthetic", price: b.close, slot: 530_000_000 + i };
    const fills = venue.appendBar(b, quote);
    const account = await venue.getAccount();
    const out = strat.decide(b, account, fills);
    for (const d of out) await venue.place(d);
    if (out.length) decisionsByBar.set(i, out);
    equityByBar.push(account.equityUsd);
    positionByBar.push(account.positionQty);
    log.record({ barIndex: i, symbol: "BTC-PERP", bar: b, quote, account, decisions: out });
  }
  return { decisionsByBar, equityByBar, positionByBar, logPath };
}

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}
function buysIn(r: RunResult, from: number, to: number): number[] {
  const hits: number[] = [];
  for (const [i, ds] of r.decisionsByBar) {
    if (i >= from && i < to && ds.some((d) => d.kind === "buy_usd")) hits.push(i);
  }
  return hits;
}
function sellsIn(r: RunResult, from: number, to: number): { bar: number; frac: number; tag: string }[] {
  const hits: { bar: number; frac: number; tag: string }[] = [];
  for (const [i, ds] of r.decisionsByBar) {
    if (i < from || i >= to) continue;
    for (const d of ds) if (d.kind === "sell_frac") hits.push({ bar: i, frac: d.frac, tag: d.tag });
  }
  return hits;
}

// ---------------- Scenario 1: hard brake ----------------
// Segment map (bar index = WARMUP + offset):
//  warmup 300 @100 | arm drop 12 ->99.15 | confirm rise 14 ->99.85 (entry)
//  run-up 30 ->108 | GAP 1 ->101.5 (-6.0%) | settle 2 ->101.7
//  brake-window setup: drop 8 ->100.8, rise 12 ->101.6 (must NOT enter)
//  flat pad 140 @101.6 (no confirm possible: c == s10) | post-brake setup:
//  drop 8 ->100.7, rise 12 ->101.5 (must enter; brake ended at gap+150)
const s1Segs: [number, number][] = [
  [300, 100],
  [12, 99.15],
  [14, 99.85],
  [30, 108],
  [1, 101.5],
  [2, 101.7],
  [8, 100.8],
  [12, 101.6],
  [140, 101.6],
  [8, 100.7],
  [12, 101.5],
];
const s1 = await runScenario("hard-brake", buildBars(s1Segs));
const gapBar = 300 + 12 + 14 + 30; // index of the gap bar
const entryBuys = buysIn(s1, 312, gapBar);
check("S1 entry happens before the gap", entryBuys.length > 0, `buys at bars ${entryBuys.join(",")}`);
const peakEq = Math.max(...s1.equityByBar.slice(0, gapBar - WARMUP));
const gapEq = s1.equityByBar[gapBar - WARMUP]!;
const gapDd = ((peakEq - gapEq) / peakEq) * 100;
check("S1 gap bar equity drawdown crosses 4.5%", gapDd >= 4.5, `peak $${peakEq.toFixed(2)} -> $${gapEq.toFixed(2)} (${gapDd.toFixed(2)}%)`);
const gapSells = sellsIn(s1, gapBar, gapBar + 1);
check(
  "S1 hard brake flattens everything on the gap bar",
  gapSells.length === 1 && gapSells[0]!.frac === 1,
  JSON.stringify(gapSells),
);
const brakeSetupFrom = gapBar + 3;
const brakeSetupTo = brakeSetupFrom + 20;
check(
  "S1 no entries during the 150-bar brake cooldown",
  buysIn(s1, brakeSetupFrom, brakeSetupTo).length === 0,
  `setup bars ${brakeSetupFrom}-${brakeSetupTo}`,
);
const postFrom = brakeSetupTo + 140;
check(
  "S1 entries resume after the cooldown",
  buysIn(s1, postFrom, postFrom + 20).length > 0,
  `buys at ${buysIn(s1, postFrom, postFrom + 20).join(",")}`,
);

// ---------------- Scenario 2: soft brake / streak gate ----------------
// warmup 300 @100 | arm 12 ->99.15 | confirm 14 ->99.85 (entry #1)
// run-up 10 ->101.5 | decline 18 ->98.6 (trailing/stop exit #1 at a loss;
//   equity DD lands in the 1.5%..4.5% soft band)
// recovery 20 ->100.0: armed drop is still >=175bp, so the capitulation
//   exception MUST let entry #2 in despite the soft brake
// decline 18 ->97.6 (losing exit #2 -> loss streak 2 -> stand-down)
// pad 130 ->98.3 (no entries: down-regime + streak gate)
// shallow setup: drop 8 ->97.5, rise 12 ->98.2 (armed drop ~82bp < 175:
//   must NOT enter under soft brake + stand-down)
// capitulation: drop 10 ->96.35, rise 16 ->99.2 (armed drop ~192bp:
//   MUST enter once price reclaims the slow average)
const s2Segs: [number, number][] = [
  [300, 100],
  [12, 99.15],
  [14, 99.85],
  [10, 101.5],
  [18, 98.6],
  [20, 100.0],
  [18, 97.6],
  [130, 98.3],
  [8, 97.5],
  [12, 98.2],
  [10, 96.35],
  [16, 99.2],
];
const s2 = await runScenario("soft-brake", buildBars(s2Segs));
const s2Entry = buysIn(s2, 324, 348);
check("S2 entry #1 happens", s2Entry.length > 0, `buys at ${s2Entry.join(",")}`);
const s2Exits = sellsIn(s2, 348, 366);
check("S2 losing exit #1 fires on the decline", s2Exits.some((s) => s.frac === 1), JSON.stringify(s2Exits));
const s2Peak = Math.max(...s2.equityByBar.slice(0, 66));
const s2AfterExit = s2.equityByBar[65]!;
const s2Dd = ((s2Peak - s2AfterExit) / s2Peak) * 100;
check("S2 equity drawdown lands in the soft band (1.5%..4.5%)", s2Dd >= 1.5 && s2Dd < 4.5, `peak $${s2Peak.toFixed(2)} -> $${s2AfterExit.toFixed(2)} (${s2Dd.toFixed(2)}%)`);
check("S2 capitulation confirm (>=175bp) enters under soft brake", buysIn(s2, 366, 386).length > 0, `buys at ${buysIn(s2, 366, 386).join(",")}`);
const s2Exits2 = sellsIn(s2, 374, 392);
check("S2 losing exit #2 fires (arms the stand-down)", s2Exits2.some((s) => s.frac === 1), JSON.stringify(s2Exits2));
check("S2 no entries during the pad (down-regime + streak gate)", buysIn(s2, 392, 522).length === 0, `bars 392-522`);
check("S2 shallow confirm (<175bp) refused under stand-down", buysIn(s2, 522, 542).length === 0, `bars 522-542`);
check("S2 capitulation confirm enters again after reclaiming slow average", buysIn(s2, 542, 568).length > 0, `buys at ${buysIn(s2, 542, 568).join(",")}`);

console.log(JSON.stringify({ riskTest: failures === 0 ? "ALL PASS" : `${failures} FAILURES`, logs: [s1.logPath, s2.logPath] }));
if (failures) process.exit(1);
