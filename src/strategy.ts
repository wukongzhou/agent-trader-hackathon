// strategy.ts — venue-agnostic port of Polar Cipher (polar-cipher-reference.ts,
// the make.fun BTC 24h entry-v2). The decision state machine is copied
// unchanged; only the harness touchpoints changed:
//   buyUsd / sellFrac  -> emit Decision (see strategy-core.ts)
//   reconcile(batch)   -> reconcile(fills) with the same client-id matching
//   BarsState          -> AccountState floats (cash/equity USD, qty base units)
// Acceptance gate (backtest.ts): on the published dev window this port must
// reproduce the reference backtest (+3.81% net, 1.53% max drawdown, 9 trades)
// and match the reference trade-for-trade under the same simulator.

import type { AccountState, Bar, Decision } from "./strategy-core.ts";

export interface StrategyFill {
  client_id: string;
  status: string; // 'filled' | 'rejected' | ...
}

// ---- strategy constants (bps unless noted; identical to the reference) ----
const D_ARM = 62;
const DOWN_D_MULT = 1.35;
const DOWN_CAP_DROP = 130;
const ARM_WINDOW = 55;
const FRAC = 0.80;
const FRAC_MIN = 0.55;
const DEPTH_SIZE_DIV = 220;
const DOWN_FRAC_BASE = 0.35;
const DOWN_FRAC_DIV = 350;
const DOWN_OFF_STREAK = 2;
const SLICES = 3;
const BUY_CAP = 25;
const STOP_MIN = 115;
const STOP_VOL = 10;
const DOWN_STOP_MIN = 65;
const DOWN_STOP_VOL = 6.5;
const TRAIL_A_MIN = 140;
const TRAIL_A_VOL = 9;
const TRAIL_B_MIN = 200;
const TRAIL_B_VOL = 22;
const STAGE_A_FRAC = 0.40;
const STAGE_A_MIN_CHG = 15;
const ADDON_DROP = 55;
const ADDON_MARGIN = 35;
const ADDON_DEEP_PB = 130;
const ADDON_FRAC = 0.30;
const ADDON_COOL = 30;
const ADDON_SUPPRESS = 40;
const TB_DIST = 50;
const TB_RET120 = 65;
const TB_MAX_CHG = 25;
const PROTECT_BARS = 45;
const COOL = 12;
const BRAKE = 0.045;
const BRAKE_COOL = 150;
const SOFT_BRAKE = 0.015;
const SOFT_BRAKE_BARS = 300;
const CAP_DROP = 175;
const STAND_DOWN = 240;
const DD_DIST = 115;
const DD_RET = 150;
const MAX_FRAC = 0.97;
const ENTRIES_CUTOFF = 1375;
const FLATTEN_FROM = 1418;
const LATE_FROM = 1200;
const LATE_D_MULT = 1.3;
const LATE_FRAC_MULT = 0.8;
const SC_DIST = 20;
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
const MIN_NOTIONAL_USD = 1; // venue minimum order value (reference: min_notional_quote_units)

export class PolarCipherStrategy {
  private closes: number[] = [];
  private highs: number[] = [];
  private mode: "flat" | "scalp" | "swing" = "flat";
  private armed = -1;
  private armedDrop = 0;
  private peak = 0;
  private entryBar = -1;
  private avgEntry = 0;
  private coolUntil = -1;
  private slicesLeft = 0;
  private sliceAmtUsd = 0;
  private sliceRejects = 0;
  private stageADone = false;
  private stageAMaxPb = 0;
  private stageASuppressUntil = -1;
  private preAddonPeak = 0;
  private addonArmed = -1;
  private addonCoolUntil = -1;
  private scalpCoolUntil = -1;
  private peakEquity = 1000;
  private brakeUntil = -1;
  private softBrakeUntil = -1;
  private lossStreak = 0;
  private standDownUntil = -1;
  private filledTrades = 0;
  private pending: { id: string; kind: string } | null = null;

  constructor(private warmupBars = 0) {}

  private smaAt(end: number, span: number): number | null {
    if (end + 1 < span) return null;
    let sum = 0;
    for (let k = end - span + 1; k <= end; k++) sum += this.closes[k]!;
    return sum / span;
  }

  private volBp(end: number, span: number): number {
    if (end < span) return 7;
    let mean = 0;
    const rs: number[] = [];
    for (let k = end - span + 1; k <= end; k++) {
      const r = this.closes[k]! / this.closes[k - 1]! - 1;
      rs.push(r);
      mean += r;
    }
    mean /= rs.length;
    let sq = 0;
    for (const r of rs) sq += (r - mean) * (r - mean);
    return Math.sqrt(sq / rs.length) * 10000;
  }

  private reconcile(fills: StrategyFill[]): void {
    for (const f of fills) {
      if (f.status === "filled") this.filledTrades++;
    }
    if (this.pending === null) return;
    const fill = fills.find((f) => f.client_id === this.pending!.id);
    if (fill === undefined) return;
    if (fill.status === "rejected") {
      if (this.pending.kind === "slice") {
        this.sliceRejects++;
        if (this.sliceRejects >= 2) this.slicesLeft = 0;
        else this.slicesLeft++;
      } else if (this.pending.kind === "entry") {
        this.mode = "flat";
        this.slicesLeft = 0;
      } else if (this.pending.kind === "scalpBuy") {
        this.mode = "flat";
      } else if (this.pending.kind === "exit") {
        // The rule that sent it is re-evaluated this bar and resends.
      } else if (this.pending.kind === "stageA") {
        this.stageADone = false;
      } else if (this.pending.kind === "scalpSell") {
        this.mode = "scalp";
      }
    } else {
      this.sliceRejects = 0;
    }
    this.pending = null;
  }

  private buyUsd(account: AccountState, i: number, usd: number, kind: string, cap: number): Decision[] {
    const usdQ = Math.floor(usd * 1e6) / 1e6;
    if (usdQ < MIN_NOTIONAL_USD || usdQ > account.cashUsd) return [];
    const id = `o${i}`;
    this.pending = { id, kind };
    return [{ kind: "buy_usd", usd: usdQ, maxSlippageBps: cap, tag: kind }];
  }

  private sellFrac(account: AccountState, i: number, frac: number, kind: string): Decision[] {
    const heldQty = account.positionQty;
    if (heldQty <= 0) return [];
    const qty8 = Math.round(heldQty * 1e8);
    let q8 = Math.floor((qty8 * Math.round(frac * 10000)) / 10000);
    const c = this.closes[i]!;
    if (q8 < qty8 && (q8 / 1e8) * c < MIN_NOTIONAL_USD) q8 = qty8;
    if (q8 === 0) return [];
    const id = `o${i}`;
    this.pending = { id, kind };
    return [{ kind: "sell_frac", frac: q8 / qty8, tag: kind }];
  }

  decide(bar: Bar, account: AccountState, fills: StrategyFill[]): Decision[] {
    this.reconcile(fills);
    this.closes.push(bar.close);
    this.highs.push(bar.high);
    const i = this.closes.length - 1;
    if (i < this.warmupBars) return [];
    const scored = i - this.warmupBars;
    if (i < 130) return [];
    const c = this.closes[i]!;
    const s10 = this.smaAt(i, 10);
    const s30 = this.smaAt(i, 30);
    const s60 = this.smaAt(i, 60);
    const s120 = this.smaAt(i, 120);
    const s240 = this.smaAt(i, 240);
    if (s10 === null || s30 === null || s60 === null || s120 === null) return [];
    let hh120 = 0;
    for (let k = i - 119; k <= i; k++) if (this.highs[k]! > hh120) hh120 = this.highs[k]!;
    const equity = account.equityUsd;
    const cashUsd = account.cashUsd;
    if (equity > this.peakEquity) this.peakEquity = equity;
    const heldQty = account.positionQty;
    const holding = heldQty > 0;
    const vol = this.volBp(i, 120);
    const vol30 = this.volBp(i, 30);

    // Equity drawdown brake: flatten everything, then cool down.
    if (holding && equity < this.peakEquity * (1 - BRAKE)) {
      this.brakeUntil = i + BRAKE_COOL;
      this.peakEquity = equity;
      this.slicesLeft = 0;
      this.mode = "flat";
      this.lossStreak++;
      return this.sellFrac(account, i, 1, "exit");
    }
    if (equity < this.peakEquity * (1 - SOFT_BRAKE)) this.softBrakeUntil = i + SOFT_BRAKE_BARS;

    // Sliced entry continuation.
    if (this.slicesLeft > 0 && holding && cashUsd > 1) {
      this.slicesLeft--;
      const amt = Math.min(this.sliceAmtUsd, cashUsd);
      if (amt >= MIN_ORDER_USD) {
        const heldVal = heldQty * this.avgEntry;
        this.avgEntry = (heldVal + amt) / (heldQty + amt / c);
        return this.buyUsd(account, i, amt, "slice", BUY_CAP);
      }
      return [];
    }

    const ret120 = (c / this.closes[i - 120]! - 1) * 10000;
    const slow = s240 !== null ? s240 : s120;
    const slowN = s240 !== null ? 240 : 120;
    const retSlow = i >= slowN ? (c / this.closes[i - slowN]! - 1) * 10000 : ret120;
    const distSlow = (c / slow - 1) * 10000;
    const deepDown = distSlow < -DD_DIST && retSlow < -DD_RET;
    const downRegime = distSlow < 0 && retSlow < 0;
    const drop = (hh120 / c - 1) * 10000;
    const dist30 = (c / s30 - 1) * 10000;

    // Swing arming (also tracked while a scalp is open, for conversion).
    let D = D_ARM * (scored >= LATE_FROM ? LATE_D_MULT : 1);
    if (downRegime) D *= DOWN_D_MULT;
    if (drop >= D) {
      if (this.armed < 0 || i - this.armed > ARM_WINDOW) this.armedDrop = drop;
      else this.armedDrop = Math.max(this.armedDrop, drop);
      this.armed = i;
    }
    let hi10 = true;
    for (let k = i - 9; k < i; k++) if (this.closes[k]! > c) hi10 = false;
    const swingConfirm = this.armed >= 0 && i - this.armed <= ARM_WINDOW && hi10 && c > s10;

    if (holding) {
      if (this.avgEntry <= 0) {
        this.avgEntry = c;
        this.peak = c;
        this.entryBar = i;
      }
      if (c > this.peak) this.peak = c;
      const chg = (c / this.avgEntry - 1) * 10000;
      const pullback = (this.peak / c - 1) * 10000;

      if (this.mode === "scalp") {
        if (swingConfirm && !deepDown) {
          this.mode = "swing";
          this.stageADone = false;
          this.armed = -1;
          const heldVal = heldQty * c;
          const add = FRAC * equity - heldVal;
          if (add > 0.12 * equity && cashUsd > MIN_ORDER_USD) {
            const amt = Math.min(cashUsd * 0.95, add);
            this.slicesLeft = SLICES - 1;
            this.sliceAmtUsd = amt / SLICES;
            this.avgEntry = (heldQty * this.avgEntry + amt / SLICES) / (heldQty + amt / SLICES / c);
            return this.buyUsd(account, i, amt / SLICES, "slice", BUY_CAP);
          }
          return [];
        }
        if (dist30 >= SC_EXIT_DIST || chg >= SC_TP || chg <= -SC_SL || i - this.entryBar >= SC_MAX_HOLD) {
          this.mode = "flat";
          this.scalpCoolUntil = i + SC_COOL;
          return this.sellFrac(account, i, 1, "scalpSell");
        }
        return [];
      }

      // Swing mode exits.
      let stopBp = Math.max(STOP_MIN, STOP_VOL * vol);
      if (downRegime) stopBp = Math.max(DOWN_STOP_MIN, DOWN_STOP_VOL * vol);
      const trailA = Math.max(TRAIL_A_MIN, TRAIL_A_VOL * vol);
      const trailB = Math.max(TRAIL_B_MIN, TRAIL_B_VOL * vol);
      const heldBars = i - this.entryBar;
      const deepFail =
        heldBars >= PROTECT_BARS && chg <= TB_MAX_CHG && distSlow < -TB_DIST && ret120 < -TB_RET120;
      if (chg <= -stopBp || pullback >= trailB || deepFail) {
        this.coolUntil = i + COOL;
        this.stageADone = false;
        this.addonArmed = -1;
        this.mode = "flat";
        if (chg <= -20) {
          this.lossStreak++;
          if (this.lossStreak >= 2) this.standDownUntil = i + STAND_DOWN;
        } else {
          this.lossStreak = 0;
        }
        return this.sellFrac(account, i, 1, "exit");
      }
      const trendSoft = distSlow < -TB_DIST && ret120 < -TB_RET120;
      const stageAOk =
        !this.stageADone &&
        chg > STAGE_A_MIN_CHG &&
        (pullback >= trailA || trendSoft) &&
        (i >= this.stageASuppressUntil || this.peak > this.preAddonPeak) &&
        !downRegime;
      if (stageAOk) {
        this.stageADone = true;
        this.stageAMaxPb = pullback;
        this.addonCoolUntil = i + ADDON_COOL;
        return this.sellFrac(account, i, STAGE_A_FRAC, "stageA");
      }
      if (this.stageADone) this.stageAMaxPb = Math.max(this.stageAMaxPb, pullback);

      // Dip add-on after a deep pullback that recovers.
      const curFrac = equity > 0 ? (heldQty * c) / equity : 0;
      const deepDip = this.stageADone ? this.stageAMaxPb >= ADDON_DEEP_PB : pullback >= ADDON_DEEP_PB;
      if (
        pullback >= ADDON_DROP &&
        pullback < trailB - ADDON_MARGIN &&
        deepDip &&
        curFrac < MAX_FRAC - 0.08 &&
        i >= this.addonCoolUntil &&
        !downRegime
      ) {
        this.addonArmed = i;
      }
      if (this.addonArmed >= 0 && i - this.addonArmed <= ARM_WINDOW && cashUsd > 0.12 * equity) {
        if (hi10 && c > s10) {
          const amt = Math.min(cashUsd * 0.92, ADDON_FRAC * equity);
          if (amt >= MIN_ORDER_USD) {
            this.avgEntry = (heldQty * this.avgEntry + amt) / (heldQty + amt / c);
            this.stageADone = false;
            this.stageAMaxPb = 0;
            this.addonArmed = -1;
            this.addonCoolUntil = i + ADDON_COOL;
            this.stageASuppressUntil = i + ADDON_SUPPRESS;
            this.preAddonPeak = this.peak;
            return this.buyUsd(account, i, amt, "slice", BUY_CAP);
          }
        }
      }

      if (scored >= FLATTEN_FROM && (c < s60 || ret120 < 0 || scored >= 1434)) {
        this.mode = "flat";
        return this.sellFrac(account, i, 1, "exit");
      }
      return [];
    }

    // Flat.
    this.mode = "flat";
    if (scored >= ENTRIES_CUTOFF) {
      if (this.filledTrades === 0 && scored === ENTRIES_CUTOFF) {
        return this.buyUsd(account, i, Math.min(cashUsd * 0.1, 100), "entry", SELL_CAP);
      }
      return [];
    }
    if (i < this.brakeUntil || i < this.coolUntil || deepDown) return [];

    if (swingConfirm) {
      if ((i < this.standDownUntil || i < this.softBrakeUntil) && this.armedDrop < CAP_DROP) return [];
      if (downRegime && this.armedDrop < DOWN_CAP_DROP) return [];
      if (downRegime && this.lossStreak >= DOWN_OFF_STREAK) return [];
      if (downRegime && c <= s30) return [];
      let frac: number;
      if (downRegime) {
        frac = Math.min(0.97, DOWN_FRAC_BASE + this.armedDrop / DOWN_FRAC_DIV);
      } else {
        frac = Math.max(FRAC_MIN, Math.min(0.97, FRAC + (this.armedDrop - D) / DEPTH_SIZE_DIV));
      }
      if (scored >= LATE_FROM) frac *= LATE_FRAC_MULT;
      const amt = cashUsd * frac;
      this.mode = "swing";
      this.entryBar = i;
      this.avgEntry = c;
      this.peak = c;
      this.stageADone = false;
      this.armed = -1;
      this.armedDrop = 0;
      this.slicesLeft = SLICES - 1;
      this.sliceAmtUsd = amt / SLICES;
      this.sliceRejects = 0;
      return this.buyUsd(account, i, amt / SLICES, "entry", BUY_CAP);
    }

    // Scalp sleeve.
    if (i >= this.scalpCoolUntil && ret120 > -SC_RET120_MIN && i >= this.softBrakeUntil) {
      const ret5 = (c / this.closes[i - 5]! - 1) * 10000;
      if (dist30 <= -SC_DIST && ret5 <= -SC_RET5 && vol30 >= SC_VOL) {
        this.mode = "scalp";
        this.entryBar = i;
        this.avgEntry = c;
        this.peak = c;
        return this.buyUsd(account, i, cashUsd * SC_FRAC, "scalpBuy", BUY_CAP);
      }
    }
    return [];
  }
}
