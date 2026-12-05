// probe.ts — connectivity & quote-source probe for route B (Solana devnet).
// Checks: (1) devnet RPC slot, (2) Drift devnet perp oracle prices + staleness,
// (3) Coinbase public 1m candle backfill (strategy warmup source).
// No funds move; the wallet is an ephemeral keypair used only to satisfy
// the Drift SDK's read-only client construction.
import { Connection, Keypair } from "@solana/web3.js";
import { DriftClient, Wallet, initialize } from "@drift-labs/sdk";

const RPC = process.env.SOLANA_RPC ?? "https://api.devnet.solana.com";

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const slot = await connection.getSlot();
  console.log(`[rpc] ${RPC} slot=${slot}`);

  const sdkConfig = initialize({ env: "devnet" });
  const wallet = new Wallet(Keypair.generate());
  const drift = new DriftClient({
    connection,
    wallet,
    programID: new (await import("@solana/web3.js")).PublicKey(sdkConfig.DRIFT_PROGRAM_ID),
    env: "devnet",
  });
  await drift.subscribe();
  console.log(`[drift] subscribed, program=${sdkConfig.DRIFT_PROGRAM_ID}`);

  for (const [idx, name] of [
    [0, "SOL-PERP"],
    [1, "BTC-PERP"],
    [2, "ETH-PERP"],
  ] as const) {
    try {
      const market = drift.getPerpMarketAccount(idx);
      const oracle = drift.getOracleDataForPerpMarket(idx);
      const price = oracle.price.toNumber() / 1e6;
      const staleSlots = slot - oracle.slot.toNumber();
      console.log(
        `[drift] ${name} idx=${idx} oraclePrice=$${price.toFixed(2)} oracleSlot=${oracle.slot.toString()} staleSlots=${staleSlots} sufficient=${oracle.hasSufficientNumberOfDataPoints} marketStatus=${market?.status}`,
      );
    } catch (e) {
      console.log(`[drift] ${name} idx=${idx} ERROR ${(e as Error).message.slice(0, 200)}`);
    }
  }
  await drift.unsubscribe();

  const res = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60");
  const candles = (await res.json()) as number[][];
  console.log(`[coinbase] BTC-USD 1m candles=${candles.length} latestClose=$${candles[0]?.[4]} ts=${candles[0]?.[0]}`);
}

main().catch((e) => {
  console.error("PROBE FAILED", e);
  process.exit(1);
});
