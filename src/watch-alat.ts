// ALAT credit watcher — a standalone long-running process.
//
// What it does, every POLL_INTERVAL_SECONDS:
//   1. pulls recent transactions from ALAT
//   2. for any it has NOT seen before -> logs the full raw JSON to the console
//      (pm2 captures it) AND sends a Telegram "funds received" notification
//   3. records the id in Mongo (alat_seen) so a restart never re-notifies
//
// On the FIRST run it baselines every current transaction as "seen" WITHOUT
// notifying, so it does not spam the backlog of old credits. From then on,
// only genuinely new credits ping Telegram.
//
// Run:   pm2 start dist/watch-alat.js --name p2p-alat   (after npm run build)
// Dev:   npm run watch:alat

import { connect, close, logEvent, type Collections } from "./db.js";
import { AlatClient, payerName, type AlatTransaction } from "./alat.js";
import { notify } from "./telegram.js";
import { config } from "./config.js";

const alat = new AlatClient();
const INTERVAL_MS = Math.max(15, config.pollIntervalSeconds) * 1000;

function fmtNgn(n: number): string {
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Build the Telegram message for a received credit.
function creditMessage(t: AlatTransaction): string {
  const name = payerName(t) || "(name not provided)";
  const lines = [
    `💰 <b>Funds received</b>`,
    `Amount: <b>${fmtNgn(t.amount)}</b>`,
    `From: ${name}`,
    `Status: ${t.status || "?"}`,
  ];
  if (t.orderId) lines.push(`Order ref: ${t.orderId}`);
  if (t.virtualAccount) lines.push(`Into a/c: ${t.virtualAccount}`);
  if (t.createdAt) lines.push(`Time: ${t.createdAt}`);
  lines.push(`Txn id: <code>${t.id}</code>`);
  return lines.join("\n");
}

async function tick(c: Collections, baseline: boolean): Promise<void> {
  let txns: AlatTransaction[];
  try {
    txns = await alat.listTransactions({ page: 1, limit: 50 });
  } catch (err) {
    console.error(`[alat-watch] poll error:`, err instanceof Error ? err.message : err);
    return;
  }

  // oldest first, so notifications arrive in chronological order
  txns.sort((a, b) => (a.createdAt > b.createdAt ? 1 : -1));

  for (const t of txns) {
    if (!t.id) continue;

    // Atomically claim this id. If it was already there, we've handled it.
    const res = await c.alatSeen.updateOne(
      { _id: t.id },
      { $setOnInsert: { amount: t.amount, status: t.status, firstSeenAt: new Date() } },
      { upsert: true },
    );
    const isNew = res.upsertedCount === 1;
    if (!isNew) continue;

    if (baseline) {
      // First run: record silently, don't notify the backlog.
      continue;
    }

    // A genuinely new credit — log the FULL raw JSON and ping Telegram.
    console.log("=".repeat(64));
    console.log(`[alat-watch] NEW CREDIT ${fmtNgn(t.amount)} [${t.status}] from ${payerName(t) || "(no name)"}`);
    console.log(JSON.stringify(t.raw, null, 2));
    console.log("=".repeat(64));

    await notify(creditMessage(t));
    await logEvent(c, { kind: "alat_credit", detail: `${t.amount} ${t.currency}`, data: t.raw });
  }
}

async function main(): Promise<void> {
  const c = await connect();
  console.log(`[alat-watch] connected. base=${config.alat.base} interval=${INTERVAL_MS / 1000}s`);

  // First pass: baseline existing transactions silently.
  const existing = await c.alatSeen.countDocuments();
  await tick(c, existing === 0);
  if (existing === 0) {
    console.log(`[alat-watch] baselined existing credits silently. Watching for new ones...`);
  }

  await notify(`💰 <b>ALAT watcher online</b>\nWatching the collection wallet for incoming payments.`);

  setInterval(() => {
    tick(c, false).catch((err) => console.error(`[alat-watch] tick crashed:`, err));
  }, INTERVAL_MS);
}

async function shutdown(): Promise<void> {
  await close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
  console.error("[alat-watch] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
