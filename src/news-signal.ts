// news-signal.ts — news-event entry gate (Day-2 build, 2026-12-06).
//
// The strategy core is frozen (acceptance-gated), so the news layer wraps
// it instead of modifying it: when a high-severity news event lands, new
// entries (buy_usd) pause for a short window while exits keep flowing.
// Every blocked entry is written to the decision log and anchored like
// any other decision, so "the bot sat out the headline" is auditable too.
//
// Input format (JSONL, one event per line):
//   {"ts": 1796500000000, "headline": "...", "severity": "high", "source": "..."}
// ts may be ms-epoch or an ISO string. severity: "high" blocks entries;
// anything else is recorded but does not block. The user's news platform
// exports its event stream to this shape; the gate itself is source-blind.
import { readFileSync } from "node:fs";
import type { Decision } from "./strategy-core.ts";

export interface NewsEvent {
  ts: number; // ms epoch
  headline: string;
  severity: string;
  source: string;
}

export function parseNewsEvents(text: string): NewsEvent[] {
  const events: NewsEvent[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    const ts = typeof raw.ts === "number" ? raw.ts : Date.parse(String(raw.ts ?? ""));
    if (!Number.isFinite(ts)) throw new Error(`news event missing valid ts: ${trimmed.slice(0, 80)}`);
    events.push({
      ts,
      headline: String(raw.headline ?? ""),
      severity: String(raw.severity ?? "normal"),
      source: String(raw.source ?? ""),
    });
  }
  return events.sort((a, b) => a.ts - b.ts);
}

export function loadNewsEvents(path: string): NewsEvent[] {
  return parseNewsEvents(readFileSync(path, "utf8"));
}

export interface GateResult {
  blocked: boolean;
  event: NewsEvent | null;
  windowMin: number;
}

export class NewsGate {
  constructor(
    private events: NewsEvent[],
    private windowMin = 30,
  ) {}

  /** Is a high-severity event inside [barTs - window, barTs]? */
  check(barTs: number): GateResult {
    const windowMs = this.windowMin * 60_000;
    let latest: NewsEvent | null = null;
    for (const e of this.events) {
      if (e.ts > barTs) break;
      if (e.severity === "high" && barTs - e.ts < windowMs) latest = e;
    }
    return { blocked: latest !== null, event: latest, windowMin: this.windowMin };
  }
}

/** Split decisions into kept vs news-blocked. Only buy_usd can be blocked. */
export function applyNewsGate(
  decisions: Decision[],
  gate: GateResult,
): { kept: Decision[]; blocked: Decision[] } {
  if (!gate.blocked) return { kept: decisions, blocked: [] };
  const kept: Decision[] = [];
  const blocked: Decision[] = [];
  for (const d of decisions) (d.kind === "buy_usd" ? blocked : kept).push(d);
  return { kept, blocked };
}
