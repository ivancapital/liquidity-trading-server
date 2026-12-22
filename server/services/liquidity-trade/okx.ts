
import { AccountBalanceDetail, AlgoOrderListItem, AlgoOrderRequest, AlgoOrderType, Candle, Instrument, InstrumentType, OrderIdRequest, OrderListItem, OrderRequest, OrderResult, RestClient, TradeMode, WebsocketClient } from "okx-api";

import { logger } from "../../monitor/logger";
import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType, Timeframe, TradeType } from "../../models/enums";
import { convertOkxAlgoOrder, convertOkxCandlesToBars, convertOkxFuturesPosition, convertOkxOrderDetailsResponse, convertOkxOrderResponse, convertOkxSpotOrder, convertOkxSymbolInfo, convertOkxTick, convertOkxTimeframeToTimeframe, convertOkxUserTrade, convertToOkxTimeframeString, getDecimalPlaces, getOkxContractValue, okxNumber } from "../../utils/convertHelper";
import { LiquidityFuturesOrder, LiquidityFuturesPnl, LiquidityFuturesTrade, LiquidityOrder, LiquidityPosition } from "../../models/trade";
import { Bar } from '../../models/public';
import { LiquidityCrossMarginAccount, LiquidityFuturesAccount, LiquidityFuturesAccountDetails, LiquiditySpotAccount } from '../../models/account';
import { delay } from '../../utils/utilsHelper';
import { LiquidityTradeBase } from './liquidity-trade-base';

const HISTORY_CANDLE_COUNT = 500;
// okx returns at most this many candles per request
const CANDLE_PAGE_SIZE = 300;
const ORDER_BOOK_DEPTH = 400;
const UPDATE_SYMBOL_INFO_INTERVAL = 1000 * 60 * 60 * 2; // 2 hours
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

const LIVE_STATE = 'live';
const FUTURES_INSTRUMENT_TYPES: InstrumentType[] = ['SWAP', 'FUTURES'];
const ALGO_ORDER_TYPES: AlgoOrderType[] = ['conditional', 'oco', 'trigger'];
const PNL_CURRENCY = 'USDT';
// okx page / batch limits
const USER_TRADE_PAGE_SIZE = 100;
const BILL_PAGE_SIZE = 100;
const CANCEL_ORDER_BATCH_SIZE = 20;
const CANCEL_ALGO_ORDER_BATCH_SIZE = 10;
// the bills archive endpoint allows 5 requests per 2 seconds
const BILL_PAGE_DELAY = 500;
// algo order price that executes at market
const MARKET_ORDER_PRICE = '-1';
const ORDER_NOT_FOUND_CODE = '51603';

// okx account ids used by funds transfers
const FUNDING_ACCOUNT = '6';
const TRADING_ACCOUNT = '18';
const TRANSFER_ROUTES: { [type: string]: { from: '6' | '18', to: '6' | '18' } } = {
  MAIN_UMFUTURE: { from: FUNDING_ACCOUNT, to: TRADING_ACCOUNT },
  UMFUTURE_MAIN: { from: TRADING_ACCOUNT, to: FUNDING_ACCOUNT },
};

const TRADE_MODES: { [key: string]: TradeMode } = {
  [TradeType.SPOT]: 'cash',
  [TradeType.CROSS_MARGIN]: 'cross',
  [TradeType.ISOLATED_MARGIN]: 'isolated',
  [TradeType.FUTURES]: 'cross',
};

// okx chain names (the part after "<coin>-") for the network codes clients send
const WITHDRAW_NETWORK_ALIASES: { [network: string]: string[] } = {
  TRX: ['TRC20'],
  TRON: ['TRC20'],
  ETH: ['ERC20'],
  ETHEREUM: ['ERC20'],
  BSC: ['BSC', 'BEP20'],
  BEP20: ['BSC'],
  ARBITRUM: ['ARBITRUMONE'],
  ARB: ['ARBITRUMONE'],
  OPTIMISM: ['OPTIMISM'],
  OP: ['OPTIMISM'],
  MATIC: ['POLYGON'],
  SOL: ['SOLANA'],
  AVAXC: ['AVALANCHECCHAIN'],
  BASE: ['BASE'],
};

type OkxOrderSize = { sz: string, tgtCcy?: 'base_ccy' | 'quote_ccy' };

export class LiquidityOkxTrade extends LiquidityTradeBase {
  exchange: ExchangeType = ExchangeType.OKX;

  okx: RestClient = null;
  okxWebSocket: WebsocketClient = null;
  // trade type each symbol was subscribed with; okx websocket updates only carry the instrument id
  private subscribedTradeTypes: { [symbol: string]: TradeType } = {};
  // raw instruments by id. liquidity quantities are in base units while okx sizes swaps / futures in contracts
  private instruments = new Map<string, Instrument>();
  private symbolIntervalId = null;

  async mtsStartService(): Promise<void> {
    if (this.initSuccess) {
      logger.warn(`okx service is already started.`);
      return;
    }

    try {
      const credentials = {
        apiKey: this.options.apiKey,
        apiSecret: this.options.apiSecret,
        apiPass: this.options.apiPass,
      };

      this.okx = new RestClient(credentials);
      this.okxWebSocket = new WebsocketClient({ accounts: [credentials] });

      this.okxWebSocket.on('error', (data) => {
        logger.error('[okx ws error] ws exception: ', data);
      });

      await this.initialize();

      logger.info(`init okx service success.`);
    } catch (error) {
      logger.error(`[startOkxService] error `, error);
      clearInterval(this.symbolIntervalId);
      throw error;
    }

    this.initSuccess = true;
  }

  async mtsStopService(): Promise<void> {
    this.deinitialize();
    clearInterval(this.symbolIntervalId);
    this.okxWebSocket?.closeAll();
    this.initSuccess = false;
  }

  private async initialize() {
    try {
      await this.updateSymbolInfo();

      // futures are listed and delivered every week, so the instrument list has to follow
      this.symbolIntervalId = setInterval(async () => {
        try {
          await this.updateSymbolInfo();
        } catch (error) {
          logger.error(`[updateSymbolInfo] error`, this.exchange, error);
        }
      }, UPDATE_SYMBOL_INFO_INTERVAL);

      this.okxWebSocket.on('update', data => {
        const channel = data.arg.channel;
        const symbol = data.arg.instId;

        if (channel.startsWith("candle")) {
          this.handleCandleResponse(channel, symbol, data.data);
        } else if (channel == "tickers") {
          this.handleTickResponse(symbol, data.data);
        } else {
          logger.info('[okx ws update] received: ', JSON.stringify(data, null, 2));
        }
      });

      this.okxWebSocket.on('response', (data) => {
        logger.info('[okx ws response] received: ', JSON.stringify(data, null, 2));
      });
    } catch (error) {
      logger.error(`[initialize] okx init error. `, error);
      throw error;
    }
  };

  private async updateSymbolInfo() {
    const isLive = (instrument: Instrument) => instrument.state == LIVE_STATE;

    const spot = (await this.okx.getInstruments('SPOT')).filter(isLive);
    const swaps = (await this.okx.getInstruments('SWAP')).filter(isLive);
    const futures = (await this.okx.getInstruments('FUTURES')).filter(isLive);

    const instruments = new Map<string, Instrument>();
    for (const instrument of [...spot, ...swaps, ...futures])
      instruments.set(instrument.instId, instrument);

    this.instruments = instruments;
    this.spotSymbols = spot.map(convertOkxSymbolInfo);
    this.futuresSymbols = [...swaps, ...futures].map(convertOkxSymbolInfo);

    logger.info(`updated okx symbol info. spot=${this.spotSymbols.length} symbols, futures=${this.futuresSymbols.length}`);
  }

  private getSubscribedTradeType(symbol: string): TradeType {
    return this.subscribedTradeTypes[symbol] || TradeType.FUTURES;
  }

  private handleCandleResponse(channel: string, symbol: string, data: any) {
    const timeframe = convertOkxTimeframeToTimeframe(channel.substring("candle".length));
    const bar = convertOkxCandlesToBars(data)[0];
    if (!timeframe || !bar)
      return;

    this.updateBar(this.getSubscribedTradeType(symbol), symbol, timeframe, bar);
  }

  private handleTickResponse(symbol: string, data: any) {
    if (!data?.[0])
      return;

    const tick = convertOkxTick(data[0]);
    // okx quotes swap / futures sizes in contracts
    tick.askVolume1 = tick.askVolume2 = tick.askVolume3 = this.toBaseSize(symbol, tick.askVolume1, tick.askPrice1);
    tick.bidVolume1 = tick.bidVolume2 = tick.bidVolume3 = this.toBaseSize(symbol, tick.bidVolume1, tick.bidPrice1);

    this.addTick(this.getSubscribedTradeType(symbol), symbol, tick);
  }

  private isContract(instrument: Instrument) {
    return instrument.instType == 'SWAP' || instrument.instType == 'FUTURES';
  }

  /** Finds the instrument of a symbol on the market the trade type trades on, or throws. */
  private getInstrument(context: string, tradeType: TradeType, symbol: string): Instrument {
    const instrument = this.instruments.get(symbol);
    const isFutures = tradeType == TradeType.FUTURES;

    if (!instrument || !isFutures && !this.isSpotMarket(tradeType) || this.isContract(instrument) != isFutures) {
      const message = `[${context}] ${this.exchange} ${tradeType} ${symbol} does not exist.`;
      logger.error(message);
      throw { error: message };
    }

    return instrument;
  }

  /** Okx instrument types to query for a trade type: the one of the symbol, or every one of that market. */
  private getInstrumentTypes(tradeType: TradeType, symbol: string): InstrumentType[] {
    switch (tradeType) {
      case TradeType.SPOT:
        return ['SPOT'];
      case TradeType.CROSS_MARGIN:
      case TradeType.ISOLATED_MARGIN:
        return ['MARGIN'];
      case TradeType.FUTURES:
        if (!symbol)
          return FUTURES_INSTRUMENT_TYPES;

        return [this.instruments.get(symbol)?.instType ?? (symbol.endsWith('-SWAP') ? 'SWAP' : 'FUTURES')];
      default:
        throw { error: `[getInstrumentTypes] ${this.exchange} ${tradeType} is not supported.` };
    }
  }

  /**
   * Converts an okx size into base asset units. Spot sizes already are. A linear contract is worth
   * a fixed base quantity; an inverse contract a fixed quote amount, so its base size depends on the price.
   */
  private toBaseSize = (symbol: string, size: number, price: number): number => {
    const instrument = this.instruments.get(symbol);
    if (!instrument || !this.isContract(instrument))
      return size;

    const value = size * getOkxContractValue(instrument);
    if (instrument.ctType != 'inverse')
      return parseFloat(value.toPrecision(12));

    return price > 0 ? parseFloat((value / price).toPrecision(12)) : 0;
  }

  /** Formats a size as a multiple of the lot size. Rounding down keeps a spot sell within the balance. */
  private formatSize(size: number, step: string, roundDown: boolean): string {
    const stepSize = okxNumber(step);
    if (stepSize <= 0)
      return `${size}`;

    // the tolerance absorbs float residue such as 0.3 / 0.1 = 2.9999999999999996
    const units = roundDown ? Math.floor(size / stepSize + 1e-9) : Math.round(size / stepSize);

    return (units * stepSize).toFixed(getDecimalPlaces(stepSize));
  }

  private formatPrice(instrument: Instrument, price: number): string {
    return this.formatSize(price, instrument.tickSz, false);
  }

  private async getLastPrice(symbol: string): Promise<number> {
    const tickers = await this.okx.getTicker(symbol);
    const price = okxNumber(tickers[0]?.last);
    if (price <= 0)
      throw { error: `[getLastPrice] ${this.exchange} no price for ${symbol}.` };

    return price;
  }

  /**
   * Converts a base quantity (or a quote amount) into the size okx expects.
   * - swaps / futures are sized in contracts. An inverse contract is worth a quote amount, so `amount`
   *   is used when given, otherwise the quantity is valued at `price` or at the last price.
   * - spot is sized in base units. Okx sizes a market buy in quote currency unless tgtCcy says otherwise,
   *   so tgtCcy is always sent. A market buy without quantity spends `amount` of quote currency.
   * - a margin market buy cannot name a target currency and is always sized in quote currency.
   */
  private async getOrderSize(instrument: Instrument, tdMode: TradeMode, orderSide: LiquidityOrderSide, isMarket: boolean, price: number, quantity: number, amount: number): Promise<OkxOrderSize> {
    const symbol = instrument.instId;
    var size: OkxOrderSize;
    // the instrument minimum is in contracts / base units and does not apply to quote sized orders
    var minSize = okxNumber(instrument.minSz);

    if (this.isContract(instrument)) {
      const contractValue = getOkxContractValue(instrument);
      var contracts: number;

      if (instrument.ctType != 'inverse')
        contracts = quantity / contractValue;
      else if (amount > 0)
        contracts = amount / contractValue;
      else
        contracts = quantity * (price > 0 ? price : await this.getLastPrice(symbol)) / contractValue;

      size = { sz: this.formatSize(contracts, instrument.lotSz, false) };
    } else if (isMarket && orderSide == LiquidityOrderSide.BUY && tdMode != 'cash') {
      const quoteAmount = amount > 0 ? amount : quantity * await this.getLastPrice(symbol);
      size = { sz: `${parseFloat(quoteAmount.toPrecision(12))}` };
      minSize = 0;
    } else if (isMarket && orderSide == LiquidityOrderSide.BUY && !(quantity > 0) && amount > 0) {
      size = { sz: `${amount}`, tgtCcy: 'quote_ccy' };
      minSize = 0;
    } else {
      size = { sz: this.formatSize(quantity, instrument.lotSz, true) };
      if (isMarket && tdMode == 'cash')
        size.tgtCcy = 'base_ccy';
    }

    if (!(parseFloat(size.sz) > 0) || parseFloat(size.sz) < minSize)
      throw { error: `[getOrderSize] ${this.exchange} invalid order size. symbol=${symbol} quantity=${quantity} amount=${amount} size=${size.sz} minSize=${instrument.minSz}` };

    return size;
  }

  /** Splits a contract order larger than the market's single order limit. Other orders are sent whole. */
  private splitOrderSize(instrument: Instrument, isMarket: boolean, size: string): string[] {
    const maxSize = okxNumber(isMarket ? instrument.maxMktSz : instrument.maxLmtSz);
    if (!this.isContract(instrument) || !(maxSize > 0) || parseFloat(size) <= maxSize)
      return [size];

    const precision = getDecimalPlaces(okxNumber(instrument.lotSz));
    const sizes: string[] = [];
    var remaining = parseFloat(size);

    while (remaining > 0) {
      const chunk = Math.min(remaining, maxSize);
      sizes.push(chunk.toFixed(precision));
      // round to the lot precision so float residue does not trigger an extra tiny order
      remaining = parseFloat((remaining - chunk).toFixed(precision));
    }

    return sizes;
  }

  async mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean> {
    if (!this.mtsGetSymbolInfo(tradeType, symbol)) {
      logger.error(`[subscribeOkxSymbol] okx symbol does not exsit. symbol = ${symbol}`);
      return false;
    }

    this.subscribedTradeTypes[symbol] = tradeType;
    this.initQuoteSubscription(tradeType, symbol);

    for (const timeframe of timeframes) {
      if (!this.claimSubscription(tradeType, symbol, timeframe))
        continue;

      const interval = convertToOkxTimeframeString(timeframe);

      // fetch historic data
      try {
        this.getBarCache(tradeType)[this.getBarKey(symbol, timeframe)] = await this.mtsGetBarsWithoutSubscription(tradeType, symbol, timeframe);
      } catch (error) {
        this.releaseSubscription(tradeType, symbol, timeframe);
        throw error;
      }

      this.okxWebSocket.subscribe({ channel: `candle${interval}` as any, instId: symbol });
    }

    if (this.claimSubscription(tradeType, symbol, "tick"))
      this.okxWebSocket.subscribe({ channel: 'tickers', instId: symbol });

    return true;
  }

  async mtsGetAllPrices(tradeType: TradeType): Promise<{ [symbol: string]: any }> {
    const isFutures = tradeType == TradeType.FUTURES;
    if (!isFutures && !this.isSpotMarket(tradeType))
      return undefined;

    try {
      const prices = {};
      for (const instrumentType of isFutures ? FUTURES_INSTRUMENT_TYPES : ['SPOT'] as InstrumentType[]) {
        for (const ticker of await this.okx.getTickers(instrumentType))
          prices[ticker.instId] = ticker.last;
      }

      const filtered = {};
      for (const symbol of this.getSymbolCache(tradeType)) {
        // an instrument that has not traded yet has no last price
        if (prices[symbol.symbol])
          filtered[symbol.symbol] = prices[symbol.symbol];
      }

      return filtered;
    } catch (error) {
      logger.error(`[mtsGetAllPrices] error. ${this.exchange} ${tradeType}`, error);
      throw error;
    }
  }

  async mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]> {
    try {
      if (tradeType != TradeType.FUTURES && !this.isSpotMarket(tradeType))
        throw { error: `[mtsGetBarsWithoutSubscription] unsupported tradeType. ${this.exchange} ${tradeType}` };

      const interval = convertToOkxTimeframeString(timeframe);
      if (!interval)
        throw { error: `[mtsGetBarsWithoutSubscription] unsupported timeframe. ${this.exchange} ${timeframe}` };

      // candles come newest first; `after` pages back to older ones
      const candles: Candle[] = [];
      var after: string;

      while (candles.length < HISTORY_CANDLE_COUNT) {
        const limit = Math.min(CANDLE_PAGE_SIZE, HISTORY_CANDLE_COUNT - candles.length);
        const page = await this.okx.getCandles(symbol, interval, after ? { after, limit: `${limit}` } : { limit: `${limit}` });

        candles.push(...page);
        if (page.length < limit)
          break;

        after = page[page.length - 1][0];
      }

      return convertOkxCandlesToBars(candles);
    } catch (e) {
      const message = `[mtsGetBarsWithoutSubscription] ${this.exchange} error=${(e as any)?.error ?? (e as any)?.msg ?? e}`;
      logger.error(`[mtsGetBarsWithoutSubscription] ${this.exchange} error`, e);
      throw { error: message };
    }
  }

  /** Order book with quantities in base asset units; asks ascending and bids descending from the best price. */
  async mtsGetOrderBook(tradeType: TradeType, symbol: string) {
    if (tradeType != TradeType.FUTURES && !this.isSpotMarket(tradeType))
      return undefined;

    try {
      const books = await this.okx.getOrderBook(symbol, `${ORDER_BOOK_DEPTH}`);
      const convertLevel = level => ({ price: level[0], quantity: this.toBaseSize(symbol, parseFloat(level[1]), parseFloat(level[0])) });

      return {
        asks: (books[0]?.asks || []).map(convertLevel),
        bids: (books[0]?.bids || []).map(convertLevel),
      };
    } catch (error) {
      logger.error(`[mtsGetOrderBook] error. ${this.exchange} ${tradeType} ${symbol}`, error);
      throw error;
    }
  }

  async mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string) {
    switch (tradeType) {
      case TradeType.SPOT:
        return await this.getSpotAccountInfo(asset);
      case TradeType.CROSS_MARGIN:
        return await this.getCrossMarginAccountInfo(asset);
      case TradeType.FUTURES:
        return await this.getFuturesAccountInfo(asset);
      default:
        throw { error: `[mtsGetAccountInfo] ${this.exchange} ${tradeType} is not supported.` };
    }
  }

  /** Balance of one currency in the trading account. Okx lists only currencies the account holds. */
  private async getBalanceDetail(asset: string): Promise<AccountBalanceDetail> {
    const balances = await this.okx.getBalance(asset);

    return balances[0]?.details?.find(detail => detail.ccy == asset);
  }

  async getSpotAccountInfo(asset: string): Promise<LiquiditySpotAccount> {
    try {
      const detail = await this.getBalanceDetail(asset);

      return {
        asset,
        free: okxNumber(detail?.availBal),
        locked: okxNumber(detail?.frozenBal),
        enabled: true
      };
    } catch (error) {
      logger.error(`[getSpotAccountInfo error] ${this.exchange} ${asset}`, error);
      throw error;
    }
  }

  async getCrossMarginAccountInfo(asset: string): Promise<LiquidityCrossMarginAccount> {
    try {
      const detail = await this.getBalanceDetail(asset);

      return {
        asset,
        free: okxNumber(detail?.availBal),
        locked: okxNumber(detail?.frozenBal),
        borrowed: okxNumber(detail?.liab),
        interest: okxNumber(detail?.interest),
        netAsset: okxNumber(detail?.eq)
      };
    } catch (error) {
      logger.error(`[getCrossMarginAccountInfo error] ${this.exchange} ${asset}`, error);
      throw error;
    }
  }

  /**
   * Futures share the unified trading account, so this is the balance of the asset in that account.
   * availableBalance is the equity of the asset free to open positions (okx availEq); accounts in
   * spot mode do not report it, there the available cash balance is used.
   */
  async getFuturesAccountInfo(asset: string): Promise<LiquidityFuturesAccount> {
    try {
      const detail = await this.getBalanceDetail(asset);
      const maxWithdrawals = await this.okx.getMaxWithdrawals(asset);
      const maxWithdrawal = maxWithdrawals.find(withdrawal => withdrawal.ccy == asset);

      const cashBalance = okxNumber(detail?.cashBal);
      const isolatedUnPnl = okxNumber(detail?.isoUpl);

      return {
        asset,
        balance: cashBalance,
        crossWalletBalance: parseFloat((okxNumber(detail?.eq) - okxNumber(detail?.isoEq) - (okxNumber(detail?.upl) - isolatedUnPnl)).toPrecision(12)),
        crossUnPnl: parseFloat((okxNumber(detail?.upl) - isolatedUnPnl).toPrecision(12)),
        availableBalance: detail?.availEq ? okxNumber(detail.availEq) : okxNumber(detail?.availBal),
        maxWithdrawAmount: okxNumber(maxWithdrawal?.maxWd),
        enabled: true
      };
    } catch (error) {
      logger.error(`getFuturesAccountInfo error. ${this.exchange} ${asset} `, error);
      throw error;
    }
  }

  async mtsGetAccountDetails(tradeType: TradeType, symbols: string) {
    if (tradeType != TradeType.FUTURES)
      return null;

    return await this.getFuturesAccountDetails();
  }

  /**
   * Totals of the unified trading account in USD. Multi-currency and portfolio margin accounts report
   * margin at account level; single-currency margin accounts report it per currency, so there the USDT
   * values are used.
   */
  async getFuturesAccountDetails(): Promise<LiquidityFuturesAccountDetails> {
    try {
      const balances = await this.okx.getBalance();
      const account = balances[0];
      const usdt = account?.details?.find(detail => detail.ccy == PNL_CURRENCY);
      const hasAccountMargin = account?.adjEq != null && account.adjEq != '';

      const totalEquity = okxNumber(account?.totalEq);
      const isolatedEquity = okxNumber(account?.isoEq);
      const unrealizedProfit = hasAccountMargin ? okxNumber(account.upl) : okxNumber(usdt?.upl);
      const isolatedUnPnl = okxNumber(usdt?.isoUpl);
      const initialMargin = hasAccountMargin ? okxNumber(account.imr) : okxNumber(usdt?.["imr"]);
      const maintMargin = hasAccountMargin ? okxNumber(account.mmr) : okxNumber(usdt?.["mmr"]);
      const orderMargin = hasAccountMargin ? okxNumber(account.ordFroz) : okxNumber(usdt?.ordFrozen);
      const round = (value: number) => parseFloat(value.toPrecision(12));

      return {
        totalInitialMargin: initialMargin,
        totalMaintMargin: maintMargin,
        totalWalletBalance: round(totalEquity - unrealizedProfit),
        totalUnrealizedProfit: unrealizedProfit,
        totalMarginBalance: hasAccountMargin ? okxNumber(account.adjEq) : totalEquity,
        totalPositionInitialMargin: round(Math.max(initialMargin - orderMargin, 0)),
        totalOpenOrderInitialMargin: orderMargin,
        totalCrossWalletBalance: round(totalEquity - isolatedEquity - (unrealizedProfit - isolatedUnPnl)),
        totalCrossUnPnl: round(unrealizedProfit - isolatedUnPnl),
        availableBalance: hasAccountMargin
          ? round(Math.max(okxNumber(account.adjEq) - initialMargin, 0))
          : (usdt?.availEq ? okxNumber(usdt.availEq) : okxNumber(usdt?.availBal)),
        maxWithdrawAmount: okxNumber(usdt?.availBal),
      };
    } catch (error) {
      logger.error(`getFuturesAccountDetails error. ${this.exchange} `, error);
      throw error;
    }
  }

  /**
   * Leverage brackets of a contract in the shape of binance's: okx position tiers for cross margin,
   * with the tier sizes (contracts) converted to notional value at the last price.
   */
  async mtsGetFuturesLeverage(symbol: string) {
    try {
      const instrument = this.getInstrument("mtsGetFuturesLeverage", TradeType.FUTURES, symbol);
      const tiers = await this.okx.getPositionTiers({ instType: instrument.instType, tdMode: 'cross', instFamily: instrument.instFamily || instrument.uly });
      // an inverse contract is worth a fixed quote amount, a linear one a base quantity
      const contractNotional = getOkxContractValue(instrument) * (instrument.ctType == 'inverse' ? 1 : await this.getLastPrice(symbol));
      const toNotional = (contracts: string) => parseFloat((okxNumber(contracts) * contractNotional).toPrecision(12));

      return tiers
        .map(tier => ({
          bracket: okxNumber(tier.tier),
          initialLeverage: okxNumber(tier.maxLever),
          notionalCap: toNotional(tier.maxSz),
          notionalFloor: toNotional(tier.minSz),
          maintMarginRatio: okxNumber(tier.mmr),
          cum: 0
        }))
        .sort((a, b) => a.bracket - b.bracket);
    } catch (error) {
      logger.error(`[mtsGetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async mtsSetFuturesLeverage(symbol: string, leverage: number) {
    try {
      const response = await this.okx.setLeverage({ instId: symbol, lever: `${leverage}`, mgnMode: 'cross' });

      return response[0];
    } catch (error) {
      logger.error(`[mtsSetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  /** Moves funds between the funding account (binance's MAIN) and the trading account (UMFUTURE). */
  async mtsTransfer(type: string, asset: string, amount: string) {
    try {
      const route = TRANSFER_ROUTES[type];
      if (!route)
        throw { error: `[mtsTransfer] ${this.exchange} transfer type ${type} is not supported.` };

      const response = await this.okx.fundsTransfer({ ccy: asset, amt: `${amount}`, from: route.from, to: route.to, type: '0' });

      logger.info(`[mtsTransfer] response ${this.exchange} ${type} ${asset} ${amount}`, response);

      return response[0];
    } catch (error) {
      logger.error(`[mtsTransfer] error. ${this.exchange} ${type} ${asset} ${amount}`, error);
      throw error;
    }
  }

  /**
   * On-chain withdrawal from the funding account. The amount is what the address receives;
   * okx charges the network fee on top of it.
   */
  async mtsWithdraw(coin: string, network: string, address: string, amount: number) {
    try {
      const chain = await this.resolveWithdrawChain(coin, network);
      const response = await this.okx.submitWithdraw({ ccy: coin, amt: `${amount}`, dest: '4', toAddr: address, chain });

      logger.info(`[mtsWithdraw] response ${this.exchange} ${coin} ${chain} ${address} ${amount}`, response);

      return response[0];
    } catch (error) {
      logger.error(`[mtsWithdraw] error. ${this.exchange} ${coin} ${network} ${address} ${amount}`, error);
      throw error;
    }
  }

  /** Finds the okx chain (e.g. USDT-TRC20) for a network given as an okx chain or a binance style code (TRX). */
  private async resolveWithdrawChain(coin: string, network: string): Promise<string> {
    const normalize = (value: string) => `${value ?? ''}`.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const currencies = (await this.okx.getCurrencies(coin)).filter(currency => currency.ccy == coin && currency.canWd);
    const wanted = normalize(network);
    const names = [wanted, ...(WITHDRAW_NETWORK_ALIASES[wanted] || [])];

    const currency = currencies.find(currency => {
      const chainName = currency.chain.startsWith(`${coin}-`) ? currency.chain.substring(coin.length + 1) : currency.chain;

      return normalize(currency.chain) == wanted || names.includes(normalize(chainName));
    });

    if (!currency)
      throw { error: `[mtsWithdraw] ${this.exchange} ${coin} cannot be withdrawn on ${network}. available chains: ${currencies.map(c => c.chain).join(", ")}` };

    return currency.chain;
  }

  async mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number) {
    return await this.executeOkxOrder(tradeType, symbol, orderSide, orderType, price, quantity, amount);
  }

  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0) {
    if (tradeType != TradeType.FUTURES)
      throw { error: `[mtsCloseOrder] ${this.exchange} ${tradeType} is not supported.` };

    try {
      const position = await this.getPositionToClose(tradeType, symbol, orderSide);
      const quantity = size > 0 ? Math.min(size, position.size) : position.size;
      // an inverse contract is sized by its quote value, which the position notional gives exactly
      const amount = Math.abs(position.amount) * quantity / position.size;

      // reduce-only orders only shrink the position, so they need no free margin
      return await this.executeOkxOrder(tradeType, symbol, orderSide, LiquidityOrderType.MARKET, 0, quantity, amount, true);
    } catch (error) {
      logger.error(`[mtsCloseOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${size}`, error);
      throw error;
    }
  }

  /** Places an order. Positions are assumed to be in one-way (net) mode and futures use cross margin. */
  private async executeOkxOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number, reduceOnly: boolean = false): Promise<LiquidityFuturesOrder> {
    logger.info(`okx order request ${tradeType} ${symbol} quantity=${quantity} amount=${amount} price=${price} orderSide=${orderSide} orderType=${orderType} reduceOnly=${reduceOnly}`);

    try {
      const instrument = this.getInstrument("executeOkxOrder", tradeType, symbol);
      const tdMode = TRADE_MODES[tradeType];

      switch (orderType) {
        case LiquidityOrderType.MARKET:
        case LiquidityOrderType.LIMIT:
          return await this.submitOkxOrder(instrument, tdMode, orderSide, orderType, price, quantity, amount, reduceOnly);
        case LiquidityOrderType.STOP:
        case LiquidityOrderType.TAKE_PROFIT:
        case LiquidityOrderType.STOP_MARKET:
        case LiquidityOrderType.TAKE_PROFIT_MARKET:
          return await this.submitOkxAlgoOrder(instrument, tdMode, orderSide, orderType, price, quantity, amount);
        default:
          throw { error: `[executeOkxOrder] ${this.exchange} ${orderType} is not supported.` };
      }
    } catch (error) {
      logger.error(`[executeOkxOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${orderType} ${price} ${quantity} ${amount}`, error);
      throw error;
    }
  }

  private async submitOkxOrder(instrument: Instrument, tdMode: TradeMode, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number, reduceOnly: boolean): Promise<LiquidityFuturesOrder> {
    const symbol = instrument.instId;
    const isMarket = orderType == LiquidityOrderType.MARKET;
    if (!isMarket && !(price > 0))
      throw { error: `[submitOkxOrder] ${this.exchange} ${orderType} order needs a price. symbol=${symbol} price=${price}` };

    const size = await this.getOrderSize(instrument, tdMode, orderSide, isMarket, price, quantity, amount);
    const request: OrderRequest = {
      instId: symbol,
      tdMode,
      side: orderSide == LiquidityOrderSide.BUY ? 'buy' : 'sell',
      ordType: isMarket ? 'market' : 'limit',
      sz: size.sz,
    };

    if (!isMarket)
      request.px = this.formatPrice(instrument, price);
    if (size.tgtCcy)
      request.tgtCcy = size.tgtCcy;
    if (reduceOnly)
      request.reduceOnly = true;

    var result: OrderResult;
    for (const sz of this.splitOrderSize(instrument, isMarket, size.sz)) {
      const response = await this.okx.submitOrder({ ...request, sz });

      logger.info(`[submitOkxOrder] response ${this.exchange} ${symbol} ${orderSide} ${orderType} ${request.px} ${sz}`, response);

      result = response[0];
      if (!result || result.sCode != '0')
        throw { error: `[submitOkxOrder] ${this.exchange} order rejected. symbol=${symbol} code=${result?.sCode} message=${result?.sMsg}` };
    }

    // the response only acknowledges the order; a failed lookup must not make a placed order look failed
    try {
      const details = await this.okx.getOrderDetails({ instId: symbol, ordId: result.ordId });
      if (details[0])
        return convertOkxOrderDetailsResponse(details[0], this.toBaseSize);
    } catch (error) {
      logger.warn(`[submitOkxOrder] ${this.exchange} order ${result.ordId} placed but its details could not be read. ${symbol}`, error);
    }

    return convertOkxOrderResponse(result, symbol, quantity, orderSide, orderType);
  }

  /**
   * Places a trigger order as an okx algo order, following the binance semantics of each type:
   * - STOP / TAKE_PROFIT: a limit order at `price` placed once the market reaches `price` (okx trigger order).
   * - STOP_MARKET / TAKE_PROFIT_MARKET: a market order once the market reaches `price` (okx conditional
   *   order). On futures it closes the whole position, like binance's closePosition, so quantity is unused.
   */
  private async submitOkxAlgoOrder(instrument: Instrument, tdMode: TradeMode, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number): Promise<LiquidityFuturesOrder> {
    const symbol = instrument.instId;
    if (!(price > 0))
      throw { error: `[submitOkxAlgoOrder] ${this.exchange} ${orderType} order needs a trigger price. symbol=${symbol} price=${price}` };

    const triggerPrice = this.formatPrice(instrument, price);
    const isLimit = orderType == LiquidityOrderType.STOP || orderType == LiquidityOrderType.TAKE_PROFIT;
    const closePosition = !isLimit && this.isContract(instrument);
    const request = {
      instId: symbol,
      tdMode,
      side: orderSide == LiquidityOrderSide.BUY ? 'buy' : 'sell',
      ordType: isLimit ? 'trigger' : 'conditional',
    } as AlgoOrderRequest;

    if (closePosition) {
      request.closeFraction = '1';
      request.reduceOnly = true;
    } else {
      const size = await this.getOrderSize(instrument, tdMode, orderSide, !isLimit, price, quantity, amount);
      request.sz = size.sz;
      if (size.tgtCcy)
        request.tgtCcy = size.tgtCcy;
    }

    if (isLimit) {
      request.triggerPx = triggerPrice;
      request.orderPx = triggerPrice;
    } else if (orderType == LiquidityOrderType.TAKE_PROFIT_MARKET) {
      request.tpTriggerPx = triggerPrice;
      request.tpOrdPx = MARKET_ORDER_PRICE;
    } else {
      request.slTriggerPx = triggerPrice;
      request.slOrdPx = MARKET_ORDER_PRICE;
    }

    const response = await this.okx.placeAlgoOrder(request);

    logger.info(`[submitOkxAlgoOrder] response ${this.exchange} ${symbol} ${orderSide} ${orderType} ${triggerPrice} ${request.sz}`, response);

    const result = response[0];
    if (!result || result.sCode != '0')
      throw { error: `[submitOkxAlgoOrder] ${this.exchange} order rejected. symbol=${symbol} code=${result?.sCode} message=${result?.sMsg}` };

    return {
      orderId: result.algoId,
      symbol,
      status: LiquidityOrderStatus.NEW,
      type: orderType,
      clientOrderId: result.algoClOrdId,
      price: isLimit ? price : 0,
      stopPrice: price,
      originalSize: closePosition ? 0 : quantity,
      filledSize: 0,
      side: orderSide,
      updateTime: Date.now()
    };
  }

  /** Open swap / futures positions of a symbol, or all of them without one. Cross margin unless isolated is set. */
  async mtsGetPositions(tradeType: TradeType, symbol: string, isolated: boolean = false): Promise<LiquidityPosition[]> {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      const positions = await this.okx.getPositions(symbol ? { instId: symbol } : {});
      const marginMode = isolated ? 'isolated' : 'cross';

      return positions
        .filter(position => FUTURES_INSTRUMENT_TYPES.includes(position.instType as InstrumentType) && position.mgnMode == marginMode)
        .map(position => convertOkxFuturesPosition(position, this.toBaseSize))
        .filter(position => position != null);
    } catch (error) {
      logger.error(`[getOkxPositions] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  /** Pending orders. Okx returns the latest 100 per instrument type. */
  private async getPendingOrders(tradeType: TradeType, symbol: string): Promise<OrderListItem[]> {
    const orders: OrderListItem[] = [];

    for (const instType of this.getInstrumentTypes(tradeType, symbol))
      orders.push(...await this.okx.getOrderList(symbol ? { instType, instId: symbol } : { instType }));

    return orders;
  }

  private async getPendingAlgoOrders(tradeType: TradeType, symbol: string): Promise<AlgoOrderListItem[]> {
    const orders: AlgoOrderListItem[] = [];

    for (const instType of this.getInstrumentTypes(tradeType, symbol)) {
      for (const ordType of ALGO_ORDER_TYPES)
        orders.push(...await this.okx.getAlgoOrderList(symbol ? { ordType, instType, instId: symbol } : { ordType, instType }));
    }

    return orders;
  }

  async mtsGetOpenOrders(tradeType: TradeType, symbol: string): Promise<LiquidityOrder[] | LiquidityFuturesOrder[]> {
    try {
      const orders = await this.getPendingOrders(tradeType, symbol);
      if (tradeType != TradeType.FUTURES)
        return orders.map(order => convertOkxSpotOrder(order, this.toBaseSize));

      const algoOrders = await this.getPendingAlgoOrders(tradeType, symbol);

      return [
        ...orders.map(order => convertOkxOrderDetailsResponse(order, this.toBaseSize)),
        ...algoOrders.flatMap(order => convertOkxAlgoOrder(order, this.toBaseSize))
      ];
    } catch (error) {
      logger.error(`[mtsGetOpenOrders] error. ${this.exchange} ${tradeType} ${symbol} `, error);
      throw error;
    }
  }

  /** Reads an order by id. An id okx does not know as an order is looked up as an algo order. */
  async mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string): Promise<LiquidityFuturesOrder> {
    try {
      const request: OrderIdRequest = {
        instId: symbol,
        ordId: orderId
      }

      try {
        const response = await this.okx.getOrderDetails(request);

        return response[0] ? convertOkxOrderDetailsResponse(response[0], this.toBaseSize) : null;
      } catch (error) {
        if ((error as any)?.code != ORDER_NOT_FOUND_CODE)
          throw error;
      }

      const algoOrders = await this.okx.getAlgoOrderDetails({ algoId: orderId });

      return algoOrders[0] ? convertOkxAlgoOrder(algoOrders[0], this.toBaseSize)[0] : null;
    } catch (error) {
      logger.error(`[getOkxOrderById] error. ${this.exchange} ${symbol} ${orderId} `, error);
      throw error;
    }
  }

  async mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo: boolean = false) {
    try {
      const response = isAlgo
        ? await this.okx.cancelAlgoOrder([{ algoId: orderId, instId: symbol }])
        : await this.okx.cancelOrder({ instId: symbol, ordId: orderId });

      logger.info(`[mtsCancelOrder] response ${this.exchange} ${tradeType} ${symbol} ${orderId} ${isAlgo} `, response);

      const result = response[0];
      if (!result || result.sCode != '0')
        throw { error: `[mtsCancelOrder] ${this.exchange} cancel rejected. symbol=${symbol} orderId=${orderId} code=${result?.sCode} message=${result?.sMsg}` };

      return result;
    } catch (error) {
      logger.error(`[mtsCancelOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderId} ${isAlgo} `, error);
      throw error;
    }
  }

  /** Okx has no cancel-all request, so the pending (algo) orders are listed and cancelled in batches. */
  async mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo: boolean = false) {
    try {
      const response = [];

      if (isAlgo) {
        const orders = (await this.getPendingAlgoOrders(tradeType, symbol)).map(order => ({ algoId: order.algoId, instId: order.instId }));
        for (var i = 0; i < orders.length; i += CANCEL_ALGO_ORDER_BATCH_SIZE)
          response.push(...await this.okx.cancelAlgoOrder(orders.slice(i, i + CANCEL_ALGO_ORDER_BATCH_SIZE)));
      } else {
        const orders = (await this.getPendingOrders(tradeType, symbol)).map(order => ({ instId: order.instId, ordId: order.ordId }));
        for (var i = 0; i < orders.length; i += CANCEL_ORDER_BATCH_SIZE)
          response.push(...await this.okx.cancelMultipleOrders(orders.slice(i, i + CANCEL_ORDER_BATCH_SIZE)));
      }

      logger.info(`[mtsCancelAllOrders] response ${this.exchange} ${tradeType} ${symbol} ${isAlgo} `, response);

      return response;
    } catch (error) {
      logger.error(`[mtsCancelAllOrders] error. ${this.exchange} ${tradeType} ${symbol} ${isAlgo} `, error);
      throw error;
    }
  }

  /** Latest fills of the last three months, oldest first. Okx returns at most 100 per instrument type. */
  async mtsGetFuturesUserTrades(symbol: string, limit: number): Promise<LiquidityFuturesTrade[]> {
    try {
      const count = Math.min(limit > 0 ? limit : USER_TRADE_PAGE_SIZE, USER_TRADE_PAGE_SIZE);
      const trades: LiquidityFuturesTrade[] = [];

      for (const instType of this.getInstrumentTypes(TradeType.FUTURES, symbol)) {
        const fills = await this.okx.getFillsHistory(symbol ? { instType, instId: symbol, limit: `${count}` } : { instType, limit: `${count}` });
        trades.push(...fills.map(fill => convertOkxUserTrade(fill, this.toBaseSize)));
      }

      return trades.sort((a, b) => a.time - b.time).slice(-count);
    } catch (error) {
      logger.error(`[mtsGetFuturesUserTrades] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  /**
   * Returns net swap / futures PNL for all symbols, settled in USDT: the realized pnl, fees and
   * funding fees of every account bill of those instruments.
   *
   * Okx's bills archive endpoint exposes only the latest three months of history. Consequently,
   * periods longer than that and `allTime` contain all history available from that endpoint, not
   * necessarily the lifetime history of the okx account.
   */
  async mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl> {
    try {
      const now = Date.now();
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

      for (const instType of FUTURES_INSTRUMENT_TYPES) {
        // bills come newest first; `after` pages back to older ones
        for (var after: string = undefined; ; ) {
          const bills = await this.okx.getBillsArchive({
            instType,
            ccy: PNL_CURRENCY,
            begin: `${historyStart.getTime()}`,
            end: `${now}`,
            limit: `${BILL_PAGE_SIZE}`,
            after
          });

          for (const bill of bills) {
            if (bill.ccy != PNL_CURRENCY)
              continue;

            // a funding fee bill carries its amount as pnl
            const amount = okxNumber(bill.pnl) + okxNumber(bill.fee);
            const time = okxNumber(bill.ts);

            pnl.allTime += amount;

            for (const period of Object.keys(periodStarts)) {
              if (time >= periodStarts[period])
                pnl[period] += amount;
            }
          }

          if (bills.length < BILL_PAGE_SIZE)
            break;

          after = bills[bills.length - 1].billId;
          await delay(BILL_PAGE_DELAY);
        }
      }

      return pnl;
    } catch (error) {
      logger.error(`[mtsGetFuturesPnl] error. ${this.exchange}`, error);
      throw error;
    }
  }
}
