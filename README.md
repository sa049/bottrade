# TickDeck

A self-hosted trading desk that runs on your phone. Live candlestick chart, a rule-based
expert advisor (EA) that trades a paper account, a trade log where every fill is stored in
SQLite, and an optional bridge to a Binance **testnet** account.

No npm dependencies, no build step, no cloud. Node's own SQLite driver and HTTP server do
the work, so `pkg install nodejs` is the only install on Termux.

## What you get

- **Live candles** — 1m / 5m / 15m / 1h, six markets, canvas chart with crosshair, entry /
  stop / target lines and trade pins.
- **Two market sources** — crypto pairs stream from Binance's public REST API when the
  network allows it; forex pairs and offline crypto run a deterministic built-in simulator
  (badge says `LIVE` or `SIM`, never lies).
- **Three EAs** — EMA cross with an RSI filter, Donchian breakout, RSI mean reversion. All
  parameters editable in the dashboard.
- **Paper broker** — risk-based sizing, spread, slippage, 0.01% fee per side, stop loss and
  take profit checked on every tick, realised and unrealised P/L.
- **Risk controls** — a stop walks to break-even after 1 ATR and then trails behind the best
  price; a daily loss limit stops the whole desk for the rest of the UTC day and says why;
  up to 4 concurrent positions; an optional UTC session window that blocks new entries but
  never blocks an exit. Every fill and the daily halt can raise a Termux notification.
- **Venues** — paper by default; Testnet sends crypto orders to Binance Spot testnet. Live
  mode routes each market to its own venue: crypto → Binance or Bybit, forex and gold →
  Exness (through an MT5 bridge you run next to MetaTrader 5) or OANDA practice, shares →
  Exness or Finnhub quotes. A venue without keys fills on paper and says why, so the desk
  never silently pretends. `node cli.js platforms` lists what is configured.
- **70% confidence gate** — while the EA runs, a scan each minute executes every idea whose
  confidence is at or above the threshold (default 70%, 3 per scan). Each decision is stored
  in `gate_decisions` with its percentage and reason, so you can see what executed and what
  was skipped. Also `POST /api/gate/run` and `node cli.js gate --run`.
- **Daily target** — set an aim for the UTC day (default 75%, the middle of a 70–80% band).
  The panel compares it with the day's realised P/L and win rate and states what the rest of
  the day would need — including "out of reach" when the numbers do not add up. Optional
  *stop opening trades once reached*.
- **Backtests** — replay any strategy over up to 5,000 stored candles with the same fills,
  fees and sizing as the live bot. Metrics: net, win rate, profit factor, max drawdown,
  Sharpe, best/worst trade.
- **Futures ideas** — one scan scores every crypto perpetual (trend, momentum, RSI,
  Donchian range) into LONG / SHORT / WAIT with entry, stop, target, suggested leverage and
  margin. *Submit all signals* opens one position per tradeable idea. Shares, forex and gold
  are scanned the same way when their venue has data; otherwise the simulator labels them
  `SIM`.
- **Wallet view** — balance, equity, free and used margin, margin level, exposure and
  buying power, futures-style, on the dashboard and via `cli.js balance`.
- **Daily news** — a briefing written once per UTC day from this desk's own candles and
  trades: movers, the desk's day, one futures idea and a risk note. Stored in SQLite, so the
  last week stays readable offline.
- **Resume trading** — a live run comes back after a restart (toggleable), and *Resume last
  run* (or `cli.js resume`) restarts the last configuration after a manual stop.
- **CLI + API** — everything in the dashboard is available from the terminal.

## Run it on Termux

```bash
pkg install -y git nodejs        # Node 22.5 or newer
git clone <your-repo> tickdeck && cd tickdeck
bash scripts/setup-termux.sh
```

Open `http://127.0.0.1:8080` in your phone browser. The script takes a wake lock when
`termux-api` is installed, so Android does not freeze the bot when the screen turns off.

Desktop or VPS: `npm start` (same thing, port 8080).

## Run it from another device (VPS, tunnel, phone)

The desk binds `0.0.0.0:8080`, so anything that can reach that port can trade. Lock it before
it leaves your machine:

```bash
node cli.js remote            # prints a fresh token and tunnel commands
node cli.js start --token <token>
```

- Every dashboard page, API route, SSE stream and the CSV download then needs the token.
  Opening `https://your-host/?token=<token>` once sets a 30-day cookie and the plain URL
  works from then on. The dashboard shows a small sign-in form otherwise.
- CLI and `curl` pass it with `--token`/`TICKDECK_TOKEN` or an `Authorization: Bearer`
  header.

HTTPS tunnel options, from easiest to most private:

```bash
cloudflared tunnel --url http://127.0.0.1:8080   # free quick tunnel, no account
ngrok http 8080
tailscale up && tailscale serve --bg 8080        # private tailnet, no public URL
```

**Headless on a VPS.** `node server.js --headless` (or `TICKDECK_HEADLESS=1`) serves the API
only — no dashboard assets — which is what you want behind systemd or a container:

```bash
cp scripts/tickdeck.service.example /etc/systemd/system/tickdeck.service
# set TICKDECK_TOKEN and the WorkingDirectory, then:
systemctl daemon-reload && systemctl enable --now tickdeck
node cli.js status --url http://127.0.0.1:8080 --token <token>
```

Keep the bot on `--mode paper` until a walk-forward run gives a result you trust. Testnet
never touches real funds. Live mode only reaches a real account when you set that venue's
keys yourself (see *Venues, gate and target* below); with no keys it fills on paper.

## Using the desk

1. Pick a market and timeframe — the chart starts ticking immediately.
2. In **Expert advisor** choose a strategy, edit its parameters, set risk per trade and a
   speed. Speed only affects the simulated clock: 1× is real time, 240× runs four 1m candles
   per second.
3. **Start bot**. The EA evaluates on every closed candle; stops, targets and marks are
   checked on every tick. The account card, chart pins and trade log update over SSE.
4. Reload the page at any time: the run, positions and trades come back from
   `data/tickdeck.db`. A running bot resumes after a restart while *Resume trading after a
   restart* is on; if you stopped it on purpose, **Resume last run** brings back the same
   symbol, strategy, parameters and leverage.
5. **Futures ideas → Scan markets** scores the crypto perpetuals and shows the best long or
   short with its stop, target, leverage and margin. **Load chart** puts that market and the
   suggested strategy into the EA panel; press Start when you agree.
6. **Daily news** writes one briefing per UTC day (and on demand with Refresh). It is built
   from stored candles and closed trades, not an external news wire.
7. **Keys & settings** stores a venue key without opening `.env`: pick the key name, paste
   the value, Save. It applies at once, is shown only as `••••last4`, and a saved key wins
   over the same name in `.env`; Clear falls back to the environment. The same panel sets
   the default venue for crypto, forex and shares.

Paper account starts at $10,000, risk 1% per trade, leverage 1–5×, 0.01% fee per side.
Reset it from the footer.

## CLI

```bash
node cli.js start --port 8080              # add --token … to lock the desk
node cli.js remote                         # token + tunnel setup
node cli.js status
node cli.js bot start --symbol EURUSD --tf 1m --strategy ema_cross --speed 60 --risk 1 --leverage 3
node cli.js bot start --symbol BTCUSDT --tf 5m --strategy breakout --daily-loss 2 --positions 2 --session 08-17
node cli.js bot pause | resume | stop
node cli.js resume                                   # restart the last run
node cli.js recommend [--submit] [--watch 10]        # live ideas, lessons, fill every signal
node cli.js platforms                                # venues, keys, data reachability
node cli.js gate --threshold 70 --run                # the 70% auto-execute gate and its log
node cli.js target --set 75                          # daily aim vs what the win rate allows
node cli.js patterns                                 # conclusions from the stored trades
node cli.js search "btc long win"                    # ranked search of the stored trades
node cli.js balance                                  # equity, margins, exposure
node cli.js news [--refresh]                         # today's briefing
node cli.js backtest --symbol BTCUSDT --tf 5m --strategy breakout --bars 2000
node cli.js candles --symbol EURUSD --tf 1m --limit 12
node cli.js symbols
```

`bot` and `backtest` use the running server when one is up (`--url` to point elsewhere);
`backtest` falls back to reading the database directly.

## API

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/health` | version, uptime, data-source probe |
| GET | `/api/symbols` · `/api/strategies` | market and EA catalogue |
| GET | `/api/candles?symbol=&timeframe=&limit=` | candles plus the forming bar |
| GET | `/api/bot` | run, account, positions, wallet, stats, risk policy, session, today's P/L and any daily halt |
| POST | `/api/bot/clear-halt` | clear today's daily-loss halt after deciding to trade again |
| GET | `/api/wallet` | balance, equity, free/used margin, exposure |
| GET | `/api/recommend?riskPct=` | futures ideas with entry, stop, target, leverage, plus what the stored trades say |
| POST | `/api/recommend/submit` | open one position per tradeable idea on the running desk |
| GET | `/api/platforms` | venues with their keys, missing names and reachability |
| POST | `/api/platforms/test` | probe one venue (`{id}`) and report what it needs |
| GET · POST | `/api/gate` | the 70% gate settings and its recent decisions |
| POST | `/api/gate/run` | scan and execute every idea at or above the threshold now |
| GET · POST | `/api/target` | today's aim, progress, win rate and the verdict |
| GET | `/api/patterns?limit=` | conclusions from the stored trades: per symbol+side, strategy and session |
| GET | `/api/search?q=&limit=` | ranked search of the stored trades; misses land in `search_log` |
| GET · POST | `/api/news` · `/api/news/refresh` | today's briefing and recent days |
| GET · POST | `/api/settings` | `autoResume` preference, the key list (masked) and default venues |
| POST | `/api/settings/keys` | save or clear one platform key (`{name, value}`, empty value clears) |
| POST | `/api/settings/venues` | default venue per market (`{crypto, forex, stock}`) |
| POST | `/api/bot/start` · `pause` · `resume` · `stop` · `speed` · `close` · `restart` | control |
| GET | `/api/trades` · `/api/positions` · `/api/equity` · `/api/events` | history |
| POST | `/api/backtest` | run a backtest |
| POST | `/api/compare` · `/api/walkforward` | EA comparison and out-of-sample test |
| GET | `/api/trades.csv` | closed-trade log as a CSV download |
| POST | `/api/account/reset` | reset the paper balance |
| GET | `/api/stream` | SSE: tick, candle, status, trade, equity |

Example:

```bash
curl -s localhost:8080/api/bot/start -H 'content-type: application/json' \
  -d '{"symbol":"EURUSD","timeframe":"1m","strategy":"ema_cross","speed":60}'
```

## How the simulator works

Every simulated candle is derived from a seeded random walk keyed by
`symbol:bucket:timeframe`, so history is reproducible and a restart continues from the last
stored close. The open price always equals the previous close, wicks come from the path, and
each forming candle reveals itself progressively — the chart moves on every tick, not once
per minute.

## Layout

```
server.js            entry point
cli.js               terminal commands
src/app.js           HTTP routes, SSE, static files, the token gate
src/auth.js          token checks, cookie, login page
src/db.js            SQLite schema and data access
src/market/          binance client, simulator, feed
src/engine/          broker maths, strategies glue, bot loop, backtest, analysis, recommend, patterns, wallet
src/news.js          daily briefing builder
src/strategies.js    the EAs
scripts/             Termux setup, systemd unit example
public/              dashboard (no bundler)
test/                node:test suites
```

## Tests

```bash
npm test
```

Covers indicators, risk maths, the Binance signature vector, database round-trips, backtests
and an end-to-end API run that starts a bot and waits for a real trade to land in SQLite.
Phase 2 adds the risk rules (break-even, trailing, sessions, daily limit), a bot-cycle suite
that drives real candles through the engine, the notifier and the halt API. Phase 3 adds
walk-forward, strategy comparison and CSV export (`test/analysis.test.js`). Phase 4 adds the
token gate and headless mode (`test/auth.test.js`). The multi-venue work adds the gate and
daily target suite (`test/gate-target.test.js`): the threshold boundary, the per-scan cap, a
gate run that opens a position and logs every decision, and the day-opening balance surviving
a restart. CI runs the same `npm test` on every push and pull request
(`.github/workflows/ci.yml`).

Risk rules, as tested: a stop moves to entry after 1 ATR of profit and then trails 1.2 ATR
behind the best price, always tightening; the daily limit compares realised plus floating
P/L to `dailyLossPct` of the day's opening balance and stops the run at or below it; the halt
is stored per UTC day, so a restart cannot walk around it, and clears at 00:00 UTC or with an
explicit override; the session filter blocks new entries only.

## Limits worth knowing

- Forex has no free keyless feed, so those pairs are simulated unless an OANDA or Finnhub key is set.
- Testnet SL/TP live in this app, not as exchange orders; closing sends a market order.
- Live venues exist (Exness via an MT5 bridge, Bybit, OANDA, Binance testnet) but only reach a
  real account once you supply that venue's keys; without them, orders fill on paper and the
  desk shows the missing variable names. Nothing is sent anywhere by default.
- The 70–80% daily aim is a target, not a promise. The panel computes what it would take from
  the day's realised win rate and says plainly when it is out of reach.
- One position at a time per run; one run at a time per desk.
