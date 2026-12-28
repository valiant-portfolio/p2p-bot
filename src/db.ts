// MongoDB data layer for the P2P desk.
//
// Collections (same model as the retired Postgres schema):
//   orders    — mirror of Bybit orders + our lifecycle state
//   payments  — the fiat leg detected via ALAT
//   releases  — append-ONCE audit of escrow releases (unique on orderId)
//   events    — append-only audit log
//   config    — single settings doc (_id: "config")
//
// Safety invariants enforced by indexes, not hopeful code:
//   orders.bybitOrderId  UNIQUE  — one row per Bybit order (idempotent upserts)
//   releases.orderId     UNIQUE  — physically impossible to release twice

import { MongoClient, type Db, type Collection } from "mongodb";
import { config } from "./config.js";

// OUR internal lifecycle (distinct from Bybit's numeric status).
export type OrderState =
  | "new"
  | "awaiting_payment"
  | "payment_confirmed"
  | "released"
  | "paid_out"
  | "completed"
  | "cancelled"
  | "needs_human";

export type PayState = "awaiting" | "confirmed" | "mismatch" | "expired" | "failed";

export interface OrderDoc {
  bybitOrderId: string;
  side: number; // 0 buy, 1 sell
  tokenId: string;
  currencyId: string;
  fiatAmount: number;
  price: number;
  quantity: number;
  bybitStatus: number;
  state: OrderState;
  counterpartyName: string;
  counterpartyId: string;
  sellerRealName: string;
  buyerRealName: string;
  sessionId?: string;
  bybitCreatedAt?: string;
  firstSeenAt: Date;
  updatedAt: Date;
  raw?: unknown;
}

export interface PaymentDoc {
  orderId: string; // bybitOrderId this payment settles
  alatTransactionId?: string;
  expectedAmount: number;
  confirmedAmount?: number;
  senderName?: string;
  nameMatched?: boolean;
  state: PayState;
  confirmedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  raw?: unknown;
}

export interface ReleaseDoc {
  orderId: string; // UNIQUE
  paymentId?: string;
  decidedBy: string; // "auto" | "human:<email>"
  succeeded: boolean;
  bybitResponse?: unknown;
  createdAt: Date;
}

export interface EventDoc {
  orderId?: string;
  kind: string;
  detail?: string;
  data?: unknown;
  createdAt: Date;
}

export interface ConfigDoc {
  _id: string; // "config"
  autonomous: boolean;
  autoReleaseEnabled: boolean;
  autoPayoutEnabled: boolean;
  maxAutoReleaseNgn: number; // 0 = never auto-release
  requireNameMatch: boolean;
  updatedAt: Date;
}

// Every ALAT transaction the watcher has already seen (so a restart does not
// re-notify old credits). _id is the ALAT transaction id.
export interface AlatSeenDoc {
  _id: string; // ALAT transaction id
  amount: number;
  status: string;
  firstSeenAt: Date;
}

// A verified ALAT credit, written by the watcher, matched by the engine.
// _id is the ALAT transaction reference.
export interface CreditDoc {
  _id: string; // ALAT transaction reference
  amount: number;
  senderName: string; // from narration ("Transfer from X")
  status: string; // "completed"
  channel: string; // "Static Wallet"
  narration: string;
  alatCreatedAt: string;
  matched: boolean;
  matchedOrderId: string | null;
  firstSeenAt: Date;
  raw?: unknown;
}

let client: MongoClient | null = null;
let db: Db | null = null;

export interface Collections {
  orders: Collection<OrderDoc>;
  payments: Collection<PaymentDoc>;
  releases: Collection<ReleaseDoc>;
  events: Collection<EventDoc>;
  config: Collection<ConfigDoc>;
  alatSeen: Collection<AlatSeenDoc>;
  credits: Collection<CreditDoc>;
}

export async function connect(): Promise<Collections> {
  if (!client) {
    client = new MongoClient(config.mongo.uri);
    await client.connect();
    db = client.db(config.mongo.db);
    await ensureIndexes(db);
    await ensureConfig(db);
  }
  return cols(db!);
}

export async function close(): Promise<void> {
  await client?.close();
  client = null;
  db = null;
}

function cols(d: Db): Collections {
  return {
    orders: d.collection<OrderDoc>("orders"),
    payments: d.collection<PaymentDoc>("payments"),
    releases: d.collection<ReleaseDoc>("releases"),
    events: d.collection<EventDoc>("events"),
    config: d.collection<ConfigDoc>("config"),
    alatSeen: d.collection<AlatSeenDoc>("alat_seen"),
    credits: d.collection<CreditDoc>("credits"),
  };
}

async function ensureIndexes(d: Db): Promise<void> {
  await d.collection("orders").createIndex({ bybitOrderId: 1 }, { unique: true });
  await d.collection("orders").createIndex({ state: 1 });
  await d.collection("payments").createIndex({ orderId: 1 });
  await d.collection("payments").createIndex({ alatTransactionId: 1 }, { unique: true, sparse: true });
  await d.collection("releases").createIndex({ orderId: 1 }, { unique: true });
  await d.collection("events").createIndex({ orderId: 1, createdAt: -1 });
  await d.collection("credits").createIndex({ matched: 1, status: 1 });
}

// Create the single config doc, disarmed, if it doesn't exist yet.
async function ensureConfig(d: Db): Promise<void> {
  await d.collection<ConfigDoc>("config").updateOne(
    { _id: "config" },
    {
      $setOnInsert: {
        autonomous: false,
        autoReleaseEnabled: false,
        autoPayoutEnabled: false,
        maxAutoReleaseNgn: 0,
        requireNameMatch: true,
        updatedAt: new Date(),
      },
    },
    { upsert: true },
  );
}

// Append to the audit log. Never throws into the caller's path.
export async function logEvent(c: Collections, ev: Omit<EventDoc, "createdAt">): Promise<void> {
  try {
    await c.events.insertOne({ ...ev, createdAt: new Date() });
  } catch {
    /* logging must never break the engine */
  }
}
