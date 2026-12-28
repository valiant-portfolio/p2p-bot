// One-off: dump the FULL raw JSON ALAT returns for a transaction.
//
//   npm run alat -- <transaction-reference>   -> verify one payment by its ref
//   npm run alat                              -> try the list endpoint (note:
//                                                static-wallet credits do NOT
//                                                appear in the list; use a ref)
//
// The Transaction Reference is the GUID in the ALAT "Payment Notification"
// email. This prints amount, sender (from narration), status and the raw JSON.

import { AlatClient, senderName } from "./alat.js";

async function main() {
  const arg = process.argv[2];
  const alat = new AlatClient();

  if (arg && /[0-9a-f-]{20,}/i.test(arg)) {
    console.log(`\nVerifying transaction ${arg} ...\n`);
    const t = await alat.getTransaction(arg);
    console.log(`Amount : ${t.amount.toLocaleString()} ${t.currency || "NGN"}`);
    console.log(`Status : ${t.status}`);
    console.log(`Sender : ${senderName(t) || "(none)"}`);
    console.log(`Channel: ${t.channel}  staticWallet=${t.isStaticWallet}  a/c=${t.staticAccountNumber}`);
    console.log(`Created: ${t.createdAt}`);
    console.log(`--- FULL RAW JSON ---`);
    console.log(JSON.stringify(t.raw, null, 2));
    return;
  }

  console.log(`\nFetching transaction list (note: static-wallet credits won't show here)...\n`);
  const txns = await alat.listTransactions({ page: 1, limit: Number(arg) || 10 });
  if (txns.length === 0) {
    console.log(`No rows from the list endpoint. To inspect a specific payment:\n  npm run alat -- <transaction-reference-from-email>\n`);
    return;
  }
  txns.forEach((t, i) => {
    console.log("=".repeat(64));
    console.log(`#${i + 1}  ${t.amount.toLocaleString()} ${t.currency}  [${t.status}]  from ${senderName(t) || "(none)"}`);
    console.log(JSON.stringify(t.raw, null, 2));
  });
}

main().catch((err) => {
  console.error("\nALAT query failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
