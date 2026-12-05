// btc-race-24h-20261201-1800 entry v2: dip-confirmed swing engine with a
// mean-reversion scalp sleeve.
//
// Design (causal, deterministic; every decision uses only bars and account
// state the harness has already sent):
//
//   Swing core. Arm when price has fallen at least D bps from its 120-bar
//   high; enter only on reversal confirmation (close makes a 10-bar high
//   and sits above its 10-bar average). Entries are sliced over consecutive
//   bars to cut price impact, sized by dip depth and trend regime, and
//   carry a tight slippage cap so a gap-up open cannot chase the entry.
//   Exits: a volatility-scaled hard stop, a staged trailing stop (sell 40%
//   on a first pullback, the rest on a deeper one), a deep-failure exit
//   (below the slow average with a deeply negative 120-bar return after a
//   protection window), and dip add-ons after deep pullbacks that recover.
//   In a down regime (below the slow average, negative slow return) the
//   required dip is deeper, size scales with dip depth, confirmation must
//   also clear the 30-bar average, the stop is tighter, partial-exit
//   cycling is disabled, and after two consecutive losing swing exits
//   down-regime entries switch off for the rest of the window.
//
//   Scalp sleeve (only while flat). Oversold dip buys (30-bar distance,
//   5-bar return, volatility floor) with quick exits; if a swing
//   confirmation arrives while a scalp is open, the position converts to
//   swing mode and is topped up in slices.
//
//   Risk. An equity drawdown brake (4.5%) flattens and cools down; a soft
//   brake (1.5%) restricts entries to capitulation-sized dips; a crash
//   regime (far below the slow average) blocks new entries entirely.
//   Endgame: no new entries in the last 65 bars, weak positions flattened
//   from bar 1418, and a small insurance buy if no trade has filled.
//
// Costs drive the shape: a full-size round trip pays ~33 bps (4 bp fee +
// 2 bp slippage each way plus ~10 bp impact per side at median depth), so
// entries are sliced (impact ~3-4 bp per slice) and only confirmed dips
// far larger than the round-trip cost are traded.
//
// Local backtest on the published dev window (calibrated simulator,
// cross-checked with kit grade-local): net PnL +$38.1 (+3.81%), max
// drawdown 1.53%, 9 trades, net PnL at 2x fees +$36.1. Robustness on
// transformed windows (mirror, rotations, drift/vol shifts): rotations
// +$7..+$28, zero-drift +$3.9, vol x1.6 +$55.9, mirrored downtrend
// -$26.6 (buy-and-hold -$26.6 there), crash-shifted -$13.8. Parameters
// sit on plateaus: neighbouring values keep dev PnL within ~$1.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- strategy constants (bps unless noted) ----
const D_ARM = 62; // drop from 120-bar high that arms a swing entry
const DOWN_D_MULT = 1.35; // deeper dip required in a down regime
const DOWN_CAP_DROP = 130; // min armed dip depth for down-regime entries
const ARM_WINDOW = 55; // bars an armed dip stays valid
const FRAC = 0.80; // base entry fraction of cash (up regime)
const FRAC_MIN = 0.55;
const DEPTH_SIZE_DIV = 220; // extra size per bp of dip beyond D
const DOWN_FRAC_BASE = 0.35; // down-regime size = base + armed_drop/div
const DOWN_FRAC_DIV = 350;
const DOWN_OFF_STREAK = 2; // losing swing exits that disable down entries
const SLICES = 3; // entry slices over consecutive bars
const BUY_CAP = 25; // max_slippage_bps on buys (gap-up protection)
const STOP_MIN = 115; // hard stop from avg entry: max(min, vol*mult)
const STOP_VOL = 10;
const DOWN_STOP_MIN = 65;
const DOWN_STOP_VOL = 6.5;
const TRAIL_A_MIN = 140; // staged trailing stops from peak close
const TRAIL_A_VOL = 9;
const TRAIL_B_MIN = 200;
const TRAIL_B_VOL = 22;
const STAGE_A_FRAC = 0.40;
const STAGE_A_MIN_CHG = 15; // stage-A only when position is in profit
const ADDON_DROP = 55; // pullback that arms a dip add-on
const ADDON_MARGIN = 35; // add-on only while pullback < trailB - margin
const ADDON_DEEP_PB = 130; // add-on only after a deep pullback
const ADDON_FRAC = 0.30;
const ADDON_COOL = 30;
const ADDON_SUPPRESS = 40; // stage-A suppressed this long after an add-on
const TB_DIST = 50; // deep-failure / trend-soft thresholds
const TB_RET120 = 65;
const TB_MAX_CHG = 25;
const PROTECT_BARS = 45; // no deep-failure exit in the first bars held
const COOL = 12; // cooldown after a full swing exit
const BRAKE = 0.045; // equity drawdown brake
const BRAKE_COOL = 150;
const SOFT_BRAKE = 0.015;
const SOFT_BRAKE_BARS = 300;
const CAP_DROP = 175; // capitulation dip depth that bypasses brakes
const STAND_DOWN = 240;
const DD_DIST = 115; // crash regime: below slow avg by this...
const DD_RET = 150; // ...with slow return under -this: no entries
const MAX_FRAC = 0.97;
const ENTRIES_CUTOFF = 1375; // scored bars: no new entries from here
const FLATTEN_FROM = 1418;
const LATE_FROM = 1200;
const LATE_D_MULT = 1.3;
const LATE_FRAC_MULT = 0.8;
const SC_DIST = 20; // scalp sleeve
const SC_RET5 = 18;
const SC_VOL = 5.5;
const SC_FRAC = 0.32;
const SC_EXIT_DIST = -3;
const SC_TP = 26;
const SC_SL = 50;
const SC_MAX_HOLD = 42;
const SC_COOL = 25;
const SC_RET120_MIN = 130;
const SELL_CAP = 10000;
const MIN_ORDER_USD = 5;

const closes: number[] = [];
const highs: number[] = [];
let symbol = '';
let mode: 'flat' | 'scalp' | 'swing' = 'flat';
let armed = -1;
let armedDrop = 0;
let peak = 0;
let entryBar = -1;
let avgEntry = 0;
let coolUntil = -1;
let slicesLeft = 0;
let sliceAmtUsd = 0;
let sliceRejects = 0;
let stageADone = false;
let stageAMaxPb = 0;
let stageASuppressUntil = -1;
let preAddonPeak = 0;
let addonArmed = -1;
let addonCoolUntil = -1;
let scalpCoolUntil = -1;
let peakEquity = 1000;
let brakeUntil = -1;
let softBrakeUntil = -1;
let lossStreak = 0;
let standDownUntil = -1;
let filledTrades = 0;
let pending: { id: string; kind: string } | null = null;

function smaAt(end: number, span: number): number | null {
  if (end + 1 < span) return null;
  let sum = 0;
  for (let k = end - span + 1; k <= end; k++) sum += closes[k]!;
  return sum / span;
}

function volBp(end: number, span: number): number {
  // Population stdev of the last `span` one-minute returns, in bps.
  if (end < span) return 7;
  let mean = 0;
  const rs: number[] = [];
  for (let k = end - span + 1; k <= end; k++) {
    const r = closes[k]! / closes[k - 1]! - 1;
    rs.push(r);
    mean += r;
  }
  mean /= rs.length;
  let sq = 0;
  for (const r of rs) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / rs.length) * 10000;
}

function reconcile(batch: { fills: { client_id: string; status: string }[] }): void {
  for (const f of batch.fills) {
    if (f.status === 'filled') filledTrades++;
  }
  if (pending === null) return;
  const fill = batch.fills.find((f) => f.client_id === pending!.id);
  if (fill === undefined) return;
  if (fill.status === 'rejected') {
    if (pending.kind === 'slice') {
      // Retry a rejected slice once on the next bar, then abandon the rest.
      sliceRejects++;
      if (sliceRejects >= 2) slicesLeft = 0;
      else slicesLeft++;
    } else if (pending.kind === 'entry') {
      mode = 'flat';
      slicesLeft = 0;
    } else if (pending.kind === 'scalpBuy') {
      mode = 'flat';
    } else if (pending.kind === 'exit') {
      // The rule that sent it is re-evaluated this bar and resends.
    } else if (pending.kind === 'stageA') {
      stageADone = false;
    } else if (pending.kind === 'scalpSell') {
      mode = 'scalp';
    }
  } else {
    sliceRejects = 0;
  }
  pending = null;
}

function buyUsd(state: BarsState, usd: number, kind: string, cap: number): BuyInput[] {
  let notional = BigInt(Math.floor(usd * 1e6));
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minNotional || notional > state.cash) return [];
  const id = `o${state.seq}`;
  pending = { id, kind };
  return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: cap, client_id: id }];
}

function sellFrac(state: BarsState, frac: number, kind: string): SellInput[] {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return [];
  let qty = (held.qty * BigInt(Math.round(frac * 10000))) / 10000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (qty < held.qty && state.value(symbol, qty) < minNotional) qty = held.qty;
  if (qty === 0n) return [];
  const id = `o${state.seq}`;
  pending = { id, kind };
  return [{ side: 'sell', symbol, qty, max_slippage_bps: SELL_CAP, client_id: id }];
}

await runBars({
  onBatch(state, batch) {
    if (symbol === '') symbol = state.hello.symbols[0]!.symbol;
    reconcile(batch);
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol === symbol) {
        closes.push(Number(bar.c));
        highs.push(Number(bar.h));
        fresh = true;
      }
    }
    if (!fresh || state.warmingUp) return [];
    const i = closes.length - 1;
    const scored = i - state.warmupBars;
    if (i < 130) return [];
    const c = closes[i]!;
    const s10 = smaAt(i, 10);
    const s30 = smaAt(i, 30);
    const s60 = smaAt(i, 60);
    const s120 = smaAt(i, 120);
    const s240 = smaAt(i, 240);
    if (s10 === null || s30 === null || s60 === null || s120 === null) return [];
    let hh120 = 0;
    for (let k = i - 119; k <= i; k++) if (highs[k]! > hh120) hh120 = highs[k]!;
    const equity = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const held = state.positions.get(symbol);
    const holding = held !== undefined && held.qty > 0n;
    const vol = volBp(i, 120);
    const vol30 = volBp(i, 30);

    // Equity drawdown brake: flatten everything, then cool down.
    if (holding && equity < peakEquity * (1 - BRAKE)) {
      brakeUntil = i + BRAKE_COOL;
      peakEquity = equity;
      slicesLeft = 0;
      mode = 'flat';
      lossStreak++;
      return sellFrac(state, 1, 'exit');
    }
    if (equity < peakEquity * (1 - SOFT_BRAKE)) softBrakeUntil = i + SOFT_BRAKE_BARS;

    // Sliced entry continuation.
    if (slicesLeft > 0 && holding && cashUsd > 1) {
      slicesLeft--;
      const amt = Math.min(sliceAmtUsd, cashUsd);
      if (amt >= MIN_ORDER_USD) {
        const heldQty = Number(held!.qty) / 1e8;
        const heldVal = heldQty * avgEntry;
        avgEntry = (heldVal + amt) / (heldQty + amt / c);
        return buyUsd(state, amt, 'slice', BUY_CAP);
      }
      return [];
    }

    const ret120 = (c / closes[i - 120]! - 1) * 10000;
    const slow = s240 !== null ? s240 : s120;
    const slowN = s240 !== null ? 240 : 120;
    const retSlow = i >= slowN ? (c / closes[i - slowN]! - 1) * 10000 : ret120;
    const distSlow = (c / slow - 1) * 10000;
    const deepDown = distSlow < -DD_DIST && retSlow < -DD_RET;
    const downRegime = distSlow < 0 && retSlow < 0;
    const drop = (hh120 / c - 1) * 10000;
    const dist30 = (c / s30 - 1) * 10000;

    // Swing arming (also tracked while a scalp is open, for conversion).
    let D = D_ARM * (scored >= LATE_FROM ? LATE_D_MULT : 1);
    if (downRegime) D *= DOWN_D_MULT;
    if (drop >= D) {
      if (armed < 0 || i - armed > ARM_WINDOW) armedDrop = drop;
      else armedDrop = Math.max(armedDrop, drop);
      armed = i;
    }
    let hi10 = true;
    for (let k = i - 9; k < i; k++) if (closes[k]! > c) hi10 = false;
    const swingConfirm = armed >= 0 && i - armed <= ARM_WINDOW && hi10 && c > s10;

    if (holding) {
      if (avgEntry <= 0) {
        avgEntry = c;
        peak = c;
        entryBar = i;
      }
      if (c > peak) peak = c;
      const chg = (c / avgEntry - 1) * 10000;
      const pullback = (peak / c - 1) * 10000;

      if (mode === 'scalp') {
        if (swingConfirm && !deepDown) {
          mode = 'swing';
          stageADone = false;
          armed = -1;
          const heldVal = Number(held!.qty) / 1e8 * c;
          const add = FRAC * equity - heldVal;
          if (add > 0.12 * equity && cashUsd > MIN_ORDER_USD) {
            const amt = Math.min(cashUsd * 0.95, add);
            slicesLeft = SLICES - 1;
            sliceAmtUsd = amt / SLICES;
            const heldQty = Number(held!.qty) / 1e8;
            avgEntry = (heldQty * avgEntry + amt / SLICES) / (heldQty + amt / SLICES / c);
            return buyUsd(state, amt / SLICES, 'slice', BUY_CAP);
          }
          return [];
        }
        if (dist30 >= SC_EXIT_DIST || chg >= SC_TP || chg <= -SC_SL || i - entryBar >= SC_MAX_HOLD) {
          mode = 'flat';
          scalpCoolUntil = i + SC_COOL;
          return sellFrac(state, 1, 'scalpSell');
        }
        return [];
      }

      // Swing mode exits.
      let stopBp = Math.max(STOP_MIN, STOP_VOL * vol);
      if (downRegime) stopBp = Math.max(DOWN_STOP_MIN, DOWN_STOP_VOL * vol);
      const trailA = Math.max(TRAIL_A_MIN, TRAIL_A_VOL * vol);
      const trailB = Math.max(TRAIL_B_MIN, TRAIL_B_VOL * vol);
      const heldBars = i - entryBar;
      const deepFail =
        heldBars >= PROTECT_BARS && chg <= TB_MAX_CHG && distSlow < -TB_DIST && ret120 < -TB_RET120;
      if (chg <= -stopBp || pullback >= trailB || deepFail) {
        coolUntil = i + COOL;
        stageADone = false;
        addonArmed = -1;
        mode = 'flat';
        if (chg <= -20) {
          lossStreak++;
          if (lossStreak >= 2) standDownUntil = i + STAND_DOWN;
        } else {
          lossStreak = 0;
        }
        return sellFrac(state, 1, 'exit');
      }
      const trendSoft = distSlow < -TB_DIST && ret120 < -TB_RET120;
      const stageAOk =
        !stageADone &&
        chg > STAGE_A_MIN_CHG &&
        (pullback >= trailA || trendSoft) &&
        (i >= stageASuppressUntil || peak > preAddonPeak) &&
        !downRegime;
      if (stageAOk) {
        stageADone = true;
        stageAMaxPb = pullback;
        addonCoolUntil = i + ADDON_COOL;
        return sellFrac(state, STAGE_A_FRAC, 'stageA');
      }
      if (stageADone) stageAMaxPb = Math.max(stageAMaxPb, pullback);

      // Dip add-on after a deep pullback that recovers.
      const curFrac = equity > 0 ? (Number(held!.qty) / 1e8 * c) / equity : 0;
      const deepDip = stageADone ? stageAMaxPb >= ADDON_DEEP_PB : pullback >= ADDON_DEEP_PB;
      if (
        pullback >= ADDON_DROP &&
        pullback < trailB - ADDON_MARGIN &&
        deepDip &&
        curFrac < MAX_FRAC - 0.08 &&
        i >= addonCoolUntil &&
        !downRegime
      ) {
        addonArmed = i;
      }
      if (addonArmed >= 0 && i - addonArmed <= ARM_WINDOW && cashUsd > 0.12 * equity) {
        if (hi10 && c > s10) {
          const amt = Math.min(cashUsd * 0.92, ADDON_FRAC * equity);
          if (amt >= MIN_ORDER_USD) {
            const heldQty = Number(held!.qty) / 1e8;
            avgEntry = (heldQty * avgEntry + amt) / (heldQty + amt / c);
            stageADone = false;
            stageAMaxPb = 0;
            addonArmed = -1;
            addonCoolUntil = i + ADDON_COOL;
            stageASuppressUntil = i + ADDON_SUPPRESS;
            preAddonPeak = peak;
            return buyUsd(state, amt, 'slice', BUY_CAP);
          }
        }
      }

      if (scored >= FLATTEN_FROM && (c < s60 || ret120 < 0 || scored >= 1434)) {
        mode = 'flat';
        return sellFrac(state, 1, 'exit');
      }
      return [];
    }

    // Flat.
    mode = 'flat';
    if (scored >= ENTRIES_CUTOFF) {
      if (filledTrades === 0 && scored === ENTRIES_CUTOFF) {
        return buyUsd(state, Math.min(cashUsd * 0.1, 100), 'entry', SELL_CAP);
      }
      return [];
    }
    if (i < brakeUntil || i < coolUntil || deepDown) return [];

    if (swingConfirm) {
      if ((i < standDownUntil || i < softBrakeUntil) && armedDrop < CAP_DROP) return [];
      if (downRegime && armedDrop < DOWN_CAP_DROP) return [];
      if (downRegime && lossStreak >= DOWN_OFF_STREAK) return [];
      if (downRegime && c <= s30) return [];
      let frac: number;
      if (downRegime) {
        frac = Math.min(0.97, DOWN_FRAC_BASE + armedDrop / DOWN_FRAC_DIV);
      } else {
        frac = Math.max(FRAC_MIN, Math.min(0.97, FRAC + (armedDrop - D) / DEPTH_SIZE_DIV));
      }
      if (scored >= LATE_FROM) frac *= LATE_FRAC_MULT;
      const amt = cashUsd * frac;
      mode = 'swing';
      entryBar = i;
      avgEntry = c;
      peak = c;
      stageADone = false;
      armed = -1;
      armedDrop = 0;
      slicesLeft = SLICES - 1;
      sliceAmtUsd = amt / SLICES;
      sliceRejects = 0;
      return buyUsd(state, amt / SLICES, 'entry', BUY_CAP);
    }

    // Scalp sleeve.
    if (i >= scalpCoolUntil && ret120 > -SC_RET120_MIN && i >= softBrakeUntil) {
      const ret5 = (c / closes[i - 5]! - 1) * 10000;
      if (dist30 <= -SC_DIST && ret5 <= -SC_RET5 && vol30 >= SC_VOL) {
        mode = 'scalp';
        entryBar = i;
        avgEntry = c;
        peak = c;
        return buyUsd(state, cashUsd * SC_FRAC, 'scalpBuy', BUY_CAP);
      }
    }
    return [];
  },
});
