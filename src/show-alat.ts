// One-off: dump the FULL raw JSON ALAT returns for recent transactions.
//
//   npm run alat            -> last 10 transactions, newest first, full detail
//   npm run alat -- 25      -> last 25
//
// Use this to see exactly how a credit into the collection wallet is detailed:
// amount, sender/customer name, status, orderId, virtual account, timestamps.

import { AlatClient, payerName } from "./alat.js";

async function main() {
  const limit = Number(process.argv[2] ?? 10) || 10;
  const alat = new AlatClient();

  console.log(`\nFetching last ${limit} ALAT transactions...\n`);
  const txns = await alat.listTransactions({ page: 1, limit });

  if (txns.length === 0) {
    console.log("No transactions found yet. Send the money, wait ~30s, run again.\n");
    return;
  }

  // Newest first
  txns.sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));

  txns.forEach((t, i) => {
    console.log("=".repeat(64));
    console.log(`#${i + 1}  ${t.amount.toLocaleString()} ${t.currency || "NGN"}  [${t.status || "?"}]`);
    console.log(`  payer name : ${payerName(t) || "(empty)"}`);
    console.log(`  email      : ${t.customer.email || "(empty)"}`);
    console.log(`  phone      : ${t.customer.phone || "(empty)"}`);
    console.log(`  orderId    : ${t.orderId || "(empty)"}`);
    console.log(`  virtual a/c: ${t.virtualAccount || "(empty)"}`);
    console.log(`  created    : ${t.createdAt}`);
    console.log(`  settled    : ${t.settledAt ?? "(not settled)"}`);
    console.log(`  txn id     : ${t.id}`);
    console.log(`  --- FULL RAW JSON ---`);
    console.log(JSON.stringify(t.raw, null, 2));
    console.log("");
  });

  console.log("=".repeat(64));
  console.log(`${txns.length} transaction(s). Done.\n`);
}

main().catch((err) => {
  console.error("\nALAT query failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
