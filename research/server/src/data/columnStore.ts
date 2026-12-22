import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { fileStamp, infoFilePath, listDates, RECHECK_MS } from './files.js';
import { getDayIndex, readRawLines, windowLength, type RawInfo } from './infoStore.js';
import { bookTime } from './infoFormat.js';
import { parseNaive } from './time.js';

/**
 * Compact per-snapshot record used by the period (multi-snapshot) views:
 * the "current" liquidation column, its price levels and the net position change.
 * About 1 KB per snapshot, so a whole data set fits in memory. Cached on disk under
 * quotes/.cache so restarts do not re-parse the 10 MB info files.
 */
export interface SnapshotColumn {
  time: string;
  /** File day the snapshot is stored in; filled in when the day is loaded, not cached. */
  date?: string;
  /** UTC epoch ms of the bar. */
  ts: number;
  /** Bars held by the snapshot's own heatmap (30, 150, ...). */
  len: number;
  /** Price levels (ascending). */
  y: number[];
  /** Liquidation leverage per level (USD M) at barsBack = 0; same length as `y`. */
  v: number[];
  netLong: number;
  netShort: number;
  /** Aggregated spot buy / sell volume (coin); NaN when the snapshot has no `aggSpot`. */
  spotBuy: number;
  spotSell: number;
}

const CACHE_VERSION = 4;
const memory = new Map<string, { stamp: string; checkedAt: number; columns: SnapshotColumn[] }>();
/** Per-day lookup by UTC time, rebuilt whenever the day's column array is replaced. */
const byTsCache = new Map<string, { columns: SnapshotColumn[]; map: Map<number, SnapshotColumn> }>();

function cacheDir(): string {
  return path.join(config.quotesDir, '.cache');
}

function cacheFile(date: string): string {
  return path.join(cacheDir(), `columns_${config.exchange}_${config.symbol}_${config.timeframe}_${date}.json`);
}

function sourceStamp(date: string): string | null {
  const stamp = fileStamp(infoFilePath(date));
  return stamp === null ? null : `${CACHE_VERSION}:${stamp}`;
}

export function offsetFromRaw(time: string, raw: RawInfo): number {
  if (typeof raw.tz === 'number' && Number.isFinite(raw.tz)) return raw.tz;
  const obTs = bookTime(raw);
  if (typeof obTs === 'number' && Number.isFinite(obTs)) {
    const offset = Math.round((parseNaive(time) - (obTs + config.timeframe) * 1000) / 60_000);
    if (Math.abs(offset) <= 14 * 60) return offset;
  }
  return config.defaultSourceOffsetMinutes;
}

function build(date: string): SnapshotColumn[] {
  const out: SnapshotColumn[] = [];
  // Every line carries its own clock: a day can start with a local-time saver and continue in UTC.
  readRawLines(date, (time, raw) => {
    const offset = offsetFromRaw(time, raw);
    const y = raw.y.map(Number);
    const v = new Array<number>(y.length).fill(0);
    for (const [x, yi, val] of raw.liq) {
      if (x === 0 && yi >= 0 && yi < v.length) v[yi] = Number(val);
    }
    out.push({
      time,
      ts: parseNaive(time) - offset * 60_000,
      len: windowLength(raw),
      y,
      v,
      netLong: Number(raw.netP?.[0] ?? 0),
      netShort: Number(raw.netP?.[1] ?? 0),
      spotBuy: Number(raw.aggSpot?.[0] ?? NaN),
      spotSell: Number(raw.aggSpot?.[1] ?? NaN),
    });
  });
  return out;
}

/**
 * Columns of one file day, from memory, disk cache, or a fresh parse (in that order). Each of them is
 * only used while the info file still has the size and mtime it was built from: the newest day grows
 * by one snapshot per bar.
 */
export function getDayColumns(date: string): SnapshotColumn[] {
  const hit = memory.get(date);
  const now = Date.now();
  if (hit && now - hit.checkedAt < RECHECK_MS) return hit.columns;

  const stamp = sourceStamp(date);
  if (!stamp) {
    memory.delete(date);
    return [];
  }
  if (hit && hit.stamp === stamp) {
    hit.checkedAt = now;
    return hit.columns;
  }
  const file = cacheFile(date);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { stamp: string; columns: SnapshotColumn[] };
      if (parsed.stamp === stamp) {
        for (const c of parsed.columns) c.date = date;
        memory.set(date, { stamp, checkedAt: now, columns: parsed.columns });
        return parsed.columns;
      }
    }
  } catch {
    /* corrupt cache → rebuild */
  }

  const columns = build(date);
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ stamp, columns }));
  } catch (e) {
    console.warn(`[columns] could not write cache for ${date}:`, e);
  }
  for (const c of columns) c.date = date;
  memory.set(date, { stamp, checkedAt: now, columns });
  return columns;
}

/** The day's columns keyed by UTC time (a later duplicate of the same bar time wins). */
export function getDayColumnMap(date: string): Map<number, SnapshotColumn> {
  const columns = getDayColumns(date);
  const hit = byTsCache.get(date);
  if (hit && hit.columns === columns) return hit.map;
  const map = new Map<number, SnapshotColumn>();
  for (const c of columns) map.set(c.ts, c);
  byTsCache.set(date, { columns, map });
  return map;
}

/** The snapshot column captured at a UTC bar time, if any. */
export function getColumnAt(ts: number): SnapshotColumn | undefined {
  return getDayColumnMap(new Date(ts).toISOString().slice(0, 10)).get(ts);
}

/** Warm the cache for every day without blocking the event loop between days. */
export function warmColumnsInBackground(): void {
  const dates = listDates();
  let i = 0;
  const started = Date.now();
  const step = () => {
    if (i >= dates.length) {
      console.log(`[columns] cache ready for ${dates.length} days in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      return;
    }
    const date = dates[i++];
    try {
      getDayColumns(date);
    } catch (e) {
      console.warn(`[columns] failed for ${date}:`, e);
    }
    setImmediate(step);
  };
  setImmediate(step);
}

/** All columns with startTs <= ts <= endTs, ascending. */
export function getColumnsBetween(startTs: number, endTs: number): SnapshotColumn[] {
  const out: SnapshotColumn[] = [];
  const dayMs = 86_400_000;
  // File days are UTC dates; the saver-local offset can push a bar into the neighbouring file day.
  const first = new Date(startTs - dayMs).toISOString().slice(0, 10);
  const last = new Date(endTs + dayMs).toISOString().slice(0, 10);
  for (const date of listDates()) {
    if (date < first || date > last) continue;
    for (const c of getDayColumns(date)) {
      if (c.ts >= startTs && c.ts <= endTs) out.push(c);
    }
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

/** Every column of the local history, ascending. Loads all days, so only for the backtest worker. */
let allCache: { key: string; columns: SnapshotColumn[] } | null = null;
export function getAllColumns(): SnapshotColumn[] {
  const dates = listDates();
  const last = dates[dates.length - 1];
  // The newest day grows while the saver runs, so its snapshot count is part of the key.
  const key = `${dates.length}:${last ?? ''}:${last ? getDayColumns(last).length : 0}`;
  if (!allCache || allCache.key !== key) {
    const columns = dates.flatMap((date) => getDayColumns(date));
    columns.sort((a, b) => a.ts - b.ts);
    allCache = { key, columns };
  }
  return allCache.columns;
}

export function columnsReady(): number {
  return memory.size;
}

/** Kept for callers that only need to know whether a day exists. */
export function hasDay(date: string): boolean {
  return getDayIndex(date).times.length > 0;
}

