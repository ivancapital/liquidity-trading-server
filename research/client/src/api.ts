import type { BacktestJob, BacktestRequest } from '../../shared/backtest';
import type { ScriptsResponse } from '../../shared/scripts';
import type { ApiError, BookHeatmap, DaysResponse, HistorySource, PeriodHours, PeriodView, SnapshotTimesResponse, SnapshotView } from '../../shared/types';

async function getJson<T>(url: string, signal?: AbortSignal, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, signal });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as ApiError;
      if (body.error) message = body.error;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export const api = {
  days: (signal?: AbortSignal) => getJson<DaysResponse>('/api/days', signal),
  snapshotTimes: (date: string, signal?: AbortSignal) =>
    getJson<SnapshotTimesResponse>(`/api/days/${encodeURIComponent(date)}/snapshots`, signal),
  snapshot: (date: string, time: string, history: HistorySource = 'snapshot', signal?: AbortSignal) =>
    getJson<SnapshotView>(
      `/api/snapshot?date=${encodeURIComponent(date)}&time=${encodeURIComponent(time)}${history === 'asof' ? '&history=asof' : ''}`,
      signal,
    ),
  period: (date: string, time: string, hours: PeriodHours, history: HistorySource = 'asof', signal?: AbortSignal) =>
    getJson<PeriodView>(
      `/api/period?date=${encodeURIComponent(date)}&time=${encodeURIComponent(time)}&hours=${hours}${history === 'snapshot' ? '&history=snapshot' : ''}`,
      signal,
    ),
  /** Order-book heatmap on the slots of the snapshot window (hours = null) or of a period. */
  book: (date: string, time: string, hours: PeriodHours | null, signal?: AbortSignal) =>
    getJson<BookHeatmap>(`/api/book?date=${encodeURIComponent(date)}&time=${encodeURIComponent(time)}${hours ? `&hours=${hours}` : ''}`, signal),
  locate: (ts: number, signal?: AbortSignal) =>
    getJson<{ date: string; time: string; timestamp: number }>(`/api/locate?ts=${ts}`, signal),
  /** Starts a script backtest; poll `backtestJob` until its status is no longer 'running'. */
  startBacktest: (request: BacktestRequest) =>
    getJson<BacktestJob>('/api/backtest', undefined, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    }),
  backtestJob: (id: string, signal?: AbortSignal) => getJson<BacktestJob>(`/api/backtest/${encodeURIComponent(id)}`, signal),
  cancelBacktest: (id: string) => getJson<BacktestJob>(`/api/backtest/${encodeURIComponent(id)}/cancel`, undefined, { method: 'POST' }),
  /** Example scripts of the Scripts page. */
  scripts: (signal?: AbortSignal) => getJson<ScriptsResponse>('/api/scripts', signal),
  likeScript: (kind: 'discovery' | 'execution', file: string, liked: boolean) =>
    getJson<{ likes: number }>(`/api/scripts/${kind}/${encodeURIComponent(file)}/like`, undefined, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ liked }),
    }),
};
