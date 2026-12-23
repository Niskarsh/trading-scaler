import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { PlainOrder, SuperOrder } from './dhanBot';
import { TICK, validTick, type PlacedLeg } from './stopRules';

/**
 * The bridge from tradereye (its Algo Live page). Every call arrives sealed with AES-256-GCM under a key derived from
 * TE_SHARED_SECRET (the same secret is set on Vercel for tradereye): nobody without it can read a call (it carries the
 * Dhan token) or forge one, even over plain HTTP. A call older than a minute, or one seen before, is refused.
 * (tradereye's side: lib/algoLive/scaler.ts.)
 */

const AAD = Buffer.from('tradereye-scaler-v1');
export interface Sealed { v: 1; iv: string; tag: string; data: string }

export function openSealed<T>(secret: string, s: Sealed): T & { ts: number; nonce: string } {
  const key = createHash('sha256').update(secret, 'utf8').digest();
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, 'base64'));
  d.setAAD(AAD);
  d.setAuthTag(Buffer.from(s.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]).toString('utf8'));
}

/**
 * (23 Dec 2026) A reply that carries the Dhan token is sealed too (the link is plain HTTP). Its own AAD, so a reply can
 * never be sent back in as a call.
 */
const REPLY_AAD = Buffer.from('tradereye-scaler-reply-v1');
export function sealReply(secret: string, payload: Record<string, unknown>, now = Date.now()): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', createHash('sha256').update(secret, 'utf8').digest(), iv);
  c.setAAD(REPLY_AAD);
  const data = Buffer.concat([c.update(JSON.stringify({ ...payload, ts: now }), 'utf8'), c.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export interface Owed {
  symbol: string; side: 'BUY' | 'SELL'; qty: number; stop?: number; target?: number; productType?: string; adr?: number; at: number;
  /** the position was in Dhan's list at least once: when it is not any more, it was closed */
  seen: boolean;
  /** tries so far of the one being placed, and when the next may go */
  tries: number; next: number;
}
/** something only he can fix now: shown over the whole Algo Live page until it is fixed */
export interface Danger { securityId: string; symbol: string; kind: 'stop' | 'target' | 'leftover'; price?: number; correlationId?: string; reason: string; at: number }
/** state shared by the route and the 15:15 timer (one Node process under pm2; globalThis survives separate bundles) */
interface Shared {
  token: string | null; tokenAt: number; seen: Map<string, number>; squaredOff: string | null; squaring: boolean; log: string[];
  /** securityIds being closed right now (Flatten, square-off): the SL-M sync leaves them alone meanwhile */
  exiting: Set<string>;
  /** securityId -> the stop of an Add-stop pair (src/lib/slmStops.ts); 0 = he removed it */
  slm: Map<string, number>;
  /** order actions Dhan refused once: never retried by themselves (no loops) */
  failed: Set<string>;
  /** Algo Live entries waiting to fill: once filled, their stop and target are placed (src/lib/slmStops.ts) */
  pending: Map<string, { correlationId: string; symbol: string; side: 'BUY' | 'SELL'; stop: number; target: number; adr?: number; at?: number }>;
  /** (21 Dec 2026) filled Algo Live entries whose stop and / or target is not in yet: kept until it is, or the position is gone */
  owed: Map<string, Owed>;
  /** '<securityId>:<kind>' -> what he must fix by hand (src/lib/danger.ts) */
  danger: Map<string, Danger>;
  /** securityId -> today's Algo Live trade on it, for the warning's one-tap buttons */
  levels: Map<string, { symbol: string; correlationId: string; stop: number; target: number }>;
  /** super-order legs ('<orderId>:<leg>') cancelled through this server: Dhan keeps listing a cancelled leg as PENDING, so they are treated as gone */
  goneLegs: Set<string>;
  /** when a stop / target pair was placed on a stock (a fresh pair is not taken for "position closed" while the position list catches up) */
  pairAt: Map<string, number>;
  /** (8 Dec 2026) the order lists the last status call read, for the next place() within a few seconds (src/lib/bot.ts) */
  preread?: { at: number; sup: SuperOrder[]; ord: PlainOrder[] } | null;
  /** (16 Dec 2026) securityId -> its tick in rupees, as tradereye last sent it (none = 0.05) */
  ticks: Map<string, number>;
  /** (16 Dec 2026) orderId -> a stop / target sent and not finished yet (src/lib/slmStops.ts checkRejected) */
  legs: Map<string, PlacedLeg>;
  /** (16 Dec 2026) what he must see (a rejected stop / target), shown by tradereye too */
  alerts: { at: number; msg: string }[];
}
const g = globalThis as unknown as { __te?: Shared };
export const shared: Shared = (g.__te ??= { token: null, tokenAt: 0, seen: new Map(), squaredOff: null, squaring: false, log: [], exiting: new Set(), slm: new Map(), failed: new Set(), pending: new Map(), owed: new Map(), danger: new Map(), levels: new Map(), pairAt: new Map(), goneLegs: new Set(), ticks: new Map(), legs: new Map(), alerts: [] });
shared.exiting ??= new Set();
shared.slm ??= new Map();
shared.failed ??= new Set();
shared.pending ??= new Map();
shared.owed ??= new Map();
shared.danger ??= new Map();
shared.levels ??= new Map();
shared.pairAt ??= new Map();
shared.goneLegs ??= new Set();
shared.ticks ??= new Map();
shared.legs ??= new Map();
shared.alerts ??= [];

/** a stop / target already at the exchange is being changed: if Dhan then shows it REJECTED, the first version may still be
 * live, so it is only alerted, never sent again (two live stops could open a new position) */
export function legChanged(orderId: string) { const l = shared.legs.get(String(orderId)); if (l) l.retried = true; }

/** the stock's tick: what tradereye sent, else 0.05 */
export const tickOf = (securityId: string) => shared.ticks.get(String(securityId)) ?? TICK;
/** keeps a tick tradereye sent (anything that is not an NSE tick is ignored) */
export function setTick(securityId: string, tick: unknown) { const t = validTick(tick); if (t) shared.ticks.set(String(securityId), t); }

/** today's cancelled super-order legs survive a restart (Dhan keeps listing them as PENDING): .te-gone-legs.json */
const GONE_FILE = '.te-gone-legs.json';
const today = () => new Date(Date.now() + 19800_000).toISOString().slice(0, 10);
try {
  const f = JSON.parse(readFileSync(GONE_FILE, 'utf8')) as { date?: string; legs?: string[] };
  if (f.date === today()) for (const k of f.legs ?? []) shared.goneLegs.add(k);
} catch { /* none yet */ }
/** a super-order leg ('<orderId>:<leg>') is gone: remembered for the day */
export function markGone(key: string) {
  shared.goneLegs.add(key);
  try { writeFileSync(GONE_FILE, JSON.stringify({ date: today(), legs: [...shared.goneLegs] })); } catch { /* memory still has it */ }
}

export function log(msg: string) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(`[te] ${line}`);
  shared.log.push(line);
  if (shared.log.length > 200) shared.log.shift();
}

/** opens a call: right key, fresh (60 s), never seen before */
export function accept<T>(body: unknown): (T & { ts: number; nonce: string }) | string {
  const secret = process.env.TE_SHARED_SECRET;
  if (!secret || secret.length < 24) return 'TE_SHARED_SECRET is not set (at least 24 characters) on this server';
  let m: T & { ts: number; nonce: string };
  try { m = openSealed<T>(secret, body as Sealed); } catch { return 'not sealed with the shared secret'; }
  const now = Date.now();
  if (!(Math.abs(now - m.ts) < 60_000)) return 'too old (check both clocks)';
  for (const [n, at] of shared.seen) if (now - at > 120_000) shared.seen.delete(n);
  if (shared.seen.has(m.nonce)) return 'replayed';
  shared.seen.set(m.nonce, now);
  return m;
}

export const istNow = (ms = Date.now()) => { const t = new Date(ms + 19800_000); return { date: t.toISOString().slice(0, 10), min: t.getUTCHours() * 60 + t.getUTCMinutes() }; };
