
import { ExchangeType, Timeframe, TradeType } from "../models/enums";
import { Bar } from "../models/public";
import { logger } from "../monitor/logger";
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";
import { floorDate } from "../utils/utilsHelper";

const _currentPrices: { [key: string]: number } = {};
// price refresh time per exchange + trade type
const _currentPricesUpdated: { [key: string]: number } = {};
// in-flight price refreshes, so concurrent callers share one request
const _pendingPriceUpdates: { [key: string]: Promise<void> } = {};
const _bars: { [key: string]: Bar[] } = {};
// in-flight bar downloads, shared by concurrent scripts asking for the same series
const _pendingBarUpdates: { [key: string]: Promise<void> } = {};
const _barsPriceUpdated: { [key: string]: number } = {};
const _barsVolumeUpdated: { [key: string]: number } = {};

const DATA_PRICE_OUTDATED_TIME = 30 * 1000; // 30 seconds
const DATA_VOLUME_OUTDATED_TIME = 5 * 60 * 1000; // 5 minutes

const TIMEFRAMES = Object.values(Timeframe).filter(value => typeof value == 'number') as Timeframe[];

/**
 * Refreshes all prices of an exchange market. With `maxAge` (ms), prices updated more recently are reused,
 * so many scripts on the same exchange do not each download the full price list.
 */
export const updateAllPrices = async (trade: LiquidityTradeBase, tradeType: TradeType, maxAge: number = 0): Promise<void> => {
  const pricesKey = getPricesKey(trade.exchange, tradeType);
  const updated = _currentPricesUpdated[pricesKey];

  if (maxAge > 0 && updated != null && Date.now() - updated <= maxAge)
    return;

  if (!_pendingPriceUpdates[pricesKey]) {
    _pendingPriceUpdates[pricesKey] = refreshAllPrices(trade, tradeType)
      .finally(() => delete _pendingPriceUpdates[pricesKey]);
  }

  return _pendingPriceUpdates[pricesKey];
}

const refreshAllPrices = async (trade: LiquidityTradeBase, tradeType: TradeType) => {
  try {
    const now = Date.now();
    const prices = await trade.mtsGetAllPrices(tradeType);

    for (const symbol of Object.keys(prices)) {
      const price = parseFloat(prices[symbol]);
      _currentPrices[getPriceDataKey(trade.exchange, tradeType, symbol)] = price;

      // update the last cached bar of every timeframe
      for (const timeframe of TIMEFRAMES) {
        const bars = _bars[getBarDataKey(trade.exchange, tradeType, symbol, timeframe)];
        if (!bars || bars.length == 0)
          continue;

        const lastBar = bars[bars.length - 1];
        if (floorDate(lastBar.timestamp, timeframe) != floorDate(now, timeframe))
          continue;

        lastBar.high = Math.max(lastBar.high, price);
        lastBar.low = Math.min(lastBar.low, price);
        lastBar.close = price;

        _barsPriceUpdated[getBarDataKey(trade.exchange, tradeType, symbol, timeframe)] = now;
      }
    }

    _currentPricesUpdated[getPricesKey(trade.exchange, tradeType)] = now;
  } catch (error) {
    logger.error(`[updateAllPrices] error ${error}`);
  }
}

export const getCachedCurrentPrice = async (trade: LiquidityTradeBase, tradeType: TradeType, symbol: string) => {
  const updated = _currentPricesUpdated[getPricesKey(trade.exchange, tradeType)];

  if (updated == null || Date.now() - updated > DATA_PRICE_OUTDATED_TIME) {
    await updateAllPrices(trade, tradeType);
  }

  return _currentPrices[getPriceDataKey(trade.exchange, tradeType, symbol)];
}

export const getCachedBars = async (trade: LiquidityTradeBase, tradeType: TradeType, symbol: string, timeframe: Timeframe,
                                    count: number, startIndex: number = 0, forceUpdate: boolean = false): Promise<Bar[]> => {
  const now = Date.now();
  const dataKey = getBarDataKey(trade.exchange, tradeType, symbol, timeframe);
  const priceUpdated = _barsPriceUpdated[dataKey];

  if (priceUpdated == null || now - priceUpdated > DATA_PRICE_OUTDATED_TIME ||
      (forceUpdate && now - _barsVolumeUpdated[dataKey] > DATA_VOLUME_OUTDATED_TIME)) {
    _pendingBarUpdates[dataKey] ??= (async () => {
      try {
        _bars[dataKey] = await trade.mtsGetBarsWithoutSubscription(tradeType, symbol, timeframe);
        _barsPriceUpdated[dataKey] = now;
        _barsVolumeUpdated[dataKey] = now;
      } catch (error) {
        logger.error(`[getCachedBars] error`, error);
      }
    })().finally(() => delete _pendingBarUpdates[dataKey]);

    await _pendingBarUpdates[dataKey];
  }

  const bars = _bars[dataKey] || [];

  return bars.filter((bar, index) => index >= bars.length - count - startIndex && index < Math.max(1, bars.length - startIndex));
}

// margin trades share spot market data
const getMarketType = (tradeType: TradeType) =>
  (tradeType == TradeType.CROSS_MARGIN || tradeType == TradeType.ISOLATED_MARGIN) ? TradeType.SPOT : tradeType;

const getPricesKey = (exchange: ExchangeType, tradeType: TradeType) => `${exchange}_${getMarketType(tradeType)}`;

const getBarDataKey = (exchange: ExchangeType, tradeType: TradeType, symbol: string, timeframe: Timeframe) =>
  `${exchange}_${getMarketType(tradeType)}_${symbol}_${timeframe}`;

const getPriceDataKey = (exchange: ExchangeType, tradeType: TradeType, symbol: string) =>
  `${exchange}_${getMarketType(tradeType)}_${symbol}`;
