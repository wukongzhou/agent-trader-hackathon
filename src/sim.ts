// sim.ts — paper simulator mirroring the calibrated dev simulator
// (makefun-watch/btc-race-24h-20261201-1800/sim2.py, "bars-replay/v1"):
// orders decided on bar i (knows close[i]) fill at open[i+1] against that
// bar's constant-product pool; buy px = pool px * (1+2bp*fm), sell px =
// pool px * (1-2bp*fm); rejected when the fill px breaches the order's
// max-slippage cap vs close[i]; fees 4bp*fm; final flatten at last close.

export interface SimBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  od: number; // open depth (quote units)
  cd: number; // close depth
}

export type SimOrder =
  | { side: "buy"; usd: number; capBps: number; id: string }
  | { side: "sell"; frac: number; capBps: number; id: string };

export interface SimFill {
  client_id: string;
  status: "filled" | "rejected";
}

export interface SimResult {
  pnl: number;
  ret: number;
  maxdd: number;
  trades: number;
  fees: number;
  rejected: number;
  fillsLog: { side: string; t: number; usd: number; px: number; qty: number }[];
}

export class PaperSim {
  cash: number;
  qty = 0;
  private cost = 0;
  private pending: { order: SimOrder; refClose: number }[] = [];
  fees = 0;
  trades = 0;
  rejected = 0;
  fillsLog: SimResult["fillsLog"] = [];
  private equityCurve: number[] = [];
  private peakEq: number;
  maxdd = 0;

  constructor(
    private bars: SimBar[],
    private fm = 1.0,
    private start = 1000.0,
  ) {
    this.cash = start;
    this.peakEq = start;
  }

  equityAt(close: number): number {
    return this.cash + this.qty * close;
  }

  private fillAtOpen(bar: SimBar): SimFill[] {
    const o = bar.o;
    const D = bar.od;
    let x = D;
    let y = D / o;
    const out: SimFill[] = [];
    for (const { order, refClose } of this.pending) {
      if (order.side === "buy") {
        const notional = Math.min(order.usd, this.cash);
        if (notional < 1.0) {
          this.rejected++;
          out.push({ client_id: order.id, status: "rejected" });
          continue;
        }
        const fee = notional * 0.0004 * this.fm;
        const a = notional - fee;
        const dy = y - (x * y) / (x + a);
        const pxPool = a / dy;
        const px = pxPool * (1 + 0.0002 * this.fm);
        if (px > refClose * (1 + order.capBps / 1e4)) {
          this.rejected++;
          out.push({ client_id: order.id, status: "rejected" });
          continue;
        }
        const qty = a / px;
        x += a;
        y -= dy;
        this.cash -= notional;
        this.qty += qty;
        this.cost += notional;
        this.fees += fee;
        this.trades++;
        this.fillsLog.push({ side: "buy", t: bar.t, usd: notional, px, qty });
        out.push({ client_id: order.id, status: "filled" });
      } else {
        let q = this.qty * order.frac;
        if (q <= 0) {
          this.rejected++;
          out.push({ client_id: order.id, status: "rejected" });
          continue;
        }
        if (q < this.qty && q * refClose < 1.0) q = this.qty;
        const dx = x - (x * y) / (y + q);
        const pxPool = dx / q;
        const px = pxPool * (1 - 0.0002 * this.fm);
        if (px < refClose * (1 - order.capBps / 1e4)) {
          this.rejected++;
          out.push({ client_id: order.id, status: "rejected" });
          continue;
        }
        const proceeds = q * px;
        const fee = proceeds * 0.0004 * this.fm;
        const net = proceeds - fee;
        const fracCost = this.qty > 0 ? q / this.qty : 1.0;
        const basis = this.cost * fracCost;
        x -= dx;
        y += q;
        this.cash += net;
        this.qty -= q;
        this.cost -= basis;
        this.fees += fee;
        this.trades++;
        this.fillsLog.push({ side: "sell", t: bar.t, usd: net, px, qty: q });
        out.push({ client_id: order.id, status: "filled" });
      }
    }
    this.pending = [];
    return out;
  }

  private finalFlatten(): void {
    const bar = this.bars[this.bars.length - 1]!;
    if (this.qty <= 0) return;
    const o = bar.c;
    const D = bar.cd;
    const q = this.qty;
    const factor = 1 + (q * o) / D;
    const px = (o * (1 - 0.0002 * this.fm)) / factor;
    const proceeds = q * px;
    const fee = proceeds * 0.0004 * this.fm;
    const net = proceeds - fee;
    this.cash += net;
    this.qty = 0;
    this.cost = 0;
    this.fees += fee;
    this.fillsLog.push({ side: "flatten", t: bar.t, usd: net, px, qty: q });
  }

  run(decide: (i: number, bar: SimBar, fills: SimFill[], sim: PaperSim) => SimOrder[]): SimResult {
    const n = this.bars.length;
    for (let i = 0; i < n; i++) {
      const bar = this.bars[i]!;
      const fills = this.pending.length ? this.fillAtOpen(bar) : [];
      const eq = this.equityAt(bar.c);
      this.equityCurve.push(eq);
      this.peakEq = Math.max(this.peakEq, eq);
      if (this.peakEq > 0) this.maxdd = Math.max(this.maxdd, (this.peakEq - eq) / this.peakEq);
      if (i < n - 1) {
        const orders = decide(i, bar, fills, this) ?? [];
        this.pending = orders.slice(0, 16).map((order) => ({ order, refClose: bar.c }));
      }
    }
    this.finalFlatten();
    const eq = this.cash;
    this.peakEq = Math.max(this.peakEq, eq);
    this.maxdd = Math.max(this.maxdd, (this.peakEq - eq) / this.peakEq);
    return {
      pnl: eq - this.start,
      ret: (eq - this.start) / this.start,
      maxdd: this.maxdd,
      trades: this.trades,
      fees: this.fees,
      rejected: this.rejected,
      fillsLog: this.fillsLog,
    };
  }
}
