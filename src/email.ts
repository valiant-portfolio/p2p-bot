// Reads ALAT "Payment Notification" emails over IMAP (read-only) and pulls out
// the Transaction Reference (a GUID) from each. We never trust the email's
// numbers — the reference is used to verify the payment via ALAT's API.
//
// We do NOT mark mail as read or move it; de-duplication happens in Mongo by
// reference. Each poll searches only recent mail from the ALAT sender, so the
// rest of the inbox is untouched and the scan stays cheap.

import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { config } from "./config.js";

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface AlatEmail {
  reference: string;
  subject: string;
  date: Date;
}

export function emailConfigured(): boolean {
  return Boolean(config.email.user && config.email.pass);
}

// Strip HTML tags and collapse whitespace so a wrapped reference becomes one
// contiguous string we can regex.
function flatten(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Connect, find recent ALAT payment emails, return their references.
export async function fetchAlatReferences(): Promise<AlatEmail[]> {
  const { host, port, user, pass, fromFilter, sinceDays } = config.email;
  const client = new ImapFlow({
    host,
    port,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  const out: AlatEmail[] = [];
  const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);

  await client.connect();
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      // Search recent mail from the ALAT sender.
      const search: Record<string, unknown> = { since };
      if (fromFilter) search.from = fromFilter;
      const uids = await client.search(search, { uid: true });
      if (!uids || uids.length === 0) return out;

      // Only look at the most recent matches (newest references are what matter).
      const recent = uids.slice(-50);
      for await (const msg of client.fetch(
        recent.join(","),
        { uid: true, envelope: true, source: true },
        { uid: true },
      )) {
        const subject = msg.envelope?.subject ?? "";
        if (!msg.source) continue;
        // Decode the MIME (handles quoted-printable/base64) to real text.
        const parsed = await simpleParser(msg.source);
        const body = flatten(`${parsed.text ?? ""} ${parsed.html || ""}`);
        // Must look like an ALAT payment notification.
        if (!/received a payment|payment notification|transaction reference/i.test(body)) continue;
        const refMatch = body.match(GUID);
        if (!refMatch) continue;
        out.push({
          reference: refMatch[0].toLowerCase(),
          subject,
          date: msg.envelope?.date ?? new Date(),
        });
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}
