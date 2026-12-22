
import * as fs from 'fs';

import { LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType } from "../models/enums";
import { logger } from "../monitor/logger";
import { mtsGetBBLastCrossInfo, mtsGetBollingerBandsValues } from "../scripts/indicator";
import { convertDateToString, delay, epochToDate } from "../utils/utilsHelper";
import { BBTrendSymbol, BuySellMode } from "../models/strategy";
import { LiquidityFuturesOrder } from "../models/trade";
import { getBBTrendSymbols } from './bb-up-trend-parameter';
import { LiquidityFuturesAccount } from '../models/account';
import { LiquidityBinanceTrade } from '../services/liquidity-trade/binance';
import { LiquidityTradeBase } from '../services/liquidity-trade/liquidity-trade-base';

// input parameters
const _symbols = getBBTrendSymbols();

// global settings
const MAX_TRADE_COUNT = 20;
const MAX_ERROR_COUNT = 5;
const MAX_TICK_COUNT = 2;

// timer settings
const IGNORE_TICK_TIMESTAMP = 60 * 1000; // 60 seconds
const TICK_TIMESTAMP_DELAY = 60 * 1000; // 60 seconds
const POSITION_CHECK_INTERVAL = 60 * 1000; // 60 seconds
const TIMER_INTERVAL = 1 * 1000; // 1 seconds
const POSITION_UPDATE_DELAY = 5 * 1000; // 5 seconds

// other variables
var _running: boolean = false;
// true from start until the strategy loop exits; parameters and the trade service are module state, so only one run is allowed
var _active = false;
var _timer = 0;
var _trade: LiquidityTradeBase;
const _trades = [];

const TRADE_HISTORY_FILE_NAME = "bb_up_trend_trade-history.csv";

export const isBBUpTrendStrategyActive = () => _active;

export const startBBUpTrendStrategy = async () => {
  if (_active) {
    logger.warn(`[startBBUpTrendStrategy] bb up trend strategy is already running.`);
    return false;
  }

  _active = true;

  try {
    logger.info(`bb up trend strategy started.`);

    createTradeHistoryFile();

    _trade = new LiquidityBinanceTrade({
      apiKey: process.env.BINANCE_API_KEY,
      apiSecret: process.env.BINANCE_API_SECRET,
    });
    await _trade.mtsStartService();

    // init symbols
    for (const symbol of _symbols) {
      logger.info(`***** trade symbol parameters *****`);
      logger.info(`symbol: ${symbol.exchange} ${symbol.symbol} ${symbol.tradeType} `, symbol.timeframe);
      logger.info(`trade amount=${symbol.tradeAmount} buySellMode=${symbol.buySellMode} tp=${symbol.tp} slBBHeight=${symbol.slBBHeight} bbHeightChange=${symbol.bbHeightChange}`);

      logger.info(`init ${symbol.symbol} symbol for trading...`);

      // subscribe symbols
      if (!await _trade.mtsSubscribeQuote(symbol.tradeType, symbol.symbol, symbol.timeframe))
        continue;

      // delay for quote subscription
      await delay(2000);
    
      // set leverage
      const result = await _trade.mtsSetFuturesLeverage(symbol.symbol, symbol.leverage);
      logger.info(`set leverage to ${result.leverage}`);

      // init positions
      if (!await initSymbolPosition(symbol))
        continue;

      // check account
      if (!symbol.hasPosition && !await checkAccount(symbol, true))
        continue;

      logger.info(`init ${symbol.symbol} symbol success!`);

      symbol.running = true;
      _running = true;
    }

    // run strategy in a loop
    while (_running) {
      await delay(TIMER_INTERVAL);

      _running = false;
      for (const symbol of _symbols) {
        // ignore symbol if running is false
        if (!symbol.running)
          continue;

        _running = true;
        
        await onTimer(symbol);

        // check error count
        if (MAX_ERROR_COUNT > 0 && symbol.errorCount > MAX_ERROR_COUNT) {
          logger.error(`[startBBUpTrendStrategy] strategy reached max error count ${symbol.errorCount}`);
          symbol.running = false;
        }

        // check trade count
        if (MAX_TRADE_COUNT > 0 && symbol.tradeCount >= MAX_TRADE_COUNT) {
          logger.warn(`[startBBUpTrendStrategy] strategy reached max trade count ${symbol.tradeCount}`);
          symbol.running = false;
        }        
      }

      _timer += TIMER_INTERVAL;
    }

    logger.info(`bb up trend strategy ended.`);
  } catch (error) {
    logger.error(`[startBBUpTrendStrategy] error. `, error);
  } finally {
    _running = false;
    // release websockets and timers so a later run starts clean
    await _trade?.mtsStopService().catch(error => logger.error(`[startBBUpTrendStrategy] stop service error. `, error));
    _active = false;
  }

  return true;
}

const onTimer = async (symbol: BBTrendSymbol) => {
  try {
    if (!await updateTicks(symbol)) {
      await stopSymbolTrading(symbol);
      return;
    }

    if (!checkTicks(symbol))
      return;
    
    if (_timer % POSITION_CHECK_INTERVAL == 0 && !await checkPosition(symbol)) {
      await stopSymbolTrading(symbol, true);
      return;
    }

    if (!await checkTrade(symbol)) {
      await stopSymbolTrading(symbol, true);
      return;
    }
  } catch (error) {
    logger.error(`[onTimer] error: `, error);
  }
}

export const getBBUpTrendParameters = () => { return { _symbols, _running } };

const getSymbolString = (symbol: BBTrendSymbol) => `${symbol.exchange}.${symbol.symbol}`;

const stopSymbolTrading = async (symbol: BBTrendSymbol, closePositions: boolean = false) => {
  logger.error(`[stopSymbolTrading] stopping symbol trading ${getSymbolString(symbol)}`);
  
  if (closePositions) {
    await forceClosePosition(symbol);
  }
  
  symbol.running = false;
}

const updateTicks = async (symbol: BBTrendSymbol) => {
  try {
    // get tick
    const ticks = _trade.mtsGetTicks(symbol.tradeType, symbol.symbol);
    const tick = ticks[ticks.length - 1];

    if (tick == null) {
      logger.error(`[updateTicks] invalid tick ${getSymbolString(symbol)}`, tick);
      return false;
    }

    // save ticks
    symbol.ticks.push(tick);
    if (symbol.ticks.length > MAX_TICK_COUNT)
      symbol.ticks.shift();

  } catch (error) {
    logger.error(`[updateTicks] error ${getSymbolString(symbol)}`, error);
    return false;
  }

  return true;
}

const checkTicks = (symbol: BBTrendSymbol) => {
  // check ticks
  if (symbol.ticks.length < MAX_TICK_COUNT)
    return false;

  // ignore pick ticks
  if (Math.abs(symbol.ticks[0].askPrice1 - symbol.ticks[1].askPrice1) >= symbol.ignoreTickDiff || 
    Math.abs(symbol.ticks[0].bidPrice1 - symbol.ticks[1].bidPrice1) >= symbol.ignoreTickDiff) {
    //logger.warn(`[checkTicks] pick ticks are ignored. ${symbol.ticks[0].askPrice1}-${symbol.ticks[1].askPrice1} ${symbol.ticks[0].bidPrice1}-${symbol.ticks[1].bidPrice1}`);
    return false;
  }

  // ignore old timestamp
  if (symbol.ticks[1].timestamp - symbol.ticks[0].timestamp >= IGNORE_TICK_TIMESTAMP) {
    logger.warn(`[checkTicks] old ticks are ignored. ${getSymbolString(symbol)}`);
    return false;
  }

  // stop strategy if tick timestamp is too old
  const time = new Date().getTime();
  if (time - symbol.ticks[1].timestamp >= TICK_TIMESTAMP_DELAY) {
    logger.warn(`[checkTicks] tick has not been updated for a while. ${getSymbolString(symbol)}`);
    return false;
  }

  return true;
}

const checkPosition = async (symbol: BBTrendSymbol) => {
  try {
    // get position
    const positions = await _trade.mtsGetPositions(symbol.tradeType, symbol.symbol);

    if (symbol.hasPosition) {
      if (positions == null || positions.length == 0) {
        logger.error(`[checkPosition] current position is empty. ${getSymbolString(symbol)}`);
        return false;
      }
  
      const position = positions[0];
      if (position.side != symbol.orderSide) {
        logger.error(`[checkPosition] symbol position sides is wrong. ${getSymbolString(symbol)} symbol order side=${symbol.orderSide} `, position);
        return false;
      }
    } else {
      if (positions != null && positions.length > 0) {
        logger.error(`[checkPosition] position must be empty. ${getSymbolString(symbol)} `, positions);
        return false;
      }
    }
  } catch (error) {
    logger.error(`[checkPosition] error ${getSymbolString(symbol)} `, error);
    return false;
  }

  return true;
}

const checkAccount = async (symbol: BBTrendSymbol, log: boolean = false) => {
  try {
    // get account info
    const account = (await _trade.mtsGetAccountInfo(symbol.tradeType, symbol.symbol, symbol.baseAsset)) as LiquidityFuturesAccount;

    if (log) {
      logger.info(`account ${symbol.exchange} ${symbol.symbol} ${symbol.baseAsset} `, account);
    }

    const minBalance = symbol.tradeAmount / symbol.leverage;

    if (account.availableBalance < minBalance) {
      logger.error(`[checkAccount] account available balance is not enough. minBalance=${minBalance.toFixed(0)}`, account);
      return false;
    }
  } catch (error) {
    logger.error(`[checkAccount] error ${getSymbolString(symbol)} `, error);
    return false;
  }

  return true;
}

const checkTrade = async (symbol: BBTrendSymbol) => {
  try {
    // calculate indicators
    const bars = _trade.mtsGetBars(symbol.tradeType, symbol.symbol, symbol.timeframe[0], symbol.bbPeriod, 0);
    const bar = bars[bars.length - 1];
    const closes = bars.map(bar => bar.close);
    const close = closes[closes.length - 1];
    const [upper, middle, lower] = mtsGetBollingerBandsValues(closes, closes.length, symbol.bbDeviations);
    const bbHeight = upper - lower;
    var isNewBar = false;

    // update last ma cross index
    if (symbol.prevMACrossIndex == -1) {
      const allBars = _trade.mtsGetBars(symbol.tradeType, symbol.symbol, symbol.timeframe[0], 0, 0);
      const [crossIndex, crossHeight] = mtsGetBBLastCrossInfo(allBars, symbol.bbPeriod, symbol.bbDeviations);

      symbol.prevMACrossIndex = crossIndex;
      symbol.prevBBHeight = crossHeight;
      symbol.prevClose = allBars[allBars.length - crossIndex - 1].close;
      symbol.lastBarTime = bar.timestamp;
      symbol.trendSerie = allBars.map(b => b.close).slice(Math.max(allBars.length - symbol.trendPeriod, 0));
      
      logger.info(`init ma cross index ${symbol.symbol} crossIndex=${crossIndex} crossHeight=${crossHeight.toFixed(2)} time=${bar.timestamp}`);
    } else if (bar.timestamp > symbol.lastBarTime) {
      const prevBars = _trade.mtsGetBars(symbol.tradeType, symbol.symbol, symbol.timeframe[0], symbol.bbPeriod, 1);
      const prevBar = prevBars[prevBars.length - 1];
      const prevCloses = prevBars.map(bar => bar.close);
      const [prevUpper, prevMiddle, prevLower] = mtsGetBollingerBandsValues(prevCloses, prevCloses.length, symbol.bbDeviations);

      if (prevBar.high >= prevMiddle && prevBar.low <= prevMiddle) {
        symbol.prevMACrossIndex = 0;
        symbol.prevBBHeight = prevUpper - prevLower;
        symbol.prevClose = prevBar.close;

        logger.info(`reset ma cross index ${symbol.symbol} prevBBHeight=${symbol.prevBBHeight.toFixed(2)} prevClose=${symbol.prevClose} time=${bar.timestamp}`);
      } else {
        symbol.prevMACrossIndex++;
      }

      symbol.lastBarTime = bar.timestamp;

      symbol.trendSerie.push(close);
      if (symbol.trendSerie.length > symbol.trendPeriod)
        symbol.trendSerie.shift();
     
      isNewBar = true;
    }

    if (!symbol.hasPosition) {
      // check entry point
      const trendMA = symbol.trendSerie.reduce((a,c) => a + c, 0) / symbol.trendSerie.length;
      if (close < trendMA)
        return true;

      const bbHeightChange = bbHeight / symbol.prevBBHeight * 100;
      const bbPrevHeightPercentage = symbol.prevBBHeight / symbol.prevClose * 100;

      if (bbHeightChange >= symbol.bbHeightChange && bbPrevHeightPercentage <= symbol.maxPrevBBHeight) {
        const orderSide = close >= middle + symbol.prevBBHeight / 2 ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;

        if (symbol.buySellMode == BuySellMode.BUY && orderSide == LiquidityOrderSide.SELL || 
          symbol.buySellMode == BuySellMode.SELL && orderSide == LiquidityOrderSide.BUY) {
          //logger.info(`*** ${orderSide} mode is disabled. ${getSymbolString(symbol)} *** ${bbHeightChange.toFixed(2)} ${bbPrevHeightPercentage.toFixed(2)} ${close}`);
          return true;
        }

        logger.info(`*** ${orderSide} entry point found ${getSymbolString(symbol)} *** `);
        logger.info(`bbHeightChange=${bbHeightChange.toFixed(1)} bbPrevHeightPercentage=${bbPrevHeightPercentage.toFixed(1)} `, close);

        if (!await openPosition(symbol, orderSide, close)) {
          return false;
        }

        symbol.hasPosition = true;
      }
    } else {
      // check tp/sl exit point
      const isBuy = symbol.orderSide == LiquidityOrderSide.BUY;
      const priceChange = (isBuy ? (close - symbol.orderPrice) : (symbol.orderPrice - close)) / symbol.orderPrice * 100;
      const slBBHeight = isBuy ? (upper - close) / bbHeight * 100 : (close - lower) / bbHeight * 100;
      const tpReached = priceChange >= symbol.tp;
      const slReached = slBBHeight >= symbol.slBBHeight && isNewBar;

      if (tpReached || slReached) {
        logger.info(`*** ${symbol.orderSide} exit point(${tpReached ? 'TP' : 'SL'}) found ${getSymbolString(symbol)} ${symbol.orderSide} *** priceChange=${priceChange.toFixed(2)} slBBHeight=${slBBHeight.toFixed(2)}`);
        logger.info(`close=${close} open price=${symbol.orderPrice} orderSize=${symbol.orderSize}`);

        if (!await closePosition(symbol, tpReached)) {
          return false;
        }

        symbol.hasPosition = false;
        symbol.tradeCount++;
      }
    }
  } catch (error) {
    logger.error(`[checkTrade] error ${getSymbolString(symbol)} `, error);
    return false;
  }

  return true;
}

const openPosition = async (symbol: BBTrendSymbol, orderSide: LiquidityOrderSide, close: number) => {
  try {
    // check position status
    if (!await checkPosition(symbol)) {
      await stopSymbolTrading(symbol);
      return false;
    }    

    // check balance
    if (!await checkAccount(symbol)) {
      await stopSymbolTrading(symbol);
      return false;
    }

    // execute order
    const quantity = parseFloat((symbol.tradeAmount / close).toFixed(symbol.sizePrecision));
    const orderResponse = await _trade.mtsExecuteOrder(symbol.tradeType, symbol.symbol, orderSide, LiquidityOrderType.MARKET, 0, quantity, 0);

    const order = await _trade.mtsGetOrderById(symbol.tradeType, symbol.symbol, orderResponse.orderId);
    if (order == null || order.status != LiquidityOrderStatus.FILLED) {
      logger.error(`[openPosition] open order error. ${getSymbolString(symbol)} `, order, orderResponse);
      return false;
    }

    symbol.orderPrice = order.price;
    symbol.orderSize = quantity;

    logger.info(`open order success! ${getSymbolString(symbol)} ${orderSide} ${symbol.orderPrice} ${symbol.orderSize} `, orderResponse, order);
  } catch (error) {
    logger.error(`[openPosition] error ${getSymbolString(symbol)} `, error);
    return false;
  }

  return true;
}

const closePosition = async (symbol: BBTrendSymbol, isTP: boolean) => {
  try {
    // execute order
    const orderSide = symbol.orderSide == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
    const orderResponse = await _trade.mtsExecuteOrder(symbol.tradeType, symbol.symbol, orderSide, LiquidityOrderType.MARKET, 0, symbol.orderSize, 0);

    await delay(POSITION_UPDATE_DELAY);
    const order = await _trade.mtsGetOrderById(symbol.tradeType, symbol.symbol, orderResponse.orderId);

    if (order == null || order.status != LiquidityOrderStatus.FILLED) {
      logger.error(`[closePosition] close order error. ${getSymbolString(symbol)} `, order, orderResponse);
      return false;
    }
    
    logger.info(`close position success! ${getSymbolString(symbol)} ${symbol.orderSize} `, order, orderResponse);

    // save trade history
    saveTradeHistory(symbol, order, (isTP ? "tp close" : "sl close"));
  } catch (error) {
    logger.error(`[closePosition] error ${getSymbolString(symbol)} `, error);
    return false;
  }

  return true;
}

const forceClosePosition = async (symbol: BBTrendSymbol) => {
  try {
    logger.warn(`force closing current position ${getSymbolString(symbol)} ...`);

    await delay(POSITION_UPDATE_DELAY);
    const positions = await _trade.mtsGetPositions(symbol.tradeType, symbol.symbol);
    
    if (positions != null && positions.length > 0) {
      const position = positions[0];

      logger.info(`position: `, position);

      const orderSide = position.side == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
      const orderResponse = await _trade.mtsExecuteOrder(symbol.tradeType, symbol.symbol, orderSide, LiquidityOrderType.MARKET, 0, position.size, 0);

      await delay(POSITION_UPDATE_DELAY);
      const order = await _trade.mtsGetOrderById(symbol.tradeType, symbol.symbol, orderResponse.orderId);
      if (order == null || order.status != LiquidityOrderStatus.FILLED) {
        logger.error(`[forceClosePosition] close order error. ${getSymbolString(symbol)} `, order);
        return false;
      }

      logger.info(`close position success! ${getSymbolString(symbol)} `, order);
      
      // save trade history
      saveTradeHistory(symbol, order, "force close");
    } else {
      logger.info(`no position to close. ${getSymbolString(symbol)} `);
    }
  } catch (error) {
    logger.error(`[forceClosePosition] error ${getSymbolString(symbol)} `, error);
    return false;
  }
  
  symbol.hasPosition = false;

  return true;
}

const initSymbolPosition = async (symbol: BBTrendSymbol) => {
  try {
    // get position
    const positions = await _trade.mtsGetPositions(symbol.tradeType, symbol.symbol);

    if (positions != null && positions.length > 0) {  
      const position = positions[0];
      logger.info(`current position: `, position);

      symbol.hasPosition = true;
      symbol.orderSize = position.size;
      symbol.orderSide = position.side;
      symbol.orderPrice = position.entryPrice;

      logger.info(`[initSymbolPosition] symbol entry point has been set. ${getSymbolString(symbol)} ${symbol.orderSide} ${symbol.orderSize} orderPrice=${symbol.orderPrice}`);
    }
  } catch (error) {
    logger.error(`[initSymbolPosition] error `, error);
    return false;
  }

  return true;
}

const saveTradeHistory = (symbol: BBTrendSymbol, order: LiquidityFuturesOrder, closeType: string, comment: string = "") => {
  const time = convertDateToString(epochToDate(order.updateTime));
  const profit = symbol.orderSide == LiquidityOrderSide.BUY ? (order.price - symbol.orderPrice) * symbol.orderSize : (symbol.orderPrice - order.price) * symbol.orderSize;
  const line = `${time},${symbol.exchange},${symbol.symbol},${closeType},${symbol.orderSide},${symbol.orderSize},${symbol.orderPrice},${order.price},${profit.toFixed(2)},${comment}\r\n`;

  logger.info(`***** trade history ${getSymbolString(symbol)} ${closeType} ${symbol.orderSide} orderSize=${symbol.orderSize} profit=${profit.toFixed(2)} ${time} *****`);
  fs.appendFile(TRADE_HISTORY_FILE_NAME, line, error => {
    if (error)
      logger.error(`[saveTradeHistory] error! ${TRADE_HISTORY_FILE_NAME} `, error);
  });

  const trade = {
    time,
    symbol: getSymbolString(symbol),
    closeType,
    orderSide: symbol.orderSide,
    orderSize: symbol.orderSize,
    openPrice: symbol.orderPrice,
    closePrice: order.price,
    profit,
    comment
  };

  _trades.push(trade);
}

const createTradeHistoryFile = () => {
  if (!fs.existsSync(TRADE_HISTORY_FILE_NAME)) {
    const header = `Time,Exchange,Symbol,CloseType,OrderSide,Quantity,OpenPrice,ClosePrice,Profit,Comment\r\n`;
    fs.appendFile(TRADE_HISTORY_FILE_NAME, header, error => {
      if (error)
        logger.error(`[createTradeHistoryFile] create file error! ${TRADE_HISTORY_FILE_NAME} `, error);
    });
  }
}
