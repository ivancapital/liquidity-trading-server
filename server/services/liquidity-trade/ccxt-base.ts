import ccxt from "ccxt";

import { logger } from "../../monitor/logger";
import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType, Timeframe, TradeType } from "../../models/enums";
import { LiquidityFuturesAccount, LiquidityFuturesAccountDetails, LiquiditySpotAccount } from "../../models/account";
import { LiquidityFuturesOrder, LiquidityFuturesPnl, LiquidityFuturesTrade, LiquidityPosition } from "../../models/trade";
import { Bar, LiquiditySymbol, Tick } from "../../models/public";
import { delay } from "../../utils/utilsHelper";
import { LiquidityTradeBase } from "./liquidity-trade-base";

const HISTORY_CANDLE_COUNT = 500;
const UPDATE_SYMBOL_INFO_INTERVAL = 1000 * 60 * 60 * 2; // 2 hours
const REQUEST_TIMEOUT = 30 * 1000;
// quote streams without a websocket channel are polled
const BAR_POLL_INTERVAL = 5000;
const BAR_POLL_COUNT = 3;
const TICK_POLL_INTERVAL = 1000;
// order book channels can push hundreds of updates per second; ticks are emitted no more often than this
const TICK_MIN_INTERVAL = 250;
const STREAM_RETRY_DELAY = 5000;
// a websocket channel that keeps failing is replaced by polling
const STREAM_MAX_FAILURES = 3;

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const PNL_HISTORY_DAYS = 365;
const PNL_PAGE_SIZE = 100;
// history endpoints that only search a limited window after `since` are walked forward by this step
const PNL_WINDOW = 7 * DAY_IN_MILLISECONDS;
const PNL_MAX_REQUESTS = 400;
// ledger entries that move funds instead of realizing profit or loss
const NON_PNL_LEDGER_TYPES = ["transfer", "deposit", "withdrawal"];

const CCXT_TIMEFRAMES: { [timeframe: number]: string } = {
  [Timeframe.M1]: "1m",
  [Timeframe.M5]: "5m",
  [Timeframe.M15]: "15m",
  [Timeframe.M30]: "30m",
  [Timeframe.H1]: "1h",
  [Timeframe.H2]: "2h",
  [Timeframe.H4]: "4h",
  [Timeframe.H6]: "6h",
  [Timeframe.H12]: "12h",
  [Timeframe.D1]: "1d",
};

// account names of mtsTransfer types ("MAIN_UMFUTURE" is the binance name for spot -> futures)
const TRANSFER_ACCOUNTS: { [name: string]: string } = {
  MAIN: "spot",
  SPOT: "spot",
  UMFUTURE: "swap",
  FUTURE: "swap",
  FUTURES: "swap",
  SWAP: "swap",
  FUNDING: "funding",
  MARGIN: "margin",
};

const ORDER_STATUSES: { [status: string]: LiquidityOrderStatus } = {
  open: LiquidityOrderStatus.NEW,
  closed: LiquidityOrderStatus.FILLED,
  canceled: LiquidityOrderStatus.CANCELED,
  cancelled: LiquidityOrderStatus.CANCELED,
  expired: LiquidityOrderStatus.EXPIRED,
  rejected: LiquidityOrderStatus.REJECTED,
};

// raw trade fields exchanges report realized profit in; ccxt has no unified field for it
const TRADE_PROFIT_FIELDS = ["realizedPnl", "realized_pnl", "realisedPnl", "closedPnl", "closed_pnl", "fillPnl", "profit", "pnl"];

const TRIGGER_ORDER_TYPES = [LiquidityOrderType.STOP, LiquidityOrderType.TAKE_PROFIT, LiquidityOrderType.STOP_MARKET, LiquidityOrderType.TAKE_PROFIT_MARKET];
// order types that close a position, so they are reduce-only and default to the whole position size
const CLOSING_ORDER_TYPES = [LiquidityOrderType.STOP_MARKET, LiquidityOrderType.TAKE_PROFIT_MARKET, LiquidityOrderType.TRAILING_STOP_MARKET];

type MarketType = TradeType.SPOT | TradeType.FUTURES;
type CcxtMarket = any;
type CcxtClient = any;

const toNumber = (value: any, fallback: number = 0): number => {
  const number = typeof value == "number" ? value : parseFloat(value);

  return Number.isFinite(number) ? number : fallback;
}

// removes float noise ("0.30000000000000004") before ccxt truncates the value to the market precision
const cleanNumber = (value: number) => parseFloat(value.toPrecision(12));

/**
 * Exchange adapter built on ccxt, shared by every exchange that has no dedicated client here.
 * A subclass names the ccxt classes of its spot and perpetual markets and overrides the hooks
 * below where the exchange deviates.
 *
 * Symbols are the exchange's own market ids (bybit "BTCUSDT", gate "BTC_USDT", kucoin "BTC-USDT");
 * ccxt unified symbols ("BTC/USDT", "BTC/USDT:USDT") are accepted too. Futures are linear perpetual
 * contracts. Quantities are base-asset units everywhere, as on binance: contract counts are
 * converted with the contract size on the way in and out.
 */
export abstract class LiquidityCcxtTrade extends LiquidityTradeBase {
  /** ccxt class id of the spot market, or null when the exchange has none. */
  protected abstract readonly spotId: string;
  /** ccxt class id of the perpetual futures market, or null when the exchange has none. */
  protected abstract readonly futuresId: string;

  // exchanges whose open order list leaves out trigger orders unless asked for them separately
  protected readonly separateTriggerOrders: boolean = false;
  // candles one request may ask for
  protected readonly candleLimit: number = HISTORY_CANDLE_COUNT;

  protected spotClient: CcxtClient = null;
  protected futuresClient: CcxtClient = null;

  private markets: { [marketType: string]: Map<string, CcxtMarket> } = {
    [TradeType.SPOT]: new Map(),
    [TradeType.FUTURES]: new Map(),
  };
  // ccxt unified symbol -> liquidity symbol
  private liquiditySymbols: { [marketType: string]: Map<string, string> } = {
    [TradeType.SPOT]: new Map(),
    [TradeType.FUTURES]: new Map(),
  };
  private settleAsset = "USDT";
  private symbolIntervalId = null;
  // quote streams stop when this turns false
  private running = false;

  // ---------------------------------------------------------------------------------------------
  // hooks
  // ---------------------------------------------------------------------------------------------

  /** ccxt credentials of a market's client. Exchanges with other credential fields override this. */
  protected getCredentials(marketType: MarketType): any {
    return {
      apiKey: this.options.apiKey,
      secret: this.options.apiSecret,
      password: this.options.apiPass,
    };
  }

  /** Extra ccxt constructor options of a market's client. */
  protected getClientOptions(marketType: MarketType): any {
    return {};
  }

  /** Name clients use for a market. */
  protected getLiquiditySymbol(market: CcxtMarket): string {
    return market.id;
  }

  protected getOrderParams(market: CcxtMarket): any {
    return {};
  }

  protected getLeverageParams(market: CcxtMarket): any {
    return {};
  }

  /** False for a timeframe ccxt lists but the exchange rejects; its bars are then built from a smaller one. */
  protected isTimeframeServed(market: CcxtMarket, interval: string): boolean {
    return true;
  }

  /** Arguments of a candle request for the latest `count` bars. Most exchanges return the latest bars when no start is given. */
  protected getCandleRequest(market: CcxtMarket, timeframeSeconds: number, count: number): { since?: number, limit: number } {
    return { limit: count };
  }

  /** True for the error an exchange answers when the leverage already has the requested value. */
  protected isLeverageUnchangedError(error: any): boolean {
    return false;
  }

  // ---------------------------------------------------------------------------------------------
  // service
  // ---------------------------------------------------------------------------------------------

  async mtsStartService(): Promise<void> {
    if (this.initSuccess) {
      logger.warn(`${this.exchange} service is already started.`);
      return;
    }

    try {
      this.spotClient = this.spotId ? this.createClient(this.spotId, TradeType.SPOT) : null;
      // one client serves both markets when they live in the same ccxt class
      if (this.futuresId)
        this.futuresClient = this.futuresId == this.spotId ? this.spotClient : this.createClient(this.futuresId, TradeType.FUTURES);

      await this.updateSymbolInfo(false);
      await this.validateCredentials();

      this.symbolIntervalId = setInterval(() => this.updateSymbolInfo(true).catch(error =>
        logger.error(`[updateSymbolInfo] error ${this.exchange}`, error)), UPDATE_SYMBOL_INFO_INTERVAL);

      this.running = true;
      this.initSuccess = true;

      logger.info(`init ${this.exchange} service success. spot=${this.spotSymbols.length} symbols, futures=${this.futuresSymbols.length}`);
    } catch (error) {
      logger.error(`[mtsStartService error] ${this.exchange} ${error}`);
      await this.closeClients();
      throw `${error}`;
    }
  }

  async mtsStopService(): Promise<void> {
    this.deinitialize();
    this.running = false;
    this.initSuccess = false;

    await this.closeClients();
  }

  private createClient(id: string, marketType: MarketType): CcxtClient {
    const ExchangeClass = ccxt.pro[id] ?? ccxt[id];
    if (!ExchangeClass)
      throw new Error(`ccxt has no ${id} exchange.`);

    const options = this.getClientOptions(marketType);

    return new ExchangeClass({
      enableRateLimit: true,
      timeout: REQUEST_TIMEOUT,
      ...this.getCredentials(marketType),
      ...options,
      options: { ...options.options },
    });
  }

  private get clients(): CcxtClient[] {
    return [...new Set([this.spotClient, this.futuresClient].filter(client => client != null))];
  }

  private async closeClients() {
    clearInterval(this.symbolIntervalId);

    for (const client of this.clients) {
      try {
        await client.close?.();
      } catch (error) {
        logger.warn(`[closeClients] ${this.exchange} close error`, error);
      }
    }
  }

  private hasCredentials(client: CcxtClient): boolean {
    return client.checkRequiredCredentials(false);
  }

  /** Fails the start when the given keys are rejected. A service without keys serves market data only. */
  private async validateCredentials() {
    for (const client of this.clients) {
      if (!this.hasCredentials(client))
        continue;

      const marketType = client === this.spotClient ? TradeType.SPOT : TradeType.FUTURES;
      await client.fetchBalance(this.getMarketParams(marketType));
    }
  }

  private async updateSymbolInfo(reload: boolean) {
    for (const client of this.clients)
      await client.loadMarkets(reload);

    this.spotSymbols = this.spotClient ? this.loadMarketTable(TradeType.SPOT, this.spotClient) : [];
    this.futuresSymbols = this.futuresClient ? this.loadMarketTable(TradeType.FUTURES, this.futuresClient) : [];

    // the collateral most perpetuals settle in is the asset account and pnl requests refer to
    const settleCounts: { [asset: string]: number } = {};
    for (const market of this.markets[TradeType.FUTURES].values())
      settleCounts[market.settle] = (settleCounts[market.settle] || 0) + 1;

    const settleAssets = Object.keys(settleCounts).sort((a, b) => settleCounts[b] - settleCounts[a]);
    if (settleAssets.length > 0)
      this.settleAsset = settleAssets[0];
  }

  private loadMarketTable(marketType: MarketType, client: CcxtClient): LiquiditySymbol[] {
    const markets = new Map<string, CcxtMarket>();
    const liquiditySymbols = new Map<string, string>();

    for (const market of Object.values<CcxtMarket>(client.markets)) {
      const listed = marketType == TradeType.SPOT ? market.spot : market.swap && market.linear;
      if (!listed || market.active === false)
        continue;

      const symbol = this.getLiquiditySymbol(market);
      if (!symbol || markets.has(symbol))
        continue;

      markets.set(symbol, market);
      liquiditySymbols.set(market.symbol, symbol);
    }

    this.markets[marketType] = markets;
    this.liquiditySymbols[marketType] = liquiditySymbols;

    return [...markets.entries()].map(([symbol, market]) => this.convertSymbolInfo(client, symbol, market));
  }

  private convertSymbolInfo(client: CcxtClient, symbol: string, market: CcxtMarket): LiquiditySymbol {
    const contractSize = this.getContractSize(market);
    const priceStep = this.getPrecisionStep(client, market.precision?.price);
    const amountStep = this.getPrecisionStep(client, market.precision?.amount);

    return {
      symbol,
      baseAsset: market.base,
      quoteAsset: market.quote,
      pricePrecision: this.countDecimals(client, priceStep),
      quantityPrecision: this.countDecimals(client, amountStep == null ? null : cleanNumber(amountStep * contractSize)),
      maxOrderQuantity: cleanNumber(toNumber(market.limits?.amount?.max) * contractSize),
      minOrderQuantity: cleanNumber(toNumber(market.limits?.amount?.min) * contractSize),
      minQuoteAmount: toNumber(market.limits?.cost?.min),
    };
  }

  /** Smallest increment of a ccxt precision value, which is a tick size or a number of decimals. */
  private getPrecisionStep(client: CcxtClient, precision: number): number {
    if (precision == null)
      return null;

    return client.precisionMode == ccxt.TICK_SIZE ? precision : Math.pow(10, -precision);
  }

  private countDecimals(client: CcxtClient, step: number): number {
    if (step == null || !(step > 0))
      return 0;

    const text: string = client.numberToString(step);
    const point = text.indexOf(".");

    return point < 0 ? 0 : text.length - point - 1;
  }

  /** Base units one contract is worth. Spot amounts are base units already. */
  private getContractSize(market: CcxtMarket): number {
    return market?.contract ? toNumber(market.contractSize, 1) || 1 : 1;
  }

  // ---------------------------------------------------------------------------------------------
  // market lookup
  // ---------------------------------------------------------------------------------------------

  private toMarketType(context: string, tradeType: TradeType): MarketType {
    if (tradeType == TradeType.SPOT || tradeType == TradeType.FUTURES)
      return tradeType;

    throw { error: `[${context}] ${this.exchange} ${tradeType} is not supported.` };
  }

  private getClient(context: string, tradeType: TradeType): CcxtClient {
    const marketType = this.toMarketType(context, tradeType);
    const client = marketType == TradeType.SPOT ? this.spotClient : this.futuresClient;
    if (!client)
      throw { error: `[${context}] ${this.exchange} has no ${tradeType} market.` };

    return client;
  }

  private findMarket(tradeType: TradeType, symbol: string): CcxtMarket {
    const marketType = this.getMarketType(tradeType);

    return this.markets[marketType]?.get(this.normalizeSymbol(tradeType, symbol));
  }

  private getMarket(context: string, tradeType: TradeType, symbol: string): CcxtMarket {
    const market = this.findMarket(tradeType, symbol);
    if (!market)
      throw { error: `[${context}] ${this.exchange} ${tradeType} symbol does not exist. symbol=${symbol}` };

    return market;
  }

  protected normalizeSymbol(tradeType: TradeType, symbol: string): string {
    const marketType = this.getMarketType(tradeType);

    return this.liquiditySymbols[marketType]?.get(symbol) ?? symbol;
  }

  /** Liquidity symbol of a ccxt unified symbol. */
  private toLiquiditySymbol(marketType: MarketType, unifiedSymbol: string): string {
    return this.liquiditySymbols[marketType].get(unifiedSymbol) ?? unifiedSymbol;
  }

  /**
   * Request params that select a market in calls that carry no symbol. A ccxt class serving both
   * markets needs to be told which one is meant; a class serving one market does not.
   */
  protected getMarketParams(marketType: MarketType): any {
    if (this.spotId != this.futuresId)
      return {};

    return { type: marketType == TradeType.SPOT ? "spot" : "swap" };
  }

  // ---------------------------------------------------------------------------------------------
  // quote
  // ---------------------------------------------------------------------------------------------

  async mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean> {
    if (tradeType != TradeType.FUTURES && !this.isSpotMarket(tradeType))
      return false;

    const marketType = this.getMarketType(tradeType) as MarketType;
    const client = marketType == TradeType.SPOT ? this.spotClient : this.futuresClient;
    const market = this.findMarket(tradeType, symbol);
    if (!client || !market) {
      logger.error(`${this.exchange} ${marketType} symbol does not exsit. symbol = ${symbol}`);
      return false;
    }

    const liquiditySymbol = this.normalizeSymbol(tradeType, symbol);
    this.initQuoteSubscription(tradeType, liquiditySymbol);

    for (const timeframe of timeframes) {
      if (!this.claimSubscription(tradeType, liquiditySymbol, timeframe))
        continue;

      // fetch historic data
      try {
        this.getBarCache(tradeType)[this.getBarKey(liquiditySymbol, timeframe)] = await this.fetchBars(client, market, timeframe, this.candleLimit);
      } catch (error) {
        this.releaseSubscription(tradeType, liquiditySymbol, timeframe);
        throw error;
      }

      this.startBarStream(client, market, marketType, liquiditySymbol, timeframe);
    }

    if (this.claimSubscription(tradeType, liquiditySymbol, "tick"))
      this.startTickStream(client, market, marketType, liquiditySymbol);

    return true;
  }

  /** Repeats `step` until the service stops. A failing step is retried after a pause. */
  private runStream(name: string, step: () => Promise<void>) {
    (async () => {
      while (this.running) {
        try {
          await step();
        } catch (error) {
          if (!this.running)
            break;

          logger.warn(`[${name}] ${this.exchange} stream error. retrying in ${STREAM_RETRY_DELAY}ms. ${error}`);
          await delay(STREAM_RETRY_DELAY);
        }
      }
    })();
  }

  private startBarStream(client: CcxtClient, market: CcxtMarket, marketType: MarketType, liquiditySymbol: string, timeframe: Timeframe) {
    const name = `bars ${marketType} ${liquiditySymbol} ${timeframe}`;
    const interval = CCXT_TIMEFRAMES[timeframe];

    // only bars at or after the newest cached one are applied: an older bar would overwrite it
    const applyBars = (bars: Bar[]) => {
      const cached = this.getBarCache(marketType)[this.getBarKey(liquiditySymbol, timeframe)] || [];
      const lastTimestamp = cached.length > 0 ? cached[cached.length - 1].timestamp : 0;

      for (const bar of bars) {
        if (bar.timestamp >= lastTimestamp)
          this.updateBar(marketType, liquiditySymbol, timeframe, bar);
      }
    };

    const watch = client.has["watchOHLCV"] && this.hasTimeframe(client, market, interval)
      ? async () => applyBars(this.convertCandles((await client.watchOHLCV(market.symbol, interval)).slice(-BAR_POLL_COUNT), market))
      : null;

    this.runQuoteStream(name, watch, async () => {
      await delay(BAR_POLL_INTERVAL);
      if (this.running)
        applyBars(await this.fetchBars(client, market, timeframe, BAR_POLL_COUNT));
    });
  }

  /**
   * Feeds a quote stream from its websocket channel, or by polling when the exchange has no such
   * channel, does not support it for this stream or keeps failing on it.
   */
  private runQuoteStream(name: string, watch: () => Promise<void>, poll: () => Promise<void>) {
    var failures = 0;

    this.runStream(name, async () => {
      if (!watch)
        return await poll();

      try {
        await watch();
        failures = 0;
      } catch (error) {
        if (!this.running)
          throw error;

        if (error instanceof ccxt.NotSupported || ++failures >= STREAM_MAX_FAILURES) {
          logger.warn(`[${name}] ${this.exchange} websocket stream is not available, polling instead. ${error}`);
          watch = null;
          return;
        }

        throw error;
      }
    });
  }

  private startTickStream(client: CcxtClient, market: CcxtMarket, marketType: MarketType, liquiditySymbol: string) {
    const name = `ticks ${marketType} ${liquiditySymbol}`;
    var lastTickTime = 0;

    const watch = !client.has["watchOrderBook"] ? null : async () => {
      const orderBook = await client.watchOrderBook(market.symbol);
      const now = Date.now();
      if (now - lastTickTime < TICK_MIN_INTERVAL)
        return;

      lastTickTime = now;
      this.addTick(marketType, liquiditySymbol, this.convertOrderBookToTick(orderBook, market));
    };

    this.runQuoteStream(name, watch, async () => {
      await delay(TICK_POLL_INTERVAL);
      if (this.running)
        this.addTick(marketType, liquiditySymbol, this.convertOrderBookToTick(await client.fetchOrderBook(market.symbol), market));
    });
  }

  private convertOrderBookToTick(orderBook: any, market: CcxtMarket): Tick {
    const contractSize = this.getContractSize(market);
    const asks = orderBook.asks || [];
    const bids = orderBook.bids || [];
    const price = (levels: any[][], index: number) => index < levels.length ? toNumber(levels[index][0]) : 0;
    const volume = (levels: any[][], index: number) => index < levels.length ? toNumber(levels[index][1]) * contractSize : 0;

    return {
      askPrice1: price(asks, 0),
      askPrice2: price(asks, 1),
      askPrice3: price(asks, 2),
      bidPrice1: price(bids, 0),
      bidPrice2: price(bids, 1),
      bidPrice3: price(bids, 2),
      askVolume1: volume(asks, 0),
      askVolume2: volume(asks, 1),
      askVolume3: volume(asks, 2),
      bidVolume1: volume(bids, 0),
      bidVolume2: volume(bids, 1),
      bidVolume3: volume(bids, 2),
      timestamp: orderBook.timestamp || Date.now(),
    };
  }

  async mtsGetAllPrices(tradeType: TradeType): Promise<{ [symbol: string]: any }> {
    const isFutures = tradeType == TradeType.FUTURES;
    if (!isFutures && !this.isSpotMarket(tradeType))
      return undefined;

    const marketType = isFutures ? TradeType.FUTURES : TradeType.SPOT;
    const client = this.getClient("mtsGetAllPrices", marketType);
    const tickers = await client.fetchTickers(undefined, this.getMarketParams(marketType));
    const prices = {};

    for (const [symbol, market] of this.markets[marketType]) {
      const price = this.getTickerPrice(tickers[market.symbol]);
      if (price > 0)
        prices[symbol] = price;
    }

    return prices;
  }

  private getTickerPrice(ticker: any): number {
    if (!ticker)
      return 0;

    const last = toNumber(ticker.last ?? ticker.close);
    if (last > 0)
      return last;

    const bid = toNumber(ticker.bid);
    const ask = toNumber(ticker.ask);
    if (bid > 0 && ask > 0)
      return (bid + ask) / 2;

    return toNumber(ticker.markPrice ?? ticker.indexPrice);
  }

  private async getLastPrice(client: CcxtClient, market: CcxtMarket): Promise<number> {
    const price = this.getTickerPrice(await client.fetchTicker(market.symbol));
    if (!(price > 0))
      throw { error: `[getLastPrice] ${this.exchange} no price for ${market.symbol}.` };

    return price;
  }

  async mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]> {
    try {
      const client = this.getClient("mtsGetBarsWithoutSubscription", this.getMarketType(tradeType));
      const market = this.getMarket("mtsGetBarsWithoutSubscription", tradeType, symbol);

      return await this.fetchBars(client, market, timeframe, this.candleLimit);
    } catch (e: any) {
      const message = `[mtsGetBarsWithoutSubscription] ${this.exchange} error=${e?.error ?? e}`;
      logger.error(`[mtsGetBarsWithoutSubscription] ${this.exchange} error`, e);
      throw { error: message };
    }
  }

  /**
   * Latest `count` bars, oldest first. A timeframe the exchange does not serve is built from the
   * largest served one that divides it, which yields fewer bars from the same request size.
   */
  private async fetchBars(client: CcxtClient, market: CcxtMarket, timeframe: Timeframe, count: number): Promise<Bar[]> {
    const interval = CCXT_TIMEFRAMES[timeframe];
    if (!interval)
      throw { error: `[fetchBars] ${this.exchange} unsupported timeframe. ${timeframe}` };

    if (this.hasTimeframe(client, market, interval))
      return await this.fetchCandles(client, market, interval, timeframe, count);

    const source = Object.keys(client.timeframes || {})
      .filter(name => this.hasTimeframe(client, market, name))
      .map(name => ({ name, seconds: client.parseTimeframe(name) as number }))
      .filter(candidate => candidate.seconds < timeframe && timeframe % candidate.seconds == 0)
      .sort((a, b) => b.seconds - a.seconds)[0];
    if (!source)
      throw { error: `[fetchBars] ${this.exchange} unsupported timeframe. ${timeframe}` };

    const ratio = timeframe / source.seconds;
    const sourceCount = Math.min(count * ratio, this.candleLimit);
    const bars = await this.fetchCandles(client, market, source.name, source.seconds, sourceCount);

    return this.aggregateBars(bars, timeframe);
  }

  private hasTimeframe(client: CcxtClient, market: CcxtMarket, interval: string): boolean {
    return client.timeframes?.[interval] != null && this.isTimeframeServed(market, interval);
  }

  private async fetchCandles(client: CcxtClient, market: CcxtMarket, interval: string, timeframeSeconds: number, count: number): Promise<Bar[]> {
    const request = this.getCandleRequest(market, timeframeSeconds, count);

    return this.convertCandles(await client.fetchOHLCV(market.symbol, interval, request.since, request.limit), market);
  }

  private convertCandles(candles: any[][], market: CcxtMarket): Bar[] {
    const contractSize = this.getContractSize(market);

    // bar volume is base-asset volume
    return (candles || [])
      .filter(candle => candle && candle[0] != null)
      .map(candle => ({
        timestamp: candle[0],
        open: toNumber(candle[1]),
        high: toNumber(candle[2]),
        low: toNumber(candle[3]),
        close: toNumber(candle[4]),
        volume: cleanNumber(toNumber(candle[5]) * contractSize),
      }))
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  private aggregateBars(bars: Bar[], timeframe: Timeframe): Bar[] {
    const period = timeframe * 1000;
    const aggregated: Bar[] = [];

    for (const bar of bars) {
      const timestamp = bar.timestamp - bar.timestamp % period;
      const last = aggregated[aggregated.length - 1];

      if (!last || last.timestamp != timestamp) {
        aggregated.push({ ...bar, timestamp });
        continue;
      }

      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
      last.volume = cleanNumber(last.volume + bar.volume);
    }

    return aggregated;
  }

  async mtsGetOrderBook(tradeType: TradeType, symbol: string) {
    const client = this.getClient("mtsGetOrderBook", this.getMarketType(tradeType));
    const market = this.getMarket("mtsGetOrderBook", tradeType, symbol);
    const contractSize = this.getContractSize(market);
    const orderBook = await client.fetchOrderBook(market.symbol);
    const convertLevels = (levels: any[][]) => (levels || []).map(level => ({ price: `${level[0]}`, quantity: `${cleanNumber(toNumber(level[1]) * contractSize)}` }));

    return {
      lastUpdateId: orderBook.nonce ?? orderBook.timestamp,
      asks: convertLevels(orderBook.asks),
      bids: convertLevels(orderBook.bids),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // account
  // ---------------------------------------------------------------------------------------------

  async mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string) {
    try {
      const client = this.getClient("mtsGetAccountInfo", tradeType);
      const balance = (await client.fetchBalance(this.getMarketParams(tradeType as MarketType)))[asset];
      const free = toNumber(balance?.free);
      const used = toNumber(balance?.used);
      const total = toNumber(balance?.total, free + used);

      if (tradeType == TradeType.SPOT) {
        const account: LiquiditySpotAccount = { asset, free, locked: used, enabled: true };
        return account;
      }

      // unrealized profit is reported by mtsGetAccountDetails, which also reads the positions
      const account: LiquidityFuturesAccount = {
        asset,
        balance: total,
        crossWalletBalance: total,
        crossUnPnl: 0,
        availableBalance: free,
        maxWithdrawAmount: free,
        enabled: true,
      };

      return account;
    } catch (error) {
      logger.error(`[mtsGetAccountInfo] error. ${this.exchange} ${tradeType} ${asset} `, error);
      throw error;
    }
  }

  /**
   * Futures account summary in the settle asset, put together from the balance and the open positions.
   * Exchanges differ in whether the balance total already includes unrealized profit.
   */
  async mtsGetAccountDetails(tradeType: TradeType, symbols: string) {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      const client = this.getClient("mtsGetAccountDetails", tradeType);
      const params = this.getMarketParams(TradeType.FUTURES);
      const balance = (await client.fetchBalance(params))[this.settleAsset];
      const positions: any[] = client.has["fetchPositions"] ? await client.fetchPositions(undefined, params) : [];

      const free = toNumber(balance?.free);
      const used = toNumber(balance?.used);
      const wallet = toNumber(balance?.total, free + used);
      var unrealizedProfit = 0;
      var initialMargin = 0;
      var maintMargin = 0;

      for (const position of positions) {
        if (!toNumber(position.contracts))
          continue;

        unrealizedProfit += toNumber(position.unrealizedPnl);
        initialMargin += toNumber(position.initialMargin ?? position.collateral);
        maintMargin += toNumber(position.maintenanceMargin);
      }

      const details: LiquidityFuturesAccountDetails = {
        totalInitialMargin: Math.max(used, initialMargin),
        totalMaintMargin: maintMargin,
        totalWalletBalance: wallet,
        totalUnrealizedProfit: unrealizedProfit,
        totalMarginBalance: wallet + unrealizedProfit,
        totalPositionInitialMargin: initialMargin,
        totalOpenOrderInitialMargin: Math.max(used - initialMargin, 0),
        totalCrossWalletBalance: wallet,
        totalCrossUnPnl: unrealizedProfit,
        availableBalance: free,
        maxWithdrawAmount: free,
      };

      return details;
    } catch (error) {
      logger.error(`[mtsGetAccountDetails] error. ${this.exchange} `, error);
      throw error;
    }
  }

  /** Leverage brackets of a symbol in the binance bracket shape. */
  async mtsGetFuturesLeverage(symbol: string) {
    try {
      const client = this.getClient("mtsGetFuturesLeverage", TradeType.FUTURES);
      const market = this.getMarket("mtsGetFuturesLeverage", TradeType.FUTURES, symbol);
      var tiers: any[] = [];

      try {
        if (client.has["fetchMarketLeverageTiers"])
          tiers = await client.fetchMarketLeverageTiers(market.symbol) || [];
        else if (client.has["fetchLeverageTiers"])
          tiers = (await client.fetchLeverageTiers([market.symbol]))[market.symbol] || [];
      } catch (error) {
        // some ccxt classes announce leverage tiers they do not implement; the market limit is used then
        if (!(error instanceof ccxt.NotSupported))
          throw error;
      }

      if (tiers.length > 0) {
        return tiers.map((tier, index) => ({
          bracket: tier.tier ?? index + 1,
          initialLeverage: toNumber(tier.maxLeverage),
          notionalCap: toNumber(tier.maxNotional),
          notionalFloor: toNumber(tier.minNotional),
          maintMarginRatio: toNumber(tier.maintenanceMarginRate),
          cum: 0,
        }));
      }

      const maxLeverage = toNumber(market.limits?.leverage?.max);
      if (!(maxLeverage > 0))
        throw { error: `[mtsGetFuturesLeverage] ${this.exchange} does not report leverage brackets.` };

      return [{ bracket: 1, initialLeverage: maxLeverage, notionalCap: 0, notionalFloor: 0, maintMarginRatio: 0, cum: 0 }];
    } catch (error) {
      logger.error(`[mtsGetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async mtsSetFuturesLeverage(symbol: string, leverage: number) {
    try {
      const client = this.getClient("mtsSetFuturesLeverage", TradeType.FUTURES);
      const market = this.getMarket("mtsSetFuturesLeverage", TradeType.FUTURES, symbol);
      if (!client.has["setLeverage"])
        throw { error: `[mtsSetFuturesLeverage] ${this.exchange} does not support setting leverage.` };

      const liquiditySymbol = this.normalizeSymbol(TradeType.FUTURES, symbol);

      try {
        const response = await client.setLeverage(toNumber(leverage), market.symbol, this.getLeverageParams(market));

        return { symbol: liquiditySymbol, leverage: toNumber(leverage), info: response };
      } catch (error) {
        if (!this.isLeverageUnchangedError(error))
          throw error;

        return { symbol: liquiditySymbol, leverage: toNumber(leverage) };
      }
    } catch (error) {
      logger.error(`[mtsSetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  /**
   * Moves funds between accounts of the exchange. `type` is "<FROM>_<TO>" with the accounts
   * MAIN / SPOT, UMFUTURE / FUTURES, FUNDING and MARGIN, e.g. the binance name "MAIN_UMFUTURE".
   */
  async mtsTransfer(type: string, asset: string, amount: string) {
    try {
      const [from, to] = `${type}`.toUpperCase().split("_").map(name => TRANSFER_ACCOUNTS[name]);
      if (!from || !to || from == to)
        throw { error: `[mtsTransfer] ${this.exchange} unsupported transfer type. ${type}` };

      const client = this.spotClient?.has["transfer"] ? this.spotClient : this.futuresClient;
      if (!client?.has["transfer"])
        throw { error: `[mtsTransfer] ${this.exchange} transfers are not supported.` };

      return await client.transfer(asset, toNumber(amount), from, to);
    } catch (error) {
      logger.error(`[mtsTransfer] error. ${this.exchange} ${type} ${asset} ${amount}`, error);
      throw error;
    }
  }

  async mtsWithdraw(coin: string, network: string, address: string, amount: number) {
    try {
      const client = this.spotClient?.has["withdraw"] ? this.spotClient : this.futuresClient;
      if (!client?.has["withdraw"])
        throw { error: `[mtsWithdraw] ${this.exchange} withdrawals are not supported.` };

      return await client.withdraw(coin, toNumber(amount), address, undefined, network ? { network } : {});
    } catch (error) {
      logger.error(`[mtsWithdraw] error. ${this.exchange} ${coin} ${address} ${amount}`, error);
      throw error;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // order
  // ---------------------------------------------------------------------------------------------

  async mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number) {
    try {
      const order = await this.submitOrder(tradeType, symbol, orderSide, orderType, toNumber(price), toNumber(quantity), toNumber(amount), false);

      logger.info(`[mtsExecuteOrder] response ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${orderType} ${price} ${quantity}`, order);

      return order;
    } catch (error) {
      logger.error(`[mtsExecuteOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${orderType} ${price} ${quantity} ${amount}`, error);
      throw error;
    }
  }

  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0) {
    if (tradeType != TradeType.FUTURES)
      throw { error: `[mtsCloseOrder] ${this.exchange} ${tradeType} is not supported.` };

    try {
      const liquiditySymbol = this.normalizeSymbol(tradeType, symbol);
      const position = await this.getPositionToClose(tradeType, liquiditySymbol, orderSide);
      const quantity = size > 0 ? Math.min(size, position.size) : position.size;

      // reduce-only orders only shrink the position, so they need no free margin
      return await this.submitOrder(tradeType, liquiditySymbol, orderSide, LiquidityOrderType.MARKET, 0, quantity, 0, true);
    } catch (error) {
      logger.error(`[mtsCloseOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${size}`, error);
      throw error;
    }
  }

  /**
   * Places an order. `quantity` is in base units; without it `amount` (quote units) sizes the order.
   * STOP / TAKE_PROFIT are trigger-limit orders at `price`. STOP_MARKET / TAKE_PROFIT_MARKET close a
   * position at market once `price` trades, and TRAILING_STOP_MARKET trails by `quantity` percent
   * from `price`, as on binance; these three are reduce-only and cover the whole position.
   */
  private async submitOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType,
                            price: number, quantity: number, amount: number, reduceOnly: boolean): Promise<LiquidityFuturesOrder> {
    const client = this.getClient("mtsExecuteOrder", tradeType);
    const market = this.getMarket("mtsExecuteOrder", tradeType, symbol);
    const liquiditySymbol = this.normalizeSymbol(tradeType, symbol);
    const isFutures = tradeType == TradeType.FUTURES;
    const side = orderSide == LiquidityOrderSide.BUY ? "buy" : "sell";
    const params = { ...this.getOrderParams(market) };
    const isTrailing = orderType == LiquidityOrderType.TRAILING_STOP_MARKET;
    const isClosing = isFutures && CLOSING_ORDER_TYPES.includes(orderType);
    var type = "market";
    var orderPrice: number = undefined;

    if (orderSide != LiquidityOrderSide.BUY && orderSide != LiquidityOrderSide.SELL)
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderSide} is not an order side.` };

    switch (orderType) {
      case LiquidityOrderType.MARKET:
        break;
      case LiquidityOrderType.LIMIT:
        type = "limit";
        orderPrice = price;
        break;
      case LiquidityOrderType.STOP:
      case LiquidityOrderType.TAKE_PROFIT:
        type = "limit";
        orderPrice = price;
        params[orderType == LiquidityOrderType.STOP ? "stopLossPrice" : "takeProfitPrice"] = price;
        break;
      case LiquidityOrderType.STOP_MARKET:
      case LiquidityOrderType.TAKE_PROFIT_MARKET:
        params[orderType == LiquidityOrderType.STOP_MARKET ? "stopLossPrice" : "takeProfitPrice"] = price;
        break;
      case LiquidityOrderType.TRAILING_STOP_MARKET:
        params["trailingPercent"] = quantity;
        if (price > 0)
          params["trailingTriggerPrice"] = price;
        break;
      default:
        throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderType} is not supported.` };
    }

    if (type == "limit" && !(price > 0))
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderType} needs a price.` };

    if (TRIGGER_ORDER_TYPES.includes(orderType) && !client.has["createStopLossOrder"] && !client.has["createTriggerOrder"] && !client.has["createStopOrder"])
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderType} is not supported.` };

    if (isTrailing && !client.has["createTrailingPercentOrder"])
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderType} is not supported.` };

    if (reduceOnly || isClosing)
      params["reduceOnly"] = true;

    // size in base units
    var baseQuantity = isTrailing ? 0 : quantity;
    if (!(baseQuantity > 0) && isClosing)
      baseQuantity = (await this.getPositionToClose(tradeType, liquiditySymbol, orderSide)).size;

    if (!(baseQuantity > 0) && amount > 0)
      baseQuantity = amount / (orderPrice > 0 ? orderPrice : await this.getLastPrice(client, market));

    if (!(baseQuantity > 0))
      throw { error: `[mtsExecuteOrder] ${this.exchange} order quantity is required.` };

    // exchanges that size spot market buys in quote units have ccxt derive the cost from a price
    if (market.spot && type == "market" && side == "buy" && client.options?.["createMarketBuyOrderRequiresPrice"])
      orderPrice = await this.getLastPrice(client, market);

    const orderAmount = cleanNumber(baseQuantity / this.getContractSize(market));
    const response = await client.createOrder(market.symbol, type, side, orderAmount, orderPrice, params);

    return this.convertOrder(response, market, liquiditySymbol, { orderType, orderSide, quantity: baseQuantity, stopPrice: TRIGGER_ORDER_TYPES.includes(orderType) ? price : 0 });
  }

  private convertOrder(order: any, market: CcxtMarket, liquiditySymbol: string,
                       request?: { orderType: LiquidityOrderType, orderSide: LiquidityOrderSide, quantity: number, stopPrice: number }): LiquidityFuturesOrder {
    const contractSize = this.getContractSize(market);
    const filledSize = toNumber(order.filled) * contractSize;
    const originalSize = order.amount != null ? toNumber(order.amount) * contractSize : request?.quantity ?? 0;
    const stopPrice = toNumber(order.triggerPrice ?? order.stopLossPrice ?? order.takeProfitPrice ?? order.stopPrice ?? request?.stopPrice);

    // exchanges that only acknowledge an order report no status; the order is then live
    var status = ORDER_STATUSES[order.status] ?? LiquidityOrderStatus.NEW;
    if (status == LiquidityOrderStatus.NEW && filledSize > 0)
      status = LiquidityOrderStatus.PARTIALLY_FILLED;

    var type = request?.orderType ?? LiquidityOrderType.NONE;
    if (!request && order.type) {
      const isMarket = order.type == "market";

      if (toNumber(order.takeProfitPrice) > 0)
        type = isMarket ? LiquidityOrderType.TAKE_PROFIT_MARKET : LiquidityOrderType.TAKE_PROFIT;
      else if (stopPrice > 0)
        type = isMarket ? LiquidityOrderType.STOP_MARKET : LiquidityOrderType.STOP;
      else
        type = isMarket ? LiquidityOrderType.MARKET : LiquidityOrderType.LIMIT;
    }

    var side = request?.orderSide;
    if (order.side)
      side = order.side == "buy" ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;

    return {
      orderId: `${order.id ?? ""}`,
      symbol: liquiditySymbol,
      status,
      type,
      clientOrderId: order.clientOrderId ?? "",
      price: toNumber(order.average) || toNumber(order.price),
      stopPrice,
      originalSize: cleanNumber(originalSize),
      filledSize: cleanNumber(filledSize),
      side,
      updateTime: order.lastUpdateTimestamp ?? order.lastTradeTimestamp ?? order.timestamp ?? Date.now(),
    };
  }

  private convertOrders(marketType: MarketType, client: CcxtClient, orders: any[]): LiquidityFuturesOrder[] {
    return (orders || []).map(order => {
      const liquiditySymbol = this.toLiquiditySymbol(marketType, order.symbol);
      const market = this.markets[marketType].get(liquiditySymbol) ?? client.markets?.[order.symbol];

      return this.convertOrder(order, market, liquiditySymbol);
    });
  }

  async mtsGetPositions(tradeType: TradeType, symbol: string): Promise<LiquidityPosition[]> {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      const client = this.getClient("mtsGetPositions", tradeType);
      if (!client.has["fetchPositions"])
        throw { error: `[mtsGetPositions] ${this.exchange} positions are not supported.` };

      // callers also pass several symbols at once; those are filtered by the caller
      const market = symbol ? this.findMarket(tradeType, symbol) : null;
      const positions: any[] = await client.fetchPositions(market ? [market.symbol] : undefined, this.getMarketParams(TradeType.FUTURES));

      return positions.map(position => this.convertPosition(client, position)).filter(position => position != null);
    } catch (error) {
      logger.error(`[mtsGetPositions] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  private convertPosition(client: CcxtClient, position: any): LiquidityPosition {
    const contracts = toNumber(position.contracts);
    if (!contracts)
      return null;

    const liquiditySymbol = this.toLiquiditySymbol(TradeType.FUTURES, position.symbol);
    const market = this.markets[TradeType.FUTURES].get(liquiditySymbol) ?? client.markets?.[position.symbol];
    const contractSize = toNumber(position.contractSize) || this.getContractSize(market);
    const size = cleanNumber(Math.abs(contracts) * contractSize);
    const entryPrice = toNumber(position.entryPrice);
    const marketPrice = toNumber(position.markPrice ?? position.lastPrice, entryPrice);
    const isShort = position.side ? position.side == "short" : contracts < 0;

    return {
      symbol: liquiditySymbol,
      size,
      amount: Math.abs(toNumber(position.notional, size * marketPrice)),
      side: isShort ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY,
      entryPrice,
      marketPrice,
      liquidationPrice: toNumber(position.liquidationPrice),
      unRealizedProfit: toNumber(position.unrealizedPnl),
      maxNotionalValue: 0,
      leverage: toNumber(position.leverage),
      updateTime: position.lastUpdateTimestamp ?? position.timestamp ?? Date.now(),
    };
  }

  async mtsGetOpenOrders(tradeType: TradeType, symbol: string) {
    try {
      const client = this.getClient("mtsGetOpenOrders", tradeType);
      const marketType = tradeType as MarketType;
      const market = symbol ? this.getMarket("mtsGetOpenOrders", tradeType, symbol) : null;
      const params = market ? {} : this.getMarketParams(marketType);
      const orders: any[] = await client.fetchOpenOrders(market?.symbol, undefined, undefined, params);

      if (this.separateTriggerOrders)
        orders.push(...await client.fetchOpenOrders(market?.symbol, undefined, undefined, { ...params, trigger: true }));

      return this.convertOrders(marketType, client, orders);
    } catch (error) {
      logger.error(`[mtsGetOpenOrders] error. ${this.exchange} ${tradeType} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string) {
    try {
      const client = this.getClient("mtsGetOrderById", tradeType);
      const market = this.getMarket("mtsGetOrderById", tradeType, symbol);
      const liquiditySymbol = this.normalizeSymbol(tradeType, symbol);
      var order;

      if (client.has["fetchOrder"]) {
        order = await client.fetchOrder(`${orderId}`, market.symbol);
      } else {
        // exchanges without an order lookup: search the open orders, then the closed ones
        const findOrder = (orders: any[]) => (orders || []).find(o => `${o.id}` == `${orderId}`);

        order = findOrder(await client.fetchOpenOrders(market.symbol));
        if (!order && client.has["fetchClosedOrders"])
          order = findOrder(await client.fetchClosedOrders(market.symbol));
      }

      if (!order)
        throw { error: `[mtsGetOrderById] ${this.exchange} order not found. ${symbol} ${orderId}` };

      return this.convertOrder(order, market, liquiditySymbol);
    } catch (error) {
      logger.error(`[mtsGetOrderById] error. ${this.exchange} ${symbol} ${orderId} `, error);
      throw error;
    }
  }

  async mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo: boolean = false) {
    try {
      const client = this.getClient("mtsCancelOrder", tradeType);
      const market = this.getMarket("mtsCancelOrder", tradeType, symbol);
      const response = await client.cancelOrder(`${orderId}`, market.symbol, isAlgo ? { trigger: true } : {});

      logger.info(`[mtsCancelOrder] response ${this.exchange} ${tradeType} ${symbol} ${orderId} ${isAlgo} `, response?.info ?? response);

      return response?.info ?? response;
    } catch (error) {
      logger.error(`[mtsCancelOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderId} ${isAlgo} `, error);
      throw error;
    }
  }

  async mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo: boolean = false) {
    try {
      const client = this.getClient("mtsCancelAllOrders", tradeType);
      const market = this.getMarket("mtsCancelAllOrders", tradeType, symbol);
      const params = isAlgo ? { trigger: true } : {};
      var response;

      if (client.has["cancelAllOrders"]) {
        response = await client.cancelAllOrders(market.symbol, params);
      } else {
        response = [];
        for (const order of await client.fetchOpenOrders(market.symbol, undefined, undefined, params))
          response.push(await client.cancelOrder(order.id, market.symbol, params));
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
      const client = this.getClient("mtsGetFuturesUserTrades", TradeType.FUTURES);
      const market = symbol ? this.getMarket("mtsGetFuturesUserTrades", TradeType.FUTURES, symbol) : null;
      const params = market ? {} : this.getMarketParams(TradeType.FUTURES);
      const trades: any[] = await client.fetchMyTrades(market?.symbol, undefined, toNumber(limit) || undefined, params);

      return trades.map(trade => this.convertTrade(client, trade));
    } catch (error) {
      logger.error(`[mtsGetFuturesUserTrades] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  private convertTrade(client: CcxtClient, trade: any): LiquidityFuturesTrade {
    const liquiditySymbol = this.toLiquiditySymbol(TradeType.FUTURES, trade.symbol);
    const market = this.markets[TradeType.FUTURES].get(liquiditySymbol) ?? client.markets?.[trade.symbol];
    const price = toNumber(trade.price);
    const size = cleanNumber(toNumber(trade.amount) * this.getContractSize(market));
    const profitField = TRADE_PROFIT_FIELDS.find(field => trade.info?.[field] != null);

    return {
      id: `${trade.id ?? ""}`,
      orderId: `${trade.order ?? ""}`,
      symbol: liquiditySymbol,
      side: trade.side == "buy" ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
      price,
      size,
      quoteSize: toNumber(trade.cost, price * size),
      profit: profitField ? toNumber(trade.info[profitField]) : 0,
      commission: toNumber(trade.fee?.cost),
      time: trade.timestamp,
    };
  }

  /**
   * Net futures PNL in the settle asset over the binance periods, from the last 365 days.
   *
   * The source is the exchange's closed position history (realized profit of each closed position)
   * or, where ccxt has none, the account ledger without transfers, deposits and withdrawals.
   * Exchanges keep and page this history differently, so long periods hold whatever the exchange
   * still returns, and a position history may leave out funding fees.
   */
  async mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl> {
    try {
      const client = this.getClient("mtsGetFuturesPnl", TradeType.FUTURES);
      const params = this.getMarketParams(TradeType.FUTURES);
      const now = Date.now();
      const startOfToday = new Date(now);
      startOfToday.setUTCHours(0, 0, 0, 0);

      const daysAgo = (days: number) => startOfToday.getTime() - days * DAY_IN_MILLISECONDS;
      const periodStarts = {
        today: startOfToday.getTime(),
        recent7Days: daysAgo(6),
        recent30Days: daysAgo(29),
        recent60Days: daysAgo(59),
        recent90Days: daysAgo(89),
        recent180Days: daysAgo(179),
        recent365Days: daysAgo(364),
      };

      const pnl: LiquidityFuturesPnl = {
        today: 0,
        recent7Days: 0,
        recent30Days: 0,
        recent60Days: 0,
        recent90Days: 0,
        recent180Days: 0,
        recent365Days: 0,
        allTime: 0,
      };

      const addPnl = (time: number, amount: number) => {
        if (!Number.isFinite(amount))
          return;

        pnl.allTime += amount;

        for (const period of Object.keys(periodStarts)) {
          if (time >= periodStarts[period])
            pnl[period] += amount;
        }
      };

      const historyStart = daysAgo(PNL_HISTORY_DAYS - 1);

      if (client.has["fetchPositionsHistory"]) {
        await this.walkHistory(historyStart, now,
          since => client.fetchPositionsHistory(undefined, since, PNL_PAGE_SIZE, params),
          position => position.lastUpdateTimestamp ?? position.timestamp,
          (position, time) => addPnl(time, toNumber(position.realizedPnl)));
      } else if (client.has["fetchLedger"]) {
        await this.walkHistory(historyStart, now,
          since => client.fetchLedger(this.settleAsset, since, PNL_PAGE_SIZE, params),
          entry => entry.timestamp,
          (entry, time) => {
            if (entry.currency != this.settleAsset || NON_PNL_LEDGER_TYPES.includes(entry.type))
              return;

            addPnl(time, entry.direction == "out" ? -Math.abs(toNumber(entry.amount)) : toNumber(entry.amount));
          });
      } else {
        throw { error: `[mtsGetFuturesPnl] ${this.exchange} does not report futures pnl history.` };
      }

      return pnl;
    } catch (error) {
      logger.error(`[mtsGetFuturesPnl] error. ${this.exchange}`, error);
      throw error;
    }
  }

  /**
   * Reads a history endpoint from `start` forward. Each record is handled once; an empty page moves
   * the search window on, since several exchanges only search a limited span after `since`.
   */
  private async walkHistory(start: number, end: number, fetchPage: (since: number) => Promise<any[]>,
                            getTime: (record: any) => number, handle: (record: any, time: number) => void) {
    const seen = new Set<string>();
    var since = start;

    for (var request = 0; request < PNL_MAX_REQUESTS && since <= end; request++) {
      const page = await fetchPage(since);
      var latest = 0;

      for (const record of page || []) {
        const time = toNumber(getTime(record));
        const key = `${record.id ?? ""}|${time}|${record.symbol ?? ""}|${record.amount ?? record.realizedPnl ?? ""}`;
        if (time < since || seen.has(key))
          continue;

        seen.add(key);
        latest = Math.max(latest, time);
        handle(record, time);
      }

      since = latest > 0 ? latest + 1 : since + PNL_WINDOW;
    }
  }
}
