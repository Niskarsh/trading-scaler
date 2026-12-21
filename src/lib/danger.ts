import type { PlainOrder, Position } from './dhanBot';
import { notify } from './notify';
import { log, shared, type Danger } from './te';

/**
 * What only he can fix (21 Dec 2026): an open position with no stop, a target that never went in, or an order left live
 * on a closed position. tradereye's Algo Live page asks for this list every 2 s (action 'danger': this server's memory,
 * no Dhan call, so asking never eats into the rate limit) and puts it over the whole page until it is fixed.
 */
const LIVE = ['PENDING', 'TRANSIT', 'PART_TRADED', 'TRIGGERED'];
const FRESH_MS = 15_000, SETTLE_MS = 3000;

export function setDanger(sid: string, kind: Danger['kind'], reason: string, symbol?: string) {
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

/** on every read of the account: what is fixed goes, and an Algo Live position with no stop is caught whatever the cause */
export function reviewDanger(ord: PlainOrder[], pos: Position[]) {
  const now = Date.now();
  const at = (sid: string) => pos.find((x) => String(x.securityId) === sid && x.netQty);
  const exits = (sid: string, p: Position, stop: boolean) => ord.some((x) => String(x.securityId) === sid && LIVE.includes(x.orderStatus) && x.transactionType === (p.netQty < 0 ? 'BUY' : 'SELL') && /STOP_LOSS/.test(x.orderType) === stop);
  for (const d of [...shared.danger.values()]) {
    const p = at(d.securityId);
    if (d.kind === 'leftover') { if (p || !ord.some((x) => String(x.securityId) === d.securityId && LIVE.includes(x.orderStatus))) clearDanger(d.securityId, d.kind); continue; }
    // (a position just opened can be missing from Dhan's list for a moment)
    if (p ? exits(d.securityId, p, d.kind === 'stop') : now - d.at > FRESH_MS && !shared.pending.has(d.securityId)) clearDanger(d.securityId, d.kind);
  }
  for (const [sid, l] of shared.levels) {
    const p = at(sid);
    if (!p || exits(sid, p, true) || shared.pending.has(sid) || shared.owed.get(sid)?.stop || shared.exiting.has(sid)) continue;
    if (shared.slm.get(sid) === 0 || now - (shared.pairAt.get(sid) ?? 0) < SETTLE_MS) continue; // he took the stop away himself / just placed
    if (!shared.danger.has(`${sid}:stop`)) setDanger(sid, 'stop', 'Dhan shows no stop order for this open position', l.symbol);
  }
}
