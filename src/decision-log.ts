// decision-log.ts — append-only JSONL decision log for the Solana agent.
// Every bar the loop records the quote it saw, the account/risk snapshot,
// and the strategy's decision; each decision carries a SHA-256 reason hash
// over the canonical inputs so the log is tamper-evident and replayable.
// This is the artifact judges can audit: signal -> decision -> fill -> risk.
import { appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { AccountState, Bar, Decision } from "./strategy-core.ts";

export interface QuoteSnapshot {
  source: string; // e.g. "drift-devnet-oracle" | "coinbase-1m"
  price: number;
  slot?: number; // solana slot the quote was read at, when on-chain
  staleSlots?: number;
}

export interface RiskSnapshot {
  equityUsd: number;
  peakEquityUsd: number;
  drawdownBp: number; // (peak - equity) / peak * 10000
  brake: "none" | "soft" | "hard";
  mode: string; // strategy mode tag when known, else "n/a"
}

export interface LogEntry {
  ts: number; // ms epoch (wall clock at write)
  barTs: number; // bar close time, ms epoch
  barIndex: number;
  symbol: string;
  bar: Bar;
  quote: QuoteSnapshot;
  account: AccountState;
  risk: RiskSnapshot;
  decisions: Decision[];
  reasonHash: string; // sha256 over canonical {bar, account, quote.price, decisions}
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function reasonHash(input: {
  bar: Bar;
  account: AccountState;
  quotePrice: number;
  decisions: Decision[];
}): string {
  return createHash("sha256").update(canonical(input)).digest("hex");
}

export class DecisionLog {
  private peakEquity = 0;

  constructor(private path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  record(input: {
    barIndex: number;
    symbol: string;
    bar: Bar;
    quote: QuoteSnapshot;
    account: AccountState;
    decisions: Decision[];
    mode?: string;
  }): LogEntry {
    if (input.account.equityUsd > this.peakEquity) this.peakEquity = input.account.equityUsd;
    const drawdownBp =
      this.peakEquity > 0 ? ((this.peakEquity - input.account.equityUsd) / this.peakEquity) * 10000 : 0;
    // Mirror of the strategy's brake thresholds (BRAKE 4.5%, SOFT_BRAKE 1.5%)
    // for display only — the strategy remains the source of truth.
    const brake: RiskSnapshot["brake"] = drawdownBp >= 450 ? "hard" : drawdownBp >= 150 ? "soft" : "none";
    const entry: LogEntry = {
      ts: Date.now(),
      barTs: input.bar.ts,
      barIndex: input.barIndex,
      symbol: input.symbol,
      bar: input.bar,
      quote: input.quote,
      account: input.account,
      risk: {
        equityUsd: input.account.equityUsd,
        peakEquityUsd: this.peakEquity,
        drawdownBp,
        brake,
        mode: input.mode ?? "n/a",
      },
      decisions: input.decisions,
      reasonHash: reasonHash({
        bar: input.bar,
        account: input.account,
        quotePrice: input.quote.price,
        decisions: input.decisions,
      }),
    };
    appendFileSync(this.path, JSON.stringify(entry) + "\n");
    return entry;
  }

  /** Append a follow-up record (e.g. on-chain anchor result) keyed by reasonHash. */
  appendRaw(record: Record<string, unknown>): void {
    appendFileSync(this.path, JSON.stringify({ ts: Date.now(), ...record }) + "\n");
  }
}
