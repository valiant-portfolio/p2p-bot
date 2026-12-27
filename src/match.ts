// Payment-to-order matching. Kept separate so the rules are easy to read and
// test. Conservative by design: when unsure, DON'T match — a human decides.

import type { AlatTransaction } from "./alat.js";
import { payerName } from "./alat.js";
import type { OrderDoc } from "./db.js";

// Naira amounts: order is integer, ALAT is decimal. Match within 1 naira.
export function amountMatches(order: OrderDoc, txn: AlatTransaction): boolean {
  return Math.abs(Math.round(txn.amount) - order.fiatAmount) <= 1;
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
// appears in the longer. Empty payer name => no match (can't corroborate).
export function nameMatches(order: OrderDoc, txn: AlatTransaction): boolean {
  const a = tokens(order.buyerRealName);
  const b = tokens(payerName(txn));
  if (a.length === 0 || b.length === 0) return false;
  const setB = new Set(b);
  const shared = a.filter((t) => setB.has(t));
  if (shared.length >= 2) return true;
  const shorter = a.length <= b.length ? a : b;
  const longerSet = a.length <= b.length ? setB : new Set(a);
  return shorter.every((t) => longerSet.has(t));
}

export interface MatchResult {
  txn: AlatTransaction;
  nameMatched: boolean;
}

// Find the single unmatched, settled ALAT credit for this order. Returns null
// if none — or if MORE THAN ONE amount-matches (ambiguous => human decides).
export function findMatch(
  order: OrderDoc,
  settledTxns: AlatTransaction[],
  usedTxnIds: Set<string>,
): MatchResult | null {
  const candidates = settledTxns.filter(
    (t) => !usedTxnIds.has(t.id) && amountMatches(order, t),
  );
  if (candidates.length === 0) return null;
  if (candidates.length > 1) {
    // Amount alone is ambiguous; only accept if exactly one also name-matches.
    const named = candidates.filter((t) => nameMatches(order, t));
    if (named.length !== 1) return null;
    return { txn: named[0], nameMatched: true };
  }
  const txn = candidates[0];
  return { txn, nameMatched: nameMatches(order, txn) };
}
