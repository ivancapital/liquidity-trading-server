import { useEffect, useMemo, useRef, useState } from 'react';
import type { EChartsOption } from 'echarts';
import { DEFAULT_SETTINGS, type BacktestJob, type BacktestResult, type BacktestSettings, type GroupStats, type Trade } from '../../../shared/backtest';
import type { DaySummary } from '../../../shared/types';
import { formatDateTime, formatPrice, type TimeZoneMode } from '../format';
import { CANDLE_DOWN, CANDLE_UP, UI } from '../chart/colors';
import { DocsLink, RunLiveLink } from './DocsLink';
import { canWriteFiles, newScriptId, openScriptFiles, saveScriptFile, type ScriptFile } from '../scriptFiles';
import { HeatmapChart } from './HeatmapChart';

interface Props {
  /** Local days, for the limits of the period inputs. */
  days: DaySummary[];
  /** The running job (progress), if any. */
  job: BacktestJob | null;
  result: BacktestResult | null;
  running: boolean;
  /** Failure of the request itself; errors of the script are in `result.error`. */
  error: string | null;
  tz: TimeZoneMode;
  selectedTradeId: number | null;
  onSelectTrade: (trade: Trade) => void;
  onRun: (script: string, settings: BacktestSettings) => void;
  onCancel: () => void;
  /** Move the heatmap to a moment (UTC ms). */
  onJumpTo: (ts: number) => void;
  /** A script to open as a tab (from the Scripts page); `nonce` changes with every request. */
  openRequest?: { name: string; text: string; nonce: number } | null;
}

/** The single script kept by earlier versions of the page; it becomes the first open script. */
const SCRIPT_STORAGE = 'mts-research-script';
const SCRIPTS_STORAGE = 'mts-research-scripts';
const SETTINGS_STORAGE = 'mts-research-settings';
/** Rows of the log table; the newest are kept. */
const MAX_LOG_ROWS = 1000;

const SAMPLE_SCRIPT = `// Example: rest a buy order just above the nearest liquidation support wall,
// then close the position on a fixed profit or loss.
quantity = 0.02
wall_volume = 50000000   // smallest wall to trade, in USD
profit = 30              // USDT
loss = 30

function main
  price = current_price()

  if (position_count("") == 0)
    cancel_order("")
    support = liquidation_price(m5, price, wall_volume, true)
    if (support > 0 && price - support < 150)
      execute_order("", buy, limit, support + 20, quantity)
    end
    return
  end

  pnl = position_pnl("")
  if (pnl > profit || pnl < 0 - loss)
    close_positions("")
  end
end function
`;

const AVAILABLE = [
  'current_symbol, current_price, price_change, open / high / low / close / volume / time',
  'max_* / min_* of open, high, low, close',
  'moving_average, bollinger_bands, bb_lc_up_index, bb_lc_down_index, bb_lc_main_index, bb_lc_height_change, bb_height, bb_height_average, bb_min_deviation, bb_max_deviation, bb_deviation',
  'net_long_change, net_short_change',
  'liquidation_leverage, liquidation_price, liquidation_wall, liquidation_level, liquidation_new_volume, liquidation_swept_volume (any index: past the snapshot of the bar, consecutive older snapshots are read)',
  'order_book_quantity (within 5000 USD of the bar close)',
  'account_info, position_pnl, position_count, position_quantity, position_info, open_order_info (simulated account)',
  'execute_order (market, limit, stop_market, take_profit_market), cancel_order, close_positions, enable_script, add_log',
  'merge_symbols, concat_string, to_upper, to_lower, Math.*',
];

const UNAVAILABLE = [
  'm1, and any timeframe other than m5 for the heatmap and net position functions (m15 to d1 bars and indicators are built from the 5m bars)',
  'any symbol other than the local one, any exchange other than the local one',
  'open_interest, funding_rate, taker_buy_volume, taker_sell_volume',
  'order_book_ask_quantity, order_book_bid_quantity, order_book_max_price, order_book_min_price',
  'execute_mexc_order, and enable_script / set_symbols for another script',
  'dates outside the local history, or a look-back longer than the local history',
];

const n2 = (v: number | null) => (v == null ? '∞' : Number.isFinite(v) ? v.toFixed(2) : '-');
const usd = (v: number, digits = 0) => `${v < 0 ? '-' : ''}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: digits })}`;
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

function readStored<T>(key: string, fallback: T, parse: (raw: string) => T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw == null ? fallback : parse(raw);
  } catch {
    return fallback;
  }
}

function store(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: nothing is remembered */
  }
}

type LogFilter = 'all' | 'problems' | 'user';

interface OpenScripts {
  files: ScriptFile[];
  activeId: string;
}

const scriptFile = (name: string, text: string, saved = text): ScriptFile => ({ id: newScriptId(), name, text, saved });

/** The scripts that were open last time, or the example when there are none. */
function loadOpenScripts(): OpenScripts {
  const stored = readStored<OpenScripts | null>(SCRIPTS_STORAGE, null, (raw) => JSON.parse(raw) as OpenScripts);
  if (stored && Array.isArray(stored.files) && stored.files.length > 0) {
    return { files: stored.files, activeId: stored.files.some((f) => f.id === stored.activeId) ? stored.activeId : stored.files[0].id };
  }
  const old = readStored<string | null>(SCRIPT_STORAGE, null, (raw) => raw);
  const first = old != null && old.trim() !== '' && old !== SAMPLE_SCRIPT ? scriptFile('untitled.txt', old, '') : scriptFile('example.txt', SAMPLE_SCRIPT);
  return { files: [first], activeId: first.id };
}

/** A name no open script has yet: untitled.txt, untitled-2.txt, ... */
function untitledName(files: ScriptFile[]): string {
  for (let i = 1; ; i++) {
    const name = i === 1 ? 'untitled.txt' : `untitled-${i}.txt`;
    if (!files.some((f) => f.name === name)) return name;
  }
}

export function BacktestPanel(p: Props) {
  const [scripts, setScripts] = useState<OpenScripts>(loadOpenScripts);
  const [fileError, setFileError] = useState<string | null>(null);
  /** Files the browser can write back to, by script id. They do not survive a reload of the page. */
  const handles = useRef(new Map<string, FileSystemFileHandle>());
  const active = scripts.files.find((f) => f.id === scripts.activeId) ?? scripts.files[0];
  const script = active.text;
  const setScript = (text: string) => setScripts((s) => ({ ...s, files: s.files.map((f) => (f.id === s.activeId ? { ...f, text } : f)) }));
  const [settings, setSettings] = useState<BacktestSettings>(() =>
    readStored(SETTINGS_STORAGE, DEFAULT_SETTINGS, (raw) => ({ ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<BacktestSettings>) })),
  );
  const [logFilter, setLogFilter] = useState<LogFilter>('all');
  /** The script log is folded away until asked for. */
  const [showLogs, setShowLogs] = useState(false);
  const r = p.result;

  useEffect(() => store(SCRIPTS_STORAGE, JSON.stringify(scripts)), [scripts]);

  const fileAction = (action: () => Promise<void>) => {
    setFileError(null);
    action().catch((e: unknown) => setFileError(e instanceof Error ? e.message : String(e)));
  };

  // A file that is already open (same name) is read again into its tab instead of opening a second one.
  const openFiles = () =>
    fileAction(async () => {
      const opened = await openScriptFiles();
      if (opened.length === 0) return;
      let files = scripts.files;
      let activeId = scripts.activeId;
      for (const o of opened) {
        const existing = files.find((f) => f.name === o.name);
        const id = existing?.id ?? newScriptId();
        const file: ScriptFile = { id, name: o.name, text: o.text, saved: o.text };
        files = existing ? files.map((f) => (f.id === id ? file : f)) : [...files, file];
        if (o.handle) handles.current.set(id, o.handle);
        else handles.current.delete(id);
        activeId = id;
      }
      setScripts({ files, activeId });
    });

  const saveActive = () =>
    fileAction(async () => {
      const { id, name, text } = active;
      const result = await saveScriptFile(name, text, handles.current.get(id));
      if (!result.saved) return;
      if (result.handle) handles.current.set(id, result.handle);
      setScripts((s) => ({ ...s, files: s.files.map((f) => (f.id === id ? { ...f, name: result.name, saved: text } : f)) }));
    });

  const newScript = () =>
    setScripts((s) => {
      const file = scriptFile(untitledName(s.files), '', '');
      return { files: [...s.files, file], activeId: file.id };
    });

  // A script sent from the Scripts page: a tab that already holds exactly that text is selected, a tab with the
  // same name but other text is left alone and the script opens next to it under a free name.
  useEffect(() => {
    const req = p.openRequest;
    if (!req) return;
    setScripts((s) => {
      const same = s.files.find((f) => f.name === req.name && f.text === req.text);
      if (same) return { ...s, activeId: same.id };
      let name = req.name;
      for (let i = 2; s.files.some((f) => f.name === name); i++) name = req.name.replace(/(\.txt)?$/, `-${i}$1`);
      const file = scriptFile(name, req.text);
      // An empty untitled tab (a fresh page) is replaced rather than kept next to the opened script.
      const files = s.files.filter((f) => f.text.trim() !== '' || f.text !== f.saved);
      return { files: [...files, file], activeId: file.id };
    });
  }, [p.openRequest?.nonce]);

  const closeScript = (file: ScriptFile) => {
    if (file.text !== file.saved && file.text.trim() !== '' && !window.confirm(`${file.name} has changes that are not saved to a file. Close it anyway?`)) return;
    handles.current.delete(file.id);
    setScripts((s) => {
      const at = s.files.findIndex((f) => f.id === file.id);
      const files = s.files.filter((f) => f.id !== file.id);
      if (files.length === 0) {
        const empty = scriptFile('untitled.txt', '', '');
        return { files: [empty], activeId: empty.id };
      }
      return { files, activeId: s.activeId === file.id ? files[Math.min(at, files.length - 1)].id : s.activeId };
    });
  };
  useEffect(() => store(SETTINGS_STORAGE, JSON.stringify(settings)), [settings]);

  const equityOption = useMemo(() => (r && r.equity.length ? equityChart(r, p.tz) : null), [r, p.tz]);
  const logs = useMemo(() => {
    if (!r) return [];
    const kept = r.logs.filter((l) =>
      logFilter === 'all' ? true : logFilter === 'problems' ? l.level === 'ERROR' || l.level === 'WARNING' : l.log.startsWith('[user log]'),
    );
    return kept.slice(-MAX_LOG_ROWS);
  }, [r, logFilter]);
  /** Shown next to the folded log, so a run with problems is noticed without opening it. */
  const problemCount = useMemo(() => (r ? r.logs.filter((l) => l.level === 'ERROR' || l.level === 'WARNING').length : 0), [r]);

  // Keep the selected row visible inside the trade list's own scroll box. (scrollIntoView would also
  // scroll the page down to the list, away from the chart.)
  useEffect(() => {
    const row = document.querySelector<HTMLElement>('.bt-table tr.selected');
    const box = row?.closest<HTMLElement>('.bt-table-wrap');
    if (!row || !box) return;
    const rr = row.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    const headH = box.querySelector('thead')?.getBoundingClientRect().height ?? 0;
    if (rr.top < br.top + headH) box.scrollTop -= br.top + headH - rr.top;
    else if (rr.bottom > br.bottom) box.scrollTop += rr.bottom - br.bottom;
  }, [p.selectedTradeId]);

  const firstDay = p.days[0]?.date ?? '';
  const lastDay = p.days[p.days.length - 1]?.date ?? '';
  // Keep the period inside the local history: an empty date becomes the first / last local day (so the
  // whole history is the default) and a date outside it is moved to the nearest local day. Runs when the
  // local days arrive and when a date input loses focus, not on every keystroke of a typed date.
  const clampPeriod = () => {
    if (!firstDay || !lastDay) return;
    const clamp = (date: string, fallback: string) => (!date ? fallback : date < firstDay ? firstDay : date > lastDay ? lastDay : date);
    setSettings((s) => {
      const startDate = clamp(s.startDate, firstDay);
      const endDate = clamp(s.endDate, lastDay);
      return startDate === s.startDate && endDate === s.endDate ? s : { ...s, startDate, endDate };
    });
  };
  useEffect(clampPeriod, [firstDay, lastDay]);

  const set = <K extends keyof BacktestSettings>(key: K, value: BacktestSettings[K]) => setSettings((s) => ({ ...s, [key]: value }));
  const numberField = (key: 'startBalance' | 'leverage' | 'feePct' | 'slippagePct' | 'warmupBars' | 'maxErrorCount', label: string, step: number, title: string) => (
    <label className="field" title={title}>
      <span className="field-label">{label}</span>
      <input type="number" step={step} min={0} value={Number.isFinite(settings[key]) ? settings[key] : ''} onChange={(e) => set(key, e.target.value === '' ? NaN : Number(e.target.value))} />
    </label>
  );

  const progress = p.job && p.job.total > 0 ? Math.round((p.job.done / p.job.total) * 100) : 0;

  return (
    <section className="bt">
      <div className="bt-head">
        <div className="bt-head-left">
          <h2>Execution script · backtest</h2>
          <DocsLink />
        </div>
        <div className="bt-actions">
          {p.running ? <span className="muted">{p.job && p.job.total > 0 ? `${progress}% · ${p.job.done} of ${p.job.total} bars` : 'Loading local history…'}</span> : null}
          {r && !p.running ? <span className="muted">ran in {(r.elapsedMs / 1000).toFixed(1)} s</span> : null}
          {p.running ? (
            <button type="button" className="ghost" onClick={p.onCancel}>
              Cancel
            </button>
          ) : null}
          <button type="button" className="primary" onClick={() => p.onRun(script, settings)} disabled={p.running || script.trim() === ''}>
            {p.running ? 'Running…' : 'Run backtest'}
          </button>
          <RunLiveLink />
        </div>
      </div>

      <div className="bt-setup">
        <div className="bt-script">
          <div className="bt-files">
            <div className="bt-tabs" role="tablist" aria-label="Open scripts">
              {scripts.files.map((f) => (
                <div key={f.id} className={`bt-tab${f.id === active.id ? ' active' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={f.id === active.id}
                    className="bt-tab-name"
                    onClick={() => setScripts((s) => ({ ...s, activeId: f.id }))}
                    title={f.text !== f.saved ? `${f.name} (not saved to a file)` : f.name}
                  >
                    {f.name}
                    {f.text !== f.saved ? ' •' : ''}
                  </button>
                  <button type="button" className="bt-tab-close" onClick={() => closeScript(f)} aria-label={`Close ${f.name}`} title="Close">
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div className="bt-file-actions">
              <button type="button" className="ghost" onClick={newScript} title="Start an empty script">
                New
              </button>
              <button type="button" className="ghost" onClick={openFiles} title="Open script text files from this computer">
                Open…
              </button>
              <button
                type="button"
                className="ghost"
                onClick={saveActive}
                title={canWriteFiles() ? 'Save to the file this script was opened from, or choose a file (Ctrl+S)' : `Download as ${active.name} (Ctrl+S)`}
              >
                Save
              </button>
            </div>
          </div>
          <textarea
            value={script}
            onChange={(e) => setScript(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                saveActive();
              }
            }}
            spellCheck={false}
            aria-label={`Execution script ${active.name}`}
            placeholder="Paste an execution script, or open a script file"
          />
          {fileError ? <div className="error">{fileError}</div> : null}
          <div className="bt-script-foot">
            <span className="muted">The same script text the trading server runs. It is executed once per 5m bar of the local history.</span>
          </div>
        </div>

        <div className="bt-settings">
          <div className="bt-settings-grid">
            <label className="field" title="First day the script runs on (UTC). Empty: the first local day.">
              <span className="field-label">From</span>
              <input type="date" min={firstDay} max={lastDay} value={settings.startDate} onChange={(e) => set('startDate', e.target.value)} onBlur={clampPeriod} />
            </label>
            <label className="field" title="Last day the script runs on (UTC). Empty: the last local day.">
              <span className="field-label">To</span>
              <input type="date" min={firstDay} max={lastDay} value={settings.endDate} onChange={(e) => set('endDate', e.target.value)} onBlur={clampPeriod} />
            </label>
            {numberField('startBalance', 'Start balance (USDT)', 100, 'Futures wallet balance at the start')}
            {numberField('leverage', 'Leverage', 1, 'An order needs notional / leverage of free margin')}
            {numberField('feePct', 'Fee % per fill', 0.01, 'Percent of the notional charged on every fill')}
            {numberField('slippagePct', 'Slippage %', 0.01, 'Applied to market orders and triggered stops / take profits')}
            {numberField('warmupBars', 'Warm-up bars', 50, 'Bars of local history skipped before the first run, so indicators have data to look back on')}
            {numberField('maxErrorCount', 'Max script errors', 1, 'Script errors tolerated before the run stops, like maxErrorCount of a live script. Missing data always stops it.')}
          </div>
          <label className="bt-check" title="Some bars of the local history have no heatmap snapshot. Without this the run stops at the first one the script asks for.">
            <input type="checkbox" checked={settings.skipMissingSnapshots} onChange={(e) => set('skipMissingSnapshots', e.target.checked)} />
            <span>Skip the script on bars with a missing snapshot</span>
          </label>
          <div className="bt-settings-foot">
            <span className="muted">
              Local history: {firstDay && lastDay ? `${firstDay} to ${lastDay}` : 'none found'}
            </span>
            <button type="button" className="ghost" onClick={() => setSettings(DEFAULT_SETTINGS)}>
              Reset settings
            </button>
          </div>
          <details className="bt-ref">
            <summary>What a script can use in a backtest</summary>
            <div className="bt-ref-title">Available</div>
            <ul>
              {AVAILABLE.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <div className="bt-ref-title">Stops the run with an error</div>
            <ul>
              {UNAVAILABLE.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </details>
        </div>
      </div>

      {p.error ? <div className="error">{p.error}</div> : null}

      {r?.error ? (
        <div className="error bt-error">
          <strong>{r.error.missingData ? 'Data not in the local history' : 'Script error'}</strong>
          {r.error.ts != null ? (
            <>
              {' '}
              on the bar at{' '}
              <button type="button" className="link" onClick={() => p.onJumpTo(r.error?.ts as number)} title="Show this bar on the heatmap">
                {formatDateTime(r.error.ts, p.tz)}
              </button>
            </>
          ) : null}
          <div className="bt-error-message">{r.error.message}</div>
          {r.error.skippable ? <div className="muted">Tick “Skip the script on bars with a missing snapshot” to run past bars like this one.</div> : null}
          {r.summary.barsRun > 0 ? <div className="muted">The results below cover the {r.summary.barsRun} bars before the run stopped.</div> : null}
        </div>
      ) : null}

      {r && (r.summary.barsRun > 0 || r.trades.length > 0) ? (
        <>
          <div className="stats bt-stats">
            <Tile label="Trades" value={String(r.summary.trades)} sub={`${r.summary.wins} wins · ${r.summary.losses} losses`} />
            <Tile label="Win rate" value={pct(r.summary.winRate)} />
            <Tile label="Profit factor" value={n2(r.summary.profitFactor)} tone={r.summary.profitFactor == null || r.summary.profitFactor >= 1 ? 'up' : 'down'} />
            <Tile
              label="Net P&L"
              value={`${usd(r.summary.totalPnl, 2)} USDT`}
              sub={`${r.summary.returnPct.toFixed(2)}% on ${usd(r.settings.startBalance)} · buy & hold ${r.summary.buyHoldReturnPct.toFixed(1)}%`}
              tone={r.summary.totalPnl >= 0 ? 'up' : 'down'}
            />
            <Tile label="Fees" value={`${usd(r.summary.totalFees, 2)} USDT`} sub={`avg P&L per trade ${usd(r.summary.avgPnl, 2)}`} />
            <Tile label="Max drawdown" value={`${r.summary.maxDrawdownPct.toFixed(1)}%`} sub={`${usd(r.summary.maxDrawdownUsd)} USDT`} tone="down" />
            <Tile
              label="Bars run"
              value={r.summary.barsRun.toLocaleString('en-US')}
              sub={`${formatDateTime(r.summary.periodStart, p.tz).slice(0, 10)} to ${formatDateTime(r.summary.periodEnd, p.tz).slice(0, 10)}${
                r.summary.barsSkipped ? ` · ${r.summary.barsSkipped} skipped` : ''
              }`}
            />
            <Tile label="Avg hold" value={`${((r.summary.avgBarsHeld * 5) / 60).toFixed(1)} h`} sub={`${r.summary.commandsExecuted} commands · ${r.summary.scriptErrors} script errors`} />
          </div>

          <div className="bt-body">
            <div className="bt-left">
              <div className="bt-equity">
                <HeatmapChart option={equityOption} className="chart" />
              </div>
              <GroupTable title="By side" groups={r.summary.bySide} />
              <GroupTable title="By exit" groups={r.summary.byExit} />
            </div>

            <div className="bt-right">
              <div className="bt-table-wrap">
                <table className="bt-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>side</th>
                      <th>opened ({p.tz === 'utc' ? 'UTC' : 'local'})</th>
                      <th>closed</th>
                      <th>entry</th>
                      <th>exit</th>
                      <th>size</th>
                      <th>exit by</th>
                      <th>held</th>
                      <th>fees</th>
                      <th>return</th>
                      <th>P&L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.trades.map((t) => (
                      <tr
                        key={t.id}
                        className={`${t.id === p.selectedTradeId ? 'selected' : ''} ${t.pnl >= 0 ? 'win' : 'loss'}`}
                        onClick={() => p.onSelectTrade(t)}
                        title={`${t.fills.length} fills · balance after ${usd(t.balanceAfter, 2)} USDT`}
                      >
                        <td>{t.id}</td>
                        <td className={t.side === 'long' ? 'tone-up' : 'tone-down'}>{t.side}</td>
                        <td>{formatDateTime(t.entryTs, p.tz)}</td>
                        <td>{formatDateTime(t.exitTs, p.tz)}</td>
                        <td>{formatPrice(t.entryPrice)}</td>
                        <td>{formatPrice(t.exitPrice)}</td>
                        <td>{Number(t.qty.toFixed(6))}</td>
                        <td>{t.exitReason}</td>
                        <td>{((t.barsHeld * 5) / 60).toFixed(1)} h</td>
                        <td>{usd(t.fees, 2)}</td>
                        <td className={t.pnl >= 0 ? 'tone-up' : 'tone-down'}>{t.returnPct.toFixed(2)}%</td>
                        <td className={t.pnl >= 0 ? 'tone-up' : 'tone-down'}>{usd(t.pnl, 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {r.trades.length === 0 ? <div className="bt-empty">The script closed no trade in this period.</div> : null}
              </div>
            </div>
          </div>

          <div className="bt-logs">
            <div className="bt-logs-head">
              <h3>Script log</h3>
              <button
                type="button"
                className={`ghost bt-logs-toggle${showLogs ? ' active' : ''}`}
                onClick={() => setShowLogs((v) => !v)}
                aria-expanded={showLogs}
                aria-controls="bt-log-body"
              >
                {showLogs ? 'Hide' : 'Show'}
              </button>
              {!showLogs ? (
                <span className="muted">
                  {(r.logs.length + r.logsDropped).toLocaleString('en-US')} lines
                  {problemCount ? ` · ${problemCount.toLocaleString('en-US')} warnings & errors` : ''}
                </span>
              ) : null}
              {showLogs ? (
              <>
              <div className="seg">
                {(
                  [
                    ['all', 'all'],
                    ['problems', 'warnings & errors'],
                    ['user', 'add_log'],
                  ] as [LogFilter, string][]
                ).map(([key, label]) => (
                  <button key={key} type="button" className={logFilter === key ? 'active' : ''} onClick={() => setLogFilter(key)}>
                    {label}
                  </button>
                ))}
              </div>
              <span className="muted">
                {logs.length} of {r.logs.length + r.logsDropped} lines{r.logsDropped || r.logs.length > MAX_LOG_ROWS ? ' (newest kept)' : ''}
              </span>
              </>
              ) : null}
            </div>
            <div className="bt-table-wrap bt-log-wrap" id="bt-log-body" hidden={!showLogs}>
              <table className="bt-table bt-log-table">
                <tbody>
                  {logs.map((l, i) => (
                    <tr key={i} className={`log-${l.level.toLowerCase()}`} onClick={() => p.onJumpTo(l.ts)} title="Show this bar on the heatmap">
                      <td>{formatDateTime(l.ts, p.tz)}</td>
                      <td>{l.level}</td>
                      <td>{l.log}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {logs.length === 0 ? <div className="bt-empty">No log lines.</div> : null}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'up' | 'down' }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className={`tile-value${tone ? ` tone-${tone}` : ''}`}>{value}</div>
      {sub ? <div className="tile-sub">{sub}</div> : null}
    </div>
  );
}

function GroupTable({ title, groups }: { title: string; groups: Record<string, GroupStats> }) {
  const rows = Object.entries(groups);
  if (rows.length === 0) return null;
  return (
    <table className="bt-table bt-groups">
      <thead>
        <tr>
          <th>{title}</th>
          <th>n</th>
          <th>win</th>
          <th>P&L</th>
          <th>PF</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([k, g]) => (
          <tr key={k}>
            <td>{k}</td>
            <td>{g.trades}</td>
            <td>{pct(g.winRate)}</td>
            <td className={g.pnl >= 0 ? 'tone-up' : 'tone-down'}>{usd(g.pnl, 2)}</td>
            <td>{n2(g.profitFactor)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function equityChart(r: BacktestResult, tz: TimeZoneMode): EChartsOption {
  const start = r.settings.startBalance;
  return {
    backgroundColor: 'transparent',
    animation: false,
    grid: { left: 8, right: 56, top: 24, bottom: 24 },
    title: { text: 'Equity (USDT, marked to market)', left: 8, top: 2, textStyle: { color: UI.textMuted, fontSize: 11, fontWeight: 'normal' } },
    tooltip: {
      trigger: 'axis',
      backgroundColor: UI.tooltipBg,
      borderColor: UI.tooltipBorder,
      textStyle: { color: UI.text, fontSize: 12 },
      formatter: (params) => {
        const list = Array.isArray(params) ? params : [params];
        const [ts, eq] = list[0].value as [number, number];
        return `${formatDateTime(ts, tz)}<br/>equity ${eq.toFixed(2)} USDT (${(((eq - start) / start) * 100).toFixed(2)}%)`;
      },
    },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: UI.axis } },
      axisLabel: { color: UI.textMuted, fontSize: 10, formatter: (v: number) => formatDateTime(v, tz).slice(5, 10) },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      position: 'right',
      scale: true,
      axisLabel: { color: UI.textMuted, fontSize: 10 },
      splitLine: { lineStyle: { color: UI.grid } },
    },
    series: [
      {
        type: 'line',
        showSymbol: false,
        data: r.equity.map((e) => [e.ts, e.equity]),
        lineStyle: { width: 1.5, color: '#f0b90b' },
        areaStyle: { color: 'rgba(240,185,11,0.08)' },
        markLine: {
          silent: true,
          symbol: 'none',
          lineStyle: { color: UI.textMuted, type: 'dashed', width: 1 },
          label: { show: false },
          data: [{ yAxis: start }],
        },
      },
    ],
    color: [CANDLE_UP, CANDLE_DOWN],
  };
}
