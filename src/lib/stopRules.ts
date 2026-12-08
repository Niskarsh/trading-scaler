/**
 * The pure rules behind stops (no Dhan calls, no state): unit-tested in tests/stopRules.test.ts.
 *
 *  1. How far a stop-limit's limit sits past its trigger. A wider gap costs nothing on a normal stop (a triggered
 *     stop-limit fills at the best price available, usually a tick or two past the trigger); it only decides how far a
 *     spike can run before the stop is left unfilled. 8 Dec 2026: Chemplast's 0.5% (₹1.58 on a ~₹14 daily range) was
 *     jumped and the stop sat unfilled for 12 minutes. So the gap is a quarter of the stock's usual daily range when
 *     that is known, never under STOP_LIMIT_BUFFER_PCT (default 1%).
 *  2. When a stop is STUCK: it should have filled and has not. Then the backstop (src/lib/backstop.ts) closes the
 *     position at once, as a stop hit always should.
 */

export const TICK = 0.05;
const r2 = (v: number) => Number(v.toFixed(2));
/** up / down to the NSE tick */
export const tickUp = (v: number) => r2(Math.ceil(v / TICK - 1e-9) * TICK);
export const tickDown = (v: number) => r2(Math.floor(v / TICK + 1e-9) * TICK);

/** a quarter of the usual daily range */
export const ADR_SHARE = 0.25;
/** the gap Dhan's older default used, the last thing tried if wider gaps are refused */
export const NARROWEST_PCT = 0.5;

/** the limit of a stop-limit `gap` rupees past the trigger, on the side that fills (a BUY stop's limit is above it) */
export const limitAt = (trigger: number, side: 'BUY' | 'SELL', gap: number) => (side === 'BUY' ? tickUp(trigger + gap) : tickDown(trigger - gap));

/**
 * The limits to try for a stop, widest first: max(pct% of the trigger, ADR_SHARE x adr), then pct%, then NARROWEST_PCT%.
 * Dhan refuses a limit too far from its trigger ("beyond permissible range"); placePair then tries the next one.
 * Always distinct and always on the filling side of the trigger.
 */
export function stopLimits(trigger: number, side: 'BUY' | 'SELL', pct: number, adr?: number): number[] {
  const p = Number.isFinite(pct) && pct > 0 ? pct : 1;
  const gaps = [Math.max((p / 100) * trigger, adr && adr > 0 ? ADR_SHARE * adr : 0), (p / 100) * trigger, (NARROWEST_PCT / 100) * trigger];
  const out: number[] = [];
  for (const g of gaps) {
    const lim = limitAt(trigger, side, Math.max(g, TICK));
    if (!out.includes(lim)) out.push(lim);
  }
  return out;
}

/** does Dhan's refusal say the limit is too far from the trigger (so a narrower one may be taken)? */
export const isRangeRefusal = (msg: string) => /permissible|range|LPP|price band|circuit|protection/i.test(msg);

/** a stop as the backstop sees it */
export interface StopView {
  orderId: string; status: string; side: 'BUY' | 'SELL'; trigger: number; limit: number;
  /** what is still to fill */
  remaining: number;
}

/**
 * Why this stop is stuck, or null if it is not:
 *  - Dhan says TRIGGERED and it still has quantity to fill (it went to the exchange as a limit and the price is past it);
 *  - or the last price is already past its LIMIT (for a BUY stop: above it) while it has quantity to fill: whatever
 *    Dhan's status says, it cannot fill at that price.
 * The price past the trigger but not the limit is a normal stop at work, not stuck.
 */
export function stuckReason(s: StopView, ltp?: number): string | null {
  if (!(s.remaining > 0)) return null;
  if (s.status === 'TRIGGERED') return `triggered at ${s.trigger} but not filled (limit ${s.limit}${ltp ? `, price ${ltp}` : ''})`;
  if (ltp && ltp > 0 && s.limit > 0 && (s.side === 'BUY' ? ltp > s.limit : ltp < s.limit)) return `price ${ltp} is past the stop's limit ${s.limit} (trigger ${s.trigger}) and it is not filled`;
  return null;
}

/** how long a stop must stay stuck before the backstop acts (a stop that just triggered gets a moment to fill) */
export const GRACE_MS = 2000;

export type BackstopMode = 'off' | 'watch' | 'on';
export const modeOf = (v: string | undefined): BackstopMode => (v === 'on' || v === 'off' ? v : 'watch');

/**
 * One look at the stops: `since` holds when each stop was first seen stuck (kept between looks; updated here).
 * Returns, per stop, 'ok' (not stuck: forgotten), 'wait' (stuck, inside the grace: look again soon) or 'exit'
 * (stuck for GRACE_MS or longer: close the position).
 */
export function backstopStep(stops: { view: StopView; ltp?: number }[], since: Map<string, number>, now: number, graceMs = GRACE_MS): { orderId: string; action: 'ok' | 'wait' | 'exit'; reason: string | null; stuckFor: number }[] {
  const seen = new Set<string>();
  const out = stops.map(({ view, ltp }) => {
    seen.add(view.orderId);
    const reason = stuckReason(view, ltp);
    if (!reason) { since.delete(view.orderId); return { orderId: view.orderId, action: 'ok' as const, reason, stuckFor: 0 }; }
    const at = since.get(view.orderId) ?? now;
    since.set(view.orderId, at);
    const stuckFor = now - at;
    return { orderId: view.orderId, action: stuckFor >= graceMs ? 'exit' as const : 'wait' as const, reason, stuckFor };
  });
  // a stop no longer open (filled, cancelled) is forgotten
  for (const id of [...since.keys()]) if (!seen.has(id)) since.delete(id);
  return out;
}
