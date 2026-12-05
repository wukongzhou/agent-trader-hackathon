// anchor.ts — anchor decision-log hashes on Solana devnet via the Memo
// program, so every agent decision has an explorer-verifiable on-chain
// receipt. One memo tx per decision (or per bar in verbose mode):
//   memo = "polar-cipher/v1 <reasonHash> <symbol> <tag>"
// Requires the demo wallet to hold devnet SOL (faucet.solana.com).
// Until funded, anchor() returns { status: "unfunded" } and the loop
// records that honestly instead of pretending a tx landed.
// Confirmation uses blockhash polling (no websockets — the egress proxy
// cannot carry WSS).
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { readFileSync } from "node:fs";

export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export type AnchorResult =
  | { status: "anchored"; signature: string; slot: number }
  | { status: "unfunded"; balanceLamports: number }
  | { status: "failed"; error: string };

export class DecisionAnchor {
  constructor(
    private connection: Connection,
    private wallet: Keypair,
  ) {}

  static fromWalletFile(connection: Connection, path = "wallet.json"): DecisionAnchor {
    const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]);
    return new DecisionAnchor(connection, Keypair.fromSecretKey(secret));
  }

  get pubkey(): string {
    return this.wallet.publicKey.toBase58();
  }

  async balanceLamports(): Promise<number> {
    return this.connection.getBalance(this.wallet.publicKey);
  }

  async anchor(reasonHash: string, symbol: string, tag: string): Promise<AnchorResult> {
    const balance = await this.balanceLamports();
    if (balance < 100_000) return { status: "unfunded", balanceLamports: balance };
    try {
      const memo = `polar-cipher/v1 ${reasonHash} ${symbol} ${tag}`;
      const ix = new TransactionInstruction({
        keys: [{ pubkey: this.wallet.publicKey, isSigner: true, isWritable: true }],
        programId: MEMO_PROGRAM_ID,
        data: Buffer.from(memo, "utf8"),
      });
      const tx = new Transaction().add(ix);
      const signature = await sendAndConfirmTransaction(this.connection, tx, [this.wallet], {
        commitment: "confirmed",
      });
      const slot = await this.connection.getSlot();
      return { status: "anchored", signature, slot };
    } catch (e) {
      return { status: "failed", error: (e as Error).message.slice(0, 200) };
    }
  }
}
