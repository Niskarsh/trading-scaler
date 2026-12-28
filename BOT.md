# tradereye bot (Algo Live)

tradereye's **Algo Live** page decides the trades; this server places them, because Dhan only takes orders from this
server's fixed IP.

## What it does

- `POST /api/te`: the only door for tradereye. Every call is sealed (AES-256-GCM) with `TE_SHARED_SECRET`, so nobody
  without the secret can read it (it carries your Dhan token) or forge one. Calls older than a minute, or replayed, are
  refused. Actions: `ping`, `place`, `status`, `squareoff`, `killstatus`, `killswitch`, and for tradereye's Charts page
  `book`, `clearall`, `flatten`, `move`, `cancel` (below).
- **Orders**: shorts only, INTRADAY, NSE. A plain entry (correlationId `te-<date>-<symbol>`): from 8 Dec 2026, when
  tradereye sends `limitPrice`, a LIMIT there, immediate-or-cancel (a short sells at that price or higher, or not at
  all: it never chases a price that already ran); otherwise a market order (Dhan turns it into a protected limit). An
  entry that did not fill does not take one of the day's places. Once it fills,
  its stop and target go in as a pair (below). If the order stream is not connected it falls back to a Dhan super
  order (entry, stop and target together); `BOT_ORDERS=super` forces that.
- **Guards on this server** (whatever tradereye asks):
  - at most `BOT_MAX_PER_DAY` (2) bot orders a day, counted from Dhan's own order list (an order rejected or cancelled
    before it filled does not count);
  - never the same order twice;
  - only between `BOT_FROM` (09:30) and `BOT_TO` (11:05) IST;
  - no position above `BOT_MAX_NOTIONAL` (₹75,000).
- **15:15 IST**: closes every bot position. It cancels entries that never filled, cancels the stop and target, then
  for each bot stock still open cancels every order of that stock (its SL-M too) and buys back at market. It uses the
  Dhan token tradereye last sent (kept in memory only).
- **Chart buttons (one stock, tradereye's Charts page)**: these act on *every* order of that one stock, hand-placed
  ones included, and only when you press the button on that stock's chart (at once, no confirmation).
  `book` lists its position and working orders; `clearall` cancels its working orders (the position stays);
  `flatten` cancels them, waits until Dhan shows them gone (cancelling again if needed), then closes the position
  at market (never while a stop or target is still live: it says which); `move` moves a stop / target / limit (a
  dragged line, or Break-even); `cancel` cancels one order (the ✕ on its line); `addstop` (below). None of them opens
  a new position. Logic: `src/lib/symbolOrders.ts`.
- **Stop / target pairs** (`src/lib/slmStops.ts`): a stop-limit at the exchange (trigger at the stop; Dhan's API
  refuses a stop without a limit price, DH-906) plus a target. The limit's gap past the trigger (8 Dec 2026): a quarter
  of the stock's usual daily range when Algo Live sends it, never under `STOP_LIMIT_BUFFER_PCT` (default **1%**); if
  Dhan refuses that as too far, 1%, then 0.5% (`src/lib/stopRules.ts`). A wider gap costs nothing on a normal stop (it
  fills at the best price there is); it only decides how far a spike can jump past it. Plus a target
  LIMIT. Algo Live's trades get one when the entry fills; the Charts page's **Add stop** adds one (at Algo Live's
  levels) to an open position that has no stop. Dragging the stop line or Break-even moves trigger and limit together.
- **One-cancels-the-other, from Dhan's order stream** (`src/lib/orderStream.ts`, `wss://api-order-update.dhan.co`):
  no polling. Order messages run a sync (two reads) at most once every 3 s: a filled entry gets its pair; position
  flat, the leftover stop / target is cancelled (not in the first 15 s after placing, while the position list catches
  up); the pair's quantity follows the open quantity. Nothing ever cancels a stop while its position is open, and an
  action Dhan refuses is logged once and never retried by itself (13 Nov 2026: a stop was cancelled before its
  replacement existed, and a refused cancel looped). Needs Node 22+ (built-in WebSocket). Check with `node -v`.
- **Stuck-stop backstop** (`src/lib/backstop.ts`, rules in `src/lib/stopRules.ts`): a stop of this server's that is
  TRIGGERED but not filled, or whose limit the price is already past, for 2 s or more, means the position is closed at
  once (cancel every order of the stock, then buy / sell back: the same code as Flatten). It looks on every order-stream
  message (a stop triggering raises one) and on the 20 s check, then every 0.5-1 s while a stop is stuck or the price is
  past a trigger; prices from Dhan's LTP call (at most 1 a second, only while such a stop is open).
  `BACKSTOP_MODE`: `watch` (default: logs and alerts "would have closed it", acts on nothing), `on` (acts), `off`.
  Each stop is acted on once; an exit that fails is alerted ("CLOSE IT IN DHAN NOW"), never retried in a loop.
  Alerts go to your phone through ntfy when `NTFY_TOPIC` is set (install the ntfy app, subscribe to the same topic; make
  the topic long and random, it is the only lock).
  **Proving it with real money, 1 share**: `scripts/stuck-stop-test.mjs` (instructions inside). Switch to
  `BACKSTOP_MODE=on` only after watch mode has shown no false alarms; then run the 1-share test until it has closed a
  stuck stop at least 3 times. Pure rules are tested with `npm test` (8 Dec Chemplast replayed, among others).
- **Tick sizes** (16 Dec 2026, after KANOHAR's entry at 935.35 was rejected, `EXCH:16283`): NSE fixes a stock's tick for a
  whole month from its close on the last trading day of the month before, so a stock at ₹935 can be on a 0.10 tick.
  tradereye sends the stock's `tick` with each order, Add SL / TP and drag when it is coarser than 0.05; every price sent for
  it (entry, stop, the stop's limit, target, moves) is a multiple of it. Nothing sent = the last one known, else 0.05.
- **Rejected stops and targets** (`checkRejected` in `src/lib/slmStops.ts`): Dhan takes an order first and the exchange can
  reject it a moment later. ~2 s after placing one, and on every sync, Dhan's order book is asked. Rejected for its tick:
  placed once more on the next coarser tick, never a third time. Rejected for anything else: not sent again. Either way an
  alert goes to ntfy (when `NTFY_TOPIC` is set), the log, and tradereye's Algo Live page (`alerts` in `status`).
  `npm test` runs all of this against a pretend Dhan (`tests/dhanSim.test.ts`; needs Node 22.15+).
- **Dhan's rate limit** (21 Dec 2026, `src/lib/rateGate.ts`): Dhan takes 10 order calls a second; four trades with their
  stops and targets are 12, and the 4th trade's stop was refused (`DH-904`) and never sent again. Now entries and stops go
  at once, all stops before any target, and targets wait about a second. A rate-limited call is tried 5 more
  times (3 after 0.3 s, then after 1 s and 2 s); a stop or target looks at the position again before each. Still not in, or
  refused for another reason: nothing more is sent, and it covers tradereye's Algo Live page (action `danger`,
  `src/lib/danger.ts`) and goes to ntfy until it is fixed by hand. The same for a position whose stop is missing for any
  other cause, and for an exit refused after its stop was cancelled. `tests/rateLimit.test.ts` replays it against a Dhan with that limit.
- **Sandbox test**: `scripts/sandbox-test.mjs` runs these order calls against Dhan's sandbox (instructions inside).
- **Everything else** (your existing pages and APIs) now asks for a password (HTTP Basic: user `UI_USER`, default
  `nik`, password `UI_PASSWORD`).

## Set up (once)

1. Make a long random secret:
   ```bash
   openssl rand -base64 32
   ```
2. On the EC2 server, put these in the app's environment, for example in `ecosystem.config.js` under `env`, or in a
   `.env.production` file next to `package.json`:
   ```
   TE_SHARED_SECRET=<the secret>
   UI_PASSWORD=<a password for the pages>
   DHAN_CLIENT_ID=<your Dhan client id>
   # optional (8 Dec 2026): the stuck-stop backstop and its phone alerts
   BACKSTOP_MODE=watch          # watch (default) | on | off
   NTFY_TOPIC=<long random name> # the ntfy app on your phone subscribes to the same name
   STOP_LIMIT_BUFFER_PCT=1      # the smallest stop gap, % of the trigger (default 1)
   ```
3. On Vercel (tradereye → Settings → Environment Variables), add the same `TE_SHARED_SECRET` and
   `TRADING_SCALER_URL=http://<EC2 address>:3000`. Then redeploy tradereye.
4. Deploy here:
   ```bash
   git pull && npm ci && npm run deploy
   ```
5. Open tradereye → Algo Live → **Check trading-scaler**. It should answer "trading-scaler is up".

The server's clock must be right, because calls older than a minute are refused. EC2 keeps time by default.

## Dhan auto-login (23 Dec 2026)

Every weekday at **08:45 IST** this server logs in to Dhan by itself and keeps the day's token (Dhan tokens last 24 h).
tradereye's server jobs ask it for that token (`/api/te` action `token`), so nothing needs a browser in the morning.
The time is worked out from UTC + 5:30, so the machine's own time zone does not matter. A token typed in by hand
(the TOTP login page) is kept the same way.

- It needs three values in this app's environment (same place as above), **only on this machine**, never in GitHub,
  Vercel or tradereye:
  ```
  DHAN_CLIENT_ID=<your Dhan client id>
  DHAN_MPIN=<your 6-digit Dhan PIN>
  DHAN_TOTP_SECRET=<the TOTP secret Dhan shows when you set up TOTP>
  # optional: where the day's token is kept (default ~/.trade-assistant, file mode 600)
  TA_STATE_DIR=/home/ubuntu/.trade-assistant
  ```
- The TOTP secret: Dhan web → My Profile → Access DhanHQ APIs → TOTP. Dhan shows the secret (the text under the QR
  code) only while setting TOTP up. If you did not save it, turn TOTP off and set it up again, save the text, and scan
  the new QR code into your phone's authenticator too (the old one stops working).
- **Which token is used** (28 Dec 2026, `src/lib/tokens.ts`): the one that works stays, whatever a page sends. Before this
  the last one sent won, so a page left open with a dead token could replace the good one that the stops and the
  square-off use. When tradereye's server job says Dhan refused the kept token, it is checked here and, if so, this
  server logs in again (at most once in 5 minutes, and only with the auto-login switch on).
- If the login fails 3 times (31 s apart) your phone gets an ntfy alert "Dhan auto-login failed": log in by hand.
- It can be switched off from tradereye → Algo Live → Automation switches → Dhan auto-login (action `automation`).
- "I added it myself" on tradereye's NO STOP warning calls action `danger` with `dismiss: "<securityId>:<kind>"`:
  that warning is not raised again for the rest of the IST day.

