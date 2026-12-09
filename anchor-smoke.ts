// anchor-smoke.ts — one real Memo anchoring tx on devnet (funding smoke test).
import { Connection } from "@solana/web3.js";
import { DecisionAnchor } from "./src/solana/anchor.ts";

const conn = new Connection("https://api.devnet.solana.com", "confirmed");
const anchor = DecisionAnchor.fromWalletFile(conn, "wallet.json");
console.log("wallet:", anchor.pubkey);
console.log("balance lamports:", await anchor.balanceLamports());
const res = await anchor.anchor(
  "0b3a5df91608b3c594dae0139d8d674beca1fa2c774656c7b31d6df4aea3dbe8",
  "BTC",
  "day1-smoke",
);
console.log(JSON.stringify(res));
if (res.status === "anchored") {
  console.log("explorer:", `https://explorer.solana.com/tx/${res.signature}?cluster=devnet`);
}
