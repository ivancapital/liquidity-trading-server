import {
  DEFAULT_SETTINGS,
  type BacktestError,
  type BacktestResult,
  type BacktestSettings,
  type BacktestSummary,
  type EquityPoint,
  type GroupStats,
  type ScriptLog,
  type Trade,
} from '../../../shared/backtest.js';
import {
  createExecutionContext,
  describeScriptError,
  executeStatements,
  parseScript,
  runFunction,
  toScriptError,
  type ScriptProgram,
  type ScriptVariables,
} from '../../../../server/scripts/language.js';
import { config } from '../config.js';
import { formatNaive } from '../data/time.js';
import { SimAccount } from './account.js';
import { createCommands, createFunctions, DataError, MissingSnapshotError, type ScriptEnv } from './functions.js';
import { barMs, findGaps, loadBars, type SeriesBar } from './market.js';

const MAX_LOGS = 3000;
/** Equity is sampled once per this many bars for the chart (plus every bar on which a trade closed). */
const EQUITY_SAMPLE_BARS = 12;
const PROGRESS_EVERY_BARS = 250;

const utc = (ts: number) => `${formatNaive(ts).slice(0, 16)} UTC`;

export function normalizeSettings(input: Partial<BacktestSettings> | undefined): BacktestSettings {
  const s = { ...DEFAULT_SETTINGS, ...(input ?? {}) };
  const number = (name: keyof BacktestSettings, min: number, max: number) => {
    const value = Number(s[name]);
    if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be a number between ${min} and ${max}`);
    return value;
  };
  const date = (name: 'startDate' | 'endDate') => {
    const value = String(s[name] ?? '').trim();
    if (value !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${name} must be YYYY-MM-DD`);
    return value;
  };
  return {
    startDate: date('startDate'),
    endDate: date('endDate'),
    startBalance: number('startBalance', 1, 1e12),
    leverage: number('leverage', 1, 125),
    feePct: number('feePct', 0, 5),
    slippagePct: number('slippagePct', 0, 5),
    warmupBars: Math.trunc(number('warmupBars', 0, 100_000)),
    maxErrorCount: Math.trunc(number('maxErrorCount', 0, 1_000_000)),
    skipMissingSnapshots: s.skipMissingSnapshots === true,
  };
}

/**
 * Picks the bars the script runs on: the requested dates, after the warm-up, all inside the local history.
 * Dates outside the local history are moved to its first / last day, in `s` too, so the result reports
 * the period that was actually run.
 */
function selectRange(bars: SeriesBar[], s: BacktestSettings): { first: number; last: number } {
  if (bars.length === 0) throw new DataError(`no local history found under ${config.quotesDir}`);
  const firstDate = bars[0].date;
  const lastDate = bars[bars.length - 1].date;
  if (s.startDate && s.endDate && s.startDate > s.endDate) throw new Error('start date is after the end date');
  const clamp = (date: string) => (date < firstDate ? firstDate : date > lastDate ? lastDate : date);
  if (s.startDate) s.startDate = clamp(s.startDate);
  if (s.endDate) s.endDate = clamp(s.endDate);

  let first = s.startDate ? bars.findIndex((b) => b.date >= s.startDate) : 0;
  let last = bars.length - 1;
  if (s.endDate) while (last >= 0 && bars[last].date > s.endDate) last--;
  first = Math.max(first, s.warmupBars);
  if (first < 0 || first > last)
    throw new DataError(`the local history has no bars for the requested period after a warm-up of ${s.warmupBars} bars (it holds ${bars.length} bars from ${firstDate} to ${lastDate})`);
  return { first, last };
}

export async function runBacktest(
  script: string,
  settingsInput: Partial<BacktestSettings> | undefined,
  onProgress: (done: number, total: number) => void = () => {},
): Promise<BacktestResult> {
  const started = Date.now();
  const settings = normalizeSettings(settingsInput);

  const logs: ScriptLog[] = [];
  let logsDropped = 0;
  let logTs = 0;
  const log = (level: string, message: string) => {
    logs.push({ ts: logTs, level, log: message });
    if (logs.length > MAX_LOGS) {
      logs.shift();
      logsDropped++;
    }
  };

  const account = new SimAccount({
    symbol: config.symbol,
    startBalance: settings.startBalance,
    leverage: settings.leverage,
    feePct: settings.feePct,
    slippagePct: settings.slippagePct,
    log,
  });

  const equity: EquityPoint[] = [];
  const variables: ScriptVariables = {};
  let error: BacktestError | undefined;
  let barsRun = 0;
  let barsSkipped = 0;
  let commandsExecuted = 0;
  let scriptErrors = 0;
  let peak = settings.startBalance;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  let bars: SeriesBar[] = [];
  let first = 0;
  let last = -1;
  let reached = -1;

  try {
    const program: ScriptProgram = parseScript(script);
    bars = loadBars();
    ({ first, last } = selectRange(bars, settings));

    const env: ScriptEnv = { bars, cursor: first, account, running: true, log };
    const functions = createFunctions(env);
    const commands = createCommands(env);
    const main = program.functions.main;
    let firstExecution = true;
    let closedTrades = 0;

    for (let i = first; i <= last; i++) {
      const bar = bars[i];
      logTs = bar.ts;
      account.processBar(bar, i);
      env.cursor = i;
      reached = i;

      if (account.liquidated) {
        error = { message: `the account was liquidated on the bar at ${utc(bar.ts)}`, ts: bar.ts, missingData: false };
      } else if (env.running) {
        // Same order as mtsExecuteScript: top level statements and init on the first run, then main.
        try {
          const context = createExecutionContext({ symbol: config.symbol, variables, functions }, { commands, userFunctions: program.functions });
          try {
            if (firstExecution) {
              firstExecution = false;
              await executeStatements(program.body, context);
              if (program.functions.init) await runFunction(context, 'init');
            } else if (!main) {
              await executeStatements(program.body, context);
            }
            if (main && env.running) await runFunction(context, 'main');
            barsRun++;
          } finally {
            commandsExecuted += context.executedCommandCount;
          }
        } catch (e) {
          const scriptError = toScriptError(e);
          const message = describeScriptError(scriptError, program);
          if (scriptError instanceof MissingSnapshotError && settings.skipMissingSnapshots) {
            barsSkipped++;
          } else if (scriptError instanceof DataError) {
            error = { message, ts: bar.ts, missingData: true, skippable: scriptError instanceof MissingSnapshotError };
          } else {
            scriptErrors++;
            log('ERROR', message);
            if (scriptErrors > settings.maxErrorCount)
              error = {
                message: settings.maxErrorCount > 0 ? `the script stopped after ${scriptErrors} errors, the last one: ${message}` : message,
                ts: bar.ts,
                missingData: false,
              };
          }
        }
      }

      // mark to market at the close
      const value = account.equity();
      peak = Math.max(peak, value);
      if (peak - value > maxDrawdownUsd) maxDrawdownUsd = peak - value;
      if (peak > 0) maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - value) / peak) * 100);
      if ((i - first) % EQUITY_SAMPLE_BARS === 0 || account.trades.length !== closedTrades || i === last || error) {
        equity.push({ ts: bar.ts + barMs(), equity: value });
        closedTrades = account.trades.length;
      }

      if ((i - first) % PROGRESS_EVERY_BARS === 0) onProgress(i - first, last - first + 1);
      if (error) break;
    }

    // whatever is still open is closed at the last price so the result is comparable
    if (account.position) {
      account.closePosition(0, 'end');
      equity.push({ ts: bars[reached].ts + barMs(), equity: account.equity() });
    }
  } catch (e) {
    // the script did not parse, or the request is outside the local history
    const scriptError = toScriptError(e);
    error = { message: describeScriptError(scriptError), missingData: scriptError instanceof DataError };
  }

  const ran = reached >= first ? bars.slice(first, reached + 1) : [];
  const exported: BacktestResult['variables'] = {};
  for (const [key, value] of Object.entries(variables)) {
    const name = key.startsWith(`${config.symbol}_`) ? key.slice(config.symbol.length + 1) : key;
    exported[name] = value;
  }

  return {
    generatedAt: Date.now(),
    elapsedMs: Date.now() - started,
    settings,
    summary: summarize(account, settings, ran, { barsRun, barsSkipped, commandsExecuted, scriptErrors, maxDrawdownUsd, maxDrawdownPct }),
    trades: account.trades,
    equity,
    logs,
    logsDropped,
    variables: exported,
    notes: notes(settings, bars, first, reached),
    error,
  };
}

function groupStats(trades: Trade[]): GroupStats {
  const wins = trades.filter((t) => t.pnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = trades.filter((t) => t.pnl <= 0).reduce((s, t) => s - t.pnl, 0);
  return {
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length ? wins.length / trades.length : 0,
    pnl: grossWin - grossLoss,
    // Infinity (no losing trade) reaches the client as null
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
  };
}

function groupBy(trades: Trade[], key: (t: Trade) => string): Record<string, GroupStats> {
  const groups = new Map<string, Trade[]>();
  for (const t of trades) {
    const k = key(t);
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, list]) => [k, groupStats(list)]));
}

function summarize(
  account: SimAccount,
  settings: BacktestSettings,
  ran: SeriesBar[],
  counts: { barsRun: number; barsSkipped: number; commandsExecuted: number; scriptErrors: number; maxDrawdownUsd: number; maxDrawdownPct: number },
): BacktestSummary {
  const trades = account.trades;
  const all = groupStats(trades);
  const totalPnl = account.balance - settings.startBalance;
  const firstBar = ran[0];
  const lastBar = ran[ran.length - 1];
  return {
    periodStart: firstBar?.ts ?? 0,
    periodEnd: lastBar ? lastBar.ts + barMs() : 0,
    ...counts,
    trades: trades.length,
    wins: all.wins,
    losses: trades.length - all.wins,
    winRate: all.winRate,
    profitFactor: all.profitFactor,
    avgPnl: trades.length ? all.pnl / trades.length : 0,
    totalPnl,
    totalFees: trades.reduce((s, t) => s + t.fees, 0),
    returnPct: (totalPnl / settings.startBalance) * 100,
    endBalance: account.balance,
    avgBarsHeld: trades.length ? trades.reduce((s, t) => s + t.barsHeld, 0) / trades.length : 0,
    buyHoldReturnPct: firstBar && lastBar ? ((lastBar.close - firstBar.close) / firstBar.close) * 100 : 0,
    bySide: groupBy(trades, (t) => t.side),
    byMonth: groupBy(trades, (t) => new Date(t.exitTs).toISOString().slice(0, 7)),
    byExit: groupBy(trades, (t) => t.exitReason),
  };
}

function notes(settings: BacktestSettings, bars: SeriesBar[], first: number, reached: number): string[] {
  const out = [
    `Data: local ${config.exchange} ${config.symbol} 5m history only. Anything else the script asks for (another symbol or exchange, m1, open interest, funding, taker volume, the exchange order book) stops the run with an error; nothing is downloaded.`,
    'Timeframes above m5 are built from the 5m bars, aligned to UTC. Their bar index 0 holds the 5m bar that just closed, so it is still forming until its last 5m bar has closed. The heatmap and net position functions only take m5.',
    'The script runs once per 5m bar, at the bar close: bar index 0 is the bar that just closed and current_price is its close. The script interval and delay() are ignored.',
    `Market orders fill at that close with ${settings.slippagePct}% slippage. Resting limit orders fill at their price when a later bar trades through it. stop_market and take_profit_market close the whole position when a later bar touches the trigger; if one bar touches both, the stop is taken.`,
    'The heatmap, order book and net position values of a bar are the ones saved about a minute after it closed. liquidation_leverage reads the snapshot of the bar the script runs on, over the full length of that snapshot (snapshots hold 30, 150, ... bars). An index past that length is read from the consecutive older snapshots, each over its own full length; later snapshots are never used.',
    `Fees are ${settings.feePct}% of the notional per fill. A position still open at the end is closed at the last price.`,
  ];
  if (reached >= first) {
    const gaps = findGaps(bars, first, reached);
    if (gaps.length) {
      const missing = gaps.reduce((s, g) => s + g.missingBars, 0);
      const biggest = [...gaps].sort((a, b) => b.missingBars - a.missingBars).slice(0, 3);
      out.push(
        `The local history is missing ${missing} bar(s) in ${gaps.length} gap(s) inside this period (largest: ${biggest
          .map((g) => `${g.missingBars} before ${utc(g.ts)}`)
          .join(', ')}). Bar indexes count the bars that exist, so a look-back across a gap reaches further back in time.`,
      );
    }
  }
  return out;
}
