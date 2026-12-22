import fs from 'node:fs';
import path from 'node:path';
import type { BookHeatmap, LiqCell, PeriodHours, WindowSlot } from '../../../shared/types.js';
import { config } from '../config.js';
import { offsetFromRaw } from './columnStore.js';
import { infoFilePath, listDates } from './files.js';
import { getSnapshot, getSummary, readRawLines, windowLength, type RawInfo } from './infoStore.js';
import { Lru } from './lru.js';
import { periodGrid } from './periodService.js';
import { parseNaive } from './time.js';

/**
 * Per-snapshot order-book column (the `ob` slice every snapshot carries: resting bid + ask size
 * within ±5000 USD of the close) as a dense array on a uniform price grid. About 4 KB per
 * snapshot; days are cached on disk under quotes/.cache and kept in a small memory LRU.
 */
export interface BookColumn {
  /** UTC epoch ms of the bar the book was captured for. */
  ts: number;
  /** Price of sizes[0]; level i sits at first + i * step. */
  first: number;
  step: number;
  sizes: number[];
}

const CACHE_VERSION = 2;
const TARGET_ROWS = 160;
/** Per-day columns with the source stamp they were built from (the newest day grows every bar). */
const memory = new Lru<string, { stamp: string; columns: BookColumn[] }>(48);

const cacheFile = (date: string) => path.join(config.quotesDir, '.cache', `books_${config.exchange}_${config.symbol}_${config.timeframe}_${date}.json`);

function sourceStamp(date: string): string | null {
  const file = infoFilePath(date);
  if (!fs.existsSync(file)) return null;
  const st = fs.statSync(file);
  return `${CACHE_VERSION}:${st.size}:${Math.floor(st.mtimeMs)}`;
}

/** Dense column from the first book slice of a snapshot; null when it has no usable levels. */
export function denseBook(raw: RawInfo, ts: number): BookColumn | null {
  const levels = raw.ob?.[0]?.[1];
  if (!levels || levels.length === 0) return null;
  const prices = levels.map((l) => Number(l[0]));
  let first = Infinity;
  let last = -Infinity;
  for (const p of prices) {
    if (p < first) first = p;
    if (p > last) last = p;
  }
  const sorted = [...new Set(prices)].sort((a, b) => a - b);
  let step = Infinity;
  for (let i = 1; i < sorted.length; i++) step = Math.min(step, sorted[i] - sorted[i - 1]);
  if (!Number.isFinite(step) || step <= 0) step = 10;
  const count = Math.round((last - first) / step) + 1;
  if (!(count > 0) || count > 50_000) return null;
  const sizes = new Array<number>(count).fill(0);
  levels.forEach((l, i) => {
    const idx = Math.round((prices[i] - first) / step);
    if (idx >= 0 && idx < count) sizes[idx] += Number(l[1]) || 0;
  });
  return { ts, first, step, sizes };
}

function build(date: string): BookColumn[] {
  const out: BookColumn[] = [];
  readRawLines(date, (time, raw) => {
    const col = denseBook(raw, parseNaive(time) - offsetFromRaw(time, raw) * 60_000);
    if (col) out.push(col);
  });
  return out;
}

/** Book columns of one file day, from memory, disk cache, or a fresh parse. */
export function getDayBooks(date: string): BookColumn[] {
  const stamp = sourceStamp(date);
  if (!stamp) return [];
  const hit = memory.get(date);
  if (hit && hit.stamp === stamp) return hit.columns;
  const file = cacheFile(date);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { stamp: string; columns: BookColumn[] };
      if (parsed.stamp === stamp) {
        memory.set(date, { stamp, columns: parsed.columns });
        return parsed.columns;
      }
    }
  } catch {
    /* corrupt cache → rebuild */
  }
  const columns = build(date);
  memory.set(date, { stamp, columns });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ stamp, columns }));
  } catch (e) {
    console.warn(`[books] could not write cache for ${date}:`, e);
  }
  return columns;
}

/** All book columns with startTs <= ts <= endTs, ascending. */
export function getBooksBetween(startTs: number, endTs: number): BookColumn[] {
  const out: BookColumn[] = [];
  const dayMs = 86_400_000;
  const first = new Date(startTs - dayMs).toISOString().slice(0, 10);
  const last = new Date(endTs + dayMs).toISOString().slice(0, 10);
  for (const date of listDates()) {
    if (date < first || date > last) continue;
    for (const c of getDayBooks(date)) if (c.ts >= startTs && c.ts <= endTs) out.push(c);
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

/**
 * Order-book heatmap for the snapshot window (hours = null) or the period ending at the anchor
 * snapshot, on the same x slots as the corresponding view.
 */
export function getBookHeatmap(date: string, time: string, hours: PeriodHours | null): BookHeatmap | undefined {
  const anchor = getSummary(date, time);
  if (!anchor) return undefined;
  const endTs = anchor.timestamp;
  const barMs = config.timeframe * 1000;

  let slots: WindowSlot[];
  let bucketMs: number;
  let startTs: number;
  if (hours === null) {
    bucketMs = barMs;
    // Same window as the snapshot view: as long as this snapshot's own heatmap.
    const snap = getSnapshot(date, time);
    const n = snap ? windowLength(snap.raw) : 1;
    startTs = endTs - (n - 1) * barMs;
    slots = Array.from({ length: n }, (_, i) => ({ time: new Date(startTs + i * barMs).toISOString(), timestamp: startTs + i * barMs }));
  } else {
    ({ bucketMs, startTs, slots } = periodGrid(endTs, hours));
  }

  // One column per slot: the last book captured inside the bucket.
  const rep = new Array<BookColumn | null>(slots.length).fill(null);
  for (const c of getBooksBetween(startTs, endTs)) {
    const b = Math.floor((c.ts - startTs) / bucketMs);
    if (b >= 0 && b < slots.length) rep[b] = c;
  }

  let lo = Infinity;
  let hi = -Infinity;
  let step = Infinity;
  let columns = 0;
  for (const c of rep) {
    if (!c) continue;
    columns++;
    lo = Math.min(lo, c.first);
    hi = Math.max(hi, c.first + (c.sizes.length - 1) * c.step);
    step = Math.min(step, c.step);
  }
  const cells: LiqCell[] = [];
  if (!columns || !Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { date, time, hours, slots, bucketMs, priceLevels: [], binSize: 0, cells, max: 0, columns: 0 };
  }
  const binSize = Math.max(step, Math.ceil((hi - lo) / TARGET_ROWS / step) * step);
  const rows = Math.max(1, Math.floor((hi - lo) / binSize) + 1);
  const priceLevels = Array.from({ length: rows }, (_, r) => Math.round((lo + (r + 0.5) * binSize) * 100) / 100);

  let max = 0;
  for (let x = 0; x < rep.length; x++) {
    const c = rep[x];
    if (!c) continue;
    const acc = new Map<number, number>();
    for (let i = 0; i < c.sizes.length; i++) {
      const q = c.sizes[i];
      if (!(q > 0)) continue;
      const r = Math.min(rows - 1, Math.max(0, Math.floor((c.first + i * c.step - lo) / binSize)));
      acc.set(r, (acc.get(r) ?? 0) + q);
    }
    for (const [r, q] of acc) {
      const rounded = Math.round(q * 100) / 100;
      cells.push([x, r, rounded]);
      if (rounded > max) max = rounded;
    }
  }
  return { date, time, hours, slots, bucketMs, priceLevels, binSize, cells, max, columns };
}
