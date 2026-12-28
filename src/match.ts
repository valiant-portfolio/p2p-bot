// Payment-to-order matching. Kept separate so the rules are easy to read and
// test. Conservative by design: when unsure, DON'T match — a human decides.
//
// Primary key is the AMOUNT (exact to the naira). Name is a secondary check:
// for a static-wallet credit the sender name is the paying bank account's
// holder, which often differs from the Bybit username, so we never REQUIRE a
// name match to match a payment — we only record whether it corroborated, and
// use it to break ties when two credits share an amount.

import type { OrderDoc } from "./db.js";

// The minimal shape the matcher needs from an ALAT credit.
export interface MatchableCredit {
  id: string;
  amount: number;
  senderName: string;
}

// Naira amounts: order is integer, ALAT is decimal. Match within 1 naira.
export function amountMatches(order: OrderDoc, credit: MatchableCredit): boolean {
  return Math.abs(Math.round(credit.amount) - order.fiatAmount) <= 1;
}

function tokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

// Nigerian names arrive in varied order and spelling. Consider it a match when
// at least two name tokens are shared, OR every token of the shorter name
// appears in the longer. Empty name => no match (can't corroborate).
export function nameMatches(order: OrderDoc, credit: MatchableCredit): boolean {
  const a = tokens(order.buyerRealName);
  const b = tokens(credit.senderName);
  if (a.length === 0 || b.length === 0) return false;
  const setB = new Set(b);
  const shared = a.filter((t) => setB.has(t));
  if (shared.length >= 2) return true;
  const shorter = a.length <= b.length ? a : b;
  const longerSet = a.length <= b.length ? setB : new Set(a);
  return shorter.every((t) => longerSet.has(t));
}

export interface MatchResult {
  credit: MatchableCredit;
  nameMatched: boolean;
}

// Find the single unmatched credit for this order. Returns null if none — or if
// MORE THAN ONE amount-matches and the name can't single one out (ambiguous =>
// human decides).
export function findMatch(
  order: OrderDoc,
  credits: MatchableCredit[],
  usedIds: Set<string>,
): MatchResult | null {
  const candidates = credits.filter(
    (c) => !usedIds.has(c.id) && amountMatches(order, c),
  );
  if (candidates.length === 0) return null;
  if (candidates.length > 1) {
    // Amount alone is ambiguous; only accept if exactly one also name-matches.
    const named = candidates.filter((c) => nameMatches(order, c));
    if (named.length !== 1) return null;
    return { credit: named[0], nameMatched: true };
  }
  const credit = candidates[0];
  return { credit, nameMatched: nameMatches(order, credit) };
}
