// ALAT credit watcher — a standalone long-running process.
//
// Flow (every POLL_INTERVAL_SECONDS):
//   1. read recent ALAT "Payment Notification" emails over IMAP -> get the
//      Transaction Reference (GUID) from each
//   2. for any reference not seen before, VERIFY it via ALAT's API
//      (GET /transactions/{reference}) — the email is only a trigger, the API
//      is the source of truth
//   3. if it's a real completed credit: log the full raw JSON (pm2 captures it)
//      and send a Telegram "funds received" notification with amount + sender
//   4. record the reference in Mongo (alat_seen) so a restart never re-notifies
//
// On the FIRST run it baselines the references it can already see WITHOUT
// notifying, so it does not spam the backlog of old credits.
//
// Run:   pm2 start dist/watch-alat.js --name p2p-alat   (after npm run build)
// Dev:   npm run watch:alat

import { connect, close, logEvent, type Collections } from "./db.js";
import { AlatClient, senderName, type AlatTransaction } from "./alat.js";
import { fetchAlatReferences, emailConfigured } from "./email.js";
import { notify } from "./telegram.js";
import { config } from "./config.js";

const alat = new AlatClient();
const INTERVAL_MS = Math.max(15, config.pollIntervalSeconds) * 1000;

function fmtNgn(n: number): string {
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function creditMessage(t: AlatTransaction): string {
  const lines = [
    `💰 <b>Funds received</b>`,
    `Amount: <b>${fmtNgn(t.amount)}</b>`,
    `From: ${senderName(t) || "(name not provided)"}`,
    `Status: ${t.status || "?"}`,
    `Via: ${t.channel || "?"}`,
  ];
  if (t.staticAccountNumber) lines.push(`Into a/c: ${t.staticAccountNumber}`);
  if (t.createdAt) lines.push(`Time: ${t.createdAt}`);
  lines.push(`Ref: <code>${t.id}</code>`);
  return lines.join("\n");
}

async function processReference(c: Collections, reference: string, baseline: boolean): Promise<void> {
  // Claim the reference atomically. If already present, we've handled it.
  const res = await c.alatSeen.updateOne(
    { _id: reference },
    { $setOnInsert: { amount: 0, status: "", firstSeenAt: new Date() } },
    { upsert: true },
  );
  if (res.upsertedCount !== 1) return; // already seen
  if (baseline) return; // first run: record silently, don't notify the backlog

  // Verify via ALAT API — the truth, not the email.
  let t: AlatTransaction;
  try {
    t = await alat.getTransaction(reference);
  } catch (err) {
    console.error(`[alat-watch] verify failed for ${reference}:`, err instanceof Error ? err.message : err);
    // Un-claim so we retry next poll.
    await c.alatSeen.deleteOne({ _id: reference }).catch(() => {});
    return;
  }

  // Record what we learned.
  await c.alatSeen.updateOne(
    { _id: reference },
    { $set: { amount: t.amount, status: t.status } },
  );

  console.log("=".repeat(64));
  console.log(`[alat-watch] NEW CREDIT ${fmtNgn(t.amount)} [${t.status}] from ${senderName(t) || "(no name)"}`);
  console.log(JSON.stringify(t.raw, null, 2));
  console.log("=".repeat(64));

  // Record it as an unmatched credit for the engine's matching layer.
  await c.credits.updateOne(
    { _id: t.id },
    {
      $setOnInsert: {
        amount: t.amount,
        senderName: senderName(t),
        status: t.status,
        channel: t.channel,
        narration: t.narration,
        alatCreatedAt: t.createdAt,
        matched: false,
        matchedOrderId: null,
        firstSeenAt: new Date(),
        raw: t.raw,
      },
    },
    { upsert: true },
  );

  await notify(creditMessage(t));
  await logEvent(c, { kind: "alat_credit", detail: `${t.amount} ${t.currency} ${t.status}`, data: t.raw });
}

async function tick(c: Collections, baseline: boolean): Promise<void> {
  let emails;
  try {
    emails = await fetchAlatReferences();
  } catch (err) {
    console.error(`[alat-watch] email poll error:`, err instanceof Error ? err.message : err);
    return;
  }

  // Oldest first so notifications arrive in order.
  emails.sort((a, b) => a.date.getTime() - b.date.getTime());
  for (const e of emails) {
    await processReference(c, e.reference, baseline);
  }
}

async function main(): Promise<void> {
  if (!emailConfigured()) {
    console.error("[alat-watch] EMAIL_USER / EMAIL_PASS not set. Add them to .env (IMAP app password). Exiting.");
    process.exit(1);
  }

  const c = await connect();
  console.log(`[alat-watch] connected. imap=${config.email.host} from~="${config.email.fromFilter}" interval=${INTERVAL_MS / 1000}s`);

  // First pass: baseline existing references silently.
  const existing = await c.alatSeen.countDocuments();
  await tick(c, existing === 0);
  if (existing === 0) {
    console.log(`[alat-watch] baselined existing emails silently. Watching for new payments...`);
  }

  await notify(`💰 <b>ALAT watcher online</b>\nReading payment-notification emails. Will ping on each new credit.`);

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
