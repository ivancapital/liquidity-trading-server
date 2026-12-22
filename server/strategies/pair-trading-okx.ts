import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType, LiquidityPositionStatus, Timeframe, TradeType } from "../models/enums";
import { logger } from "../monitor/logger";
import { convertDateToString, delay, epochToDate } from "../utils/utilsHelper";
import { TradingPair } from "../models/strategy";
import { LiquidityFuturesOrder, LiquidityPosition } from "../models/trade";
import { mtsGetLogSpreadWithoutAverageSeire } from "../scripts/pairSerie";
import { mtsGetMovingAverageValue } from "../scripts/indicator";
import { LiquidityFuturesAccount } from "../models/account";
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";
import { LiquidityBinanceTrade } from "../services/liquidity-trade/binance";
import { LiquidityOkxTrade } from "../services/liquidity-trade/okx";

// input parameters
const _pairs: TradingPair[] = [
  // {
  //   exchange1: ExchangeType.OKX,
  //   symbol1: "BTC-USD-240329",
  //   baseAsset1: "USDT",
  //   tradeType1: TradeType.FUTURES,
  //   symbolTimeframes1: [Timeframe.M1],
  //   tradingFee1: 0.05,
  //   maxSpread1: 20,
  //   exchange2: ExchangeType.OKX,
  //   symbol2: "BTC-USDT-SWAP",
  //   baseAsset2: "USDT",
  //   tradeType2: TradeType.FUTURES,
  //   symbolTimeframes2: [Timeframe.M1],
  //   tradingFee2: 0.05,
  //   maxSpread2: 20,
  //   expireDate: "2024/3/25",
  //   ignoreTickDiff: 5,
  //   maPeriod: 60,
  //   tradeAmount: 300,
  //   tradeSize: 0.01,
  //   tp: 0.2,
  //   sl: 5,
  //   running: false,
  //   hasPosition: false,
  // },
  {
    exchange1: ExchangeType.OKX,
    symbol1: "BTC-USD-231229",
    baseAsset1: "USDT",
    tradeType1: TradeType.FUTURES,
    symbolTimeframes1: [Timeframe.M1],
    tradingFee1: 0.05,
    maxSpread1: 20,
    exchange2: ExchangeType.OKX,
    symbol2: "BTC-USDT-SWAP",
    baseAsset2: "USDT",
    tradeType2: TradeType.FUTURES,
    symbolTimeframes2: [Timeframe.M1],
    tradingFee2: 0.05,
    maxSpread2: 20,
    expireDate: "2023/12/25",
    ignoreTickDiff: 5,
    maPeriod: 60,
    tradeAmount: 300,
    tradeSize: 0.01,
    middle: 0,
    tp: 0.2,
    sl: 5,
    maxTradeCount: 2,
    running: false,
    data: null,
  },
  {
    exchange1: ExchangeType.OKX,
    symbol1: "BTC-USD-240329",
    baseAsset1: "USDT",
    tradeType1: TradeType.FUTURES,
    symbolTimeframes1: [Timeframe.M1],
    tradingFee1: 0.05,
    maxSpread1: 20,
    exchange2: ExchangeType.OKX,
    symbol2: "BTC-USDC-SWAP",
    baseAsset2: "USDC",
    tradeType2: TradeType.FUTURES,
    symbolTimeframes2: [Timeframe.M1],
    tradingFee2: 0.05,
    maxSpread2: 20,
    expireDate: "2024/03/25",
    ignoreTickDiff: 5,
    maPeriod: 60,
    tradeAmount: 300,
    tradeSize: 0.01,
    middle: 0,
    tp: 0.2,
    sl: 5,
    maxTradeCount: 2,
    running: false,
    data: null
  },
  {
    exchange1: ExchangeType.OKX,
    symbol1: "BTC-USD-SWAP",
    baseAsset1: "USDT",
    tradeType1: TradeType.FUTURES,
    symbolTimeframes1: [Timeframe.M1],
    tradingFee1: 0.05,
    maxSpread1: 20,
    exchange2: ExchangeType.OKX,
    symbol2: "BTC-USDT-231229",
    baseAsset2: "USDT",
    tradeType2: TradeType.FUTURES,
    symbolTimeframes2: [Timeframe.M1],
    tradingFee2: 0.05,
    maxSpread2: 20,
    expireDate: "2023/12/25",
    ignoreTickDiff: 5,
    maPeriod: 60,
    tradeAmount: 300,
    tradeSize: 0.01,
    middle: 0,
    tp: 0.2,
    sl: 5,
    maxTradeCount: 2,
    running: false,
    data: null
  },
];

// global settings
const MAX_TRADE_COUNT = 3;
const MAX_ERROR_COUNT = 5;
const MAX_TICK_COUNT = 2;
const MAX_POSITON_AMOUNT_DIFF = 200;

// timer settings
const IGNORE_TICK_TIMESTAMP = 60 * 1000; // 60 seconds
const TICK_TIMESTAMP_DELAY = 60 * 1000; // 60 seconds
const POSITION_CHECK_INTERVAL = 60 * 1000; // 60 seconds
const EXPIRE_CHECK_INTERVAL = 5 * 60 * 1000; // 5 mins
const TIMER_INTERVAL = 0.5 * 1000; // 0.5 seconds
const ORDER_EXECUTE_DELAY = 2 * 1000; // 2 seconds

// other variables
var _running: boolean = false;
// true from start until the strategy loop exits; pairs and trade services are module state, so only one run is allowed
var _active = false;
var _timer = 0;

var _tradeCount = 0;
var _errorCount = 0;

var _buyPrice1: number;
var _sellPrice1: number;
var _buyPrice2: number;
var _sellPrice2: number;
var _spread: number;
var _signal: number;
var _maLogSpread: number;

var _trade1: LiquidityTradeBase;
var _trade2: LiquidityTradeBase;

export const  getPairTradingOkxParameters = () => {
  return { _pairs, _running };
}

export const isPairTradingOkxStrategyActive = () => _active;

export const startPairTradingOkxStrategy = async () => {
  if (_active) {
    logger.warn(`[startPairTradingStrategy] pair trading strategy is already running.`);
    return false;
  }

  _active = true;

  try {
    logger.info(`pair trading strategy started.`);

    _trade1 = new LiquidityBinanceTrade({
      apiKey: process.env.BINANCE_API_KEY,
      apiSecret: process.env.BINANCE_API_SECRET,
    });

    _trade2 = new LiquidityOkxTrade({
      apiKey: process.env.OKX_API_KEY,
      apiSecret: process.env.OKX_API_SECRET,
      apiPass: process.env.OKX_API_PASS,
    });

    await _trade1.mtsStartService();
    await _trade2.mtsStartService();

    // init pairs
    for (const pair of _pairs) {
      logger.info(`***** pair parameters *****`);
      logger.info(`first: ${pair.exchange1} ${pair.symbol1} ${pair.tradeType1} `, pair.symbolTimeframes1);
      logger.info(`second: ${pair.exchange2} ${pair.symbol2} ${pair.tradeType2} `, pair.symbolTimeframes2);
      logger.info(`ma period=${pair.maPeriod} trade amount=${pair.tradeAmount} trade size=${pair.tradeSize} tp=${pair.tp} sl=${pair.sl} max spread1=${pair.maxSpread1} max spread2=${pair.maxSpread2}`);

      logger.info(`init pair for trading...`);

      // init data variables
      const data = {
        lastTimestamp: false,
        hasPosition: false,
        orderSide: LiquidityOrderSide.BUY,
        orderSize: 0,
        orderAmount: 0,
        orderPrice1: 0,
        orderPrice2: 0,
        entry: 0,
        maLogSpreadEntry: 0,
        ticks1: [],
        ticks2: [],
        pairSerie: [],
      }
      
      pair.data = data;

      // subscribe symbols
      if (!await _trade1.mtsSubscribeQuote(pair.tradeType1, pair.symbol1, pair.symbolTimeframes1))
        continue;

      if (!await _trade2.mtsSubscribeQuote(pair.tradeType2, pair.symbol2, pair.symbolTimeframes2))
        continue;

      // delay for quote subscription
      await delay(2000);
    
      // init positions
      if (!await initPositions(pair))
        continue;

      // check account
      if (!await checkAccounts(pair, true))
        continue;

      logger.info(`init pair success! ${getPairString(pair)}`);

      pair.running = true;
      _running = true;
    }

    // run strategy in a loop
    while (_running) {
      await delay(TIMER_INTERVAL);

      _running = false;
      for (const pair of _pairs) {
        // ignore pair if running is false
        if (!pair.running)
          continue;

        _running = true;
        
        await onTimer(pair);

        // check error count
        if (MAX_ERROR_COUNT > 0 && _errorCount > MAX_ERROR_COUNT) {
          logger.error(`[startPairTradingStrategy] strategy reached max error count ${_errorCount}`);
          await terminateStrategy();
        }

        // check trade count
        if (MAX_TRADE_COUNT > 0 && _tradeCount >= MAX_TRADE_COUNT) {
          logger.warn(`[startPairTradingStrategy] strategy reached max trade count ${_tradeCount}`);
          await terminateStrategy();
        }
      }

      _timer += TIMER_INTERVAL;
    }

    logger.info(`pair trading strategy ended.`);
  } catch (error) {
    logger.error(`[startPairTradingStrategy] error. `, error);
  } finally {
    _running = false;
    // release websockets and timers so a later run starts clean
    for (const trade of [_trade1, _trade2])
      await trade?.mtsStopService().catch(error => logger.error(`[startPairTradingStrategy] stop service error. `, error));
    _active = false;
  }

  return true;
}

const onTimer = async (pair: TradingPair) => {
  try {
    if (_timer % EXPIRE_CHECK_INTERVAL == 0 && !checkExpireDate(pair)) {
      await stopPairTrading(pair, true);
      return;
    }

    if (!await updateTicks(pair)) {
      await stopPairTrading(pair);
      return;
    }

    if (!checkTicks(pair)) {
      return;
    }

    if (!updateBars(pair)) {
      await stopPairTrading(pair);
      return;
    }

    if (_timer % POSITION_CHECK_INTERVAL == 0 && !await checkPositions(pair)) {
      await stopPairTrading(pair, true);
      return;
    }

    if (!await checkTrade(pair)) {
      await stopPairTrading(pair, true);
      return;
    }

  } catch (error) {
    logger.error(`[onTimer] error: `, error);
  }
}

const checkExpireDate = (pair: TradingPair) => {
  if (pair.expireDate == "")
    return true;

  try {
    const [y,M,d,h,m,s] = pair.expireDate.split(/[- :/]/);
    const expireDate =  new Date(parseInt(y), parseInt(M)-1, parseInt(d), 23, 59, 59).getTime();
    const time = new Date().getTime();

    if (expireDate < time) {
      logger.warn(`[checkExpireDate] pair trading date expired. ${getPairString(pair)} expireDate=${pair.expireDate}`);

      return false;
    }
  } catch (error) {
    return false;
  }

  return true;
}

const getPairString = (pair: TradingPair) => `(${pair.exchange1}.${pair.symbol1}, ${pair.exchange2}.${pair.symbol2})`;

const stopPairTrading = async (pair: TradingPair, closePositions: boolean = false) => {
  logger.error(`[stopPairTrading] stopping pair trading ${getPairString(pair)}`);
  
  if (closePositions) {
    await closeAllPositions(pair);
  }
  
  pair.running = false;
}

const updateTicks = async (pair: TradingPair) => {
  try {
    // get tick
    const ticks1 = _trade1.mtsGetTicks(pair.tradeType1, pair.symbol1);
    const ticks2 = _trade2.mtsGetTicks(pair.tradeType2, pair.symbol2);
    const tick1 = ticks1 == null ? null : ticks1[ticks1.length - 1];
    const tick2 = ticks2 == null ? null : ticks2[ticks2.length - 1];

    if (tick1 == null || tick2 == null) {
      logger.error(`[updateTicks] invalid tick ${getPairString(pair)}`, tick1, tick2);
      return false;
    }

    // save ticks
    pair.data.ticks1.push(tick1);
    if (pair.data.ticks1.length > MAX_TICK_COUNT)
      pair.data.ticks1.shift(); 

    pair.data.ticks2.push(tick2);
    if (pair.data.ticks2.length > MAX_TICK_COUNT)
      pair.data.ticks2.shift();
  } catch (error) {
    logger.error(`[updateTicks] error ${getPairString(pair)}`, error);
    return false;
  }

  return true;
}

const checkTicks = (pair: TradingPair) => {
  // check ticks
  if (pair.data.ticks1.length < MAX_TICK_COUNT || pair.data.ticks2.length < MAX_TICK_COUNT)
    return false;

  // ignore pick ticks
  if (Math.abs(pair.data.ticks1[0].askPrice1 - pair.data.ticks1[1].askPrice1) >= pair.ignoreTickDiff || 
      Math.abs(pair.data.ticks2[0].bidPrice1 - pair.data.ticks2[1].bidPrice1) >= pair.ignoreTickDiff) {
    //logger.warn(`[checkTicks] pick ticks are ignored. ${getPairString(pair)} ${pair.data.ticks1[0].askPrice1} ${pair.data.ticks1[1].askPrice1} ${pair.data.ticks2[0].bidPrice1} ${pair.data.ticks2[1].bidPrice1}`);
    return false;
  }

  // ignore spread pick ticks
  if (pair.data.ticks1[0].askPrice1 - pair.data.ticks1[0].bidPrice1 >= pair.maxSpread1 || pair.data.ticks1[1].askPrice1 - pair.data.ticks1[1].bidPrice1 >= pair.maxSpread1 ||
      pair.data.ticks2[0].askPrice1 - pair.data.ticks2[0].bidPrice1 >= pair.maxSpread2 || pair.data.ticks2[1].askPrice1 - pair.data.ticks2[1].bidPrice1 >= pair.maxSpread2) {
    logger.warn(`[checkTicks] pick spread ticks are ignored. ${getPairString(pair)} ${(pair.data.ticks1[0].askPrice1 - pair.data.ticks1[0].bidPrice1).toFixed(2)} ${(pair.data.ticks1[1].askPrice1 - pair.data.ticks1[1].bidPrice1).toFixed(2)} ${(pair.data.ticks2[0].askPrice1 - pair.data.ticks2[0].bidPrice1).toFixed(2)} ${(pair.data.ticks2[1].askPrice1 - pair.data.ticks2[1].bidPrice1).toFixed(2)}`);
    return false;
  }

  // ignore old timestamp
  if (pair.data.ticks1[1].timestamp - pair.data.ticks1[0].timestamp >= IGNORE_TICK_TIMESTAMP ||
      pair.data.ticks2[1].timestamp - pair.data.ticks2[0].timestamp >= IGNORE_TICK_TIMESTAMP ||
      Math.abs(pair.data.ticks1[1].timestamp - pair.data.ticks2[1].timestamp) >= IGNORE_TICK_TIMESTAMP) {
    logger.warn(`[checkTicks] old ticks are ignored. ${getPairString(pair)}`);
    return false;
  }

  // stop strategy if tick timestamp is too old
  const time = new Date().getTime();
  if (time - pair.data.ticks1[1].timestamp >= TICK_TIMESTAMP_DELAY || time - pair.data.ticks2[1].timestamp >= TICK_TIMESTAMP_DELAY) {
    logger.warn(`[checkTicks] tick has not been updated for a while. ${getPairString(pair)}`);
    return false;
  }

  return true;
}

const updateBars = (pair: TradingPair) => {
  try {
    // check timestamp for only first time
    if (!pair.data.barTimestampChecked) {
      if (pair.symbolTimeframes1.length != pair.symbolTimeframes2.length) {
        logger.error(`[updateBars] invalid symbol timeframe length. must be same length.`);
        return false;
      }

      for (var i = 0; i < pair.symbolTimeframes1.length; i++) {
        // get bars
        const bars1 = _trade1.mtsGetBars(pair.tradeType1, pair.symbol1, pair.symbolTimeframes1[i], pair.maPeriod, 0);
        const bars2 = _trade2.mtsGetBars(pair.tradeType2, pair.symbol2, pair.symbolTimeframes2[i], pair.maPeriod, 0);

        // check bars
        if (bars1 == null || bars2 == null || bars1.length != pair.maPeriod || bars2.length != pair.maPeriod) {
          logger.error(`[updateBars] invalid bars. ${getPairString(pair)}`);
          return false;
        }

        // check timestamps
        for (var j = 0; j < bars1.length; j++) {
          if (bars1[j].timestamp != bars2[j].timestamp) {
            logger.error(`[updateBars] invalid bar timestamps. ${getPairString(pair)}`);
            return false;
          }
        }
      }

      pair.data.barTimestampChecked = true;
    }

    // calculate pair serie
    const bars1 = _trade1.mtsGetBars(pair.tradeType1, pair.symbol1, pair.symbolTimeframes1[0], pair.maPeriod, 0);
    
    if (bars1[bars1.length-1].timestamp > pair.data.lastTimestamp) {
      const bars2 = _trade2.mtsGetBars(pair.tradeType2, pair.symbol2, pair.symbolTimeframes2[0], pair.maPeriod, 0);
      const close1 = bars1.map(b => b.close);
      const close2 = bars2.map(b => b.close);
      
      pair.data.pairSerie = mtsGetLogSpreadWithoutAverageSeire(close1, close2);
    }
  } catch (error) {
    logger.error(`[updateBars] error ${getPairString(pair)}`, error);
    return false;
  }

  return true;
}

const checkPositions = async (pair: TradingPair) => {
  try {
    // get position
    const positions1 = await _trade1.mtsGetPositions(pair.tradeType1, pair.symbol1);
    const positions2 = await _trade2.mtsGetPositions(pair.tradeType2, pair.symbol2);

    if (pair.data.hasPosition) {
      if (positions1 == null || positions1.length == 0 || positions2 == null || positions2.length == 0) {
        logger.error(`[checkPositions] at least one of current positions is empty. ${getPairString(pair)} `, positions1, positions2);
        return false;
      }

      const position1 = positions1[0];
      const position2 = positions2[0];
  
      if (position1.side != pair.data.orderSide || position2.side == pair.data.orderSide) {
        logger.error(`[checkPositions] one of pair position sides is wrong. ${getPairString(pair)} pair order side=${pair.data.orderSide} `, position1, position2);
        return false;
      }
    } else {
      if (positions1 != null && positions1.length > 0 || positions2 != null && positions2.length > 0) {
        logger.error(`[checkPositions] positions must be empty. ${getPairString(pair)} `, positions1, positions2);
        return false;
      }
    }
  } catch (error) {
    logger.error(`[checkPositions] error ${getPairString(pair)} `, error);
    return false;
  }

  return true;
}

const checkAccounts = async (pair: TradingPair, log: boolean = false) => {
  try {
    // get account info
    const account1 = (await _trade1.mtsGetAccountInfo(pair.tradeType1, pair.symbol1, pair.baseAsset1)) as LiquidityFuturesAccount;
    const account2 = (await _trade2.mtsGetAccountInfo(pair.tradeType2, pair.symbol2, pair.baseAsset2)) as LiquidityFuturesAccount;

    if (log) {
      logger.info(`account1 ${pair.exchange1} ${pair.symbol1} ${pair.baseAsset1} `, account1);
      logger.info(`account2 ${pair.exchange2} ${pair.symbol2} ${pair.baseAsset2} `, account2);
    }

    const ticks1 = _trade1.mtsGetTicks(pair.tradeType1, pair.symbol1);
    const tick1 = ticks1 == null ? null : ticks1[ticks1.length - 1];
    const minBalance = tick1.askPrice1 * pair.tradeSize;

    if (!pair.data.hasPosition && account1.availableBalance < minBalance) {
      logger.error(`[checkAccounts] account1 available balance is not enough. minBalance=${minBalance.toFixed(0)}`, account1);
      return false;
    }

    if (!pair.data.hasPosition && account2.availableBalance < minBalance) {
      logger.error(`[checkAccounts] account2 available balance is not enough. minBalance=${minBalance.toFixed(0)}`, account2);
      return false;
    }
  } catch (error) {
    logger.error(`[checkAccounts] error ${getPairString(pair)} `, error);
    return false;
  }

  return true;
}

const checkTrade = async (pair: TradingPair) => {
  try {
    // calculate signals
    const bars1 = _trade1.mtsGetBars(pair.tradeType1, pair.symbol1, pair.symbolTimeframes1[0], 1, 0);
    const bars2 = _trade2.mtsGetBars(pair.tradeType2, pair.symbol2, pair.symbolTimeframes2[0], 1, 0);
    _maLogSpread = mtsGetMovingAverageValue(pair.data.pairSerie, pair.maPeriod);

    _buyPrice1 = pair.data.ticks1[1].askPrice1; //(pair.data.ticks1[0].askPrice1 + pair.data.ticks1[1].askPrice1) / 2;
    _sellPrice1 = pair.data.ticks1[1].bidPrice1; //(pair.data.ticks1[0].bidPrice1 + pair.data.ticks1[1].bidPrice1) / 2;
    _buyPrice2 = pair.data.ticks2[1].askPrice1; //(pair.data.ticks2[0].askPrice1 + pair.data.ticks2[1].askPrice1) / 2;
    _sellPrice2 = pair.data.ticks2[1].bidPrice1; //(pair.data.ticks2[0].bidPrice1 + pair.data.ticks2[1].bidPrice1) / 2;
    _spread = (Math.log(_sellPrice1) - Math.log(_sellPrice2)) * 100;
    _signal = _spread - _maLogSpread;

    //logger.info(`checkDiff ${_signal} ${maLogSpread} ${pair.baseAsset1} ${bars1[0].close}-${_sellPrice1}=${(bars1[0].close - _sellPrice1).toFixed(2)} ${bars2[0].close}-${_sellPrice2}=${(bars2[0].close - _sellPrice2).toFixed(2)}`);
    
    // check tp/sl && entry
    if (bars1[bars1.length-1].timestamp > pair.data.lastTimestamp) {
      logger.info(`${getPairString(pair)} signal=${_signal.toFixed(3)} spread=${_spread.toFixed(3)} ma=${_maLogSpread.toFixed(3)} ${pair.data.hasPosition ? `${pair.data.orderSide} tp/sl=${pair.data.orderSide == LiquidityOrderSide.BUY ? (_spread - pair.data.entry).toFixed(2) : (pair.data.entry - _spread).toFixed(2)} entry=${pair.data.entry.toFixed(2)} ` : ""}tp=${pair.tp} trades=${_tradeCount}`);
    }

    if (pair.data.hasPosition && !await checkTP(pair)) {
      return false;
    }

    if (pair.data.hasPosition && !await checkSL(pair)) {
      return false;
    }

    if (!pair.data.hasPosition && !await checkEntry(pair)) {
      return false;
    }

    pair.data.lastTimestamp = bars1[bars1.length-1].timestamp;
  } catch (error) {
    logger.error(`[checkTrade] error ${getPairString(pair)} `, error);
    return false;
  }

  return true;
}

const checkEntry = async (pair: TradingPair) => {
  if (Math.abs(_signal) < pair.tp)
    return true;
  
  const orderSide = _signal >= pair.tp ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
  
  logger.info(`${getPairString(pair)} signal=${_signal.toFixed(3)} spread=${_spread.toFixed(2)} ma=${_maLogSpread.toFixed(3)} ${pair.data.hasPosition ? `${pair.data.orderSide} tp/sl=${pair.data.orderSide == LiquidityOrderSide.BUY ? (_spread - pair.data.entry).toFixed(2) : (pair.data.entry - _spread).toFixed(2)} entry=${pair.data.entry.toFixed(2)} ` : ""}tp=${pair.tp} trades=${_tradeCount}`);
  logger.info(`*** ${orderSide} entry point found ${getPairString(pair)} *** signal=${_signal.toFixed(2)} spread=${_spread.toFixed(2)} buyPrice1=${_buyPrice1.toFixed(2)} sellPrice1=${_sellPrice1.toFixed(2)} buyPrice2=${_buyPrice2.toFixed(2)} sellPrice2=${_sellPrice2.toFixed(2)}`);
  logger.info(`ticks\r\n`, pair.data.ticks1[0], `\r\n`, pair.data.ticks2[0]);

  if (!await openPositions(pair, orderSide)) {
    return false;
  }

  pair.data.entry = _spread;
  pair.data.maLogSpreadEntry = _maLogSpread;
  pair.data.orderSide = orderSide;
  pair.data.hasPosition = true;

  return true;
}

const checkTP = async (pair: TradingPair) => {
  // check tp
  const exitSignal = pair.data.orderSide == LiquidityOrderSide.BUY ? _spread - pair.data.entry : _spread - pair.data.entry;
  const tpReached = pair.data.orderSide == LiquidityOrderSide.BUY && exitSignal >= pair.tp || pair.data.orderSide == LiquidityOrderSide.SELL && -exitSignal >= pair.tp;

  // check position profit
  const position1 = (await _trade1.mtsGetPositions(pair.tradeType1, pair.symbol1))[0];
  const position2 = (await _trade2.mtsGetPositions(pair.tradeType2, pair.symbol2))[0];
  const totalProfit = position1.unRealizedProfit + position2.unRealizedProfit;
  const targetTP = pair.data.orderPrice1 * pair.data.orderSize * pair.tp / 100;
  
  if (!tpReached || totalProfit < targetTP)
    return true;

  logger.info(`${getPairString(pair)} ${pair.data.orderSide} checkTP targetTP=${targetTP.toFixed(2)} totalProfit=${(totalProfit).toFixed(2)} profit1=${position1.unRealizedProfit.toFixed(2)} profit2=${position2.unRealizedProfit.toFixed(2)}`);
  logger.info(`${getPairString(pair)} signal=${_signal.toFixed(3)} spread=${_spread.toFixed(2)} ma=${_maLogSpread.toFixed(3)} ${pair.data.hasPosition ? `${pair.data.orderSide} tp/sl=${pair.data.orderSide == LiquidityOrderSide.BUY ? (_spread - pair.data.entry).toFixed(2) : (pair.data.entry - _spread).toFixed(2)} entry=${pair.data.entry.toFixed(2)} ` : ""}tp=${pair.tp} trades=${_tradeCount}`);
  logger.info(`*** ${pair.data.orderSide} exit point(TP) found ${getPairString(pair)} *** exit=${Math.abs(_spread).toFixed(2)} entry=${pair.data.entry.toFixed(2)} buyPrice1=${_buyPrice1.toFixed(2)} sellPrice1=${_sellPrice1.toFixed(2)} buyPrice2=${_buyPrice2.toFixed(2)} sellPrice2=${_sellPrice2.toFixed(2)}`);
  logger.info(`ticks\r\n`, pair.data.ticks1[0], `\r\n`, pair.data.ticks2[0]);

  if (!await closePositions(pair)) {
    return false;
  }

  pair.data.hasPosition = false;
  _tradeCount++;

  return true;
}

const checkSL = async (pair: TradingPair) => {
  // check sl
  const exitSignal = pair.data.orderSide == LiquidityOrderSide.BUY ? _spread - pair.data.entry : _spread - pair.data.entry;
  const slReached = pair.data.orderSide == LiquidityOrderSide.BUY && -exitSignal >= pair.sl || pair.data.orderSide == LiquidityOrderSide.SELL && exitSignal >= pair.sl;
  //const maSLReached = pair.maSL != 0 && Math.abs(pair.data.maLogSpreadEntry - _maLogSpread) >= pair.maSL;

  if (!slReached /*&& !maSLReached*/)
    return true;

  logger.info(`${getPairString(pair)} signal=${_signal.toFixed(3)} spread=${_spread.toFixed(2)} ma=${_maLogSpread.toFixed(3)} ${pair.data.hasPosition ? `${pair.data.orderSide} tp/sl=${pair.data.orderSide == LiquidityOrderSide.BUY ? (_spread - pair.data.entry).toFixed(2) : (pair.data.entry - _spread).toFixed(2)} entry=${pair.data.entry.toFixed(2)} ` : ""}tp=${pair.tp} trades=${_tradeCount}`);
  logger.info(`*** ${pair.data.orderSide} exit point(SL) found ${getPairString(pair)} *** exit=${Math.abs(_spread).toFixed(2)} entry=${pair.data.entry.toFixed(2)} maLogSpreadEntry=${pair.data.maLogSpreadEntry.toFixed(2)} buyPrice1=${_buyPrice1.toFixed(2)} sellPrice1=${_sellPrice1.toFixed(2)} buyPrice2=${_buyPrice2.toFixed(2)} sellPrice2=${_sellPrice2.toFixed(2)}`);
  logger.info(`ticks\r\n`, pair.data.ticks1[0], `\r\n`, pair.data.ticks2[0]);

  if (!await closePositions(pair)) {
    return false;
  }

  pair.data.hasPosition = false;
  _tradeCount++;

  return true;
}

const openPositions = async (pair: TradingPair, orderSide: LiquidityOrderSide) => {
  try {
    // check position status
    if (!await checkPositions(pair)) {
      await stopPairTrading(pair);
      return false;
    }    

    // check balance
    if (!await checkAccounts(pair)) {
      await stopPairTrading(pair);
      return false;
    }

    // execute order
    const orderSide1 = orderSide;
    const orderSide2 = orderSide == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
    const size = pair.tradeAmount > 0 ? parseFloat((pair.tradeAmount / pair.data.ticks1[0].askPrice1).toFixed(2)) : pair.tradeSize;
    const amount = pair.tradeAmount > 0 ? pair.tradeAmount : Math.round(pair.tradeSize * pair.data.ticks1[0].askPrice1);

    const orderResponse1 = await _trade1.mtsExecuteOrder(pair.tradeType1, pair.symbol1, orderSide1, LiquidityOrderType.MARKET, 0, size, amount);
    const orderResponse2 = await _trade2.mtsExecuteOrder(pair.tradeType2, pair.symbol2, orderSide2, LiquidityOrderType.MARKET, 0, size, amount);

    // need some delay to fully fill the order
    await delay(ORDER_EXECUTE_DELAY);

    const order1 = await _trade1.mtsGetOrderById(pair.tradeType1, pair.symbol1, orderResponse1.orderId);
    if (order1 == null || order1.status != LiquidityOrderStatus.FILLED) {
      logger.error(`[openPositions] open order1 error. ${getPairString(pair)} ${orderSide1} ${size} `, order1);
      return false;
    }
    
    const order2 = await _trade2.mtsGetOrderById(pair.tradeType2, pair.symbol2, orderResponse2.orderId);
    if (order2 == null || order2.status != LiquidityOrderStatus.FILLED) {
      logger.error(`[openPositions] open order2 error. ${getPairString(pair)} ${orderSide2} ${size} `, order2);
      return false;
    }

    pair.data.orderSize = size;
    pair.data.orderAmount = amount;
    pair.data.orderPrice1 = order1.price;
    pair.data.orderPrice2 = order2.price;

    logger.info(`open order success! ${getPairString(pair)} ${orderSide} ${pair.data.orderSize}\r\n`, order1, `\r\n`, order2);

    // save trade history
    saveTrade(pair, order1, order2, LiquidityPositionStatus.OPEN);
  } catch (error) {
    logger.error(`[openPositions] error ${getPairString(pair)} `, error);
    return false;
  }

  return true;
}

const closePositions = async (pair: TradingPair) => {
  try {
    // execute order
    const orderSide1 = pair.data.orderSide == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
    const orderSide2 = pair.data.orderSide == LiquidityOrderSide.BUY ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;

    const orderResponse1 = await _trade1.mtsExecuteOrder(pair.tradeType1, pair.symbol1, orderSide1, LiquidityOrderType.MARKET, 0, pair.data.orderSize, pair.data.orderAmount);
    const orderResponse2 = await _trade2.mtsExecuteOrder(pair.tradeType2, pair.symbol2, orderSide2, LiquidityOrderType.MARKET, 0, pair.data.orderSize, pair.data.orderAmount);

    // need some delay to fully fill the order
    await delay(ORDER_EXECUTE_DELAY);

    const order1 = await _trade1.mtsGetOrderById(pair.tradeType1, pair.symbol1, orderResponse1.orderId);
    if (order1 == null || order1.status != LiquidityOrderStatus.FILLED) {
      logger.error(`[closePositions] close order1 error. ${getPairString(pair)} ${orderSide1} ${pair.data.orderSize} `, order1);
      return false;
    }
    
    const order2 = await _trade2.mtsGetOrderById(pair.tradeType2, pair.symbol2, orderResponse2.orderId);
    if (order2 == null || order2.status != LiquidityOrderStatus.FILLED) {
      logger.error(`[closePositions] close order2 error. ${getPairString(pair)} ${orderSide2} ${pair.data.orderSize} `, order2);
      return false;
    }

    logger.info(`close positions success! ${getPairString(pair)} ${pair.data.orderSize}\r\n`, order1, `\r\n`, order2);

    // save trade history
    saveTrade(pair, order1, order2, LiquidityPositionStatus.CLOSE);
  } catch (error) {
    logger.error(`[closePositions] error ${getPairString(pair)} `, error);
    return false;
  }

  return true;
}

const closeAllPositions = async (pair: TradingPair) => {
  try {
    logger.warn(`closing all current positions ${getPairString(pair)} ...`);

    const positions1 = await _trade1.mtsGetPositions(pair.tradeType1, pair.symbol1);
    const positions2 = await _trade2.mtsGetPositions(pair.tradeType2, pair.symbol2);

    var order1 = null, order2 = null;

    if (positions1 != null && positions1.length > 0) {
      const position1 = positions1[0];
      const orderSide1 = position1.side == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
      const orderResponse1 = await _trade1.mtsExecuteOrder(pair.tradeType1, pair.symbol1, orderSide1, 
        LiquidityOrderType.MARKET, 0, position1.size, position1.amount);

      // need some delay to fully fill the order
      await delay(ORDER_EXECUTE_DELAY);
      
      order1 = await _trade1.mtsGetOrderById(pair.tradeType1, pair.symbol1, orderResponse1.orderId);
      if (order1 == null || order1.status != LiquidityOrderStatus.FILLED) {
        logger.error(`[closeAllPositions] close order1 error. ${getPairString(pair)} ${orderSide1} ${position1.size} `, order1);
      } else {
        logger.info(`close position1 success! ${getPairString(pair)} `, order1);
      }
    }

    if (positions2 != null && positions2.length > 0) {
      const position2 = positions2[0];
      const orderSide2 = position2.side == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
      const orderResponse2 = await _trade2.mtsExecuteOrder(pair.tradeType2, pair.symbol2, orderSide2, 
        LiquidityOrderType.MARKET, 0, position2.size, position2.amount);

      // need some delay to fully fill the order
      await delay(ORDER_EXECUTE_DELAY);

      order2 = await _trade2.mtsGetOrderById(pair.tradeType2, pair.symbol2, orderResponse2.orderId);
      if (order2 == null || order2.status != LiquidityOrderStatus.FILLED) {
        logger.error(`[closeAllPositions] close order2 error. ${getPairString(pair)} ${orderSide2} ${position2.size} `, order2);
        return false;
      }

      logger.info(`close position2 success! ${getPairString(pair)} `, orderSide2);
    }

    logger.info(`close all positions success! ${getPairString(pair)} `);

    if (order1 != null && order2 != null) {
      // save trade history
      saveTrade(pair, order1, order2, LiquidityPositionStatus.FORCE_CLOSE);
    }
  } catch (error) {
    logger.error(`[closeAllPositions] error ${getPairString(pair)} `, error);
    return false;
  }
  
  pair.data.hasPosition = false;

  return true;
}

const initPositions = async (pair: TradingPair) => {
  try {
    // get position
    const positions1 = await _trade1.mtsGetPositions(pair.tradeType1, pair.symbol1);
    const positions2 = await _trade2.mtsGetPositions(pair.tradeType2, pair.symbol2);

    if (((positions1 != null && positions1.length > 0) && (positions2 == null || positions2.length == 0)) || 
        ((positions1 == null || positions1.length == 0) && (positions2 != null && positions2.length > 0))) {
      logger.error(`[initPositions] one of pair positions is missing. ${getPairString(pair)} `, positions1, positions2);
      return false;
    }

    if (positions1 != null && positions1.length > 0 && positions2 != null && positions2.length > 0) {
      const position1 = positions1[0];
      const position2 = positions2[0];

      logger.info(`position1 `, position1);
      logger.info(`position2 `, position2);

      if (!checkPositionSize(position1, position2)) {
        logger.error(`[initPositions] pair position amounts are not same. ${getPairString(pair)}`);
        return false;
      }

      if (position1.side == position2.side) {
        logger.error(`[initPositions] one of pair position sides is wrong. ${getPairString(pair)}`);
        return false;
      }

      pair.data.hasPosition = true;
      pair.data.orderSize = position1.size;
      pair.data.orderAmount = position1.amount;
      pair.data.orderSide = position1.side;

      const price1 = position1.side == LiquidityOrderSide.BUY ? position1.entryPrice - pair.maxSpread1 : position1.entryPrice;
      const price2 = position1.side == LiquidityOrderSide.BUY ? position2.entryPrice : position2.entryPrice - pair.maxSpread2;
      pair.data.entry = (Math.log(price1) - Math.log(price2)) * 100;
      pair.data.maLogSpreadEntry = pair.data.orderSide == LiquidityOrderSide.BUY ? pair.data.entry + pair.tp : pair.data.entry - pair.tp;

      logger.info(`[initPositions] pair entry point has been set. ${getPairString(pair)} ${pair.data.orderSide} ${pair.data.orderSize} entry=${pair.data.entry.toFixed(2)}`);
    }
  } catch (error) {
    logger.error(`[initPositions] error `, error);
    return false;
  }

  return true;
}

const checkPositionSize = (position1: LiquidityPosition, position2: LiquidityPosition) => {
  return position1.size == position2.size || 
    (position1.amount != 0 && position2.amount != 0 && Math.abs(position1.amount - position2.amount) <= MAX_POSITON_AMOUNT_DIFF)
}

const terminateStrategy = async () => {
  _running = false;
}

// save trade history
const saveTrade = (pair: TradingPair, order1: LiquidityFuturesOrder, order2: LiquidityFuturesOrder, positionStatus: LiquidityPositionStatus, comment: string = "") => {
  const isBuy = order1.side == LiquidityOrderSide.BUY;
  const isOpen = positionStatus == LiquidityPositionStatus.OPEN;
  const marketPrice1 = isBuy ? _buyPrice1 : _sellPrice1;
  const marketPrice2 = isBuy ? _buyPrice2 : _sellPrice2;
  const slippage1 = isBuy ? (order1.price - marketPrice1) / marketPrice1 * 100 : (marketPrice1 - order1.price) / marketPrice1 * 100;
  const slippage2 = isBuy ? (marketPrice2 - order2.price) / marketPrice2 * 100 : (order2.price - marketPrice2) / marketPrice2 * 100;
  const entrySignal = isOpen ? _signal : 0;
  const exitSignal = isOpen ? 0 : _signal;
  const fee1 = order1.price * pair.data.orderSize / 100 * pair.tradingFee1;
  const fee2 = order2.price * pair.data.orderSize / 100 * pair.tradingFee2;
  const profit1 = isOpen ? 0 : (isBuy ? (pair.data.orderPrice1 - order1.price) * pair.data.orderSize : (order1.price - pair.data.orderPrice1) * pair.data.orderSize);
  const profit2 = isOpen ? 0 : (isBuy ? (order2.price - pair.data.orderPrice2) * pair.data.orderSize : (pair.data.orderPrice2 - order2.price) * pair.data.orderSize);
  const netProfit1 = profit1 - fee1;
  const netProfit2 = profit2 - fee2;
  const dateTime1 = convertDateToString(epochToDate(order1.updateTime));
  const dateTime2 = convertDateToString(epochToDate(order2.updateTime));

  const log1 = `${pair.exchange1}.${pair.symbol1} ${order1.side} ${positionStatus} ${pair.data.orderSize} price=${order1.price}(${marketPrice1}, ${slippage1.toFixed(2)}%) entry signal=${entrySignal.toFixed(2)} exit signal=${exitSignal.toFixed(2)} fee=${fee1.toFixed(2)} profit=${profit1.toFixed(2)} netProfit=${netProfit1.toFixed(2)} comment=${comment}`;
  const log2 = `${pair.exchange2}.${pair.symbol2} ${order2.side} ${positionStatus} ${pair.data.orderSize} price=${order2.price}(${marketPrice2}, ${slippage2.toFixed(2)}%) entry signal=${entrySignal.toFixed(2)} exit signal=${exitSignal.toFixed(2)} fee=${fee2.toFixed(2)} profit=${profit2.toFixed(2)} netProfit=${netProfit2.toFixed(2)} comment=${comment}`;

  logger.info(log1);
  logger.info(log2);

  // saveTradeToFile(
  //   dateTime1, pair.exchange1, pair.symbol1, pair.tradeType1, positionStatus, order1.side, pair.data.orderSize, order1.price, marketPrice1, slippage1,
  //   entrySignal, exitSignal, fee1, profit1, netProfit1, comment
  // );
  
  // saveTradeToFile(
  //   dateTime2, pair.exchange2, pair.symbol2, pair.tradeType2, positionStatus, order2.side, pair.data.orderSize, order2.price, marketPrice2, slippage2,
  //   entrySignal, exitSignal, fee2, profit2, netProfit2, comment
  // );
}
