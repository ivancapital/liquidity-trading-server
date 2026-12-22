import axios, { Method } from "axios";

import { LiquidityFuturesAccount, LiquidityFuturesAccountDetails, LiquiditySpotAccount } from "../../models/account";
import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType, Timeframe, TradeType } from "../../models/enums";
import { Bar, LiquiditySymbol, Tick } from "../../models/public";
import { LiquidityFuturesOrder, LiquidityFuturesPnl, LiquidityFuturesTrade, LiquidityOrder, LiquidityPosition } from "../../models/trade";
import { logger } from "../../monitor/logger";
import { convertToBiananceTimeframeToString } from "../../utils/convertHelper";
import { delay } from "../../utils/utilsHelper";
import { LiquidityTradeBase } from "./liquidity-trade-base";
import { getCachedCurrentPrice } from "../../global/cache";
import CryptoJS from "crypto-js";

const HISTORY_CANDLE_COUNT = 500;
const UPDATE_SYMBOL_INFO_INTERVAL = 1000 * 60 * 60 * 2;
const QUOTE_POLL_INTERVAL = 1000;
const RECV_WINDOW = 30000;
const CONTRACT_RECV_WINDOW = 30;
const WITHDRAW_CONFIG_TTL = 1000 * 60 * 60;
const CLOSE_ORDER_MAX_ATTEMPTS = 10;
const CLOSE_ORDER_CHECK_DELAY = 500;

// Chains that carry more than one version of a coin, where only one of them is the token we want.
// Arbitrum USDC funds hyperliquid, whose bridge credits native circle USDC only - bridged USDC.e
// (0xff970a61a04b1ca14834a43f5de4533ebddb5cc8) arrives as a different token and is lost.
const REQUIRED_WITHDRAW_CONTRACTS: { [coinAndNetwork: string]: string } = {
  "USDC|ARB": "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
};
const SPOT_BASE_URL = "https://api.mexc.com";
const CONTRACT_BASE_URL = "https://api.mexc.com";

type MexcContractMethod = "GET" | "POST" | "DELETE";

type MexcFuturesOrderGroups = {
  regular: any[];
  plan: any[];
  stop: any[];
};

export class LiquidityMexcTrade extends LiquidityTradeBase {
  exchange: ExchangeType = ExchangeType.MEXC;

  private futuresContractSizes: { [key: string]: number } = {};
  private spotOrderTypes: { [symbol: string]: string[] } = {};
  private lastContractRequestTime = 0;
  private withdrawNetworks: { [coin: string]: any[] } = {};
  private withdrawConfigTime = 0;

  private intervalIds: NodeJS.Timeout[] = [];
  // polls still waiting for a response; a slow API must not stack up overlapping requests every second
  private pollsInFlight = new Set<string>();
  private symbolIntervalId = null;

  async mtsStartService(): Promise<void> {
    if (this.initSuccess) {
      logger.warn(`mexc service is already started.`);
      return;
    }

    try {
      await this.initialize();

      this.initSuccess = true;
      logger.info(`init mexc service success.`);
    } catch (error) {
      logger.error(`[mtsStartService error] ${this.exchange}`, error);
      throw error;
    }
  }

  async mtsStopService(): Promise<void> {
    this.deinitialize();

    this.initSuccess = false;
    clearInterval(this.symbolIntervalId);
    for (const intervalId of this.intervalIds) {
      clearInterval(intervalId);
    }
    this.intervalIds = [];
  }

  private async initialize(): Promise<void> {
    await this.updateSymbolInfo();

    this.symbolIntervalId = setInterval(() => {
      this.updateSymbolInfo().catch(() => {}); // already logged; keep the previous symbol list
    }, UPDATE_SYMBOL_INFO_INTERVAL);
  }

  async updateSymbolInfo(): Promise<void> {
    try {
      const spotInfo = await this.spotPublicGet("/api/v3/exchangeInfo");
      const futuresInfo = await this.contractPublicGet("/api/v1/contract/detail");

      this.spotOrderTypes = {};
      this.spotSymbols = (spotInfo.symbols || [])
        .filter(symbol => this.isSpotSymbolTrading(symbol))
        .map(symbol => this.convertSpotSymbol(symbol));

      this.futuresSymbols = (futuresInfo.data || [])
        .filter(symbol => symbol.state === undefined || symbol.state === 0)
        .map(symbol => this.convertFuturesSymbol(symbol));

      logger.info(`updated mexc symbol info. spot=${this.spotSymbols.length} symbols, futures=${this.futuresSymbols.length}`);
    } catch (error) {
      logger.error(`[updateSymbolInfo] error`, this.exchange, error);
      throw error;
    }
  }

  async mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean> {
    const isFutures = tradeType == TradeType.FUTURES;
    if (!isFutures && !this.isSpotMarket(tradeType))
      return false;

    symbol = this.normalizeSymbol(tradeType, symbol);

    if (!this.mtsGetSymbolInfo(tradeType, symbol)) {
      logger.error(`mexc ${this.getMarketType(tradeType)} symbol does not exsit. symbol = ${symbol}`);
      return false;
    }

    this.initQuoteSubscription(tradeType, symbol);

    for (const timeframe of timeframes) {
      if (!this.claimSubscription(tradeType, symbol, timeframe))
        continue;

      try {
        this.getBarCache(tradeType)[this.getBarKey(symbol, timeframe)] = await this.mtsGetBarsWithoutSubscription(tradeType, symbol, timeframe);
      } catch (error) {
        this.releaseSubscription(tradeType, symbol, timeframe);
        throw error;
      }

      this.intervalIds.push(setInterval(() => this.runPoll(`bar|${tradeType}|${symbol}|${timeframe}`, () => this.pollBar(tradeType, symbol, timeframe)), QUOTE_POLL_INTERVAL));
    }

    if (this.claimSubscription(tradeType, symbol, "tick")) {
      this.intervalIds.push(setInterval(() => this.runPoll(`tick|${tradeType}|${symbol}`, () => this.pollTick(tradeType, symbol)), QUOTE_POLL_INTERVAL));
      await this.pollTick(tradeType, symbol);
    }

    return true;
  }

  async mtsGetAllPrices(tradeType: TradeType) {
    switch (tradeType) {
      case TradeType.SPOT:
      case TradeType.CROSS_MARGIN:
      case TradeType.ISOLATED_MARGIN: {
        const tickers = await this.spotPublicGet("/api/v3/ticker/price");
        const prices = {};
        for (const ticker of tickers || []) {
          if (ticker.symbol && ticker.price !== undefined)
            prices[ticker.symbol] = ticker.price;
        }
        return prices;

      }
      case TradeType.FUTURES: {
        const tickers = await this.contractPublicGet("/api/v1/contract/ticker");
        const prices = {};
        for (const ticker of tickers.data || []) {
          if (ticker.symbol)
            prices[ticker.symbol] = ticker.lastPrice || ticker.fairPrice || ticker.indexPrice;
        }
        return prices;
      }
    }
  }

  async mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]> {
    symbol = this.normalizeSymbol(tradeType, symbol);

    try {
      switch (tradeType) {
        case TradeType.SPOT:
        case TradeType.CROSS_MARGIN:
        case TradeType.ISOLATED_MARGIN:
          return await this.getSpotBars(symbol, timeframe);
        case TradeType.FUTURES:
          return await this.getFuturesBars(symbol, timeframe);
        default:
          throw { error: `[mtsGetBarsWithoutSubscription] unsupported tradeType. ${this.exchange} ${tradeType}` };
      }
    } catch (error) {
      logger.error(`[mtsGetBarsWithoutSubscription] ${this.exchange} error`, error);
      throw error;
    }
  }

  async mtsGetOrderBook(tradeType: TradeType, symbol: string) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    switch (tradeType) {
      case TradeType.SPOT:
      case TradeType.CROSS_MARGIN:
      case TradeType.ISOLATED_MARGIN:
        return await this.spotPublicGet("/api/v3/depth", { symbol, limit: 1000 });
      case TradeType.FUTURES:
        return await this.contractPublicGet(`/api/v1/contract/depth/${symbol}`, { limit: 100 });
    }
  }

  async mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string) {
    switch (tradeType) {
      case TradeType.SPOT:
        return await this.getSpotAccountInfo(asset);
      case TradeType.FUTURES:
        return await this.getFuturesAccountInfo(asset);
      default:
        throw { error: `[mtsGetAccountInfo] ${this.exchange} ${tradeType} is not supported.` };
    }
  }

  async getSpotAccountInfo(asset: string): Promise<LiquiditySpotAccount> {
    const response = await this.spotSignedRequest("GET", "/api/v3/account");
    for (const balance of response.balances || []) {
      if (balance.asset == asset) {
        return {
          asset,
          free: parseFloat(balance.free),
          locked: parseFloat(balance.locked),
          enabled: response.canTrade !== false
        };
      }
    }

    return null;
  }

  async getFuturesAccountInfo(asset: string): Promise<LiquidityFuturesAccount> {
    const response = await this.contractSignedRequest("GET", "/api/v1/private/account/assets");
    const assets = response.data || [];
    for (const account of assets) {
      if (account.currency == asset) {
        const balance = this.toNumber(account.equity || account.walletBalance || account.balance);
        const availableBalance = this.toNumber(account.availableBalance || account.available);
        return {
          asset,
          balance,
          crossWalletBalance: balance,
          crossUnPnl: this.toNumber(account.unrealized || account.unrealizedProfit),
          availableBalance,
          maxWithdrawAmount: this.toNumber(account.maxWithdrawAmount || account.availableBalance || account.available),
          enabled: true
        };
      }
    }

    return null;
  }

  async mtsGetAccountDetails(tradeType: TradeType, symbols: string): Promise<LiquidityFuturesAccountDetails> {
    if (tradeType != TradeType.FUTURES)
      throw { error: `[mtsGetAccountDetails] ${this.exchange} ${tradeType} is not supported.` };

    const account = await this.getFuturesAccountInfo("USDT");
    const positions = await this.mtsGetPositions(TradeType.FUTURES, symbols);
    const totalUnrealizedProfit = positions.reduce((sum, position) => sum + position.unRealizedProfit, 0);

    return {
      totalInitialMargin: 0,
      totalMaintMargin: 0,
      totalWalletBalance: account ? account.balance - totalUnrealizedProfit : 0,
      totalUnrealizedProfit,
      totalMarginBalance: account ? account.balance : 0,
      totalPositionInitialMargin: 0,
      totalOpenOrderInitialMargin: 0,
      totalCrossWalletBalance: account ? account.crossWalletBalance : 0,
      totalCrossUnPnl: totalUnrealizedProfit,
      availableBalance: account ? account.availableBalance : 0,
      maxWithdrawAmount: account ? account.maxWithdrawAmount : 0
    };
  }

  async mtsGetFuturesLeverage(symbol: string) {
    const positions = await this.mtsGetPositions(TradeType.FUTURES, symbol);
    return positions.length > 0 ? positions[0].leverage : 0;
  }

  async mtsSetFuturesLeverage(symbol: string, leverage: number) {
    return await this.contractSignedRequest("POST", "/api/v1/private/position/change_leverage", {
      symbol: this.normalizeSymbol(TradeType.FUTURES, symbol),
      leverage,
      openType: 2
    });
  }

  async mtsTransfer(type: string, asset: string, amount: string) {
    try {
      const { fromAccountType, toAccountType } = this.convertMexcTransferType(type);
      const response = await this.spotSignedRequest("POST", "/api/v3/capital/transfer", {
        fromAccountType,
        toAccountType,
        asset,
        amount: this.formatTransferAmount(amount)
      });

      logger.info(`[mtsTransfer] response ${this.exchange} ${type} ${asset} ${amount}`, response);

      return response;
    } catch (error) {
      logger.error(`[mtsTransfer] error. ${this.exchange} ${type} ${asset} ${amount}`, this.getAxiosErrorDetails(error));
      throw error;
    }
  }

  async mtsWithdraw(coin: string, network: string, address: string, amount: number) {
    try {
      const params = {
        coin: coin?.toUpperCase(),
        address,
        amount: this.formatWithdrawAmount(amount)
      };

      if (network) {
        const withdrawNetwork = await this.resolveWithdrawNetwork(params.coin, network);
        params["netWork"] = withdrawNetwork.netWork || withdrawNetwork.network;

        // several tokens share a chain (USDC and bridged USDC.e on Arbitrum), so MEXC asks which one
        if (withdrawNetwork.contract)
          params["contractAddress"] = withdrawNetwork.contract;
      }

      const response = await this.spotSignedRequest("POST", "/api/v3/capital/withdraw", params, false);

      logger.info(`[mtsWithdraw] response ${this.exchange} ${coin} ${network} ${this.maskAddress(address)} ${amount}`, response);

      return response;
    } catch (error) {
      const details = this.getAxiosErrorDetails(error);
      logger.error(`[mtsWithdraw] error. ${this.exchange} ${coin} ${network} ${this.maskAddress(address)} ${amount}`, details);
      throw details;
    }
  }

  async mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    try {
      switch (tradeType) {
        case TradeType.SPOT:
          return await this.executeSpotOrder(symbol, orderSide, orderType, price, quantity, amount);
        case TradeType.FUTURES:
          return await this.executeFuturesOrder(symbol, orderSide, orderType, price, quantity);
        default:
          throw { error: `[mtsExecuteOrder] ${this.exchange} ${tradeType} is not supported.` };
      }
    } catch (error) {
      const details = this.getAxiosErrorDetails(error);
      logger.error(`[mtsExecuteOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${orderType} price=${price} quantity=${quantity} amount=${amount}`, details);
      throw details;
    }
  }

  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    try {
      if (tradeType != TradeType.FUTURES)
        throw { error: `[mtsCloseOrder] ${this.exchange} ${tradeType} is not supported.` };

      // a SELL closes the long position (positionType 1), a BUY closes the short one (positionType 2)
      const positionType = orderSide == LiquidityOrderSide.BUY ? 2 : 1;
      const positionResponse = await this.contractSignedRequest("GET", "/api/v1/private/position/open_positions", { symbol });
      const findPosition = (response) => (response.data || []).find(item =>
        item?.symbol == symbol && item?.positionType == positionType && this.toNumber(item?.holdVol || item?.positionSize || item?.vol) > 0
      );
      const position = findPosition(positionResponse);
      if (!position)
        throw { error: `[mtsCloseOrder] ${this.exchange} no open ${positionType == 1 ? "long" : "short"} position to close. ${symbol}` };

      const positionId = position.positionId || position.id;
      const holdVol = this.toNumber(position.holdVol || position.positionSize || position.vol);
      const vol = size > 0 ? Math.min(this.getFuturesOrderVolume(symbol, size), holdVol) : holdVol;
      const targetHoldVol = holdVol - vol;
      const maxVol = this.futuresSymbols.find(item => item.symbol == symbol)?.maxOrderQuantity || 0;

      // a large market order is only partially filled by mexc (the rest is cancelled by its price protection),
      // so keep closing what is left until the position shrinks to the target size
      let remainingVol = vol;
      let orderId = "";
      let updateTime = Date.now();
      for (let attempt = 0; attempt < CLOSE_ORDER_MAX_ATTEMPTS && remainingVol > 0; attempt++) {
        const orderVol = maxVol > 0 ? Math.min(remainingVol, maxVol) : remainingVol;

        // side 4 closes a long and 2 closes a short, so the order only releases margin instead of needing it
        const response = await this.contractSignedRequest("POST", "/api/v1/private/order/create", {
          symbol,
          price: 0,
          vol: orderVol,
          side: orderSide == LiquidityOrderSide.BUY ? 2 : 4,
          type: 5,
          openType: this.toNumber(position.openType) || 2,
          positionId
        });
        orderId = response.data?.orderId?.toString() || response.data?.toString() || orderId;
        updateTime = this.toNumber(response.data?.ts) || Date.now();

        await delay(CLOSE_ORDER_CHECK_DELAY);

        const refreshed = findPosition(await this.contractSignedRequest("GET", "/api/v1/private/position/open_positions", { symbol }));
        const currentHoldVol = refreshed && (refreshed.positionId || refreshed.id) == positionId
          ? this.toNumber(refreshed.holdVol || refreshed.positionSize || refreshed.vol)
          : 0;
        remainingVol = Math.max(0, currentHoldVol - targetHoldVol);

        if (remainingVol > 0)
          logger.warn(`[mtsCloseOrder] ${this.exchange} ${symbol} close order partially filled. attempt=${attempt + 1} orderVol=${orderVol} remainingVol=${remainingVol}`);
      }

      const quantity = this.convertFuturesVolume(symbol, vol);
      const filledSize = this.convertFuturesVolume(symbol, vol - remainingVol);
      if (remainingVol > 0)
        throw { error: `[mtsCloseOrder] ${this.exchange} failed to fully close position. ${symbol} requested=${quantity} closed=${filledSize} remaining=${this.convertFuturesVolume(symbol, remainingVol)}` };

      return {
        orderId,
        symbol,
        status: LiquidityOrderStatus.FILLED,
        type: LiquidityOrderType.MARKET,
        clientOrderId: "",
        price: 0,
        stopPrice: 0,
        originalSize: quantity,
        filledSize,
        side: orderSide,
        updateTime
      } as LiquidityFuturesOrder;
    } catch (error) {
      const details = this.getAxiosErrorDetails(error);
      logger.error(`[mtsCloseOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} size=${size}`, details);
      throw details;
    }
  }

  async mtsGetPositions(tradeType: TradeType, symbol: string): Promise<LiquidityPosition[]> {
    if (tradeType != TradeType.FUTURES)
      return [];

    symbol = this.normalizeSymbol(tradeType, symbol);

    const params = symbol ? { symbol } : {};
    const response = await this.contractSignedRequest("GET", "/api/v1/private/position/open_positions", params);
    const positions: LiquidityPosition[] = [];
    for (const position of response.data || []) {
      const positionSymbol = position.symbol || symbol;
      const size = this.convertFuturesVolume(positionSymbol, position.holdVol || position.positionSize || position.vol);
      if (size == 0)
        continue;

      const markPrice = await getCachedCurrentPrice(this, TradeType.FUTURES, positionSymbol);

      positions.push({
        symbol: positionSymbol,
        size: Math.abs(size),
        amount: this.toNumber(position.holdAvgPrice) * Math.abs(size),
        entryPrice: this.toNumber(position.holdAvgPrice || position.openAvgPrice),
        marketPrice: this.toNumber(markPrice),
        liquidationPrice: this.toNumber(position.liquidatePrice),
        unRealizedProfit: this.toNumber(position.unRealizedPnl),
        maxNotionalValue: 0,
        leverage: parseInt((position.leverage || 0).toString()),
        side: position.positionType == 2 ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY,
        updateTime: this.toNumber(position.updateTime || Date.now())
      });
    }

    return positions;
  }

  async mtsGetOpenOrders(tradeType: TradeType, symbol: string) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    switch (tradeType) {
      case TradeType.SPOT:
        return await this.getSpotOpenOrders(symbol);
      case TradeType.FUTURES:
        return await this.getFuturesOpenOrders(symbol);
      default:
        return [];
    }
  }

  async mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    switch (tradeType) {
      case TradeType.SPOT: {
        const response = await this.spotSignedRequest("GET", "/api/v3/order", { symbol, orderId });
        return this.convertSpotOrder(response);
      }
      case TradeType.FUTURES: {
        const conditionalOrder = await this.getFuturesConditionalOrderById(symbol, orderId);
        if (conditionalOrder)
          return conditionalOrder;

        const response = await this.contractSignedRequest("GET", `/api/v1/private/order/get/${orderId}`);
        return this.convertFuturesOrder(response.data, symbol);
      }
      default:
        return null;
    }
  }

  async mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo: boolean = false) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    switch (tradeType) {
      case TradeType.SPOT:
        return await this.spotSignedRequest("DELETE", "/api/v3/order", { symbol, orderId });
      case TradeType.FUTURES:
        return await this.cancelFuturesOrder(symbol, orderId);
      default:
        return null;
    }
  }

  async mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo: boolean = false) {
    symbol = this.normalizeSymbol(tradeType, symbol);

    switch (tradeType) {
      case TradeType.SPOT:
        return await this.spotSignedRequest("DELETE", "/api/v3/openOrders", { symbol });
      case TradeType.FUTURES: {
        const [regular, plan, stop] = await Promise.all([
          this.contractSignedRequest("POST", "/api/v1/private/order/cancel_all", { symbol }),
          this.contractSignedRequest("POST", "/api/v1/private/planorder/cancel_all", { symbol }),
          this.contractSignedRequest("POST", "/api/v1/private/stoporder/cancel_all", { symbol })
        ]);
        return { regular, plan, stop };
      }
      default:
        return null;
    }
  }

  async mtsGetFuturesUserTrades(symbol: string, limit: number): Promise<LiquidityFuturesTrade[]> {
    symbol = this.normalizeSymbol(TradeType.FUTURES, symbol);

    try {
      const response = await this.contractSignedRequest("GET", "/api/v1/private/order/list/order_deals", {
        symbol,
        page_num: 1,
        page_size: limit || 100
      });
      const trades = Array.isArray(response.data) ? response.data : response.data?.resultList || [];

      return trades
        .map(trade => this.convertFuturesTrade(trade, symbol))
        .sort((a, b) => a.time - b.time);
    } catch (error) {
      logger.error(`[mtsGetFuturesUserTrades] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl> {
    throw new Error('Method not implemented.');
  }

  /**
   * LIMIT needs quantity + price. MARKET takes either a base `quantity` or, when quantity is not set,
   * a quote `amount` to spend / receive (sent as quoteOrderQty).
   */
  private async executeSpotOrder(symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number): Promise<LiquidityOrder> {
    const context = `[executeSpotOrder] ${this.exchange} ${symbol}`;

    if (orderType != LiquidityOrderType.MARKET && orderType != LiquidityOrderType.LIMIT)
      throw { error: `${context} ${orderType} is not supported.` };

    const symbolInfo = this.mtsGetSymbolInfo(TradeType.SPOT, symbol);
    if (!symbolInfo)
      throw { error: `${context} symbol does not exist or is not tradable.` };

    const orderTypes = this.spotOrderTypes[symbol];
    if (orderTypes && !orderTypes.includes(orderType))
      throw { error: `${context} ${orderType} orders are not allowed for this symbol. allowed=${orderTypes.join(",")}` };

    const params: any = { symbol, side: orderSide, type: orderType };
    const hasQuantity = this.toNumber(quantity) > 0;

    if (orderType == LiquidityOrderType.MARKET && !hasQuantity) {
      const quoteOrderQty = this.truncateDecimals(this.toNumber(amount), symbolInfo.pricePrecision);
      if (!(parseFloat(quoteOrderQty) > 0))
        throw { error: `${context} quantity or amount is required for a market order. quantity=${quantity} amount=${amount}` };

      params.quoteOrderQty = quoteOrderQty;
    } else {
      // truncate, never round up: rounding up can exceed the available balance (e.g. selling everything)
      params.quantity = this.truncateDecimals(this.toNumber(quantity), symbolInfo.quantityPrecision);
      if (!(parseFloat(params.quantity) > 0))
        throw { error: `${context} quantity ${quantity} is zero at ${symbolInfo.quantityPrecision} decimal places.` };
    }

    if (orderType == LiquidityOrderType.LIMIT) {
      if (!(this.toNumber(price) > 0))
        throw { error: `${context} price is required for a limit order. price=${price}` };

      params.price = this.toNumber(price).toFixed(symbolInfo.pricePrecision);
    }

    logger.info(`${context} order request`, params);

    const response = await this.spotSignedRequest("POST", "/api/v3/order", params);

    logger.info(`${context} order response`, response);

    return this.convertSpotOrder(response);
  }

  /** Formats `value` with at most `decimals` decimal places, rounding toward zero. */
  private truncateDecimals(value: number, decimals: number): string {
    const factor = Math.pow(10, decimals);
    // toPrecision absorbs float noise such as 0.123 * 1000 = 122.99999999999999
    const truncated = Math.trunc(parseFloat((value * factor).toPrecision(15))) / factor;

    return truncated.toFixed(decimals);
  }

  private async executeFuturesOrder(symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number): Promise<LiquidityFuturesOrder> {
    if (orderType == LiquidityOrderType.STOP || orderType == LiquidityOrderType.TAKE_PROFIT)
      return await this.executeFuturesTriggerOrder(symbol, orderSide, orderType, price, quantity);

    if (orderType == LiquidityOrderType.STOP_MARKET || orderType == LiquidityOrderType.TAKE_PROFIT_MARKET)
      return await this.executeFuturesPositionTpSlOrder(symbol, orderSide, orderType, price);

    if (orderType != LiquidityOrderType.MARKET && orderType != LiquidityOrderType.LIMIT)
      throw { error: `[executeFuturesOrder] ${this.exchange} ${orderType} is not supported.` };

    const vol = this.getFuturesOrderVolume(symbol, quantity);
    const response = await this.contractSignedRequest("POST", "/api/v1/private/order/create", {
      symbol,
      price: orderType == LiquidityOrderType.MARKET ? 0 : parseFloat(this.formatPrice(TradeType.FUTURES, symbol, price)),
      vol,
      side: orderSide == LiquidityOrderSide.BUY ? 1 : 3,
      type: orderType == LiquidityOrderType.MARKET ? 5 : 1,
      openType: 2
    });

    return {
      orderId: response.data?.orderId?.toString() || response.data?.toString() || "",
      symbol,
      status: LiquidityOrderStatus.NEW,
      type: orderType,
      clientOrderId: "",
      price,
      stopPrice: 0,
      originalSize: quantity,
      filledSize: 0,
      side: orderSide,
      updateTime: this.toNumber(response.data?.ts) || Date.now()
    };
  }

  private async executeFuturesTriggerOrder(symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number): Promise<LiquidityFuturesOrder> {
    const triggerPrice = parseFloat(this.formatPrice(TradeType.FUTURES, symbol, price));
    if (triggerPrice <= 0)
      throw { error: `[executeFuturesTriggerOrder] ${this.exchange} invalid trigger price. price=${price}` };

    const vol = this.getFuturesOrderVolume(symbol, quantity);
    const isTakeProfit = orderType == LiquidityOrderType.TAKE_PROFIT;
    const isBuy = orderSide == LiquidityOrderSide.BUY;

    const response = await this.contractSignedRequest("POST", "/api/v1/private/planorder/place/v2", {
      symbol,
      vol,
      side: isBuy ? 2 : 4,
      openType: 2,
      triggerPrice,
      triggerType: isTakeProfit ? (isBuy ? 2 : 1) : (isBuy ? 1 : 2),
      executeCycle: 2,
      orderType: 5,
      trend: 1
    });

    return {
      orderId: response.data?.toString() || "",
      symbol,
      status: LiquidityOrderStatus.NEW,
      type: orderType,
      clientOrderId: "",
      price: 0,
      stopPrice: triggerPrice,
      originalSize: quantity,
      filledSize: 0,
      side: orderSide,
      updateTime: Date.now()
    };
  }

  private async executeFuturesPositionTpSlOrder(symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number): Promise<LiquidityFuturesOrder> {
    const triggerPrice = parseFloat(this.formatPrice(TradeType.FUTURES, symbol, price));
    if (triggerPrice <= 0)
      throw { error: `[executeFuturesPositionTpSlOrder] ${this.exchange} invalid trigger price. price=${price}` };

    const [positionResponse, stopOrderResponse] = await Promise.all([
      this.contractSignedRequest("GET", "/api/v1/private/position/open_positions", { symbol }),
      this.contractSignedRequest("GET", "/api/v1/private/stoporder/open_orders", { symbol })
    ]);
    const positionType = orderSide == LiquidityOrderSide.BUY ? 2 : 1;
    const position = (positionResponse.data || []).find(item =>
      item?.symbol == symbol && item?.positionType == positionType && this.toNumber(item?.holdVol || item?.positionSize || item?.vol) > 0
    );
    if (!position) {
      const message = `No open ${positionType == 1 ? "long" : "short"} position was found for ${symbol}.`;
      throw {
        error: `[executeFuturesPositionTpSlOrder] ${this.exchange} ${message}`,
        message
      };
    }

    const positionId = position.positionId || position.id;
    const vol = this.toNumber(position.holdVol || position.positionSize || position.vol);
    const isTakeProfit = orderType == LiquidityOrderType.TAKE_PROFIT_MARKET;
    const placeParams = {
      positionId,
      vol,
      lossTrend: 1,
      profitTrend: 1,
      profitLossVolType: "SAME",
      volType: 2
    };

    if (isTakeProfit) {
      placeParams["takeProfitPrice"] = triggerPrice;
      placeParams["takeProfitType"] = 0;
    } else {
      placeParams["stopLossPrice"] = triggerPrice;
      placeParams["stopLossType"] = 0;
    }

    let existingOrder = this.findFuturesPositionTpSlOrder(stopOrderResponse, positionId);
    let stopOrderId = existingOrder?.id?.toString() || "";
    if (existingOrder) {
      await this.changeFuturesPositionTpSlOrder(existingOrder, isTakeProfit, triggerPrice);
    } else {
      try {
        const response = await this.contractSignedRequest("POST", "/api/v1/private/stoporder/place", placeParams);
        const responseData = response.data;
        stopOrderId = responseData?.stopPlanOrderId?.toString()
          || responseData?.orderId?.toString()
          || responseData?.id?.toString()
          || responseData?.toString()
          || "";
      } catch (error: any) {
        if (this.toNumber(error?.code || error?.response?.data?.code) != 5005)
          throw error;

        const refreshedResponse = await this.contractSignedRequest("GET", "/api/v1/private/stoporder/open_orders", { symbol });
        existingOrder = this.findFuturesPositionTpSlOrder(refreshedResponse, positionId);
        if (!existingOrder)
          throw error;

        stopOrderId = existingOrder.id?.toString() || "";
        await this.changeFuturesPositionTpSlOrder(existingOrder, isTakeProfit, triggerPrice);
      }
    }

    return {
      orderId: stopOrderId,
      symbol,
      status: LiquidityOrderStatus.NEW,
      type: orderType,
      clientOrderId: "",
      price: 0,
      stopPrice: triggerPrice,
      originalSize: this.convertFuturesVolume(symbol, vol),
      filledSize: 0,
      side: orderSide,
      updateTime: Date.now()
    };
  }

  private findFuturesPositionTpSlOrder(response, positionId): any | null {
    const normalizedPositionId = positionId?.toString();
    return this.getMexcResponseList(response).find(order =>
      order?.positionId?.toString() == normalizedPositionId
      && order?.isFinished != 1
      && (order?.state == null || order?.state == 1)
      && (order?.volType == null || order?.volType == 2)
    ) || null;
  }

  private async changeFuturesPositionTpSlOrder(existingOrder, isTakeProfit: boolean, triggerPrice: number) {
    const stopPlanOrderId = existingOrder?.id?.toString();
    if (!/^\d+$/.test(stopPlanOrderId))
      throw { error: `[executeFuturesPositionTpSlOrder] ${this.exchange} invalid TP/SL order ID. orderId=${stopPlanOrderId}` };

    const stopLossPrice = isTakeProfit ? this.toNumber(existingOrder?.stopLossPrice) : triggerPrice;
    const takeProfitPrice = isTakeProfit ? triggerPrice : this.toNumber(existingOrder?.takeProfitPrice);
    const lossTrend = this.toNumber(existingOrder?.lossTrend) || 1;
    const profitTrend = this.toNumber(existingOrder?.profitTrend) || 1;
    const body = `{"stopPlanOrderId":${stopPlanOrderId},"stopLossPrice":${stopLossPrice},"takeProfitPrice":${takeProfitPrice},"lossTrend":${lossTrend},"profitTrend":${profitTrend}}`;

    return await this.contractSignedRequest("POST", "/api/v1/private/stoporder/change_plan_price", body);
  }

  private async getSpotOpenOrders(symbol: string): Promise<LiquidityOrder[]> {
    const params = symbol ? { symbol } : {};
    const response = await this.spotSignedRequest("GET", "/api/v3/openOrders", params);
    return (response || []).map(order => this.convertSpotOrder(order));
  }

  private async getFuturesConditionalOrderById(symbol: string, orderId: string): Promise<LiquidityFuturesOrder | null> {
    const normalizedOrderId = this.normalizeMexcFuturesOrderId(orderId, "mtsGetOrderById");
    const now = Date.now();
    const commonParams = {
      symbol,
      start_time: now - 90 * 24 * 60 * 60 * 1000,
      end_time: now,
      page_num: 1,
      page_size: 100
    };
    const [planResponse, stopResponse] = await Promise.all([
      this.contractSignedRequest("GET", "/api/v1/private/planorder/list/orders", commonParams),
      this.contractSignedRequest("GET", "/api/v1/private/stoporder/list/orders", commonParams)
    ]);
    const planOrder = this.getMexcResponseList(planResponse)
      .find(order => order?.id?.toString() == normalizedOrderId);
    if (planOrder)
      return this.convertFuturesPlanOrder(planOrder, symbol);

    const stopOrder = this.getMexcResponseList(stopResponse)
      .find(order => order?.id?.toString() == normalizedOrderId);
    if (!stopOrder)
      return null;

    return this.convertFuturesStopOrder(stopOrder, symbol)[0] || null;
  }

  private async cancelFuturesOrder(symbol: string, orderId: string) {
    const normalizedOrderId = this.normalizeMexcFuturesOrderId(orderId, "mtsCancelOrder");
    const groups = await this.getFuturesOpenOrderGroups(symbol);

    if (groups.plan.some(order => order?.id?.toString() == normalizedOrderId)) {
      const body = JSON.stringify([{ symbol, orderId: normalizedOrderId }]);
      return await this.contractSignedRequest("POST", "/api/v1/private/planorder/cancel", body);
    }

    if (groups.stop.some(order => order?.id?.toString() == normalizedOrderId)) {
      const body = `[{"stopPlanOrderId":${normalizedOrderId}}]`;
      return await this.contractSignedRequest("POST", "/api/v1/private/stoporder/cancel", body);
    }

    if (groups.regular.some(order => (order?.orderId || order?.id)?.toString() == normalizedOrderId))
      return await this.contractSignedRequest("POST", "/api/v1/private/order/cancel", this.toMexcOrderIdListBody([normalizedOrderId]));

    const message = `Futures order ${normalizedOrderId} was not found among current regular, trigger, or TP/SL orders.`;
    throw {
      error: `[mtsCancelOrder] ${this.exchange} ${message}`,
      code: 2040,
      message
    };
  }

  private async getFuturesOpenOrders(symbol: string): Promise<LiquidityFuturesOrder[]> {
    const groups = await this.getFuturesOpenOrderGroups(symbol);
    const orders = groups.regular.map(order => this.convertFuturesOrder(order, symbol));
    const planOrders = groups.plan.map(order => this.convertFuturesPlanOrder(order, symbol));
    const stopOrders = groups.stop.flatMap(order => this.convertFuturesStopOrder(order, symbol));

    return [...orders, ...planOrders, ...stopOrders]
      .sort((a, b) => b.updateTime - a.updateTime);
  }

  private async getFuturesOpenOrderGroups(symbol: string): Promise<MexcFuturesOrderGroups> {
    const now = Date.now();
    const planParams = {
      symbol,
      states: "1",
      start_time: now - 90 * 24 * 60 * 60 * 1000,
      end_time: now,
      page_num: 1,
      page_size: 100
    };
    const stopParams = symbol ? { symbol } : {};
    const [orderResponse, planResponse, stopResponse] = await Promise.all([
      this.contractSignedRequest("GET", "/api/v1/private/order/list/open_orders", { page_num: 1, page_size: 100 }),
      this.contractSignedRequest("GET", "/api/v1/private/planorder/list/orders", planParams),
      this.contractSignedRequest("GET", "/api/v1/private/stoporder/open_orders", stopParams)
    ]);

    return {
      regular: this.getMexcResponseList(orderResponse)
        .filter(order => !symbol || order.symbol == symbol),
      plan: this.getMexcResponseList(planResponse)
        .filter(order => order.state == null || order.state == 1),
      stop: this.getMexcResponseList(stopResponse)
        .filter(order => order.isFinished != 1 && (order.state == null || order.state == 1))
    };
  }

  private async runPoll(key: string, poll: () => Promise<void>) {
    if (this.pollsInFlight.has(key))
      return;

    this.pollsInFlight.add(key);
    try {
      await poll();
    } finally {
      this.pollsInFlight.delete(key);
    }
  }

  private async pollBar(tradeType: TradeType, symbol: string, timeframe: Timeframe): Promise<void> {
    try {
      const bars = tradeType == TradeType.FUTURES
        ? await this.getFuturesBars(symbol, timeframe, 2)
        : await this.getSpotBars(symbol, timeframe, 2);

      if (bars.length > 0)
        this.updateBar(tradeType, symbol, timeframe, bars[bars.length - 1]);
    } catch (error) {
      logger.error(`[pollBar] error. ${this.exchange} ${tradeType} ${symbol} ${timeframe}`, error);
    }
  }

  private async pollTick(tradeType: TradeType, symbol: string): Promise<void> {
    try {
      const orderBook = await this.mtsGetOrderBook(tradeType, symbol);
      const tick = this.convertOrderBookToTick(tradeType == TradeType.FUTURES ? (orderBook.data || orderBook) : orderBook);
      this.addTick(tradeType, symbol, tick);
    } catch (error) {
      logger.error(`[pollTick] error. ${this.exchange} ${tradeType} ${symbol}`, error);
    }
  }

  private async getSpotBars(symbol: string, timeframe: Timeframe | number, limit: number = HISTORY_CANDLE_COUNT): Promise<Bar[]> {
    const candles = await this.spotPublicGet("/api/v3/klines", {
      symbol,
      interval: convertToBiananceTimeframeToString(timeframe as Timeframe),
      limit
    });

    return this.convertSpotCandlesToBars(candles);
  }

  private async getFuturesBars(symbol: string, timeframe: Timeframe | number, limit: number = HISTORY_CANDLE_COUNT): Promise<Bar[]> {
    const response = await this.contractPublicGet(`/api/v1/contract/kline/${symbol}`, {
      interval: this.convertToMexcFuturesInterval(timeframe as Timeframe),
      limit
    });

    return this.convertFuturesCandlesToBars(response.data);
  }

  private async spotPublicGet(path: string, params: any = {}) {
    try {
      const response = await axios.get(`${SPOT_BASE_URL}${path}`, { params, timeout: 60000 });
      this.assertMexcResponseSuccess(response.data, `spotPublicGet GET ${path}`);
      return response.data;
    } catch (error) {
      this.logMexcRequestError("spotPublicGet", "GET", path, params, error);
      throw error;
    }
  }

  private async contractPublicGet(path: string, params: any = {}) {
    try {
      const response = await axios.get(`${CONTRACT_BASE_URL}${path}`, { params, timeout: 60000 });
      this.assertMexcResponseSuccess(response.data, `contractPublicGet GET ${path}`);
      return response.data;
    } catch (error) {
      this.logMexcRequestError("contractPublicGet", "GET", path, params, error);
      throw error;
    }
  }

  private async spotSignedRequest(method: Method, path: string, params: any = {}, includeRecvWindow: boolean = true) {
    const accessKey = this.getAccessKey();
    const secretKey = this.getSecretKey();

    const requestParams = {
      ...params,
      timestamp: Date.now()
    };

    if (includeRecvWindow)
      requestParams["recvWindow"] = RECV_WINDOW;

    const queryString = this.toQueryString(requestParams);
    const signature = CryptoJS.HmacSHA256(queryString, secretKey).toString(CryptoJS.enc.Hex);
    const url = `${SPOT_BASE_URL}${path}?${queryString}&signature=${signature}`;

    try {
      // all parameters are in the signed query string. MEXC signs "query string + request body",
      // so sending any body (even "{}") makes the signature invalid.
      const response = await axios.request({
        method,
        url,
        timeout: 60000,
        headers: {
          "X-MEXC-APIKEY": accessKey,
          "Content-Type": method == "POST" ? "application/json" : undefined
        }
      });

      this.assertMexcResponseSuccess(response.data, `spotSignedRequest ${method.toString()} ${path}`);
      return response.data;
    } catch (error) {
      this.logMexcRequestError("spotSignedRequest", method.toString(), path, requestParams, error);
      throw error;
    }
  }

  private async contractSignedRequest(method: MexcContractMethod, path: string, params: any = {}) {
    const accessKey = this.getAccessKey();
    const secretKey = this.getSecretKey();
    const paramString = method == "GET"
      ? this.toQueryString(params)
      : typeof params == "string" ? params : JSON.stringify(params || {});
    const url = `${CONTRACT_BASE_URL}${path}${method == "GET" && paramString ? `?${paramString}` : ""}`;

    for (let attempt = 0; ; attempt++) {
      const requestTime = this.getNextContractRequestTime();
      const signaturePayload = `${accessKey}${requestTime}${paramString}`;
      const signature = CryptoJS.HmacSHA256(signaturePayload, secretKey).toString(CryptoJS.enc.Hex);

      try {
        const response = await axios.request({
          method,
          url,
          data: method == "GET" ? undefined : params,
          timeout: 60000,
          headers: {
            ApiKey: accessKey,
            "Request-Time": requestTime,
            "Recv-Window": CONTRACT_RECV_WINDOW,
            Signature: signature,
            "Content-Type": "application/json"
          }
        });

        this.assertMexcResponseSuccess(response.data, `contractSignedRequest ${method} ${path}`);
        return response.data;
      } catch (error: any) {
        const code = error?.response?.data?.code ?? error?.code;
        if (attempt == 0 && code?.toString() == "602")
          continue;

        this.logMexcRequestError("contractSignedRequest", method, path, params, error);
        throw error;
      }
    }
  }

  private getNextContractRequestTime(): string {
    this.lastContractRequestTime = Math.max(Date.now(), this.lastContractRequestTime + 1);
    return this.lastContractRequestTime.toString();
  }

  private getAccessKey(): string {
    return this.options.accessKey || this.options.apiKey;
  }

  private getSecretKey(): string {
    return this.options.secretKey || this.options.apiSecret;
  }

  private convertMexcTransferType(type: string): { fromAccountType: string, toAccountType: string } {
    switch ((type || "").toUpperCase()) {
      case "SPOT_TO_FUTURES":
      case "SPOT2FUTURES":
      case "SPOT_FUTURES":
      case "MAIN_UMFUTURE":
        return { fromAccountType: "SPOT", toAccountType: "FUTURES" };
      case "FUTURES_TO_SPOT":
      case "FUTURES2SPOT":
      case "FUTURES_SPOT":
      case "UMFUTURE_MAIN":
        return { fromAccountType: "FUTURES", toAccountType: "SPOT" };
      default:
        throw { error: `[mtsTransfer] ${this.exchange} unsupported transfer type. type=${type}` };
    }
  }

  private toMexcOrderIdListBody(orderIds: string[]): string {
    const normalizedIds = orderIds.map(orderId => this.normalizeMexcFuturesOrderId(orderId, "mtsCancelOrder"));
    if (normalizedIds.length == 0)
      throw { error: `[mtsCancelOrder] ${this.exchange} invalid futures order ID list.` };

    return `[${normalizedIds.join(",")}]`;
  }

  private normalizeMexcFuturesOrderId(orderId: string, operation: string): string {
    const normalizedOrderId = orderId?.toString().trim();
    if (!/^\d+$/.test(normalizedOrderId))
      throw { error: `[${operation}] ${this.exchange} invalid futures order ID. orderId=${orderId}` };

    return normalizedOrderId;
  }

  private formatTransferAmount(amount: string): string {
    const value = this.toNumber(amount);
    if (value <= 0)
      throw { error: `[mtsTransfer] ${this.exchange} invalid transfer amount. amount=${amount}` };

    return parseFloat(value.toFixed(8)).toString();
  }

  /**
   * MEXC withdrawals take its own chain id ("ARB", "Arbitrum One(ARB)"), not always a common name like
   * "ARBITRUM", and reject anything else with "Coin is not exist". Match what the caller asked for
   * against the chains MEXC lists for the coin: first on the exact id or bracketed ticker, then, only
   * when exactly one chain contains the requested name, on that. Anything ambiguous or unknown throws,
   * since guessing a chain would send the coin to a network the address may not exist on.
   */
  private async resolveWithdrawNetwork(coin: string, network: string): Promise<any> {
    const networks = await this.getWithdrawNetworks(coin);
    if (networks.length == 0)
      throw { error: `[mtsWithdraw] ${this.exchange} ${coin} cannot be withdrawn with this account.` };

    const available = networks.map(entry => entry.netWork || entry.network).filter(value => value);
    const requested = this.toNetworkKey(network);
    const matches = networks.filter(entry => this.getNetworkAliases(entry).some(alias => alias == requested));
    const nameMatches = matches.length > 0
      ? matches
      : networks.filter(entry => this.getNetworkAliases(entry).some(alias => alias.includes(requested)));

    if (nameMatches.length == 0)
      throw { error: `[mtsWithdraw] ${this.exchange} ${coin} unsupported withdraw network. network=${network} available=${available.join(", ")}` };

    const requiredContract = REQUIRED_WITHDRAW_CONTRACTS[`${coin}|${this.toNetworkKey(nameMatches[0].netWork || nameMatches[0].network)}`];
    const candidates = requiredContract
      ? nameMatches.filter(entry => (entry.contract || "").toLowerCase() == requiredContract)
      : nameMatches;

    if (candidates.length != 1)
      throw {
        error: `[mtsWithdraw] ${this.exchange} ${coin} ${candidates.length > 1 ? "ambiguous" : "unsupported"} withdraw network. network=${network}${requiredContract ? ` contract=${requiredContract}` : ""} available=${available.join(", ")}`
      };

    const resolved = candidates[0];
    const resolvedName = resolved.netWork || resolved.network;
    if (resolvedName != network)
      logger.info(`[mtsWithdraw] ${this.exchange} ${coin} withdraw network ${network} resolved to ${resolvedName}. contract=${resolved.contract || "none"}`);

    if (resolved.withdrawEnable === false)
      throw { error: `[mtsWithdraw] ${this.exchange} ${coin} withdrawals are suspended on ${resolvedName}.` };

    return resolved;
  }

  /** networkList per coin, cached because the config response covers every coin on the exchange. */
  private async getWithdrawNetworks(coin: string): Promise<any[]> {
    if (Date.now() - this.withdrawConfigTime > WITHDRAW_CONFIG_TTL) {
      const config = await this.spotSignedRequest("GET", "/api/v3/capital/config/getall");

      this.withdrawNetworks = {};
      for (const entry of config || []) {
        if (entry.coin)
          this.withdrawNetworks[entry.coin.toUpperCase()] = entry.networkList || [];
      }

      this.withdrawConfigTime = Date.now();
    }

    return this.withdrawNetworks[coin?.toUpperCase()] || [];
  }

  private getNetworkAliases(entry: any): string[] {
    // only the chain fields: "Name" in networkList is the coin's own name, repeated on every entry,
    // so matching against it made every chain of a coin look like a match
    const values = [entry.netWork, entry.network];

    // "Arbitrum One(ARB)" is also known by the bracketed ticker alone
    for (const value of [entry.netWork, entry.network]) {
      const ticker = /\(([^)]+)\)/.exec(value || "")?.[1];
      if (ticker)
        values.push(ticker);
    }

    return values.filter(value => value).map(value => this.toNetworkKey(value));
  }

  private toNetworkKey(value: string): string {
    return (value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  }

  private formatWithdrawAmount(amount: number): string {
    const value = this.toNumber(amount);
    if (value <= 0)
      throw { error: `[mtsWithdraw] ${this.exchange} invalid withdraw amount. amount=${amount}` };

    return value.toString();
  }

  private maskAddress(address: string): string {
    if (!address || address.length <= 10)
      return address;

    return `${address.substring(0, 6)}...${address.substring(address.length - 4)}`;
  }

  private getAxiosErrorDetails(error) {
    if (error?.response) {
      return {
        status: error.response.status,
        data: error.response.data,
        message: this.getMexcApiErrorMessage(error),
        method: error.config?.method,
        url: this.sanitizeUrl(error.config?.url)
      };
    }

    return error;
  }

  private logMexcRequestError(context: string, method: string, path: string, params: any, error) {
    logger.error(`[${context}] ${this.exchange} API request failed`, {
      method,
      path,
      params,
      error: this.getAxiosErrorDetails(error)
    });
  }

  private getMexcApiErrorMessage(error): string {
    const status = error?.response?.status;
    const data = error?.response?.data;
    const url = error?.config?.url || "";

    if (status == 403 && typeof data == "string" && data.includes("Access Denied") && /\/api\/v1\/private\/order\/(submit|create)/.test(url)) {
      return "MEXC edge denied access to the futures order-submit endpoint before the API returned JSON. The request payload/signature was not processed.";
    }

    if (data?.msg)
      return data.msg;

    if (data?.message)
      return data.message;

    return error?.message || "";
  }

  private sanitizeUrl(url: string): string {
    if (!url)
      return url;

    return url
      .replace(/([?&]signature=)[^&]+/gi, "$1<redacted>")
      .replace(/([?&]Signature=)[^&]+/g, "$1<redacted>");
  }

  private toQueryString(params: any): string {
    return Object.keys(params || {})
      .filter(key => params[key] !== undefined && params[key] !== null && params[key] !== "")
      .sort()
      .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
      .join("&");
  }

  /**
   * MEXC names the same market differently per API: spot is BTCUSDT, futures is BTC_USDT. Clients may
   * send either, so an unknown symbol is matched against the requested market ignoring the underscore.
   */
  protected normalizeSymbol(tradeType: TradeType, symbol: string): string {
    const symbols = this.getSymbolCache(tradeType);
    if (!symbol || !symbols?.length || symbols.some(s => s.symbol == symbol))
      return symbol;

    const compactSymbol = symbol.replace(/_/g, "");
    return symbols.find(s => s.symbol.replace(/_/g, "") == compactSymbol)?.symbol ?? symbol;
  }

  // exchangeInfo fields: baseAssetPrecision / quotePrecision = decimal places (0 is valid),
  // baseSizePrecision = min order quantity, quoteAmountPrecision = min order amount
  private convertSpotSymbol(data): LiquiditySymbol {
    this.spotOrderTypes[data.symbol] = data.orderTypes;

    return {
      symbol: data.symbol,
      baseAsset: data.baseAsset,
      quoteAsset: data.quoteAsset,
      pricePrecision: this.toPrecision(data.quotePrecision ?? data.quoteAssetPrecision),
      quantityPrecision: this.toPrecision(data.baseAssetPrecision),
      maxOrderQuantity: 0,
      minOrderQuantity: this.toNumber(data.baseSizePrecision),
      minQuoteAmount: this.toNumber(data.quoteAmountPrecision)
    };
  }

  private toPrecision(value, fallback: number = 8): number {
    const precision = parseInt(`${value}`, 10);
    return Number.isInteger(precision) && precision >= 0 ? precision : fallback;
  }

  private isSpotSymbolTrading(data): boolean {
    if (data.isSpotTradingAllowed === false)
      return false;

    if (data.status == null)
      return true;

    // 1 - online, 2 - pause, 3 - offline
    const status = data.status.toString().toUpperCase();
    return status == "1" || status == "ENABLED" || status == "TRADING";
  }

  private convertFuturesSymbol(data): LiquiditySymbol {
    this.futuresContractSizes[data.symbol] = this.toNumber(data.contractSize) || 1;

    return {
      symbol: data.symbol,
      baseAsset: data.baseCoin || data.baseCcy || data.symbol?.split("_")[0],
      quoteAsset: data.quoteCoin || data.quoteCcy || data.symbol?.split("_")[1],
      pricePrecision: parseInt((data.price_scale ?? data.priceScale ?? 8).toString()),
      quantityPrecision: parseInt((data.vol_scale ?? data.volScale ?? 0).toString()),
      maxOrderQuantity: this.toNumber(data.maxVol || data.max_vol),
      minOrderQuantity: this.toNumber(data.minVol || data.min_vol),
      minQuoteAmount: 0
    };
  }

  private getFuturesOrderVolume(symbol: string, quantity: number): number {
    const contractSize = this.futuresContractSizes[symbol] || 1;
    const vol = Math.floor(quantity / contractSize);

    if (vol <= 0) {
      throw { error: `[executeFuturesOrder] ${this.exchange} invalid futures order volume. symbol=${symbol} quantity=${quantity} contractSize=${contractSize} vol=${vol}` };
    }

    return vol;
  }

  private convertSpotCandlesToBars(candles): Bar[] {
    return (candles || []).map(candle => ({
      open: parseFloat(candle[1]),
      high: parseFloat(candle[2]),
      low: parseFloat(candle[3]),
      close: parseFloat(candle[4]),
      volume: parseFloat(candle[7] || candle[5]),
      timestamp: parseInt(candle[0])
    }));
  }

  private convertFuturesCandlesToBars(data): Bar[] {
    if (!data)
      return [];

    if (Array.isArray(data))
      return data.map(candle => ({
        open: parseFloat(candle.open || candle[1]),
        high: parseFloat(candle.high || candle[2]),
        low: parseFloat(candle.low || candle[3]),
        close: parseFloat(candle.close || candle[4]),
        volume: parseFloat(candle.amount || candle.vol || candle[5]),
        timestamp: this.normalizeTimestamp(candle.time || candle[0])
      }));

    const bars: Bar[] = [];
    const times = data.time || [];
    for (var i = 0; i < times.length; i++) {
      bars.push({
        open: this.toNumber(data.open[i]),
        high: this.toNumber(data.high[i]),
        low: this.toNumber(data.low[i]),
        close: this.toNumber(data.close[i]),
        volume: this.toNumber((data.amount || data.vol || [])[i]),
        timestamp: this.normalizeTimestamp(times[i])
      });
    }

    return bars;
  }

  private convertOrderBookToTick(orderBook): Tick {
    const asks = orderBook.asks || [];
    const bids = orderBook.bids || [];

    return {
      askPrice1: this.toNumber(asks[0]?.[0] || asks[0]?.price),
      askPrice2: this.toNumber(asks[1]?.[0] || asks[1]?.price),
      askPrice3: this.toNumber(asks[2]?.[0] || asks[2]?.price),
      bidPrice1: this.toNumber(bids[0]?.[0] || bids[0]?.price),
      bidPrice2: this.toNumber(bids[1]?.[0] || bids[1]?.price),
      bidPrice3: this.toNumber(bids[2]?.[0] || bids[2]?.price),
      askVolume1: this.toNumber(asks[0]?.[1] || asks[0]?.vol || asks[0]?.quantity),
      askVolume2: this.toNumber(asks[1]?.[1] || asks[1]?.vol || asks[1]?.quantity),
      askVolume3: this.toNumber(asks[2]?.[1] || asks[2]?.vol || asks[2]?.quantity),
      bidVolume1: this.toNumber(bids[0]?.[1] || bids[0]?.vol || bids[0]?.quantity),
      bidVolume2: this.toNumber(bids[1]?.[1] || bids[1]?.vol || bids[1]?.quantity),
      bidVolume3: this.toNumber(bids[2]?.[1] || bids[2]?.vol || bids[2]?.quantity),
      timestamp: this.normalizeTimestamp(orderBook.timestamp || orderBook.ts || Date.now())
    };
  }

  private convertSpotOrder(order): LiquidityOrder {
    return {
      orderId: order.orderId?.toString() || "",
      symbol: order.symbol,
      // the new order response has no status yet
      status: LiquidityOrderStatus[order.status] || order.status || LiquidityOrderStatus.NEW,
      clientOrderId: order.clientOrderId || "",
      price: this.toNumber(order.price),
      originalSize: this.toNumber(order.origQty || order.quantity),
      filledSize: this.toNumber(order.executedQty || order.dealQuantity),
      side: order.side == "BUY" ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
      updateTime: this.toNumber(order.updateTime || order.time || order.transactTime || Date.now())
    };
  }

  private convertFuturesOrder(order, fallbackSymbol: string): LiquidityFuturesOrder {
    const symbol = order?.symbol || fallbackSymbol;

    return {
      orderId: order?.orderId?.toString() || order?.id?.toString() || "",
      symbol,
      status: this.convertFuturesOrderStatus(order?.state),
      type: this.convertFuturesOrderType(order?.orderType || order?.type),
      clientOrderId: order?.clientOrderId || order?.externalOid || "",
      price: this.toNumber(order?.price),
      stopPrice: this.toNumber(order?.triggerPrice),
      originalSize: this.convertFuturesVolume(symbol, order?.vol),
      filledSize: this.convertFuturesVolume(symbol, order?.dealVol),
      side: order?.side == 3 || order?.side == 4 ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY,
      updateTime: this.toNumber(order?.updateTime || order?.createTime || Date.now())
    };
  }

  private convertFuturesPlanOrder(order, fallbackSymbol: string): LiquidityFuturesOrder {
    const symbol = order?.symbol || fallbackSymbol;

    return {
      orderId: order?.id?.toString() || "",
      symbol,
      status: this.convertFuturesTriggerOrderStatus(order?.state),
      type: this.convertFuturesTriggerOrderType(order?.side, order?.triggerType),
      clientOrderId: order?.externalOid || "",
      price: this.toNumber(order?.price),
      stopPrice: this.toNumber(order?.triggerPrice),
      originalSize: this.convertFuturesVolume(symbol, order?.vol),
      filledSize: 0,
      side: order?.side == 1 || order?.side == 2 ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
      updateTime: this.toNumber(order?.updateTime || order?.createTime || Date.now())
    };
  }

  private convertFuturesStopOrder(order, fallbackSymbol: string): LiquidityFuturesOrder[] {
    const symbol = order?.symbol || fallbackSymbol;
    const side = order?.positionType == 1 ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
    const updateTime = this.toNumber(order?.updateTime || order?.createTime || Date.now());
    const orders: LiquidityFuturesOrder[] = [];
    const takeProfitPrice = this.toNumber(order?.takeProfitPrice);
    const stopLossPrice = this.toNumber(order?.stopLossPrice);

    if (takeProfitPrice > 0) {
      const volume = order?.profitLossVolType == "SEPARATE" ? order?.takeProfitVol : order?.vol;
      orders.push({
        orderId: order?.id?.toString() || "",
        symbol,
        status: this.convertFuturesTriggerOrderStatus(order?.state),
        type: order?.takeProfitType == 1 ? LiquidityOrderType.TAKE_PROFIT : LiquidityOrderType.TAKE_PROFIT_MARKET,
        clientOrderId: "",
        price: this.toNumber(order?.takeProfitOrderPrice),
        stopPrice: takeProfitPrice,
        originalSize: this.convertFuturesVolume(symbol, volume),
        filledSize: 0,
        side,
        updateTime
      });
    }

    if (stopLossPrice > 0) {
      const volume = order?.profitLossVolType == "SEPARATE" ? order?.stopLossVol : order?.vol;
      orders.push({
        orderId: order?.id?.toString() || "",
        symbol,
        status: this.convertFuturesTriggerOrderStatus(order?.state),
        type: order?.stopLossType == 1 ? LiquidityOrderType.STOP : LiquidityOrderType.STOP_MARKET,
        clientOrderId: "",
        price: this.toNumber(order?.stopLossOrderPrice),
        stopPrice: stopLossPrice,
        originalSize: this.convertFuturesVolume(symbol, volume),
        filledSize: 0,
        side,
        updateTime
      });
    }

    return orders;
  }

  private getMexcResponseList(response): any[] {
    if (Array.isArray(response?.data))
      return response.data;

    return response?.data?.resultList || [];
  }

  private convertFuturesTrade(trade, fallbackSymbol: string): LiquidityFuturesTrade {
    const symbol = trade?.symbol || fallbackSymbol;
    const price = this.toNumber(trade?.price);
    const size = this.convertFuturesVolume(symbol, trade?.vol);

    return {
      id: trade?.id?.toString() || "",
      orderId: trade?.orderId?.toString() || "",
      symbol,
      side: trade?.side == 1 || trade?.side == 2 ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
      price,
      size,
      quoteSize: price * size,
      profit: this.toNumber(trade?.profit),
      commission: this.toNumber(trade?.fee),
      time: this.normalizeTimestamp(trade?.timestamp)
    };
  }

  private convertFuturesVolume(symbol: string, volume): number {
    const contractSize = this.futuresContractSizes[symbol] || 1;
    const volumePrecision = this.futuresSymbols.find(item => item.symbol == symbol)?.quantityPrecision || 0;
    const baseSizePrecision = Math.min(15, this.precisionFromStep(contractSize) + volumePrecision);
    const size = this.toNumber(volume) * contractSize;

    return parseFloat(size.toFixed(baseSizePrecision));
  }

  private assertMexcResponseSuccess(response, context: string): void {
    if (response?.success !== false)
      return;

    const code = response.code ?? "UNKNOWN";
    const message = response.message || response.msg || "MEXC API request failed.";
    throw {
      error: `[${context}] ${message} (code: ${code})`,
      code,
      message
    };
  }

  private convertFuturesOrderStatus(state): LiquidityOrderStatus {
    switch (state) {
      case 1:
      case 2: return LiquidityOrderStatus.NEW;
      case 3: return LiquidityOrderStatus.FILLED;
      case 4: return LiquidityOrderStatus.CANCELED;
      case 5: return LiquidityOrderStatus.REJECTED;
      default: return LiquidityOrderStatus.NEW;
    }
  }

  private convertFuturesTriggerOrderStatus(state): LiquidityOrderStatus {
    switch (state) {
      case 2: return LiquidityOrderStatus.CANCELED;
      case 3: return LiquidityOrderStatus.FILLED;
      case 4:
      case 5: return LiquidityOrderStatus.REJECTED;
      default: return LiquidityOrderStatus.NEW;
    }
  }

  private convertFuturesTriggerOrderType(side, triggerType): LiquidityOrderType {
    const isBuy = side == 1 || side == 2;
    const isTakeProfit = isBuy ? triggerType == 2 : triggerType == 1;

    if (isTakeProfit)
      return LiquidityOrderType.TAKE_PROFIT;

    return LiquidityOrderType.STOP;
  }

  private convertFuturesOrderType(type): LiquidityOrderType {
    switch (type) {
      case 1: return LiquidityOrderType.LIMIT;
      case 5: return LiquidityOrderType.MARKET;
      default: return LiquidityOrderType.NONE;
    }
  }

  private convertToMexcFuturesInterval(timeframe: Timeframe): string {
    switch (timeframe) {
      case Timeframe.M1: return "Min1";
      case Timeframe.M5: return "Min5";
      case Timeframe.M15: return "Min15";
      case Timeframe.M30: return "Min30";
      case Timeframe.H1: return "Min60";
      case Timeframe.H2: return "Hour2";
      case Timeframe.H4: return "Hour4";
      case Timeframe.H6: return "Hour6";
      case Timeframe.H12: return "Hour12";
      case Timeframe.D1: return "Day1";
      default: return "Min1";
    }
  }

  private formatPrice(tradeType: TradeType, symbol: string, price: number): string {
    const symbolInfo = this.mtsGetSymbolInfo(tradeType, symbol);
    return price.toFixed(Math.max(0, symbolInfo?.pricePrecision || 0));
  }

  private precisionFromStep(step): number {
    if (!step)
      return 0;

    const [coefficient, exponentText = "0"] = step.toString().toLowerCase().split("e");
    const fraction = (coefficient.split(".")[1] || "").replace(/0+$/, "");
    const exponent = parseInt(exponentText, 10) || 0;

    return Math.max(0, fraction.length - exponent);
  }

  private normalizeTimestamp(timestamp): number {
    const value = this.toNumber(timestamp);
    return value < 100000000000 ? value * 1000 : value;
  }

  private toNumber(value): number {
    if (value === undefined || value === null || value === "")
      return 0;

    const number = parseFloat(value.toString());
    return Number.isNaN(number) ? 0 : number;
  }
}
