// news-signal-test.ts — unit checks for the news entry gate (2026-12-06).
// Exit code 0 only if every assertion passes.
import { NewsGate, applyNewsGate, parseNewsEvents } from "./news-signal.ts";
import type { Decision } from "./strategy-core.ts";

const T = Date.UTC(2026, 11, 6, 12, 0, 0);
const events = parseNewsEvents(
  [
    JSON.stringify({ ts: T, headline: "sample high-impact headline", severity: "high", source: "test" }),
    JSON.stringify({ ts: T + 3_600_000, headline: "sample routine headline", severity: "normal", source: "test" }),
    JSON.stringify({ ts: new Date(T + 7_200_000).toISOString(), headline: "sample ISO-ts headline", severity: "high", source: "test" }),
  ].join("\n"),
);
const gate = new NewsGate(events, 30);
const buy: Decision = { kind: "buy_usd", usd: 100, maxSlippageBps: 25, tag: "entry" };
const sell: Decision = { kind: "sell_frac", frac: 1, tag: "exit" };

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

check("parses 3 events incl. ISO ts", events.length === 3 && events[2]!.ts === T + 7_200_000);
check("no block before the event", gate.check(T - 60_000).blocked === false);
const atEvent = gate.check(T + 5 * 60_000);
check("high event blocks inside the 30m window", atEvent.blocked && atEvent.event?.headline.includes("high-impact") === true);
const split = applyNewsGate([buy, sell], atEvent);
check("buy blocked, exit kept", split.blocked.length === 1 && split.kept.length === 1 && split.kept[0]!.kind === "sell_frac");
check("block expires at the window edge", gate.check(T + 30 * 60_000).blocked === false);
check("normal-severity event does not block", gate.check(T + 3_600_000 + 60_000).blocked === false);
check("second high event blocks again", gate.check(T + 7_200_000 + 60_000).blocked === true);
check("empty decision list passes through", applyNewsGate([], atEvent).kept.length === 0);

console.log(JSON.stringify({ newsTest: failures === 0 ? "ALL PASS" : `${failures} FAILURES` }));
if (failures) process.exit(1);
