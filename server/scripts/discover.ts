import { getCachedBars, getCachedCurrentPrice, updateAllPrices } from "../global/cache";
import { LiquidityFuturesAccount } from "../models/account";
import { LiquidityOrderSide, Timeframe, TradeType } from "../models/enums";
import { Bar } from "../models/public";
import { LiquidityPosition } from "../models/trade";
import { logger } from '../monitor/logger';
import { getCoinglassFundingRate, getCoinglassLiquidationLevel, getCoinglassLiquidationLeverage, getCoinglassLiquidationNewVolume, getCoinglassLiquidationSweptVolume, getCoinglassLiquidationWall, getCoinglassLiquidationWallPrice, getCoinglassNetLongShortChange, getCoinglassOpenInterest, getCoinglassTakerBuySellVolume, getOrderbookHeatMap } from "../services/coinglass";
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";
import { broadcastDataToSocketClients, DISCOVERY_SCRIPT_EVENT } from "../services/socket-api";
import { convertDiscoverTimeframeToTimeframe, convertToCoinglassExchangeString } from "../utils/convertHelper";
import { delay, floorDate } from "../utils/utilsHelper";
import { DEFAULT_NEW_WALL_MAX_GAP, HeatmapWall } from "./heatmap";
import { ControlFlow, createExecutionContext, describeScriptError, EvaluationContext, evaluateExpression, executeStatements, flagArgument,
  hasArgument, numberArgument, parseExpression, parseScript, runFunction, ScriptError, ScriptFunctionTable, ScriptProgram, ScriptValue,
  ScriptVariables, textArgument, toBoolean, toScriptError, toText } from "./language";
import { mtsGetBBDeviation, mtsGetBBHeightAverage, mtsGetBBLastCrossHeightChange, mtsGetBBLastDownCrossIndex, mtsGetBBLastMainCrossIndex,
  mtsGetBBLastUpCrossIndex, mtsGetBollingerBandsValue, mtsGetBollingerBandsValues, mtsGetCorelation, mtsGetMovingAverageValue } from "./indicator";

const REQUEST_DELAY_SECONDS = 2 * 1000; // 2 seconds
const MAX_BAR_COUNT = 150;
const DISCOVER_BATCH_SIZE = 20;
const WALL_FIELDS = ["start", "end", "volume"];

/**
 * A discovery script runs once per symbol. The top level statements and `function init` run first, then
 * `function main` runs and its return value, read as a boolean, decides whether the symbol is selected.
 * A script without a main function is a list of conditions: every statement that is a bare expression is a
 * condition and the symbol is selected by the first one that is true.
 */
export const mtsDiscoverSymbols = async (trade: LiquidityTradeBase, name: string, tradeType: TradeType, script: string, result: string,
                                          symbols: string[], variables: ScriptVariables) => {
  const filteredSymbols: string[] = [];
  var program: ScriptProgram;

  try {
    checkParameters(tradeType, result);

    var requestCount = 0;
    program = parseScript(script);

    await updateAllPrices(trade, tradeType);
    const symbolList = trade.mtsGetSymbolList(tradeType);

    for (const symbol of symbols) {
      if (!symbolList.includes(symbol))
        continue;

      const main = program.functions.main;
      var matched = false;

      const context = createExecutionContext(createEvaluationContext(trade, tradeType, symbol, variables), {
        userFunctions: program.functions,
        // without a main function the bare expressions of the top level are the conditions
        onExpression: main ? undefined : value => {
          if (value != true)
            return ControlFlow.Normal;

          matched = true;
          return ControlFlow.Return;
        },
      });

      await executeStatements(program.body, context);

      if (program.functions.init)
        await runFunction(context, "init");

      if (main)
        matched = toBoolean(await runFunction(context, "main"));

      if (matched)
        filteredSymbols.push(symbol);

      requestCount++;

      if (requestCount % DISCOVER_BATCH_SIZE == 0) {
        logger.info(`discovering symbols... ${name} total count = ${symbols.length} executed count = ${requestCount}`);
        await delay(REQUEST_DELAY_SECONDS);
        await updateAllPrices(trade, tradeType);
      }
    }
  } catch (e) {
    const error = `[mtsDiscoverSymbols] ${name} invalid condition script. error message=${describeScriptError(toScriptError(e), program)}`;
    logger.error(error);

    broadcastDataToSocketClients(DISCOVERY_SCRIPT_EVENT, { sessionId: trade.sessionId, name, error });
    return;
  }

  // build result
  const results: string[][] = [];

  try {
    const columns = JSON.parse(result);
    const expressions = Object.keys(columns).map(key => parseExpression(String(columns[key])));

    for (const symbol of filteredSymbols) {
      const context = createExecutionContext(createEvaluationContext(trade, tradeType, symbol, variables), { userFunctions: program.functions });
      const row: string[] = [symbol];

      for (const expression of expressions)
        row.push(toText(await evaluateExpression(expression, context)));

      results.push(row);
    }
  } catch (e) {
    const error = `[mtsDiscoverSymbols] invalid result format. error message=${describeScriptError(toScriptError(e))}`;
    logger.error(error);

    broadcastDataToSocketClients(DISCOVERY_SCRIPT_EVENT, { sessionId: trade.sessionId, name, error });
    return;
  }

  broadcastDataToSocketClients(DISCOVERY_SCRIPT_EVENT, { sessionId: trade.sessionId, name, results });
}

const checkParameters = (tradeType: TradeType, result: string) => {
  if (tradeType != TradeType.FUTURES) {
    const error = `[checkParameters] unsupported trade type. type=${tradeType}`;
    logger.error(error);
    throw error;
  }

  try {
    JSON.parse(result);
  } catch {
    const error = `[checkParameters] invalid json format for result string. result=${result}`;
    logger.error(error);
    throw error;
  }
}

/** Evaluation context of one symbol: its variables plus the script functions bound to the trade session. */
export const createEvaluationContext = (trade: LiquidityTradeBase, tradeType: TradeType, symbol: string, variables: ScriptVariables, options: ScriptFunctionOptions = {}): EvaluationContext =>
  ({ symbol, variables, functions: getScriptFunctions(trade, tradeType, symbol, options) });

export type ScriptFunctionOptions = {
  /**
   * Bar and heatmap indexes count from the last closed bar instead of the bar that is still forming, the way the
   * backtester (research/server/src/backtest) reads them, so that an execution script behaves the same in both:
   * - index 0 is the latest `SCRIPT_BASE_TIMEFRAME` bar that closed at least `SCRIPT_BAR_CLOSE_DELAY` seconds ago.
   *   The delay is the one the research saver waits before it records a bar, so the heatmap read for a bar is the
   *   one the backtest saw for it.
   * - bars of a longer timeframe end at that bar: index 0 is the bar that holds it, built from closed base bars only.
   * - heatmap and net position values are looked up by the time of that bar, not by their position in the series.
   * `current_price` stays the live price.
   */
  closedBars?: boolean,
};

const SCRIPT_BASE_TIMEFRAME = Timeframe.M5;
const SCRIPT_BAR_CLOSE_DELAY = 60; // seconds

/** Open time (unix seconds) of the last closed base bar, see `ScriptFunctionOptions.closedBars`. */
const getClosedBarTime = () =>
  floorDate(Date.now() - SCRIPT_BAR_CLOSE_DELAY * 1000, SCRIPT_BASE_TIMEFRAME) - SCRIPT_BASE_TIMEFRAME;

const filterPositions = (positions: LiquidityPosition[], symbols: string, side: LiquidityOrderSide) => {
  return (positions || []).filter(position =>
    (symbols == "" || symbols.includes(position.symbol)) && (side == LiquidityOrderSide.BOTH || position.side == side));
}

/** Script functions that return a value, bound to a trade session and a selected symbol. */
const getScriptFunctions = (trade: LiquidityTradeBase, tradeType: TradeType, selectedSymbol: string, options: ScriptFunctionOptions = {}): ScriptFunctionTable => {
  // time of the bar at index 0 for the coinglass series, undefined = their latest entry
  const barTime = () => options.closedBars ? getClosedBarTime() : undefined;

  /** Same window as `getCachedBars`: `count` bars ending `startIndex` bars back, oldest first. */
  const getBars = async (symbol: string, timeframe: Timeframe, count: number, startIndex: number = 0): Promise<Bar[]> => {
    if (!options.closedBars)
      return getCachedBars(trade, tradeType, symbol, timeframe, count, startIndex);

    const closedTime = getClosedBarTime();
    const all = (timeframe: Timeframe) => getCachedBars(trade, tradeType, symbol, timeframe, Number.MAX_SAFE_INTEGER, 0);

    // shorter bars must have closed by the end of the closed base bar, longer ones must hold it
    const bars = (await all(timeframe))
      .filter(bar => bar.timestamp / 1000 + Math.min(timeframe, SCRIPT_BASE_TIMEFRAME) <= closedTime + SCRIPT_BASE_TIMEFRAME);

    if (timeframe > SCRIPT_BASE_TIMEFRAME && bars.length > 0) {
      // the newest longer bar is still forming on the exchange: rebuild it from the closed base bars it holds
      const newest = bars[bars.length - 1];
      const baseBars = (await all(SCRIPT_BASE_TIMEFRAME))
        .filter(bar => bar.timestamp >= newest.timestamp && bar.timestamp / 1000 <= closedTime);

      if (baseBars.length > 0 && baseBars[0].timestamp == newest.timestamp) {
        bars[bars.length - 1] = {
          ...newest,
          open: baseBars[0].open,
          high: Math.max(...baseBars.map(bar => bar.high)),
          low: Math.min(...baseBars.map(bar => bar.low)),
          close: baseBars[baseBars.length - 1].close,
          volume: baseBars.reduce((total, bar) => total + bar.volume, 0),
        };
      }
    }

    return bars.filter((bar, index) => index >= bars.length - count - startIndex && index < Math.max(1, bars.length - startIndex));
  };

  // parameter helpers; a missing, "" or null parameter falls back to its default
  const symbolAt = (params: ScriptValue[], i: number) => textArgument(params, i, selectedSymbol);
  const timeframeAt = (params: ScriptValue[], i: number): Timeframe => {
    const text = textArgument(params, i);
    const timeframe = convertDiscoverTimeframeToTimeframe(text);

    if (timeframe == null)
      throw new ScriptError(`invalid timeframe '${text}'`);

    return timeframe;
  };
  const sideAt = (params: ScriptValue[], i: number) => {
    const text = textArgument(params, i);
    if (text == "")
      return LiquidityOrderSide.BOTH;

    const side = LiquidityOrderSide[text.toUpperCase()];
    if (!side)
      throw new ScriptError(`invalid order side '${text}'`);

    return side;
  };
  const exchangeAt = (params: ScriptValue[], i: number) => convertToCoinglassExchangeString(textArgument(params, i, trade.exchange) as any);
  const tradeTypeAt = (params: ScriptValue[], i: number, defaultValue?: TradeType) => {
    if (!hasArgument(params, i)) {
      if (defaultValue === undefined)
        throw new ScriptError(`parameter ${i + 1} (trade type) is required`);

      return defaultValue;
    }

    const text = textArgument(params, i);
    const tradeType = TradeType[text.toUpperCase()];
    if (!tradeType)
      throw new ScriptError(`invalid trade type '${text}'`);

    return tradeType;
  };

  const wallFieldAt = (params: ScriptValue[], i: number) => {
    const field = textArgument(params, i, "start");
    if (!WALL_FIELDS.includes(field))
      throw new ScriptError(`invalid wall field '${field}' (${WALL_FIELDS.join(", ")})`);

    return field as keyof HeatmapWall;
  };
  const columnIndexAt = (params: ScriptValue[], i: number, name: string) => {
    const index = Math.trunc(numberArgument(params, i, 0));
    if (index < 0)
      throw new ScriptError(`[${name}] invalid index ${index}`);

    return index;
  };

  const fail = (message: string) => {
    logger.error(message);
    throw new ScriptError(message);
  }

  // (timeframe, index = 0, symbol)
  const barField = (getValue: (bar: Bar) => number) => async (params: ScriptValue[]) => {
    const bars = await getBars(symbolAt(params, 2), timeframeAt(params, 0), 1, numberArgument(params, 1, 0));
    return bars.length == 0 ? 0 : getValue(bars[0]);
  };

  // (timeframe, startIndex = 0, count = MAX_BAR_COUNT, symbol)
  const barRange = (aggregate: (...values: number[]) => number, field: keyof Bar) => async (params: ScriptValue[]) => {
    const timeframe = timeframeAt(params, 0);
    const startIndex = numberArgument(params, 1, 0);
    const count = numberArgument(params, 2, MAX_BAR_COUNT);
    const bars = await getBars(symbolAt(params, 3), timeframe, count, startIndex);

    return aggregate(...bars.map(bar => bar[field]));
  };

  // (startPrice = best price, endPrice = 0, priceDiff = 0, tradeType = spot, symbol)
  const orderBookQuantity = (isAsk: boolean) => async (params: ScriptValue[]) => {
    var startPrice = numberArgument(params, 0, 0);
    var endPrice = numberArgument(params, 1, 0);
    const diff = numberArgument(params, 2, 0);
    const orderBook = await trade.mtsGetOrderBook(tradeTypeAt(params, 3, TradeType.SPOT), symbolAt(params, 4));
    const levels = isAsk ? orderBook.asks : orderBook.bids;
    // asks move up from the start price, bids move down
    const direction = isAsk ? 1 : -1;

    startPrice = startPrice == 0 ? parseFloat(levels[0].price) : startPrice;
    endPrice = endPrice == 0 && diff != 0 ? startPrice + diff * direction : endPrice;

    var quantity = 0;
    for (const level of levels) {
      const price = parseFloat(level.price);

      if ((price - startPrice) * direction < 0)
        continue;

      if (endPrice != 0 && (price - endPrice) * direction > 0)
        break;

      quantity += parseFloat(level.quantity);
    }

    return quantity;
  };

  // (timeframe, index = 0, symbol, exchange)
  const coinglassValue = (getValue: (exchange: string, symbol: string, timeframe: Timeframe, index: number) => Promise<any>) => async (params: ScriptValue[]) =>
    getValue(exchangeAt(params, 3), symbolAt(params, 2), timeframeAt(params, 0), numberArgument(params, 1, 0));

  // (timeframe, period, multiplier, startIndex = 0, symbol) over the latest MAX_BAR_COUNT bars
  const bbCrossIndicator = (calculate: (bars: Bar[], period: number, multiplier: number, startIndex: number) => number) => async (params: ScriptValue[]) => {
    const period = numberArgument(params, 1);
    const multiplier = numberArgument(params, 2);
    const startIndex = numberArgument(params, 3, 0);
    const bars = await getBars(symbolAt(params, 4), timeframeAt(params, 0), MAX_BAR_COUNT, 0);

    return calculate(bars, period, multiplier, startIndex);
  };

  // (timeframe, period, multiplier, startIndex = 0, count, symbol)
  const bbDeviationExtreme = (isMin: boolean) => async (params: ScriptValue[]) => {
    const timeframe = timeframeAt(params, 0);
    const period = numberArgument(params, 1);
    const multiplier = numberArgument(params, 2);
    const startIndex = numberArgument(params, 3, 0);
    const count = numberArgument(params, 4);
    const symbol = symbolAt(params, 5);

    var extreme = isMin ? 1000 : -1000;
    for (var i = 0; i < count; i++) {
      const bars = await getBars(symbol, timeframe, period, startIndex + i);
      const deviation = mtsGetBBDeviation(bars.map(bar => isMin ? bar.low : bar.high), multiplier);

      extreme = isMin ? Math.min(extreme, deviation) : Math.max(extreme, deviation);
    }

    return extreme;
  };

  return {
    // values
    current_symbol: () => selectedSymbol,
    current_price: params => getCachedCurrentPrice(trade, tradeType, symbolAt(params, 0)),
    price_change: async params => {
      const timeframe = timeframeAt(params, 0);
      const compareIndex = numberArgument(params, 1, 1);
      const symbol = symbolAt(params, 2);

      const lastBar = await getBars(symbol, timeframe, 1, compareIndex);
      const currentBar = await getBars(symbol, timeframe, 1, 0);

      return lastBar.length == 0 ? 0 : Math.round((currentBar[0].close - lastBar[0].close) / lastBar[0].close * 100 * 100) / 100;
    },
    open: barField(bar => bar.open),
    high: barField(bar => bar.high),
    low: barField(bar => bar.low),
    close: barField(bar => bar.close),
    volume: barField(bar => bar.volume),
    time: barField(bar => bar.timestamp / 1000),

    // order book
    order_book_ask_quantity: orderBookQuantity(true),
    order_book_bid_quantity: orderBookQuantity(false),
    order_book_max_price: async params => {
      const orderBook = await trade.mtsGetOrderBook(tradeTypeAt(params, 0), symbolAt(params, 1));
      return parseFloat(orderBook.asks[orderBook.asks.length - 1].price);
    },
    order_book_min_price: async params => {
      const orderBook = await trade.mtsGetOrderBook(tradeTypeAt(params, 0), symbolAt(params, 1));
      return parseFloat(orderBook.bids[orderBook.bids.length - 1].price);
    },
    order_book_quantity: async params => {
      const startPrice = numberArgument(params, 0, 0);
      const endPrice = numberArgument(params, 1, 0);
      const symbol = symbolAt(params, 2);

      // latest completed 15 minute window
      var endTime = Math.round(Date.now() / 1000);
      endTime = endTime - (endTime % (60 * 15));
      const startTime = endTime - 60 * 15 + 1;

      const orderBook = await getOrderbookHeatMap("Binance", symbol, Timeframe.M15, startTime, endTime);
      if (!orderBook.data?.length)
        fail(`[order_book_quantity] no order book snapshot. symbol=${symbol} time=${endTime}`);

      const values = orderBook.data[0][1].concat(orderBook.data[0][2]);

      var quantity = 0;
      for (const [price, amount] of values) {
        // levels are not guaranteed to be sorted
        if (price < startPrice || price > endPrice)
          continue;

        quantity += amount;
      }

      return quantity;
    },

    // bar ranges
    max_open: barRange(Math.max, "open"),
    max_high: barRange(Math.max, "high"),
    max_low: barRange(Math.max, "low"),
    max_close: barRange(Math.max, "close"),
    min_open: barRange(Math.min, "open"),
    min_high: barRange(Math.min, "high"),
    min_low: barRange(Math.min, "low"),
    min_close: barRange(Math.min, "close"),

    // indicators
    moving_average: async params => {
      const timeframe = timeframeAt(params, 0);
      const period = numberArgument(params, 1);
      const index = numberArgument(params, 2, 0);
      const bars = await getBars(symbolAt(params, 3), timeframe, period, index);
      const closes = bars.map(bar => bar.close);

      return mtsGetMovingAverageValue(closes, closes.length);
    },
    bollinger_bands: async params => {
      const timeframe = timeframeAt(params, 0);
      const period = numberArgument(params, 1);
      const multiplier = numberArgument(params, 2);
      const serieIndex = numberArgument(params, 3);
      const index = numberArgument(params, 4, 0);
      const bars = await getBars(symbolAt(params, 5), timeframe, period, index);

      return mtsGetBollingerBandsValue(bars.map(bar => bar.close), multiplier, serieIndex);
    },
    bb_lc_up_index: bbCrossIndicator(mtsGetBBLastUpCrossIndex),
    bb_lc_main_index: async params => {
      // (timeframe, period, startIndex = 0, symbol)
      const timeframe = timeframeAt(params, 0);
      const period = numberArgument(params, 1);
      const startIndex = numberArgument(params, 2, 0);
      const bars = await getBars(symbolAt(params, 3), timeframe, MAX_BAR_COUNT, 0);

      return mtsGetBBLastMainCrossIndex(bars, period, startIndex);
    },
    bb_lc_down_index: bbCrossIndicator(mtsGetBBLastDownCrossIndex),
    bb_lc_height_change: bbCrossIndicator(mtsGetBBLastCrossHeightChange),
    bb_height: async params => {
      const timeframe = timeframeAt(params, 0);
      const period = numberArgument(params, 1);
      const multiplier = numberArgument(params, 2);
      const startIndex = numberArgument(params, 3, 0);
      const bars = await getBars(symbolAt(params, 4), timeframe, period, startIndex);
      const closes = bars.map(bar => bar.close);

      const [upper, , lower] = mtsGetBollingerBandsValues(closes, closes.length, multiplier);

      return upper - lower;
    },
    bb_height_average: async params => {
      const timeframe = timeframeAt(params, 0);
      const period = numberArgument(params, 1);
      const multiplier = numberArgument(params, 2);
      const startIndex = numberArgument(params, 3, 0);
      const count = numberArgument(params, 4, 0);
      const bars = await getBars(symbolAt(params, 5), timeframe, period + count - 1, startIndex);

      return mtsGetBBHeightAverage(bars.map(bar => bar.close), period, multiplier);
    },
    bb_min_deviation: bbDeviationExtreme(true),
    bb_max_deviation: bbDeviationExtreme(false),
    bb_deviation: async params => {
      const timeframe = timeframeAt(params, 0);
      const period = numberArgument(params, 1);
      const multiplier = numberArgument(params, 2);
      const index = numberArgument(params, 3, 0);
      const bars = await getBars(symbolAt(params, 4), timeframe, period, index);

      return mtsGetBBDeviation(bars.map(bar => bar.close), multiplier);
    },
    corelation: async params => {
      const symbol1 = symbolAt(params, 0);
      const symbol2 = symbolAt(params, 1);
      const timeframe = timeframeAt(params, 2);
      const startIndex = numberArgument(params, 3, 0);
      const count = numberArgument(params, 4, 500);

      const bars1 = await getBars(symbol1, timeframe, count, startIndex);
      const bars2 = await getBars(symbol2, timeframe, count, startIndex);
      const minCount = Math.min(bars1.length, bars2.length);

      const close1 = bars1.slice(bars1.length - minCount).map(bar => bar.close);
      const close2 = bars2.slice(bars2.length - minCount).map(bar => bar.close);

      return mtsGetCorelation(close1, close2);
    },

    // coinglass info
    open_interest: coinglassValue(getCoinglassOpenInterest),
    funding_rate: coinglassValue(getCoinglassFundingRate),
    net_long_change: coinglassValue((exchange, symbol, timeframe, index) => getCoinglassNetLongShortChange(exchange, symbol, timeframe, true, index, undefined, barTime())),
    net_short_change: coinglassValue((exchange, symbol, timeframe, index) => getCoinglassNetLongShortChange(exchange, symbol, timeframe, false, index, undefined, barTime())),
    taker_buy_volume: coinglassValue((exchange, symbol, timeframe, index) => getCoinglassTakerBuySellVolume(exchange, symbol, timeframe, true, index)),
    taker_sell_volume: coinglassValue((exchange, symbol, timeframe, index) => getCoinglassTakerBuySellVolume(exchange, symbol, timeframe, false, index)),
    liquidation_leverage: async params => {
      // (timeframe, startPrice, endPrice, index = 0, cacheTimeout = 0, symbol, exchange)
      const timeframe = timeframeAt(params, 0);
      const startPrice = numberArgument(params, 1);
      const endPrice = numberArgument(params, 2);
      const index = numberArgument(params, 3, 0);
      const cacheTimeout = numberArgument(params, 4, 0);

      return await getCoinglassLiquidationLeverage(exchangeAt(params, 6), symbolAt(params, 5), timeframe, startPrice, endPrice, index, cacheTimeout, barTime());
    },
    liquidation_price: async params => {
      // (timeframe, currentPrice, minLiquidityVolume, isSupport = true, cacheTimeout = 0, symbol, exchange)
      const timeframe = timeframeAt(params, 0);
      const currentPrice = numberArgument(params, 1);
      const minLiquidityVolume = numberArgument(params, 2);
      const isSupport = flagArgument(params, 3);
      const cacheTimeout = numberArgument(params, 4, 0);

      return await getCoinglassLiquidationWallPrice(exchangeAt(params, 6), symbolAt(params, 5), timeframe, currentPrice, minLiquidityVolume, isSupport, cacheTimeout, barTime());
    },
    liquidation_wall: async params => {
      // (timeframe, price, isSupport = true, field = "start", index = 0, minLiquidityVolume = 0, cacheTimeout = 0, symbol, exchange)
      // field: start (wall edge nearest to the price), end (far edge), volume; 0 when there is no wall
      const timeframe = timeframeAt(params, 0);
      const price = numberArgument(params, 1);
      const isSupport = flagArgument(params, 2);
      const field = wallFieldAt(params, 3);
      const index = columnIndexAt(params, 4, "liquidation_wall");
      const minLiquidityVolume = numberArgument(params, 5, 0);
      const cacheTimeout = numberArgument(params, 6, 0);

      const wall = await getCoinglassLiquidationWall(exchangeAt(params, 8), symbolAt(params, 7), timeframe, price, isSupport, index, minLiquidityVolume, cacheTimeout, barTime());

      return wall == null ? 0 : wall[field];
    },
    liquidation_new_volume: async params => {
      // (timeframe, price, isSupport = true, bars, maxGap = 500, cacheTimeout = 0, symbol, exchange)
      // total volume of the walls that newly appeared within the last `bars` bars: the support walls below the price
      // (isSupport) or the resistance walls above it, nearest first, up to maxGap (in price) from the start of the
      // nearest one. A wall is new when none of its price levels held volume `bars` bars ago
      const timeframe = timeframeAt(params, 0);
      const price = numberArgument(params, 1);
      const isSupport = flagArgument(params, 2);
      const bars = columnIndexAt(params, 3, "liquidation_new_volume");
      const maxGap = numberArgument(params, 4, DEFAULT_NEW_WALL_MAX_GAP);
      const cacheTimeout = numberArgument(params, 5, 0);

      return await getCoinglassLiquidationNewVolume(exchangeAt(params, 7), symbolAt(params, 6), timeframe, price, isSupport, bars, maxGap, cacheTimeout, barTime());
    },
    liquidation_swept_volume: async params => {
      // (timeframe, price, isSupport = true, bars, cacheTimeout = 0, symbol, exchange)
      // volume that was taken out within the last `bars` bars between the price and the start of the wall that was
      // nearest `bars` bars ago: the support wall below the price of that time (isSupport) or the resistance wall above it
      const timeframe = timeframeAt(params, 0);
      const price = numberArgument(params, 1);
      const isSupport = flagArgument(params, 2);
      const bars = columnIndexAt(params, 3, "liquidation_swept_volume");
      const cacheTimeout = numberArgument(params, 4, 0);

      return await getCoinglassLiquidationSweptVolume(exchangeAt(params, 6), symbolAt(params, 5), timeframe, price, isSupport, bars, cacheTimeout, barTime());
    },
    liquidation_level: async params => {
      // (timeframe, price, index = 0, cacheTimeout = 0, symbol, exchange) volume of the single price level closest to the price
      const timeframe = timeframeAt(params, 0);
      const price = numberArgument(params, 1);
      const index = columnIndexAt(params, 2, "liquidation_level");
      const cacheTimeout = numberArgument(params, 3, 0);

      return await getCoinglassLiquidationLevel(exchangeAt(params, 5), symbolAt(params, 4), timeframe, price, index, cacheTimeout, barTime());
    },

    // account info
    account_info: async params => {
      // (asset, field)
      // field: balance, availableBalance, crossUnPnl
      const asset = textArgument(params, 0, "USDT");
      const field = textArgument(params, 1, "balance");
      const account = (await trade.mtsGetAccountInfo(TradeType.FUTURES, "", asset)) as LiquidityFuturesAccount;

      if (account == null)
        fail(`[account_info] invalid account info asset=${asset}`);

      return account[field];
    },

    // positions
    position_pnl: async params => {
      // (symbols, side = both, errorIfEmpty = true)
      const symbols = textArgument(params, 0);
      const side = sideAt(params, 1);
      const positions = filterPositions(await trade.mtsGetPositions(tradeType, symbols), symbols, side);

      if (positions.length == 0 && flagArgument(params, 2))
        fail(`[position_pnl] no positions found ${symbols} ${side}`);

      return positions.reduce((total, position) => total + position.unRealizedProfit, 0);
    },
    position_count: async params => {
      // (symbols, side = both)
      const symbols = textArgument(params, 0);
      const positions = await trade.mtsGetPositions(tradeType, symbols);

      return filterPositions(positions, symbols, sideAt(params, 1)).length;
    },
    position_quantity: async params => {
      // (symbol, side = both, errorIfEmpty = true) size of the first matching position
      const symbol = textArgument(params, 0);
      const side = sideAt(params, 1);
      const positions = filterPositions(await trade.mtsGetPositions(tradeType, symbol), "", side);

      if (positions.length > 0)
        return positions[0].size;

      if (flagArgument(params, 2))
        fail(`[position_info] no positions found ${symbol} ${side} true`);

      return 0;
    },
    position_info: async params => {
      // (symbol, field, side = both, errorIfEmpty = true)
      // field: size, amount, entryPrice, marketPrice, liquidationPrice, unRealizedProfit, leverage, side, updateTime
      const symbol = textArgument(params, 0);
      const field = textArgument(params, 1);
      const side = sideAt(params, 2);
      const positions = filterPositions(await trade.mtsGetPositions(tradeType, symbol), "", side);

      if (positions.length > 0)
        return positions[0][field];

      if (flagArgument(params, 3))
        fail(`[position_info] no positions found ${symbol} ${field} ${side} true`);

      return 0;
    },
    open_order_info: async params => {
      // (symbol, field, side = both, price = 0, type, index, errorIfEmpty = true)
      // field: status, type, clientOrderId, price, stopPrice, originalSize, filledSize, side, updateTime
      const symbol = textArgument(params, 0);
      const field = textArgument(params, 1);
      const side = sideAt(params, 2);
      const price = numberArgument(params, 3, 0);
      const type = textArgument(params, 4).toUpperCase();
      const index = Math.trunc(numberArgument(params, 5, -1));
      const errorFlag = flagArgument(params, 6);

      const openOrders = await trade.mtsGetOpenOrders(tradeType, symbol);
      if (openOrders.length == 0 && errorFlag)
        fail(`[open_order_info] no open orders found ${symbol} ${field} ${side} ${price} ${type} ${errorFlag}`);

      // sizes are summed over matching orders; other fields come from the first match
      var quantity = 0, sum = 0, i = 0;
      for (const order of openOrders) {
        if (side != LiquidityOrderSide.BOTH && order.side != side)
          continue;

        if (price != 0 && order.price != price)
          continue;

        if (type != "" && order.type != type)
          continue;

        if (i++ == index)
          return order[field];

        if (field != "originalSize" && field != "price" && index == -1)
          return order[field];

        quantity += order.originalSize;
        sum += order.originalSize * order.price;
      }

      return field == "price" ? (quantity == 0 ? 0 : sum / quantity) : (field == "originalSize" ? quantity : 0);
    },

    // string functions
    merge_symbols: params => params.map(toText).join(','),
    concat_string: params => params.map(toText).join(''),
    to_upper: params => textArgument(params, 0).toUpperCase(),
    to_lower: params => textArgument(params, 0).toLowerCase(),
  };
}
