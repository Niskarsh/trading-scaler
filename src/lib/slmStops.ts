import { cancelLeg, cancelOrder, isLimited, isUnclear, limitOrder, modifyOrder, orderList, positions, stopLimitOrder, superOrders, type PlainOrder, type Position } from './dhanBot';
import { istNow, legChanged, log, markGone, shared, tickOf } from './te';
import { coarserTick, isRangeRefusal, isTickRefusal, rejectedLeg, stopLimits, tickNear } from './stopRules';
import { backstopLook } from './backstop';
import { notify } from './notify';
import { clearDanger, reviewDanger, setDanger } from './danger';
import { RETRY } from './rateGate';

/**
 * Stop / target PAIRS: a stop-limit at the exchange plus a target LIMIT, for
 *  - Algo Live trades: the entry is a plain market order; once it fills, its stop and target go in (placePair), and
 *  - the Charts page's Add stop: a pair for a position already open.
 * Dhan's API takes no stop without a limit price (13 Nov 2026: an SL-M with price 0 was refused, DH-906), so the stop's
 * limit sits past its trigger: once triggered it fills at the best price up to there. The gap (8 Dec 2026, after a 0.5%
 * gap was jumped): a quarter of the stock's usual daily range when Algo Live sends it, never under STOP_LIMIT_BUFFER_PCT
 * (default 1%); if Dhan refuses it as too far, the next narrower one (src/lib/stopRules.ts stopLimits). A stop that is
 * still left unfilled is closed by the backstop (src/lib/backstop.ts).
 * Dragging the stop line (or Break-even) moves trigger and limit together (dhanBot modifyOrder keeps the gap).
 *
 * syncPairs runs (one at a time) when Dhan's order stream says an order changed, and every 20 s straight from Dhan while
 * a trade is managed (src/lib/orderStream.ts), so a dropped stream never leaves a pair unmanaged:
 *  - an Algo Live entry that filled gets its pair (placed once; whatever Dhan refuses is reported, not retried);
 *  - position flat (stop or target filled, or closed by hand): what is left is cancelled (not in the first 15 s
 *    after placing: the position list can lag; it looks again then);
 *  - the stop / target quantity follows the open quantity (an entry still filling, a target filled in part).
 *
 * Hard rules (13 Nov 2026, when a stop was cancelled before its replacement existed and a refused cancel looped):
 *  - nothing here ever cancels or changes a stop while the position it protects is open, except to match its quantity;
 *  - an order action Dhan refused is never retried by itself (`shared.failed`); the stream syncs at most every 3 s.
 *    One exception (16 Dec 2026), at most once per stop / target: a price off the stock's tick is sent again on the next
 *    coarser tick. Dhan takes an order first and the exchange can reject it a moment later, so every stop / target sent is
 *    looked up in Dhan's order book ~2 s later (checkRejected); one that was rejected raises an alert.
 *  - a rate-limit refusal is not a refusal (21 Dec 2026: the 4th trade's stop was refused, DH-904, and never sent): the
 *    call never reached the exchange. All stops go first, then the targets (src/lib/rateGate.ts); one still refused is
 *    owed (`shared.owed`) and tried 5 more times (3 after 0.3 s, then after 1 s and 2 s), looking at the position before
 *    each. Then nothing more is sent: it goes over the whole Algo Live page for him to add (src/lib/danger.ts).
 */

const OPEN = ['PENDING', 'TRANSIT', 'PART_TRADED', 'TRIGGERED'];
const FRESH_MS = 15_000;
export const BUFFER_PCT = () => { const v = Number(process.env.STOP_LIMIT_BUFFER_PCT ?? 1); return Number.isFinite(v) && v > 0 ? v : 1; };
const isOurStop = (o: PlainOrder) => /STOP_LOSS/.test(o.orderType) && (o.correlationId ?? '').startsWith('te-s') && OPEN.includes(o.orderStatus);
const isOurTarget = (o: PlainOrder) => o.orderType === 'LIMIT' && (o.correlationId ?? '').startsWith('te-t') && OPEN.includes(o.orderStatus);
const left = (o: PlainOrder) => o.remainingQuantity || o.quantity;

/** the limit of a stop-limit with no daily range known: BUFFER_PCT past the trigger, on the side that fills */
export const stopLimitPrice = (trigger: number, side: 'BUY' | 'SELL') => stopLimits(trigger, side, BUFFER_PCT())[0];

/** actions of this sync Dhan rate-limited: done on the next look, at most twice more (each already had its own tries) */
const limitedKeys = new Set<string>(), limitedCount = new Map<string, number>();

/** runs an order action once: if Dhan refused it, it is logged and never tried again by itself */
async function once(key: string, what: string, f: () => Promise<unknown>): Promise<boolean> {
  if (shared.failed.has(key)) return false;
  try { await f(); return true; }
  catch (e) {
    const n = (limitedCount.get(key) ?? 0) + 1;
    if (isLimited(e) && n < 3) { limitedCount.set(key, n); limitedKeys.add(key); log(`${what}: rate limit, again in a moment`); return false; }
    shared.failed.add(key); log(`${what}: ${(e as Error).message} (not retried: act on it in Dhan or on the chart)`); return false; }
}

/** something he must act on: the log, his phone (ntfy, when set up) and tradereye's Algo Live page (status) */
function alertHim(title: string, msg: string) {
  log(`ALERT ${title}: ${msg}`);
  notify(title, msg, true);
  shared.alerts.push({ at: Date.now(), msg: `${title}: ${msg}` });
  if (shared.alerts.length > 30) shared.alerts.shift();
}

/** a sync in `ms`, whatever the stream does; and again if that one asks for it */
function lookIn(token: string, ms: number) {
  setTimeout(() => { void syncPairs(token).then((again) => { if (again > 0) lookIn(token, again); }).catch(() => 0); }, ms);
}

/** one more sync in `ms` (one timer, however many ask: the soonest wins) */
let retryTimer: ReturnType<typeof setTimeout> | null = null, retryAt = 0;
function retrySoon(token: string, ms: number) {
  if (retryTimer) { if (retryAt <= Date.now() + ms) return; clearTimeout(retryTimer); }
  retryAt = Date.now() + ms;
  retryTimer = setTimeout(() => { retryTimer = null; void syncPairs(token).catch(() => 0); }, ms);
}

/** places a stop and / or a target (whichever is given) closing `qty` of a position; returns what was placed and what Dhan refused */
export async function placePair(token: string, o: { securityId: string; side: 'BUY' | 'SELL'; qty: number; stop?: number; target?: number; productType?: string; why: string; adr?: number; retried?: boolean; quick?: boolean }) {
  const date = istNow().date.replace(/-/g, ''), sid = o.securityId, done: string[] = [], errors: string[] = [];
  /** refused only for the rate limit, or no clear answer: worth another try */
  const limited = { stop: false, target: false };
  shared.pairAt.set(sid, Date.now());
  /** remembered until finished, so a rejection that comes after Dhan took the order is noticed (checkRejected) */
  const sent = (kind: 'stop' | 'target', want: number, tick: number, retried: boolean, r: { orderId?: string } | null) => {
    if (r?.orderId) shared.legs.set(String(r.orderId), { kind, securityId: sid, side: o.side, want, tick, at: Date.now(), retried, productType: o.productType, adr: o.adr });
  };
  /** runs `f` on the stock's tick; refused for being off the tick: once more on the next coarser one */
  const onTick = async (kind: 'stop' | 'target', f: (tick: number, retried: boolean) => Promise<string | null>): Promise<string | null> => {
    const t = tickOf(sid), err = await f(t, !!o.retried), next = coarserTick(t);
    if (err === null || !isTickRefusal(err) || o.retried || !next) return err;
    log(`pair ${sid}: ${kind} refused on a ${t} tick (${err}); once more on ${next}`);
    shared.ticks.set(sid, next);
    return f(next, true);
  };
  if (o.stop) {
    const want = o.stop;
    const last = await onTick('stop', async (tick, retried) => {
      // widest gap first; a refusal for the gap being too far tries the next narrower one (a refused order was never placed)
      const st = tickNear(want, tick), lims = stopLimits(st, o.side, BUFFER_PCT(), o.adr, tick);
      for (const [i, lim] of lims.entries()) {
        try {
          sent('stop', want, tick, retried, await stopLimitOrder(token, { securityId: sid, side: o.side, qty: o.qty, trigger: st, price: lim, productType: o.productType, quick: o.quick, correlationId: `te-s${date}-${sid}-${(Date.now() + i) % 10000}`.slice(0, 30) }));
          done.push(`stop ${o.side} ${o.qty} at ${st} (fills up to ${lim})`);
          shared.slm.set(sid, st);
          clearDanger(sid, 'stop');
          return null;
        } catch (e) {
          const msg = (e as Error).message;
          limited.stop = isLimited(e) || isUnclear(e);
          if (!isRangeRefusal(msg) || i === lims.length - 1) return msg;
          log(`pair ${sid}: Dhan refused the stop's limit ${lim} (${msg}); trying ${lims[i + 1]}`);
        }
      }
      return 'no limit to try';
    });
    if (last !== null) errors.push(`STOP NOT PLACED: ${last}. The position has no stop: add one on the chart or in Dhan`);
  }
  if (o.target) {
    const want = o.target;
    const last = await onTick('target', async (tick, retried) => {
      const tg = tickNear(want, tick);
      try {
        sent('target', want, tick, retried, await limitOrder(token, { securityId: sid, side: o.side, qty: o.qty, price: tg, productType: o.productType, quick: o.quick, correlationId: `te-t${date}-${sid}-${Date.now() % 10000}`.slice(0, 30) }));
        done.push(`target ${o.side} ${o.qty} at ${tg}`);
        clearDanger(sid, 'target');
        return null;
      } catch (e) { limited.target = isLimited(e) || isUnclear(e); return (e as Error).message; }
    });
    if (last !== null) errors.push(`target not placed: ${last}`);
  }
  log(`pair ${sid} (${o.why}): ${done.join(', ') || 'nothing placed'}${errors.length ? ` · ${errors.join('; ')}` : ''}`);
  // did the exchange take them? asked of Dhan's order book directly, not left to the order stream
  if (done.length) lookIn(token, 2000);
  return { done, errors, limited };
}

/**
 * Stops / targets this server sent that the exchange rejected after Dhan had taken them (the order book says REJECTED).
 * Decided by stopRules rejectedLeg: each rejected order is acted on once. True = the position is not in Dhan's list yet
 * (a fresh fill): look again soon.
 */
async function checkRejected(token: string, ord: PlainOrder[], pos: Position[]): Promise<boolean> {
  let soon = false;
  for (const [id, leg] of [...shared.legs]) {
    const x = ord.find((o) => String(o.orderId) === id);
    if (!x) continue; // not in this read
    if (x.orderStatus !== 'REJECTED') { if (['TRADED', 'CANCELLED', 'EXPIRED', 'CLOSED'].includes(x.orderStatus)) shared.legs.delete(id); continue; }
    const sid = leg.securityId;
    if (shared.exiting.has(sid)) continue; // being closed right now
    const p = pos.find((y) => String(y.securityId) === sid && y.netQty && Math.sign(y.netQty) === (leg.side === 'BUY' ? -1 : 1));
    if (!p && Date.now() - leg.at < FRESH_MS) { soon = true; continue; }
    shared.legs.delete(id); // before acting: never twice
    const reason = x.omsErrorDescription ?? 'no reason given', name = x.tradingSymbol ?? sid, what = leg.kind === 'stop' ? 'STOP' : 'Target';
    const covered = ord.some((y) => String(y.securityId) === sid && y.transactionType === leg.side && OPEN.includes(y.orderStatus) && (leg.kind === 'stop' ? /STOP_LOSS/.test(y.orderType) : y.orderType === 'LIMIT'));
    const act = rejectedLeg(leg, { reason, open: !!p, covered, removed: leg.kind === 'stop' && shared.slm.get(sid) === 0 });
    log(`${leg.kind} ${name} ${id}: rejected by the exchange (${reason}): ${act}`);
    if (act === 'drop') continue;
    const bare = leg.kind === 'stop' ? 'The position has NO STOP: add one in Dhan now' : 'The position has no target: add one on the chart or in Dhan';
    if (act === 'alert') { setDanger(sid, leg.kind, `The exchange rejected it: ${reason}`, name); alertHim(`${what} REJECTED: ${name}`, `${reason}. ${bare}`); continue; }
    // (another leg's rejection may have moved the stock to the coarser tick already: never finer than one step up from this leg's)
    shared.ticks.set(sid, Math.max(tickOf(sid), coarserTick(leg.tick)!));
    const r = await placePair(token, { securityId: sid, side: leg.side, qty: Math.abs(p!.netQty), [leg.kind]: leg.want, productType: leg.productType, adr: leg.adr, retried: true, why: `${leg.kind} rejected for its tick, once more on ${tickOf(sid)}` });
    if (r.errors.length) setDanger(sid, leg.kind, r.errors.join('; '), name);
    if (r.errors.length) alertHim(`${what} REJECTED: ${name}`, `${reason}. Placing it again failed: ${r.errors.join('; ')}. ${bare}`);
    else alertHim(`${what} re-placed: ${name}`, `the first was rejected (${reason}); now ${r.done.join(', ')}`);
  }
  return soon;
}

/** keeps the open orders of one kind to exactly `qty` in total: extras cancelled, the first re-sized */
async function fitQty(token: string, sid: string, kind: 'stop' | 'target', list: PlainOrder[], qty: number) {
  const total = list.reduce((a, x) => a + left(x), 0);
  if (!list.length || total === qty) return;
  for (const x of list.slice(1)) await once(`cancel:${x.orderId}`, `${kind} ${sid}: cancel ${x.orderId}`, () => cancelOrder(token, x.orderId));
  if (await once(`modify:${list[0].orderId}:${qty}`, `${kind} ${sid}: resize ${list[0].orderId} to ${qty}`, () => { legChanged(list[0].orderId); return modifyOrder(token, list[0], Number(kind === 'stop' ? list[0].triggerPrice : list[0].price), qty, tickOf(sid)); }))
    log(`${kind} ${sid}: quantity now ${qty} (the open position)`);
}

/**
 * The stops and targets Algo Live's filled entries still need: every stop first, then the targets. One Dhan only
 * rate-limited (or gave no clear answer to) is tried again after RETRY's waits, each time from a fresh read of the orders
 * and positions; after the last, or on any other refusal, nothing more is sent and he is shown it (setDanger).
 */
async function payOwed(token: string, ord: PlainOrder[], pos: Position[]) {
  for (const kind of ['stop', 'target'] as const) for (const [sid, w] of [...shared.owed]) {
    // a target may wait its turn for a second: never while another trade's stop still needs a try
    if (kind === 'target' && [...shared.owed.values()].some((x) => x.stop)) return;
    if (shared.owed.get(sid) !== w) continue; // closed or cleared meanwhile
    if (shared.exiting.has(sid)) { shared.owed.delete(sid); continue; }
    const p = pos.find((x) => String(x.securityId) === sid && x.netQty && Math.sign(x.netQty) === (w.side === 'BUY' ? -1 : 1));
    if (p) { w.seen = true; w.qty = Math.abs(p.netQty); }
    else if (w.seen || Date.now() - w.at > FRESH_MS) { shared.owed.delete(sid); log(`${w.symbol}: position closed, its stop / target are not needed any more`); continue; }
    const want = w[kind];
    if (!want || (kind === 'target' && w.stop)) continue; // no target while the stop is still owed
    // he may have placed one himself meanwhile: never a second
    const there = ord.some((x) => String(x.securityId) === sid && x.transactionType === w.side && OPEN.includes(x.orderStatus) && (kind === 'stop' ? /STOP_LOSS/.test(x.orderType) : x.orderType === 'LIMIT'));
    if (!there) {
      if (Date.now() < w.next) continue;
      const r = await placePair(token, { securityId: sid, side: w.side, qty: w.qty, [kind]: want, productType: w.productType, adr: w.adr, quick: true, why: `Algo Live ${w.symbol} entry filled` });
      if (r.limited[kind]) {
        const ms = RETRY[w.tries++];
        if (ms !== undefined) { w.next = Date.now() + ms; log(`${w.symbol}: ${kind} not in, try ${w.tries} of ${RETRY.length} again in ${ms} ms`); continue; }
      }
      if (r.errors.length) setDanger(sid, kind, r.limited[kind] ? `Not in after ${RETRY.length + 1} tries: ${r.errors.join('; ')}` : r.errors.join('; '), w.symbol);
    }
    w[kind] = undefined; w.tries = 0; w.next = 0;
    if (!w.stop && !w.target) shared.owed.delete(sid);
  }
}

/** one look at the account; returns ms after which to look again (a fresh pair), or 0 */
async function syncOnce(token: string): Promise<number> {
  limitedKeys.clear();
  let ord: PlainOrder[], pos: Position[];
  try { [ord, pos] = await Promise.all([orderList(token), positions(token)]); }
  catch (e) {
    // (a rate-limited read had its 5 tries already; the 20 s check looks again) a trade whose stop is not in yet: he must know
    for (const [sid, w] of [...shared.pending, ...[...shared.owed].filter(([, x]) => x.stop)]) setDanger(sid, 'stop', `Could not read the orders from Dhan (${(e as Error).message}), so its stop is not placed yet: check it in Dhan`, w.symbol);
    throw e;
  }
  await reviewDanger(ord, pos, () => superOrders(token));
  const posOf = (sid: string, dir: number) => pos.find((x: Position) => String(x.securityId) === sid && x.netQty && Math.sign(x.netQty) === dir);
  let again = 0;
  // the stuck-stop backstop looks at the same reads (it runs on its own: an exit it makes must not hold up this sync)
  void backstopLook(token, ord, pos).catch((e) => log(`backstop: ${(e as Error).message}`));

  // a stop / target the exchange rejected after Dhan took it
  const soon = await checkRejected(token, ord, pos).catch((e) => { log(`rejected check: ${(e as Error).message}`); return false; });

  // Algo Live entries that filled: their pair goes in (once)
  for (const [sid, w] of [...shared.pending]) {
    const e = ord.find((x) => x.correlationId === w.correlationId);
    if (!e) { if (Date.now() - (w.at ?? 0) > 120_000) { shared.pending.delete(sid); log(`entry ${w.symbol}: never reached Dhan`); } continue; }
    const filled = e.filledQty ?? (e.orderStatus === 'TRADED' ? e.quantity : 0);
    if (!filled) { if (['REJECTED', 'CANCELLED', 'EXPIRED'].includes(e.orderStatus)) { shared.pending.delete(sid); log(`entry ${w.symbol}: ${e.orderStatus}${e.omsErrorDescription ? ` (${e.omsErrorDescription})` : ''}, no stop needed`); } continue; }
    const p = posOf(sid, w.side === 'SELL' ? -1 : 1);
    shared.pending.delete(sid); // before placing: a second sync must never place a second pair
    shared.owed.set(sid, { symbol: w.symbol, side: w.side === 'SELL' ? 'BUY' : 'SELL', qty: p ? Math.abs(p.netQty) : filled, stop: w.stop, target: w.target, productType: e.productType, adr: w.adr, at: Date.now(), seen: false, tries: 0, next: 0 });
  }
  if (shared.owed.size) { await payOwed(token, ord, pos); again = Math.max(again, FRESH_MS); }

  // every stock with a pair still working
  // (and every stock a pair was placed on, until cleaned up: when its stop or target FILLED nothing of ours is open
  // any more, but an older super order's leg on that stock may still be)
  const sids = new Set([...ord.filter((x) => isOurStop(x) || isOurTarget(x)).map((x) => String(x.securityId)), ...shared.pairAt.keys()]);
  for (const sid of sids) {
    if (shared.exiting.has(sid) || shared.owed.has(sid)) continue;
    const stops = ord.filter((x) => String(x.securityId) === sid && isOurStop(x));
    const tgts = ord.filter((x) => String(x.securityId) === sid && isOurTarget(x));
    const first = stops[0] ?? tgts[0];
    const p = first ? posOf(sid, first.transactionType === 'BUY' ? -1 : 1) : pos.find((x: Position) => String(x.securityId) === sid && x.netQty);
    try {
      if (!p) {
        const age = Date.now() - (shared.pairAt.get(sid) ?? 0);
        if (age < FRESH_MS) { again = Math.max(again, FRESH_MS - age + 500); continue; }
        // flat: one exit filled (or he closed it), so the other must go, or it could open a new position later
        const gone: string[] = [];
        for (const x of [...stops, ...tgts]) if (await once(`cancel:${x.orderId}`, `pair ${sid}: cancel ${x.orderId}`, () => cancelOrder(token, x.orderId))) gone.push(x.orderId); else if (!limitedKeys.has(`cancel:${x.orderId}`)) setDanger(sid, 'leftover', 'The position is closed but one of its orders could not be cancelled: if it fills, it opens a new position', x.tradingSymbol);
        // a super order's leg on the same stock (a pair added to an older super-order trade) must go too
        const finished = new Set(ord.filter((x) => ['CANCELLED', 'TRADED', 'REJECTED', 'EXPIRED', 'CLOSED'].includes(x.orderStatus)).map((x) => String(x.orderId)));
        for (const so of (await superOrders(token)).filter((x) => String(x.securityId) === sid)) {
          for (const l of so.legDetails ?? []) {
            const key = `${so.orderId}:${l.legName}`;
            if (!OPEN.includes(l.orderStatus) || (l.legName !== 'TARGET_LEG' && l.legName !== 'STOP_LOSS_LEG') || shared.goneLegs.has(key) || (l.orderId && finished.has(String(l.orderId)))) continue;
            if (await once(`cancel:${key}`, `pair ${sid}: cancel super ${l.legName}`, () => cancelLeg(token, so.orderId, l.legName as 'TARGET_LEG' | 'STOP_LOSS_LEG'))) { markGone(key); gone.push(`super ${l.legName}`); }
          }
        }
        if (gone.length) log(`pair ${sid}: position closed, cancelled ${gone.join(' and ')}`);
        if (limitedKeys.size) continue; // a cancel Dhan rate-limited: still ours to finish
        shared.slm.delete(sid); shared.pairAt.delete(sid);
        continue;
      }
      const qty = Math.abs(p.netQty);
      await fitQty(token, sid, 'stop', stops, qty);
      await fitQty(token, sid, 'target', tgts, qty);
    } catch (e) { log(`pair ${sid}: ${(e as Error).message}`); }
  }
  if (limitedKeys.size) retrySoon(token, 1000);
  if (shared.owed.size) {
    // targets wait while a stop still needs a try, so only the stops decide when to look again
    const all = [...shared.owed.values()], stops = all.filter((w) => w.stop);
    retrySoon(token, Math.max(100, Math.min(...(stops.length ? stops : all).map((w) => w.next)) - Date.now()));
  }
  return soon ? 3000 : again;
}

/** one sync at a time (the stream and a fresh Algo Live entry can both ask) */
const g = globalThis as unknown as { __tePairs?: Promise<number> };
export function syncPairs(token: string): Promise<number> {
  const run = (g.__tePairs ?? Promise.resolve(0)).catch(() => 0).then(() => syncOnce(token));
  g.__tePairs = run;
  return run;
}
