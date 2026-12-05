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
// Usage: bun run src/live-loop.ts [--minutes 3] [--replay-only]
import { Connection } from "@solana/web3.js";
import { PolarCipherStrategy } from "./strategy.ts";
import { fetchCoinbaseBars, fetchCoinbaseTicker, BarAggregator } from "./price-feed.ts";
import { DevnetVenue } from "./solana/devnet-venue.ts";
import { DecisionAnchor } from "./solana/anchor.ts";
import { DecisionLog, type QuoteSnapshot } from "./decision-log.ts";
import type { Bar } from "./strategy-core.ts";

const args = process.argv.slice(2);
const minutes = Number(args[args.indexOf("--minutes") + 1] ?? 3);
const replayOnly = args.includes("--replay-only");
const SYMBOL = "BTC-PERP";
const PRODUCT = "BTC-USD";
const WARMUP = 300;
const BACKFILL = 420;

async function main() {
  const connection = new Connection(process.env.SOLANA_RPC ?? "https://api.devnet.solana.com", "confirmed");
  const slot = await connection.getSlot();
  console.log(`[rpc] devnet slot=${slot}`);

  const anchor = DecisionAnchor.fromWalletFile(connection);
  const balance = await anchor.balanceLamports();
  console.log(`[anchor] wallet=${anchor.pubkey} balance=${balance} lamports (${balance >= 100_000 ? "funded" : "UNFUNDED — anchors will be marked, not sent"})`);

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
  const processBar = async (bar: Bar) => {
    const quote: QuoteSnapshot = {
      source: "coinbase-index",
      price: bar.close,
      slot: await connection.getSlot(),
    };
    const barFills = venue.appendBar(bar, quote);
    fills += barFills.filter((f) => f.status === "filled").length;
    const account = await venue.getAccount();
    const out = strat.decide(bar, account, barFills);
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
    if (out.length > 0) {
      const res = await anchor.anchor(entry.reasonHash, SYMBOL, out[0]!.tag);
      log.appendRaw({ type: "anchor", reasonHash: entry.reasonHash, ...res });
      if (res.status === "anchored") anchors++;
      console.log(`[anchor] ${res.status}${res.status === "anchored" ? ` sig=${res.signature}` : ""}`);
    } else {
      console.log(`[bar] ts=${bar.ts} close=$${bar.close.toFixed(2)} equity=$${account.equityUsd.toFixed(2)} dd=${entry.risk.drawdownBp.toFixed(0)}bp hold`);
    }
  };

  console.log(`[replay] running ${history.length - WARMUP} recent bars through the strategy...`);
  for (const bar of history.slice(WARMUP)) await processBar(bar);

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

  const final = await venue.getAccount();
  console.log(JSON.stringify({ done: true, decisions, fills, anchors, finalAccount: final, fillLog: venue.fillLog }, null, 1));
}

main().catch((e) => {
  console.error("LIVE LOOP FAILED", e);
  process.exit(1);
});
