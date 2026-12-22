import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from 'node:module';

/**
 * The real order code (bot.ts, slmStops.ts, symbolOrders.ts) against a pretend Dhan that, like the real one, takes an
 * order first and lets the exchange reject it a moment later. No network: fetch is replaced.
 */

type Next = (s: string, c: unknown) => unknown;
(mod as unknown as { registerHooks(h: { resolve(s: string, c: unknown, next: Next): unknown }): void }).registerHooks({ resolve: (s, c, next) => next(/^\.\.?\//.test(s) && !/\.\w+$/.test(s) ? `${s}.ts` : s, c) });
Object.assign(process.env, { BOT_FROM: '00:00', BOT_TO: '23:59', BOT_MAX_PER_DAY: '4', DHAN_CLIENT_ID: '1', BACKSTOP_MODE: 'off', NTFY_TOPIC: '' });
console.log = () => undefined;
// the code's waits run 100 times faster
const real = globalThis.setTimeout;
globalThis.setTimeout = ((f: () => void, ms = 0) => real(f, ms / 100)) as typeof setTimeout;
const wait = (ms: number) => new Promise((r) => real(r, ms));

const REASON = 'EXCH:16283:The order price is not multiple of the tick size.';
type O = Record<string, unknown> & { orderId: string; orderStatus: string; orderType: string; transactionType: string; price: number; triggerPrice: number; quantity: number; correlationId: string; securityId: string };
let book: O[] = [], net = 0, tick = 0.05, deny: ((o: O) => string | null) | null = null, refuseNow = false;
const puts: Record<string, unknown>[] = [];
const offTick = (o: { price: number; triggerPrice: number }) => [o.price, o.triggerPrice].some((v) => Math.round(v * 100) % Math.round(tick * 100) !== 0);
const reply = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
globalThis.fetch = (async (url: string, init: { method: string; body?: string }) => {
  const path = String(url).replace(/^.*\/v2/, ''), b = init.body ? JSON.parse(init.body) : null;
  if (init.method === 'GET') return reply(path === '/orders' ? book : path === '/positions' ? (net ? [{ securityId: '7', tradingSymbol: 'KANOHAR', productType: 'INTRADAY', netQty: net, sellAvg: 938 }] : []) : []);
  if (init.method === 'POST' && path === '/orders') {
    if (refuseNow && offTick(b)) return reply({ errorCode: 'DH-906', errorMessage: REASON }, 400);
    const o: O = { ...b, orderId: String(book.length + 1), tradingSymbol: 'KANOHAR', orderStatus: 'PENDING', filledQty: 0 };
    const no = deny?.(o) ?? (offTick(o) ? REASON : null);
    if (no) { o.orderStatus = 'REJECTED'; o.omsErrorDescription = no; }
    else if (String(o.correlationId).startsWith('te-2')) { o.orderStatus = 'TRADED'; o.filledQty = o.quantity; net -= o.quantity; }
    book.push(o);
    return reply({ orderId: o.orderId, orderStatus: 'TRANSIT' });
  }
  if (init.method === 'PUT') { puts.push(b); return reply({ orderId: b.orderId, orderStatus: 'TRANSIT' }); }
  if (init.method === 'DELETE') { const o = book.find((x) => path.endsWith(`/${x.orderId}`)); if (o) o.orderStatus = 'CANCELLED'; return reply({}); }
  return reply({});
}) as unknown as typeof fetch;

const { place, status } = await import('../src/lib/bot.ts');
const { syncPairs } = await import('../src/lib/slmStops.ts');
const { addStop, clearAll, moveOrder } = await import('../src/lib/symbolOrders.ts');
const { shared } = await import('../src/lib/te.ts');

// today's order, as tradereye sent it
const kanohar = (x = {}) => ({ symbol: 'KANOHAR', securityId: '7', qty: 11, targetPrice: 903.85, stopLossPrice: 956.35, limitPrice: 935.35, adr: 34.95, correlationId: 'te-20261216-KANOHAR', ...x });
const legs = (k: 's' | 't') => book.filter((o) => o.correlationId.startsWith(`te-${k}`));
const live = (k: 's' | 't') => legs(k).filter((o) => o.orderStatus === 'PENDING');
const settle = async () => { await wait(120); await syncPairs('t'); await wait(60); };

beforeEach(async () => {
  await wait(40);
  book = []; net = 0; tick = 0.1; deny = null; refuseNow = false; puts.length = 0;
  for (const m of [shared.ticks, shared.legs, shared.pending, shared.owed, shared.danger, shared.levels, shared.pairAt, shared.slm]) m.clear();
  shared.failed.clear(); shared.alerts.length = 0; shared.preread = null;
});

test('KANOHAR with its tick: entry, stop and target are all taken first time', async () => {
  await place('t', [kanohar({ tick: 0.1 })]);
  await settle();
  assert.equal(book[0].price, 935.4);
  assert.deepEqual(book.map((o) => o.orderStatus), ['TRADED', 'PENDING', 'PENDING']);
  assert.equal(live('s').length, 1); assert.equal(live('t').length, 1);
  assert.equal(shared.alerts.length, 0);
});

test('today, replayed (no tick sent): the entry is rejected, and no stop or target is ever sent', async () => {
  await place('t', [kanohar()]);
  await settle();
  assert.deepEqual(book.map((o) => [o.price, o.orderStatus]), [[935.35, 'REJECTED']]);
});

test('a stop and target rejected after Dhan took them: each placed once more, on 0.10, without anyone asking', async () => {
  await place('t', [kanohar({ limitPrice: 935.4 })]);
  await settle();
  for (const k of ['s', 't'] as const) { assert.equal(legs(k).length, 2, 'the rejected one and its replacement'); assert.equal(live(k).length, 1); assert.equal(live(k)[0].quantity, 11); }
  assert.equal(live('s')[0].triggerPrice, 956.4);
  assert.equal((await status('t')).alerts.length, 2);
  await settle(); await settle();
  assert.equal(book.length, 5, 'nothing more is ever sent');
});

test('rejected again: one retry only, then he is told there is no stop', async () => {
  tick = 0.5;
  await place('t', [kanohar({ limitPrice: 935.5, targetPrice: 904 })]);
  await settle(); await settle();
  assert.equal(legs('s').length, 2); assert.equal(live('s').length, 0);
  assert.match(shared.alerts.at(-1)!.msg, /STOP REJECTED: KANOHAR.*NO STOP/);
});

test('rejected for another reason: never sent again, he is told', async () => {
  deny = (o) => (o.orderType === 'STOP_LOSS' ? 'RMS: margin' : null);
  await place('t', [kanohar({ tick: 0.1 })]);
  await settle(); await settle();
  assert.equal(legs('s').length, 1);
  assert.equal(shared.alerts.length, 1); assert.match(shared.alerts[0].msg, /NO STOP/);
});

test('refused at once (not later): once more on the coarser tick', async () => {
  refuseNow = true;
  await place('t', [kanohar({ limitPrice: 935.4 })]);
  await settle();
  assert.equal(live('s').length, 1); assert.equal(live('t').length, 1);
});

test('nothing is placed for a closed position, or after he cleared the stop himself', async () => {
  deny = (o) => (o.orderType === 'STOP_LOSS' ? REASON : null);
  await place('t', [kanohar({ tick: 0.1 })]);
  await syncPairs('t');
  shared.slm.set('7', 0); // Clear all
  await settle();
  assert.equal(legs('s').length, 1); assert.equal(shared.alerts.length, 0);
});

test('chart: Add SL, a drag and break-even go out on the stock\'s tick', async () => {
  net = -11;
  await addStop('t', '7', 956.35, undefined, 0.1);
  await settle();
  const s = live('s')[0];
  assert.equal(s.triggerPrice, 956.4); assert.equal(legs('s').length, 1);
  await moveOrder('t', '7', `order:${s.orderId}`, 935.85, 0.1);
  const p = puts.at(-1) as { price: number; triggerPrice: number };
  assert.ok(!offTick(p), JSON.stringify(p));
  assert.ok(p.triggerPrice === 935.9 && p.price > p.triggerPrice);
  await clearAll('t', '7'); await settle();
  assert.equal(live('s').length, 0); assert.equal(legs('s').length, 1, 'a cleared stop is not put back');
});

test('Clear all just after a target was rejected: it is not put back', async () => {
  net = -11; deny = (o) => (o.orderType === 'LIMIT' ? REASON : null);
  await addStop('t', '7', undefined, 903.8, 0.1);
  const n = book.length;
  // (the rejection was already handled above by the 2 s look: one more, seen only after Clear all)
  shared.legs.set('late', { kind: 'target', securityId: '7', side: 'BUY', want: 903.8, tick: 0.1, at: Date.now(), retried: false });
  book.push({ ...book[0], orderId: 'late', orderStatus: 'REJECTED', omsErrorDescription: REASON });
  await clearAll('t', '7'); await settle();
  assert.equal(book.length, n + 1);
});

test('a live stop whose CHANGE is rejected: never a second stop, only an alert', async () => {
  net = -11;
  await addStop('t', '7', 956.3, undefined, 0.1);
  await settle();
  const s = live('s')[0];
  await moveOrder('t', '7', `order:${s.orderId}`, 940);
  s.orderStatus = 'REJECTED'; s.omsErrorDescription = REASON;
  await settle();
  assert.equal(legs('s').length, 1);
  assert.equal(shared.alerts.length, 1);
});
