import axios from "axios";

import { Timeframe } from '../models/enums';
import { logger } from '../monitor/logger';
import { findHeatmapWall, HeatmapWall, nearestLevelIndex, newWallVolume, sweptVolumeSinceWall } from '../scripts/heatmap';
import { convertToCoinglassTimeframeString, getCoinglassErrorMessage } from '../utils/convertHelper';

const API_BASE_URL = "https://open-api-v4.coinglass.com";

// coinglass has three heatmap models; their volumes cannot be compared with each other
const LIQUIDATION_HEATMAP_URL = "api/futures/liquidation/heatmap/model1";
const LIQUIDATION_HEATMAP_CACHE_SECONDS = 5;

type CacheEntry = { data: any, time: number };

// cache name -> `${exchange}.${symbol}.${timeframe}` -> entry
const _caches: { [name: string]: { [key: string]: CacheEntry } } = {};

var _initSuccess = false;

export const startCoinglassService = async () => {
  if (_initSuccess) {
    logger.warn(`coinglass service is already started.`);
    return;
  }

  _initSuccess = true;
};

const requestCoinglassApi = async (url: string, params: { [key: string]: string }) => {
  const response = await axios.get(`${API_BASE_URL}/${url}`, {
    params,
    headers: {
      'CG-API-KEY': process.env.COINGLASS_API_KEY,
      'Content-Type': 'application/json'
    },
    // API errors are reported in the body
    validateStatus: () => true,
    timeout: 60000,
  });

  const data = response.data;
  if (data?.code != '0') {
    const error = `message = ${getCoinglassErrorMessage(parseInt(data?.code))} code=${data?.code} msg=${data?.msg}`;
    logger.error(`[requestCoinglassApi] error. ${error} ${url} ${JSON.stringify(params)}`);
    throw error;
  }

  return data.data;
}

/** Returns cached data for `key`, refreshing it with `fetch` when it is older than `maxAgeSeconds`. */
const getCached = async (cacheName: string, key: string, maxAgeSeconds: number, fetch: (now: number) => Promise<any>) => {
  const cache = _caches[cacheName] ??= {};
  const now = Date.now() / 1000;

  if (!cache[key] || now - cache[key].time >= maxAgeSeconds) {
    cache[key] = { data: await fetch(now), time: now };
  }

  return cache[key].data;
}

// value at `index` bars back from the latest
const getFromEnd = (series: any[], index: number, field: string | number) => {
  const reverseIndex = series.length - 1 - index;

  return reverseIndex < 0 ? 0 : series[reverseIndex][field];
}

const getHistorySerie = async (cacheName: string, url: string, exchange: string, symbol: string, timeframe: Timeframe, limit: number) => {
  return getCached(cacheName, `${exchange}.${symbol}.${timeframe}`, timeframe, () => requestCoinglassApi(url, {
    exchange,
    symbol,
    interval: convertToCoinglassTimeframeString(timeframe),
    limit: limit.toString()
  }));
}

// the api spells exchanges "Binance", "OKX"
const toExchangeParam = (exchange: string) =>
  exchange.toLowerCase() == "okx" ? "OKX" : exchange[0].toUpperCase() + exchange.slice(1);

/** Query of a time range in unix seconds, both ends included. The api takes milliseconds and excludes `end_time`. */
const timeRangeParams = (startTime: number, endTime: number) => ({
  start_time: (startTime * 1000).toString(),
  end_time: (endTime * 1000 + 999).toString(),
});

/**
 * Liquidation heatmap on 15 minute bars for M15 and on 5 minute bars for every other timeframe.
 * - prices: [time (unix seconds), open, high, low, close, volume] per column, oldest first
 * - y: price levels in ascending order
 * - liq: [column index, level index, volume]
 */
export const getLiquidationHeatMap = async (exchange: string, symbol: string, timeframe: Timeframe, useCache: boolean = true) => {
  const interval = timeframe == Timeframe.M15 ? Timeframe.M15 : Timeframe.M5;
  const maxAge = useCache ? LIQUIDATION_HEATMAP_CACHE_SECONDS : 0;

  return getCached("liquidationHeatmap", `${exchange}.${symbol}.${interval}`, maxAge, async () => {
    // the api has no interval parameter, the range decides the bar length
    const range = interval == Timeframe.M15 ? "3d" : "24h";
    const heatmap = await requestCoinglassApi(LIQUIDATION_HEATMAP_URL, { exchange: toExchangeParam(exchange), symbol, range });
    const prices: any[] = heatmap.price_candlesticks;

    if (!prices?.length)
      throw new Error(`liquidation heatmap is empty. ${exchange} ${symbol} ${range}`);

    // columns are looked up by position, so bars of another length would silently give wrong values
    const barLength = prices.length > 1 ? prices[prices.length - 1][0] - prices[prices.length - 2][0] : interval;
    if (barLength != interval)
      throw new Error(`liquidation heatmap has ${barLength}s bars instead of ${interval}s. ${exchange} ${symbol} ${range}`);

    return {
      prices,
      y: heatmap.y_axis,
      liq: heatmap.liquidation_leverage_data,
      lastPrice: Number(prices[prices.length - 1][4]),
    };
  });
}

/**
 * Order book snapshots between two times (unix seconds), as `data`: [time (unix seconds), bids, asks] with
 * [price, quantity] levels. 15 minute snapshots for M15, 5 minute ones for every other timeframe.
 */
export const getOrderbookHeatMap = async (exchange: string, symbol: string, timeframe: Timeframe, startTime: number, endTime: number) => {
  const data = await requestCoinglassApi("api/futures/orderbook/history", {
    exchange: toExchangeParam(exchange),
    symbol,
    interval: convertToCoinglassTimeframeString(timeframe == Timeframe.M15 ? Timeframe.M15 : Timeframe.M5),
    ...timeRangeParams(startTime, endTime),
  });

  return { data };
}

/** Net position changes between two times (unix seconds): [time (unix seconds), net long change, net short change], oldest first. */
export const getNetPositions = async (exchange: string, symbol: string, timeframe: Timeframe, startTime: number, endTime: number): Promise<number[][]> => {
  const rows = await requestCoinglassApi("api/futures/v2/net-position/history", {
    exchange: toExchangeParam(exchange),
    symbol,
    interval: convertToCoinglassTimeframeString(timeframe),
    ...timeRangeParams(startTime, endTime),
  });

  return rows.map(row => [row.time / 1000, row.net_long_change, row.net_short_change]);
}

const logAndRethrow = (name: string) => (error) => {
  logger.error(`[${name} error]`, error);
  throw error;
}

export const getCoinglassPriceHistory = async (exchange: string, symbol: string, timeframe: Timeframe, index: number = 0, limit: number = 500) => {
  const prices = await getHistorySerie("prices", "api/futures/price/history", exchange, symbol, timeframe, limit)
    .catch(logAndRethrow("getCoinglassPriceHistory"));

  return getFromEnd(prices, index, "close");
}

export const getCoinglassOpenInterest = async (exchange: string, symbol: string, timeframe: Timeframe, index: number = 0, limit: number = 500) => {
  const openInterests = await getHistorySerie("openInterests", "api/futures/open-interest/history", exchange, symbol, timeframe, limit)
    .catch(logAndRethrow("getCoinglassOpenInterest"));

  return getFromEnd(openInterests, index, "close");
}

export const getCoinglassFundingRate = async (exchange: string, symbol: string, timeframe: Timeframe, index: number = 0, limit: number = 500) => {
  const fundingRates = await getHistorySerie("fundingRates", "api/futures/funding-rate/history", exchange, symbol, timeframe, limit)
    .catch(logAndRethrow("getCoinglassFundingRate"));

  return getFromEnd(fundingRates, index, "close");
}

export const getCoinglassTakerBuySellVolume = async (exchange: string, symbol: string, timeframe: Timeframe, isBuy: boolean, index: number = 0, limit: number = 500) => {
  const takerBuySells = await getHistorySerie("takerBuySells", "api/futures/v2/taker-buy-sell-volume/history", exchange, symbol, timeframe, limit)
    .catch(logAndRethrow("getCoinglassTakerBuySellVolume"));

  return getFromEnd(takerBuySells, index, isBuy ? "taker_buy_volume_usd" : "taker_sell_volume_usd");
}

/**
 * With `barTime` (unix seconds) index 0 is the bar that opened then instead of the latest entry, which is the bar
 * still forming. A series cached while that bar was forming holds a partial value for it and is fetched again.
 */
export const getCoinglassNetLongShortChange = async (exchange: string, symbol: string, timeframe: Timeframe, isLong: boolean, index: number = 0, limit: number = 100, barTime?: number) => {
  const maxAge = barTime == null ? timeframe : Math.max(0, Math.min(timeframe, Date.now() / 1000 - (barTime + timeframe)));

  const netPositions = await getCached("netPositions", `${exchange}.${symbol}.${timeframe}`, maxAge, (now) => {
    const end = Math.round(now);
    return getNetPositions(exchange, symbol, timeframe, end - timeframe * limit, end);
  }).catch(logAndRethrow("getCoinglassNetLongShortChange"));

  if (barTime == null)
    return getFromEnd(netPositions, index, isLong ? 1 : 2);

  const row = getTimedIndex(netPositions.map(entry => Number(entry[0])), barTime, "net positions") - index;

  return row < 0 ? 0 : netPositions[row][isLong ? 1 : 2];
}

/**
 * Position in a series ordered by time (unix seconds) of the bar that opened at `barTime`. Coinglass can be late
 * with a bar: then the latest entry before it is used and a warning is logged.
 */
const getTimedIndex = (times: number[], barTime: number, name: string) => {
  var index = times.length - 1;

  while (index > 0 && times[index] > barTime)
    index--;

  if (times[index] != barTime)
    logger.warn(`[coinglass] ${name} has no entry for the bar at ${barTime}, using the one at ${times[index]}`);

  return index;
}

/** Heatmap column of the bar `index` bars back: from the latest column, or with `barTime` from the bar that opened then. */
const getHeatmapColumnIndex = (heatmap: any, index: number, barTime?: number) => {
  const latest = barTime == null
    ? heatmap.prices.length - 1
    : getTimedIndex(heatmap.prices.map(price => Number(price[0])), barTime, "liquidation heatmap");

  return latest - index;
}

const getCachedLiquidationHeatMap = (exchange: string, symbol: string, timeframe: Timeframe, cacheTimeout: number) => {
  return getCached("heatmap", `${exchange}.${symbol}.${timeframe}`, cacheTimeout, () =>
    getLiquidationHeatMap(exchange, symbol, timeframe)
  );
}

export const getCoinglassLiquidationLeverage = async (exchange: string, symbol: string, timeframe: Timeframe, startPrice: number, endPrice:number, index: number = 0, cacheTimeout: number = 0, barTime?: number) => {
  const heatmap = await getCachedLiquidationHeatMap(exchange, symbol, timeframe, cacheTimeout)
    .catch(logAndRethrow("getCoinglassLiquidationLeverage"));

  const xIndex = getHeatmapColumnIndex(heatmap, index, barTime);
  var yStartIndex = heatmap.y.findIndex(y => y >= startPrice) - 1;
  var yEndIndex = heatmap.y.findIndex(y => y >= endPrice);
  yStartIndex = yStartIndex < 0 ? 0 : yStartIndex;
  yEndIndex = yEndIndex == -1 ? heatmap.y.length - 1 : yEndIndex;

  return heatmap.liq
    .filter(l => l[0] == xIndex && l[1] >= yStartIndex && l[1] <= yEndIndex)
    .reduce((total, l) => total + l[2], 0);
}

/** Liquidation volume (USD) on every price level of the heatmap column `index` bars back (see `getHeatmapColumnIndex`). */
const getHeatmapColumn = (heatmap: any, index: number, barTime?: number): number[] => {
  const xIndex = getHeatmapColumnIndex(heatmap, index, barTime);
  const volumes: number[] = new Array(heatmap.y.length).fill(0);

  for (const l of heatmap.liq) {
    if (l[0] == xIndex && l[1] >= 0 && l[1] < volumes.length)
      volumes[l[1]] += l[2];
  }

  return volumes;
}

/**
 * Returns the nearest liquidity wall from `price` (see `findHeatmapWall`) in the heatmap column `index` bars back,
 * or null when there is none.
 */
export const getCoinglassLiquidationWall = async (exchange: string, symbol: string, timeframe: Timeframe, price: number, isSupport: boolean = true, index: number = 0, minLiquidityVolume: number = 0, cacheTimeout: number = 0, barTime?: number): Promise<HeatmapWall | null> => {
  const heatmap = await getCachedLiquidationHeatMap(exchange, symbol, timeframe, cacheTimeout)
    .catch(logAndRethrow("getCoinglassLiquidationWall"));

  return findHeatmapWall(heatmap.y.map(Number), getHeatmapColumn(heatmap, index, barTime), price, isSupport, minLiquidityVolume);
}

/** Returns the liquidation volume of the single price level closest to `price` in the heatmap column `index` bars back. */
export const getCoinglassLiquidationLevel = async (exchange: string, symbol: string, timeframe: Timeframe, price: number, index: number = 0, cacheTimeout: number = 0, barTime?: number) => {
  const heatmap = await getCachedLiquidationHeatMap(exchange, symbol, timeframe, cacheTimeout)
    .catch(logAndRethrow("getCoinglassLiquidationLevel"));

  const yIndex = nearestLevelIndex(heatmap.y.map(Number), price);

  return yIndex == -1 ? 0 : getHeatmapColumn(heatmap, index, barTime)[yIndex];
}

/**
 * Returns the total volume of the walls that newly appeared since the heatmap column `bars` columns back: the
 * support walls below `price` (`isSupport`) or the resistance walls above it, nearest first, up to `maxGap` (in
 * price) from the start of the nearest one. A wall is new when none of its price levels held volume in that older
 * column (see `newWallVolume`).
 */
export const getCoinglassLiquidationNewVolume = async (exchange: string, symbol: string, timeframe: Timeframe, price: number, isSupport: boolean, bars: number, maxGap: number, cacheTimeout: number = 0, barTime?: number) => {
  const heatmap = await getCachedLiquidationHeatMap(exchange, symbol, timeframe, cacheTimeout)
    .catch(logAndRethrow("getCoinglassLiquidationNewVolume"));

  // the heatmap does not reach that far back
  if (getHeatmapColumnIndex(heatmap, bars, barTime) < 0)
    return 0;

  const levels = heatmap.y.map(Number);

  return newWallVolume(levels, getHeatmapColumn(heatmap, 0, barTime), levels, getHeatmapColumn(heatmap, bars, barTime), price, isSupport, maxGap);
}

/**
 * Returns the liquidation volume that was taken out since the heatmap column `bars` columns back: the volume lost by
 * the levels between `price` and the start of the wall that was nearest to the close of that older bar, the support
 * wall below it (`isSupport`) or the resistance wall above it (see `sweptVolumeSinceWall`).
 */
export const getCoinglassLiquidationSweptVolume = async (exchange: string, symbol: string, timeframe: Timeframe, price: number, isSupport: boolean, bars: number, cacheTimeout: number = 0, barTime?: number) => {
  const heatmap = await getCachedLiquidationHeatMap(exchange, symbol, timeframe, cacheTimeout)
    .catch(logAndRethrow("getCoinglassLiquidationSweptVolume"));

  const levels = heatmap.y.map(Number);
  const oldBar = heatmap.prices[getHeatmapColumnIndex(heatmap, bars, barTime)];

  // the heatmap does not reach that far back
  if (oldBar == null)
    return 0;

  return sweptVolumeSinceWall(levels, getHeatmapColumn(heatmap, 0, barTime), levels, getHeatmapColumn(heatmap, bars, barTime), Number(oldBar[4]), price, isSupport);
}

/**
 * Returns the start price of the nearest liquidity wall from `currentPrice` whose total volume is at least `minLiquidityVolume`.
 * A wall is a run of continuous price levels with liquidations. Support walls are searched downward, resistance walls upward.
 * Returns 0 when no such wall exists.
 */
export const getCoinglassLiquidationWallPrice = async (exchange: string, symbol: string, timeframe: Timeframe, currentPrice: number, minLiquidityVolume: number, isSupport: boolean = true, cacheTimeout: number = 0, barTime?: number) => {
  const heatmap = await getCachedLiquidationHeatMap(exchange, symbol, timeframe, cacheTimeout)
    .catch(logAndRethrow("getCoinglassLiquidationWallPrice"));

  // liquidation volume per yIndex of the latest bar
  const xIndex = getHeatmapColumnIndex(heatmap, 0, barTime);
  const volumes: number[] = new Array(heatmap.y.length).fill(0);
  heatmap.liq
    .filter(l => l[0] == xIndex)
    .forEach(l => volumes[l[1]] += l[2]);

  // walk away from the current price; y is sorted ascending
  const step = isSupport ? -1 : 1;
  var yIndex = heatmap.y.findIndex(y => y >= currentPrice);
  if (isSupport)
    yIndex = yIndex == -1 ? heatmap.y.length - 1 : (heatmap.y[yIndex] > currentPrice ? yIndex - 1 : yIndex);

  var wallStart = -1;
  var wallVolume = 0;

  for (; yIndex >= 0 && yIndex < heatmap.y.length; yIndex += step) {
    if (volumes[yIndex] <= 0) {
      wallStart = -1;
      wallVolume = 0;
      continue;
    }

    if (wallStart == -1)
      wallStart = yIndex;

    wallVolume += volumes[yIndex];
    if (wallVolume >= minLiquidityVolume)
      return heatmap.y[wallStart];
  }

  return 0;
}
