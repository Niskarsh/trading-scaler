import { createHmac } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { notify } from './notify';
import { log, shared } from './te';

/**
 * (23 Dec 2026) The day's Dhan token without him typing anything.
 *
 * Every weekday at 08:45 IST (and on start, if that time has passed and there is no token for today yet) this server
 * works out the 6-digit TOTP code from DHAN_TOTP_SECRET, exactly as his authenticator app does, and asks Dhan for the
 * day's token with DHAN_CLIENT_ID + DHAN_MPIN (the same call the TOTP box makes). tradereye then gets it from here
 * (action 'token', sealed). The manual TOTP box keeps working as a backup.
 *
 * IST is worked out from UTC (+05:30), never from the machine's own time zone. The token and the switch are kept in
 * ~/.trade-assistant (mode 600) so a restart does not log in again: a second login could end the token tradereye uses.
 */

export const IST_MS = 19_800_000;
export const LOGIN_AT_MIN = 8 * 60 + 45;
const DIR = process.env.TA_STATE_DIR ?? join(homedir(), '.trade-assistant');

/** IST date and minute of the day, whatever the machine's time zone */
export function ist(now = Date.now()) {
  const d = new Date(now + IST_MS);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), weekday: d.getUTCDay() };
}

/** RFC 4648 base32 (what authenticator apps are given), spaces and case ignored */
export function base32(s: string): Buffer {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, val = 0; const out: number[] = [];
  for (const ch of clean) {
    const i = A.indexOf(ch);
    if (i < 0) throw new Error('DHAN_TOTP_SECRET is not a valid base32 secret');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s): the code an authenticator app shows */
export function totp(secret: string, now = Date.now(), step = 30, digits = 6): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / step)));
  const h = createHmac('sha1', base32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}

/** when a Dhan token expires (ms), read from it (not verified) */
export function expiryOf(token: string): number | undefined {
  try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); return typeof p.exp === 'number' ? p.exp * 1000 : undefined; } catch { return undefined; }
}

interface Saved { token?: string; date?: string; at?: number; autoLogin?: boolean }
function readSaved(): Saved { try { return JSON.parse(readFileSync(join(DIR, 'state.json'), 'utf8')) as Saved; } catch { return {}; } }
function writeSaved(s: Saved) {
  try { mkdirSync(DIR, { recursive: true, mode: 0o700 }); const f = join(DIR, 'state.json'); writeFileSync(f, JSON.stringify(s), { mode: 0o600 }); chmodSync(f, 0o600); }
  catch (e) { log(`auto-login: could not save state (${(e as Error).message})`); }
}

/** the auto-login switch (on unless he turned it off in tradereye's Automation switches) */
export const autoLoginOn = () => readSaved().autoLogin !== false;
export function setAutoLogin(on: boolean) { writeSaved({ ...readSaved(), autoLogin: on }); log(`auto-login switched ${on ? 'on' : 'off'}`); }

/** today's token if it is still good for a while: from memory, else from the saved file */
export function todaysToken(now = Date.now()): { token: string; expMs?: number; at: number } | null {
  const ok = (t: string | null | undefined) => !!t && (expiryOf(t) ?? 0) > now + 60_000;
  if (ok(shared.token)) return { token: shared.token!, expMs: expiryOf(shared.token!), at: shared.tokenAt };
  const s = readSaved();
  if (ok(s.token)) { shared.token = s.token!; shared.tokenAt = s.at ?? now; return { token: s.token!, expMs: expiryOf(s.token!), at: shared.tokenAt }; }
  return null;
}

type Fetch = typeof fetch;
/** one login with the code for this 30 s window; Dhan's own message on failure */
export async function login(env: Record<string, string | undefined> = process.env, now = Date.now(), f: Fetch = fetch): Promise<string> {
  const id = env.DHAN_CLIENT_ID?.trim(), pin = env.DHAN_MPIN?.trim(), secret = env.DHAN_TOTP_SECRET?.trim();
  if (!id || !pin || !secret) throw new Error('DHAN_CLIENT_ID, DHAN_MPIN and DHAN_TOTP_SECRET must all be set on this server');
  const q = new URLSearchParams({ dhanClientId: id, pin, totp: totp(secret, now) });
  const r = await f(`https://auth.dhan.co/app/generateAccessToken?${q}`, { method: 'POST', signal: AbortSignal.timeout(15_000) });
  const j = await r.json().catch(() => ({})) as { accessToken?: string; message?: string; errorMessage?: string };
  if (!r.ok || !j.accessToken) throw new Error(j.errorMessage ?? j.message ?? `Dhan answered ${r.status}`);
  return j.accessToken;
}

/** store a token (his manual TOTP login lands here too, so the day does not log in again) */
export function keepToken(token: string, now = Date.now()) {
  shared.token = token; shared.tokenAt = now;
  writeSaved({ ...readSaved(), token, date: ist(now).date, at: now });
}

/** a token Dhan refused: never handed out again, from memory or the saved file */
export function forgetToken(token: string) {
  if (shared.token === token) shared.token = null;
  const s = readSaved();
  if (s.token === token) writeSaved({ ...s, token: undefined });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let busy = false;
/** the day's login: 3 tries, each in a new 30 s TOTP window; he is told if all fail */
export async function autoLogin(why: string, deps: { login?: typeof login; wait?: number } = {}): Promise<string | null> {
  if (busy) return null;
  busy = true;
  try {
    let last = '';
    for (let i = 0; i < 3; i++) {
      try {
        const t = await (deps.login ?? login)();
        keepToken(t);
        log(`auto-login (${why}): today's Dhan token is in`);
        return t;
      } catch (e) { last = (e as Error).message; log(`auto-login (${why}) try ${i + 1} failed: ${last}`); }
      if (i < 2) await sleep(deps.wait ?? 31_000);
    }
    notify('Dhan auto-login failed', `${last}. Log in with the TOTP box on Trade Assistant.`, true);
    return null;
  } finally { busy = false; }
}

/** checks once a minute: a weekday from 08:45 IST with no good token for today and the switch on -> log in */
export function startAutoLogin() {
  const g = globalThis as unknown as { __taAutoLogin?: boolean };
  if (g.__taAutoLogin) return;
  g.__taAutoLogin = true;
  let triedFor = '';
  const check = () => {
    const now = ist();
    if (now.weekday === 0 || now.weekday === 6 || now.min < LOGIN_AT_MIN || now.min >= 15 * 60 + 30) return;
    if (!process.env.DHAN_TOTP_SECRET || !autoLoginOn() || triedFor === now.date) return;
    const t = todaysToken();
    // a token made before today's 08:45 (yesterday's) is replaced; one made today is kept
    if (t && ist(t.at).date === now.date) return;
    triedFor = now.date;
    void autoLogin(now.min === LOGIN_AT_MIN ? '08:45' : 'catch-up');
  };
  check();
  setInterval(check, 60_000);
}
