import axios from "axios";
import { createHash, createHmac } from "crypto";
import { privateKeyToAccount } from "viem/accounts";

import { logger } from "../../monitor/logger";
import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType, Timeframe, TradeType } from "../../models/enums";
import { LiquidityFuturesAccount, LiquidityFuturesAccountDetails } from "../../models/account";
import { LiquidityFuturesOrder, LiquidityFuturesPnl, LiquidityFuturesTrade, LiquidityPosition } from "../../models/trade";
import { Bar, LiquiditySymbol, Tick } from "../../models/public";
import { LiquidityTradeBase } from "./liquidity-trade-base";

const BASE_URL = "https://edgex-prod-v2.edgex.exchange";
const REQUEST_TIMEOUT = 30 * 1000;
const UPDATE_SYMBOL_INFO_INTERVAL = 1000 * 60 * 60 * 2; // 2 hours
const HISTORY_CANDLE_COUNT = 500;
// candles one request returns at most
const KLINE_PAGE_SIZE = 200;
const BAR_POLL_INTERVAL = 5000;
const BAR_POLL_COUNT = 3;
const TICK_POLL_INTERVAL = 1000;
// the depth endpoint serves 15 or 200 levels
const TICK_DEPTH_LEVEL = 15;
const ORDER_BOOK_DEPTH_LEVEL = 200;
const PRICE_CHUNK_SIZE = 50;
const ORDER_PAGE_SIZE = 200;
const HISTORY_PAGE_SIZE = 100;
const PNL_MAX_PAGES = 200;
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const PNL_HISTORY_DAYS = 365;

// order signatures stay valid for 30 days; the order itself expires 8 days earlier, as in the edgeX sdk
const ORDER_SIGNATURE_WINDOW = 30 * DAY_IN_MILLISECONDS;
const ORDER_EXPIRE_OFFSET = 8 * DAY_IN_MILLISECONDS;
const DEFAULT_FEE_RATE = "0.001";
// a market buy is signed for up to this multiple of the oracle price, a market sell for one tick
const MARKET_BUY_PRICE_MULTIPLE = 10n;
const ZERO_HASH = `0x${"0".repeat(64)}` as `0x${string}`;

const ORDER_TYPES = {
  OrderBase: [
    { name: "nonce", type: "uint256" },
    { name: "signer", type: "address" },
    { name: "accountId", type: "uint64" },
    { name: "expirationTimestamp", type: "uint256" },
  ],
  LimitOrderParams: [
    { name: "base", type: "OrderBase" },
    { name: "amountSynthetic", type: "int256" },
    { name: "amountCollateral", type: "int256" },
    { name: "amountFee", type: "uint256" },
    { name: "assetIdSynthetic", type: "uint64" },
    { name: "assetIdCollateral", type: "uint64" },
    { name: "isBuyingSynthetic", type: "bool" },
    { name: "parentOrderHash", type: "bytes32" },
    { name: "subOrderIndex", type: "uint256" },
  ],
} as const;

const KLINE_TYPES: { [timeframe: number]: string } = {
  [Timeframe.M1]: "MINUTE_1",
  [Timeframe.M5]: "MINUTE_5",
  [Timeframe.M15]: "MINUTE_15",
  [Timeframe.M30]: "MINUTE_30",
  [Timeframe.H1]: "HOUR_1",
  [Timeframe.H2]: "HOUR_2",
  [Timeframe.H4]: "HOUR_4",
  [Timeframe.H6]: "HOUR_6",
  [Timeframe.H12]: "HOUR_12",
  [Timeframe.D1]: "DAY_1",
};

const EDGEX_ORDER_TYPES: { [type: string]: string } = {
  [LiquidityOrderType.MARKET]: "MARKET",
  [LiquidityOrderType.LIMIT]: "LIMIT",
  [LiquidityOrderType.STOP]: "STOP_LIMIT",
  [LiquidityOrderType.TAKE_PROFIT]: "TAKE_PROFIT_LIMIT",
  [LiquidityOrderType.STOP_MARKET]: "STOP_MARKET",
  [LiquidityOrderType.TAKE_PROFIT_MARKET]: "TAKE_PROFIT_MARKET",
};

const LIQUIDITY_ORDER_TYPES: { [type: string]: LiquidityOrderType } = {
  MARKET: LiquidityOrderType.MARKET,
  LIMIT: LiquidityOrderType.LIMIT,
  STOP_LIMIT: LiquidityOrderType.STOP,
  TAKE_PROFIT_LIMIT: LiquidityOrderType.TAKE_PROFIT,
  STOP_MARKET: LiquidityOrderType.STOP_MARKET,
  TAKE_PROFIT_MARKET: LiquidityOrderType.TAKE_PROFIT_MARKET,
};

const ORDER_STATUSES: { [status: string]: LiquidityOrderStatus } = {
  PENDING: LiquidityOrderStatus.NEW,
  OPEN: LiquidityOrderStatus.NEW,
  UNTRIGGERED: LiquidityOrderStatus.NEW,
  FILLED: LiquidityOrderStatus.FILLED,
  CANCELING: LiquidityOrderStatus.PENDING_CANCEL,
  CANCELED: LiquidityOrderStatus.CANCELED,
};

const MARKET_ORDER_TYPES = [LiquidityOrderType.MARKET, LiquidityOrderType.STOP_MARKET, LiquidityOrderType.TAKE_PROFIT_MARKET];
const TRIGGER_ORDER_TYPES = [LiquidityOrderType.STOP, LiquidityOrderType.TAKE_PROFIT, LiquidityOrderType.STOP_MARKET, LiquidityOrderType.TAKE_PROFIT_MARKET];

const toNumber = (value: any, fallback: number = 0): number => {
  const number = typeof value == "number" ? value : parseFloat(value);

  return Number.isFinite(number) ? number : fallback;
}

const countDecimals = (value: string): number => {
  const text = `${value ?? ""}`;
  const point = text.indexOf(".");

  return point < 0 ? 0 : text.replace(/0+$/, "").length - point - 1;
}

/** Decimal text as an integer scaled by 10^decimals; extra digits are cut off. */
const toScaled = (value: string, decimals: number): bigint => {
  const [whole, fraction = ""] = `${value}`.split(".");

  return BigInt(`${whole}${fraction.padEnd(decimals, "0").slice(0, decimals)}` || "0");
}

const fromScaled = (value: bigint, decimals: number): string => {
  if (decimals == 0)
    return value.toString();

  const text = value.toString().padStart(decimals + 1, "0");
  const fraction = text.slice(-decimals).replace(/0+$/, "");

  return fraction ? `${text.slice(0, -decimals)}.${fraction}` : text.slice(0, -decimals);
}

const ceilDivide = (value: bigint, divisor: bigint): bigint => (value + divisor - 1n) / divisor;

// edgeX gives resolutions as hex ("0xf4240") or decimal text
const parseResolution = (resolution: string): bigint => BigInt(`${resolution}`.trim());

/** The text edgeX signs for a request body: keys sorted, nested values joined the same way. */
const toSignText = (data: any): string => {
  if (data == null)
    return "";

  if (Array.isArray(data))
    return data.map(toSignText).join("&");

  if (typeof data == "object")
    return Object.keys(data).sort().map(key => `${key}=${toSignText(data[key])}`).join("&");

  return `${data}`;
}

/**
 * edgeX perpetuals (v2 api). Only FUTURES is supported; symbols are edgeX contract names ("BTCUSDC").
 *
 * Session options: apiKey, apiSecret, apiPass (the api key, secret and passphrase of the account),
 * accountId (edgeX account id) and privateKey (the trading key that signs orders).
 * Without them the service serves market data only.
 */
export class LiquidityEdgexTrade extends LiquidityTradeBase {
  exchange: ExchangeType = ExchangeType.EDGEX;

  private http = axios.create({ baseURL: BASE_URL, timeout: REQUEST_TIMEOUT });
  private contracts = new Map<string, any>();
  private contractNames = new Map<string, string>();
  private coins = new Map<string, any>();
  private global: any = {};
  private symbolIntervalId = null;
  private pollTimers = new Set<NodeJS.Timeout>();
  private running = false;

  // ---------------------------------------------------------------------------------------------
  // service
  // ---------------------------------------------------------------------------------------------

  async mtsStartService(): Promise<void> {
    if (this.initSuccess) {
      logger.warn(`${this.exchange} service is already started.`);
      return;
    }

    try {
      await this.updateSymbolInfo();

      // check the api key
      if (this.hasApiCredentials())
        await this.getAccountAsset();

      this.symbolIntervalId = setInterval(() => this.updateSymbolInfo().catch(error =>
        logger.error(`[updateSymbolInfo] error ${this.exchange}`, error)), UPDATE_SYMBOL_INFO_INTERVAL);

      this.running = true;
      this.initSuccess = true;

      logger.info(`init ${this.exchange} service success. futures=${this.futuresSymbols.length} symbols`);
    } catch (error: any) {
      logger.error(`[mtsStartService error] ${this.exchange}`, error);
      throw `${error?.error ?? error}`;
    }
  }

  async mtsStopService(): Promise<void> {
    this.deinitialize();
    this.running = false;
    this.initSuccess = false;

    clearInterval(this.symbolIntervalId);
    for (const timer of this.pollTimers)
      clearTimeout(timer);
    this.pollTimers.clear();
  }

  private async updateSymbolInfo() {
    const metadata = await this.publicGet("/api/v2/public/meta/getMetaData");
    const contracts = new Map<string, any>();
    const contractNames = new Map<string, string>();

    this.global = metadata.global || {};
    this.coins = new Map((metadata.coinList || []).map(coin => [coin.coinId, coin]));

    for (const contract of metadata.contractList || []) {
      contractNames.set(contract.contractId, contract.contractName);
      if (contract.enableTrade)
        contracts.set(contract.contractName, contract);
    }

    this.contracts = contracts;
    this.contractNames = contractNames;
    this.futuresSymbols = [...contracts.values()].map(contract => this.convertSymbolInfo(contract));
  }

  private convertSymbolInfo(contract: any): LiquiditySymbol {
    return {
      symbol: contract.contractName,
      baseAsset: this.coins.get(contract.baseCoinId)?.coinName ?? "",
      quoteAsset: this.coins.get(contract.quoteCoinId)?.coinName ?? "",
      pricePrecision: countDecimals(contract.tickSize),
      quantityPrecision: countDecimals(contract.stepSize),
      maxOrderQuantity: toNumber(contract.maxOrderSize),
      minOrderQuantity: toNumber(contract.minOrderSize),
      minQuoteAmount: 0,
    };
  }

  private get collateralAsset(): string {
    return this.coins.get(this.global.collateralCoinId)?.coinName ?? "USDC";
  }

  private assertFutures(context: string, tradeType: TradeType) {
    if (tradeType != TradeType.FUTURES)
      throw { error: `[${context}] ${this.exchange} ${tradeType} is not supported.` };
  }

  private getContract(context: string, symbol: string): any {
    const contract = this.contracts.get(symbol);
    if (!contract)
      throw { error: `[${context}] ${this.exchange} symbol does not exist. symbol=${symbol}` };

    return contract;
  }

  // ---------------------------------------------------------------------------------------------
  // requests
  // ---------------------------------------------------------------------------------------------

  private hasApiCredentials(): boolean {
    return !!(this.options.apiKey && this.options.apiSecret && this.options.apiPass && this.options.accountId);
  }

  private get accountId(): string {
    return `${this.options.accountId}`;
  }

  private unwrap(context: string, response: any) {
    if (response?.code != "SUCCESS")
      throw { error: `[${context}] ${this.exchange} ${response?.code} ${response?.msg ?? ""}`.trim() };

    return response.data;
  }

  private async send(path: string, config: any) {
    try {
      return this.unwrap(path, (await this.http.request({ url: path, ...config })).data);
    } catch (error: any) {
      if (error?.error)
        throw error;

      // an http error carries the response body edgeX explains itself in
      const detail = error?.response?.data ? JSON.stringify(error.response.data) : `${error?.message ?? error}`;
      throw { error: `[${path}] ${this.exchange} request failed. ${detail}` };
    }
  }

  private publicGet(path: string, params: any = {}) {
    return this.send(path, { method: "GET", params });
  }

  /**
   * Signed request: HMAC-SHA256 over timestamp + method + path + the sorted parameters,
   * keyed with the base64 text of the api secret.
   */
  private privateRequest(method: "GET" | "POST", path: string, data: any = {}) {
    if (!this.hasApiCredentials())
      throw { error: `[${path}] ${this.exchange} apiKey, apiSecret, apiPass and accountId are required.` };

    const timestamp = `${Date.now()}`;
    const key = Buffer.from(`${this.options.apiSecret}`).toString("base64");
    const signature = createHmac("sha256", key).update(`${timestamp}${method}${path}${toSignText(data)}`).digest("hex");
    const headers = {
      "X-edgeX-Api-Key": this.options.apiKey,
      "X-edgeX-Passphrase": this.options.apiPass,
      "X-edgeX-Signature": signature,
      "X-edgeX-Timestamp": timestamp,
    };

    return this.send(path, method == "GET" ? { method, params: data, headers } : { method, data, headers });
  }

  private getAccountAsset() {
    return this.privateRequest("GET", "/api/v2/private/account/getAccountAsset", { accountId: this.accountId });
  }

  /** Reads every page of a paged private endpoint, up to `maxPages`. */
  private async getPages(path: string, params: any, maxPages: number): Promise<any[]> {
    const records: any[] = [];
    var offsetData = "";

    for (var page = 0; page < maxPages; page++) {
      const data = await this.privateRequest("GET", path, offsetData ? { ...params, offsetData } : params);
      records.push(...data?.dataList || []);

      offsetData = data?.nextPageOffsetData;
      if (!offsetData || !data?.dataList?.length)
        break;
    }

    return records;
  }

  // ---------------------------------------------------------------------------------------------
  // quote
  // ---------------------------------------------------------------------------------------------

  async mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean> {
    if (tradeType != TradeType.FUTURES)
      return false;

    const contract = this.contracts.get(symbol);
    if (!contract) {
      logger.error(`${this.exchange} futures symbol does not exsit. symbol = ${symbol}`);
      return false;
    }

    this.initQuoteSubscription(tradeType, symbol);

    for (const timeframe of timeframes) {
      if (!this.claimSubscription(tradeType, symbol, timeframe))
        continue;

      // fetch historic data
      try {
        this.getBarCache(tradeType)[this.getBarKey(symbol, timeframe)] = await this.fetchBars(contract, timeframe, HISTORY_CANDLE_COUNT);
      } catch (error: any) {
        this.releaseSubscription(tradeType, symbol, timeframe);
        throw error;
      }

      this.poll(`bars ${symbol} ${timeframe}`, BAR_POLL_INTERVAL, async () => {
        const cached = this.futuresBars[this.getBarKey(symbol, timeframe)] || [];
        const lastTimestamp = cached.length > 0 ? cached[cached.length - 1].timestamp : 0;

        // only bars at or after the newest cached one are applied: an older bar would overwrite it
        for (const bar of await this.fetchBars(contract, timeframe, BAR_POLL_COUNT)) {
          if (bar.timestamp >= lastTimestamp)
            this.updateBar(tradeType, symbol, timeframe, bar);
        }
      });
    }

    if (this.claimSubscription(tradeType, symbol, "tick")) {
      this.poll(`ticks ${symbol}`, TICK_POLL_INTERVAL, async () =>
        this.addTick(tradeType, symbol, this.convertDepthToTick(await this.fetchDepth(contract, TICK_DEPTH_LEVEL))));
    }

    return true;
  }

  /** Runs `action` every `interval` ms until the service stops. A failing run is logged and the next one still happens. */
  private poll(name: string, interval: number, action: () => Promise<void>) {
    const run = async () => {
      this.pollTimers.delete(timer);
      if (!this.running)
        return;

      try {
        await action();
      } catch (error: any) {
        logger.warn(`[${name}] ${this.exchange} poll error. ${error?.error ?? error}`);
      }

      if (this.running)
        this.pollTimers.add(timer = setTimeout(run, interval));
    };

    var timer = setTimeout(run, interval);
    this.pollTimers.add(timer);
  }

  private async fetchDepth(contract: any, level: number) {
    const data = await this.publicGet("/api/v2/public/quote/getDepth", { contractId: contract.contractId, level });

    return data?.[0] ?? { asks: [], bids: [] };
  }

  private convertDepthToTick(depth: any): Tick {
    const asks = depth.asks || [];
    const bids = depth.bids || [];
    const price = (levels: any[], index: number) => index < levels.length ? toNumber(levels[index].price) : 0;
    const volume = (levels: any[], index: number) => index < levels.length ? toNumber(levels[index].size) : 0;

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
      timestamp: Date.now(),
    };
  }

  async mtsGetAllPrices(tradeType: TradeType): Promise<{ [symbol: string]: any }> {
    if (tradeType != TradeType.FUTURES)
      return undefined;

    // the ticker endpoint serves one contract per request; the latest candle of many contracts comes in one
    const contracts = [...this.contracts.values()];
    const prices = {};

    for (var start = 0; start < contracts.length; start += PRICE_CHUNK_SIZE) {
      const chunk = contracts.slice(start, start + PRICE_CHUNK_SIZE);
      const data = await this.publicGet("/api/v2/public/quote/getMultiContractKline", {
        contractIdList: chunk.map(contract => contract.contractId).join(","),
        klineType: KLINE_TYPES[Timeframe.M1],
        priceType: "LAST_PRICE",
        size: 1,
      });

      for (const entry of data || []) {
        const symbol = this.contractNames.get(entry.contractId);
        const price = toNumber(entry.klineList?.[0]?.close);
        if (symbol && this.contracts.has(symbol) && price > 0)
          prices[symbol] = price;
      }
    }

    return prices;
  }

  async mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]> {
    try {
      this.assertFutures("mtsGetBarsWithoutSubscription", tradeType);

      return await this.fetchBars(this.getContract("mtsGetBarsWithoutSubscription", symbol), timeframe, HISTORY_CANDLE_COUNT);
    } catch (e: any) {
      const message = `[mtsGetBarsWithoutSubscription] ${this.exchange} error=${e?.error ?? e}`;
      logger.error(`[mtsGetBarsWithoutSubscription] ${this.exchange} error`, e);
      throw { error: message };
    }
  }

  /** Latest `count` bars, oldest first, ending with the bar in progress. Bar volume is quote volume. */
  private async fetchBars(contract: any, timeframe: Timeframe, count: number): Promise<Bar[]> {
    const bars = await this.fetchKlines(contract, timeframe, count);
    const current = await this.fetchCurrentBar(contract, timeframe);
    if (current && (bars.length == 0 || current.timestamp > bars[bars.length - 1].timestamp))
      bars.push(current);

    return bars;
  }

  /**
   * The kline endpoint only serves finished bars. The bar in progress is put together from the
   * finished 1h and 1m bars inside it, so it lags the market by up to a minute; a 1m bar in
   * progress cannot be built this way and is left out.
   */
  private async fetchCurrentBar(contract: any, timeframe: Timeframe): Promise<Bar> {
    if (timeframe <= Timeframe.M1)
      return null;

    const now = Date.now();
    const start = now - now % (timeframe * 1000);
    const parts: Bar[] = [];
    var minutesStart = start;

    if (timeframe > Timeframe.H1) {
      const hour = Timeframe.H1 * 1000;
      const hours = (await this.fetchKlines(contract, Timeframe.H1, Math.ceil((now - start) / hour) + 1)).filter(bar => bar.timestamp >= start);
      parts.push(...hours);
      if (hours.length > 0)
        minutesStart = hours[hours.length - 1].timestamp + hour;
    }

    const minute = Timeframe.M1 * 1000;
    const minuteCount = Math.min(Math.ceil((now - minutesStart) / minute) + 1, KLINE_PAGE_SIZE);
    parts.push(...(await this.fetchKlines(contract, Timeframe.M1, minuteCount)).filter(bar => bar.timestamp >= minutesStart));

    if (parts.length == 0)
      return null;

    return {
      timestamp: start,
      open: parts[0].open,
      high: Math.max(...parts.map(bar => bar.high)),
      low: Math.min(...parts.map(bar => bar.low)),
      close: parts[parts.length - 1].close,
      volume: parts.reduce((sum, bar) => sum + bar.volume, 0),
    };
  }

  /** Latest `count` finished bars, oldest first. */
  private async fetchKlines(contract: any, timeframe: Timeframe, count: number): Promise<Bar[]> {
    const klineType = KLINE_TYPES[timeframe];
    if (!klineType)
      throw { error: `[fetchBars] ${this.exchange} unsupported timeframe. ${timeframe}` };

    const bars: Bar[] = [];
    var offsetData = "";

    while (bars.length < count) {
      const params: any = { contractId: contract.contractId, klineType, priceType: "LAST_PRICE", size: Math.min(count - bars.length, KLINE_PAGE_SIZE) };
      if (offsetData)
        params.offsetData = offsetData;

      const data = await this.publicGet("/api/v2/public/quote/getKline", params);
      for (const kline of data?.dataList || []) {
        bars.push({
          timestamp: toNumber(kline.klineTime),
          open: toNumber(kline.open),
          high: toNumber(kline.high),
          low: toNumber(kline.low),
          close: toNumber(kline.close),
          volume: toNumber(kline.value),
        });
      }

      offsetData = data?.nextPageOffsetData;
      if (!offsetData || !data?.dataList?.length)
        break;
    }

    return bars.sort((a, b) => a.timestamp - b.timestamp);
  }

  async mtsGetOrderBook(tradeType: TradeType, symbol: string) {
    this.assertFutures("mtsGetOrderBook", tradeType);

    const depth = await this.fetchDepth(this.getContract("mtsGetOrderBook", symbol), ORDER_BOOK_DEPTH_LEVEL);
    const convertLevels = (levels: any[]) => (levels || []).map(level => ({ price: level.price, quantity: level.size }));

    return { lastUpdateId: depth.endVersion, asks: convertLevels(depth.asks), bids: convertLevels(depth.bids) };
  }

  // ---------------------------------------------------------------------------------------------
  // account
  // ---------------------------------------------------------------------------------------------

  async mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string) {
    try {
      this.assertFutures("mtsGetAccountInfo", tradeType);

      const details = await this.getFuturesAccountDetails(asset);
      const account: LiquidityFuturesAccount = {
        asset,
        balance: details.totalWalletBalance,
        crossWalletBalance: details.totalCrossWalletBalance,
        crossUnPnl: details.totalCrossUnPnl,
        availableBalance: details.availableBalance,
        maxWithdrawAmount: details.maxWithdrawAmount,
        enabled: true,
      };

      return account;
    } catch (error: any) {
      logger.error(`[mtsGetAccountInfo] error. ${this.exchange} ${asset} `, error);
      throw error;
    }
  }

  async mtsGetAccountDetails(tradeType: TradeType, symbols: string) {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      return await this.getFuturesAccountDetails(this.collateralAsset);
    } catch (error: any) {
      logger.error(`[mtsGetAccountDetails] error. ${this.exchange} `, error);
      throw error;
    }
  }

  private async getFuturesAccountDetails(asset: string): Promise<LiquidityFuturesAccountDetails> {
    const data = await this.getAccountAsset();
    const coinId = [...this.coins.values()].find(coin => coin.coinName == asset)?.coinId;
    const collateral = (data.collateralList || []).find(c => c.coinId == coinId);
    const model = (data.collateralAssetModelList || []).find(c => c.coinId == coinId);
    const positions = (data.positionAssetList || []).filter(p => p.coinId == coinId);

    const unrealizedProfit = positions.reduce((sum, p) => sum + toNumber(p.unrealizePnl), 0);
    const positionMargin = positions.reduce((sum, p) => sum + toNumber(p.initialMarginRequirement), 0);
    const equity = toNumber(model?.totalEquity, toNumber(collateral?.amount) + unrealizedProfit);
    const wallet = equity - unrealizedProfit;
    const orderMargin = toNumber(model?.orderFrozenAmount);
    const available = toNumber(model?.availableAmount);

    return {
      totalInitialMargin: toNumber(model?.initialMarginRequirement, positionMargin) + orderMargin,
      totalMaintMargin: toNumber(model?.riskValue),
      totalWalletBalance: wallet,
      totalUnrealizedProfit: unrealizedProfit,
      totalMarginBalance: equity,
      totalPositionInitialMargin: positionMargin,
      totalOpenOrderInitialMargin: orderMargin,
      totalCrossWalletBalance: wallet,
      totalCrossUnPnl: unrealizedProfit,
      availableBalance: available,
      maxWithdrawAmount: available,
    };
  }

  /** Risk tiers of a contract in the binance bracket shape. */
  async mtsGetFuturesLeverage(symbol: string) {
    const contract = this.getContract("mtsGetFuturesLeverage", symbol);
    var notionalFloor = 0;

    return (contract.riskTierList || []).map((tier, index) => {
      const bracket = {
        bracket: tier.tier ?? index + 1,
        initialLeverage: toNumber(tier.maxLeverage),
        notionalCap: toNumber(tier.positionValueUpperBound),
        notionalFloor,
        maintMarginRatio: toNumber(tier.maintenanceMarginRate),
        cum: 0,
      };

      notionalFloor = bracket.notionalCap;
      return bracket;
    });
  }

  async mtsSetFuturesLeverage(symbol: string, leverage: number) {
    try {
      const contract = this.getContract("mtsSetFuturesLeverage", symbol);
      await this.privateRequest("POST", "/api/v2/private/account/updateLeverageSetting", {
        accountId: this.accountId,
        contractId: contract.contractId,
        leverage: `${leverage}`,
      });

      return { symbol, leverage: toNumber(leverage) };
    } catch (error: any) {
      logger.error(`[mtsSetFuturesLeverage] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  async mtsTransfer(type: string, asset: string, amount: string): Promise<any> {
    throw { error: `[mtsTransfer] ${this.exchange} transfers are not supported.` };
  }

  async mtsWithdraw(coin: string, network: string, address: string, amount: number): Promise<any> {
    throw { error: `[mtsWithdraw] ${this.exchange} withdrawals are not supported.` };
  }

  // ---------------------------------------------------------------------------------------------
  // order
  // ---------------------------------------------------------------------------------------------

  async mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number) {
    try {
      this.assertFutures("mtsExecuteOrder", tradeType);

      const order = await this.submitOrder(symbol, orderSide, orderType, toNumber(price), toNumber(quantity), toNumber(amount), false);

      logger.info(`[mtsExecuteOrder] response ${this.exchange} ${symbol} ${orderSide} ${orderType} ${price} ${quantity}`, order);

      return order;
    } catch (error: any) {
      logger.error(`[mtsExecuteOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${orderType} ${price} ${quantity} ${amount}`, error);
      throw error;
    }
  }

  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0) {
    try {
      this.assertFutures("mtsCloseOrder", tradeType);

      const position = await this.getPositionToClose(tradeType, symbol, orderSide);
      const quantity = size > 0 ? Math.min(size, position.size) : position.size;

      // reduce-only orders only shrink the position, so they need no free margin
      return await this.submitOrder(symbol, orderSide, LiquidityOrderType.MARKET, 0, quantity, 0, true);
    } catch (error: any) {
      logger.error(`[mtsCloseOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${size}`, error);
      throw error;
    }
  }

  /**
   * Places an order signed with the trading key (EIP-712 LimitOrderParams, as the edgeX sdk does).
   * STOP / TAKE_PROFIT are trigger-limit orders at `price`; STOP_MARKET / TAKE_PROFIT_MARKET close
   * at market once `price` trades, are reduce-only and default to the whole position size.
   */
  private async submitOrder(symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number,
                            quantity: number, amount: number, reduceOnly: boolean): Promise<LiquidityFuturesOrder> {
    const contract = this.getContract("mtsExecuteOrder", symbol);
    const type = EDGEX_ORDER_TYPES[orderType];
    if (!type)
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderType} is not supported.` };

    if (orderSide != LiquidityOrderSide.BUY && orderSide != LiquidityOrderSide.SELL)
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderSide} is not an order side.` };

    if (!this.options.privateKey)
      throw { error: `[mtsExecuteOrder] ${this.exchange} privateKey (trading key) is required to sign orders.` };

    const isMarket = MARKET_ORDER_TYPES.includes(orderType);
    const isTrigger = TRIGGER_ORDER_TYPES.includes(orderType);
    const isClosing = isMarket && isTrigger;
    if ((!isMarket || isTrigger) && !(price > 0))
      throw { error: `[mtsExecuteOrder] ${this.exchange} ${orderType} needs a price.` };

    const priceDecimals = countDecimals(contract.tickSize);
    const sizeDecimals = countDecimals(contract.stepSize);
    const priceText = price > 0 ? price.toFixed(priceDecimals) : "0";

    var baseQuantity = quantity;
    if (!(baseQuantity > 0) && isClosing)
      baseQuantity = (await this.getPositionToClose(TradeType.FUTURES, symbol, orderSide)).size;

    if (!(baseQuantity > 0) && amount > 0)
      baseQuantity = amount / (isMarket ? toNumber((await this.fetchTicker(contract)).lastPrice) : price);

    // sizes are cut to the step size
    const sizeScaled = BigInt(Math.floor(toNumber(baseQuantity) * 10 ** sizeDecimals + 1e-6));
    if (!(sizeScaled > 0n))
      throw { error: `[mtsExecuteOrder] ${this.exchange} order quantity is required.` };

    const size = fromScaled(sizeScaled, sizeDecimals);

    // the signed value bounds what a market order may pay or receive
    const l2Price = isMarket ? await this.getMarketOrderPrice(contract, orderSide, priceDecimals) : priceText;
    const valueDecimals = priceDecimals + sizeDecimals;
    const valueScaled = toScaled(l2Price, priceDecimals) * sizeScaled;
    const valueUnit = 10n ** BigInt(valueDecimals);

    const feeRate = this.getMaxFeeRate(contract);
    const feeDecimals = countDecimals(feeRate);
    const limitFee = ceilDivide(valueScaled * toScaled(feeRate, feeDecimals), valueUnit * 10n ** BigInt(feeDecimals));

    const quoteCoin = this.coins.get(contract.quoteCoinId);
    if (!quoteCoin)
      throw { error: `[mtsExecuteOrder] ${this.exchange} quote coin not found. ${contract.quoteCoinId}` };

    const contractResolution = parseResolution(contract.resolution);
    const quoteResolution = parseResolution(quoteCoin.resolution);
    const clientOrderId = `${Date.now()}${process.hrtime.bigint() % 1000000n}`;
    const nonce = BigInt(`0x${createHash("sha256").update(clientOrderId).digest("hex").slice(0, 8)}`);
    const l2ExpireTime = Date.now() + ORDER_SIGNATURE_WINDOW;
    const expireTime = l2ExpireTime - ORDER_EXPIRE_OFFSET;

    const chainId = `${this.global.nativeChainId || this.global.chainId || ""}`.trim();
    const verifyingContract = `${this.global.contractAddress || ""}`.trim();
    if (!chainId || !verifyingContract)
      throw { error: `[mtsExecuteOrder] ${this.exchange} metadata has no chain id or contract address.` };

    const privateKey = `${this.options.privateKey}`.trim();
    const signer = privateKeyToAccount((privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`) as `0x${string}`);
    const signature = await signer.signTypedData({
      domain: { name: "EdgeX", version: "1", chainId: Number(BigInt(chainId)), verifyingContract: verifyingContract as `0x${string}` },
      types: ORDER_TYPES,
      primaryType: "LimitOrderParams",
      message: {
        base: {
          nonce,
          signer: signer.address,
          accountId: BigInt(this.accountId),
          expirationTimestamp: BigInt(Math.floor(expireTime / 1000)),
        },
        amountSynthetic: sizeScaled * contractResolution / 10n ** BigInt(sizeDecimals),
        amountCollateral: valueScaled * quoteResolution / valueUnit,
        amountFee: limitFee * quoteResolution,
        assetIdSynthetic: BigInt(contract.contractId),
        assetIdCollateral: BigInt(quoteCoin.coinId),
        isBuyingSynthetic: orderSide == LiquidityOrderSide.BUY,
        parentOrderHash: ZERO_HASH,
        subOrderIndex: 0n,
      },
    });

    const body: any = {
      accountId: this.accountId,
      contractId: contract.contractId,
      price: isMarket ? "0" : priceText,
      size,
      type,
      side: orderSide,
      timeInForce: isMarket ? "IMMEDIATE_OR_CANCEL" : "GOOD_TIL_CANCEL",
      clientOrderId,
      expireTime: `${expireTime}`,
      l2Nonce: nonce.toString(),
      l2Signature: signature.slice(2),
      l2ExpireTime: `${l2ExpireTime}`,
      l2Value: fromScaled(valueScaled, valueDecimals),
      l2Size: size,
      l2LimitFee: limitFee.toString(),
      reduceOnly: reduceOnly || isClosing,
    };

    if (isTrigger) {
      body.triggerPrice = priceText;
      body.triggerPriceType = "LAST_PRICE";
    }

    const response = await this.privateRequest("POST", "/api/v2/private/order/createOrder", body);

    return {
      orderId: `${response?.orderId ?? ""}`,
      symbol,
      status: LiquidityOrderStatus.NEW,
      type: orderType,
      clientOrderId,
      price: isMarket ? 0 : toNumber(priceText),
      stopPrice: isTrigger ? toNumber(priceText) : 0,
      originalSize: toNumber(size),
      filledSize: 0,
      side: orderSide,
      updateTime: Date.now(),
    };
  }

  private async fetchTicker(contract: any) {
    const ticker = (await this.publicGet("/api/v2/public/quote/getTicker", { contractId: contract.contractId }))?.[0];
    if (!ticker)
      throw { error: `[fetchTicker] ${this.exchange} no ticker for ${contract.contractName}.` };

    return ticker;
  }

  private async getMarketOrderPrice(contract: any, orderSide: LiquidityOrderSide, priceDecimals: number): Promise<string> {
    const tick = toScaled(contract.tickSize, priceDecimals);
    if (!(tick > 0n))
      throw { error: `[getMarketOrderPrice] ${this.exchange} ${contract.contractName} has no tick size.` };

    if (orderSide == LiquidityOrderSide.SELL)
      return fromScaled(tick, priceDecimals);

    const oracleText = `${(await this.fetchTicker(contract)).oraclePrice ?? "0"}`;
    const oracleDecimals = Math.max(countDecimals(oracleText), priceDecimals);
    const oracle = toScaled(oracleText, oracleDecimals);
    if (!(oracle > 0n))
      throw { error: `[getMarketOrderPrice] ${this.exchange} ${contract.contractName} has no oracle price.` };

    const tickAtOracleScale = tick * 10n ** BigInt(oracleDecimals - priceDecimals);

    return fromScaled(ceilDivide(oracle * MARKET_BUY_PRICE_MULTIPLE, tickAtOracleScale) * tick, priceDecimals);
  }

  private getMaxFeeRate(contract: any): string {
    const rates = [contract.defaultTakerFeeRate, contract.defaultMakerFeeRate].map(rate => `${rate ?? ""}`.trim() || DEFAULT_FEE_RATE);

    return toNumber(rates[0]) >= toNumber(rates[1]) ? rates[0] : rates[1];
  }

  async mtsGetPositions(tradeType: TradeType, symbol: string): Promise<LiquidityPosition[]> {
    if (tradeType != TradeType.FUTURES)
      return null;

    try {
      const data = await this.getAccountAsset();
      const contractId = this.contracts.get(symbol)?.contractId;
      const assets = new Map<string, any>((data.positionAssetList || []).map(asset => [asset.contractId, asset]));

      return (data.positionList || [])
        .filter(position => !contractId || position.contractId == contractId)
        .map(position => this.convertPosition(position, assets.get(position.contractId)))
        .filter(position => position != null);
    } catch (error: any) {
      logger.error(`[mtsGetPositions] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  private convertPosition(position: any, asset: any): LiquidityPosition {
    const openSize = toNumber(position.openSize);
    if (!openSize)
      return null;

    const size = Math.abs(openSize);
    const amount = Math.abs(toNumber(asset?.positionValue, toNumber(position.openValue)));
    const entryPrice = toNumber(asset?.avgEntryPrice, Math.abs(toNumber(position.openValue)) / size);

    return {
      symbol: this.contractNames.get(position.contractId) ?? position.contractId,
      size,
      amount,
      side: openSize > 0 ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
      entryPrice,
      marketPrice: amount / size,
      liquidationPrice: toNumber(asset?.liquidatePrice),
      unRealizedProfit: toNumber(asset?.unrealizePnl),
      maxNotionalValue: 0,
      leverage: toNumber(asset?.maxLeverage),
      updateTime: toNumber(position.updatedTime, Date.now()),
    };
  }

  private convertOrder(order: any): LiquidityFuturesOrder {
    const filledSize = toNumber(order.cumFillSize);
    const triggerPrice = toNumber(order.triggerPrice);

    var status = ORDER_STATUSES[order.status] ?? LiquidityOrderStatus.NEW;
    if (status == LiquidityOrderStatus.NEW && filledSize > 0)
      status = LiquidityOrderStatus.PARTIALLY_FILLED;

    return {
      orderId: `${order.id}`,
      symbol: this.contractNames.get(order.contractId) ?? order.contractId,
      status,
      type: LIQUIDITY_ORDER_TYPES[order.type] ?? LiquidityOrderType.NONE,
      clientOrderId: order.clientOrderId ?? "",
      // filled orders report their average fill price
      price: filledSize > 0 && toNumber(order.cumFillValue) > 0 ? toNumber(order.cumFillValue) / filledSize : toNumber(order.price),
      stopPrice: triggerPrice,
      originalSize: toNumber(order.size),
      filledSize,
      side: order.side == "BUY" ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
      updateTime: toNumber(order.updatedTime ?? order.createdTime, Date.now()),
    };
  }

  async mtsGetOpenOrders(tradeType: TradeType, symbol: string) {
    try {
      this.assertFutures("mtsGetOpenOrders", tradeType);

      const params: any = { accountId: this.accountId, size: ORDER_PAGE_SIZE };
      if (symbol)
        params.filterContractIdList = this.getContract("mtsGetOpenOrders", symbol).contractId;

      const orders = await this.getPages("/api/v2/private/order/getActiveOrderPage", params, 10);

      return orders.map(order => this.convertOrder(order));
    } catch (error: any) {
      logger.error(`[mtsGetOpenOrders] error. ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string) {
    try {
      this.assertFutures("mtsGetOrderById", tradeType);

      const orders = await this.privateRequest("GET", "/api/v2/private/order/getOrderById", { accountId: this.accountId, orderIdList: `${orderId}` });
      if (!orders?.[0])
        throw { error: `[mtsGetOrderById] ${this.exchange} order not found. ${symbol} ${orderId}` };

      return this.convertOrder(orders[0]);
    } catch (error: any) {
      logger.error(`[mtsGetOrderById] error. ${this.exchange} ${symbol} ${orderId} `, error);
      throw error;
    }
  }

  async mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo: boolean = false) {
    try {
      this.assertFutures("mtsCancelOrder", tradeType);

      const response = await this.privateRequest("POST", "/api/v2/private/order/cancelOrderById", { accountId: this.accountId, orderIdList: [`${orderId}`] });

      logger.info(`[mtsCancelOrder] response ${this.exchange} ${symbol} ${orderId} `, response);

      return response;
    } catch (error: any) {
      logger.error(`[mtsCancelOrder] error. ${this.exchange} ${tradeType} ${symbol} ${orderId} `, error);
      throw error;
    }
  }

  /** Cancels the resting orders of a symbol, or its untriggered (trigger) orders when isAlgo is set. */
  async mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo: boolean = false) {
    try {
      this.assertFutures("mtsCancelAllOrders", tradeType);

      const response = await this.privateRequest("POST", "/api/v2/private/order/cancelAllOrder", {
        accountId: this.accountId,
        filterContractIdList: [this.getContract("mtsCancelAllOrders", symbol).contractId],
        filterOrderStatusList: isAlgo ? ["UNTRIGGERED"] : ["PENDING", "OPEN"],
      });

      logger.info(`[mtsCancelAllOrders] response ${this.exchange} ${symbol} ${isAlgo} `, response);

      return response;
    } catch (error: any) {
      logger.error(`[mtsCancelAllOrders] error. ${this.exchange} ${tradeType} ${symbol} ${isAlgo} `, error);
      throw error;
    }
  }

  async mtsGetFuturesUserTrades(symbol: string, limit: number): Promise<LiquidityFuturesTrade[]> {
    try {
      const params: any = { accountId: this.accountId, size: Math.min(toNumber(limit) || HISTORY_PAGE_SIZE, HISTORY_PAGE_SIZE) };
      if (symbol)
        params.filterContractIdList = this.getContract("mtsGetFuturesUserTrades", symbol).contractId;

      const data = await this.privateRequest("GET", "/api/v2/private/order/getHistoryOrderFillTransactionPage", params);

      return (data?.dataList || []).map(fill => ({
        id: `${fill.id}`,
        orderId: `${fill.orderId}`,
        symbol: this.contractNames.get(fill.contractId) ?? fill.contractId,
        side: fill.orderSide == "BUY" ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
        price: toNumber(fill.fillPrice),
        size: toNumber(fill.fillSize),
        quoteSize: toNumber(fill.fillValue),
        profit: toNumber(fill.realizePnl),
        commission: Math.abs(toNumber(fill.fillFee)),
        time: toNumber(fill.matchTime ?? fill.createdTime),
      }));
    } catch (error: any) {
      logger.error(`[mtsGetFuturesUserTrades] error. ${this.exchange} ${symbol}`, error);
      throw error;
    }
  }

  /**
   * Net PNL over the binance periods from the position transactions of the last 365 days:
   * realized profit plus trading fees (reported as negative amounts) plus settled funding.
   * At most PNL_MAX_PAGES pages of 100 transactions are read, newest first.
   */
  async mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl> {
    try {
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

      const pnl: LiquidityFuturesPnl = { today: 0, recent7Days: 0, recent30Days: 0, recent60Days: 0, recent90Days: 0, recent180Days: 0, recent365Days: 0, allTime: 0 };

      const transactions = await this.getPages("/api/v2/private/account/getPositionTransactionPage", {
        accountId: this.accountId,
        size: HISTORY_PAGE_SIZE,
        filterStartCreatedTimeInclusive: `${daysAgo(PNL_HISTORY_DAYS - 1)}`,
      }, PNL_MAX_PAGES);

      for (const transaction of transactions) {
        const funding = transaction.type == "SETTLE_FUNDING_FEE" ? toNumber(transaction.deltaFundingFee) : 0;
        const amount = toNumber(transaction.realizePnl) + toNumber(transaction.fillOpenFee) + toNumber(transaction.fillCloseFee) + funding;
        const time = toNumber(transaction.createdTime);

        pnl.allTime += amount;

        for (const period of Object.keys(periodStarts)) {
          if (time >= periodStarts[period])
            pnl[period] += amount;
        }
      }

      return pnl;
    } catch (error: any) {
      logger.error(`[mtsGetFuturesPnl] error. ${this.exchange}`, error);
      throw error;
    }
  }
}
