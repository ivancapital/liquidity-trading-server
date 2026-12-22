import fs from 'node:fs';
import { config } from '../config.js';
import { infoFilePath, RECHECK_MS } from './files.js';
import { bookTime, decodeInfo, denseColumns } from './infoFormat.js';
import { Lru } from './lru.js';
import { isValidTime, parseNaive } from './time.js';

/**
 * Raw JSON payload written by the saver (a separate process, not part of this project):
 *   liq : [[barsBack (0 = this bar, counting back), yIndex, usdMillions], ...]
 *         how many bars a snapshot holds differs between files (30, 150, 200, ...), see `windowLength`
 *   y   : price levels of the heatmap rows
 *   ob  : [[epochSeconds (= barTime - timeframe), [[price, size], ...]]]
 *   netP: [netLong, netShort] from Coinglass net_positions_v2
 *   aggSpot: [spotBuyCoin, spotSellCoin] of the bar, aggregated over 8 spot exchanges (saved since 2026-11-18)
 *   tz  : offset (minutes) of the line's time string from UTC; absent in files written by the old saver
 */
export interface RawInfo {
  liq: [number, number, number][];
  y: number[];
  ob: [number, [number | string, number][]][];
  netP: [number, number];
  aggSpot?: [number, number];
  tz?: number;
}

/**
 * Bars held by a snapshot's heatmap: the deepest `barsBack` it has a cell for, plus one.
 * Nothing in the file states the length, and it is not the same for every file.
 */
export function windowLength(raw: RawInfo): number {
  let length = windowLengths.get(raw);
  if (length === undefined) {
    let deepest = 0;
    const columns = denseColumns(raw);
    if (columns) {
      // the deepest column that holds a cell, without building the cell list
      for (deepest = columns.length - 1; deepest > 0 && !columns[deepest].some((v) => v); deepest--);
    } else {
      const liq = raw.liq ?? [];
      for (let i = 0; i < liq.length; i++) {
        if (liq[i][0] > deepest) deepest = liq[i][0];
      }
    }
    length = deepest + 1;
    windowLengths.set(raw, length);
  }
  return length;
}

/** `windowLength` per snapshot: the backtester asks for it on every heatmap read. */
const windowLengths = new WeakMap<RawInfo, number>();

export interface InfoSnapshot {
  date: string;
  time: string;
  /** UTC epoch ms of the bar open time. */
  timestamp: number;
  /** Minutes to subtract from the naive time string to get UTC. */
  offsetMinutes: number;
  raw: RawInfo;
}

/** Cheap per-snapshot facts kept once parsed (used for the net-position history). */
export interface InfoSummary {
  time: string;
  timestamp: number;
  offsetMinutes: number;
  netLong: number;
  netShort: number;
  /** Aggregated spot buy / sell volume (coin); NaN when the snapshot has no `aggSpot`. */
  spotBuy: number;
  spotSell: number;
}

interface LineRef {
  offset: number;
  length: number;
}

interface DayIndex {
  date: string;
  file: string;
  /** Bytes of the file covered by the index; the saver appends lines, which are scanned from here. */
  size: number;
  /** When the file was last compared with `size` (epoch ms). */
  checkedAt: number;
  /** Distinct snapshot times in file order. */
  times: string[];
  /** Every line in file order, duplicates included (two savers on different clocks can write the same string). */
  entries: { time: string; ref: LineRef }[];
  lines: Map<string, LineRef>;
  summaries: Map<string, InfoSummary>;
}

const indexCache = new Lru<string, DayIndex>(64);
const snapshotCache = new Lru<string, InfoSnapshot>(12);

const LF = 0x0a;
const CR = 0x0d;

/**
 * Index the lines in `buf`, which starts at file offset `base`. Returns the file offset just past
 * the last line terminator seen: an unterminated final line (the saver may still be writing it)
 * is indexed too but will be scanned again next time.
 */
function scanLines(buf: Buffer, base: number, index: DayIndex): number {
  let start = 0;
  let covered = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i === buf.length || buf[i] === LF) {
      let end = i;
      if (end > start && buf[end - 1] === CR) end--;
      // A zero-filled block (unclean shutdown on the recording machine) can precede a line.
      while (start < end && buf[start] === 0) start++;
      if (end > start) {
        const pipe = buf.indexOf('|', start);
        if (pipe > start && pipe < end) {
          const time = buf.toString('utf8', start, pipe);
          if (isValidTime(time)) {
            const ref = { offset: base + start, length: end - start };
            if (!index.lines.has(time)) index.times.push(time);
            // By time string the last write wins; `entries` keeps every line.
            index.lines.set(time, ref);
            index.entries.push({ time, ref });
          }
        }
      }
      if (i < buf.length) covered = i + 1;
      start = i + 1;
    }
  }
  return base + covered;
}

/** Scan an info file once, remembering where each snapshot line starts. */
function buildIndex(date: string): DayIndex {
  const file = infoFilePath(date);
  const index: DayIndex = { date, file, size: 0, checkedAt: Date.now(), times: [], entries: [], lines: new Map(), summaries: new Map() };
  if (!fs.existsSync(file)) return index;
  index.size = scanLines(fs.readFileSync(file), 0, index);
  return index;
}

/** Pick up lines appended since the index was built (a rewritten / truncated file is re-indexed). */
function refreshIndex(index: DayIndex): DayIndex {
  index.checkedAt = Date.now();
  if (!fs.existsSync(index.file)) return index;
  const size = fs.statSync(index.file).size;
  if (size === index.size) return index;
  if (size < index.size) {
    const fresh = buildIndex(index.date);
    indexCache.set(index.date, fresh);
    return fresh;
  }
  // An unterminated last line was indexed but not counted as covered: it is scanned again below.
  while (index.entries.length && index.entries[index.entries.length - 1].ref.offset >= index.size) index.entries.pop();
  const fd = fs.openSync(index.file, 'r');
  try {
    const buf = Buffer.alloc(size - index.size);
    const read = fs.readSync(fd, buf, 0, buf.length, index.size);
    index.size = scanLines(buf.subarray(0, read), index.size, index);
  } finally {
    fs.closeSync(fd);
  }
  return index;
}

/**
 * Index of a day's info file. The saver appends a snapshot every bar, so the file size is compared with
 * the cached index (at most once per RECHECK_MS, or right away with `fresh`) and the new lines are scanned.
 */
export function getDayIndex(date: string, fresh = false): DayIndex {
  const hit = indexCache.get(date);
  if (!hit) {
    const index = buildIndex(date);
    indexCache.set(date, index);
    return index;
  }
  if (!fresh && Date.now() - hit.checkedAt < RECHECK_MS) return hit;
  return refreshIndex(hit);
}

export function hasInfoFile(date: string): boolean {
  return fs.existsSync(infoFilePath(date));
}

function readLine(index: DayIndex, ref: LineRef): string {
  const fd = fs.openSync(index.file, 'r');
  try {
    const buf = Buffer.alloc(ref.length);
    fs.readSync(fd, buf, 0, ref.length, ref.offset);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Line layout: `<time>|<payload>|<timeframe>` (older rows may lack the trailing field).
 * The payload is plain JSON (format 1) or the compact deflated form (format 2); see infoFormat.ts.
 */
function parseLine(line: string): RawInfo {
  const first = line.indexOf('|');
  const last = line.lastIndexOf('|');
  const payload = last > first ? line.slice(first + 1, last) : line.slice(first + 1);
  return decodeInfo(payload);
}

/**
 * The order-book slice is requested for [barTime - timeframe, barTime], so its
 * timestamp pins the naive time string to real UTC. Fall back to the configured
 * offset when the slice is empty.
 */
function deriveOffsetMinutes(time: string, raw: RawInfo): number {
  if (typeof raw.tz === 'number' && Number.isFinite(raw.tz)) return raw.tz;
  const obTs = bookTime(raw);
  if (typeof obTs === 'number' && Number.isFinite(obTs)) {
    const barUtcMs = (obTs + config.timeframe) * 1000;
    const offset = Math.round((parseNaive(time) - barUtcMs) / 60_000);
    // Sanity: any real-world zone is within +-14h.
    if (Math.abs(offset) <= 14 * 60) return offset;
  }
  return config.defaultSourceOffsetMinutes;
}

/**
 * Stream every line of a day (file order, duplicated time strings included) through `cb`
 * without touching the snapshot cache. Used to build compact per-day caches (one parse per
 * line, nothing retained).
 */
export function readRawLines(date: string, cb: (time: string, raw: RawInfo) => void): void {
  // Callers cache what they build against the file's current state, so the index must not lag behind it.
  const index = getDayIndex(date, true);
  if (!index.entries.length) return;
  const buf = fs.readFileSync(index.file);
  for (const { time, ref } of index.entries) {
    const line = buf.toString('utf8', ref.offset, ref.offset + ref.length);
    try {
      cb(time, parseLine(line));
    } catch (e) {
      console.warn(`[info] bad line ${date} ${time}:`, e instanceof Error ? e.message : e);
    }
  }
}

/** Full snapshot (liq grid, levels, order book) for one bar. */
export function getSnapshot(date: string, time: string): InfoSnapshot | undefined {
  const key = `${date}|${time}`;
  const hit = snapshotCache.get(key);
  if (hit) return hit;

  const index = getDayIndex(date);
  const ref = index.lines.get(time);
  if (!ref) return undefined;

  const raw = parseLine(readLine(index, ref));
  const offsetMinutes = deriveOffsetMinutes(time, raw);
  const snap: InfoSnapshot = {
    date,
    time,
    timestamp: parseNaive(time) - offsetMinutes * 60_000,
    offsetMinutes,
    raw,
  };
  snapshotCache.set(key, snap);
  index.summaries.set(time, toSummary(snap));
  return snap;
}

/** Net positions + timing for one bar, parsed lazily and remembered per day. */
export function getSummary(date: string, time: string): InfoSummary | undefined {
  const index = getDayIndex(date);
  const cached = index.summaries.get(time);
  if (cached) return cached;
  const snap = getSnapshot(date, time);
  return snap ? toSummary(snap) : undefined;
}

function toSummary(snap: InfoSnapshot): InfoSummary {
  const [netLong, netShort] = snap.raw.netP ?? [NaN, NaN];
  const [spotBuy, spotSell] = snap.raw.aggSpot ?? [NaN, NaN];
  return {
    time: snap.time,
    timestamp: snap.timestamp,
    offsetMinutes: snap.offsetMinutes,
    netLong: Number(netLong),
    netShort: Number(netShort),
    spotBuy: Number(spotBuy),
    spotSell: Number(spotSell),
  };
}
