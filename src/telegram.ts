// Telegram notifier. Reuses the SAME bot token + chat as the forex trading bot
// (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID). Every message is headed "P2P Desk"
// so it's distinguishable from the trading bot's messages in the shared chat.
//
// Philosophy (matches the trading bot): quiet by default. We only ping on
// things worth a human's glance — a new live order, payment confirmed, a
// release, a failure, or something needing attention. Not every tick.

import { config } from "./config.js";

export async function notify(text: string): Promise<void> {
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: `🅿️ <b>P2P Desk</b>\n${text}`,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
  } catch {
    /* notifications must never break the engine */
  }
}
