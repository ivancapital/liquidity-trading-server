import type { Candle, HistorySource, LiqCell, NetPositions, Ohlc, PeriodHours, PeriodView, SpotFlow, WindowSlot } from '../../../shared/types.js';
import { loadBars, type SeriesBar } from '../backtest/market.js';
import { config } from '../config.js';
import { getColumnsBetween, getDayColumns, type SnapshotColumn } from './columnStore.js';
import { getBarRows } from './barStore.js';
import { listDates } from './files.js';
import { getSnapshot, getSummary } from './infoStore.js';
import { findTile } from './tiles.js';

interface Tiled {
  columns: (SnapshotColumn | null)[];
  tilesUsed: number;
  /** Shortest and longest snapshot used, in bars. */
  tileBars: [number, number] | null;
}

/**
 * 'snapshot' history for a period: consecutive snapshots read end to end, each with its own full length
 * (see tiles.ts), and each bar's column taken from the snapshot that covers it, i.e. that snapshot's own
 * backward view. Returns one column per bar time requested, or null when no snapshot covers the bar.
 */
function tiledColumns(barTimes: number[], endTs: number, sorted: SnapshotColumn[]): Tiled {
  const grids = new Map<number, { y: number[]; byBarsBack: Map<number, number[]> } | null>();
  let tileBars: [number, number] | null = null;
  const gridOf = (tile: SnapshotColumn) => {
    if (grids.has(tile.ts)) return grids.get(tile.ts) ?? null;
    const snap = tile.date ? getSnapshot(tile.date, tile.time) : undefined;
    if (!snap) {
      grids.set(tile.ts, null);
      return null;
    }
    const byBarsBack = new Map<number, number[]>();
    const y = snap.raw.y.map(Number);
    for (const [barsBack, yIdx, value] of snap.raw.liq) {
      const v = Number(value);
      if (!(v > 0) || yIdx < 0 || yIdx >= y.length) continue;
      let col = byBarsBack.get(barsBack);
      if (!col) {
        col = new Array<number>(y.length).fill(0);
        byBarsBack.set(barsBack, col);
      }
      col[yIdx] += v;
    }
    const grid = { y, byBarsBack };
    grids.set(tile.ts, grid);
    tileBars = tileBars ? [Math.min(tileBars[0], tile.len), Math.max(tileBars[1], tile.len)] : [tile.len, tile.len];
    return grid;
  };
  const columns = barTimes.map((t) => {
    const hit = findTile(sorted, endTs, t);
    const grid = hit ? gridOf(hit.tile) : null;
    if (!hit || !grid) return null;
    return { time: new Date(t).toISOString(), ts: t, len: hit.tile.len, y: grid.y, v: grid.byBarsBack.get(hit.barsBack) ?? new Array<number>(grid.y.length).fill(0), netLong: 0, netShort: 0, spotBuy: NaN, spotSell: NaN };
  });
  let tilesUsed = 0;
  for (const g of grids.values()) if (g) tilesUsed++;
  return { columns, tilesUsed, tileBars };
}

/** Bucket length per period: keeps every view at roughly 300–360 columns. */
export const BUCKET_MS: Record<PeriodHours, number> = {
  24: 5 * 60_000,
  48: 10 * 60_000,
  72: 15 * 60_000,
  168: 30 * 60_000,
  336: 60 * 60_000,
  720: 120 * 60_000,
};

const TARGET_ROWS = 160;

let seriesCache: SeriesBar[] | null = null;
let seriesKey = '';
function series(): { bars: SeriesBar[] } {
  // Rebuild when day files were added since the last call, or the newest day grew (the saver appends every bar).
  const dates = listDates();
  const last = dates[dates.length - 1];
  // Keyed on the stores' own view of the newest day, so the series never gets ahead of what it is built from.
  const key = `${dates.length}:${last ?? ''}:${last ? `${getBarRows(last).length}:${getDayColumns(last).length}` : ''}`;
  if (!seriesCache || seriesKey !== key) {
    seriesCache = loadBars();
    seriesKey = key;
  }
  return { bars: seriesCache };
}

/** Bucket grid of a period ending at `endTs`: the anchor bar is the last bar of the last bucket. */
export function periodGrid(endTs: number, hours: PeriodHours): { bucketMs: number; startTs: number; slots: WindowSlot[] } {
  const bucketMs = BUCKET_MS[hours];
  const buckets = Math.round((hours * 3_600_000) / bucketMs);
  const barMs = config.timeframe * 1000;
  const lastBucketStart = endTs + barMs - bucketMs;
  const startTs = lastBucketStart - (buckets - 1) * bucketMs;
  const slots: WindowSlot[] = [];
  for (let i = 0; i < buckets; i++) {
    const ts = startTs + i * bucketMs;
    slots.push({ time: new Date(ts).toISOString(), timestamp: ts });
  }
  return { bucketMs, startTs, slots };
}

/** Period ending at the given snapshot (date/time are the anchor bar). */
export function getPeriodView(date: string, time: string, hours: PeriodHours, history: HistorySource = 'asof'): PeriodView | undefined {
  const anchor = getSummary(date, time);
  if (!anchor) return undefined;
  const endTs = anchor.timestamp;
  const { bucketMs, startTs, slots } = periodGrid(endTs, hours);
  const buckets = slots.length;
  const barMs = config.timeframe * 1000;
  const bucketOf = (ts: number) => Math.floor((ts - startTs) / bucketMs);

  // 1. Representative column per bucket.
  //    as-of:    the newest column of the last snapshot inside the bucket (what was known then);
  //    snapshot: the bucket's last bar taken from the consecutive snapshot that covers it.
  const columns = getColumnsBetween(startTs, endTs);
  const rep = new Array<SnapshotColumn | null>(buckets).fill(null);
  let snapshotsUsed = columns.length;
  let tileBars: [number, number] | null = null;
  if (history === 'snapshot') {
    const barTimes = slots.map((slot) => Math.min(endTs, slot.timestamp + bucketMs - barMs));
    const tiled = tiledColumns(barTimes, endTs, columns);
    for (let b = 0; b < buckets; b++) rep[b] = tiled.columns[b];
    snapshotsUsed = tiled.tilesUsed;
    tileBars = tiled.tileBars;
  } else {
    for (const c of columns) {
      const b = bucketOf(c.ts);
      if (b >= 0 && b < buckets) rep[b] = c; // ascending order → last wins
    }
  }

  // 2. Common price grid.
  let lo = Infinity;
  let hi = -Infinity;
  const steps: number[] = [];
  for (const c of rep) {
    if (!c || c.y.length < 2) continue;
    if (c.y[0] < lo) lo = c.y[0];
    if (c.y[c.y.length - 1] > hi) hi = c.y[c.y.length - 1];
    steps.push(c.y[1] - c.y[0]);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return undefined;
  steps.sort((a, b) => a - b);
  const nativeStep = steps[Math.floor(steps.length / 2)] || 1;
  const binSize = Math.max(nativeStep, Math.ceil((hi - lo) / TARGET_ROWS / nativeStep) * nativeStep);
  const rows = Math.max(1, Math.ceil((hi - lo) / binSize) + 1);
  const priceLevels = Array.from({ length: rows }, (_, r) => Math.round((lo + (r + 0.5) * binSize) * 100) / 100);

  // 3. Cells: sum native levels into bins.
  const liq: LiqCell[] = [];
  let liqMax = 0;
  for (let x = 0; x < buckets; x++) {
    const c = rep[x];
    if (!c) continue;
    const acc = new Map<number, number>();
    for (let i = 0; i < c.y.length; i++) {
      const v = c.v[i];
      if (!(v > 0)) continue;
      const r = Math.min(rows - 1, Math.max(0, Math.floor((c.y[i] - lo) / binSize)));
      acc.set(r, (acc.get(r) ?? 0) + v);
    }
    for (const [r, v] of acc) {
      const rounded = Math.round(v * 10) / 10;
      liq.push([x, r, rounded]);
      if (rounded > liqMax) liqMax = rounded;
    }
  }

  // 4. Candles per bucket from the 5m series.
  const s = series();
  const candles = new Array<Candle | null>(buckets).fill(null);
  const netPositions = new Array<NetPositions | null>(buckets).fill(null);
  const netLongCum = new Array<Ohlc | null>(buckets).fill(null);
  const netShortCum = new Array<Ohlc | null>(buckets).fill(null);
  const spotFlow = new Array<SpotFlow | null>(buckets).fill(null);
  const spotCvdCum = new Array<Ohlc | null>(buckets).fill(null);

  // Net position changes and spot flow per bar come from the column cache (ascending by ts).
  const netByTs = new Map<number, [number, number]>();
  const spotByTs = new Map<number, [number, number]>();
  for (const c of columns) {
    netByTs.set(c.ts, [c.netLong, c.netShort]);
    if (Number.isFinite(c.spotBuy) && Number.isFinite(c.spotSell)) spotByTs.set(c.ts, [c.spotBuy, c.spotSell]);
  }

  let cumL = 0;
  let cumS = 0;
  let cumD = 0;
  let i0 = lowerBound(s.bars.map((b) => b.ts), startTs);
  for (let i = i0; i < s.bars.length && s.bars[i].ts <= endTs; i++) {
    const bar = s.bars[i];
    const b = bucketOf(bar.ts);
    if (b < 0 || b >= buckets) continue;
    const c = candles[b];
    if (!c) {
      candles[b] = { time: bar.time, timestamp: slots[b].timestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume, trades: bar.trades };
    } else {
      c.high = Math.max(c.high, bar.high);
      c.low = Math.min(c.low, bar.low);
      c.close = bar.close;
      c.volume += bar.volume;
      c.trades += bar.trades;
    }
    const net = netByTs.get(bar.ts);
    if (net) {
      const openL = cumL;
      const openS = cumS;
      cumL += net[0];
      cumS += net[1];
      const np = netPositions[b];
      netPositions[b] = np ? { netLong: np.netLong + net[0], netShort: np.netShort + net[1] } : { netLong: net[0], netShort: net[1] };
      netLongCum[b] = extend(netLongCum[b], openL, cumL);
      netShortCum[b] = extend(netShortCum[b], openS, cumS);
    }
    const spot = spotByTs.get(bar.ts);
    if (spot) {
      const openD = cumD;
      cumD += spot[0] - spot[1];
      const sf = spotFlow[b];
      spotFlow[b] = sf ? { buy: sf.buy + spot[0], sell: sf.sell + spot[1] } : { buy: spot[0], sell: spot[1] };
      spotCvdCum[b] = extend(spotCvdCum[b], openD, cumD);
    }
  }
  void i0;

  return {
    exchange: config.exchange,
    symbol: config.symbol,
    hours,
    bucketMs,
    startTs,
    endTs,
    slots,
    priceLevels,
    binSize,
    liq,
    liqMax,
    candles,
    netLongCum,
    netShortCum,
    netPositions,
    spotFlow,
    spotCvdCum,
    snapshotsUsed,
    tileBars,
    history,
    date,
    time,
    timestamp: endTs,
  };
}

/** Grow an OHLC bucket of a cumulative series with one more step from `open` to `close`. */
function extend(cur: Ohlc | null, open: number, close: number): Ohlc {
  if (!cur) return [open, Math.max(open, close), Math.min(open, close), close];
  return [cur[0], Math.max(cur[1], close), Math.min(cur[2], close), close];
}

function lowerBound(arr: number[], x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
