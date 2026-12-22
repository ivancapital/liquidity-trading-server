
import BinanceApi from 'binance-api-node'

import { logger } from '../../monitor/logger';
import { convertBinanceCandlesToBars, convertBinanceFuturesDepthToTick, convertBinanceFuturesPosition, convertBinanceMarketDepthToTick, convertToBiananceTimeframeToString, convertBinanceFuturesOrderResponse, convertBinanceFuturesOrderResult, convertBinanceUserTrade, convertBinanceOrderResponse, convertOrderResultToLiquidityOrder, convertBinanceSymbolInfo, convertFuturesOrdersToLiquidityOrder, convertFuturesAlgoOrdersToLiquidityOrder } from '../../utils/convertHelper';
import { LiquidityCrossMarginAccount, LiquidityFuturesAccount, LiquidityFuturesAccountDetails, LiquidityIsolatedMarginAccount, LiquiditySpotAccount } from '../../models/account';
import { LiquidityFuturesOrder, LiquidityFuturesPnl, LiquidityFuturesTrade, LiquidityOrder, LiquidityPosition } from '../../models/trade';
import { ExchangeType, LiquidityOrderSide, LiquidityOrderType, LiquiditySideEffectType, Timeframe, TradeType } from '../../models/enums';
import { delay, withRetry, withTimeout } from '../../utils/utilsHelper';
import { Bar } from '../../models/public';
import { LiquidityTradeBase } from './liquidity-trade-base';

const HISTORY_CANDLE_COUNT = 500;
const UPDATE_SYMBOL_INFO_INTERVAL = 1000 * 60 * 60 * 2; // 2 hours
const SERVER_TIME_SYNC_INTERVAL = 1000 * 60 * 10; // 10 minutes
const RETRY_COUNT = 3;
const RETRY_DELAY = 2000;
// binance-api-node ignores the httpClient timeout option, so requests are bounded here
const REQUEST_TIMEOUT = 60 * 1000;
// pause used when a rate limit response does not say how long the ban lasts
const RATE_LIMIT_COOLDOWN = 60 * 1000;

const TRADING_STATUS = "TRADING";
const RECV_WINDOW = 30000; // 30 seconds
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const FUTURES_INCOME_CHUNK_DAYS = 7;
const FUTURES_INCOME_PAGE_SIZE = 1000;
const FUTURES_PNL_INCOME_TYPES = ["REALIZED_PNL", "COMMISSION", "FUNDING_FEE"];

const RETRY_ERRORS = ["Timestamp for this request is outside of the recvWindow",
                      "Request throttled by system-level protection",
                      "An unknown error occured while processing the request",
                      "Timeout waiting for response from backend server"];

// binance order types for the non-futures (spot / margin) endpoints
const SPOT_ORDER_TYPES = {
  [LiquidityOrderType.MARKET]: 'MARKET',
  [LiquidityOrderType.LIMIT]: 'LIMIT',
  [LiquidityOrderType.STOP]: 'STOP_LOSS_LIMIT',
  [LiquidityOrderType.TAKE_PROFIT]: 'TAKE_PROFIT_LIMIT',
};

// binance rate limits and bans apply per IP, so every binance session on this server shares the pause
var _requestsPausedUntil = 0;

export class LiquidityBinanceTrade extends LiquidityTradeBase {
  exchange: ExchangeType = ExchangeType.BINANCE;

  private binance = null;

  private symbolIntervalId = null;
  private serverTimeOffsetIntervalId = null;
  private serverTimeOffset: number = 0;
  // close handles returned by websocket subscriptions
  private wsCloseHandles: (() => void)[] = [];

  async mtsStartService() : Promise<void> {
    if (this.initSuccess) {
      logger.warn(`binance service is already started.`);
      return;
    }

    try {
      this.binance = this.guardClient(BinanceApi({
        apiKey: this.options.apiKey,
        apiSecret: this.options.apiSecret,
      }));

      // check api key and api secret
      await this.binance.accountInfo(this.signed());

      await this.initialize();

      logger.info(`init binance service success.`);

      this.initSuccess = true;
    } catch (error) {
      logger.error(`[mtsStartService error] ${this.exchange} ${error}`);
      this.stopTimers();
      throw `${error}`;
    }
  }

  async mtsStopService(): Promise<void> {
    this.deinitialize();
    this.initSuccess = false;

    this.stopTimers();

    for (const close of this.wsCloseHandles) {
      try {
        close();
      } catch (error) {
        logger.warn(`[mtsStopService] ${this.exchange} websocket close error`, error);
      }
    }
    this.wsCloseHandles = [];
  }

  private stopTimers() {
    clearInterval(this.symbolIntervalId);
    clearInterval(this.serverTimeOffsetIntervalId);
  }

  private async initialize() {
    await this.syncServerTimeOffset();
    await this.updateSymbolInfo();

    this.symbolIntervalId = setInterval(() => this.updateSymbolInfo(), UPDATE_SYMBOL_INFO_INTERVAL);
    this.serverTimeOffsetIntervalId = setInterval(() => this.syncServerTimeOffset(), SERVER_TIME_SYNC_INTERVAL);
  };

  async updateSymbolInfo() {
    try {
      const spotInfo = await this.binance.exchangeInfo();
      const futuresInfo = await this.binance.futuresExchangeInfo();

      this.spotSymbols = spotInfo.symbols.filter(s => s.status == TRADING_STATUS).map(convertBinanceSymbolInfo);
      this.futuresSymbols = futuresInfo.symbols.filter(s => s.status == TRADING_STATUS).map(convertBinanceSymbolInfo);

      logger.info(`updated binance symbol info. spot=${this.spotSymbols.length} symbols, futures=${this.futuresSymbols.length}`);
    } catch (error) {
      logger.error(`[updateSymbolInfo] error`, this.exchange, error);
    }
  }

  private async syncServerTimeOffset(): Promise<void> {
    try {
      const serverTime = await this.binance.time();
      const localTime = Date.now();
      this.serverTimeOffset = serverTime - localTime;

      //logger.info(`[syncServerTimeOffset] ${this.exchange} ${serverTime} ${localTime} server time offset (ms): ${this.serverTimeOffset}`);
    } catch (error) {
      logger.error(`[syncServerTimeOffset] error. ${this.exchange}`, error);
    }
  }

  /** Wraps every rest call with a timeout and the shared rate limit pause. Websocket streams pass through. */
  private guardClient(client) {
    return new Proxy(client, {
      get: (target, property) => {
        const value = target[property];
        if (typeof value != 'function')
          return value;

        return (...args) => this.guardedRequest(String(property), () => value.apply(target, args));
      }
    });
  }

  private async guardedRequest(name: string, request: () => Promise<any>) {
    if (Date.now() < _requestsPausedUntil)
      throw new Error(`[${name}] binance requests are paused until ${new Date(_requestsPausedUntil).toISOString()} after a rate limit response.`);

    try {
      return await withTimeout(Promise.resolve(request()), REQUEST_TIMEOUT, `[${name}] binance request timed out after ${REQUEST_TIMEOUT}ms.`);
    } catch (error) {
      this.pauseOnRateLimit(error);
      throw error;
    }
  }

  // HTTP 429 (too many requests) and 418 (IP banned); continuing to send requests extends the ban
  private pauseOnRateLimit(error: any) {
    const message = `${error?.message ?? error}`;
    const isRateLimited = error?.code == -1003 || /^(429|418)\b/.test(message) || /too many requests|banned until/i.test(message);
    if (!isRateLimited)
      return;

    const bannedUntil = parseInt(message.match(/banned until (\d+)/i)?.[1] ?? "0");
    _requestsPausedUntil = Math.max(_requestsPausedUntil, bannedUntil || Date.now() + RATE_LIMIT_COOLDOWN);

    logger.error(`[pauseOnRateLimit] ${this.exchange} rate limited. pausing all binance requests until ${new Date(_requestsPausedUntil).toISOString()}`, message);
  }

  /** Adds recvWindow and a server-synced timestamp to a signed request payload. */
  private signed(params: any = {}) {
    return { ...params, recvWindow: RECV_WINDOW, timestamp: Date.now() + this.serverTimeOffset };
  }

  private isRetryError(error: any) {
    const message = `${error}`;
    return RETRY_ERRORS.some(retryMessage => message.includes(retryMessage));
  }

  /** Retries transient binance errors, resyncing server time between attempts. */
  private withBinanceRetry<T>(action: () => Promise<T>): Promise<T> {
    return withRetry(action, RETRY_COUNT, error => this.isRetryError(error), async () => {
      await this.syncServerTimeOffset();
      await delay(RETRY_DELAY);
    });
  }

  async mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean> {
    const isFutures = tradeType == TradeType.FUTURES;
    if (!isFutures && !this.isSpotMarket(tradeType))
      return false;

    if (!this.mtsGetSymbolList(tradeType).includes(symbol)) {
      logger.error(`binance ${this.getMarketType(tradeType)} symbol does not exsit. symbol = ${symbol}`);
      return false;
    }

    this.initQuoteSubscription(tradeType, symbol);

    for (const timeframe of timeframes) {
      if (!this.claimSubscription(tradeType, symbol, timeframe))
        continue;

      const interval = convertToBiananceTimeframeToString(timeframe);

      // fetch historic data
      try {
        this.getBarCache(tradeType)[this.getBarKey(symbol, timeframe)] = await this.mtsGetBarsWithoutSubscription(tradeType, symbol, timeframe);
      } catch (error) {
        this.releaseSubscription(tradeType, symbol, timeframe);
        throw error;
      }

      // subscribe bars
      const onCandle = candle => this.updateBar(tradeType, symbol, timeframe, convertBinanceCandlesToBars([candle])[0]);
      this.wsCloseHandles.push(isFutures
        ? this.binance.ws.futuresCandles(symbol, interval, onCandle)
        : this.binance.ws.candles(symbol, interval, onCandle));
    }

    // subscribe ticks
    if (!this.claimSubscription(tradeType, symbol, "tick"))
      return true;

    const onDepth = depth => {
      if (!depth["a"] || !depth["b"] || depth["a"].length == 0 && depth["b"].length == 0)
        return;

      this.addTick(tradeType, symbol, isFutures ? convertBinanceFuturesDepthToTick(depth) : convertBinanceMarketDepthToTick(depth));
    };
    this.wsCloseHandles.push(isFutures
      ? this.binance.ws.futuresDepth(symbol, onDepth, false)
      : this.binance.ws.depth(symbol, onDepth, false));

    return true;
  }

  async mtsGetAllPrices(tradeType: TradeType) {
    const isFutures = tradeType == TradeType.FUTURES;
    if (!isFutures && !this.isSpotMarket(tradeType))
      return undefined;

    const prices = isFutures
      ? await this.binance.futuresPrices(this.signed())
      : await this.binance.prices(this.signed());

    const filtered = {};
    for (const symbol of this.getSymbolCache(tradeType))
      filtered[symbol.symbol] = prices[symbol.symbol];

    return filtered;
  }

  async mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]> {
    try {
      const params = this.signed({ symbol, interval: convertToBiananceTimeframeToString(timeframe), limit: HISTORY_CANDLE_COUNT });

      if (tradeType == TradeType.FUTURES)
        return convertBinanceCandlesToBars(await this.binance.futuresCandles(params));

      if (this.isSpotMarket(tradeType))
        return convertBinanceCandlesToBars(await this.binance.candles(params));

      throw { error: `[mtsGetBarsWithoutSubscription] unsupported tradeType. ${this.exchange} ${tradeType}` };
    } catch (e) {
      const message = `[mtsGetBarsWithoutSubscription] ${this.exchange} error=${e}`;
      logger.error(`[mtsGetBarsWithoutSubscription] ${this.exchange} error`, e);
      throw { error: message };
    }
  }

  async mtsGetOrderBook(tradeType: TradeType, symbol: string) {
    const params = this.signed({ symbol, limit: 1000 });

    if (tradeType == TradeType.FUTURES)
      return await this.binance.futuresBook(params);

    if (this.isSpotMarket(tradeType))
      return await this.binance.book(params);
  }

  async mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string) {
    switch (tradeType) {
      case TradeType.SPOT:
        return await this.getSpotAccountInfo(asset);
      case TradeType.CROSS_MARGIN:
        return await this.getCrossMarginAccountInfo(asset);
      case TradeType.ISOLATED_MARGIN:
        return await this.getIsolatedMarginAccountInfo(symbol);
      case TradeType.FUTURES:
        return await this.getFuturesAccountInfo(asset);
    }
  }

  async getSpotAccountInfo(asset: string) : Promise<LiquiditySpotAccount> {
    try {
      const response = await this.binance.accountInfo(this.signed());
      const balance = response.balances.find(b => b.asset == asset);

      if (balance) {
        return {
          asset,
          free: parseFloat(balance.free),
          locked: parseFloat(balance.locked),
          enabled: response.canTrade
        };
      }
    } catch (error) {
      logger.error(`[getSpotAccountInfo error] ${this.exchange}`, error);
      throw error;
    }

    logger.error(`[getSpotAccountInfo] error asset not found ${this.exchange} ${asset}`);

    return null;
  }

  async getCrossMarginAccountInfo(asset: string) : Promise<LiquidityCrossMarginAccount> {
    try {
      const response = await this.binance.marginAccountInfo(this.signed());
      const userAsset = response.userAssets.find(a => a.asset == asset);

      if (userAsset) {
        return {
          asset,
          free: parseFloat(userAsset.free),
          locked: parseFloat(userAsset.locked),
          borrowed: parseFloat(userAsset.borrowed),
          interest: parseFloat(userAsset.interest),
          netAsset: parseFloat(userAsset.netAsset)
        };
      }
    } catch (error) {
      logger.error(`[getCrossMarginAccountInfo error] ${this.exchange}`, error);
      throw error;
    }

    logger.error(`[getCrossMarginAccountInfo] error asset not found ${this.exchange} ${asset}`);

    return null;
  }

  async getIsolatedMarginAccountInfo(symbol: string) : Promise<LiquidityIsolatedMarginAccount> {
    try {
      const response = await this.binance.marginIsolatedAccount(this.signed({ symbols: symbol }));
      const asset = response.assets.find(a => a.symbol == symbol);

      if (asset) {
        return {
          symbol,
          marginLevel: parseFloat(asset.marginLevel),
          indexPrice: parseFloat(asset.indexPrice),
          liquidatePrice: parseFloat(asset.liquidatePrice),
          baseBorrowed: parseFloat(asset.baseAsset.borrowed),
          baseFree: parseFloat(asset.baseAsset.free),
          baseInterest: parseFloat(asset.baseAsset.interest),
          baseLocked: parseFloat(asset.baseAsset.locked),
          baseTotalAsset: parseFloat(asset.baseAsset.totalAsset),
          quoteBorrowed: parseFloat(asset.quoteAsset.borrowed),
          quoteFree: parseFloat(asset.quoteAsset.free),
          quoteInterest: parseFloat(asset.quoteAsset.interest),
          quoteLocked: parseFloat(asset.quoteAsset.locked),
          quoteTotalAsset: parseFloat(asset.quoteAsset.totalAsset),
          enabled: asset.isolatedCreated && asset.tradeEnabled && asset.baseAsset.borrowEnabled && asset.quoteAsset.borrowEnabled
        };
      }
    } catch (error) {
      logger.error(`[getMarginAccountInfo] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }

    logger.error(`[getMarginAccountInfo] error symbol not found ${this.exchange} ${symbol}`);

    return null;
  }

  async getFuturesAccountInfo(asset: string) : Promise<LiquidityFuturesAccount> {
    try {
      const response = await this.binance.futuresAccountBalance(this.signed());
      const result = response.find(r => r.asset == asset);

      if (result) {
        return {
          asset,
          balance: parseFloat(result.balance),
          crossWalletBalance: parseFloat(result.crossWalletBalance),
          crossUnPnl: parseFloat(result.crossUnPnl),
          availableBalance: parseFloat(result.availableBalance),
          maxWithdrawAmount: parseFloat(result.maxWithdrawAmount),
          enabled: result["marginAvailable"]
        };
      }
    } catch (error) {
      logger.error(`getFuturesAccountInfo error. ${this.exchange} ${asset} `, error);
      throw error;
    }

    logger.error(`[getFuturesAccountInfo] error asset not found ${this.exchange} ${asset}`);

    return null;
  }

  async mtsGetAccountDetails(tradeType: TradeType, symbols: string) {
    switch (tradeType) {
      case TradeType.SPOT:
      case TradeType.CROSS_MARGIN:
        return null;
      case TradeType.ISOLATED_MARGIN:
        return await this.getIsolatedMarginAccountInfo(symbols);
      case TradeType.FUTURES:
        return await this.getFuturesAccountDetails();
    }
  }

  async getFuturesAccountDetails(): Promise<LiquidityFuturesAccountDetails> {
    try {
      const response = await this.binance.futuresAccountInfo(this.signed());

      return {
        totalInitialMargin: parseFloat(response.totalInitialMargin),
        totalMaintMargin: parseFloat(response.totalMaintMargin),
        totalWalletBalance: parseFloat(response.totalWalletBalance),
        totalUnrealizedProfit: parseFloat(response.totalUnrealizedProfit),
        totalMarginBalance: parseFloat(response.totalMarginBalance),
        totalPositionInitialMargin: parseFloat(response.totalPositionInitialMargin),
        totalOpenOrderInitialMargin: parseFloat(response.totalOpenOrderInitialMargin),
        totalCrossWalletBalance: parseFloat(response.totalCrossWalletBalance),
        totalCrossUnPnl: parseFloat(response.totalCrossUnPnl),
        availableBalance: parseFloat(response.availableBalance),
        maxWithdrawAmount: parseFloat(response.maxWithdrawAmount),
      };
    } catch (error) {
      logger.error(`getFuturesAccountDetails error. ${this.exchange} `, error);
      throw error;
    }
  }

  async mtsGetFuturesLeverage(symbol: string) {
    try {
      const response = await this.binance.futuresLeverageBracket(this.signed({ symbol }));

      return response[0].brackets;
    } catch (error) {
      logger.error(`[mtsGetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async mtsSetFuturesLeverage(symbol: string, leverage: number) {
    try {
      return await this.binance.futuresLeverage(this.signed({ symbol, leverage }));
    } catch (error) {
      logger.error(`[mtsSetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async mtsTransfer(type: string, asset: string, amount: string) {
    try {
      return await this.binance.universalTransfer(this.signed({ type, asset, amount }));
    } catch (error) {
      logger.error(`[mtsTransfer] error. ${this.exchange} ${type} ${asset} ${amount}`, error);
      throw error;
    }
  }

  async mtsWithdraw(coin: string, network: string, address: string, amount: number) {
    try {
      return await this.binance.withdraw(this.signed({ coin, network, address, amount }));
    } catch (error) {
      logger.error(`[mtsWithdraw] error. ${this.exchange} ${coin} ${address} ${amount}`, error);
      throw error;
    }
  }

  async mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number) {
    switch (tradeType) {
      case TradeType.SPOT:
        return await this.executeBinanceSpotOrder(symbol, orderSide, orderType, price, quantity);
      case TradeType.CROSS_MARGIN:
        return await this.executeBinanceMarginOrder(symbol, orderSide, orderType, price, quantity, false, LiquiditySideEffectType.NO_SIDE_EFFECT);
      case TradeType.ISOLATED_MARGIN:
        return await this.executeBinanceMarginOrder(symbol, orderSide, orderType, price, quantity, true, LiquiditySideEffectType.NO_SIDE_EFFECT);
      case TradeType.FUTURES:
        return await this.executeBinanceFuturesOrder(symbol, orderSide, orderType, price, quantity);
    }
  }

  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0) {
    if (tradeType != TradeType.FUTURES)
      throw { error: `[mtsCloseOrder] ${this.exchange} ${tradeType} is not supported.` };

    try {
      const position = await this.getPositionToClose(tradeType, symbol, orderSide);
      const quantity = size > 0 ? Math.min(size, position.size) : position.size;

      // reduce-only orders only shrink the position, so they need no free margin
      return await this.executeBinanceFuturesOrder(symbol, orderSide, LiquidityOrderType.MARKET, 0, quantity, true);
    } catch (error) {
      logger.error(`[mtsCloseOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${size}`, error);
      throw error;
    }
  }

  /** Builds a spot / margin order payload, or throws for order types those markets do not support. */
  private getSpotOrderParams(context: string, symbol: string, side, orderType: LiquidityOrderType, price: string, quantity: string) {
    const type = SPOT_ORDER_TYPES[orderType];
    if (!type) {
      const message = `[${context}] ${this.exchange} ${orderType} is not supported.`;
      logger.error(message);
      throw { error: message };
    }

    switch (orderType) {
      case LiquidityOrderType.MARKET:
        return { symbol, side, quantity, type };
      case LiquidityOrderType.LIMIT:
        return { symbol, side, price, quantity, type, timeInForce: 'GTC' };
      default:
        return { symbol, side, price, quantity, stopPrice: price, type };
    }
  }

  async executeBinanceSpotOrder(symbol: string, side, orderType: LiquidityOrderType, priceNumber: number, quantityNumber: number): Promise<LiquidityOrder> {
    const quantity = quantityNumber.toString();

    try {
      const params = this.getSpotOrderParams("executeBinanceSpotOrder", symbol, side, orderType, priceNumber.toString(), quantity);
      const response = await this.binance.order(this.signed(params));

      logger.info(`[executeBinanceSpotOrder] response ${this.exchange} ${symbol} `, response);

      return convertBinanceOrderResponse(response);
    } catch (error) {
      logger.error(`[executeBinanceSpotOrder] error. ${this.exchange} ${symbol} ${quantity} ${side} `, error);
      throw error;
    }
  }

  async executeBinanceMarginOrder(symbol: string, side, orderType: LiquidityOrderType, priceNumber: number, quantityNumber: number, isIsolated: boolean, sideEffectType: LiquiditySideEffectType): Promise<LiquidityOrder> {
    try {
      const symbolData = this.spotSymbols.find(s => s.symbol == symbol);
      if (symbolData == null) {
        const message = `[executeBinanceMarginOrder] ${this.exchange} ${symbol} does not exist`;
        logger.error(message);
        throw { error: message }
      }

      // round quantity and price
      const quantity = symbolData.quantityPrecision ? quantityNumber.toFixed(symbolData.quantityPrecision) : quantityNumber.toString();
      const price = symbolData.pricePrecision ? priceNumber.toFixed(Math.max(0, symbolData.pricePrecision - 1)) : priceNumber.toString();

      const params = this.getSpotOrderParams("executeBinanceMarginOrder", symbol, side, orderType, price, quantity);
      const response = await this.binance.marginOrder(this.signed({ ...params, isIsolated, sideEffectType }));

      logger.info(`[executeBinanceMarginOrder] response ${this.exchange} ${symbol} `, response);

      return convertBinanceOrderResponse(response);
    } catch (error) {
      logger.error(`[executeBinanceMarginOrder] error. ${this.exchange} ${symbol} ${quantityNumber} ${side} `, error);
      throw error;
    }
  }

  async executeBinanceFuturesOrder(symbol: string, side, orderType: LiquidityOrderType, priceNumber: number, quantityNumber: number, reduceOnly: boolean = false): Promise<LiquidityFuturesOrder> {
    try {
      const symbolData = this.futuresSymbols.find(s => s.symbol == symbol);
      if (symbolData == null) {
        const message = `[executeBinanceFuturesOrder] ${this.exchange} ${symbol} does not exist`;
        logger.error(message);
        throw { error: message }
      }

      // round quantity and price
      const precision = symbolData.quantityPrecision || 0;
      const quantity = symbolData.quantityPrecision ? quantityNumber.toFixed(symbolData.quantityPrecision) : quantityNumber.toString();
      const price = priceNumber.toFixed(Math.max(0, symbolData.pricePrecision - 1));
      const maxQuantity = parseFloat(`${symbolData.maxOrderQuantity}`);
      var remainingQuantity = parseFloat(quantity);

      if (!(maxQuantity > 0) || remainingQuantity <= maxQuantity)
        return await this.executeBinanceFuturesOrderFunction(symbol, side, orderType, price, quantity, quantityNumber.toString(), reduceOnly);

      // split orders larger than the market max quantity
      var response: LiquidityFuturesOrder;
      while (remainingQuantity > 0) {
        const orderQuantity = Math.min(remainingQuantity, maxQuantity);
        response = await this.executeBinanceFuturesOrderFunction(symbol, side, orderType, price, orderQuantity.toFixed(precision), quantityNumber.toString(), reduceOnly);
        // round to the quantity precision so float residue does not trigger an extra tiny order
        remainingQuantity = parseFloat((remainingQuantity - orderQuantity).toFixed(precision));
      }

      return response;
    } catch (error) {
      logger.error(`[executeBinanceFuturesOrder] error. ${this.exchange} ${symbol} ${side} ${orderType} ${priceNumber} ${quantityNumber}`, error);
      throw error;
    }
  }

  async executeBinanceFuturesOrderFunction(symbol: string, side, orderType: LiquidityOrderType, price: string, quantity: string, callbackRate: string, reduceOnly: boolean = false): Promise<LiquidityFuturesOrder> {
    var params;

    switch (orderType) {
      case LiquidityOrderType.MARKET:
        params = { symbol, side, quantity, type: orderType };
        break;
      case LiquidityOrderType.LIMIT:
        params = { symbol, side, price, quantity, type: orderType, timeInForce: 'GTC' };
        break;
      case LiquidityOrderType.STOP:
      case LiquidityOrderType.TAKE_PROFIT:
        params = { symbol, side, price, quantity, stopPrice: price, type: orderType };
        break;
      case LiquidityOrderType.STOP_MARKET:
      case LiquidityOrderType.TAKE_PROFIT_MARKET:
        params = { symbol, side, quantity, stopPrice: price, type: orderType, closePosition: "true" };
        break;
      case LiquidityOrderType.TRAILING_STOP_MARKET:
        params = { symbol, side, activationPrice: price, callbackRate, type: orderType };
        break;
      default:
        throw { error: `[executeBinanceFuturesOrderFunction] ${this.exchange} ${orderType} is not supported.` };
    }

    if (reduceOnly)
      params.reduceOnly = "true";

    const response = await this.binance.futuresOrder(this.signed(params));

    logger.info(`[executeBinanceFuturesOrderFunction] response ${this.exchange} ${symbol} ${side} ${orderType} ${price} ${quantity} ${callbackRate}`, response);

    return convertBinanceFuturesOrderResponse(response);
  }

  async mtsGetPositions(tradeType: TradeType, symbol: string): Promise<LiquidityPosition[]> {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      return await this.withBinanceRetry(async () => {
        const positions = await this.binance.futuresPositionRisk(this.signed(symbol ? { symbol } : {}));

        return positions.map(convertBinanceFuturesPosition).filter(position => position != null);
      });
    } catch (error) {
      logger.error(`[getFuturesPositions] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetOpenOrders(tradeType: TradeType, symbol: string) {
    switch (tradeType) {
      case TradeType.SPOT:
        return await this.getBinanceSpotOpenOrders(symbol);
      case TradeType.CROSS_MARGIN:
        return await this.getBinanceMarginOpenOrders(symbol, false);
      case TradeType.ISOLATED_MARGIN:
        return await this.getBinanceMarginOpenOrders(symbol, true);
      case TradeType.FUTURES:
        return await this.getBinanceFuturesOpenOrders(symbol);
    }
  }

  async getBinanceSpotOpenOrders(symbol: string): Promise<LiquidityOrder[]> {
    try {
      const response = await this.binance.openOrders(this.signed(symbol ? { symbol } : {}));

      return response.map(convertOrderResultToLiquidityOrder);
    } catch (error) {
      logger.error(`[getBinanceSpotOpenOrders] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  async getBinanceMarginOpenOrders(symbol: string, isIsolated: boolean): Promise<LiquidityOrder[]> {
    try {
      const response = await this.binance.marginOpenOrders(this.signed({ symbol, isIsolated }));

      return response.map(convertOrderResultToLiquidityOrder);
    } catch (error) {
      logger.error(`[getBinanceMarginOpenOrders] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  async getBinanceFuturesOpenOrders(symbol: string): Promise<LiquidityFuturesOrder[]> {
    try {
      return await this.withBinanceRetry(async () => {
        const orders = await this.binance.futuresOpenOrders(this.signed({ symbol }));
        const algoOrders = await this.binance.futuresGetOpenAlgoOrders(this.signed({ symbol }));

        return [...orders.map(convertFuturesOrdersToLiquidityOrder), ...algoOrders.map(convertFuturesAlgoOrdersToLiquidityOrder)];
      });
    } catch (error) {
      logger.error(`[getBinanceFuturesOpenOrders] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string): Promise<LiquidityFuturesOrder> {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      const order = await this.binance.futuresGetOrder(this.signed({ symbol, orderId }));

      return convertBinanceFuturesOrderResult(order);
    } catch (error) {
      logger.error(`[getFuturesOrderById] error. ${this.exchange} ${symbol} ${orderId} `, error);
      throw error;
    }
  }

  async mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo: boolean = false) {
    try {
      var response;

      switch (tradeType) {
        case TradeType.SPOT:
          response = await this.binance.cancelOrder(this.signed({ symbol, orderId }));
          break;
        case TradeType.CROSS_MARGIN:
        case TradeType.ISOLATED_MARGIN:
          response = await this.binance.marginCancelOrder(this.signed({ symbol, orderId, isIsolated: tradeType == TradeType.ISOLATED_MARGIN }));
          break;
        case TradeType.FUTURES:
          response = isAlgo
            ? await this.binance.futuresCancelAlgoOrder(this.signed({ algoId: orderId }))
            : await this.binance.futuresCancelOrder(this.signed({ symbol, orderId }));
          break;
      }

      logger.info(`[mtsCancelOrder] response ${this.exchange} ${tradeType} ${symbol} ${orderId} ${isAlgo} `, response);

      return response;
    } catch (error) {
      logger.error(`[mtsCancelOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderId} ${isAlgo} `, error);
      throw error;
    }
  }

  async mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo: boolean = false) {
    try {
      var response;

      switch (tradeType) {
        case TradeType.SPOT:
          response = await this.binance.cancelOpenOrders(this.signed({ symbol }));
          break;
        case TradeType.CROSS_MARGIN:
        case TradeType.ISOLATED_MARGIN:
          response = await this.binance.marginCancelOpenOrders(this.signed({ symbol, isIsolated: tradeType == TradeType.ISOLATED_MARGIN }));
          break;
        case TradeType.FUTURES:
          response = isAlgo
            ? await this.binance.futuresCancelAllAlgoOpenOrders(this.signed({ symbol }))
            : await this.binance.futuresCancelAllOpenOrders(this.signed({ symbol }));
          break;
      }

      logger.info(`[mtsCancelAllOrders] response ${this.exchange} ${tradeType} ${symbol} ${isAlgo} `, response);

      return response;
    } catch (error) {
      logger.error(`[mtsCancelAllOrders] error. ${this.exchange} ${tradeType} ${symbol} ${isAlgo} `, error);
      throw error;
    }
  }

  async mtsGetFuturesUserTrades(symbol: string, limit: number): Promise<LiquidityFuturesTrade[]> {
    try {
      const trades = await this.binance.futuresUserTrades(this.signed(symbol ? { symbol, limit } : { limit }));

      return trades.map(convertBinanceUserTrade);
    } catch (error) {
      logger.error(`[mtsGetFuturesUserTrades] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  /**
   * Returns net USD(S)-M futures PNL for all symbols, settled in USDT.
   *
   * Binance's futures income endpoint currently exposes only the latest three
   * months of history. Consequently, periods longer than that and `allTime`
   * contain all history available from that endpoint, not necessarily the
   * lifetime history of the Binance account.
   */
  async mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl> {
    try {
      const now = Date.now() + this.serverTimeOffset;
      const startOfToday = new Date(now);
      startOfToday.setUTCHours(0, 0, 0, 0);
      const historyStart = new Date(startOfToday);
      historyStart.setUTCMonth(historyStart.getUTCMonth() - 3);

      const daysAgo = (days: number) => startOfToday.getTime() - days * DAY_IN_MILLISECONDS;
      const periodStarts = {
        today: startOfToday.getTime(),
        recent7Days: daysAgo(6),
        recent30Days: daysAgo(29),
        recent60Days: daysAgo(59),
        recent90Days: daysAgo(89),
        recent180Days: daysAgo(179),
        recent365Days: daysAgo(364)
      };

      const pnl: LiquidityFuturesPnl = {
        today: 0,
        recent7Days: 0,
        recent30Days: 0,
        recent60Days: 0,
        recent90Days: 0,
        recent180Days: 0,
        recent365Days: 0,
        allTime: 0
      };

      for (const incomeType of FUTURES_PNL_INCOME_TYPES) {
        for (var windowStart = historyStart.getTime(); windowStart <= now; ) {
          const windowEnd = Math.min(windowStart + FUTURES_INCOME_CHUNK_DAYS * DAY_IN_MILLISECONDS - 1, now);

          for (var page = 1; ; page++) {
            const incomes = await this.withBinanceRetry<any[]>(() => this.binance.futuresIncome(this.signed({
              incomeType,
              startTime: windowStart,
              endTime: windowEnd,
              page,
              limit: FUTURES_INCOME_PAGE_SIZE
            })));

            for (const income of incomes) {
              if (income.asset != "USDT")
                continue;

              const amount = parseFloat(income.income);
              if (!Number.isFinite(amount))
                continue;

              pnl.allTime += amount;

              for (const period of Object.keys(periodStarts)) {
                if (income.time >= periodStarts[period])
                  pnl[period] += amount;
              }
            }

            if (incomes.length < FUTURES_INCOME_PAGE_SIZE)
              break;
          }

          windowStart = windowEnd + 1;
        }
      }

      return pnl;
    } catch (error) {
      logger.error(`[mtsGetFuturesPnl] error. ${this.exchange}`, error);
      throw error;
    }
  }

  async createBinanceIsolatedMarginAccount(base: string, quote: string) {
    try {
      return await this.binance.marginCreateIsolated(this.signed({ base, quote }));
    } catch (error) {
      logger.error(`[createBinanceIsolatedMarginAccount] error. ${this.exchange} ${base} ${quote}`, error);
      throw error;
    }
  }

  async disableBinanceIsolatedMarginAccount(symbol: string) {
    try {
      return await this.binance.disableMarginAccount(this.signed({ symbol }));
    } catch (error) {
      logger.error(`[disableIsolatedMarginAccount] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async binanceMarginIsolatedTransfer(asset: string, symbol: string, transFrom, transTo, amount: number) {
    try {
      return await this.binance.marginIsolatedTransfer(this.signed({ asset, symbol, transFrom, transTo, amount }));
    } catch (error) {
      logger.error(`[binanceMarginIsolatedTransfer] error. ${this.exchange} ${asset} ${symbol} ${transFrom} ${transTo} ${amount}`, error);
      throw error;
    }
  }

  async binanceIsolatedMarginBorrow(symbol: string, asset: string, amount: string) {
    try {
      return await this.binance.marginLoan(this.signed({ symbol, asset, amount, isIsolated: "TRUE" }));
    } catch (error) {
      logger.error(`[binanceIsolatedMarginBorrow] error. ${this.exchange} ${symbol} ${asset} ${amount}`, error);
      throw error;
    }
  }

  async binanceIsolatedMarginRepay(symbol: string, asset: string, amount: string) {
    try {
      return await this.binance.marginRepay(this.signed({ symbol, asset, amount, isIsolated: "TRUE" }));
    } catch (error) {
      logger.error(`[binanceIsolatedMarginRepay] error. ${this.exchange} ${symbol} ${asset} ${amount}`, error);
      throw error;
    }
  }

  async binanceIsolatedMarginMaxBorrow(isolatedSymbol: string, asset: string) {
    try {
      return await this.binance.marginMaxBorrow(this.signed({ isolatedSymbol, asset }));
    } catch (error) {
      logger.error(`[binanceIsolatedMarginMaxBorrow] error. ${this.exchange} ${isolatedSymbol} ${asset}`, error);
      throw error;
    }
  }
}
