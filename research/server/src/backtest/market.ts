import { config } from '../config.js';
import { getResolvedBars } from '../data/barStore.js';
import { getAllColumns, getDayColumns } from '../data/columnStore.js';
import { listDates } from '../data/files.js';
import { getSnapshot, type RawInfo } from '../data/infoStore.js';
import { findTile } from '../data/tiles.js';

/** One local 5m bar with its UTC open time and the file it came from. */
export interface SeriesBar {
  /** UTC epoch ms of the bar open. */
  ts: number;
  /** File date and naive time string, the key of the bar's snapshot. */
  date: string;
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
}

export interface Gap {
  /** Open time of the first bar after the gap. */
  ts: number;
  missingBars: number;
}

export const barMs = () => config.timeframe * 1000;

/** Every local bar, stamped with UTC time (per row, see barStore), sorted and de-duplicated. */
export function loadBars(): SeriesBar[] {
  const bars: SeriesBar[] = [];
  const seen = new Set<number>();
  for (const date of listDates()) {
    for (const { ts, bar: b } of getResolvedBars(date)) {
      if (seen.has(ts)) continue;
      seen.add(ts);
      bars.push({ ts, date, time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, trades: b.trades });
    }
  }
  return bars.sort((a, b) => a.ts - b.ts);
}

/** Places where consecutive bars are more than one bar apart, within [from, to] (indexes). */
export function findGaps(bars: SeriesBar[], from: number, to: number): Gap[] {
  const gaps: Gap[] = [];
  for (let i = Math.max(1, from); i <= to; i++) {
    const missing = Math.round((bars[i].ts - bars[i - 1].ts) / barMs()) - 1;
    if (missing > 0) gaps.push({ ts: bars[i].ts, missingBars: missing });
  }
  return gaps;
}

/** Full snapshot (heatmap window, levels, order book) saved for a bar, if any. */
export function snapshotOf(bar: SeriesBar): RawInfo | undefined {
  return getSnapshot(bar.date, bar.time)?.raw;
}

export interface OlderHeatmap {
  raw: RawInfo;
  /** Column of the wanted bar inside `raw`. */
  barsBack: number;
}

/**
 * Heatmap column `index` bars before `bar`, for an index past the end of the bar's own snapshot:
 * consecutive older snapshots are read end to end (tiles.ts) until one covers that bar. Only snapshots
 * taken at or before `bar` are used. Returns undefined when no snapshot covers the wanted bar.
 */
export function olderHeatmap(bar: SeriesBar, index: number): OlderHeatmap | undefined {
  const hit = findTile(getAllColumns(), bar.ts, bar.ts - index * barMs());
  const raw = hit?.tile.date ? getSnapshot(hit.tile.date, hit.tile.time)?.raw : undefined;
  return raw ? { raw, barsBack: hit.barsBack } : undefined;
}

/** Oldest bar time any local snapshot holds a heatmap column for. */
export function heatmapStartTs(): number | undefined {
  const first = getAllColumns()[0];
  return first ? first.ts - (Math.max(1, first.len) - 1) * barMs() : undefined;
}

const netByDate = new Map<string, Map<string, [number, number]>>();

/** [netLong, netShort] change saved for a bar, from the compact per-day column cache. */
export function netPositionsOf(bar: SeriesBar): [number, number] | undefined {
  let day = netByDate.get(bar.date);
  if (!day) {
    day = new Map();
    for (const c of getDayColumns(bar.date)) day.set(c.time, [c.netLong, c.netShort]);
    netByDate.set(bar.date, day);
  }
  return day.get(bar.time);
}
