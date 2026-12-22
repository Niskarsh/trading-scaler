/**
 * Dhan's order limit (21 Dec 2026): 10 order calls in any second for the whole account. Four Algo Live trades are 4
 * entries + 4 stops + 4 targets = 12, all within about a second, so the last trade's stop was refused (DH-904).
 *
 * Every order this server places, changes or cancels passes here first:
 *  - 'urgent' (entries, stops, exits, cancels): goes at once unless URGENT calls already left in the window, so
 *    4 entries and their 4 stops never wait;
 *  - 'low' (targets): only while fewer than LOW calls left in the window (order-list reads counted too, in case Dhan
 *    counts them), and never while something urgent waits. A target a second late costs nothing; a stop does.
 */
export type Priority = 'urgent' | 'low';
/** the waits before each new try of something Dhan rate-limited: 3 quick ones, then 2 that back off; then he is told */
export const RETRY = [300, 300, 300, 1000, 2000];
export const WINDOW_MS = 1100, URGENT = 9, LOW = 5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Gate { writes: number[]; reads: number[]; urgentWaiting: number; lowFrom: number }
const g = globalThis as unknown as { __teGate?: Gate };
const st: Gate = (g.__teGate ??= { writes: [], reads: [], urgentWaiting: 0, lowFrom: 0 });

/** ms until a call of this priority may leave (0 = now) */
export function waitFor(p: Priority, s: Gate, now: number): number {
  s.writes = s.writes.filter((t) => now - t < WINDOW_MS); s.reads = s.reads.filter((t) => now - t < WINDOW_MS);
  if (p === 'urgent') return s.writes.length < URGENT ? 0 : s.writes[s.writes.length - URGENT] + WINDOW_MS - now;
  if (now < s.lowFrom) return s.lowFrom - now;
  if (s.urgentWaiting) return 50;
  const all = [...s.writes, ...s.reads].sort((a, b) => a - b);
  return all.length < LOW ? 0 : all[all.length - LOW] + WINDOW_MS - now;
}

/** waits for its turn, then counts itself */
export async function takeTurn(p: Priority): Promise<void> {
  let ms = waitFor(p, st, Date.now());
  if (ms > 0 && p === 'urgent') st.urgentWaiting++;
  const queued = ms > 0 && p === 'urgent';
  try { while (ms > 0) { await sleep(Math.max(5, ms)); ms = waitFor(p, st, Date.now()); } st.writes.push(Date.now()); }
  finally { if (queued) st.urgentWaiting--; }
}
/** an order-list read left (never held back) */
export const countRead = () => { st.reads.push(Date.now()); };
/** Dhan said "too many": targets stay off for a moment, so what is urgent gets through */
export const limitedNow = () => { st.lowFrom = Date.now() + 1000; };
