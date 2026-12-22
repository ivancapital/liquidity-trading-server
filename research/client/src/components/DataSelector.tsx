import { useMemo } from 'react';
import type { DaySummary, HistorySource, WindowSlot } from '../../../shared/types';
import { PERIOD_OPTIONS, type PeriodKey } from '../chart/data';
import { formatClock, formatDateTime, type TimeZoneMode } from '../format';

interface Props {
  period: PeriodKey;
  onSelectPeriod: (period: PeriodKey) => void;
  /** Where the heatmap columns come from: consecutive snapshots or one snapshot per bar. */
  history: HistorySource;
  onSelectHistory: (history: HistorySource) => void;
  days: DaySummary[];
  date: string | null;
  times: WindowSlot[];
  time: string | null;
  tz: TimeZoneMode;
  loading: boolean;
  playing: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  onSelectDate: (date: string) => void;
  onSelectTime: (time: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onTogglePlay: () => void;
  onFirst: () => void;
  onLast: () => void;
}

/** Period, heatmap history and the snapshot the period ends at. */
export function DataSelector(p: Props) {
  const months = useMemo(() => {
    const groups = new Map<string, DaySummary[]>();
    for (const d of p.days) {
      const m = d.date.slice(0, 7);
      if (!groups.has(m)) groups.set(m, []);
      groups.get(m)!.push(d);
    }
    return [...groups.entries()];
  }, [p.days]);

  const index = p.time ? p.times.findIndex((t) => t.time === p.time) : -1;
  const current = index >= 0 ? p.times[index] : null;

  return (
    <div className="selector">
      <label className="field">
        <span className="field-label">Period</span>
        <select
          value={String(p.period)}
          onChange={(e) => p.onSelectPeriod(Number(e.target.value) as PeriodKey)}
          title="Chart span ending at the selected snapshot"
        >
          {PERIOD_OPTIONS.map((o) => (
            <option key={String(o.key)} value={String(o.key)}>
              {o.label}
            </option>
          ))}
        </select>
      </label>

      <label
        className="field"
        title="Consecutive snapshots: snapshots read end to end, each showing its own full history (30, 150, ... bars, as Coinglass revised the earlier bars). As of each bar: one column per bar from the snapshot taken at that bar (what was known then)."
      >
        <span className="field-label">Heatmap history</span>
        <select value={p.history} onChange={(e) => p.onSelectHistory(e.target.value as HistorySource)}>
          <option value="snapshot">Consecutive snapshots</option>
          <option value="asof">As of each bar</option>
        </select>
      </label>

      <label className="field">
        <span className="field-label">Period ends on day</span>
        <select value={p.date ?? ''} onChange={(e) => p.onSelectDate(e.target.value)} disabled={p.days.length === 0}>
          {months.map(([month, days]) => (
            <optgroup key={month} label={month}>
              {days.map((d) => (
                <option key={d.date} value={d.date}>
                  {d.date} ({d.snapshotCount} snapshots)
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>

      <label className="field">
        <span className="field-label">
          Period end ({p.tz === 'utc' ? 'UTC' : 'local'})
        </span>
        <select value={p.time ?? ''} onChange={(e) => p.onSelectTime(e.target.value)} disabled={p.times.length === 0}>
          {p.times.map((t) => (
            <option key={t.time} value={t.time}>
              {formatDateTime(t.timestamp, p.tz)}
            </option>
          ))}
        </select>
      </label>

      <div className="transport">
        <button type="button" onClick={p.onFirst} disabled={index <= 0} title="First snapshot of the day (Home)">
          |&lt;
        </button>
        <button type="button" onClick={p.onPrev} disabled={!p.hasPrev} title="Previous snapshot (Left arrow)">
          &lt;
        </button>
        <button
          type="button"
          className={p.playing ? 'playing' : ''}
          onClick={p.onTogglePlay}
          disabled={!p.hasNext && !p.playing}
          title="Auto-advance (Space)"
        >
          {p.playing ? 'Pause' : 'Play'}
        </button>
        <button type="button" onClick={p.onNext} disabled={!p.hasNext} title="Next snapshot (Right arrow)">
          &gt;
        </button>
        <button type="button" onClick={p.onLast} disabled={index < 0 || index >= p.times.length - 1} title="Last snapshot of the day (End)">
          &gt;|
        </button>
      </div>

      <div className="slider">
        <input
          type="range"
          min={0}
          max={Math.max(p.times.length - 1, 0)}
          value={Math.max(index, 0)}
          disabled={p.times.length === 0}
          onChange={(e) => {
            const t = p.times[Number(e.target.value)];
            if (t) p.onSelectTime(t.time);
          }}
          aria-label="Snapshot position within the day"
        />
        <div className="slider-meta">
          <span>{p.times[0] ? formatClock(p.times[0].timestamp, p.tz) : '--:--'}</span>
          <span className="slider-pos">
            {index >= 0 ? `${index + 1} / ${p.times.length}` : '-'}
            {current ? ` · ${formatDateTime(current.timestamp, p.tz)}` : ''}
            {p.loading ? ' · loading' : ''}
          </span>
          <span>{p.times.length ? formatClock(p.times[p.times.length - 1].timestamp, p.tz) : '--:--'}</span>
        </div>
      </div>
    </div>
  );
}
