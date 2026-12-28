// ALAT (ALATPay) client (Node). Detects that a buyer's naira landed in our
// collection wallet, via the Transaction Monitoring API.
//
//   GET /alatpaytransaction/api/v1/transactions         (list / filter)
//   GET /alatpaytransaction/api/v1/transactions/{id}     (single)
//   Header: Ocp-Apim-Subscription-Key: <ALATPAY_API_KEY>
//
// NOTE ON SENDER NAME: the record carries a `customer` (firstName/lastName).
// For a raw transfer into a static wallet this may be the sender's bank name or
// may be empty — VERIFY against a real credit before trusting it for release.
// Amount + time window + unmatched-only are the primary keys; name corroborates.

import { config } from "./config.js";

const SUCCESS_STATES = new Set(["completed", "success", "successful", "paid"]);
const PENDING_STATES = new Set(["pending", "processing", "awaiting"]);

export interface AlatTransaction {
  id: string;
  amount: number;
  status: string;
  orderId: string;
  currency: string;
  customer: { firstName: string; lastName: string; email: string; phone: string };
  narration: string; // e.g. "NIP:...-Transfer from JOHN DOE" — carries sender for static wallet
  channel: string; // "Static Wallet", "Bank Transfer", etc.
  isStaticWallet: boolean;
  staticAccountNumber: string;
  createdAt: string;
  settledAt: string | null;
  virtualAccount: string;
  raw: Record<string, unknown>;
}

export class AlatError extends Error {
  constructor(public status: number | null, message: string, public endpoint: string) {
    super(`${endpoint} -> ${status ?? "ERR"}: ${message}`);
    this.name = "AlatError";
  }
}

function parseTxn(d: Record<string, unknown>): AlatTransaction {
  const c = (d.customer ?? {}) as Record<string, unknown>;
  return {
    id: String(d.id ?? ""),
    amount: Number(d.amount ?? 0),
    status: String(d.status ?? "").toLowerCase(),
    orderId: String(d.orderId ?? ""),
    currency: String(d.currency ?? ""),
    customer: {
      firstName: String(c.firstName ?? ""),
      lastName: String(c.lastName ?? ""),
      email: String(c.email ?? ""),
      phone: String(c.phone ?? ""),
    },
    narration: String(d.narration ?? ""),
    channel: String(d.channel ?? ""),
    isStaticWallet: Boolean(d.isStaticWallet),
    staticAccountNumber: String(d.staticAccountNumber ?? ""),
    createdAt: String(d.createdAt ?? ""),
    settledAt: d.settledAt ? String(d.settledAt) : null,
    virtualAccount: String(d.ngnVirtualBankAccountNumber ?? ""),
    raw: d,
  };
}

// Pull the sender's name out of a static-wallet narration. ALAT NIP credits
// look like "NIP:<SENDER NAME>-<description>", e.g.
//   "NIP:VICTOR JOSEPH OTUNG-MOBILE TRF TO WBP HIGHSCORE TECH - 001"
//   "NIP:HIGHSCORE TECH-Transfer from HIGHSCORE TECH"
// so the sender is the text between "NIP:" and the first "-". Falls back to a
// "Transfer from X" phrasing, then the customer object, then the raw narration.
export function senderName(t: AlatTransaction): string {
  const n = t.narration.trim();
  const nip = n.match(/^NIP:\s*([^-]+?)\s*-/i);
  if (nip && nip[1]) return nip[1].trim();
  const tf = n.match(/transfer\s+from\s+(.+)$/i);
  if (tf && tf[1]) return tf[1].trim();
  const cust = `${t.customer.firstName} ${t.customer.lastName}`.trim();
  if (cust) return cust;
  return n;
}

export function isSettled(t: AlatTransaction): boolean {
  return SUCCESS_STATES.has(t.status);
}
export function isPending(t: AlatTransaction): boolean {
  return PENDING_STATES.has(t.status);
}
export function payerName(t: AlatTransaction): string {
  return `${t.customer.firstName} ${t.customer.lastName}`.trim();
}

export class AlatClient {
  private base = config.alat.base;
  // The Transaction Monitoring API authenticates with the SECRET key as the
  // Ocp-Apim-Subscription-Key (the public API key returns 401 here). Fall back
  // to the API key only if no secret is configured.
  private key = config.alat.secretKey || config.alat.apiKey;
  private businessId = config.alat.businessId;
  private timeoutMs = 15000;

  private async get(path: string, query: Record<string, string | number | undefined> = {}): Promise<Record<string, unknown>> {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let resp: Response;
    try {
      resp = await fetch(url.toString(), {
        method: "GET",
        headers: { "Ocp-Apim-Subscription-Key": this.key, "Content-Type": "application/json" },
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new AlatError(null, `transport error: ${err instanceof Error ? err.message : String(err)}`, path);
    } finally {
      clearTimeout(timer);
    }
    let body: Record<string, unknown>;
    try {
      body = (await resp.json()) as Record<string, unknown>;
    } catch {
      throw new AlatError(resp.status, "non-JSON response", path);
    }
    if (!resp.ok) throw new AlatError(resp.status, JSON.stringify(body).slice(0, 200), path);
    return body;
  }

  async listTransactions(opts: { page?: number; limit?: number; status?: string; amount?: number; startAt?: string; endAt?: string } = {}): Promise<AlatTransaction[]> {
    const body = await this.get("/alatpaytransaction/api/v1/transactions", {
      Page: opts.page ?? 1,
      Limit: opts.limit ?? 50,
      BusinessId: this.businessId,
      Status: opts.status,
      Amount: opts.amount,
      StartAt: opts.startAt,
      EndAt: opts.endAt,
    });
    const data = body.data as unknown;
    const rows: Record<string, unknown>[] = Array.isArray(data)
      ? (data as Record<string, unknown>[])
      : Array.isArray((data as Record<string, unknown>)?.transactions)
        ? ((data as Record<string, unknown>).transactions as Record<string, unknown>[])
        : Array.isArray((data as Record<string, unknown>)?.items)
          ? ((data as Record<string, unknown>).items as Record<string, unknown>[])
          : data && typeof data === "object"
            ? [data as Record<string, unknown>]
            : [];
    return rows.map(parseTxn);
  }

  async getTransaction(transactionId: string): Promise<AlatTransaction> {
    const body = await this.get(`/alatpaytransaction/api/v1/transactions/${encodeURIComponent(transactionId)}`);
    return parseTxn((body.data ?? {}) as Record<string, unknown>);
  }
}
