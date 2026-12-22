export type TimeZoneMode = 'utc' | 'local';

const pad = (n: number) => String(n).padStart(2, '0');

/** "HH:mm" for axis labels. */
export function formatClock(ms: number, tz: TimeZoneMode): string {
  const d = new Date(ms);
  return tz === 'utc'
    ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
    : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "YYYY-MM-DD HH:mm" for tooltips and the selector. */
export function formatDateTime(ms: number, tz: TimeZoneMode): string {
  const d = new Date(ms);
  return tz === 'utc'
    ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${formatClock(ms, tz)}`
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatClock(ms, tz)}`;
}

export function tzLabel(tz: TimeZoneMode): string {
  if (tz === 'utc') return 'UTC';
  const offset = -new Date().getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function formatPrice(v: number, decimals = 1): string {
  return v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** Liquidation leverage is stored in USD millions. */
export function formatMillions(v: number): string {
  if (!Number.isFinite(v)) return '-';
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(2)}B`;
  if (Math.abs(v) >= 100) return `${v.toFixed(0)}M`;
  return `${v.toFixed(1)}M`;
}

export function formatSigned(v: number, decimals = 1): string {
  if (!Number.isFinite(v)) return '-';
  const s = v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return v > 0 ? `+${s}` : s;
}

export function formatPercent(v: number): string {
  if (!Number.isFinite(v)) return '-';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

export function formatCompact(v: number): string {
  if (!Number.isFinite(v)) return '-';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v.toFixed(abs >= 100 ? 0 : 2);
}
