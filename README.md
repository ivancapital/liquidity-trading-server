# liquidity-trading-server and liquidity-trading-research

Heatmap history viewer and execution script backtester for liquidity-trading-server.

The viewer and the backtester read a local history of Coinglass snapshots. This project does not record it: the
files under `QUOTES_DIR` are written by a separate process.

The viewer runs as its own process, separate from the trading server in `server`. The trading server runs every
live script on one event loop and exits on an uncaught exception, so the heavy work here (parsing snapshot
files, replaying scripts) must not share that process.

## Setup

```
cd research
npm install
npm run build        # builds the web page into client/dist
npm run start        # http://<host>:3320
```

With pm2, next to the trading server:

```
pm2 start 'npm run start' --name mts-research
```

For development, run `npm run dev:server` (the server with reload) and, in a second terminal, `npm run dev:client`
(the page on http://localhost:5173, which forwards `/api` to `RESEARCH_PORT`).

Vite is built with Rollup's WebAssembly build (`overrides` in `package.json`), so the page also builds on CPUs
that the native Rollup binary rejects.

The backtester imports the script interpreter from `server`, so its dependencies must be installed too. Without
them the server stops at startup with "Cannot find module 'crypto-js'":

```
cd ../server
npm ci
```

## Settings

Environment variables, or a `research/.env` file (`.env.example` lists them; `.env` is git-ignored):

| variable | default | meaning |
| --- | --- | --- |
| `QUOTES_DIR` | `../../liquidity-trading-research/quotes` | folder with the local history; read in place by the viewer and the backtester. Set it to the folder your recorder writes to, or remove the line to use the default: an empty value is not the default and finds no history |
| `RESEARCH_PORT` | `3320` | http port |
| `RESEARCH_HOST` | `0.0.0.0` | listen address; `127.0.0.1` keeps it local |
| `EXCHANGE`, `SYMBOL`, `TIMEFRAME` | `binance`, `BTCUSDT`, `300` | which files of the quotes folder to read |
| `SOURCE_TZ_OFFSET_MINUTES` | `120` | fallback offset of the time strings when a snapshot has neither `tz` nor an order book timestamp |

## Local history

The quotes folder holds `YYYY-MM/<exchange>_<symbol>_<timeframe>_<date>.csv` (candles) and `...-info.csv`
(one heatmap, order book, net position and spot flow snapshot per 5m bar). A `.cache` folder with compact
per-day columns and order books is created inside it. New lines and new day files are picked up without a
restart.

File names carry the UTC date of the bar. A snapshot line is `time|<payload>|timeframe`, and two payload formats
may share a file (`research/server/src/data/infoFormat.ts` decodes both into the same structure):

- **Format 1** (liquidity-quote-server, until 2026-11): plain JSON, about 10 MB per day.
- **Format 2** (newer saver): the payload starts with `z` and holds base64(deflate(compact JSON)), under 1 MB per
  day and lossless.

`npm run convert-info` rewrites format 1 files in place as format 2. Every line is decoded again and compared
before a file is replaced; today's file is skipped unless `--include-today` is given, and `--dry-run` only
reports sizes.

The decoded payload has `liq` (`[barsBack, yIndex, usdMillions]` cells), `y` (price levels), `ob` (order book
within ±5000 USD of the close), `netP` (`[netLong, netShort]`), `aggSpot` (`[spotBuy, spotSell]` taker volume in
coin over eight spot exchanges, saved since 2026-11-18) and `tz` (offset in minutes of the line's time string from
UTC).

Time strings written by the old saver are that machine's wall clock (UTC+2) and carry no `tz`; their UTC time
is derived from the order book timestamp stored with each snapshot. The newer saver writes UTC strings and `"tz":0`.
Both kinds of line can sit in the same day file: every snapshot line is placed by its own clock, and bar rows,
which carry no clock, are paired in file order with the snapshot line of the same time string.

## Access

There is no login or access key: anyone who can reach the port can view the history and run backtests. Set
`RESEARCH_HOST=127.0.0.1` to keep it on this machine. To reach the page from another machine, the port also has
to be open in the firewall.

## Pages

The site ("Liquidity Trade Research") has a menu with three pages:

| path | page |
| --- | --- |
| `/` | Chart: the heatmap history below, with the trades of the last backtest |
| `/backtest` | BackTest: script tabs, settings and results. Clicking a trade or a log line opens it on the Chart page |
| `/scripts`, `/scripts/discovery` | Scripts: the example execution scripts (first tab) and discovery scripts as cards |

![Scripts page: example execution scripts as cards with their backtest results](images/3.png)

The Scripts page reads `scripts/`, one sub-folder per category:

- `scripts/execution/strategies/*.txt` are the execution scripts. Their cards show the latest backtest from
  `scripts/performance.json`: trades, win rate, profit factor, net P&L and maximum drawdown. Refresh it after adding
  or changing a script with `npm run script-performance` (every strategy) or `npm run script-performance -- one-way-grid`.
  It runs over the whole local history with the default settings. A card says "changed since run" when the file
  changed after its backtest.
- `scripts/discovery/completed/` holds the discovery scripts, as exported by the
  trading client (`.json`: name, script, result columns, applied symbols). The Symbols count on a card is the number of
  applied symbols. `scripts/discovery/stats.json` holds the like counts (written by the Like button).

Both are copied from the trading client's `documents/scripts` folder (only `execution/strategies` and
`discovery/completed`) with:

```
npm run import-scripts                       # from ../../liquidity-trading-client/documents/scripts
npm run import-scripts -- <scripts folder>
```

Pass the folder when the trading client is not checked out at the default path.

The import keeps only the script and what the cards show, replaces Telegram chat ids (`tg_...` variables) by 0 and
overwrites existing copies; it deletes nothing.

The card title and description come from the script's header comment (`// Name: what it does`); a discovery script
without one is described by its applied symbols and check interval.

## Heatmap history

![Chart page: 24 hours of BTCUSDT candles over the liquidation heatmap](images/1.png)

A period (24 hours to 1 month) ending at the selected snapshot, with candles, cumulative net long / short,
playback and keyboard navigation.

- **Spot CVD** pane: the cumulative aggregated spot buy − sell volume in BTC, from the `aggSpot` field. It
  appears when the period contains snapshots that carry it, and hides with "Net positions".
- **Order book** (Show / Hide, hidden by default): a liquidity heatmap as the bottom pane. Each column is the
  order book slice saved with the snapshot at that bar, re-binned to about 150 price rows, with candles on top.
  The colours follow the Coinglass *Liquidity Heatmap* page, on a scale from 0 to the period's largest bin; the
  two drag handles (0 and 50 % by default) set the colour range, which is kept when stepping to another bar.
  Served by `GET /api/book?date=&time=[&hours=]` and fetched only while the pane is shown.

A snapshot holds the heatmap of its own bar and of the bars before it. How many is not the same for every
file (30 bars, 150 bars, ...), so the length is read from each snapshot and nothing assumes a fixed count.
"Heatmap history" chooses where the columns of the chart come from:

- **Consecutive snapshots**: snapshots read end to end, each over its own full length. The selected
  snapshot covers its bars, the snapshot taken just before that stretch covers the next one, and so on.
- **As of each bar**: one column per bar, taken from the snapshot saved at that bar.

## Backtest

![BackTest page: script editor, settings, result summary, equity curve and trade list](images/2.png)

Paste an execution script, the same text the trading server runs, choose the period and account settings,
and run it. The script is interpreted by the trading server's own parser and interpreter
(`server/scripts/language.ts`); only the functions and commands are replaced by versions that read the
local history and a simulated account (`research/server/src/backtest/functions.ts`).

Rules of the simulation:

- **Local data only.** Nothing is downloaded. The local history is one symbol, one exchange, 5m bars. A
  script that asks for anything else stops the run with an error naming the function and the line: another
  symbol or exchange, `m1`, `open_interest`, `funding_rate`, taker volumes, the exchange order book
  functions, dates outside the history, or a look-back longer than the history.
- **Higher timeframes.** The bar and indicator functions accept `m15` to `d1`: those bars are built from the
  local 5m bars, aligned to UTC like exchange bars. Index 0 is the bar that holds the 5m bar that just
  closed, so it is still forming until its last 5m bar has closed (`(time(m5) + 300) % 900 == 0` is true
  on the run where an `m15` bar has just closed). The heatmap and net position functions only take `m5`.
- **Missing snapshots.** Some bars of the local history have no snapshot. A script that asks for the
  heatmap, order book or net positions of such a bar stops the run, unless "Skip the script on bars with a
  missing snapshot" is ticked; then the script is not run on those bars and they are counted.
- **One run per bar.** The script runs once per 5m bar at the bar close. Bar index 0 is the bar that just
  closed and `current_price` is its close. The script interval and `delay()` are ignored.
- **Heatmap.** `liquidation_leverage`, `liquidation_price`, `liquidation_wall`, `liquidation_level`, `liquidation_new_volume` and `liquidation_swept_volume` read
  the snapshot of the bar the script runs on, saved about a minute after that bar closed, over the
  snapshot's full length. An index past that length is read from the consecutive older snapshots, each over
  its own full length (the same reading as "Consecutive snapshots" in the viewer). Snapshots taken after
  the bar are never used. An index that reaches before the local history stops the run. Values are in
  USD, as live.
- **Live data source.** The trading server reads the liquidation heatmap (model 1), order book and net positions
  from the official Coinglass API (`COINGLASS_API_KEY` in `server/.env`; the heatmap needs the Professional plan).
  The local history was recorded from the Coinglass website instead. The volumes of the two have not been compared,
  so check volume thresholds tuned in a backtest before using them live.
- **Orders.** Market orders fill at the bar close with slippage. Limit orders rest and fill at their price
  when a later bar trades through it. `stop_market` and `take_profit_market` close the whole position (the
  trading server places them with `closePosition`) when a later bar touches the trigger; if one bar touches
  both, the stop is taken. They expire when the position is closed another way. Other order types are not
  simulated.
- **Account.** One-way futures account in USDT with a start balance, leverage, a fee per fill and
  liquidation when the equity reaches zero. A position still open at the end is closed at the last price.
- **Errors.** A script error counts against "Max script errors", like `maxErrorCount` of a live script.

A backtest runs in a worker thread, so the viewer stays usable while it runs. One backtest runs at a time;
starting another cancels the one in progress.

When a function or command is added to the live tables in `server/scripts/discover.ts` or
`server/scripts/execute.ts`, add it to `research/server/src/backtest/functions.ts` too. Until then a script that uses
it stops with "unknown function".
