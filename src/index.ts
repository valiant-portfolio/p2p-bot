// P2P desk engine — main loop.
//
// Each tick:
//   1. pull Bybit orders, upsert into Mongo (idempotent on bybitOrderId)
//   2. for our SELL orders awaiting payment, pull settled ALAT credits and try
//      to match one to the order (amount + name)
//   3. on a confirmed match -> record payment, mark order payment_confirmed
//   4. release decision: ONLY if armed in config AND within the cap AND (if
//      required) the name matched. Otherwise log "ready_to_release" and wait
//      for a human. Releases are unique-per-order in the DB: never twice.
//
// Run:  npm run once   (single tick, for testing)   |   npm start   (loop)

import { config } from "./config.js";
import { connect, close, logEvent, type Collections, type OrderDoc } from "./db.js";
import {
  BybitP2PClient,
  parseOrder,
  describeStatus,
  Side,
  RELEASABLE_STATUSES,
  HUMAN_REVIEW_STATUSES,
  type P2POrder,
} from "./bybit.js";
import { findMatch, type MatchableCredit } from "./match.js";
import { startDashboard } from "./dashboard.js";
import { notify } from "./telegram.js";

const bybit = new BybitP2PClient();

function fiatToInt(s: string): number {
  return Math.round(Number(s || "0"));
}

// Map a Bybit order to our lifecycle state, preserving terminal states.
function deriveState(prev: OrderDoc | null, o: P2POrder): OrderDoc["state"] {
  if (HUMAN_REVIEW_STATUSES.has(o.status)) return "needs_human";
  if (o.status === 40) return "cancelled";
  if (o.status === 50) return "completed";
  if (prev && (prev.state === "released" || prev.state === "payment_confirmed")) return prev.state;
  if (o.side === Side.SELL && RELEASABLE_STATUSES.has(o.status)) return "awaiting_payment";
  if (o.side === Side.SELL && o.status === 10) return "awaiting_payment";
  return prev?.state ?? "new";
}

async function upsertOrders(c: Collections): Promise<void> {
  const result = await bybit.getOrders({ page: 1, size: 30 });
  const items = (result.items as Record<string, unknown>[]) ?? [];
  for (const item of items) {
    const o = parseOrder(item);
    if (!o.orderId) continue;
    const prev = await c.orders.findOne({ bybitOrderId: o.orderId });
    const state = deriveState(prev, o);
    const now = new Date();
    await c.orders.updateOne(
      { bybitOrderId: o.orderId },
      {
        $set: {
          side: o.side,
          tokenId: o.tokenId,
          currencyId: o.currencyId,
          fiatAmount: fiatToInt(o.amount),
          price: Number(o.price || 0),
          quantity: Number(o.quantity || 0),
          bybitStatus: o.status,
          state,
          counterpartyName: o.counterpartyName,
          counterpartyId: o.counterpartyId,
          sellerRealName: o.sellerRealName,
          buyerRealName: o.buyerRealName,
          bybitCreatedAt: o.createDate,
          updatedAt: now,
          raw: o.raw,
        },
        $setOnInsert: { bybitOrderId: o.orderId, firstSeenAt: now },
      },
      { upsert: true },
    );
    if (!prev) {
      await logEvent(c, { orderId: o.orderId, kind: "order_seen", detail: describeStatus(o.status) });
      console.log(`[order] NEW ${o.orderId} ${describeStatus(o.status)} ${o.amount} ${o.currencyId} vs ${o.counterpartyName}`);
      // Only ping for a NEW live order that needs action — not historical ones.
      if (state === "awaiting_payment") {
        const verb = o.side === Side.SELL ? "SELL" : "BUY";
        void notify(`🟡 New ${verb} order\n₦${o.amount} ${o.currencyId} · ${o.quantity} ${o.tokenId}\nwith ${o.counterpartyName} — awaiting payment`);
      }
    } else if (prev.state !== "needs_human" && state === "needs_human") {
      void notify(`🚨 Order needs attention\n${o.orderId} — ${describeStatus(o.status)}\n₦${o.amount} with ${o.counterpartyName}`);
    }
  }
}

async function matchPayments(c: Collections): Promise<void> {
  const openOrders = await c.orders
    .find({ side: Side.SELL, state: "awaiting_payment" })
    .toArray();
  if (openOrders.length === 0) return;

  // Unmatched, completed credits the watcher has recorded.
  const creditDocs = await c.credits.find({ matched: false, status: "completed" }).toArray();
  if (creditDocs.length === 0) return;
  const credits: MatchableCredit[] = creditDocs.map((d) => ({
    id: d._id,
    amount: d.amount,
    senderName: d.senderName,
  }));

  const used = new Set<string>();
  for (const order of openOrders) {
    const match = findMatch(order, credits, used);
    if (!match) continue;
    used.add(match.credit.id);
    const amt = Math.round(match.credit.amount);
    const name = match.credit.senderName || "(no name)";
    const now = new Date();

    // Claim the credit so it can't match another order. If it's already been
    // claimed (another tick/process), skip.
    const claim = await c.credits.updateOne(
      { _id: match.credit.id, matched: false },
      { $set: { matched: true, matchedOrderId: order.bybitOrderId } },
    );
    if (claim.modifiedCount !== 1) continue;

    await c.payments.insertOne({
      orderId: order.bybitOrderId,
      alatTransactionId: match.credit.id,
      expectedAmount: order.fiatAmount,
      confirmedAmount: amt,
      senderName: name,
      nameMatched: match.nameMatched,
      state: "confirmed",
      confirmedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await c.orders.updateOne(
      { bybitOrderId: order.bybitOrderId },
      { $set: { state: "payment_confirmed", updatedAt: now } },
    );
    await logEvent(c, {
      orderId: order.bybitOrderId,
      kind: "pay_confirmed",
      detail: `₦${amt} from ${name} (name ${match.nameMatched ? "OK" : "UNMATCHED"})`,
    });
    console.log(`[pay] CONFIRMED ${order.bybitOrderId} ₦${amt} from ${name} name=${match.nameMatched ? "OK" : "NO"}`);
    void notify(
      `✅ Payment matched to order\n₦${amt} from ${name} (name ${match.nameMatched ? "OK ✓" : "UNMATCHED ✗"})\nfor ${order.quantity} ${order.tokenId} — order ${order.bybitOrderId}`,
    );
  }
}

async function settleReleases(c: Collections): Promise<void> {
  const cfg = await c.config.findOne({ _id: "config" });
  const confirmed = await c.orders.find({ side: Side.SELL, state: "payment_confirmed" }).toArray();

  for (const order of confirmed) {
    // Already released? (unique index also guarantees it, this just avoids the call)
    if (await c.releases.findOne({ orderId: order.bybitOrderId })) continue;

    const payment = await c.payments.findOne({ orderId: order.bybitOrderId, state: "confirmed" });
    const armed =
      !!cfg?.autonomous &&
      !!cfg?.autoReleaseEnabled &&
      cfg.maxAutoReleaseNgn > 0 &&
      order.fiatAmount <= cfg.maxAutoReleaseNgn &&
      RELEASABLE_STATUSES.has(order.bybitStatus) &&
      (!cfg.requireNameMatch || !!payment?.nameMatched);

    if (!armed) {
      await logEvent(c, {
        orderId: order.bybitOrderId,
        kind: "ready_to_release",
        detail: `WATCH MODE — would release ${order.quantity} ${order.tokenId}. Arm in config to release.`,
      });
      console.log(`[release] READY (watch mode) ${order.bybitOrderId} — not armed, leaving for human`);
      continue;
    }

    // Armed: release, and record it atomically-ish (unique orderId guards dupes).
    try {
      await c.releases.insertOne({
        orderId: order.bybitOrderId,
        paymentId: payment?.alatTransactionId,
        decidedBy: "auto",
        succeeded: false,
        createdAt: new Date(),
      });
    } catch {
      continue; // another worker/tick already claimed this order
    }
    try {
      const resp = await bybit.releaseAssets(order.bybitOrderId);
      await c.releases.updateOne({ orderId: order.bybitOrderId }, { $set: { succeeded: true, bybitResponse: resp } });
      await c.orders.updateOne({ bybitOrderId: order.bybitOrderId }, { $set: { state: "released", updatedAt: new Date() } });
      await logEvent(c, { orderId: order.bybitOrderId, kind: "released", detail: `Released ${order.quantity} ${order.tokenId}` });
      console.log(`[release] DONE ${order.bybitOrderId} released ${order.quantity} ${order.tokenId}`);
      void notify(`🚀 Released ${order.quantity} ${order.tokenId}\nto ${order.counterpartyName} — order ${order.bybitOrderId}`);
    } catch (err) {
      await c.releases.updateOne({ orderId: order.bybitOrderId }, { $set: { succeeded: false, bybitResponse: String(err) } });
      await logEvent(c, { orderId: order.bybitOrderId, kind: "error", detail: `release failed: ${err instanceof Error ? err.message : String(err)}` });
      console.error(`[release] FAILED ${order.bybitOrderId}: ${err}`);
      void notify(`⚠️ Release FAILED — order ${order.bybitOrderId}\n${err instanceof Error ? err.message : String(err)}\nHandle it manually on Bybit.`);
    }
  }
}

async function tick(c: Collections): Promise<void> {
  await upsertOrders(c);
  await matchPayments(c);
  await settleReleases(c);
}

async function main(): Promise<void> {
  const once = process.argv.includes("--once");
  const c = await connect();
  console.log(`[engine] connected. bybit=${bybit.base} once=${once} interval=${config.pollIntervalSeconds}s`);

  // The dashboard runs in loop mode only (not for a single --once tick).
  if (!once) {
    startDashboard(c);
    void notify(`engine online — watching P2P orders (${config.bybit.testnet ? "testnet" : "mainnet"})`);
  }

  const runSafely = async () => {
    try {
      await tick(c);
    } catch (err) {
      console.error(`[engine] tick error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  await runSafely();
  if (once) {
    await close();
    return;
  }
  setInterval(runSafely, config.pollIntervalSeconds * 1000);
}

main().catch((err) => {
  console.error("[engine] fatal:", err);
  process.exit(1);
});
