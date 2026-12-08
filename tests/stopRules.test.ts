import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backstopStep, GRACE_MS, isRangeRefusal, modeOf, stopLimits, stuckReason, type StopView } from '../src/lib/stopRules.ts';

/**
 * Replays of what stops do, run with `npm test` (node's own test runner, no packages). The backstop's decision is pure
 * (src/lib/stopRules.ts), so every case here is exactly what the live server decides on the same Dhan reads.
 */

test('the stop gap: a quarter of the daily range, never under 1%', () => {
  // Chemplast, 8 Dec 2026: trigger ~315.25, daily range ~14.4 -> gap 3.60 (the old 0.5% was 1.58)
  const [wide, pct, narrow] = stopLimits(315.25, 'BUY', 1, 14.4);
  assert.equal(wide, 318.85);
  assert.equal(pct, 318.45); // 1% (3.15) up to the tick
  assert.equal(narrow, 316.85); // the old 0.5%: what was placed that day
  // a quiet stock: 1% is wider than a quarter of its range, so 1% first
  assert.deepEqual(stopLimits(300, 'BUY', 1, 4), [303, 301.5]);
  // a long's stop (SELL) sits below
  assert.equal(stopLimits(300, 'SELL', 1, 20)[0], 295);
  // no range known (the Charts page's Add SL): 1%, then 0.5%
  assert.deepEqual(stopLimits(267.2, 'BUY', 1), [269.9, 268.55]);
  // always on the tick, always past the trigger, widest first
  for (const t of [250.05, 333.3, 999.95]) {
    const l = stopLimits(t, 'BUY', 1, 9.3);
    for (const x of l) { assert.ok(x > t); assert.equal(Math.round(x * 20), x * 20); }
    assert.deepEqual([...l].sort((a, b) => b - a), l);
  }
  // a bad setting falls back to 1%
  assert.equal(stopLimits(300, 'BUY', NaN)[0], 303);
});

test('which refusals try a narrower gap', () => {
  assert.ok(isRangeRefusal('difference between limit price and trigger price is beyond permissible range'));
  assert.ok(!isRangeRefusal('DH-906 Order not allowed'));
  assert.ok(!isRangeRefusal('insufficient funds'));
});

const stop = (o: Partial<StopView> = {}): StopView => ({ orderId: '1', status: 'PENDING', side: 'BUY', trigger: 315.25, limit: 316.85, remaining: 55, ...o });

test('stuck or not', () => {
  assert.equal(stuckReason(stop()), null); // waiting, no price
  assert.equal(stuckReason(stop(), 310), null); // price below the trigger: fine
  assert.equal(stuckReason(stop(), 316), null); // past the trigger, not the limit: a stop at work
  assert.match(stuckReason(stop(), 317)!, /past the stop's limit/); // past the limit, not filled
  assert.match(stuckReason(stop({ status: 'TRIGGERED' }))!, /triggered/); // Dhan says triggered, nothing filled
  assert.equal(stuckReason(stop({ status: 'TRIGGERED', remaining: 0 })), null); // filled
  // a long's stop (SELL) is stuck when the price is BELOW its limit
  assert.equal(stuckReason(stop({ side: 'SELL', trigger: 300, limit: 297 }), 298), null);
  assert.match(stuckReason(stop({ side: 'SELL', trigger: 300, limit: 297 }), 296.5)!, /past/);
});

/** runs the backstop over a sequence of looks: [ms, view overrides, ltp] -> the action at each */
function replay(looks: [number, Partial<StopView>, number | undefined][]) {
  const since = new Map<string, number>();
  return looks.map(([t, v, p]) => backstopStep([{ view: stop(v), ltp: p }], since, t)[0].action);
}

test('8 Dec Chemplast: triggered, price jumps past the limit, never fills -> out after the grace', () => {
  const t0 = 1_000_000;
  const acts = replay([
    [t0, {}, 312], // before
    [t0 + 1000, {}, 315.5], // past the trigger: at work
    [t0 + 1500, { status: 'TRIGGERED' }, 317.4], // triggered, price already past the limit
    [t0 + 2000, { status: 'TRIGGERED' }, 318], // still inside the grace
    [t0 + 1500 + GRACE_MS, { status: 'TRIGGERED' }, 319], // 2 s stuck
  ]);
  assert.deepEqual(acts, ['ok', 'ok', 'wait', 'wait', 'exit']);
});

test('a stop that triggers and fills in time is never touched', () => {
  const t0 = 5_000;
  const since = new Map<string, number>();
  assert.equal(backstopStep([{ view: stop({ status: 'TRIGGERED' }), ltp: 316.5 }], since, t0)[0].action, 'wait');
  // filled: Dhan no longer lists it open, so it is not in the next look at all
  assert.deepEqual(backstopStep([], since, t0 + 3000), []);
  assert.equal(since.size, 0);
});

test('the price spikes past the limit and comes back before the grace: not stuck any more', () => {
  const t0 = 9_000;
  assert.deepEqual(replay([[t0, {}, 317.5], [t0 + 1000, {}, 316.2], [t0 + 2500, {}, 316.5], [t0 + 4000, {}, 317.2]]), ['wait', 'ok', 'ok', 'wait']);
});

test('prices missing (the LTP call failed): the TRIGGERED status alone still gets it out', () => {
  const t0 = 0;
  assert.deepEqual(replay([[t0, { status: 'TRIGGERED' }, undefined], [t0 + GRACE_MS, { status: 'TRIGGERED' }, undefined]]), ['wait', 'exit']);
});

test('two stops on two stocks are judged apart', () => {
  const since = new Map<string, number>();
  const a = stop({ orderId: 'a' }), b = stop({ orderId: 'b', trigger: 267.2, limit: 269.9 });
  backstopStep([{ view: a, ltp: 318 }, { view: b, ltp: 262 }], since, 0);
  const r = backstopStep([{ view: a, ltp: 318 }, { view: b, ltp: 262 }], since, GRACE_MS);
  assert.deepEqual(r.map((x) => x.action), ['exit', 'ok']);
});

test('the mode defaults to watch', () => {
  assert.equal(modeOf(undefined), 'watch');
  assert.equal(modeOf('ON'.toLowerCase()), 'on');
  assert.equal(modeOf('off'), 'off');
  assert.equal(modeOf('yes'), 'watch');
});
