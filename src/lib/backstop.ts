import { ltp, orderList, positions, type PlainOrder, type Position } from './dhanBot';
import { notify } from './notify';
import { backstopStep, modeOf, type StopView } from './stopRules';
import { exitNow } from './symbolOrders';
import { log, shared } from './te';

/**
 * The stuck-stop backstop (8 Dec 2026: Chemplast's stop triggered, the price jumped past its limit, and it sat unfilled
 * for 12 minutes while the loss doubled). A stop hit means OUT, now.
 *
 * Which stops: this server's own stops (correlationId te-s…: Algo Live's and the Charts page's Add SL) protecting an
 * open position. A stop is STUCK when Dhan says TRIGGERED and it is not filled, or when the last price is past its
 * limit and it is not filled (src/lib/stopRules.ts stuckReason). Stuck for 2 s (GRACE_MS) or more:
 *   BACKSTOP_MODE=on     close the position at once (symbolOrders exitNow: cancel every order of the stock, wait until
 *                        Dhan shows them gone, then buy / sell back), and push an alert either way;
 *   BACKSTOP_MODE=watch  (default) only log and push "would have closed it": for proving it on real trades first;
 *   BACKSTOP_MODE=off    nothing.
 * Each stop is acted on at most once (an exit that fails is alerted, never retried in a loop).
 *
 * When it looks: on every stop / target sync (Dhan's order stream fires the moment a stop triggers, and the 20 s check
 * while a trade is managed), and then every 0.5-1 s, by itself, only while a stop is stuck or the price is past a
 * stop's trigger. Prices (Dhan's LTP call) at most once a second, and only while one of these stops is open.
 */

const OPEN_STOP = ['PENDING', 'TRANSIT', 'PART_TRADED', 'TRIGGERED'];

interface BS { since: Map<string, number>; done: Set<string>; running: boolean; timer: ReturnType<typeof setTimeout> | null; ltps: Map<string, number>; ltpAt: number; ltpFailedAt: number }
const g = globalThis as unknown as { __teBackstop2?: BS };
const st: BS = (g.__teBackstop2 ??= { since: new Map(), done: new Set(), running: false, timer: null, ltps: new Map(), ltpAt: 0, ltpFailedAt: 0 });

export const backstopMode = () => modeOf(process.env.BACKSTOP_MODE?.trim().toLowerCase());

/** this server's stops still open */
export const ourStops = (ord: PlainOrder[]) => ord.filter((o) => /STOP_LOSS/.test(o.orderType) && (o.correlationId ?? '').startsWith('te-s') && OPEN_STOP.includes(o.orderStatus));

/** what of the stop is still to fill (Dhan sometimes leaves remainingQuantity at 0 on an order not filled at all) */
const remainingOf = (o: PlainOrder) => o.remainingQuantity || Math.max(0, o.quantity - (o.filledQty ?? 0));

/** the open position the stop protects (a BUY stop protects a short), if any */
const protects = (o: PlainOrder, pos: Position[]) => pos.find((x) => String(x.securityId) === String(o.securityId) && x.netQty && Math.sign(x.netQty) === (o.transactionType === 'BUY' ? -1 : 1));

function soon(ms: number) {
  if (st.timer) return;
  st.timer = setTimeout(() => { st.timer = null; if (shared.token) void backstopLook(shared.token).catch((e) => log(`backstop: ${(e as Error).message}`)); }, ms);
}

/** one look; pass `ord` / `pos` when they were just read (saves two calls) */
export async function backstopLook(token: string, ord?: PlainOrder[], pos?: Position[]): Promise<void> {
  const mode = backstopMode();
  if (mode === 'off' || st.running) return;
  st.running = true;
  try {
    ord ??= await orderList(token);
    const stops = ourStops(ord);
    if (!stops.length) { st.since.clear(); return; }
    pos ??= await positions(token);
    const live = stops.filter((o) => protects(o, pos!) && !shared.exiting.has(String(o.securityId)));
    if (!live.length) return;
    // prices: at most one call a second; a failure is logged once a minute and the status check still works without them
    if (Date.now() - st.ltpAt >= 1000) {
      try { st.ltps = await ltp(token, [...new Set(live.map((o) => String(o.securityId)))]); st.ltpAt = Date.now(); }
      catch (e) { if (Date.now() - st.ltpFailedAt > 60_000) { st.ltpFailedAt = Date.now(); log(`backstop: no prices from Dhan (${(e as Error).message}); watching the stop status only`); } }
    }
    const items = live.map((o) => {
      const view: StopView = { orderId: String(o.orderId), status: o.orderStatus, side: o.transactionType as 'BUY' | 'SELL', trigger: Number(o.triggerPrice) || 0, limit: Number(o.price) || 0, remaining: remainingOf(o) };
      return { o, view, ltp: st.ltps.get(String(o.securityId)) };
    });
    const steps = backstopStep(items.map(({ view, ltp: p }) => ({ view, ltp: p })), st.since, Date.now());
    let lookAgain = 0;
    for (const [i, s] of steps.entries()) {
      const { o, view, ltp: p } = items[i];
      const sid = String(o.securityId), name = o.tradingSymbol ?? sid;
      if (s.action === 'ok') {
        // the price past the trigger: the stop is at work; look again in a second in case it gets stuck
        if (p && view.trigger && (view.side === 'BUY' ? p >= view.trigger : p <= view.trigger)) lookAgain = lookAgain || 1000;
        continue;
      }
      if (s.action === 'wait') { lookAgain = 500; continue; }
      if (st.done.has(view.orderId)) continue;
      st.done.add(view.orderId);
      if (mode === 'watch') {
        log(`BACKSTOP (watch only) ${name}: ${s.reason}, stuck ${(s.stuckFor / 1000).toFixed(1)} s: would close the position now (BACKSTOP_MODE=on to act)`);
        notify(`Stop stuck: ${name}`, `${s.reason}. Backstop is in WATCH mode: it did NOT close it. Close it yourself now.`, true);
        continue;
      }
      log(`BACKSTOP ${name}: ${s.reason}, stuck ${(s.stuckFor / 1000).toFixed(1)} s: closing the position now`);
      notify(`Stop stuck: closing ${name}`, `${s.reason}. The backstop is closing the position now.`, true);
      const r = await exitNow(token, sid, `backstop: ${s.reason}`);
      if (r.errors.length) notify(`BACKSTOP FAILED: ${name}`, `Could not close it: ${r.errors.join('; ')}. CLOSE IT IN DHAN NOW.`, true);
      else notify(`Backstop closed ${name}`, r.done.join(', ') || 'closed');
    }
    if (lookAgain) soon(lookAgain);
  } finally { st.running = false; }
}

/** for the status call: what the backstop is doing */
export const backstopInfo = () => ({ mode: backstopMode(), stuck: st.since.size, acted: st.done.size });
