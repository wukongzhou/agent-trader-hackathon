// live-loop.ts — Polar Cipher live agent (Solana devnet demo).
// Flow: Coinbase 1m backfill (warmup) -> replay recent bars -> live poll
// (ticker ticks aggregated to 1m bars). Each closed bar: record the index
// quote + current devnet slot, run strategy.decide(), place fills on the
// venue, append a decision-log entry, and anchor the entry's reason hash
// on Solana devnet via the Memo program (once the demo wallet is funded).
//
// Quote-source note (verified 2026-12-05): Drift devnet perp oracles are
// frozen (BTC-PERP stuck at $69,000, ~75.8M slots stale), so live prices
// come from the Coinbase index — the same venue family the strategy's dev
// window was recorded on. Devnet provides the audit layer (slots + memo
// anchors), and perp fills run on the simulated venue until a live devnet
// perp venue is available; both facts are disclosed in the README.
//
// Usage: bun run src/live-loop.ts [--minutes 3] [--replay-only] [--news events.jsonl]
import { Connection } from "@solana/web3.js";
import { PolarCipherStrategy } from "./strategy.ts";
import { fetchCoinbaseBars, fetchCoinbaseTicker, BarAggregator } from "./price-feed.ts";
import { DevnetVenue } from "./solana/devnet-venue.ts";
import { DecisionAnchor } from "./solana/anchor.ts";
import { DecisionLog, type QuoteSnapshot } from "./decision-log.ts";
import { NewsGate, applyNewsGate, loadNewsEvents } from "./news-signal.ts";
import type { Bar } from "./strategy-core.ts";

const args = process.argv.slice(2);
const minutes = Number(args[args.indexOf("--minutes") + 1] ?? 3);
const replayOnly = args.includes("--replay-only");
const newsPath = args.includes("--news") ? args[args.indexOf("--news") + 1] : undefined;
const newsGate = newsPath ? new NewsGate(loadNewsEvents(newsPath), 30) : null;
if (newsGate) console.log(`[news] gate armed from ${newsPath} (high-severity events pause entries 30m)`);
const SYMBOL = "BTC-PERP";
const PRODUCT = "BTC-USD";
const WARMUP = 300;
const BACKFILL = 420;

async function main() {
  const connection = new Connection(process.env.SOLANA_RPC ?? "https://api.devnet.solana.com", "confirmed");

  // RPC tolerance: a proxy/RPC outage must degrade the audit layer, never
  // kill the run. safeSlot returns the last known slot (0 = never read) and
  // logs the failure; anchors that fail are queued and retried per bar.
  let lastSlot = 0;
  let slotFailures = 0;
  const safeSlot = async (): Promise<number> => {
    try {
      lastSlot = await connection.getSlot();
      return lastSlot;
    } catch (e) {
      slotFailures++;
      if (slotFailures <= 3 || slotFailures % 30 === 0) {
        console.log(`[rpc] getSlot failed (#${slotFailures}, using lastSlot=${lastSlot}): ${(e as Error).message.slice(0, 120)}`);
      }
      return lastSlot;
    }
  };

  const slot = await safeSlot();
  console.log(`[rpc] devnet slot=${slot}${slot === 0 ? " (RPC unreachable at startup — continuing, anchors will queue)" : ""}`);

  const anchor = DecisionAnchor.fromWalletFile(connection);
  try {
    const balance = await anchor.balanceLamports();
    console.log(`[anchor] wallet=${anchor.pubkey} balance=${balance} lamports (${balance >= 100_000 ? "funded" : "UNFUNDED — anchors will be marked, not sent"})`);
  } catch (e) {
    console.log(`[anchor] wallet=${anchor.pubkey} balance unreadable (${(e as Error).message.slice(0, 120)}) — anchors will queue and retry`);
  }

  console.log(`[feed] backfilling ${BACKFILL} ${PRODUCT} 1m bars...`);
  const history = await fetchCoinbaseBars(PRODUCT, BACKFILL);
  console.log(`[feed] got ${history.length} bars, last close $${history.at(-1)?.close}`);

  const venue = new DevnetVenue(1000);
  const strat = new PolarCipherStrategy(WARMUP);
  const log = new DecisionLog(`logs/decisions-${new Date().toISOString().slice(0, 10)}.jsonl`);

  venue.seedBars(history.slice(0, WARMUP));
  const emptyAccount = await venue.getAccount();
  for (let i = 0; i < WARMUP; i++) strat.decide(history[i]!, emptyAccount, []);

  let decisions = 0;
  let fills = 0;
  let anchors = 0;
  // Anchor backlog: hashes whose memo tx failed (RPC outage etc.) are
  // retried once per subsequent bar until they land or the run ends; the
  // decision log records every attempt, so the audit trail stays honest.
  const pendingAnchors: { reasonHash: string; tag: string }[] = [];
  const tryAnchor = async (reasonHash: string, tag: string): Promise<boolean> => {
    const res = await anchor.anchor(reasonHash, SYMBOL, tag);
    log.appendRaw({ type: "anchor", reasonHash, ...res });
    if (res.status === "anchored") {
      anchors++;
      console.log(`[anchor] anchored sig=${res.signature}`);
      return true;
    }
    if (res.status === "failed") {
      console.log(`[anchor] failed (${res.error.slice(0, 100)}) — queued for retry`);
      return false;
    }
    console.log(`[anchor] unfunded (balance=${res.balanceLamports}) — recorded, not queued`);
    return true; // unfunded will not fix itself mid-run; do not queue
  };
  const processBar = async (bar: Bar) => {
    const quote: QuoteSnapshot = {
      source: "coinbase-index",
      price: bar.close,
      slot: await safeSlot(),
    };
    const barFills = venue.appendBar(bar, quote);
    fills += barFills.filter((f) => f.status === "filled").length;
    const account = await venue.getAccount();
    const rawOut = strat.decide(bar, account, barFills);
    // News gate: high-severity headlines pause new entries (never exits).
    // Blocked entries are logged + anchored below, same as real decisions.
    const gate = newsGate ? newsGate.check(bar.ts) : null;
    const { kept: out, blocked } = gate ? applyNewsGate(rawOut, gate) : { kept: rawOut, blocked: [] };
    for (const d of out) {
      await venue.place(d);
      decisions++;
      console.log(`[decision] bar=${bar.ts} ${JSON.stringify(d)} quote=$${quote.price.toFixed(2)} slot=${quote.slot}`);
    }
    const entry = log.record({
      barIndex: account.barsSeen - 1,
      symbol: SYMBOL,
      bar,
      quote,
      account,
      decisions: out,
    });
    if (blocked.length > 0 && gate?.event) {
      log.appendRaw({
        type: "news_gate",
        reasonHash: entry.reasonHash,
        blocked,
        event: { ts: gate.event.ts, headline: gate.event.headline, source: gate.event.source },
        windowMin: gate.windowMin,
      });
      console.log(`[news] blocked ${blocked.length} entr${blocked.length === 1 ? "y" : "ies"} — "${gate.event.headline}" (${gate.event.source})`);
    }
    if (out.length > 0 || blocked.length > 0) {
      const tag = out[0]?.tag ?? "news-gate";
      const settled = await tryAnchor(entry.reasonHash, tag);
      if (!settled) pendingAnchors.push({ reasonHash: entry.reasonHash, tag });
    } else {
      console.log(`[bar] ts=${bar.ts} close=$${bar.close.toFixed(2)} equity=$${account.equityUsd.toFixed(2)} dd=${entry.risk.drawdownBp.toFixed(0)}bp hold`);
    }
    // One backlog retry per bar, oldest first.
    if (pendingAnchors.length > 0) {
      const next = pendingAnchors[0]!;
      if (await tryAnchor(next.reasonHash, next.tag)) pendingAnchors.shift();
    }
  };

  console.log(`[replay] running ${history.length - WARMUP} recent bars through the strategy...`);
  for (const bar of history.slice(WARMUP)) {
    try {
      await processBar(bar);
    } catch (e) {
      console.log(`[replay] bar ts=${bar.ts} failed, continuing: ${(e as Error).message.slice(0, 160)}`);
    }
  }

  if (!replayOnly) {
    console.log(`[live] polling ticker for ${minutes} min...`);
    const agg = new BarAggregator();
    const deadline = Date.now() + minutes * 60000;
    while (Date.now() < deadline) {
      try {
        const price = await fetchCoinbaseTicker(PRODUCT);
        const closed = agg.tick(price);
        if (closed) await processBar(closed);
      } catch (e) {
        console.log(`[live] tick failed: ${(e as Error).message.slice(0, 120)}`);
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  // Final backlog drain: give queued anchors a last few attempts before
  // reporting, so a recovered RPC still lands the receipts.
  for (let round = 0; round < 3 && pendingAnchors.length > 0; round++) {
    const next = pendingAnchors[0]!;
    if (await tryAnchor(next.reasonHash, next.tag)) pendingAnchors.shift();
    else await new Promise((r) => setTimeout(r, 3000));
  }

  const final = await venue.getAccount();
  console.log(JSON.stringify({ done: true, decisions, fills, anchors, pendingAnchors: pendingAnchors.map((p) => p.reasonHash), slotFailures, finalAccount: final, fillLog: venue.fillLog }, null, 1));
}

main().catch((e) => {
  console.error("LIVE LOOP FAILED", e);
  process.exit(1);
});
