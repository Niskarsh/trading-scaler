import { checkToken, type Check } from './dhanBot';
import { login as dhanLogin, forgetToken, keepToken, todaysToken } from './autoLogin';
import { log, shared } from './te';

/**
 * (28 Dec 2026) Which Dhan token this server works with, when tradereye's pages and its server job send different ones.
 *
 * It used to keep whichever came last. A page left open with a dead token (it asks for the NO STOP warning every 2 s) then
 * replaced the day's good one: the stops, the square-off and the server job were left with a token Dhan refuses.
 *
 * Now the one that works stays and is used for every call; another is only taken once Dhan refuses it. A call is never
 * held up for long: a token checked within the last minutes is not checked again.
 */
const GOOD_MS = 60_000, URGENT_GOOD_MS = 5 * 60_000;
const RELOGIN_MS = 5 * 60_000;
const seen = new Map<string, { at: number; verdict: Check }>();

async function verdict(token: string, maxAge: number, check: typeof checkToken): Promise<Check> {
  const s = seen.get(token);
  if (s && Date.now() - s.at < maxAge) return s.verdict;
  const v = await check(token);
  if (v !== 'unknown') { if (seen.size > 20) seen.clear(); seen.set(token, { at: Date.now(), verdict: v }); }
  return v;
}

const idIn = (t: string) => { try { return String(JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8')).dhanClientId ?? ''); } catch { return ''; } };

/** the token to use for a call that came with `sent` (urgent: placing or closing, where every moment counts) */
export async function tokenFor(sent: string, urgent = false, check: typeof checkToken = checkToken): Promise<string> {
  const mine = shared.token;
  const take = () => { shared.token = sent; shared.tokenAt = Date.now(); return sent; };
  if (!mine || mine === sent) return take();
  if (idIn(mine) !== idIn(sent)) return take(); // another account's: never answered with this one
  const age = urgent ? URGENT_GOOD_MS : GOOD_MS;
  if ((await verdict(mine, age, check)) === 'ok') return mine;
  if ((await verdict(sent, age, check)) === 'ok') { log('Dhan token: the one kept no longer works, the one tradereye sent does: using it'); return take(); }
  // neither proven: as before, the call goes out with what it brought, but the kept one is not replaced
  return sent;
}

let lastRelogin = 0;
/**
 * tradereye says Dhan refused `refused`: checked here too, and if it is so and it is the one kept, a new login (at most
 * one in 5 minutes: a login could end a token in use elsewhere). Null: no new one.
 */
export async function replaceRefused(refused: string, allowed: boolean, deps: { check?: typeof checkToken; login?: typeof dhanLogin; now?: number } = {}): Promise<void> {
  const kept = todaysToken();
  if (!kept || kept.token !== refused) return; // already another one
  if ((await (deps.check ?? checkToken)(refused)) !== 'bad') return;
  seen.set(refused, { at: Date.now(), verdict: 'bad' });
  const now = deps.now ?? Date.now();
  if (!allowed || now - lastRelogin < RELOGIN_MS) return;
  lastRelogin = now;
  try { const t = await (deps.login ?? dhanLogin)(); forgetToken(refused); keepToken(t); log('Dhan refused the kept token: logged in again'); }
  catch (e) { log(`Dhan refused the kept token, and the new login failed: ${(e as Error).message}`); }
}
