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
    try {
      const balance = await this.balanceLamports();
      if (balance < 100_000) return { status: "unfunded", balanceLamports: balance };
      const memo = `polar-cipher/v1 ${reasonHash} ${symbol} ${tag}`;
      const ix = new TransactionInstruction({
        keys: [{ pubkey: this.wallet.publicKey, isSigner: true, isWritable: true }],
        programId: MEMO_PROGRAM_ID,
        data: Buffer.from(memo, "utf8"),
      });
      const tx = new Transaction().add(ix);
      // HTTP-polling confirmation (no websocket subscription — the egress
      // proxy cannot carry WSS, and sendAndConfirmTransaction's subscription
      // waiter times out as "block height exceeded" even when the tx has
      // landed, which would make the audit log lie about a landed anchor).
      // Verified 2026-12-07: two anchors reported "expired" were in fact
      // finalized on-chain (slots 530291119 / 530291272).
      const { blockhash, lastValidBlockHeight } =
        await this.connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.wallet.publicKey;
      const signature = await this.connection.sendTransaction(tx, [this.wallet], {
        preflightCommitment: "confirmed",
      });
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const { value } = await this.connection.getSignatureStatuses([signature], {
          searchTransactionHistory: true,
        });
        const st = value[0];
        if (st) {
          if (st.err) {
            return { status: "failed", error: `tx error: ${JSON.stringify(st.err).slice(0, 160)}` };
          }
          if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
            return { status: "anchored", signature, slot: st.slot };
          }
        } else {
          const height = await this.connection.getBlockHeight("confirmed");
          if (height > lastValidBlockHeight) {
            // Blockhash expired with no status: one last history check
            // before declaring failure (the tx may have landed late).
            const again = await this.connection.getSignatureStatuses([signature], {
              searchTransactionHistory: true,
            });
            const st2 = again.value[0];
            if (st2 && !st2.err) return { status: "anchored", signature, slot: st2.slot };
            return { status: "failed", error: `blockhash expired, tx not found (sig=${signature})` };
          }
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      return { status: "failed", error: `confirmation timeout (sig=${signature})` };
    } catch (e) {
      return { status: "failed", error: (e as Error).message.slice(0, 200) };
    }
  }
}
