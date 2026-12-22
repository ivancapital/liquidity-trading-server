/**
 * CSV time strings look like "2026-08-07 09:05:00" and are in the saver machine's
 * local wall clock. We treat them as "naive" times: parse as if UTC, then shift by
 * a known offset to obtain the real UTC epoch.
 */

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** Parse a naive "YYYY-MM-DD HH:MM:SS" string as if it were UTC → epoch ms. */
export function parseNaive(time: string): number {
  const m = TIME_RE.exec(time);
  if (!m) throw new Error(`Bad time string: ${time}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

/** Format an epoch ms value as a naive "YYYY-MM-DD HH:MM:SS" string (UTC fields). */
export function formatNaive(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** Naive source string + offset → true UTC epoch ms. */
export function naiveToUtc(time: string, offsetMinutes: number): number {
  return parseNaive(time) - offsetMinutes * 60_000;
}

/** True UTC epoch ms + offset → naive source string. */
export function utcToNaive(ms: number, offsetMinutes: number): string {
  return formatNaive(ms + offsetMinutes * 60_000);
}

/** UTC date "YYYY-MM-DD" of an epoch ms value (this is how the saver names files). */
export function utcDateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export const isValidDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
export const isValidTime = (s: string) => TIME_RE.test(s);
