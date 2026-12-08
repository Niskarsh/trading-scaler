#!/usr/bin/env node
/**
 * The REAL-money proof of the stuck-stop backstop (src/lib/backstop.ts), with ONE share.
 *
 * It shorts 1 share of a liquid stock at market and gives it a stop-limit with NO gap (limit = trigger), one or two
 * ticks above the price, tagged as this server's own stop (te-s…). The next uptick triggers it, and a zero-gap stop
 * very often jumps past its own limit and sits unfilled: exactly Chemplast on 8 Dec 2026. Then the running
 * trading-scaler server must notice (Dhan's order stream fires the moment a stop triggers) and, in BACKSTOP_MODE=on,
 * close the position within a few seconds (watch mode: only an alert and a log line).
 *
 * Run it ON THE EC2 MACHINE (Dhan only takes orders from its IP), during market hours, with trading-scaler running and
 * the Algo Live page open in tradereye (that is how the server gets the token and connects the order stream):
 *
 *   DHAN_TOKEN=<access token> node scripts/stuck-stop-test.mjs <securityId> --real
 *
 * e.g. a liquid ₹250-1000 stock. It costs a few rupees (charges + a tick or two) per run. It watches for up to 3 minutes,
 * prints what happened, and closes whatever of the 1 share is still open at the end (and cancels the test's stop).
 * Repeat it until you have seen "BACKSTOP CLOSED IT" at least 3 times with BACKSTOP_MODE=on.
 */

const BASE = 'https://api.dhan.co/v2';
const token = process.env.DHAN_TOKEN, sid = process.argv[2];
if (!token || !/^\d+$/.test(sid ?? '') || !process.argv.includes('--real')) {
  console.error('usage: DHAN_TOKEN=… node scripts/stuck-stop-test.mjs <securityId> --real   (real money: 1 share)');
  process.exit(1);
}
const clientId = process.env.DHAN_CLIENT_ID || JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).dhanClientId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tickUp = (v) => Number((Math.ceil(v * 20 - 1e-9) / 20).toFixed(2));
const clock = () => new Date().toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' });

async function call(method, path, body, extra = {}) {
  const r = await fetch(`${BASE}${path}`, { method, headers: { 'access-token': token, 'Content-Type': 'application/json', Accept: 'application/json', ...extra }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = text; }
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${typeof j === 'string' ? j.slice(0, 200) : JSON.stringify(j).slice(0, 200)}`);
  return j;
}
const order = (o) => ({ dhanClientId: clientId, exchangeSegment: 'NSE_EQ', productType: 'INTRADAY', validity: 'DAY', securityId: sid, quantity: 1, disclosedQuantity: 0, afterMarketOrder: false, triggerPrice: 0, price: 0, ...o });
const ltp = async () => Number((await call('POST', '/marketfeed/ltp', { NSE_EQ: [Number(sid)] }, { 'client-id': clientId }))?.data?.NSE_EQ?.[sid]?.last_price);
const pos = async () => ((await call('GET', '/positions')) ?? []).find((p) => String(p.securityId) === sid && p.productType === 'INTRADAY' && p.netQty)?.netQty ?? 0;
const orders = async () => ((await call('GET', '/orders')) ?? []).filter((o) => String(o.securityId) === sid);

const date = new Date(Date.now() + 19800_000).toISOString().slice(0, 10).replace(/-/g, '');
const tag = Date.now() % 10000;
let stopId = null;

async function cleanUp() {
  try {
    for (const o of await orders()) if (['PENDING', 'TRANSIT', 'TRIGGERED', 'PART_TRADED'].includes(o.orderStatus)) { await call('DELETE', `/orders/${o.orderId}`).catch(() => 0); }
    await sleep(1000);
    const q = await pos();
    if (q) { await call('POST', '/orders', order({ correlationId: `sst-x${date}-${tag}`, transactionType: q < 0 ? 'BUY' : 'SELL', orderType: 'MARKET', quantity: Math.abs(q) })); console.log(`${clock()} cleaned up: closed ${Math.abs(q)} at market`); }
  } catch (e) { console.error(`CLEAN-UP FAILED: ${e.message}. Check the stock in Dhan NOW.`); }
}
process.on('SIGINT', async () => { console.log('\ninterrupted: cleaning up'); await cleanUp(); process.exit(1); });

try {
  if (await pos()) throw new Error('there is already a position in this stock: pick another (the test must start flat)');
  const p0 = await ltp();
  if (!(p0 > 0)) throw new Error('no price for this security id');
  console.log(`${clock()} price ${p0}: shorting 1 share at market`);
  await call('POST', '/orders', order({ correlationId: `sst-e${date}-${tag}`, transactionType: 'SELL', orderType: 'MARKET' }));
  for (let i = 0; i < 10 && !(await pos()); i++) await sleep(500);
  if ((await pos()) !== -1) throw new Error('the 1-share short did not fill');
  const p1 = await ltp();
  const trigger = tickUp(p1 + 0.05);
  // zero gap: limit = trigger. A refusal here would need a 1-tick gap: change `price` to tickUp(trigger + 0.05)
  const r = await call('POST', '/orders', order({ correlationId: `te-s${date}-${sid}-${tag}`.slice(0, 30), transactionType: 'BUY', orderType: 'STOP_LOSS', triggerPrice: trigger, price: trigger }));
  stopId = r.orderId;
  console.log(`${clock()} short 1 at ~${p1}; stop BUY trigger ${trigger}, limit ${trigger} (no gap) -> ${stopId}. Watching for 3 minutes…`);

  let sawTriggered = null, outcome = 'nothing happened (the price never reached the trigger): run it again';
  for (let t = 0; t < 360; t++) {
    await sleep(500);
    const st = (await orders()).find((o) => String(o.orderId) === String(stopId));
    const q = await pos();
    if (st?.orderStatus === 'TRIGGERED' && !sawTriggered) { sawTriggered = Date.now(); console.log(`${clock()} stop TRIGGERED and not filled (stuck, like Chemplast): the backstop must act within ~2-3 s`); }
    if (st?.orderStatus === 'TRADED') { outcome = 'the stop filled normally (not stuck): no test this time, run it again'; break; }
    if (!q) {
      outcome = sawTriggered ? `BACKSTOP CLOSED IT ${((Date.now() - sawTriggered) / 1000).toFixed(1)} s after the stop got stuck` : 'the position was closed (not by this script): check trading-scaler\'s log';
      break;
    }
    if (sawTriggered && Date.now() - sawTriggered > 15_000) { outcome = 'STUCK FOR 15 s AND NOT CLOSED: the backstop did not act (watch mode? stream down? check trading-scaler\'s log)'; break; }
  }
  console.log(`${clock()} RESULT: ${outcome}`);
} catch (e) {
  console.error(`${clock()} ERROR: ${e.message}`);
} finally {
  await cleanUp();
  const left = await pos().catch(() => '?');
  console.log(`${clock()} done; position left in this stock: ${left}`);
}
