import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

const prefix = () => `${config.exchange}_${config.symbol}_${config.timeframe}_`;

export function barFilePath(date: string): string {
  return path.join(config.quotesDir, date.slice(0, 7), `${prefix()}${date}.csv`);
}

export function infoFilePath(date: string): string {
  return path.join(config.quotesDir, date.slice(0, 7), `${prefix()}${date}-info.csv`);
}

/** All UTC dates that have an info (snapshot) file, ascending. */
export function listDates(): string[] {
  if (!fs.existsSync(config.quotesDir)) return [];
  const re = new RegExp(`^${escapeRe(prefix())}(\\d{4}-\\d{2}-\\d{2})-info\\.csv$`);
  const dates: string[] = [];
  for (const month of fs.readdirSync(config.quotesDir, { withFileTypes: true })) {
    if (!month.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(config.quotesDir, month.name))) {
      const m = re.exec(name);
      if (m) dates.push(m[1]);
    }
  }
  return dates.sort();
}

/** How long a cached file is trusted before its size and mtime are looked at again. */
export const RECHECK_MS = 1000;

/**
 * Size and mtime of a file, or null when it does not exist. The saver appends to the newest day's
 * files every bar, so caches built from a file compare this to know when to rebuild.
 */
export function fileStamp(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
