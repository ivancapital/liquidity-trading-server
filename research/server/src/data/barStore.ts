import fs from 'node:fs';
import { getDayColumns, type SnapshotColumn } from './columnStore.js';
import { barFilePath, fileStamp, RECHECK_MS } from './files.js';
import { Lru } from './lru.js';
import { config } from '../config.js';
import { parseNaive, utcDateOf } from './time.js';

/** One row of `<prefix>_<date>.csv`: time,open,high,low,close,0,volume,0,trades,timeframe */
export interface BarRow {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
}

/** A bar row with the UTC time its naive string stands for. */
export interface ResolvedBar {
  ts: number;
  bar: BarRow;
}

/** Per-day rows in file order with the file state they were read at; the saver appends a row every bar. */
const rowCache = new Lru<string, { stamp: string | null; checkedAt: number; rows: BarRow[] }>(16);
/** Per-day rows stamped with UTC time, valid for one (bar rows, snapshot columns) pair. */
const resolvedCache = new Lru<string, { rows: BarRow[]; columns: SnapshotColumn[]; bars: ResolvedBar[]; byTs: Map<number, BarRow> }>(16);

function load(date: string, stamp: string | null): BarRow[] {
  const rows: BarRow[] = [];
  if (stamp === null) return rows;
  for (const line of fs.readFileSync(barFilePath(date), 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    const c = line.split(',');
    if (c.length < 5) continue;
    rows.push({
      time: c[0],
      open: +c[1],
      high: +c[2],
      low: +c[3],
      close: +c[4],
      volume: +(c[6] ?? 0),
      trades: +(c[8] ?? 0),
    });
  }
  return rows;
}

/** Bar rows of one file date in file order (duplicated time strings kept); reloaded when the file changed. */
export function getBarRows(date: string): BarRow[] {
  const hit = rowCache.get(date);
  const now = Date.now();
  if (hit && now - hit.checkedAt < RECHECK_MS) return hit.rows;
  const stamp = fileStamp(barFilePath(date));
  if (hit && hit.stamp === stamp) {
    hit.checkedAt = now;
    return hit.rows;
  }
  const rows = load(date, stamp);
  rowCache.set(date, { stamp, checkedAt: now, rows });
  return rows;
}

/** How far ahead of the pairing cursor a bar's snapshot line is looked for (the two files grow in lockstep). */
const PAIR_WINDOW = 3;

/**
 * Bars with their UTC time. A bar row carries no clock offset, but the saver writes it together with
 * the snapshot line of the same time string, and that line does (its `tz`, or the order-book
 * timestamp). Rows are paired with the day's snapshot columns in file order, so a day whose
 * first lines came from a saver on local time and whose later lines are in UTC resolves correctly
 * even where the two clocks produce the same string twice. A row without a snapshot line (the
 * heatmap request failed after the bar was written) takes the offset of the previous row.
 */
export function getResolvedBars(date: string): ResolvedBar[] {
  return resolved(date).bars;
}

function resolved(date: string): { bars: ResolvedBar[]; byTs: Map<number, BarRow> } {
  const rows = getBarRows(date);
  const columns = getDayColumns(date);
  const hit = resolvedCache.get(date);
  if (hit && hit.rows === rows && hit.columns === columns) return hit;

  const offsetOf = (i: number) => Math.round((parseNaive(columns[i].time) - columns[i].ts) / 60_000);
  let offset = columns.length ? offsetOf(0) : config.defaultSourceOffsetMinutes;
  let cursor = 0;
  const bars: ResolvedBar[] = [];
  const byTs = new Map<number, BarRow>();
  for (const bar of rows) {
    for (let k = cursor; k < columns.length && k < cursor + PAIR_WINDOW; k++) {
      if (columns[k].time === bar.time) {
        offset = offsetOf(k);
        cursor = k + 1;
        break;
      }
    }
    const ts = parseNaive(bar.time) - offset * 60_000;
    bars.push({ ts, bar });
    byTs.set(ts, bar);
  }
  const entry = { rows, columns, bars, byTs };
  resolvedCache.set(date, entry);
  return entry;
}

/** The bar at a UTC time (files are named by the bar's UTC date, whichever clock wrote the strings). */
export function getBarAt(ts: number): BarRow | undefined {
  return resolved(utcDateOf(ts)).byTs.get(ts);
}
