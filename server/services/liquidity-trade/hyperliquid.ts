import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { SymbolConverter } from "@nktkas/hyperliquid/utils";
import { PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, isAddress, parseUnits } from "viem";
import { arbitrum } from "viem/chains";
import { ExchangeType, LiquidityOrderSide, LiquidityOrderType, Timeframe, TradeType } from "../../models/enums";
import { LiquiditySymbol, Bar } from "../../models/public";
import { LiquidityFuturesPnl, LiquidityOrder, LiquidityPosition } from "../../models/trade";
import { LiquidityTradeBase } from "./liquidity-trade-base";
import { logger } from "../../monitor/logger";
import { convertHyperliquidCandlesToBars, convertHyperliquidFuturesPosition, convertHyperliquidOrdersToLiquidityOrder, convertHyperliquidUserTrade, convertToBiananceTimeframeToString } from "../../utils/convertHelper";
import { LiquiditySpotAccount, LiquidityFuturesAccount, LiquidityFuturesAccountDetails } from "../../models/account";
import { getCachedCurrentPrice } from "../../global/cache";

const HISTORY_CANDLE_COUNT = 100;

// hyperliquid funds itself over arbitrum: USDC sent to the bridge contract is credited for trading,
// and withdraw3 sends it back. the bridge only recognises native circle USDC, not bridged USDC.e.
const ARBITRUM_USDC_ADDRESS = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const HYPERLIQUID_BRIDGE_ADDRESS = "0x2Df1c51E09aECF9cacB7bc98cB1742757f163dF7";
const ARBITRUM_NETWORK_NAMES = ["ARB", "ARBITRUM", "ARBITRUMONE"];
const USDC_DECIMALS = 6;
// deposits below this are not credited, and withdrawals pay this flat fee out of the amount
const MIN_DEPOSIT_USDC = 5;
const WITHDRAW_FEE_USDC = 1;

// order price rules: at most 5 significant figures, and at most (limit - szDecimals) decimal places,
// where the limit is 6 for perps and 8 for spot. integer prices are always accepted.
const MAX_PRICE_FIGURES = 5;
const PERP_PRICE_DECIMALS = 6;
const SPOT_PRICE_DECIMALS = 8;

type HyperliquidTimeframe = "1m" | "3m" | "5m" | "15m" | "30m" | "1h" | "2h" | "4h" | "8h" | "12h" | "1d" | "3d" | "1w" | "1M";

export class LiquidityHyperliquidTrade extends LiquidityTradeBase {
  exchange = ExchangeType.HYPERLIQUID;
  
  // API clients
  private exchangeClient: ExchangeClient = null;
  private infoClient: InfoClient = null;
  private transport: HttpTransport = null;
  private wallet: PrivateKeyAccount = null;
  private converter: SymbolConverter = null;

  // spot markets are named "HYPE/USDC" here but identified as "@107" by the api, so both ways are kept
  private spotPairIds: { [symbol: string]: string } = {};
  private spotSymbolsByPairId: { [pairId: string]: string } = {};

  async mtsStartService(): Promise<void> {
    if (this.initSuccess) {
      logger.warn(`hyperliquid service is already started.`);
      return;
    }

    try {
      // Initialize Hyperliquid API clients
      this.transport = new HttpTransport();
      this.converter = await SymbolConverter.create({ transport: this.transport });

      // Create wallet from private key using viem
      this.wallet = privateKeyToAccount(`0x${this.options.apiKey}`);
      
      this.exchangeClient = new ExchangeClient({
        transport: this.transport,
        wallet: this.wallet,
      });

      this.infoClient = new InfoClient({ transport: this.transport });

      // Initialize symbols and data
      await this.initialize();

      logger.info(`init hyperliquid service success.`);
      this.initSuccess = true;
    } catch (error) {
      logger.error(`[mtsStartService error] ${this.exchange} `, error);
      throw error;
    }
  }

  async mtsStopService(): Promise<void> {
    this.deinitialize();

    this.initSuccess = false;
  }

  private async initialize(): Promise<void> {
    try {
      // pairs, not tokens: a token without a pair cannot be traded, and its quote is not always USDC
      const spotMeta = await this.infoClient.spotMeta();
      const tokensByIndex = new Map(spotMeta.tokens.map(token => [token.index, token]));

      this.spotPairIds = {};
      this.spotSymbolsByPairId = {};
      this.spotSymbols = [];

      for (const pair of spotMeta.universe) {
        const base = tokensByIndex.get(pair.tokens[0]);
        const quote = tokensByIndex.get(pair.tokens[1]);
        if (!base || !quote)
          continue;

        const symbol = `${base.name}/${quote.name}`;
        const szDecimals = this.converter.getSzDecimals(symbol) ?? base.szDecimals;

        this.spotPairIds[symbol] = this.converter.getSpotPairId(symbol) ?? pair.name;
        this.spotSymbolsByPairId[this.spotPairIds[symbol]] = symbol;
        this.spotSymbols.push({
          symbol,
          baseAsset: base.name,
          quoteAsset: quote.name,
          pricePrecision: Math.max(0, SPOT_PRICE_DECIMALS - szDecimals),
          quantityPrecision: szDecimals,
          maxOrderQuantity: 0,
          minOrderQuantity: 0,
          minQuoteAmount: 0
        });
      }

      const futuresMeta = await this.infoClient.meta();
      this.futuresSymbols = futuresMeta.universe.filter(asset => !asset.isDelisted).map((asset): LiquiditySymbol => ({
        symbol: `${asset.name}/USDC`,
        baseAsset: asset.name,
        quoteAsset: `USDC`,
        pricePrecision: asset.name == `BTC` ? 1 : asset.szDecimals,
        quantityPrecision: 1,
        maxOrderQuantity: 0,
        minOrderQuantity: 0,
        minQuoteAmount: 0
      }));

      logger.info(`loaded ${this.spotSymbols.length} spot symbols and ${this.futuresSymbols.length} futures symbols from hyperliquid`);
    } catch (error) {
      logger.error(`[initialize] hyperliquid init error.`, error);
      throw error;
    }
  }

  async mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean> {
    throw new Error('Method not implemented.');
  }

  async mtsGetAllPrices(tradeType: TradeType) {
    try {
      const tickers = await this.infoClient!.allMids();
      const prices = {};

      Object.keys(tickers).forEach((key: string) => {
        if (tradeType === TradeType.FUTURES) {
          var symbol = `${key}/USDC`;
          if (!this.spotSymbolsByPairId[key] && this.futuresSymbols.find(s => s.symbol == symbol) != null) {
            prices[symbol] = tickers[key];
          }
        } else {
          // spot mids are keyed by pair id ("@107"), so they are reported under the pair name
          const spotSymbol = this.spotSymbolsByPairId[key];
          if (spotSymbol) {
            prices[spotSymbol] = tickers[key];
          }
        }
      });

      return prices;
    } catch (error) {
      logger.error(`[mtsGetAllPrices error]`, error);
      throw error;
    }
  }

  async mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]> {
    try {
      switch (tradeType) {
        case TradeType.SPOT:
        case TradeType.FUTURES:
          const coin = tradeType == TradeType.SPOT ? this.spotPairIds[symbol] : symbol.split('/')[0];
          if (!coin)
            throw { error: `[mtsGetBarsWithoutSubscription] ${this.exchange} unknown ${tradeType} market. symbol=${symbol}` };
          const interval = convertToBiananceTimeframeToString(timeframe) as HyperliquidTimeframe;
          const candles = await this.infoClient.candleSnapshot({
            coin,
            interval,
            startTime: Date.now() - HISTORY_CANDLE_COUNT * timeframe * 1000
          });

          return convertHyperliquidCandlesToBars(candles);
        default:
          throw { error: `[mtsGetBarsWithoutSubscription] unsupported tradeType. ${this.exchange} ${tradeType}` };
      }
    } catch (e) {
      const message = `[mtsGetBarsWithoutSubscription] ${this.exchange} error=${e}`;
      logger.error(`[mtsGetBarsWithoutSubscription] ${this.exchange} error`, e);
      throw { error: message };
    }
  }

  async mtsGetOrderBook(tradeType: TradeType, symbol: string) {
    throw new Error('Method not implemented.');
  }

  async mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string) {
    try {
      switch (tradeType) {
        case TradeType.SPOT:
          return await this.getSpotAccountInfo(asset);
        case TradeType.FUTURES:
          return await this.getFuturesAccountInfo(asset);
      }

      throw { error: `tradeType ${tradeType} is not supported` };
    } catch (error) {
      logger.error(`[mtsGetAccountInfo error]`, error);
      throw error;
    }
  }

  async getSpotAccountInfo(asset: string) : Promise<LiquiditySpotAccount> {
    try {
      var response = await this.infoClient.spotClearinghouseState({ user: this.wallet.address });
      const balance = response.balances.find(b => b.coin == asset);
      const total = balance ? parseFloat(balance.total) : 0;
      const held = balance ? parseFloat(balance.hold) : 0;

      // a coin that was never traded is simply not in the response, which is a zero balance
      const account: LiquiditySpotAccount = {
        asset,
        free: total - held,
        locked: held,
        enabled: true
      }

      return account;
    } catch (error) {
      logger.error(`[getSpotAccountInfo error] ${this.exchange}`, error);
      throw error;
    }
  }

  async getFuturesAccountInfo(asset: string) {
    try {
      var result = await this.infoClient.clearinghouseState({ user: this.wallet.address });
      
      var totalPnl = 0;
      for (var position of result.assetPositions) {
        totalPnl += parseFloat(position.position.unrealizedPnl);
      }

      var balance = parseFloat(result.marginSummary.accountValue);

      const account: LiquidityFuturesAccount = {
        asset,
        balance: balance,
        crossWalletBalance: balance,
        crossUnPnl: totalPnl,
        availableBalance: balance + totalPnl,
        maxWithdrawAmount: parseFloat(result.withdrawable),
        enabled: true
      }

      return account;
    } catch (error) {
      logger.error(`getFuturesAccountInfo error. ${this.exchange} ${asset} `, error);
      throw error;
    }
  }

  async mtsGetAccountDetails(tradeType: TradeType, symbols: string) {
    try {
      switch (tradeType) {
        case TradeType.SPOT:
        case TradeType.CROSS_MARGIN:
        case TradeType.ISOLATED_MARGIN:
          throw { error: `tradeType ${tradeType} is not supported` };
        case TradeType.FUTURES:
          return await this.getFuturesAccountDetails();
      }

      throw { error: `tradeType ${tradeType} is not supported` };
    } catch (error) {
      logger.error(`[mtsGetAccountDetails error]`, error);
      throw error;
    }
  }

  async getFuturesAccountDetails() {
    try {
      var result = await this.infoClient.clearinghouseState({ user: this.wallet.address });
      
      var totalPnl = 0;
      for (var position of result.assetPositions) {
        totalPnl += parseFloat(position.position.unrealizedPnl);
      }

      var balance = parseFloat(result.marginSummary.accountValue);
      var totalMarginUsed = parseFloat(result.marginSummary.totalMarginUsed);

      const account: LiquidityFuturesAccountDetails = {
        totalInitialMargin: totalMarginUsed,
        totalMaintMargin: totalMarginUsed,
        totalWalletBalance: balance - totalPnl,
        totalUnrealizedProfit: totalPnl,
        totalMarginBalance: balance,
        totalPositionInitialMargin: totalMarginUsed,
        totalOpenOrderInitialMargin: 0,
        totalCrossWalletBalance: balance,
        totalCrossUnPnl: totalPnl,
        availableBalance: balance,
        maxWithdrawAmount: parseFloat(result.withdrawable), 
      }

      return account;
    } catch (error) {
      logger.error(`getFuturesAccountDetails error. ${this.exchange} `, error);
      throw error;
    }
  }

  async mtsGetFuturesLeverage(symbol: string) {
    throw new Error('Method not implemented.');
  }

  async mtsSetFuturesLeverage(symbol: string, leverage: number) {
    throw new Error('Method not implemented.');
  }

  async mtsTransfer(type: string, asset: string, amount: string) {
    try {
      const response = await this.exchangeClient.usdClassTransfer({
        amount,
        toPerp: type == "MAIN_UMFUTURE",
      });

      return response;
    } catch (error) {
      logger.error(`[mtsTransfer] error. ${this.exchange} ${type} ${asset} ${amount}`, error);
      throw error;
    }
  }

  /**
   * Moves USDC out of hyperliquid back to the same wallet on arbitrum. The perps balance pays a flat
   * 1 USDC bridge fee, so the destination receives `amount` minus that fee after the bridge finalizes.
   */
  async mtsWithdraw(coin: string, network: string, address: string, amount: number) {
    try {
      this.assertArbitrumUsdc("mtsWithdraw", coin, network);

      const destination = this.toWalletAddress("mtsWithdraw", address || this.wallet.address);
      const withdrawAmount = this.toUsdcAmount("mtsWithdraw", amount);
      if (withdrawAmount <= WITHDRAW_FEE_USDC)
        throw { error: `[mtsWithdraw] ${this.exchange} amount must be greater than the ${WITHDRAW_FEE_USDC} USDC bridge fee. amount=${amount}` };

      // the bridge credits deposits to the spot balance and withdrawals leave from it. USDC held as
      // perps collateral has to be moved back with a FUTURES_TO_SPOT transfer before it can leave.
      const spotBalance = await this.getSpotAccountInfo("USDC");
      if (withdrawAmount > spotBalance.free) {
        const state = await this.infoClient.clearinghouseState({ user: this.wallet.address });

        throw {
          error: `[mtsWithdraw] ${this.exchange} amount exceeds the spot USDC balance. amount=${withdrawAmount} spot=${spotBalance.free} perps=${parseFloat(state.withdrawable)}`
        };
      }

      const response = await this.exchangeClient.withdraw3({ destination, amount: withdrawAmount.toString() });

      logger.info(`[mtsWithdraw] ${this.exchange} withdrew ${withdrawAmount} USDC to ${destination}. received=${withdrawAmount - WITHDRAW_FEE_USDC}`, response);

      return response;
    } catch (error) {
      logger.error(`[mtsWithdraw] error. ${this.exchange} ${coin} ${network} ${address} ${amount}`, error);
      throw error;
    }
  }

  /**
   * Moves USDC from the wallet on arbitrum into hyperliquid for trading, by sending it to the bridge
   * contract. An amount of 0 deposits the whole wallet balance. Deposits below the bridge minimum are
   * not credited and are lost, so anything smaller is refused here.
   */
  async mtsDeposit(coin: string, network: string, amount: number) {
    try {
      this.assertArbitrumUsdc("mtsDeposit", coin, network);

      const arbitrumUsdc = this.getArbitrumUsdc();
      const balanceUnits = await arbitrumUsdc.balanceOf(this.wallet.address);

      // a deposit of the whole balance is the common case, so 0 means "everything in the wallet"
      const depositUnits = amount > 0
        ? parseUnits(this.toUsdcAmount("mtsDeposit", amount).toString(), USDC_DECIMALS)
        : balanceUnits;

      if (depositUnits > balanceUnits)
        throw { error: `[mtsDeposit] ${this.exchange} amount exceeds the wallet balance. amount=${formatUnits(depositUnits, USDC_DECIMALS)} balance=${formatUnits(balanceUnits, USDC_DECIMALS)}` };

      if (depositUnits < parseUnits(MIN_DEPOSIT_USDC.toString(), USDC_DECIMALS))
        throw { error: `[mtsDeposit] ${this.exchange} deposits below ${MIN_DEPOSIT_USDC} USDC are not credited by the bridge. amount=${formatUnits(depositUnits, USDC_DECIMALS)}` };

      const hash = await arbitrumUsdc.transfer(HYPERLIQUID_BRIDGE_ADDRESS, depositUnits);
      const receipt = await arbitrumUsdc.waitForReceipt(hash);
      if (receipt.status != "success")
        throw { error: `[mtsDeposit] ${this.exchange} deposit transaction failed. hash=${hash}` };

      const deposited = formatUnits(depositUnits, USDC_DECIMALS);
      logger.info(`[mtsDeposit] ${this.exchange} deposited ${deposited} USDC to the bridge. hash=${hash}`);

      return { hash, amount: deposited };
    } catch (error) {
      logger.error(`[mtsDeposit] error. ${this.exchange} ${coin} ${network} ${amount}`, error);
      throw error;
    }
  }

  /** Both directions run over arbitrum USDC only, so anything else is rejected before it is signed. */
  private assertArbitrumUsdc(operation: string, coin: string, network: string) {
    if (coin && coin.toUpperCase() != "USDC")
      throw { error: `[${operation}] ${this.exchange} only USDC is supported. coin=${coin}` };

    const requested = (network || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (requested && !ARBITRUM_NETWORK_NAMES.includes(requested))
      throw { error: `[${operation}] ${this.exchange} only the arbitrum network is supported. network=${network}` };
  }

  /**
   * The USDC contract on arbitrum, reached with the same wallet that trades on hyperliquid. Built on
   * demand, since only deposits touch the chain. viem's action types expect strictNullChecks, which
   * this project does not enable, so its clients are wrapped here rather than cast at each call site.
   */
  private getArbitrumUsdc() {
    const transport = http(process.env.ARBITRUM_RPC_URL || undefined);
    const publicClient: any = createPublicClient({ chain: arbitrum, transport });
    const walletClient: any = createWalletClient({ account: this.wallet, chain: arbitrum, transport });
    const contract = { address: ARBITRUM_USDC_ADDRESS, abi: erc20Abi };

    return {
      balanceOf: (owner: `0x${string}`): Promise<bigint> =>
        publicClient.readContract({ ...contract, functionName: "balanceOf", args: [owner] }),

      transfer: (to: `0x${string}`, units: bigint): Promise<`0x${string}`> =>
        walletClient.writeContract({ ...contract, functionName: "transfer", args: [to, units], chain: arbitrum, account: this.wallet }),

      waitForReceipt: (hash: `0x${string}`): Promise<{ status: string }> =>
        publicClient.waitForTransactionReceipt({ hash })
    };
  }

  private toWalletAddress(operation: string, address: string): `0x${string}` {
    if (!isAddress(address))
      throw { error: `[${operation}] ${this.exchange} invalid destination address. address=${address}` };

    return address as `0x${string}`;
  }

  private toUsdcAmount(operation: string, amount: number): number {
    const value = typeof amount == "number" ? amount : parseFloat(`${amount}`);
    if (!Number.isFinite(value) || value <= 0)
      throw { error: `[${operation}] ${this.exchange} invalid amount. amount=${amount}` };

    // USDC carries 6 decimals; more than that would not survive the conversion to base units
    return parseFloat(value.toFixed(USDC_DECIMALS));
  }

  /**
   * The id an order or cancel is sent with. Perps are identified by the coin ("HYPE"), spot markets by
   * the pair ("HYPE/USDC") whose id already includes the 10000 offset - taking the coin of a spot pair
   * would return the perp id instead and trade an entirely different market.
   */
  private getAssetId(tradeType: TradeType, symbol: string): number {
    const name = tradeType == TradeType.SPOT ? symbol : symbol.split('/')[0];
    const assetId = this.converter.getAssetId(name);
    if (assetId === undefined)
      throw { error: `[getAssetId] ${this.exchange} unknown ${tradeType} market. symbol=${symbol}` };

    return assetId;
  }

  private getSzDecimals(tradeType: TradeType, symbol: string): number {
    const name = tradeType == TradeType.SPOT ? symbol : symbol.split('/')[0];
    const szDecimals = this.converter.getSzDecimals(name);
    if (szDecimals === undefined)
      throw { error: `[getSzDecimals] ${this.exchange} unknown ${tradeType} market. symbol=${symbol}` };

    return szDecimals;
  }

  /** Rounds to the 5 significant figures and the decimal places hyperliquid accepts for the market. */
  private formatOrderPrice(tradeType: TradeType, symbol: string, price: number): string {
    if (!Number.isFinite(price) || price <= 0)
      throw { error: `[formatOrderPrice] ${this.exchange} invalid price. symbol=${symbol} price=${price}` };

    const maxDecimals = Math.max(0, (tradeType == TradeType.SPOT ? SPOT_PRICE_DECIMALS : PERP_PRICE_DECIMALS) - this.getSzDecimals(tradeType, symbol));
    const significant = parseFloat(price.toPrecision(MAX_PRICE_FIGURES));

    return this.trimTrailingZeros(significant.toFixed(maxDecimals));
  }

  /** Sizes carry exactly the market's szDecimals; anything finer is rejected by the exchange. */
  private formatOrderSize(tradeType: TradeType, symbol: string, quantity: number): string {
    const szDecimals = this.getSzDecimals(tradeType, symbol);
    const size = this.trimTrailingZeros(quantity.toFixed(szDecimals));
    if (!Number.isFinite(quantity) || parseFloat(size) <= 0)
      throw { error: `[formatOrderSize] ${this.exchange} quantity is below the minimum size of ${symbol}. quantity=${quantity}` };

    return size;
  }

  private trimTrailingZeros(value: string): string {
    return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
  }

  /** Maps an api coin ("@107", "PURR/USDC", "HYPE") onto the symbol used here. */
  private getSymbolFromCoin(coin: string): string {
    return this.spotSymbolsByPairId[coin] ?? `${coin}/USDC`;
  }

  private isSpotCoin(coin: string): boolean {
    return this.spotSymbolsByPairId[coin] != null;
  }

  async mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number) {
    try {
      if (tradeType !== TradeType.SPOT && tradeType !== TradeType.FUTURES) {
        const message = `[mtsExecuteOrder] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      // spot asset ids already carry the 10000 offset, so the pair name is what the converter needs
      const assetId = this.getAssetId(tradeType, symbol);

      // a market order carries no price of its own, so it is priced from the current one below
      var priceParam = orderType === LiquidityOrderType.MARKET ? "" : this.formatOrderPrice(tradeType, symbol, price);
      const isBuy = orderSide === LiquidityOrderSide.BUY;
      var reduceOnly = false;

      let orderTypeParam: any;
      if (orderType === LiquidityOrderType.MARKET) {
        orderTypeParam = { limit: { tif: 'Ioc' } };

        const currentPrice = Number(await getCachedCurrentPrice(this, tradeType, symbol));
        if (!Number.isFinite(currentPrice) || currentPrice <= 0)
          throw { error: `[mtsExecuteOrder] ${this.exchange} no current price for ${symbol}, cannot price a market order.` };

        // an IOC order crossing the book by 0.5% stands in for a market order
        priceParam = this.formatOrderPrice(tradeType, symbol, isBuy ? currentPrice * 1.005 : currentPrice * 0.995);
      } else if (orderType === LiquidityOrderType.LIMIT) {
        orderTypeParam = { limit: { tif: 'Gtc' } };
      } else if (orderType == LiquidityOrderType.TAKE_PROFIT_MARKET) {
        orderTypeParam = { trigger: { isMarket: true, triggerPx: priceParam, tpsl: "tp" } };
        reduceOnly = true;
      } else if (orderType == LiquidityOrderType.STOP_MARKET) {
        orderTypeParam = { trigger: { isMarket: true, triggerPx: priceParam, tpsl: "sl" } };
        reduceOnly = true;
      } else if (orderType == LiquidityOrderType.TAKE_PROFIT) {
        orderTypeParam = { trigger: { isMarket: false, triggerPx: priceParam, tpsl: "tp" } };
      } else if (orderType == LiquidityOrderType.STOP) {
        orderTypeParam = { trigger: { isMarket: false, triggerPx: priceParam, tpsl: "sl" } };
      } else {
        const message = `[mtsExecuteOrder] ${this.exchange} ${orderType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      // a stop/take-profit sent with quantity=0 means "track the whole position" rather than a fixed
      // size - that's what the hyperliquid website itself sends, via the "positionTpsl" grouping. It
      // needs sz="0" (formatOrderSize would reject that as below the minimum), and the exchange then
      // sizes and resizes the order off the live position instead of pinning it to a snapshot taken now
      const isPositionTpsl = reduceOnly && !(quantity > 0);
      const sizeParam = isPositionTpsl ? "0" : this.formatOrderSize(tradeType, symbol, quantity);

      const response = await this.exchangeClient.order({
        orders: [{
          a: assetId,
          b: isBuy,
          s: sizeParam,
          p: priceParam,
          r: reduceOnly,
          t: orderTypeParam,
        }],
        grouping: isPositionTpsl ? 'positionTpsl' : 'na',
      });

      return response;
    } catch (error) {
      logger.error(`[mtsExecuteOrder error] ${symbol} `, error);
      throw error;
    }
  }

  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0) {
    try {
      if (tradeType !== TradeType.FUTURES) {
        const message = `[mtsCloseOrder] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);

        throw { error: message };
      }

      const position = await this.getPositionToClose(tradeType, symbol, orderSide);
      const quantity = size > 0 ? Math.min(size, position.size) : position.size;
      const isBuy = orderSide === LiquidityOrderSide.BUY;

      const currentPrice = Number(await getCachedCurrentPrice(this, tradeType, symbol));
      if (!Number.isFinite(currentPrice) || currentPrice <= 0)
        throw { error: `[mtsCloseOrder] ${this.exchange} no current price for ${symbol}, cannot price a market order.` };

      // a reduce-only IOC order crossing the book by 0.5% closes like a market order without needing margin
      const response = await this.exchangeClient.order({
        orders: [{
          a: this.getAssetId(tradeType, symbol),
          b: isBuy,
          s: this.formatOrderSize(tradeType, symbol, quantity),
          p: this.formatOrderPrice(tradeType, symbol, isBuy ? currentPrice * 1.005 : currentPrice * 0.995),
          r: true,
          t: { limit: { tif: 'Ioc' } },
        }],
        grouping: 'na',
      });

      return response;
    } catch (error) {
      logger.error(`[mtsCloseOrder error] ${this.exchange} ${tradeType} ${symbol} ${orderSide} ${size}`, error);
      throw error;
    }
  }

  async mtsGetPositions(tradeType: TradeType, symbol: string): Promise<LiquidityPosition[]> {
    try {
      if (tradeType !== TradeType.FUTURES) {
        const message = `[mtsGetPositions] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      const userState = await this.infoClient!.clearinghouseState({
        user: this.wallet.address,
      });

      if (!userState.assetPositions || userState.assetPositions.length == 0) {
        return [];
      }

      const liquidityPositions: LiquidityPosition[] = [];

      for (const position of userState.assetPositions) {
        const liquidityPosition = convertHyperliquidFuturesPosition(position.position);
        if (liquidityPosition != null && (!symbol || liquidityPosition.symbol == symbol)) {
          const symbolData = this.mtsGetSymbolInfo(tradeType, liquidityPosition.symbol);
          
          liquidityPosition.marketPrice = parseFloat(liquidityPosition.marketPrice.toFixed(Math.max(0, symbolData.pricePrecision - 1)));
          liquidityPositions.push(liquidityPosition);
        }
      }

      return liquidityPositions;
    } catch (error) {
      logger.error(`[mtsGetPositions] error. ${this.exchange} ${tradeType} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetOpenOrders(tradeType: TradeType, symbol: string) {
    try {
      if (tradeType !== TradeType.SPOT && tradeType !== TradeType.FUTURES) {
        const message = `[mtsGetOpenOrders] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      const openOrders = await this.infoClient!.frontendOpenOrders({
        user: this.wallet.address,
      });

      const liquidityOrders: LiquidityOrder[] = [];
      for (const order of openOrders) {
        if ((tradeType == TradeType.SPOT) != this.isSpotCoin(order.coin))
          continue;

        const liquidityOrder = convertHyperliquidOrdersToLiquidityOrder(order, this.getSymbolFromCoin(order.coin));
        if (liquidityOrder != null && (!symbol || liquidityOrder.symbol == symbol))
          liquidityOrders.push(liquidityOrder);
      }

      return liquidityOrders;
    } catch (error) {
      logger.error(`[mtsGetOpenOrders error]`, error);
      throw error;
    }
  }

  async mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string) {
    try {
      if (tradeType !== TradeType.SPOT && tradeType !== TradeType.FUTURES) {
        const message = `[mtsGetOrderById] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      const openOrders = await this.infoClient!.frontendOpenOrders({
        user: this.wallet.address,
      });

      for (const order of openOrders) {
        if ((tradeType == TradeType.SPOT) != this.isSpotCoin(order.coin))
          continue;

        const liquidityOrder = convertHyperliquidOrdersToLiquidityOrder(order, this.getSymbolFromCoin(order.coin));
        if ((!symbol || liquidityOrder.symbol == symbol) && (!orderId || liquidityOrder.orderId == orderId))
          return liquidityOrder;
      }

      return null;
    } catch (error) {
      logger.error(`[mtsGetOrderById error]`, error);
      throw error;
    }
  }

  async mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo: boolean) {
    try {
      if (tradeType !== TradeType.SPOT && tradeType !== TradeType.FUTURES) {
        const message = `[mtsCancelOrder] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      const assetId = this.getAssetId(tradeType, symbol);
      const response = await this.exchangeClient.cancel({
        cancels: [ { a: assetId, o: orderId } ],
      });

      return response;
    } catch (error) {
      logger.error(`[mtsCancelOrder error] ${this.exchange} ${tradeType} ${symbol} ${orderId}`, error);
      throw error;
    }
  }

  async mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo: boolean) {
    try {
      if (tradeType !== TradeType.SPOT && tradeType !== TradeType.FUTURES) {
        const message = `[mtsCancelAllOrders] ${this.exchange} ${tradeType} is not supported.`;
        logger.error(message);
        
        throw { error: message };
      }

      const openOrders = await this.mtsGetOpenOrders(tradeType, symbol);
      if (openOrders.length == 0) {
        return;
      }

      const cancels = [];
      for (const order of openOrders) {
        if (symbol && order.symbol != symbol)
          continue;

        cancels.push({ a: this.getAssetId(tradeType, order.symbol), o: order.orderId });
      }

      return await this.exchangeClient.cancel({ cancels });
    } catch (error) {
      logger.error(`[mtsCancelAllOrders error] ${this.exchange} ${tradeType} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetFuturesUserTrades(symbol: string, limit: number) {
    try {
      const trades = await this.infoClient!.userFills({
        user: this.wallet.address,
      });

      const liquidityTrades = [];
      const coin = symbol ? symbol.split('/')[0] : "";
      for (var trade of trades) {
        if (symbol && coin != trade.coin)
          continue;

        const liquidityTrade = convertHyperliquidUserTrade(trade);        
        liquidityTrades.push(liquidityTrade);

        if (limit > 0 && liquidityTrades.length >= limit)
          break;
      }

      return liquidityTrades;
    } catch (error) {
      logger.error(`[mtsGetFuturesUserTrades error] ${this.exchange} ${symbol} `, error);
      throw error;
    }
  }

  async mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl> {
    throw new Error('Method not implemented.');
  }
}
