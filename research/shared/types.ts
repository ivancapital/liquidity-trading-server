/**
 * Types shared between the server (CSV reader / API) and the client (chart UI).
 *
 * Data origin: liquidity-quote-server `saveBarsInfo` writes two CSV files per UTC day:
 *   <exchange>_<symbol>_<timeframe>_<YYYY-MM-DD>.csv       one OHLCV row per 5m bar
 *   <exchange>_<symbol>_<timeframe>_<YYYY-MM-DD>-info.csv  one JSON snapshot per 5m bar
 *
 * Time strings inside the files are the saver machine's local time (UTC+2 for the
 * downloaded range). The server converts them to UTC epoch milliseconds using the
 * order-book timestamp embedded in each snapshot, so clients never need to care.
 */

export interface Candle {
  /** Bar open time as written in the CSV (saver-local wall clock). */
  time: string;
  /** Bar open time, UTC epoch milliseconds. */
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Base-asset volume (BTC) from Binance klines. */
  volume: number;
  /** Number of trades from Binance klines. */
  trades: number;
}

export interface NetPositions {
  /** Net long positions as reported by Coinglass `net_positions_v2` (column 1). */
  netLong: number;
  /** Net short positions as reported by Coinglass `net_positions_v2` (column 2). */
  netShort: number;
}

/** Spot taker buy / sell volume of one bar (coin), aggregated by Coinglass over 8 spot exchanges. */
export interface SpotFlow {
  buy: number;
  sell: number;
}

/** One x-axis slot of the heatmap window. */
export interface WindowSlot {
  time: string;
  timestamp: number;
}

/** A liquidation heat cell: [xIndex (0 = oldest slot), yIndex (into priceLevels), USD millions]. */
export type LiqCell = [number, number, number];

/** Aggregated order-book level: [price, size]. */
export type OrderBookLevel = [number, number];

export interface DaySummary {
  /** UTC date that names the CSV file, e.g. "2026-08-07". */
  date: string;
  snapshotCount: number;
  firstTime: string;
  lastTime: string;
}

export interface DaysResponse {
  exchange: string;
  symbol: string;
  timeframe: number;
  days: DaySummary[];
}

export interface SnapshotTimesResponse {
  date: string;
  times: WindowSlot[];
}

/**
 * Where the heatmap columns of a view come from:
 * 'snapshot' = a snapshot's own backward view over its full length (Coinglass revises earlier bars);
 *              a period is covered by consecutive snapshots read end to end,
 * 'asof'     = each column is the newest column of the snapshot taken at that bar (what was known then).
 */
export type HistorySource = 'snapshot' | 'asof';

export interface SnapshotView {
  exchange: string;
  symbol: string;
  history: HistorySource;
  /** Snapshots that contributed heatmap columns (1 for 'snapshot', up to windowSize for 'asof'). */
  historySnapshots: number;
  /** Bar length in seconds (300 = 5m). */
  timeframe: number;
  /** Bars held by this snapshot (30, 150, ...): its own length, not a fixed count. */
  windowSize: number;
  /** File date the snapshot was read from. */
  date: string;
  /** Snapshot (newest bar) time string as stored in the CSV. */
  time: string;
  /** Snapshot (newest bar) open time, UTC epoch ms. */
  timestamp: number;
  /** Offset (minutes) between the CSV wall-clock strings and UTC for this snapshot. */
  sourceOffsetMinutes: number;
  /** Price levels of the heatmap rows (ascending). */
  priceLevels: number[];
  liq: LiqCell[];
  /** Largest cell value in the window (USD millions). */
  liqMax: number;
  /** Total liquidation leverage in the window (USD millions). */
  liqTotal: number;
  slots: WindowSlot[];
  /** Aligned with `slots`; null when the bar is missing from the CSVs. */
  candles: (Candle | null)[];
  /** Aligned with `slots`; null when no snapshot exists for that bar. */
  netPositions: (NetPositions | null)[];
  /** Aligned with `slots`; null when the snapshot has no `aggSpot` (files before 2026-11-18). */
  spotFlow: (SpotFlow | null)[];
  /** Order-book levels captured with this snapshot (±5000 USD around close). */
  orderBook: OrderBookLevel[];
  /** Navigation helpers: neighbouring snapshots (may cross a day boundary). */
  prev: { date: string; time: string } | null;
  next: { date: string; time: string } | null;
}

export interface ApiError {
  error: string;
}

/** Open/high/low/close of a cumulative series inside one time bucket. */
export type Ohlc = [number, number, number, number];

/**
 * Order-book liquidity heatmap (`/api/book`): resting bid + ask size per price bin and x slot,
 * one order-book column per slot taken from the snapshot recorded at that bar (period views: the
 * last snapshot inside the bucket). Slots match the snapshot / period view with the same anchor.
 */
export interface BookHeatmap {
  date: string;
  time: string;
  /** Period length, or null for the raw snapshot window. */
  hours: PeriodHours | null;
  slots: WindowSlot[];
  bucketMs: number;
  /** Price bin centres (ascending). */
  priceLevels: number[];
  binSize: number;
  /** [xIndex, yIndex, size in coin]. */
  cells: LiqCell[];
  max: number;
  /** Slots that had an order-book column. */
  columns: number;
}

/** Selectable chart periods in hours. */
export const PERIOD_HOURS = [24, 48, 72, 168, 336, 720] as const;
export type PeriodHours = (typeof PERIOD_HOURS)[number];

/**
 * Many snapshots stitched into one history heatmap: each x bucket shows the liquidation
 * levels as they stood at the last snapshot inside the bucket, re-binned onto a common
 * price grid. Candles and net positions are aggregated per bucket.
 */
export interface PeriodView {
  exchange: string;
  symbol: string;
  hours: PeriodHours;
  /** 'asof': each column as it stood at that time; 'snapshot': consecutive snapshots, each at its full length, end to end. */
  history: HistorySource;
  /** Bucket length in ms (5m for 24h ... 2h for 1 month). */
  bucketMs: number;
  startTs: number;
  endTs: number;
  slots: WindowSlot[];
  /** Price bin centres (ascending). */
  priceLevels: number[];
  binSize: number;
  liq: LiqCell[];
  liqMax: number;
  candles: (Candle | null)[];
  /** Cumulative net long / net short (from 0 at the period start) as OHLC per bucket. */
  netLongCum: (Ohlc | null)[];
  netShortCum: (Ohlc | null)[];
  /** Per-bucket sums of the raw net position changes. */
  netPositions: (NetPositions | null)[];
  /** Per-bucket sums of aggregated spot buy / sell volume; null when no snapshot in the bucket carries it. */
  spotFlow: (SpotFlow | null)[];
  /** Cumulative spot volume delta (buy − sell, from 0 at the first bucket that has data) as OHLC per bucket. */
  spotCvdCum: (Ohlc | null)[];
  snapshotsUsed: number;
  /** 'snapshot' history: shortest and longest snapshot used, in bars. */
  tileBars: [number, number] | null;
  /** Anchor snapshot (the period ends at this bar). */
  date: string;
  time: string;
  timestamp: number;
}
