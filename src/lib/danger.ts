import type { PlainOrder, Position, SuperOrder } from './dhanBot';
import { isLive, isStopType } from './statuses';
import { bookOf, pick } from './symbolOrders';
import { notify } from './notify';
import { log, shared, type Danger } from './te';

/**
 * What only he can fix (21 Dec 2026): an open position with no stop, a target that never went in, or an order left live
 * on a closed position. tradereye's Algo Live page asks for this list every 2 s (action 'danger': this server's memory,
 * no Dhan call, so asking never eats into the rate limit) and puts it over the whole page until it is fixed.
 */
const FRESH_MS = 15_000, SETTLE_MS = 3000;

/**
 * (23 Dec 2026) "I added it myself": he fixed it by hand (or knows), so that trade's warning is not shown or sent to his
 * phone again today, even if this server still cannot see the fix. Kept per IST day; a new problem on another trade, or
 * another kind on the same trade, still shows.
 */
const dismissed = new Map<string, string>(); // key -> IST date
const istDay = (now = Date.now()) => new Date(now + 19_800_000).toISOString().slice(0, 10);
export function dismissDanger(key: string) {
  if (!/^\d{1,10}:(stop|target|leftover)$/.test(key)) return;
  dismissed.set(key, istDay());
  shared.danger.delete(key);
  log(`warning ${key}: dismissed by hand`);
}
const isDismissed = (key: string) => dismissed.get(key) === istDay();

export function setDanger(sid: string, kind: Danger['kind'], reason: string, symbol?: string) {
  if (isDismissed(`${sid}:${kind}`)) return;
  const key = `${sid}:${kind}`, l = shared.levels.get(sid), had = shared.danger.get(key);
  const name = symbol ?? l?.symbol ?? sid;
  shared.danger.set(key, { securityId: sid, symbol: name, kind, price: kind === 'stop' ? l?.stop : kind === 'target' ? l?.target : undefined, correlationId: l?.correlationId, reason, at: had?.at ?? Date.now() });
  if (had) return;
  const title = kind === 'stop' ? `NO STOP: ${name}` : kind === 'target' ? `No target: ${name}` : `Order left live: ${name}`;
  log(`ACT NOW ${title}: ${reason}`);
  notify(title, `${reason}. Open Algo Live to fix it.`, true);
}
export const clearDanger = (sid: string, kind?: Danger['kind']) => { for (const k of kind ? [kind] : ['stop', 'target', 'leftover']) shared.danger.delete(`${sid}:${k}`); };
export const dangers = () => [...shared.danger.values()].sort((a, b) => Number(b.kind === 'stop') - Number(a.kind === 'stop') || a.at - b.at);

/**
 * On every read of the account: what is fixed goes, and an Algo Live position with no stop is caught whatever the cause.
 * (22 Dec 2026) A stop or target is looked for exactly as the chart does (symbolOrders.ts bookOf): plain orders AND
 * super-order legs, so a stop he placed himself in Dhan as a super order counts. Before, only plain orders did, and his
 * own trailing stop on BONFIG showed as NO STOP. The super-order list is read only when something would be flagged.
 */
export async function reviewDanger(ord: PlainOrder[], pos: Position[], supers: () => Promise<SuperOrder[]>) {
  const now = Date.now();
  const at = (sid: string) => pos.find((x) => String(x.securityId) === sid && x.netQty);
  let sup: SuperOrder[] | null = null;
  const plainHas = (sid: string, p: Position, stop: boolean) => ord.some((x) => String(x.securityId) === sid && isLive(x.orderStatus) && x.transactionType === (p.netQty < 0 ? 'BUY' : 'SELL') && isStopType(x.orderType) === stop);
  const exits = async (sid: string, p: Position, stop: boolean) => {
    if (plainHas(sid, p, stop)) return true;
    // one read for the whole review; if it fails, nothing new is cleared or flagged on a guess
    if (!sup) { try { sup = await supers(); } catch { return null; } }
    const side = p.netQty < 0 ? 'BUY' : 'SELL';
    return bookOf(sid, pick(sid, sup, ord, pos)).working.some((w) => w.side === side && (stop ? w.role === 'stop' : w.role === 'target' || w.role === 'limit'));
  };
  for (const d of [...shared.danger.values()]) {
    const p = at(d.securityId);
    if (d.kind === 'leftover') { if (p || !ord.some((x) => String(x.securityId) === d.securityId && isLive(x.orderStatus))) clearDanger(d.securityId, d.kind); continue; }
    // (a position just opened can be missing from Dhan's list for a moment)
    if (p ? (await exits(d.securityId, p, d.kind === 'stop')) === true : now - d.at > FRESH_MS && !shared.pending.has(d.securityId)) clearDanger(d.securityId, d.kind);
  }
  for (const [sid, l] of shared.levels) {
    const p = at(sid);
    if (!p || shared.pending.has(sid) || shared.owed.get(sid)?.stop || shared.exiting.has(sid)) continue;
    if (shared.slm.get(sid) === 0 || now - (shared.pairAt.get(sid) ?? 0) < SETTLE_MS) continue; // he took the stop away himself / just placed
    if (shared.danger.has(`${sid}:stop`) || (await exits(sid, p, true)) !== false) continue;
    setDanger(sid, 'stop', 'Dhan shows no stop order for this open position', l.symbol);
  }
}
