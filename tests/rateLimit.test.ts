import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as mod from 'node:module';

/**
 * 21 Dec 2026: four Algo Live trades at one close, against a pretend Dhan that enforces its order limit (10 order calls in
 * any second, HTTP 429 / DH-904 beyond that). Real time, ~60 ms a call. No network: fetch is replaced.
 */

type Next = (s: string, c: unknown) => unknown;
(mod as unknown as { registerHooks(h: { resolve(s: string, c: unknown, next: Next): unknown }): void }).registerHooks({ resolve: (s, c, next) => next(/^\.\.?\//.test(s) && !/\.\w+$/.test(s) ? `${s}.ts` : s, c) });
Object.assign(process.env, { BOT_FROM: '00:00', BOT_TO: '23:59', BOT_MAX_PER_DAY: '4', DHAN_CLIENT_ID: '1', BACKSTOP_MODE: 'off', NTFY_TOPIC: '' });
console.log = () => undefined;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LAT = 60;

type O = Record<string, unknown> & { orderId: string; orderStatus: string; orderType: string; transactionType: string; quantity: number; correlationId: string; securityId: string; at: number };
let supers: unknown[] = [], book: O[] = [], net: Record<string, number> = {}, hits: number[] = [], refused: string[] = [], countReads = false, denyAll: ((path: string, method: string, b: O | null) => boolean | string) | null = null, dropAfter: ((b: O) => boolean) | null = null, tries: { id: string; at: number }[] = [], maxInSecond = 0;
const reply = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
const isStop = (o: { orderType?: string }) => o.orderType === 'STOP_LOSS';
globalThis.fetch = (async (url: string, init: { method: string; body?: string }) => {
  const path = String(url).replace(/^.*\/v2/, ''), b = init.body ? JSON.parse(init.body) as O : null;
  await wait(LAT / 2);
  const now = Date.now();
  if (b && init.method === 'POST') tries.push({ id: String(b.correlationId), at: now });
  if (path.includes('/orders') && (init.method !== 'GET' || countReads)) {
    hits = hits.filter((t) => now - t < 1000);
    const no = denyAll?.(path, init.method, b);
    if (typeof no === 'string') return reply({ errorCode: 'DH-905', errorMessage: no }, 400);
    if (hits.length >= 10 || no) { refused.push(`${init.method} ${b?.correlationId ?? path}`); await wait(LAT / 2); return reply({ errorCode: 'DH-904', errorMessage: 'Too many requests' }, 429); }
    hits.push(now); maxInSecond = Math.max(maxInSecond, hits.length);
  }
  let out: unknown = {};
  if (init.method === 'GET') out = path === '/orders' ? book.map((o) => ({ ...o })) : path === '/super/orders' ? supers : path === '/positions' ? Object.entries(net).filter(([, q]) => q).map(([sid, q]) => ({ securityId: sid, tradingSymbol: `S${sid}`, productType: 'INTRADAY', netQty: q })) : [];
  else if (init.method === 'POST') {
    const o: O = { ...b!, orderId: String(book.length + 1), tradingSymbol: `S${b!.securityId}`, orderStatus: 'PENDING', filledQty: 0, at: now };
    if (/^te-\d{8}-/.test(o.correlationId)) { o.orderStatus = 'TRADED'; o.filledQty = o.quantity; net[o.securityId] = (net[o.securityId] ?? 0) - o.quantity; }
    book.push(o); if (dropAfter?.(o)) throw new TypeError('fetch failed'); out = { orderId: o.orderId, orderStatus: 'TRANSIT' };
  } else if (init.method === 'DELETE') { const o = book.find((x) => path.endsWith(`/${x.orderId}`)); if (o) o.orderStatus = 'CANCELLED'; }
  await wait(LAT / 2);
  return reply(out);
}) as unknown as typeof fetch;

const { place } = await import('../src/lib/bot.ts');
const { syncPairs } = await import('../src/lib/slmStops.ts');
const { addStop, flatten } = await import('../src/lib/symbolOrders.ts');
const { shared } = await import('../src/lib/te.ts');

const four = () => ['1', '2', '3', '4'].map((s) => ({ symbol: `S${s}`, securityId: s, qty: 10, targetPrice: 90, stopLossPrice: 105, limitPrice: 100, adr: 5, correlationId: `te-20261221-S${s}` }));
const live = (sid: string, f: (o: O) => boolean) => book.filter((o) => o.securityId === sid && o.transactionType === 'BUY' && o.orderStatus === 'PENDING' && f(o));
const rel = (l: O[], t0: number) => l.map((o) => o.at - t0);
const bare = () => Object.keys(net).filter((s) => net[s] && !live(s, isStop).length);
/** ms each trade was open without a stop */
const gaps = () => ['1', '2', '3', '4'].map((s) => live(s, isStop)[0]?.at - book.find((o) => o.securityId === s && o.transactionType === 'SELL')!.at);

beforeEach(async () => {
  denyAll = null; dropAfter = null; await wait(2500);
  book = []; supers = []; net = {}; hits = []; refused = []; tries = []; countReads = false; maxInSecond = 0;
  for (const m of [shared.ticks, shared.legs, shared.pending, shared.owed, shared.danger, shared.levels, shared.pairAt, shared.slm]) m.clear();
  shared.failed.clear(); shared.alerts.length = 0; shared.preread = null; shared.token = 't';
});

for (const reads of [false, true]) test(`four trades at one close: every one gets its stop and target${reads ? ' (Dhan counting order-list reads too)' : ''}`, async () => {
  countReads = reads;
  const t0 = Date.now();
  shared.preread = { at: t0, sup: [], ord: [] };
  await place('t', four());
  const entries = book.filter((o) => o.transactionType === 'SELL');
  assert.equal(entries.length, 4);
  assert.ok(entries.at(-1)!.at - t0 < 500, `entries are not slowed: the last left after ${entries.at(-1)!.at - t0} ms`);
  await wait(6000);
  if (process.env.SHOW) process.stderr.write(`reads=${reads} refused=${JSON.stringify(refused)} entry-to-stop=${gaps()} entries at ${rel(book.filter((o) => o.transactionType === 'SELL'), t0)} stops at ${rel(book.filter(isStop), t0)} targets at ${rel(book.filter((o) => o.transactionType === 'BUY' && !isStop(o)), t0)} bare=${bare()} most in a second=${maxInSecond}\n`);
  assert.deepEqual(bare(), [], 'no position without a stop');
  for (const s of ['1', '2', '3', '4']) { assert.equal(live(s, isStop).length, 1, 'one stop, never two'); assert.equal(live(s, (o) => !isStop(o)).length, 1); }
});

test('all 4 stops go out before any target', async () => {
  await place('t', four()); await wait(5000);
  const exits = book.filter((o) => o.transactionType === 'BUY');
  assert.deepEqual(exits.map((o) => isStop(o)), [true, true, true, true, false, false, false, false]);
});

const stopTries = () => tries.filter((t) => t.id.startsWith('te-s'));
const sid1 = () => shared.danger.get('1:stop');

test('a stop refused for 1.5 s: it goes in by itself, and he is not bothered', async () => {
  const until = Date.now() + 1500;
  denyAll = (_p, m, b) => m === 'POST' && !!b && isStop(b) && Date.now() < until;
  await place('t', four()); await wait(6000);
  assert.deepEqual(bare(), []);
  for (const s of ['1', '2', '3', '4']) assert.equal(live(s, isStop).length, 1);
  assert.equal(shared.danger.size, 0);
});

test('refused every time: 1 try + 3 quick + 2 backing off, then nothing more is sent and it is on the page; adding it by hand clears it', async () => {
  denyAll = (_p, m, b) => m === 'POST' && !!b && isStop(b);
  await place('t', four().slice(0, 1)); await wait(9000);
  const at = stopTries().map((t) => t.at), gap = at.slice(1).map((t, i) => t - at[i]);
  if (process.env.SHOW) process.stderr.write(`gaps between tries (ms) ${gap}; given up after ${at.at(-1)! - at[0]}\n`);
  assert.equal(at.length, 6);
  assert.ok(gap.slice(0, 3).every((x) => x < 900) && gap[3] >= 1000 && gap[4] >= 2000, String(gap));
  assert.match(sid1()!.reason, /Not in after 6 tries/); assert.equal(sid1()!.price, 105);
  assert.equal(live('1', (o) => !isStop(o)).length, 1, 'the target still goes in');
  await syncPairs('t'); await syncPairs('t');
  assert.equal(stopTries().length, 6, 'later looks never send it again'); assert.ok(sid1(), 'and the warning stays');
  denyAll = null;
  await addStop('t', '1', 105);
  assert.equal(live('1', isStop).length, 1); assert.equal(shared.danger.size, 0);
});

test('refused for another reason (margin): one try, on the page at once', async () => {
  denyAll = (_p, m, b) => (m === 'POST' && !!b && isStop(b) ? 'RMS: margin' : false);
  await place('t', four().slice(0, 1)); await wait(1500);
  assert.equal(stopTries().length, 1); assert.match(sid1()!.reason, /margin/);
});

test('the connection drops after Dhan took the stop: it is found, never a second one', async () => {
  dropAfter = (b) => isStop(b);
  await place('t', four()); await wait(6000);
  for (const s of ['1', '2', '3', '4']) assert.equal(live(s, isStop).length, 1);
  assert.equal(shared.danger.size, 0);
});

test('the connection drops on the entry itself, which filled: it still gets its stop', async () => {
  dropAfter = (b) => b.transactionType === 'SELL';
  await place('t', four()); await wait(6000);
  assert.deepEqual(bare(), []);
});

test('closed by hand while its stop is still being refused: no stop is sent for it, no warning is left', async () => {
  const until = Date.now() + 3500;
  denyAll = (_p, m, b) => m === 'POST' && !!b && isStop(b) && Date.now() < until;
  await place('t', four().slice(0, 1)); await wait(1900);
  net['1'] = 0; await wait(4500);
  assert.equal(book.filter(isStop).length, 0); assert.equal(shared.danger.size, 0);
});

test('Flatten: the buy-back is refused after the stop was cancelled: it is on the page', async () => {
  await place('t', four().slice(0, 1)); await wait(3500);
  denyAll = (_p, m, b) => m === 'POST' && b?.orderType === 'MARKET';
  await flatten('t', '1');
  assert.match(sid1()!.reason, /already cancelled/);
});

test('a stop that vanishes later is caught; one he took away himself is not nagged about', async () => {
  await place('t', four().slice(0, 2)); await wait(5000);
  for (const s of ['1', '2']) live(s, isStop)[0].orderStatus = 'CANCELLED';
  shared.slm.set('2', 0);
  await syncPairs('t');
  assert.deepEqual([...shared.danger.keys()], ['1:stop']);
});

test('22 Dec BONFIG: he cancels the app\'s stop and trails with his own stop as a Dhan super order: no warning', async () => {
  await place('t', four().slice(0, 1)); await wait(5000);
  for (const o of live('1', () => true)) o.orderStatus = 'CANCELLED';
  supers = [{ orderId: 'S9', securityId: '1', transactionType: 'SELL', orderStatus: 'TRADED', quantity: 10, filledQty: 10, legDetails: [{ legName: 'STOP_LOSS_LEG', orderStatus: 'PENDING', price: 95 }] }];
  await syncPairs('t');
  assert.deepEqual([...shared.danger.values()], []);
  // and once his stop is gone too, it is flagged
  supers = [];
  await syncPairs('t');
  assert.deepEqual([...shared.danger.keys()], ['1:stop']);
  // he adds it back: the warning goes on the next look
  supers = [{ orderId: 'S10', securityId: '1', transactionType: 'SELL', orderStatus: 'TRADED', quantity: 10, filledQty: 10, legDetails: [{ legName: 'STOP_LOSS_LEG', orderStatus: 'PENDING', price: 94 }] }];
  await syncPairs('t');
  assert.equal(shared.danger.size, 0);
});

test('22 Dec BONFIG: his own stop dragged on the chart comes back as TRIGGER_PENDING: seen, no warning, and Flatten cancels it', async () => {
  await place('t', four().slice(0, 1)); await wait(5000);
  for (const o of live('1', () => true)) o.orderStatus = 'CANCELLED';
  book.push({ orderId: 'H1', securityId: '1', tradingSymbol: 'S1', transactionType: 'BUY', orderType: 'STOP_LOSS_MARKET', orderStatus: 'TRIGGER_PENDING', quantity: 10, triggerPrice: 99, price: 0, correlationId: '', at: Date.now() } as O);
  await syncPairs('t');
  assert.equal(shared.danger.size, 0);
  const { book: bk } = await import('../src/lib/symbolOrders.ts');
  assert.ok((await bk('t', '1')).working.some((w) => w.role === 'stop' && w.price === 99), 'the chart draws it');
  await flatten('t', '1');
  assert.equal(book.find((o) => o.orderId === 'H1')!.orderStatus, 'CANCELLED', 'never left behind to open a new position');
});

test('a refused read of the order list does not leave a filled entry waiting 20 s', async () => {
  const until = Date.now() + 2500;
  denyAll = (p, m) => p === '/orders' && m === 'GET' && Date.now() < until;
  countReads = true;
  shared.preread = { at: Date.now(), sup: [], ord: [] };
  await place('t', four()); await wait(7500);
  assert.deepEqual(bare(), []);
});

test('the left-over target of a closed trade: a rate-limited cancel is tried again', async () => {
  await place('t', four().slice(0, 1)); await wait(3000);
  net['1'] = 0; live('1', isStop)[0].orderStatus = 'TRADED';
  shared.pairAt.set('1', Date.now() - 60_000);
  const until = Date.now() + 3500;
  denyAll = (_p, m) => m === 'DELETE' && Date.now() < until;
  await syncPairs('t'); await wait(3500); await syncPairs('t'); await wait(300);
  assert.equal(live('1', () => true).length, 0);
});
