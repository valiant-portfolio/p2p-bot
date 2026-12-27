// Bybit P2P Open API client (Node). Signs requests with the v5 HMAC scheme:
//   signInput = timestamp + apiKey + recvWindow + body   (POST body = exact JSON)
//   X-BAPI-SIGN = lowercase hex HMAC_SHA256(secret, signInput)
// Sign the EXACT bytes we send: serialise once, sign, post the same string.

import { createHmac } from "node:crypto";
import { config } from "./config.js";

const TESTNET_BASE = "https://api-testnet.bybit.com";
const MAINNET_BASE = "https://api.bybit.com";

export class P2PError extends Error {
  constructor(
    public retCode: number | string | null,
    public retMsg: string,
    public endpoint: string,
  ) {
    super(`${endpoint} -> retCode=${retCode} retMsg=${JSON.stringify(retMsg)}`);
    this.name = "P2PError";
  }
}

// --- order status (UNVERIFIED — confirm against live data before trusting) ---
export const BybitOrderStatus = {
  WAITING_FOR_CHAIN: 5,
  WAITING_FOR_PAY: 10, // buyer hasn't paid — never release
  WAITING_FOR_RELEASE: 20, // buyer marked paid — release only after bank match
  APPEALING: 30,
  CANCELLED: 40,
  COMPLETED: 50,
  PAID_PENDING: 60,
  PAID_70: 70,
  OBJECTION: 80,
  OBJECTION_CANCEL: 90,
  WAIT_OBJECTION: 100,
  OBJECTION_FINISH: 110,
} as const;

export function describeStatus(code: number): string {
  const hit = Object.entries(BybitOrderStatus).find(([, v]) => v === code);
  return hit ? hit[0] : `UNKNOWN(${code})`;
}

export const HUMAN_REVIEW_STATUSES = new Set<number>([
  BybitOrderStatus.APPEALING,
  BybitOrderStatus.OBJECTION,
  BybitOrderStatus.WAIT_OBJECTION,
]);
export const RELEASABLE_STATUSES = new Set<number>([BybitOrderStatus.WAITING_FOR_RELEASE]);
export const Side = { BUY: 0, SELL: 1 } as const;

export interface P2POrder {
  orderId: string;
  side: number;
  tokenId: string;
  currencyId: string;
  amount: string;
  price: string;
  quantity: string;
  status: number;
  counterpartyName: string;
  counterpartyId: string;
  sellerRealName: string;
  buyerRealName: string;
  createDate: string;
  transferLastSeconds: string;
  raw: Record<string, unknown>;
}

export function parseOrder(item: Record<string, unknown>): P2POrder {
  const g = (...keys: string[]): string => {
    for (const k of keys) {
      const v = item[k];
      if (v !== undefined && v !== null && v !== "") return String(v);
    }
    return "";
  };
  return {
    orderId: g("id", "orderId"),
    side: Number(item.side ?? -1),
    tokenId: g("tokenId"),
    currencyId: g("currencyId"),
    amount: g("amount"),
    price: g("price"),
    quantity: g("notifyTokenQuantity", "quantity"),
    status: Number(item.status ?? -1),
    counterpartyName: g("targetNickName"),
    counterpartyId: g("targetUserId"),
    sellerRealName: g("sellerRealName"),
    buyerRealName: g("buyerRealName"),
    createDate: g("createDate"),
    transferLastSeconds: g("transferLastSeconds"),
    raw: item,
  };
}

export class BybitP2PClient {
  readonly base: string;
  private key = config.bybit.apiKey;
  private secret = config.bybit.apiSecret;
  private recvWindow = config.bybit.recvWindow;
  private timeoutMs = 15000;

  constructor() {
    this.base = config.bybit.testnet ? TESTNET_BASE : MAINNET_BASE;
  }

  private sign(timestamp: string, body: string): string {
    return createHmac("sha256", this.secret)
      .update(`${timestamp}${this.key}${this.recvWindow}${body}`)
      .digest("hex");
  }

  private async post(path: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const body = JSON.stringify(params); // serialise ONCE
    const timestamp = String(Date.now());
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let resp: Response;
    try {
      resp = await fetch(`${this.base}${path}`, {
        method: "POST",
        headers: {
          "X-BAPI-API-KEY": this.key,
          "X-BAPI-TIMESTAMP": timestamp,
          "X-BAPI-RECV-WINDOW": this.recvWindow,
          "X-BAPI-SIGN": this.sign(timestamp, body),
          "Content-Type": "application/json",
        },
        body,
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new P2PError(null, `transport error: ${err instanceof Error ? err.message : String(err)}`, path);
    } finally {
      clearTimeout(timer);
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await resp.json()) as Record<string, unknown>;
    } catch {
      throw new P2PError(null, `non-JSON response (HTTP ${resp.status})`, path);
    }
    const retCode = (payload.retCode ?? payload.ret_code) as number | string | undefined;
    const retMsg = String(payload.retMsg ?? payload.ret_msg ?? "");
    if (retCode !== 0 && retCode !== "0") throw new P2PError(retCode ?? null, retMsg, path);
    return (payload.result as Record<string, unknown>) ?? {};
  }

  // --- reads ---
  getOrders(opts: { page?: number; size?: number; status?: number; side?: number } = {}): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = { page: opts.page ?? 1, size: Math.min(opts.size ?? 30, 30) };
    if (opts.status !== undefined) params.status = opts.status;
    if (opts.side !== undefined) params.side = opts.side;
    return this.post("/v5/p2p/order/simplifyList", params);
  }

  getOrderDetail(orderId: string): Promise<Record<string, unknown>> {
    return this.post("/v5/p2p/order/info", { orderId });
  }

  getOnlineAds(opts: { tokenId: string; currencyId: string; side: string; page?: string; size?: string }): Promise<Record<string, unknown>> {
    return this.post("/v5/p2p/item/online", {
      tokenId: opts.tokenId,
      currencyId: opts.currencyId,
      side: opts.side,
      page: opts.page ?? "1",
      size: opts.size ?? "10",
    });
  }

  getChatSessions(lastId = 0, size = 20, readStatus = 2): Promise<Record<string, unknown>> {
    return this.post("/v5/p2p/chat/session/list_v1", { lastId, size, readStatus });
  }

  // --- writes (callers must guard release behind confirmed payment) ---
  sendChatMessage(opts: { orderId: string; sessionId: string; message: string; contentType?: string }): Promise<Record<string, unknown>> {
    return this.post("/v5/p2p/chat/message/send_v1", {
      orderId: opts.orderId,
      sessionId: opts.sessionId,
      message: opts.message.slice(0, 1000),
      contentType: opts.contentType ?? "str",
    });
  }

  markOrderPaid(opts: { orderId: string; paymentType: string; paymentId: string }): Promise<Record<string, unknown>> {
    return this.post("/v5/p2p/order/pay", opts);
  }

  // IRREVERSIBLE. Only the settle step calls this, only after a confirmed match.
  releaseAssets(orderId: string): Promise<Record<string, unknown>> {
    return this.post("/v5/p2p/order/finish", { orderId });
  }
}
