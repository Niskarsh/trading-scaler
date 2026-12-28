import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as mod from 'node:module';

type Next = (s: string, c: unknown) => unknown;
(mod as unknown as { registerHooks(h: { resolve(s: string, c: unknown, next: Next): unknown }): void }).registerHooks({ resolve: (s, c, next) => next(/^\.\.?\//.test(s) && !/\.\w+$/.test(s) ? `${s}.ts` : s, c) });
process.env.TA_STATE_DIR = mkdtempSync(join(tmpdir(), 'ta-tok-'));
console.log = () => undefined;
const { tokenFor, replaceRefused } = await import('../src/lib/tokens.ts');
const A = await import('../src/lib/autoLogin.ts');
const { shared } = await import('../src/lib/te.ts');

let n = 0;
const tok = (id = '1100') => `x${n++}.${Buffer.from(JSON.stringify({ dhanClientId: id, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.y`;
const dhan = (good: string[], asked: string[] = []) => async (t: string) => { asked.push(t); return good.includes(t) ? 'ok' as const : 'bad' as const; };

test('a page with a dead token never replaces the one that works, and its call goes out with the good one', async () => {
  const good = tok(), dead = tok(), asked: string[] = [];
  shared.token = good;
  for (let i = 0; i < 20; i++) assert.equal(await tokenFor(dead, false, dhan([good], asked)), good);
  assert.equal(shared.token, good);
  assert.equal(asked.length, 1, 'polls every 2 s do not each ask Dhan');
});

test('two good tokens do not take turns (each change reconnected the order stream)', async () => {
  const a = tok(), b = tok();
  shared.token = a;
  assert.equal(await tokenFor(b, false, dhan([a, b])), a);
  assert.equal(shared.token, a);
});

test('the kept one died: the good one sent takes over; none proven: nothing is replaced', async () => {
  const dead = tok(), good = tok();
  shared.token = dead;
  assert.equal(await tokenFor(good, true, dhan([good])), good);
  assert.equal(shared.token, good);
  const x = tok(), y = tok();
  shared.token = x;
  assert.equal(await tokenFor(y, true, async () => 'unknown'), y);
  assert.equal(shared.token, x);
});

test('the first token is taken without a check; another account\'s is never answered with this one', async () => {
  const a = tok(), other = tok('2200'), asked: string[] = [];
  shared.token = null;
  assert.equal(await tokenFor(a, true, dhan([], asked)), a);
  assert.equal(asked.length, 0);
  assert.equal(await tokenFor(other, false, dhan([a])), other);
});

test('a refused token: logged in again once, only when Dhan says so here too', async () => {
  const kept = tok(), fresh = tok();
  let logins = 0;
  const login = async () => { logins++; return fresh; };
  A.keepToken(kept);
  await replaceRefused(kept, true, { check: dhan([kept]), login });
  assert.deepEqual([logins, A.todaysToken()?.token], [0, kept], 'still good: kept');
  await replaceRefused(kept, false, { check: dhan([]), login });
  assert.equal(logins, 0, 'auto-login switched off');
  await replaceRefused(kept, true, { check: dhan([]), login });
  assert.deepEqual([logins, A.todaysToken()?.token], [1, fresh]);
  await replaceRefused(kept, true, { check: dhan([]), login });
  assert.equal(logins, 1, 'already replaced');
  await replaceRefused(fresh, true, { check: dhan([]), login });
  assert.equal(logins, 1, 'at most one login in 5 minutes');
});
