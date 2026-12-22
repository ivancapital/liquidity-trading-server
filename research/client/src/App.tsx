import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BacktestJob, BacktestResult, BacktestSettings, Trade } from '../../shared/backtest';
import type { BookHeatmap, DaySummary, HistorySource, PeriodView, SnapshotView, WindowSlot } from '../../shared/types';
import { api } from './api';
import { buildOption, chartMinHeight, DEFAULT_BOOK_RANGE, lowerPanes, lowerPanesTotal, PRICE_RANGES, type ChartSettings } from './chart/buildOption';
import { bookMatches, DEFAULT_PERIOD, fromPeriod, PERIOD_OPTIONS, type PeriodKey } from './chart/data';
import { COLOR_SCHEMES } from './chart/colors';
import { BacktestPanel } from './components/BacktestPanel';
import { DataSelector } from './components/DataSelector';
import { HeatmapChart } from './components/HeatmapChart';
import { Footer } from './components/Footer';
import { NavBar, SITE_TITLE } from './components/NavBar';
import { ScriptsPage } from './components/ScriptsPage';
import { navigate, useRoute } from './router';
import { StatBar } from './components/StatBar';
import { TradeStrip, type TradeView } from './components/TradeStrip';
import { tzLabel, type TimeZoneMode } from './format';

const BAR_MS = 5 * 60_000;
/** Bars kept visible after a trade's last exit when framing the whole trade. */
const TRADE_PAD_BARS = 2;

interface Selection {
  date: string;
  time: string;
}

const PLAY_INTERVAL_MS = 650;
/** How often a running backtest is polled for progress. */
const JOB_POLL_MS = 500;

function readHash(): Partial<Selection> & { period?: PeriodKey; history?: HistorySource } {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const p = params.get('p');
  const period = PERIOD_OPTIONS.find((o) => String(o.key) === p)?.key;
  const history: HistorySource | undefined = params.get('h') === 'asof' ? 'asof' : undefined;
  return { date: params.get('d') ?? undefined, time: params.get('t') ?? undefined, period, history };
}

/**
 * `latest`: the selection is the newest snapshot there is. It is then left out of the URL, so a
 * reload opens on whatever is newest by then instead of the snapshot that was newest before.
 */
function writeHash(sel: Selection, period: PeriodKey, history: HistorySource, latest: boolean) {
  const params = new URLSearchParams(latest ? { p: String(period) } : { d: sel.date, t: sel.time, p: String(period) });
  if (history === 'asof') params.set('h', 'asof');
  const next = `#${params.toString()}`;
  if (window.location.hash !== next) window.history.replaceState(null, '', next);
}

export function App() {
  const [meta, setMeta] = useState<{ exchange: string; symbol: string; timeframe: number } | null>(null);
  const [days, setDays] = useState<DaySummary[]>([]);
  const [sel, setSel] = useState<Selection | null>(null);
  const [times, setTimes] = useState<WindowSlot[]>([]);
  /** The selected snapshot on its own: the stat tiles and the previous / next snapshot. */
  const [view, setView] = useState<SnapshotView | null>(null);
  const [period, setPeriod] = useState<PeriodKey>(() => readHash().period ?? DEFAULT_PERIOD);
  /** Consecutive snapshots, each over its full length, or one column per bar as it was known then. */
  const [history, setHistory] = useState<HistorySource>(() => readHash().history ?? 'snapshot');
  const [periodView, setPeriodView] = useState<PeriodView | null>(null);
  const [periodLoading, setPeriodLoading] = useState(false);
  const [book, setBook] = useState<BookHeatmap | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [settings, setSettings] = useState<ChartSettings>({
    colorScheme: 1,
    threshold: 0.85,
    tz: 'utc',
    showNetPositions: true,
    showOrderBook: false,
    bookRange: DEFAULT_BOOK_RANGE,
    priceRange: 'full',
  });

  const timesCache = useRef(new Map<string, WindowSlot[]>());

  const onApiError = useCallback((e: Error, report: (message: string) => void = setError) => {
    if (e.name === 'AbortError') return;
    report(e.message);
  }, []);

  const route = useRoute();
  useEffect(() => {
    const label = route.page === 'chart' ? 'Chart' : route.page === 'backtest' ? 'BackTest' : 'Scripts';
    document.title = `${label} · ${SITE_TITLE}`;
  }, [route.page]);

  // Backtest state. The BackTest page runs it; the Chart page shows its trades.
  const [showTrades, setShowTrades] = useState(true);
  /** A script the Scripts page asked the BackTest page to open. */
  const [openRequest, setOpenRequest] = useState<{ name: string; text: string; nonce: number } | null>(null);
  /** The chart under the BackTest panel; a picked trade or log line scrolls it into view. */
  const backtestChartRef = useRef<HTMLElement>(null);
  const showBacktestChart = useCallback(() => {
    backtestChartRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);
  const [backtest, setBacktest] = useState<BacktestResult | null>(null);
  const [backtestJob, setBacktestJob] = useState<BacktestJob | null>(null);
  const [backtestError, setBacktestError] = useState<string | null>(null);
  const [selectedTrade, setSelectedTrade] = useState<Trade | null>(null);
  const [tradeView, setTradeView] = useState<TradeView | null>(null);
  /** When following a trade, auto-play stops once the window reaches this bar time. */
  const followStopTs = useRef<number | null>(null);
  const backtestRunning = backtestJob?.status === 'running';

  const runBacktest = useCallback(
    (script: string, settings: BacktestSettings) => {
      setBacktestError(null);
      api
        .startBacktest({ script, settings })
        .then(setBacktestJob)
        .catch((e: Error) => onApiError(e, setBacktestError));
    },
    [onApiError],
  );

  const cancelBacktest = useCallback(() => {
    if (backtestJob) api.cancelBacktest(backtestJob.id).then(setBacktestJob).catch((e: Error) => onApiError(e, setBacktestError));
  }, [backtestJob, onApiError]);

  // Poll the running job; its result replaces the previous one when it finishes.
  useEffect(() => {
    if (!backtestJob || backtestJob.status !== 'running') return;
    const id = window.setTimeout(() => {
      api
        .backtestJob(backtestJob.id)
        .then((job) => {
          setBacktestJob(job);
          if (job.status === 'done' && job.result) {
            setBacktest(job.result);
            setSelectedTrade(null);
            setTradeView(null);
          } else if (job.status === 'failed') {
            setBacktestError(job.error ?? 'the backtest failed');
          }
        })
        .catch((e: Error) => {
          setBacktestJob(null);
          onApiError(e, setBacktestError);
        });
    }, JOB_POLL_MS);
    return () => window.clearTimeout(id);
  }, [backtestJob, onApiError]);

  /** Move the heatmap so that a moment (UTC ms) sits in the middle of the window. */
  const jumpToTs = useCallback(
    (ts: number, windowPeriod: PeriodKey = period) => {
      setPlaying(false);
      followStopTs.current = null;
      // The chart ends at the anchor bar, so the point of interest sits in the middle when the anchor is
      // half a window later (the server clamps to the last available snapshot near the end of the data).
      const windowMs = windowPeriod * 3_600_000;
      const half = Math.floor(windowMs / 2 / BAR_MS) * BAR_MS;
      api
        .locate(ts + half)
        .then((hit) => setSel({ date: hit.date, time: hit.time }))
        .catch((e: Error) => onApiError(e));
    },
    [period, onApiError],
  );

  /** Select a trade and move the heatmap to one of its key moments. */
  const jumpToTrade = useCallback(
    (t: Trade, view: TradeView = 'trade') => {
      setSelectedTrade(t);
      setTradeView(view);
      setPlaying(false);
      followStopTs.current = null;
      let nextPeriod: PeriodKey = period;
      let center: number;
      if (view === 'trade') {
        // Frame open and close together around the trade's midpoint. A trade longer than the current
        // period switches to the shortest period that covers it.
        const spanBars = Math.round((t.exitTs - t.entryTs) / BAR_MS);
        const spanHours = ((spanBars + 2 * TRADE_PAD_BARS) * BAR_MS) / 3_600_000;
        if (spanHours > period) {
          const hours = PERIOD_OPTIONS.map((o) => o.key);
          nextPeriod = hours.find((h) => h >= spanHours) ?? hours[hours.length - 1];
          setPeriod(nextPeriod);
        }
        center = (t.entryTs + t.exitTs) / 2;
      } else {
        center = view === 'entry' ? t.entryTs : t.exitTs;
      }
      jumpToTs(center, nextPeriod);
    },
    [period, jumpToTs],
  );

  // A finished backtest opens on its first trade. Only a new result triggers it (`backtest` is replaced when a
  // job finishes), not a later change of period, which is why jumpToTrade is left out of the dependencies.
  useEffect(() => {
    const first = backtest?.trades[0];
    if (first) jumpToTrade(first, 'trade');
  }, [backtest]);

  const stepTrade = useCallback(
    (delta: number) => {
      if (!backtest || !backtest.trades.length) return;
      const list = backtest.trades;
      const idx = selectedTrade ? list.findIndex((t) => t.id === selectedTrade.id) : -1;
      const next = list[idx < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(list.length - 1, Math.max(0, idx + delta))];
      if (next) jumpToTrade(next, 'trade');
    },
    [backtest, selectedTrade, jumpToTrade],
  );

  /** Replay the selected trade: start at its signal snapshot and auto-step until the exit bar. */
  const toggleFollow = useCallback(() => {
    if (!selectedTrade) return;
    if (playing && followStopTs.current != null) {
      setPlaying(false);
      followStopTs.current = null;
      return;
    }
    followStopTs.current = selectedTrade.exitTs;
    setTradeView(null);
    api
      .locate(selectedTrade.entryTs)
      .then((hit) => {
        setSel({ date: hit.date, time: hit.time });
        setPlaying(true);
      })
      .catch((e: Error) => onApiError(e));
  }, [selectedTrade, playing, onApiError]);

  // 1. Day list, then initial selection (URL hash or the newest snapshot).
  useEffect(() => {
    const ac = new AbortController();
    api
      .days(ac.signal)
      .then((res) => {
        setMeta({ exchange: res.exchange, symbol: res.symbol, timeframe: res.timeframe });
        setDays(res.days);
        if (res.days.length === 0) {
          setError('No snapshot files found under quotes/.');
          return;
        }
        const h = readHash();
        const day = res.days.find((d) => d.date === h.date) ?? res.days[res.days.length - 1];
        setSel({ date: day.date, time: h.date === day.date && h.time ? h.time : day.lastTime });
      })
      .catch((e: Error) => onApiError(e));
    return () => ac.abort();
  }, [onApiError]);

  // 2. Snapshot times for the selected day.
  useEffect(() => {
    if (!sel) return;
    const cached = timesCache.current.get(sel.date);
    // A selected time the cached list does not have was saved after the list was loaded: load it again.
    if (cached?.some((t) => t.time === sel.time)) {
      setTimes(cached);
      return;
    }
    const ac = new AbortController();
    api
      .snapshotTimes(sel.date, ac.signal)
      .then((res) => {
        timesCache.current.set(sel.date, res.times);
        setTimes(res.times);
      })
      .catch((e: Error) => onApiError(e));
    return () => ac.abort();
  }, [sel?.date, sel?.time, onApiError]);

  // 3. The selected snapshot itself (stat tiles, previous / next).
  useEffect(() => {
    if (!sel) return;
    const ac = new AbortController();
    setLoading(true);
    api
      .snapshot(sel.date, sel.time, 'snapshot', ac.signal)
      .then((v) => {
        setView(v);
        setError(null);
      })
      .catch((e: Error) => {
        if (e.name !== 'AbortError') setPlaying(false);
        onApiError(e);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [sel?.date, sel?.time]);

  // 4. The chart: the period ending at the selected snapshot.
  useEffect(() => {
    if (!sel) {
      setPeriodView(null);
      setPeriodLoading(false);
      return;
    }
    const ac = new AbortController();
    setPeriodLoading(true);
    api
      .period(sel.date, sel.time, period, history, ac.signal)
      .then((pv) => {
        setPeriodView(pv);
        setError(null);
      })
      .catch((e: Error) => onApiError(e))
      .finally(() => {
        if (!ac.signal.aborted) setPeriodLoading(false);
      });
    return () => ac.abort();
  }, [sel?.date, sel?.time, period, history]);

  // 5. Order-book heatmap for the current view, fetched only while its pane is shown.
  useEffect(() => {
    if (!sel || !settings.showOrderBook) {
      setBook(null);
      return;
    }
    const ac = new AbortController();
    api
      .book(sel.date, sel.time, period, ac.signal)
      .then((b) => setBook(b))
      .catch((e: Error) => onApiError(e));
    return () => ac.abort();
  }, [sel?.date, sel?.time, period, settings.showOrderBook]);

  // Keep the URL in step with every view choice. The newest snapshot (nothing after it) is not pinned.
  const atLatest = !!sel && !!view && view.date === sel.date && view.time === sel.time && !view.next;
  useEffect(() => {
    if (sel) writeHash(sel, period, history, atLatest);
  }, [sel, period, history, atLatest]);

  const goPrev = useCallback(() => {
    if (view?.prev) setSel({ date: view.prev.date, time: view.prev.time });
  }, [view?.prev]);

  const goNext = useCallback(() => {
    if (view?.next) setSel({ date: view.next.date, time: view.next.time });
    else setPlaying(false);
  }, [view?.next]);

  const goFirst = useCallback(() => {
    if (sel && times.length) setSel({ date: sel.date, time: times[0].time });
  }, [sel, times]);

  const goLast = useCallback(() => {
    if (sel && times.length) setSel({ date: sel.date, time: times[times.length - 1].time });
  }, [sel, times]);

  // Auto-advance (plain play, or following a trade until its exit bar).
  useEffect(() => {
    if (!playing) return;
    if (!view?.next || (followStopTs.current != null && view.timestamp >= followStopTs.current)) {
      setPlaying(false);
      followStopTs.current = null;
      return;
    }
    if (loading) return;
    const id = window.setTimeout(goNext, PLAY_INTERVAL_MS);
    return () => window.clearTimeout(id);
  }, [playing, loading, view?.next, goNext]);

  // Keyboard navigation of the chart, on the Chart and BackTest pages (ignored while typing in a control).
  useEffect(() => {
    if (route.page === 'scripts') return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      } else if (e.key === 'Home') {
        e.preventDefault();
        goFirst();
      } else if (e.key === 'End') {
        e.preventDefault();
        goLast();
      } else if (e.key === ' ') {
        e.preventDefault();
        setPlaying((p) => !p);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [route.page, goPrev, goNext, goFirst, goLast]);

  const chartData = useMemo(() => {
    // Only show a period view that belongs to the current selection; otherwise wait.
    if (!periodView || !sel || periodView.date !== sel.date || periodView.time !== sel.time) return null;
    const data = fromPeriod(periodView);
    // Attach the order-book heatmap only when it was built for exactly this view.
    return bookMatches(data, book, sel.date, sel.time, period) ? { ...data, book } : data;
  }, [period, periodView, sel, book]);

  /** Backtest trades are drawn on the chart under the BackTest panel only, never on the Chart page. */
  const tradesShown = showTrades && route.page === 'backtest';

  const option = useMemo(
    () =>
      chartData
        ? buildOption(chartData, settings, tradesShown ? selectedTrade : null, tradesShown && backtest ? backtest.trades : [])
        : null,
    [chartData, settings, selectedTrade, tradesShown, backtest],
  );

  // The dragged colour range is kept as fractions of the window's largest bin, so it survives a change of view.
  const onBookRange = useCallback(
    (range: [number, number]) => {
      const max = chartData?.book?.max;
      if (!max || !(max > 0)) return;
      const lo = Math.max(0, Math.min(1, range[0] / max));
      const hi = Math.max(0, Math.min(1, range[1] / max));
      setSettings((s) => (s.bookRange[0] === lo && s.bookRange[1] === hi ? s : { ...s, bookRange: [lo, hi] }));
    },
    [chartData?.book?.max],
  );

  const onSelectDate = (date: string) => {
    const day = days.find((d) => d.date === date);
    if (day) setSel({ date, time: day.lastTime });
  };

  const tzOptions: TimeZoneMode[] = ['utc', 'local'];

  // The chart and its snapshot controls are shown on the Chart page and under the BackTest panel, with one shared
  // state. Only the visible page renders them, so there is never a second (hidden) chart to redraw.
  const dataSelector = (
    <DataSelector
      period={period}
      onSelectPeriod={setPeriod}
      history={history}
      onSelectHistory={setHistory}
      days={days}
      date={sel?.date ?? null}
      times={times}
      time={sel?.time ?? null}
      tz={settings.tz}
      loading={loading}
      playing={playing}
      hasPrev={!!view?.prev}
      hasNext={!!view?.next}
      onSelectDate={onSelectDate}
      onSelectTime={(time) => sel && setSel({ date: sel.date, time })}
      onPrev={goPrev}
      onNext={goNext}
      onTogglePlay={() => setPlaying((p) => !p)}
      onFirst={goFirst}
      onLast={goLast}
    />
  );

  const tradeStrip = selectedTrade ? (
    <TradeStrip
      trade={selectedTrade}
      tz={settings.tz}
      view={tradeView}
      onView={(v) => jumpToTrade(selectedTrade, v)}
      onPrev={() => stepTrade(-1)}
      onNext={() => stepTrade(1)}
      onClear={() => {
        setSelectedTrade(null);
        setTradeView(null);
      }}
      following={playing && followStopTs.current != null}
      onToggleFollow={toggleFollow}
    />
  ) : null;

  const chartBox = (
    <div className="chart-wrap" style={{ minHeight: chartMinHeight(lowerPanesTotal(lowerPanes(settings, chartData))) }}>
      <HeatmapChart option={option} className="chart" onBookRange={onBookRange} />
      {!chartData && !error ? <div className="overlay">{periodLoading ? 'Building period view…' : 'Loading…'}</div> : null}
      {chartData && periodView ? (
        <div className="chart-note">
          {PERIOD_OPTIONS.find((o) => o.key === period)?.label} · {periodView.slots.length} buckets of {periodView.bucketMs / 60_000} min ·{' '}
          {periodView.history === 'snapshot'
            ? `${periodView.snapshotsUsed} consecutive snapshots end to end · each shows its own full history (${tileBarsLabel(periodView.tileBars)})`
            : `${periodView.snapshotsUsed} snapshots · each column shows the heatmap as it stood at the end of its bucket`}
        </div>
      ) : null}
    </div>
  );

  /** Market, colour, threshold, price range, time zone and pane switches of the chart, on both pages. */
  const chartToolbar = (
    <header className="topbar">
      <div className="brand">
        <h1>Liquidation Heatmap</h1>
        {/* Only one market is recorded locally, so each list holds just its value and is locked. */}
        <div className="market-picks">
          <MarketSelect label="Symbol" value={meta?.symbol} />
          <MarketSelect label="Exchange" value={meta ? meta.exchange.charAt(0).toUpperCase() + meta.exchange.slice(1) : undefined} />
          <MarketSelect label="Timeframe" value={meta ? `${meta.timeframe / 60}m` : undefined} />
        </div>
      </div>
      <div className="controls">
        <div className="control">
          <span>Colour</span>
          <div className="swatches">
            {COLOR_SCHEMES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`swatch swatch-${c.id}${settings.colorScheme === c.id ? ' active' : ''}`}
                title={c.name}
                aria-label={c.name}
                onClick={() => setSettings((s) => ({ ...s, colorScheme: c.id }))}
              />
            ))}
          </div>
        </div>
        <label className="control">
          <span>Threshold {settings.threshold.toFixed(2)}</span>
          <input
            type="range"
            min={0.1}
            max={1}
            step={0.05}
            value={settings.threshold}
            onChange={(e) => setSettings((s) => ({ ...s, threshold: Number(e.target.value) }))}
            style={{ width: 110, accentColor: '#f0b90b' }}
            title="Fraction of the window's largest cell that saturates the colour scale"
          />
        </label>
        <div className="control">
          <span>Price range</span>
          <div className="seg">
            {PRICE_RANGES.map((r) => (
              <button
                key={String(r)}
                type="button"
                className={settings.priceRange === r ? 'active' : ''}
                onClick={() => setSettings((s) => ({ ...s, priceRange: r }))}
                title={r === 'full' ? 'All heatmap levels' : `±${r}% around the last close`}
              >
                {r === 'full' ? 'Full' : `±${r}%`}
              </button>
            ))}
          </div>
        </div>
        <div className="control">
          <span>Time</span>
          <div className="seg">
            {tzOptions.map((tz) => (
              <button
                key={tz}
                type="button"
                className={settings.tz === tz ? 'active' : ''}
                onClick={() => setSettings((s) => ({ ...s, tz }))}
              >
                {tzLabel(tz)}
              </button>
            ))}
          </div>
        </div>
        <div className="control">
          <span>Net positions</span>
          <div className="seg">
            <button
              type="button"
              className={settings.showNetPositions ? 'active' : ''}
              onClick={() => setSettings((s) => ({ ...s, showNetPositions: true }))}
            >
              Show
            </button>
            <button
              type="button"
              className={!settings.showNetPositions ? 'active' : ''}
              onClick={() => setSettings((s) => ({ ...s, showNetPositions: false }))}
            >
              Hide
            </button>
          </div>
        </div>
        <div className="control" title="Order-book liquidity heatmap: resting bid + ask size per price bin, one book column per bar (±5000 USD around the close)">
          <span>Order book</span>
          <div className="seg">
            <button type="button" className={settings.showOrderBook ? 'active' : ''} onClick={() => setSettings((s) => ({ ...s, showOrderBook: true }))}>
              Show
            </button>
            <button type="button" className={!settings.showOrderBook ? 'active' : ''} onClick={() => setSettings((s) => ({ ...s, showOrderBook: false }))}>
              Hide
            </button>
          </div>
        </div>
      </div>
    </header>
  );

  return (
    <div className="app">
      <NavBar page={route.page} running={backtestRunning} />

      <main className="page-chart" hidden={route.page !== 'chart'}>
      {chartToolbar}

      {route.page === 'chart' ? (
        <>
          {dataSelector}
          {error ? <div className="error">{error}</div> : null}
          <StatBar view={view} tz={settings.tz} />
          {chartBox}
        </>
      ) : null}

      <section className="chart-info" aria-label="About the chart">
        <div className="chart-info-block">
          <h2>About this data</h2>
          <p>
            Each snapshot is the{' '}
            <a href="https://www.coinglass.com" target="_blank" rel="noopener noreferrer">
              Coinglass
            </a>{' '}
            liquidation heatmap as captured one minute after the bar closed. The chart ends at the selected snapshot.
          </p>
          <p>
            CSV timestamps are saver-local (UTC{view ? formatOffset(view.sourceOffsetMinutes) : '+02:00'}); the chart converts them
            to {tzLabel(settings.tz)}.
          </p>
        </div>
        <div className="chart-info-block">
          <h2>Navigation</h2>
          <ul className="chart-keys">
            <li>
              <span className="kbd">←</span> <span className="kbd">→</span> previous / next snapshot
            </li>
            <li>
              <span className="kbd">Home</span> <span className="kbd">End</span> first / last snapshot of the day
            </li>
            <li>
              <span className="kbd">Space</span> auto-play
            </li>
          </ul>
        </div>
      </section>
      </main>

      {/* Kept mounted while hidden: its open scripts, file handles and log filter survive a visit to another page. */}
      <main className="page page-backtest" hidden={route.page !== 'backtest'}>
        <BacktestPanel
          days={days}
          job={backtestJob}
          result={backtest}
          running={backtestRunning}
          error={backtestError}
          tz={settings.tz}
          selectedTradeId={selectedTrade?.id ?? null}
          onSelectTrade={(t) => {
            jumpToTrade(t, 'trade');
            showBacktestChart();
          }}
          onRun={runBacktest}
          onCancel={cancelBacktest}
          onJumpTo={(ts) => {
            jumpToTs(ts);
            showBacktestChart();
          }}
          openRequest={openRequest}
        />

        <section className="bt-chart" ref={backtestChartRef} aria-label="Chart">
          <div className="bt-chart-head">
            <h2>Chart</h2>
            <span className="muted">
              {backtest ? 'Click a trade or a log line above to show it here.' : 'Run a backtest to show its trades on the chart.'}
            </span>
            {backtest ? (
              <div className="control">
                <span>Trades on chart</span>
                <div className="seg">
                  <button type="button" className={showTrades ? 'active' : ''} onClick={() => setShowTrades(true)}>
                    Show
                  </button>
                  <button type="button" className={!showTrades ? 'active' : ''} onClick={() => setShowTrades(false)}>
                    Hide
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          {route.page === 'backtest' ? (
            <>
              {chartToolbar}
              {dataSelector}
              {error ? <div className="error">{error}</div> : null}
              {tradeStrip}
              {chartBox}
            </>
          ) : null}
        </section>
      </main>

      {route.page === 'scripts' ? (
        <ScriptsPage
          tab={route.scriptsTab}
          onApiError={onApiError}
          onOpenInBacktest={(name, text) => {
            setOpenRequest({ name, text, nonce: Date.now() });
            navigate('/backtest');
          }}
        />
      ) : null}

      <Footer />
    </div>
  );
}

/** A market choice (symbol, exchange, timeframe) that only offers the locally recorded value, locked. */
function MarketSelect({ label, value }: { label: string; value: string | undefined }) {
  const shown = value ?? '…';
  return (
    <label className="market-pick" title={value ? `Only ${value} is recorded in the local history` : undefined}>
      <span className="field-label">{label}</span>
      <select value={shown} disabled aria-label={label}>
        <option value={shown}>{shown}</option>
      </select>
    </label>
  );
}

/** "30 bars" or "30 to 150 bars": the lengths of the snapshots a period was built from. */
function tileBarsLabel(bars: [number, number] | null): string {
  if (!bars) return 'no snapshots';
  return bars[0] === bars[1] ? `${bars[0]} bars` : `${bars[0]} to ${bars[1]} bars`;
}

function formatOffset(min: number): string {
  const sign = min >= 0 ? '+' : '-';
  const abs = Math.abs(min);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
