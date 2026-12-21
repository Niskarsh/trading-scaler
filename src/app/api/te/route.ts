import { NextResponse } from 'next/server';
import { accept, log, shared } from '@/lib/te';
import { activateKillSwitch, killSwitchStatus } from '@/lib/dhanBot';
import { MAX_PER_DAY, place, squareOff, status, type BotOrder } from '@/lib/bot';
import { addStop, book, cancelOne, clearAll, flatten, moveOrder } from '@/lib/symbolOrders';
import { ensureStream } from '@/lib/orderStream';
import { dangers } from '@/lib/danger';
import { syncPairs } from '@/lib/slmStops';

export const dynamic = 'force-dynamic';

/**
 * The only door for tradereye's Algo Live page: one sealed POST (src/lib/te.ts) with an action and the Dhan token.
 *   ping       the server is up (and the secret matches)
 *   place      { orders }: shorts as super orders (stop + target with the entry), with the guards in src/lib/bot.ts
 *   status     the bot's orders today and their positions
 *   danger     what only he can fix now (a position with no stop…): from memory, no Dhan call; { check: true } reads Dhan first
 *   squareoff  close every bot position now
 *   killstatus Dhan's kill switch as Dhan reports it
 *   killswitch turn Dhan's kill switch on (Dhan's own answer on failure), then report it as Dhan reports it
 * One stock's orders, for tradereye's chart buttons (act on every order of that stock, hand-placed ones included):
 *   book       { securityId }: its position and working orders
 *   clearall   { securityId }: cancel every working order (position left as it is)
 *   flatten    { securityId }: cancel every working order (waiting until they are gone), then close the position at
 *              market (never with a stop still live)
 *   addstop    { securityId, stop?, target? }: for the open position, whichever of its stop (stop-limit) and target
 *              (limit) is missing, as a pair cancelling each other through the order stream (src/lib/orderStream.ts)
 *   move       { securityId, id, price }: move a stop / target / limit (a dragged line, or break-even)
 *   cancel     { securityId, id }: cancel one order (the ✕ on its line)
 * addstop and move also take the stock's `tick` (₹): prices go out as multiples of it (none = what was sent before, or 0.05).
 * The token is kept in memory only (for the 15:15 square-off), never written anywhere or logged.
 */
export async function POST(req: Request) {
  const m = accept<{ action: string; token: string; orders?: BotOrder[]; securityId?: string; id?: string; price?: number; stop?: number; target?: number; tick?: number; check?: boolean }>(await req.json().catch(() => null));
  if (typeof m === 'string') { log(`refused a call: ${m}`); return NextResponse.json({ error: `refused: ${m}` }, { status: 401 }); }
  if (!m.token) return NextResponse.json({ error: 'no Dhan token' }, { status: 400 });
  shared.token = m.token; shared.tokenAt = Date.now();
  ensureStream(); // Dhan's order stream (SL-M stops and their one-cancels-the-other)
  try {
    switch (m.action) {
      case 'ping': return NextResponse.json({ ok: true, now: Date.now(), maxPerDay: MAX_PER_DAY });
      case 'place': return NextResponse.json({ placed: await place(m.token, Array.isArray(m.orders) ? m.orders : []) });
      case 'status': return NextResponse.json(await status(m.token));
      case 'danger': { if (m.check) await syncPairs(m.token); return NextResponse.json({ danger: dangers() }); }
      case 'squareoff': return NextResponse.json(await squareOff(m.token, 'asked by tradereye'));
      case 'book': case 'clearall': case 'flatten': case 'move': case 'cancel': case 'addstop': {
        const sid = String(m.securityId ?? '');
        if (!/^\d{1,10}$/.test(sid)) return NextResponse.json({ error: 'need a securityId' }, { status: 400 });
        if (m.action === 'book') return NextResponse.json(await book(m.token, sid));
        if (m.action === 'clearall') return NextResponse.json(await clearAll(m.token, sid));
        if (m.action === 'flatten') return NextResponse.json(await flatten(m.token, sid));
        if (m.action === 'addstop') return NextResponse.json(await addStop(m.token, sid, m.stop ? Number(m.stop) : undefined, m.target ? Number(m.target) : undefined, m.tick));
        if (!m.id) return NextResponse.json({ error: 'need an order id' }, { status: 400 });
        if (m.action === 'move') return NextResponse.json(await moveOrder(m.token, sid, m.id, Number(m.price), m.tick));
        return NextResponse.json(await cancelOne(m.token, sid, m.id));
      }
      case 'killstatus': return NextResponse.json({ status: (await killSwitchStatus(m.token)).killSwitchStatus ?? '' });
      case 'killswitch': {
        let error: string | undefined;
        try { await activateKillSwitch(m.token); log('kill switch: activated'); }
        catch (e) { error = (e as Error).message; log(`kill switch refused: ${error}`); }
        return NextResponse.json({ status: (await killSwitchStatus(m.token)).killSwitchStatus ?? '', error });
      }
      default: return NextResponse.json({ error: 'unknown action' }, { status: 400 });
    }
  } catch (e) {
    log(`${m.action} failed: ${(e as Error).message}`);
    // 409, not 502: Cloudflare (in front of this server) replaces a 502's body with its own page, and the reason was lost
    return NextResponse.json({ error: (e as Error).message }, { status: 409 });
  }
}
