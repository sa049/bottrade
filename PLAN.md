# TickDeck — a trading desk that runs in Termux

## Goal and users

TickDeck is a self-hosted trading bot and market desk for one person running it from an
Android phone through Termux. It streams candles into a browser dashboard, runs a rule-based
expert advisor (EA) against them, fills simulated trades on a paper account, and can route
crypto orders to a Binance **testnet** account when keys are supplied.

"Working" means: start the bot on EURUSD or BTCUSDT, watch candles tick in the dashboard,
see the strategy open a position, watch it hit take-profit, and find that trade in the log
after a page reload — because it came back from SQLite, not from memory.

## Scope

In scope (Phase 1):

- Live candle chart (canvas) for 1m/5m/15m/1h, crypto + forex symbols.
- Market data: Binance public REST for crypto when reachable; deterministic done-in-house
  simulator for forex and for crypto when the network is unavailable (badge shows which).
- Paper broker with spread, slippage, risk-based sizing, SL/TP, unrealised and realised PnL.
- EA strategies: EMA cross + RSI filter, Donchian breakout, RSI mean reversion.
- Bot lifecycle: start / pause / resume / stop, speed control, resume after process restart.
- Binance testnet execution adapter (signed HMAC orders), with explicit fallback to paper.
- Trades, positions, equity curve, event log, backtest runner with metrics.
- CLI: `start`, `status`, `bot`, `backtest`, `candles`.
- Termux setup script and README.

Out of scope for now: real-money trading, multiple users, order-book data, options/futures,
MetaTrader bridge, remote push services (Termux:API local notifications are in Phase 2).

## Architecture

| Layer | Choice | Why |
| --- | --- | --- |
| Runtime | Node 24, **zero npm dependencies** | Termux installs fast, no native builds, no supply chain |
| Store | SQLite via built-in `node:sqlite` | Durable, single file, ships with Node — no `pkg install` for a driver |
| Server | `node:http` + Server-Sent Events | Live updates in one process; SSE survives phone sleeps better than WS-less polling |
| UI | Vanilla ES modules + canvas | No bundler on a phone; instant reload, works offline |
| Fonts | System stacks (no CDN) | The desk must work with no internet at all |
| Orders | Paper broker / Binance testnet adapter | One interface, two implementations |

Components: `server.js` (HTTP, SSE, static) → `src/app.js` (wiring, bot manager) →
`src/market/feed.js` (candles) → `src/engine/bot.js` (EA + broker) → `src/db.js`.
The UI talks only to `/api/*`.

### Data model (SQLite, `data/tickdeck.db`)

- `symbols(symbol, market, pip_size, tick_size, decimals, spread)` — seeded.
- `candles(symbol, timeframe, open_time, o,h,l,c, volume, source)` PK `(symbol, timeframe, open_time)`.
- `accounts(id=1, currency, balance, initial_balance, updated_at)`.
- `runs(id, symbol, timeframe, strategy, params, mode, requested_mode, status, speed, risk_pct, timestamps)`.
- `positions(id, run_id, symbol, side, qty, entry, sl, tp, status, exit, pnl, fee, mode, broker_order_id, close_reason)`.
- `signals(id, run_id, ts, symbol, action, reason, price, meta)`.
- `equity(ts, run_id, equity, balance)`.
- `events(id, ts, run_id, level, message)`.

Rules owned by the server: sizing, fill price, SL/TP evaluation, PnL, equity, bot state.
The client only renders and posts intent (start/stop/close).

### API

`GET /api/health|symbols|strategies|bot|account|positions|trades|equity|events|candles|backtest`
`POST /api/bot/start|pause|resume|stop`, `POST /api/bot/close`, `POST /api/settings`,
`POST /api/backtest`, `GET /api/stream` (SSE).

### Execution

`paper` — fills at candle close with spread and slippage, keeps positions in SQLite.
`testnet` — `BINANCE_TESTNET_API_KEY` / `BINANCE_TESTNET_API_SECRET` from env or `.env`;
MARKET orders on `testnet.binance.vision`, SL/TP managed locally (adapter reports the
order id). Forex symbols and missing keys fall back to paper, logged and shown in the UI.

### Hosting

Runs on the phone (`node cli.js start`, port 8080). Same code runs here for verification.
`scripts/setup-termux.sh` installs Node and prints the wake-lock command. Secrets live in
`.env` (gitignored), never in the client.

## Design

For one trader watching a bot on a phone. Job of the screen: see the market and the bot's
state at once, then act with one thumb. Mood: technical, calm, precise. Direction: a
market desk in graphite and amber — hairline grid, monospaced numerals, mint for long and
coral for short. Memorable moment: the live price tag pulses as candles build, and a closed
trade pins itself onto the chart and drops into the log. Dark only; the tokens live in
`public/styles.css` (`--bg`, `--surface`, `--text`, `--muted`, `--accent`, `--long`,
`--short`, `--border`), type scale 12/13/15/19/26/38, spacing multiples of 4, radii 8/14.

## Risks and assumptions

- Exchange REST may be blocked or rate-limited → simulator fallback, badge tells the truth.
- Testnet signing cannot be exercised without keys; the signature is unit-tested against
  Binance's documented example vector, live placement needs the user's keys.
- Termux sleep kills background processes → `termux-wake-lock` documented; bot resumes from DB.
- Forex is always simulated (no free, keyless FX feed); stated in the UI.
- Assumed starting balance 10,000 USD, risk 1% per trade, 5x max notional — all editable.

## Phase 1: Live desk vertical slice

Goal: one running bot, real candles in SQLite, a trade created through the API and still
there after reload.

- [x] Schema, seed symbols, account bootstrap.
- [x] Market feed: Binance klines + deterministic simulator, backfill and live ticks.
- [x] EA strategies, paper broker, bot loop with speed and resume.
- [x] Binance testnet adapter with signed orders and paper fallback.
- [x] HTTP API + SSE stream.
- [x] Dashboard: candle chart, account/equity, positions, trade log, controls.
- [x] Backtest runner with metrics and CLI commands.
- [x] Termux setup script, README, tests, browser verification.

Acceptance: `npm start` on the phone, open `http://127.0.0.1:8080`, press **Start bot**,
watch a position open and close, reload the page and still see both in the trade log.

## Phase 2: Risk and automation

- [x] Break-even move: the stop walks to entry after 1 ATR of profit (`src/engine/risk.js`).
- [x] Trailing stop: after 1.5 ATR the stop trails 1.2 ATR behind the high-water mark, never backwards.
- [x] Daily loss limit: measured from the day's opening balance, checked per UTC day, closes open
      trades, blocks new runs and survives a restart (`dailyLossHit`/`halt` in `src/db.js`).
- [x] Multiple positions per symbol with an explicit 1–4 cap and per-symbol slot accounting.
- [x] Session filter: entries only inside given UTC hours and weekdays, reported in the status line.
- [x] Termux notifications on fill, close and halt via `termux-notification`, silent when absent.
- [x] Dashboard risk controls (positions, daily stop, break-even, trailing, session) locked while a
      run is live, plus a halt banner with an override button.
- [x] CLI flags `--positions`, `--daily-loss`, `--session`, `--break-even off`, `--trailing off`,
      `--override`, documented in `node cli.js --help`, refusal exits 1.
- [x] CI workflow (`.github/workflows/ci.yml`) runs the suite on Node 22 and 24.

Acceptance: a losing streak stops the bot at the daily limit and tells you why.
Covered by `test/risk-cycle.test.js`, and confirmed live: a 0.1% limit halted a paper run at
-$15.28 of a $10 limit, stopped it, cleared on `--override`.

## Phase 3: Analysis ✅ 2026-11-28

Walk-forward testing, per-strategy comparison tables, CSV export of trades, and equity
comparison against buy-and-hold. Acceptance: compare three strategies on one screen.

Done:
- [x] `src/engine/analysis.js` — buy-and-hold benchmark (same fees/warmup as the EA backtest), compareStrategies over all EAs, walk-forward (folds re-pick params in-sample, trade unseen folds, balances compound), RFC 4180 `toCsv`
- [x] API — `POST /api/compare`, `POST /api/walkforward`, `GET /api/trades.csv` download
- [x] Dashboard — "Compare all EAs" and "Walk-forward test" buttons in the backtest dialog with per-EA metric tables, plus a trade-log CSV download link
- [x] CLI — `compare`, `walkforward` and `export` commands (use the desk API when running, fall back to the local database)
- [x] Tests — `test/analysis.test.js` (7 tests); suite 73 pass / 0 fail; browser checked at 390px and 1280px

## Phase 4: Remote operation ✅ 2026-11-28

Optional auth token, HTTPS tunnel instructions, and a headless mode for a VPS. Acceptance:
the desk opens from another device behind a token.

Done:
- [x] `src/auth.js` + `src/app.js` — token gate over pages, API, SSE and CSV; bearer/header/query/cookie accepted; constant-time compare; sign-in form and `?token=` cookie link (HttpOnly, Secure behind HTTPS)
- [x] `server.js` / `cli.js start` — `--token`, `--headless`, `--port`, `--host`; headless serves the API only
- [x] `cli.js remote` — fresh token plus Cloudflare Tunnel / ngrok / Tailscale / Termux-ssh instructions; CLI sends `--token` or `TICKDECK_TOKEN`
- [x] README + `scripts/tickdeck.service.example` — VPS deployment through systemd
- [x] Tests — `test/auth.test.js` (6 tests); suite 79 pass / 0 fail; browser sign-in checked at 390px and 1280px
