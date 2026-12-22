import type {
  Candle,
  DaySummary,
  HistorySource,
  LiqCell,
  NetPositions,
  OrderBookLevel,
  SnapshotTimesResponse,
  SnapshotView,
  SpotFlow,
  WindowSlot,
} from '../../../shared/types.js';
import { config } from '../config.js';
import { getBarAt } from './barStore.js';
import { listDates } from './files.js';
import { getDayIndex, getSnapshot, getSummary, windowLength, type InfoSnapshot } from './infoStore.js';
import { getColumnsBetween, getDayColumnMap } from './columnStore.js';
import { naiveToUtc, utcDateOf, utcToNaive } from './time.js';

const barMs = () => config.timeframe * 1000;

export function listDays(): DaySummary[] {
  return listDates()
    .map((date) => {
      const idx = getDayIndex(date);
      return {
        date,
        snapshotCount: idx.times.length,
        firstTime: idx.times[0] ?? '',
        lastTime: idx.times[idx.times.length - 1] ?? '',
      };
    })
    .filter((d) => d.snapshotCount > 0);
}

export function listSnapshotTimes(date: string): SnapshotTimesResponse {
  const idx = getDayIndex(date);
  const times: WindowSlot[] = idx.times.map((time) => {
    const s = getSummary(date, time);
    return { time, timestamp: s?.timestamp ?? naiveToUtc(time, config.defaultSourceOffsetMinutes) };
  });
  return { date, times };
}

/**
 * Resolve the snapshot that is `steps` snapshots away from `snap`, crossing
 * file-day boundaries when needed. Returns null when no such snapshot exists.
 */
export function neighbour(snap: InfoSnapshot, steps: number): { date: string; time: string } | null {
  const idx = getDayIndex(snap.date);
  const pos = idx.times.indexOf(snap.time);
  if (pos < 0) return null;
  const target = pos + steps;
  if (target >= 0 && target < idx.times.length) return { date: snap.date, time: idx.times[target] };

  // Walk into the adjacent day(s).
  const dates = listDates();
  let di = dates.indexOf(snap.date);
  let remaining = target < 0 ? target : target - (idx.times.length - 1);
  while (remaining !== 0) {
    di += remaining < 0 ? -1 : 1;
    if (di < 0 || di >= dates.length) return null;
    const times = getDayIndex(dates[di]).times;
    if (times.length === 0) continue;
    if (remaining < 0) {
      const p = times.length + remaining; // remaining is negative
      if (p >= 0) return { date: dates[di], time: times[p] };
      remaining = p;
    } else {
      const p = remaining - 1;
      if (p < times.length) return { date: dates[di], time: times[p] };
      remaining = p - (times.length - 1);
    }
  }
  return null;
}

/**
 * Find the snapshot whose bar time equals (or is the latest before) a UTC timestamp.
 * Used by the UI to jump to a trade's entry / exit bar.
 */
/** Bar time of the first and last snapshot in the data set (cached per day list). */
let boundsCache: { key: string; firstTs: number; lastTs: number } | null = null;
function dataBounds(dates: string[]): { firstTs: number; lastTs: number } | null {
  const firstIdx = getDayIndex(dates[0]);
  const lastIdx = getDayIndex(dates[dates.length - 1]);
  // The newest day grows while the saver runs, so its snapshot count is part of the key.
  const key = `${dates[0]}..${dates[dates.length - 1]}:${lastIdx.times.length}`;
  if (boundsCache && boundsCache.key === key) return boundsCache;
  const firstTime = firstIdx.times[0];
  const lastTime = lastIdx.times[lastIdx.times.length - 1];
  if (!firstTime || !lastTime) return null;
  const first = getSummary(dates[0], firstTime);
  const last = getSummary(dates[dates.length - 1], lastTime);
  if (!first || !last) return null;
  boundsCache = { key, firstTs: first.timestamp, lastTs: last.timestamp };
  return boundsCache;
}

/** Snapshot whose bar time is `ts` (or the nearest earlier one); times outside the data set clamp to its ends. */
export function locateSnapshot(ts: number): { date: string; time: string; timestamp: number } | null {
  const dates = listDates();
  if (!dates.length) return null;
  const barMsValue = barMs();
  let target = Math.floor(ts / barMsValue) * barMsValue;
  const bounds = dataBounds(dates);
  if (bounds) target = Math.min(bounds.lastTs, Math.max(bounds.firstTs, target));
  // Try the file day of the timestamp and its neighbours (file days are UTC dates of the bar).
  const day = utcDateOf(target);
  const candidates = [day, utcDateOf(target - 86_400_000), utcDateOf(target + 86_400_000)].filter((d) => dates.includes(d));
  for (let back = 0; back < 36; back++) {
    const t = target - back * barMsValue;
    for (const d of candidates) {
      const col = getDayColumnMap(d).get(t);
      if (col) return { date: d, time: col.time, timestamp: t };
    }
  }
  return null;
}

export function getSnapshotView(date: string, time: string, history: HistorySource = 'snapshot'): SnapshotView | undefined {
  const snap = getSnapshot(date, time);
  if (!snap) return undefined;

  // The window is as long as this snapshot's own heatmap.
  const n = windowLength(snap.raw);
  const netByTs = new Map(getColumnsBetween(snap.timestamp - (n - 1) * barMs(), snap.timestamp).map((c) => [c.ts, c]));
  const slots: WindowSlot[] = [];
  const candles: (Candle | null)[] = [];
  const netPositions: (NetPositions | null)[] = [];
  const spotFlow: (SpotFlow | null)[] = [];

  for (let x = 0; x < n; x++) {
    const barsBack = n - 1 - x;
    const timestamp = snap.timestamp - barsBack * barMs();
    // The slot's naive string is in this snapshot's clock; bars and columns are looked up by UTC
    // time because the lines of a day may have been written by savers on different clocks.
    const slotTime = utcToNaive(timestamp, snap.offsetMinutes);
    slots.push({ time: slotTime, timestamp });

    const bar = getBarAt(timestamp);
    candles.push(
      bar
        ? {
            time: bar.time,
            timestamp,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            volume: bar.volume,
            trades: bar.trades,
          }
        : null,
    );

    const net = netByTs.get(timestamp);
    netPositions.push(net ? { netLong: net.netLong, netShort: net.netShort } : null);
    spotFlow.push(net && Number.isFinite(net.spotBuy) && Number.isFinite(net.spotSell) ? { buy: net.spotBuy, sell: net.spotSell } : null);
  }

  let liqMax = 0;
  let liqTotal = 0;
  const liq: LiqCell[] = [];
  let historySnapshots = 1;
  const priceLevels = snap.raw.y.map(Number);
  if (history === 'asof') {
    // Each column is the newest column of the snapshot taken at that bar, re-binned onto this
    // snapshot's price grid (grids share the step but may be shifted by a fraction of it).
    const step = priceLevels.length > 1 ? priceLevels[1] - priceLevels[0] : 1;
    const byTs = netByTs;
    const grid = new Map<number, number>();
    historySnapshots = 0;
    for (let x = 0; x < n; x++) {
      const col = byTs.get(slots[x].timestamp);
      if (!col) continue;
      historySnapshots++;
      for (let i = 0; i < col.y.length; i++) {
        const v = col.v[i];
        if (!(v > 0)) continue;
        const yIdx = Math.round((col.y[i] - priceLevels[0]) / step);
        if (yIdx < 0 || yIdx >= priceLevels.length) continue;
        const key = x * 100_000 + yIdx;
        grid.set(key, (grid.get(key) ?? 0) + v);
      }
    }
    for (const [key, v] of grid) {
      liq.push([Math.floor(key / 100_000), key % 100_000, v]);
      if (v > liqMax) liqMax = v;
      liqTotal += v;
    }
  } else {
    for (const cell of snap.raw.liq) {
      const [barsBack, yIdx, value] = cell;
      if (barsBack < 0 || barsBack >= n) continue;
      const v = Number(value);
      if (!Number.isFinite(v) || v <= 0) continue;
      liq.push([n - 1 - barsBack, yIdx, v]);
      if (v > liqMax) liqMax = v;
      liqTotal += v;
    }
  }

  const orderBook: OrderBookLevel[] = (snap.raw.ob?.[0]?.[1] ?? [])
    .map(([p, q]) => [Number(p), Number(q)] as OrderBookLevel)
    .filter(([p, q]) => Number.isFinite(p) && Number.isFinite(q));

  return {
    exchange: config.exchange,
    symbol: config.symbol,
    timeframe: config.timeframe,
    windowSize: n,
    history,
    historySnapshots,
    date,
    time,
    timestamp: snap.timestamp,
    sourceOffsetMinutes: snap.offsetMinutes,
    priceLevels,
    liq,
    liqMax,
    liqTotal: Math.round(liqTotal * 10) / 10,
    slots,
    candles,
    netPositions,
    spotFlow,
    orderBook,
    prev: neighbour(snap, -1),
    next: neighbour(snap, 1),
  };
}
