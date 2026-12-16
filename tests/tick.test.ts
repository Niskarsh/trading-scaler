import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coarserTick, isRangeRefusal, isTickRefusal, NSE_TICKS, rejectedLeg, stopLimits, TICK, tickDown, tickNear, tickUp, validTick, type PlacedLeg } from '../src/lib/stopRules.ts';

/** 16 Dec 2026: KANOHAR (~₹935, but on a 0.10 tick all month) rejected an entry at 935.35. The pure rules; tests/dhanSim.test.ts runs them against a pretend Dhan. */

const REASON = 'EXCH:16283:The order price is not multiple of the tick size.';
const on = (v: number, t: number) => Math.round(v * 100) % Math.round(t * 100) === 0;

test('prices land on the stock\'s own tick', () => {
  assert.equal(tickUp(935.35, 0.1), 935.4); // the rejected entry: a short sells at this or higher
  assert.equal(tickNear(903.85, 0.1), 903.9);
  assert.equal(tickNear(956.3, 0.1), 956.3);
  for (const t of NSE_TICKS) for (let i = 0; i < 3000; i++) {
    const v = 50 + i * 3.37;
    for (const x of [tickUp(v, t), tickDown(v, t), tickNear(v, t)]) assert.ok(on(x, t), `${v} on ${t}: ${x}`);
    assert.ok(tickUp(v, t) >= v - 1e-6 && tickDown(v, t) <= v + 1e-6);
  }
});

test('a 0.05 stock: every rounding is exactly what it was before', () => {
  for (let p = 10000; p <= 110000; p++) {
    const v = p / 100;
    assert.equal(tickNear(v), Number((Math.round(v * 20) / 20).toFixed(2)));
    assert.equal(tickNear(v), Math.round(v * 20) / 20);
    assert.equal(tickUp(v), Number((Math.ceil(v / 0.05 - 1e-9) * 0.05).toFixed(2)));
  }
});

test('a stop\'s limits are on the tick too', () => {
  for (const t of [0.05, 0.1, 0.5]) for (const x of stopLimits(956.5, 'BUY', 1, 34.95, t)) assert.ok(on(x, t) && x > 956.5);
  assert.deepEqual(stopLimits(315.25, 'BUY', 1, 14.4, TICK), stopLimits(315.25, 'BUY', 1, 14.4));
});

test('ticks as received', () => {
  assert.equal(validTick(0.1), 0.1); assert.equal(validTick('0.05'), 0.05);
  for (const bad of [undefined, null, 0, -1, 10, 0.07, NaN, 'x']) assert.equal(validTick(bad), undefined);
  assert.equal(coarserTick(0.05), 0.1); assert.equal(coarserTick(5), undefined);
});

test('a rejected stop / target: once more only for its tick, else he is told', () => {
  assert.ok(isTickRefusal(REASON)); assert.ok(!isRangeRefusal(REASON)); assert.ok(!isTickRefusal('insufficient funds'));
  const leg: PlacedLeg = { kind: 'stop', securityId: '1', side: 'BUY', want: 956.35, tick: 0.05, at: 0, retried: false };
  const s = { reason: REASON, open: true, covered: false, removed: false };
  assert.equal(rejectedLeg(leg, s), 'retry');
  assert.equal(rejectedLeg({ ...leg, retried: true }, s), 'alert');
  assert.equal(rejectedLeg(leg, { ...s, reason: 'RMS: margin' }), 'alert');
  for (const x of [{ open: false }, { covered: true }, { removed: true }]) assert.equal(rejectedLeg(leg, { ...s, ...x }), 'drop');
});
