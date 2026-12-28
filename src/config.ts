// Loads and validates environment config once, at startup.
import "dotenv/config";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function opt(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}

export const config = {
  bybit: {
    testnet: bool("BYBIT_P2P_TESTNET", true),
    apiKey: req("BYBIT_P2P_API_KEY"),
    apiSecret: req("BYBIT_P2P_API_SECRET"),
    recvWindow: opt("BYBIT_P2P_RECV_WINDOW", "5000"),
  },
  alat: {
    base: opt("ALATPAY_API_BASE", "https://apibox.alatpay.ng"),
    apiKey: req("ALATPAY_API_KEY"),
    secretKey: opt("ALATPAY_SECRET_KEY"),
    webhookSecret: opt("ALATPAY_WEBHOOK_SECRET"),
    businessId: req("ALATPAY_BUSINESS_ID"),
  },
  mongo: {
    uri: opt("MONGODB_URI", "mongodb://127.0.0.1:27017/p2p"),
    db: opt("MONGODB_DB", "p2p"),
  },
  dashboard: {
    port: Number(opt("DASHBOARD_PORT", "8080")),
    user: opt("DASHBOARD_USER", "admin"),
    pass: opt("DASHBOARD_PASS", ""), // empty = dashboard disabled (never run open)
  },
  telegram: {
    botToken: opt("TELEGRAM_BOT_TOKEN"), // reuse the forex bot's token
    chatId: opt("TELEGRAM_CHAT_ID"),
  },
  pollIntervalSeconds: Number(opt("POLL_INTERVAL_SECONDS", "60")),
} as const;
