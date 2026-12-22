import type { BookHeatmap, Candle, LiqCell, Ohlc, PeriodHours, PeriodView, WindowSlot } from '../../../shared/types';

export type PeriodKey = PeriodHours;

export const DEFAULT_PERIOD: PeriodKey = 24;

export const PERIOD_OPTIONS: { key: PeriodKey; label: string }[] = [
  { key: 24, label: '24 hours' },
  { key: 48, label: '48 hours' },
  { key: 72, label: '3 days' },
  { key: 168, label: '1 week' },
  { key: 336, label: '2 weeks' },
  { key: 720, label: '1 month' },
];

/** What the chart builder consumes, whichever view produced it. */
export interface ChartData {
  slots: WindowSlot[];
  bucketMs: number;
  startTs: number;
  endTs: number;
  priceLevels: number[];
  /** Height of one heatmap row in price units. */
  step: number;
  liq: LiqCell[];
  liqMax: number;
  candles: (Candle | null)[];
  /** Cumulative net long / net short per slot as [open, high, low, close]. */
  netLongCum: (Ohlc | null)[];
  netShortCum: (Ohlc | null)[];
  /** Cumulative aggregated spot volume delta (buy − sell, coin) per slot; null where no snapshot carries it. */
  spotCvdCum: (Ohlc | null)[];
  /** True when at least one slot has spot flow data (the pane is only drawn then). */
  hasSpotFlow: boolean;
  /** Order-book heatmap on the same slots, when loaded for this view. */
  book: BookHeatmap | null;
  lastClose: number | null;
}

/** The book heatmap belongs to the chart data when it was built for the same anchor, period and slot count. */
export function bookMatches(d: ChartData, book: BookHeatmap | null, date: string, time: string, period: PeriodKey): boolean {
  if (!book || book.date !== date || book.time !== time) return false;
  if (book.hours !== period) return false;
  return book.slots.length === d.slots.length;
}

export function fromPeriod(v: PeriodView): ChartData {
  const lastCandle = [...v.candles].reverse().find((c) => c != null) ?? null;
  return {
    slots: v.slots,
    bucketMs: v.bucketMs,
    startTs: v.startTs,
    endTs: v.endTs,
    priceLevels: v.priceLevels,
    step: v.binSize,
    liq: v.liq,
    liqMax: v.liqMax,
    candles: v.candles,
    netLongCum: v.netLongCum,
    netShortCum: v.netShortCum,
    spotCvdCum: v.spotCvdCum ?? [],
    hasSpotFlow: (v.spotCvdCum ?? []).some((o) => o != null),
    book: null,
    lastClose: lastCandle?.close ?? null,
  };
}

/** Slot (x index) containing a bar timestamp, or -1 when outside the chart. */
export function slotIndexFor(d: ChartData, ts: number): number {
  if (!d.slots.length) return -1;
  const i = Math.floor((ts - d.startTs) / d.bucketMs);
  return i >= 0 && i < d.slots.length ? i : -1;
}
