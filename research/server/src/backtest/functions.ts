import { config } from '../config.js';
import { formatNaive } from '../data/time.js';
import { denseColumns } from '../data/infoFormat.js';
import { windowLength, type RawInfo } from '../data/infoStore.js';
import {
  flagArgument,
  hasArgument,
  numberArgument,
  ScriptError,
  textArgument,
  toBoolean,
  toNumber,
  toText,
  type ScriptFunctionTable,
  type ScriptValue,
} from '../../../../source/scripts/language.js';
import {
  mtsGetBBDeviation,
  mtsGetBBHeightAverage,
  mtsGetBBLastCrossHeightChange,
  mtsGetBBLastDownCrossIndex,
  mtsGetBBLastMainCrossIndex,
  mtsGetBBLastUpCrossIndex,
  mtsGetBollingerBandsValue,
  mtsGetBollingerBandsValues,
  mtsGetCorelation,
  mtsGetMovingAverageValue,
} from '../../../../source/scripts/indicator.js';
import { DEFAULT_NEW_WALL_MAX_GAP, findHeatmapWall, nearestLevelIndex, newWallVolume, sweptVolumeSinceWall, type HeatmapWall } from '../../../../source/scripts/heatmap.js';
import type { Bar } from '../../../../source/models/public.js';
import type { OrderSide, SimAccount } from './account.js';
import { barMs, heatmapStartTs, netPositionsOf, olderHeatmap, snapshotOf, type SeriesBar } from './market.js';

/**
 * Backtest versions of the script functions (source/scripts/discover.ts) and commands
 * (source/scripts/execute.ts). They take the same parameters and return the same kind of value, but read
 * the local 5m history and a simulated account instead of the exchange and Coinglass.
 *
 * A function added to the live tables has to be added here too; until then a script using it stops
 * with "unknown function".
 */

/** The script asked for something the local history does not contain. Always stops the run. */
export class DataError extends ScriptError {
  readonly missingData = true;
}

/** The local history has no snapshot for a bar inside its range. Can be skipped with `skipMissingSnapshots`. */
export class MissingSnapshotError extends DataError {}

export interface ScriptEnv {
  bars: SeriesBar[];
  /** Index of the bar the script is running on; bar index 0 of the script. */
  cursor: number;
  account: SimAccount;
  /** Cleared by `enable_script(false)`. */
  running: boolean;
  log: (level: string, message: string) => void;
}

const MAX_BAR_COUNT = 150;
/** Liquidation leverage is stored in USD millions; the live heatmap reports USD. */
const USD_PER_STORED_UNIT = 1_000_000;
/** The saver keeps order book levels within this distance of the bar close. */
const ORDER_BOOK_RANGE = 5000;

/** Script timeframes and their length in seconds. */
const TIMEFRAMES: Record<string, number> = { m1: 60, m5: 300, m15: 900, m30: 1800, h1: 3600, h2: 7200, h4: 14400, h6: 21600, h12: 43200, d1: 86400 };
const LOCAL_TIMEFRAME = 'm5';
const SIDES = ['BUY', 'SELL', 'BOTH'];
const LOG_LEVELS = ['DEBUG', 'INFO', 'WARNING', 'ERROR'];
const WALL_FIELDS = ['start', 'end', 'volume'];

const utc = (ts: number) => `${formatNaive(ts).slice(0, 16)} UTC`;

const unavailable = (name: string, why: string) => () => {
  throw new DataError(`${name} is not available in a backtest: ${why}`);
};

// ---- parameter helpers ----

const timeframeName = (params: ScriptValue[], i: number): string => {
  const text = textArgument(params, i).toLowerCase();
  if (!(text in TIMEFRAMES)) throw new ScriptError(`invalid timeframe '${text}'`);
  return text;
};

/**
 * Bar length in ms of a price timeframe. Timeframes above the local one are built from the local bars
 * (see `higherBars`), so they must be a whole number of local bars; shorter ones do not exist locally.
 */
const timeframeAt = (params: ScriptValue[], i: number): number => {
  const text = timeframeName(params, i);
  const seconds = TIMEFRAMES[text];
  if (seconds < config.timeframe || seconds % config.timeframe !== 0)
    throw new DataError(`timeframe ${text} is not available in a backtest: the local history has ${LOCAL_TIMEFRAME} bars, which only build ${LOCAL_TIMEFRAME} and longer timeframes`);
  return seconds * 1000;
};

/** For the values saved once per local bar (heatmap, net positions): only the local timeframe exists. */
const snapshotTimeframeAt = (params: ScriptValue[], i: number): void => {
  const text = timeframeName(params, i);
  if (text !== LOCAL_TIMEFRAME) throw new DataError(`timeframe ${text} is not available here in a backtest: the local snapshots are saved per ${LOCAL_TIMEFRAME} bar`);
};

const symbolAt = (params: ScriptValue[], i: number): string => {
  const symbol = textArgument(params, i, config.symbol);
  if (symbol !== config.symbol) throw new DataError(`symbol ${symbol} is not available in a backtest: the local history only has ${config.symbol}`);
  return symbol;
};

const exchangeAt = (params: ScriptValue[], i: number): void => {
  const exchange = textArgument(params, i, config.exchange).toLowerCase();
  if (exchange !== config.exchange) throw new DataError(`exchange ${exchange} is not available in a backtest: the local history only has ${config.exchange}`);
};

/** "" = both sides, as in the live tables. */
const sideAt = (params: ScriptValue[], i: number): OrderSide | 'BOTH' => {
  const text = textArgument(params, i).toUpperCase();
  if (text === '') return 'BOTH';
  if (!SIDES.includes(text)) throw new ScriptError(`invalid order side '${textArgument(params, i)}'`);
  return text as OrderSide | 'BOTH';
};

/** A "SYMBOL1,SYMBOL2" filter matches when it is empty or contains the local symbol. */
const coversSymbol = (symbols: string) => symbols === '' || symbols.includes(config.symbol);

// ---- value functions ----

export function createFunctions(env: ScriptEnv): ScriptFunctionTable {
  const { account } = env;
  const current = () => env.bars[env.cursor];

  const toBar = (b: SeriesBar): Bar => ({ open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, timestamp: b.ts });

  /** Bars of a higher timeframe as of the current bar, newest first; rebuilt when the cursor moves. */
  const higherCache = new Map<number, { cursor: number; bars: Bar[]; next: number }>();

  /**
   * At least `needed` complete bars of a timeframe above the local one, newest first, built from the local
   * bars up to the cursor. Bars are aligned to UTC like exchange bars. The newest one holds the local bars
   * closed so far, so it is the forming bar until its last local bar has closed. Fewer than `needed + 1`
   * bars come back when the history is too short (the oldest one may then be cut off by its start).
   */
  const higherBars = (tfMs: number, needed: number): Bar[] => {
    let cached = higherCache.get(tfMs);
    if (!cached || cached.cursor !== env.cursor) {
      cached = { cursor: env.cursor, bars: [], next: env.cursor };
      higherCache.set(tfMs, cached);
    }
    while (cached.next >= 0 && cached.bars.length <= needed) {
      const b = env.bars[cached.next--];
      const start = Math.floor(b.ts / tfMs) * tfMs;
      const oldest = cached.bars[cached.bars.length - 1];
      if (oldest && oldest.timestamp === start) {
        oldest.open = b.open;
        oldest.high = Math.max(oldest.high, b.high);
        oldest.low = Math.min(oldest.low, b.low);
        oldest.volume += b.volume;
      } else {
        cached.bars.push({ open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, timestamp: start });
      }
    }
    return cached.bars;
  };

  /** Same window as `getCachedBars`: `count` bars ending `startIndex` bars back, oldest first. */
  const barsBack = (count: number, startIndex = 0, tfMs = barMs()): Bar[] => {
    if (!(count >= 0) || !(startIndex >= 0)) throw new ScriptError(`invalid bar range (count ${count}, start index ${startIndex})`);
    if (tfMs !== barMs()) {
      const skip = Math.trunc(startIndex);
      const total = Math.trunc(count) + skip;
      const all = higherBars(tfMs, total);
      if (all.length <= total)
        throw new DataError(
          `the script needs ${count} ${tfMs / 60000}-minute bar(s) starting ${startIndex} bar(s) back, but the local history only builds ${Math.max(0, all.length - 1)} complete one(s) up to ${utc(current().ts)}`,
        );
      return all.slice(skip, total).reverse().map((bar) => ({ ...bar }));
    }
    const length = env.cursor + 1;
    const from = length - Math.trunc(count) - Math.trunc(startIndex);
    if (from < 0)
      throw new DataError(
        `the script needs ${count} bar(s) starting ${startIndex} bar(s) back, but the local history only has ${length} bar(s) up to ${utc(current().ts)}`,
      );
    return env.bars.slice(from, Math.max(1, length - Math.trunc(startIndex))).map(toBar);
  };

  /** The local bar `index` bars back (0 = the bar the script runs on). */
  const seriesBarBack = (index: number): SeriesBar => {
    const i = env.cursor - Math.trunc(index);
    if (!(index >= 0) || i < 0)
      throw new DataError(`bar index ${index} is outside the local history (${env.cursor + 1} bar(s) up to ${utc(current().ts)})`);
    return env.bars[i];
  };

  const snapshotAt = (bar: SeriesBar): RawInfo => {
    const raw = snapshotOf(bar);
    if (!raw) throw new MissingSnapshotError(`the local history has no heatmap snapshot for the bar at ${utc(bar.ts)}`);
    return raw;
  };

  /**
   * The heatmap column `index` bars back, as of the bar the script runs on: its snapshot, over the snapshot's
   * own full length. An index past that length is read from the consecutive older snapshots.
   */
  const heatmapColumnAt = (rawIndex: number, name: string): { heatmap: RawInfo; column: number } => {
    const index = Math.trunc(rawIndex);
    if (index < 0) throw new ScriptError(`[${name}] invalid index ${index}`);

    const bar = current();
    const heatmap = snapshotAt(bar);
    if (index < windowLength(heatmap)) return { heatmap, column: index };

    const older = olderHeatmap(bar, index);
    if (!older) {
      const wanted = bar.ts - index * barMs();
      const start = heatmapStartTs();
      if (start === undefined || wanted < start)
        throw new DataError(`${name} index ${index} asks for the heatmap at ${utc(wanted)}, before the local history starts${start === undefined ? '' : ` (${utc(start)})`}`);
      throw new MissingSnapshotError(`the local history has no heatmap snapshot covering the bar at ${utc(wanted)} (${name} index ${index})`);
    }
    return { heatmap: older.raw, column: older.barsBack };
  };

  /** Columns already built by `columnVolumes`, per snapshot: a script may read the same column many times per bar. */
  const columnCache = new WeakMap<RawInfo, Map<number, number[]>>();

  /** Liquidation volume (USD) on every price level of one heatmap column. The array is shared: do not change it. */
  const columnVolumes = (heatmap: RawInfo, column: number): number[] => {
    let columns = columnCache.get(heatmap);
    if (!columns) columnCache.set(heatmap, (columns = new Map()));
    let volumes = columns.get(column);
    if (!volumes) {
      volumes = new Array<number>(heatmap.y.length).fill(0);
      const stored = denseColumns(heatmap);
      if (stored) {
        // format 2 snapshot: the column is stored as it is needed here, in 0.1 USD M per level
        const levels = stored[column] ?? [];
        const count = Math.min(levels.length, volumes.length);
        for (let y = 0; y < count; y++) {
          if (levels[y]) volumes[y] = (levels[y] / 10) * USD_PER_STORED_UNIT;
        }
      } else {
        const liq = heatmap.liq;
        for (let i = 0; i < liq.length; i++) {
          const cell = liq[i];
          if (cell[0] !== column) continue;
          const y = cell[1];
          if (y >= 0 && y < volumes.length) volumes[y] += cell[2] * USD_PER_STORED_UNIT;
        }
      }
      columns.set(column, volumes);
    }
    return volumes;
  };

  /**
   * The current heatmap column and the one `bars` bars back, each as price levels and their volumes. The older
   * column comes from an older snapshot when it is past this snapshot's length; that one may be on another price grid.
   */
  const columnsSince = (rawBars: number, name: string) => {
    const bars = Math.trunc(rawBars);
    if (bars < 0) throw new ScriptError(`[${name}] invalid bars ${bars}`);

    const now = heatmapColumnAt(0, name);
    const old = heatmapColumnAt(bars, name);
    return {
      bars,
      levels: now.heatmap.y,
      volumes: columnVolumes(now.heatmap, now.column),
      oldLevels: old.heatmap.y,
      oldVolumes: columnVolumes(old.heatmap, old.column),
    };
  };

  const positions = (symbols: string, side: OrderSide | 'BOTH') => {
    const p = account.position;
    if (!p || !coversSymbol(symbols) || (side !== 'BOTH' && p.side !== side)) return [];
    return [
      {
        symbol: config.symbol,
        size: p.size,
        amount: p.size * account.price * (p.side === 'BUY' ? 1 : -1),
        side: p.side,
        entryPrice: p.entryPrice,
        marketPrice: account.price,
        liquidationPrice: 0,
        unRealizedProfit: account.unrealized(),
        maxNotionalValue: 0,
        leverage: account.leverage,
        updateTime: p.updateTime,
      },
    ];
  };

  // (timeframe, index = 0, symbol)
  const barField = (getValue: (bar: Bar) => number) => (params: ScriptValue[]) => {
    const tf = timeframeAt(params, 0);
    symbolAt(params, 2);
    return getValue(barsBack(1, numberArgument(params, 1, 0), tf)[0]);
  };

  // (timeframe, startIndex = 0, count = MAX_BAR_COUNT, symbol)
  const barRange = (aggregate: (...values: number[]) => number, field: 'open' | 'high' | 'low' | 'close') => (params: ScriptValue[]) => {
    const tf = timeframeAt(params, 0);
    symbolAt(params, 3);
    return aggregate(...barsBack(numberArgument(params, 2, MAX_BAR_COUNT), numberArgument(params, 1, 0), tf).map((bar) => bar[field]));
  };

  // (timeframe, period, multiplier, startIndex = 0, symbol) over the latest MAX_BAR_COUNT bars
  const bbCrossIndicator = (calculate: (bars: Bar[], period: number, multiplier: number, startIndex: number) => number) => (params: ScriptValue[]) => {
    const tf = timeframeAt(params, 0);
    symbolAt(params, 4);
    return calculate(barsBack(MAX_BAR_COUNT, 0, tf),numberArgument(params, 1), numberArgument(params, 2), numberArgument(params, 3, 0));
  };

  // (timeframe, period, multiplier, startIndex = 0, count, symbol)
  const bbDeviationExtreme = (isMin: boolean) => (params: ScriptValue[]) => {
    const tf = timeframeAt(params, 0);
    symbolAt(params, 5);
    const period = numberArgument(params, 1);
    const multiplier = numberArgument(params, 2);
    const startIndex = numberArgument(params, 3, 0);
    const count = numberArgument(params, 4);

    let extreme = isMin ? 1000 : -1000;
    for (let i = 0; i < count; i++) {
      const deviation = mtsGetBBDeviation(barsBack(period, startIndex + i, tf).map((bar) => (isMin ? bar.low : bar.high)), multiplier);
      extreme = isMin ? Math.min(extreme, deviation) : Math.max(extreme, deviation);
    }
    return extreme;
  };

  // (timeframe, index = 0, symbol, exchange)
  const netChange = (isLong: boolean) => (params: ScriptValue[]) => {
    snapshotTimeframeAt(params, 0);
    symbolAt(params, 2);
    exchangeAt(params, 3);
    const bar = seriesBarBack(numberArgument(params, 1, 0));
    const net = netPositionsOf(bar);
    if (!net) throw new MissingSnapshotError(`the local history has no net position data for the bar at ${utc(bar.ts)}`);
    return net[isLong ? 0 : 1];
  };

  return {
    // values
    current_symbol: () => config.symbol,
    current_price: (params) => {
      symbolAt(params, 0);
      return account.price;
    },
    price_change: (params) => {
      const tf = timeframeAt(params, 0);
      symbolAt(params, 2);
      const last = barsBack(1, numberArgument(params, 1, 1), tf)[0];
      return Math.round(((current().close - last.close) / last.close) * 100 * 100) / 100;
    },
    open: barField((bar) => bar.open),
    high: barField((bar) => bar.high),
    low: barField((bar) => bar.low),
    close: barField((bar) => bar.close),
    volume: barField((bar) => bar.volume),
    time: barField((bar) => bar.timestamp / 1000),

    // order book: only the Coinglass order book snapshot saved with each bar is local
    order_book_ask_quantity: unavailable('order_book_ask_quantity', 'the exchange order book is not part of the local history'),
    order_book_bid_quantity: unavailable('order_book_bid_quantity', 'the exchange order book is not part of the local history'),
    order_book_max_price: unavailable('order_book_max_price', 'the exchange order book is not part of the local history'),
    order_book_min_price: unavailable('order_book_min_price', 'the exchange order book is not part of the local history'),
    order_book_quantity: (params) => {
      // (startPrice, endPrice, symbol)
      const startPrice = numberArgument(params, 0, 0);
      const endPrice = numberArgument(params, 1, 0);
      symbolAt(params, 2);

      const bar = current();
      const lowest = bar.close - ORDER_BOOK_RANGE;
      const highest = bar.close + ORDER_BOOK_RANGE;
      if (startPrice < lowest || endPrice > highest)
        throw new DataError(
          `order_book_quantity(${startPrice}, ${endPrice}) is outside the saved order book: the local history keeps ${lowest.toFixed(1)} to ${highest.toFixed(1)} for the bar at ${utc(bar.ts)}`,
        );

      let quantity = 0;
      for (const [, levels] of snapshotAt(bar).ob ?? []) {
        for (const [price, amount] of levels) {
          if (Number(price) >= startPrice && Number(price) <= endPrice) quantity += amount;
        }
      }
      return quantity;
    },

    // bar ranges
    max_open: barRange(Math.max, 'open'),
    max_high: barRange(Math.max, 'high'),
    max_low: barRange(Math.max, 'low'),
    max_close: barRange(Math.max, 'close'),
    min_open: barRange(Math.min, 'open'),
    min_high: barRange(Math.min, 'high'),
    min_low: barRange(Math.min, 'low'),
    min_close: barRange(Math.min, 'close'),

    // indicators
    moving_average: (params) => {
      const tf = timeframeAt(params, 0);
      symbolAt(params, 3);
      const closes = barsBack(numberArgument(params, 1), numberArgument(params, 2, 0), tf).map((bar) => bar.close);
      return mtsGetMovingAverageValue(closes, closes.length);
    },
    bollinger_bands: (params) => {
      const tf = timeframeAt(params, 0);
      symbolAt(params, 5);
      const bars = barsBack(numberArgument(params, 1), numberArgument(params, 4, 0), tf);
      return mtsGetBollingerBandsValue(bars.map((bar) => bar.close), numberArgument(params, 2), numberArgument(params, 3));
    },
    bb_lc_up_index: bbCrossIndicator(mtsGetBBLastUpCrossIndex),
    bb_lc_main_index: (params) => {
      // (timeframe, period, startIndex = 0, symbol)
      const tf = timeframeAt(params, 0);
      symbolAt(params, 3);
      return mtsGetBBLastMainCrossIndex(barsBack(MAX_BAR_COUNT, 0, tf),numberArgument(params, 1), numberArgument(params, 2, 0));
    },
    bb_lc_down_index: bbCrossIndicator(mtsGetBBLastDownCrossIndex),
    bb_lc_height_change: bbCrossIndicator(mtsGetBBLastCrossHeightChange),
    bb_height: (params) => {
      const tf = timeframeAt(params, 0);
      symbolAt(params, 4);
      const closes = barsBack(numberArgument(params, 1), numberArgument(params, 3, 0), tf).map((bar) => bar.close);
      const [upper, , lower] = mtsGetBollingerBandsValues(closes, closes.length, numberArgument(params, 2));
      return upper - lower;
    },
    bb_height_average: (params) => {
      const tf = timeframeAt(params, 0);
      symbolAt(params, 5);
      const period = numberArgument(params, 1);
      const bars = barsBack(period + numberArgument(params, 4, 0) - 1, numberArgument(params, 3, 0), tf);
      return mtsGetBBHeightAverage(bars.map((bar) => bar.close), period, numberArgument(params, 2));
    },
    bb_min_deviation: bbDeviationExtreme(true),
    bb_max_deviation: bbDeviationExtreme(false),
    bb_deviation: (params) => {
      const tf = timeframeAt(params, 0);
      symbolAt(params, 4);
      const bars = barsBack(numberArgument(params, 1), numberArgument(params, 3, 0), tf);
      return mtsGetBBDeviation(bars.map((bar) => bar.close), numberArgument(params, 2));
    },
    corelation: (params) => {
      symbolAt(params, 0);
      symbolAt(params, 1);
      const tf = timeframeAt(params, 2);
      const closes = barsBack(numberArgument(params, 4, 500), numberArgument(params, 3, 0), tf).map((bar) => bar.close);
      return mtsGetCorelation(closes, closes);
    },

    // coinglass info
    open_interest: unavailable('open_interest', 'open interest is not part of the local history'),
    funding_rate: unavailable('funding_rate', 'funding rates are not part of the local history'),
    taker_buy_volume: unavailable('taker_buy_volume', 'taker volumes are not part of the local history'),
    taker_sell_volume: unavailable('taker_sell_volume', 'taker volumes are not part of the local history'),
    net_long_change: netChange(true),
    net_short_change: netChange(false),
    liquidation_leverage: (params) => {
      // (timeframe, startPrice, endPrice, index = 0, cacheTimeout = 0, symbol, exchange)
      snapshotTimeframeAt(params, 0);
      symbolAt(params, 5);
      exchangeAt(params, 6);
      const startPrice = numberArgument(params, 1);
      const endPrice = numberArgument(params, 2);
      const { heatmap, column } = heatmapColumnAt(numberArgument(params, 3, 0), 'liquidation_leverage');

      let yStart = heatmap.y.findIndex((y) => y >= startPrice) - 1;
      let yEnd = heatmap.y.findIndex((y) => y >= endPrice);
      yStart = yStart < 0 ? 0 : yStart;
      yEnd = yEnd === -1 ? heatmap.y.length - 1 : yEnd;

      const volumes = columnVolumes(heatmap, column);
      let total = 0;
      for (let y = yStart; y <= yEnd; y++) total += volumes[y];
      return total;
    },
    liquidation_price: (params) => {
      // (timeframe, currentPrice, minLiquidityVolume, isSupport = true, cacheTimeout = 0, symbol, exchange)
      snapshotTimeframeAt(params, 0);
      symbolAt(params, 5);
      exchangeAt(params, 6);
      const currentPrice = numberArgument(params, 1);
      const minLiquidityVolume = numberArgument(params, 2);
      const isSupport = flagArgument(params, 3);

      // liquidation volume per level of the latest bar; then walk away from the current price (y is ascending)
      const heatmap = snapshotAt(current());
      const volumes = columnVolumes(heatmap, 0);

      const step = isSupport ? -1 : 1;
      let yIndex = heatmap.y.findIndex((y) => y >= currentPrice);
      if (isSupport) yIndex = yIndex === -1 ? heatmap.y.length - 1 : heatmap.y[yIndex] > currentPrice ? yIndex - 1 : yIndex;

      let wallStart = -1;
      let wallVolume = 0;
      for (; yIndex >= 0 && yIndex < heatmap.y.length; yIndex += step) {
        if (volumes[yIndex] <= 0) {
          wallStart = -1;
          wallVolume = 0;
          continue;
        }
        if (wallStart === -1) wallStart = yIndex;
        wallVolume += volumes[yIndex];
        if (wallVolume >= minLiquidityVolume) return heatmap.y[wallStart];
      }
      return 0;
    },
    liquidation_wall: (params) => {
      // (timeframe, price, isSupport = true, field = "start", index = 0, minLiquidityVolume = 0, cacheTimeout = 0, symbol, exchange)
      snapshotTimeframeAt(params, 0);
      symbolAt(params, 7);
      exchangeAt(params, 8);
      const price = numberArgument(params, 1);
      const isSupport = flagArgument(params, 2);
      const field = textArgument(params, 3, 'start');
      if (!WALL_FIELDS.includes(field)) throw new ScriptError(`invalid wall field '${field}' (${WALL_FIELDS.join(', ')})`);

      const { heatmap, column } = heatmapColumnAt(numberArgument(params, 4, 0), 'liquidation_wall');
      const wall = findHeatmapWall(heatmap.y, columnVolumes(heatmap, column), price, isSupport, numberArgument(params, 5, 0));
      return wall == null ? 0 : wall[field as keyof HeatmapWall];
    },
    liquidation_new_volume: (params) => {
      // (timeframe, price, isSupport = true, bars, maxGap = 500, cacheTimeout = 0, symbol, exchange)
      snapshotTimeframeAt(params, 0);
      symbolAt(params, 6);
      exchangeAt(params, 7);
      const price = numberArgument(params, 1);
      const isSupport = flagArgument(params, 2);
      const maxGap = numberArgument(params, 4, DEFAULT_NEW_WALL_MAX_GAP);

      const { levels, volumes, oldLevels, oldVolumes } = columnsSince(numberArgument(params, 3), 'liquidation_new_volume');
      return newWallVolume(levels, volumes, oldLevels, oldVolumes, price, isSupport, maxGap);
    },
    liquidation_swept_volume: (params) => {
      // (timeframe, price, isSupport = true, bars, cacheTimeout = 0, symbol, exchange)
      snapshotTimeframeAt(params, 0);
      symbolAt(params, 5);
      exchangeAt(params, 6);
      const price = numberArgument(params, 1);
      const isSupport = flagArgument(params, 2);

      const { bars, levels, volumes, oldLevels, oldVolumes } = columnsSince(numberArgument(params, 3), 'liquidation_swept_volume');
      return sweptVolumeSinceWall(levels, volumes, oldLevels, oldVolumes, seriesBarBack(bars).close, price, isSupport);
    },
    liquidation_level: (params) => {
      // (timeframe, price, index = 0, cacheTimeout = 0, symbol, exchange)
      snapshotTimeframeAt(params, 0);
      symbolAt(params, 4);
      exchangeAt(params, 5);
      const price = numberArgument(params, 1);

      const { heatmap, column } = heatmapColumnAt(numberArgument(params, 2, 0), 'liquidation_level');
      const yIndex = nearestLevelIndex(heatmap.y, price);
      return yIndex === -1 ? 0 : columnVolumes(heatmap, column)[yIndex];
    },

    // account info: the simulated USDT futures wallet
    account_info: (params) => {
      const asset = textArgument(params, 0, 'USDT');
      const field = textArgument(params, 1, 'balance');
      if (asset !== 'USDT') throw new DataError(`account_info asset ${asset} is not available in a backtest: the simulated account only holds USDT`);

      const info: Record<string, ScriptValue> = {
        asset,
        balance: account.balance,
        crossWalletBalance: account.balance,
        crossUnPnl: account.unrealized(),
        availableBalance: account.available(),
        maxWithdrawAmount: account.available(),
        enabled: true,
      };
      if (!(field in info)) throw new ScriptError(`[account_info] unknown field '${field}'`);
      return info[field];
    },

    // positions
    position_pnl: (params) => {
      // (symbols, side = both, errorIfEmpty = true)
      const symbols = textArgument(params, 0);
      const side = sideAt(params, 1);
      const found = positions(symbols, side);
      if (found.length === 0 && flagArgument(params, 2)) throw new ScriptError(`[position_pnl] no positions found ${symbols} ${side}`);
      return found.reduce((total, position) => total + position.unRealizedProfit, 0);
    },
    position_count: (params) => positions(textArgument(params, 0), sideAt(params, 1)).length,
    position_quantity: (params) => {
      // (symbol, side = both, errorIfEmpty = true)
      const symbol = textArgument(params, 0);
      const side = sideAt(params, 1);
      const found = positions(symbol, side);
      if (found.length > 0) return found[0].size;
      if (flagArgument(params, 2)) throw new ScriptError(`[position_info] no positions found ${symbol} ${side} true`);
      return 0;
    },
    position_info: (params) => {
      // (symbol, field, side = both, errorIfEmpty = true)
      const symbol = textArgument(params, 0);
      const field = textArgument(params, 1);
      const side = sideAt(params, 2);
      const found = positions(symbol, side);
      if (found.length > 0) return (found[0] as Record<string, ScriptValue>)[field];
      if (flagArgument(params, 3)) throw new ScriptError(`[position_info] no positions found ${symbol} ${field} ${side} true`);
      return 0;
    },
    open_order_info: (params) => {
      // (symbol, field, side = both, price = 0, type, index, errorIfEmpty = true)
      const symbol = textArgument(params, 0);
      const field = textArgument(params, 1);
      const side = sideAt(params, 2);
      const price = numberArgument(params, 3, 0);
      const type = textArgument(params, 4).toUpperCase();
      const index = Math.trunc(numberArgument(params, 5, -1));
      const errorFlag = flagArgument(params, 6);

      const openOrders = coversSymbol(symbol) ? account.orders : [];
      if (openOrders.length === 0 && errorFlag)
        throw new ScriptError(`[open_order_info] no open orders found ${symbol} ${field} ${side} ${price} ${type} ${errorFlag}`);

      // sizes are summed over matching orders; other fields come from the first match
      let quantity = 0;
      let sum = 0;
      let i = 0;
      for (const order of openOrders) {
        if (side !== 'BOTH' && order.side !== side) continue;
        if (price !== 0 && order.price !== price) continue;
        if (type !== '' && order.type !== type) continue;

        const value = (order as unknown as Record<string, ScriptValue>)[field];
        if (i++ === index) return value;
        if (field !== 'originalSize' && field !== 'price' && index === -1) return value;

        quantity += order.originalSize;
        sum += order.originalSize * order.price;
      }
      return field === 'price' ? (quantity === 0 ? 0 : sum / quantity) : field === 'originalSize' ? quantity : 0;
    },

    // string functions
    merge_symbols: (params) => params.map(toText).join(','),
    concat_string: (params) => params.map(toText).join(''),
    to_upper: (params) => textArgument(params, 0).toUpperCase(),
    to_lower: (params) => textArgument(params, 0).toLowerCase(),
  };
}

// ---- commands ----

type Command = (params: ScriptValue[]) => void;

export function createCommands(env: ScriptEnv): { [name: string]: Command } {
  const { account } = env;

  const tradeSideAt = (params: ScriptValue[], i: number, command: string): OrderSide => {
    const side = sideAt(params, i);
    if (side === 'BOTH') throw new ScriptError(`${command} needs a buy or sell side`);
    return side;
  };

  /** Commands that target another script cannot be simulated; the current script is the only one. */
  const ownScriptOnly = (params: ScriptValue[], i: number, command: string) => {
    if (hasArgument(params, i)) throw new DataError(`${command} on another script (${textArgument(params, i)}) is not available in a backtest: only the script being tested runs`);
  };

  const symbolsCommand = (command: string): Command => (params) => {
    ownScriptOnly(params, 1, command);
    const symbols = textArgument(params, 0).split(',').map((s) => s.trim()).filter((s) => s !== '');
    const other = symbols.find((s) => s !== config.symbol);
    if (other) throw new DataError(`${command}: symbol ${other} is not available in a backtest: the local history only has ${config.symbol}`);
    env.log('INFO', `${command} ${symbols.join(',')} has no effect in a backtest`);
  };

  return {
    // execute_order(symbol, side, type, price, quantity, tpPrice = 0, slPrice = 0)
    execute_order: (params) => {
      symbolAt(params, 0);
      const side = tradeSideAt(params, 1, 'execute_order');
      const type = textArgument(params, 2).toUpperCase();
      const price = numberArgument(params, 3);
      const quantity = numberArgument(params, 4);
      const tpPrice = numberArgument(params, 5, 0);
      const slPrice = numberArgument(params, 6, 0);
      const closeSide: OrderSide = side === 'BUY' ? 'SELL' : 'BUY';

      account.placeOrder(side, type, price, quantity);
      env.log('INFO', `executeOrder ${side} ${type} ${price} ${quantity}`);

      // protective orders, as in the live command: take profit first, then stop
      if (tpPrice !== 0) account.placeOrder(closeSide, 'TAKE_PROFIT_MARKET', tpPrice, quantity);
      if (slPrice !== 0) account.placeOrder(closeSide, 'STOP_MARKET', slPrice, quantity);
    },

    execute_mexc_order: () => {
      throw new DataError('execute_mexc_order is not available in a backtest: it places orders through the MEXC browser extension');
    },

    // cancel_order(symbol, side = both, price = 0, filledQuantity = 0, isAlgo = false)
    cancel_order: (params) => {
      symbolAt(params, 0);
      const side = sideAt(params, 1);
      const price = numberArgument(params, 2, 0);
      const quantity = numberArgument(params, 3, 0);
      const isAlgo = flagArgument(params, 4, false);

      let cancelled = 0;
      if (side === 'BOTH') {
        cancelled = account.cancelAll(isAlgo);
      } else {
        for (const order of [...account.orders]) {
          if (order.side === side && (price === 0 || order.price === price) && (quantity === 0 || order.filledSize === quantity)) {
            account.cancelOrder(order.orderId);
            cancelled++;
          }
        }
      }
      env.log('INFO', `cancelOrder ${side} cancelled ${cancelled} order(s)`);
    },

    // close_positions(symbols, side = both, quantity = 0 (all), totalTP, totalSL)
    close_positions: (params) => {
      const symbols = textArgument(params, 0);
      const side = sideAt(params, 1);
      const quantity = numberArgument(params, 2, 0);
      const totalTP = hasArgument(params, 3) ? toNumber(params[3]) : null;
      const totalSL = hasArgument(params, 4) ? toNumber(params[4]) : null;

      const p = account.position;
      if (!p) {
        env.log('WARNING', `no positions to close ${symbols} ${side} ${quantity} ${totalTP} ${totalSL}`);
        return;
      }
      if (!coversSymbol(symbols) || (side !== 'BOTH' && p.side !== side)) return;

      const totalPnL = account.unrealized();
      if ((totalTP == null || totalPnL >= totalTP) && (totalSL == null || -totalPnL >= totalSL)) {
        account.closePosition(quantity, 'close_positions');
        env.log('INFO', `closePositions ${p.side} ${quantity === 0 ? 'all' : quantity} pnl=${totalPnL.toFixed(2)}`);
      }
    },

    // enable_script(enabled = false, scriptId = current)
    enable_script: (params) => {
      ownScriptOnly(params, 1, 'enable_script');
      env.running = params.length > 0 && toBoolean(params[0]);
      env.log('INFO', `enableScript enabled=${env.running}`);
    },

    set_symbols: symbolsCommand('set_symbols'),
    add_symbols: symbolsCommand('add_symbols'),
    remove_symbols: symbolsCommand('remove_symbols'),

    // add_log(message..., level = info)
    add_log: (params) => {
      const last = params.length > 0 ? toText(params[params.length - 1]).toUpperCase() : '';
      const hasLevel = LOG_LEVELS.includes(last);
      const message = (hasLevel ? params.slice(0, -1) : params).map((param) => ` ${toText(param)}`).join('');
      env.log(hasLevel ? last : 'INFO', `[user log]${message}`);
    },

    // the simulated clock only moves from bar to bar
    delay: () => {},

    send_telegram_message: (params) => {
      env.log('INFO', `[telegram not sent] ${params.slice(1).map(toText).join(' ')}`);
    },
  };
}
