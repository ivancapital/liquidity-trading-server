/**
 * Convert snapshot files written in format 1 (plain JSON payloads) to the compact format 2 in place.
 *
 *   npm run convert-info                       # every day under quotes/
 *   npm run convert-info -- 2026-08-07 2026-08-31
 *   npm run convert-info -- --dry-run          # report the sizes, write nothing
 *
 * Every converted line is decoded again and compared with the original before the file is
 * replaced (atomic rename), so a mismatch aborts that day untouched. Lines that are already in
 * format 2 are kept as they are. The offset of the old saver's local time strings is recorded as
 * `tz` so readers no longer need to derive it. Bar files are not touched.
 */
import fs from 'node:fs';
import { config } from '../config.js';
import { infoFilePath, listDates } from '../data/files.js';
import { decodeInfo, encodeInfo, isCompactInfo } from '../data/infoFormat.js';
import type { RawInfo } from '../data/infoStore.js';
import { isValidTime, parseNaive } from '../data/time.js';

const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Same derivation as the readers: `tz` when present, else the order-book timestamp, else the configured default. */
function offsetMinutes(time: string, raw: RawInfo): number {
  if (typeof raw.tz === 'number' && Number.isFinite(raw.tz)) return raw.tz;
  const obTs = raw.ob?.[0]?.[0];
  if (typeof obTs === 'number' && Number.isFinite(obTs)) {
    const offset = Math.round((parseNaive(time) - (obTs + config.timeframe) * 1000) / 60_000);
    if (Math.abs(offset) <= 14 * 60) return offset;
  }
  return config.defaultSourceOffsetMinutes;
}

/** Canonical text of a payload for the round-trip check (cell order and number formatting aside). */
function canon(raw: RawInfo): string {
  const liq = raw.liq
    .filter((c) => c[2] > 0)
    .map((c) => `${c[0]},${c[1]},${Math.round(c[2] * 10)}`)
    .sort()
    .join(';');
  const y = raw.y.map((v) => Number(v).toFixed(6)).join(',');
  const ob = (raw.ob ?? [])
    .map((col) => `${col[0]}:${col[1].map((l) => `${Number(l[0]).toFixed(6)}=${Number(l[1])}`).sort().join(',')}`)
    .join('|');
  return `${liq}\n${y}\n${ob}\n${JSON.stringify(raw.netP)}\n${JSON.stringify(raw.aggSpot ?? null)}\n${raw.tz ?? ''}`;
}

interface DayResult {
  lines: number;
  converted: number;
  dropped: number;
  before: number;
  after: number;
}

function convertDay(date: string, dryRun: boolean): DayResult {
  const file = infoFilePath(date);
  const sizeAtRead = fs.statSync(file).size;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const out: string[] = [];
  let converted = 0;
  let dropped = 0;
  for (const rawLine of lines) {
    // A zero-filled block (unclean shutdown on the recording machine) can precede a line.
    const line = rawLine.replace(/^\0+/, '');
    const first = line.indexOf('|');
    const last = line.lastIndexOf('|');
    const time = line.slice(0, first);
    if (!isValidTime(time)) {
      dropped++;
      console.warn(`  ${date}: dropping unreadable line (${rawLine.length} chars, starts ${JSON.stringify(rawLine.slice(0, 24))})`);
      continue;
    }
    const payload = last > first ? line.slice(first + 1, last) : line.slice(first + 1);
    const tail = last > first ? line.slice(last) : `|${config.timeframe}`;
    if (isCompactInfo(payload)) {
      out.push(line);
      continue;
    }
    const raw = decodeInfo(payload);
    if (raw.tz === undefined) raw.tz = offsetMinutes(time, raw);
    const encoded = encodeInfo(raw);
    if (canon(decodeInfo(encoded)) !== canon(raw)) throw new Error(`round-trip mismatch for ${date} ${time}; file left untouched`);
    out.push(`${time}|${encoded}${tail}`);
    converted++;
  }
  const body = out.join('\r\n') + '\r\n';
  if (!dryRun && (converted > 0 || dropped > 0)) {
    // The saver appends to the current day; never replace a file that changed since it was read.
    if (fs.statSync(file).size !== sizeAtRead) throw new Error(`${date}: file changed while converting (saver running?); left untouched`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, body);
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (e) {
        // A reader may hold the file open for a moment (Windows refuses the rename then).
        if (attempt >= 20) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
    }
  }
  return { lines: lines.length, converted, dropped, before: Buffer.byteLength(text), after: Buffer.byteLength(body) };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const includeToday = args.includes('--include-today');
  const range = args.filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
  const today = new Date().toISOString().slice(0, 10);
  let dates = listDates().filter((d) => (!range[0] || d >= range[0]) && (!range[1] || d <= range[1]));
  if (!includeToday && dates.includes(today)) {
    console.log(`${today} is skipped because the saver may still be appending to it (pass --include-today to convert it)`);
    dates = dates.filter((d) => d !== today);
  }
  if (!dates.length) {
    console.log('no snapshot files to convert');
    return;
  }
  console.log(`${dryRun ? 'checking' : 'converting'} ${dates.length} day(s) under ${config.quotesDir}`);
  const total = { lines: 0, converted: 0, dropped: 0, before: 0, after: 0 };
  const started = Date.now();
  for (const date of dates) {
    const r = convertDay(date, dryRun);
    total.lines += r.lines;
    total.converted += r.converted;
    total.dropped += r.dropped;
    total.before += r.before;
    total.after += r.after;
    console.log(`${date}: ${r.converted}/${r.lines} lines ${r.converted ? 'converted' : 'already compact'}${r.dropped ? `, ${r.dropped} dropped` : ''}, ${kb(r.before)} → ${kb(r.after)}`);
  }
  const ratio = total.after ? (total.before / total.after).toFixed(1) : '-';
  console.log(
    `${dryRun ? 'would convert' : 'converted'} ${total.converted} of ${total.lines} lines${total.dropped ? ` (${total.dropped} unreadable dropped)` : ''}: ${mb(total.before)} → ${mb(total.after)} (${ratio}x) in ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
}

main();
