import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as mod from 'node:module';

type Next = (s: string, c: unknown) => unknown;
(mod as unknown as { registerHooks(h: { resolve(s: string, c: unknown, next: Next): unknown }): void }).registerHooks({ resolve: (s, c, next) => next(/^\.\.?\//.test(s) && !/\.\w+$/.test(s) ? `${s}.ts` : s, c) });
process.env.TA_STATE_DIR = mkdtempSync(join(tmpdir(), 'ta-'));
process.env.NTFY_TOPIC = '';
console.log = () => undefined;
const A = await import('../src/lib/autoLogin.ts');
const { shared } = await import('../src/lib/te.ts');
const D = await import('../src/lib/danger.ts');

test('TOTP: the RFC 6238 test vectors (what an authenticator app shows)', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
  for (const [t, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']] as const) assert.equal(A.totp(secret, t * 1000), code);
  assert.equal(A.totp('gezd gnbv gy3t qojq gezd gnbv gy3t qojq', 59_000), '287082', 'spaces and lower case as apps show them');
  assert.throws(() => A.totp('not base32!', 0));
});

test('IST is worked out from UTC, not the machine clock', () => {
  // 03:15 UTC on Mon 21 Dec 2026 = 08:45 IST
  const t = Date.parse('2026-12-21T03:15:00Z');
  assert.deepEqual(A.ist(t), { date: '2026-12-21', min: A.LOGIN_AT_MIN, weekday: 1 });
  // 18:40 UTC Sunday = 00:10 IST Monday
  assert.deepEqual(A.ist(Date.parse('2026-12-20T18:40:00Z')), { date: '2026-12-21', min: 10, weekday: 1 });
});

test('login asks Dhan with the code for this window; a refusal tries 3 times, then gives up', async () => {
  const env = { DHAN_CLIENT_ID: '1100', DHAN_MPIN: '123456', DHAN_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' };
  let url = '';
  const tok = await A.login(env, 59_000, (async (u: string) => { url = u; return new Response(JSON.stringify({ accessToken: 'x.eyJleHAiOjk5OTk5OTk5OTl9.y' })); }) as unknown as typeof fetch);
  assert.match(url, /dhanClientId=1100&pin=123456&totp=287082/);
  assert.equal(tok, 'x.eyJleHAiOjk5OTk5OTk5OTl9.y');
  await assert.rejects(A.login({ DHAN_CLIENT_ID: '1' }), /must all be set/);
  let n = 0;
  assert.equal(await A.autoLogin('test', { login: async () => { n++; throw new Error('Invalid TOTP'); }, wait: 1 }), null);
  assert.equal(n, 3);
});

test('a token is kept for the day and survives a restart; the switch is remembered', async () => {
  const good = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.y`;
  assert.equal(await A.autoLogin('test', { login: async () => good, wait: 1 }), good);
  shared.token = null;
  assert.equal(A.todaysToken()?.token, good, 'read back from the saved file');
  const old = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 10 })).toString('base64url')}.y`;
  A.keepToken(old); shared.token = old;
  assert.equal(A.todaysToken(), null, 'an expired token is no token');
  assert.equal(A.autoLoginOn(), true, 'on by default');
  A.setAutoLogin(false); assert.equal(A.autoLoginOn(), false);
  A.setAutoLogin(true); assert.equal(A.autoLoginOn(), true);
});

test('"I added it myself": that warning is gone for today and not raised again; others still show', () => {
  shared.danger.clear();
  D.setDanger('5', 'stop', 'no stop', 'BONFIG');
  assert.equal(D.dangers().length, 1);
  D.dismissDanger('5:stop');
  assert.equal(D.dangers().length, 0);
  D.setDanger('5', 'stop', 'no stop', 'BONFIG');
  assert.equal(D.dangers().length, 0, 'not raised again today');
  D.setDanger('6', 'stop', 'no stop', 'OTHER');
  D.setDanger('5', 'leftover', 'left', 'BONFIG');
  assert.deepEqual(D.dangers().map((d) => `${d.securityId}:${d.kind}`).sort(), ['5:leftover', '6:stop']);
  D.dismissDanger('../etc'); // junk is ignored
});

test('the token reply is sealed under its own AAD: readable only with the secret, and not openable as a call', async () => {
  const { sealReply, openSealed } = await import('../src/lib/te.ts');
  const { createDecipheriv, createHash } = await import('node:crypto');
  const s = sealReply('k', { token: 'abc' });
  assert.ok(!JSON.stringify(s).includes('abc'));
  assert.throws(() => openSealed('k', s), 'a call opener refuses a reply');
  const d = createDecipheriv('aes-256-gcm', createHash('sha256').update('k').digest(), Buffer.from(s.iv, 'base64'));
  d.setAAD(Buffer.from('tradereye-scaler-reply-v1')); d.setAuthTag(Buffer.from(s.tag, 'base64'));
  assert.equal(JSON.parse(Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]).toString()).token, 'abc');
});
