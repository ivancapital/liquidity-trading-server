import { updateAllPrices } from "../../global/cache";
import { ExchangeType, TradeType, Timeframe, LiquidityOrderSide, LiquidityOrderType, LiquidityLogLevel } from "../../models/enums";
import { LiquiditySymbol, Bar, Tick, BarEventCallback, TickEventCallback } from "../../models/public";
import { ExecutionScript } from "../../models/script";
import { LiquidityFuturesPnl, LiquidityPosition } from "../../models/trade";
import { logger } from "../../monitor/logger";
import { mtsExecuteScript } from "../../scripts/execute";
import { normalizeScriptValue } from "../../scripts/language";
import { getCurrentTimeString } from "../../utils/utilsHelper";
import { broadcastDataToSocketClients, EXECUTION_SCRIPT_EVENT } from "../socket-api";
import { MAX_BAR_COUNT, MAX_TICK_COUNT } from "..";

// scripts run no more often than this, whatever interval the client sends
const MIN_SCRIPT_INTERVAL_SECONDS = 1;
// prices fetched by another script within this window are reused
const SCRIPT_PRICE_MAX_AGE = 1000;
// logs are sent to clients on every run, so keep only the latest ones
const MAX_SCRIPT_LOG_COUNT = 1000;

type BarCache = { [key: string]: Bar[] };
type TickCache = { [symbol: string]: Tick[] };

/** One execution loop: the script it runs, its pending timer and whether an iteration is in flight. */
type ScriptLoop = { script: ExecutionScript, timer: NodeJS.Timeout | null, executing: boolean };

/**
 * Common contract and shared state for exchange adapters.
 * Spot and margin trade types share the spot market data; futures has its own.
 */
export abstract class LiquidityTradeBase {
  abstract exchange: ExchangeType;

  options;
  sessionId: string;
  executionScripts: { [key: string]: ExecutionScript } = {};
  // one loop per script id, so a script never runs twice per interval and can be restarted after a stop
  private readonly scriptLoops = new Map<string, ScriptLoop>();

  protected spotSymbols: LiquiditySymbol[] = [];
  protected futuresSymbols: LiquiditySymbol[] = [];
  protected spotTicks: TickCache = {};
  protected futuresTicks: TickCache = {};
  protected spotBars: BarCache = {};
  protected futuresBars: BarCache = {};
  protected barEvents: BarEventCallback[] = [];
  protected tickEvents: TickEventCallback[] = [];
  protected initSuccess = false;
  // quote streams / polls already running on this instance
  private subscriptions = new Set<string>();

  constructor (options: any, sessionId: string = "") {
    this.options = options;
    this.sessionId = sessionId;
  }

  // service
  abstract mtsStartService(): Promise<void>;
  abstract mtsStopService(): Promise<void>;

  // quote
  abstract mtsSubscribeQuote(tradeType: TradeType, symbol: string, timeframes: Timeframe[]): Promise<boolean>;
  abstract mtsGetAllPrices(tradeType: TradeType): Promise<{ [symbol: string]: any }>;
  abstract mtsGetBarsWithoutSubscription(tradeType: TradeType, symbol: string, timeframe: number): Promise<Bar[]>;
  abstract mtsGetOrderBook(tradeType: TradeType, symbol: string): Promise<any>;

  // account
  abstract mtsGetAccountInfo(tradeType: TradeType, symbol: string, asset: string): Promise<any>;
  abstract mtsGetAccountDetails(tradeType: TradeType, symbols: string): Promise<any>;
  abstract mtsGetFuturesLeverage(symbol: string): Promise<any>;
  abstract mtsSetFuturesLeverage(symbol: string, leverage: number): Promise<any>;
  abstract mtsTransfer(type: string, asset: string, amount: string): Promise<any>;
  abstract mtsWithdraw(coin: string, network: string, address: string, amount: number): Promise<any>;

  /** Moves funds from an external wallet into the exchange. Only exchanges funded on-chain implement it. */
  async mtsDeposit(coin: string, network: string, amount: number): Promise<any> {
    throw { error: `[mtsDeposit] ${this.exchange} deposits are not supported.` };
  }

  // order
  abstract mtsExecuteOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, orderType: LiquidityOrderType, price: number, quantity: number, amount: number): Promise<any>;
  abstract mtsGetPositions(tradeType: TradeType, symbol: string): Promise<LiquidityPosition[]>;

  /**
   * Closes (part of) an open position with a reduce-only market order, so it needs no free margin.
   * Assumes one-way position mode. orderSide is the side of the closing order (SELL closes a long),
   * and size = 0 closes the whole position.
   */
  async mtsCloseOrder(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide, size: number = 0): Promise<any> {
    throw { error: `[mtsCloseOrder] ${this.exchange} close orders are not supported.` };
  }

  /** Finds the position an order on orderSide would close (a SELL closes a long). */
  protected async getPositionToClose(tradeType: TradeType, symbol: string, orderSide: LiquidityOrderSide): Promise<LiquidityPosition> {
    const positionSide = orderSide == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
    const positions = await this.mtsGetPositions(tradeType, symbol) || [];
    const position = positions.find(p => p.symbol == symbol && p.side == positionSide && p.size > 0);
    if (!position)
      throw { error: `[mtsCloseOrder] ${this.exchange} no open ${positionSide} position to close. ${tradeType} ${symbol}` };

    return position;
  }
  abstract mtsGetOpenOrders(tradeType: TradeType, symbol: string): Promise<any[]>;
  abstract mtsGetOrderById(tradeType: TradeType, symbol: string, orderId: string): Promise<any>;
  abstract mtsCancelOrder(tradeType: TradeType, symbol: string, orderId: string, isAlgo?: boolean): Promise<any>;
  abstract mtsCancelAllOrders(tradeType: TradeType, symbol: string, isAlgo?: boolean): Promise<any>;
  abstract mtsGetFuturesUserTrades(symbol: string, limit: number): Promise<any[]>;
  abstract mtsGetFuturesPnl(): Promise<LiquidityFuturesPnl>;

  // quote (shared)
  mtsGetSymbolList(tradeType: TradeType): string[] {
    return (this.getSymbolCache(tradeType) || []).map(s => s.symbol);
  }

  mtsGetSymbolInfo(tradeType: TradeType, symbol: string): LiquiditySymbol {
    const symbols = this.getSymbolCache(tradeType);
    if (!symbols) {
      const error = `[mtsGetSymbolInfo] unsupported trade type. exchange=${this.exchange} type=${tradeType}`;
      logger.error(error);
      throw error;
    }

    const exchangeSymbol = this.normalizeSymbol(tradeType, symbol);
    return symbols.find(s => s.symbol == exchangeSymbol);
  }

  mtsGetBars(tradeType: TradeType, symbol: string, timeframe: Timeframe, count: number, start: number): Bar[] {
    const bars = this.getBarCache(tradeType)?.[this.getBarKey(this.normalizeSymbol(tradeType, symbol), timeframe)];
    if (!bars)
      return [];

    const length = bars.length;
    const startIndex = count == 0 ? 0 : Math.max(length - count - start, 0);

    return bars.slice(startIndex, length - start);
  }

  mtsGetTicks(tradeType: TradeType, symbol: string): Tick[] {
    return this.getTickCache(tradeType)?.[this.normalizeSymbol(tradeType, symbol)];
  }

  /**
   * Maps a symbol sent by a client onto the name the exchange uses for that market. Exchanges that
   * name the same market differently per market type (MEXC: BTCUSDT spot, BTC_USDT futures) override this.
   */
  protected normalizeSymbol(tradeType: TradeType, symbol: string): string {
    return symbol;
  }

  // event
  mtsAddBarEvent(callback: BarEventCallback) {
    this.barEvents.push(callback);
  }

  mtsAddTickEvent(callback: TickEventCallback) {
    this.tickEvents.push(callback);
  }

  protected isSpotMarket(tradeType: TradeType) {
    return tradeType == TradeType.SPOT || tradeType == TradeType.CROSS_MARGIN || tradeType == TradeType.ISOLATED_MARGIN;
  }

  protected getSymbolCache(tradeType: TradeType): LiquiditySymbol[] {
    if (this.isSpotMarket(tradeType))
      return this.spotSymbols;

    return tradeType == TradeType.FUTURES ? this.futuresSymbols : null;
  }

  protected getBarCache(tradeType: TradeType): BarCache {
    if (this.isSpotMarket(tradeType))
      return this.spotBars;

    return tradeType == TradeType.FUTURES ? this.futuresBars : null;
  }

  protected getTickCache(tradeType: TradeType): TickCache {
    if (this.isSpotMarket(tradeType))
      return this.spotTicks;

    return tradeType == TradeType.FUTURES ? this.futuresTicks : null;
  }

  protected getBarKey(symbol: string, timeframe: Timeframe) {
    return `${symbol}.${timeframe}`;
  }

  protected getMarketType(tradeType: TradeType) {
    return this.isSpotMarket(tradeType) ? TradeType.SPOT : tradeType;
  }

  /** Prepares the tick cache of a subscribed symbol. Existing ticks are kept when several strategies subscribe. */
  protected initQuoteSubscription(tradeType: TradeType, symbol: string) {
    this.getTickCache(tradeType)[symbol] ??= [];
  }

  /**
   * Marks a quote stream as subscribed. Returns false when it already is, so strategies sharing an
   * instance do not open duplicate websockets or polling timers.
   */
  protected claimSubscription(tradeType: TradeType, symbol: string, stream: Timeframe | "tick"): boolean {
    const key = `${this.getMarketType(tradeType)}|${symbol}|${stream}`;
    if (this.subscriptions.has(key))
      return false;

    this.subscriptions.add(key);
    return true;
  }

  protected releaseSubscription(tradeType: TradeType, symbol: string, stream: Timeframe | "tick") {
    this.subscriptions.delete(`${this.getMarketType(tradeType)}|${symbol}|${stream}`);
  }

  /** Replaces or appends the latest bar and notifies bar listeners. */
  protected updateBar(tradeType: TradeType, symbol: string, timeframe: Timeframe, bar: Bar) {
    const cache = this.getBarCache(tradeType);
    const key = this.getBarKey(symbol, timeframe);
    const bars = cache[key] ??= [];
    const lastBar = bars[bars.length - 1];
    var isNew = false;

    if (!lastBar || bar.timestamp > lastBar.timestamp) {
      bars.push(bar);
      if (bars.length > MAX_BAR_COUNT)
        bars.shift();

      isNew = true;
    } else {
      bars[bars.length - 1] = bar;
    }

    for (const callback of this.barEvents) {
      callback(this.exchange, this.getMarketType(tradeType), symbol, timeframe, bar, isNew);
    }
  }

  /** Stores a tick and notifies tick listeners. */
  protected addTick(tradeType: TradeType, symbol: string, tick: Tick) {
    if (!tick || tick.askPrice1 == 0 || tick.bidPrice1 == 0)
      return;

    const cache = this.getTickCache(tradeType);
    const ticks = cache[symbol] ??= [];

    ticks.push(tick);
    if (ticks.length > MAX_TICK_COUNT)
      ticks.shift();

    const marketType = this.getMarketType(tradeType);
    for (const callback of this.tickEvents) {
      callback(this.exchange, marketType, symbol, tick);
    }
  }

  // scripts
  getAllExecutionScripts() {
    return Object.values(this.executionScripts);
  }

  getExecutionScriptById(id: string) {
    return this.executionScripts[id];
  }

  runExecutionScript(script: ExecutionScript) {
    logger.info(`run ${this.exchange} ${script.id} script.`);

    // the previous script with the same id is stopped; an iteration of it that is in flight ends on its own
    const previous = this.executionScripts[script.id];
    if (previous && previous !== script)
      this.cancelScriptLoop(previous);

    script.running = true;
    script.errorCount = 0;
    script.trades = [];
    script.logs = [];
    script.variables = {};

    this.executionScripts[script.id] = script;
    this.startScriptLoop(script);

    return script;
  }

  removeExecutionScript(scriptId: string) {
    logger.info(`remove ${this.exchange} ${scriptId} script.`);

    // stop the loop too, otherwise a removed script keeps trading invisibly
    if (this.executionScripts[scriptId])
      this.cancelScriptLoop(this.executionScripts[scriptId]);

    delete this.executionScripts[scriptId];
  }

  stopExecutionScript(scriptId: string) {
    if (!this.executionScripts[scriptId])
      return false;

    logger.info(`stop ${this.exchange} ${scriptId} script.`);
    this.cancelScriptLoop(this.executionScripts[scriptId]);

    return true;
  }

  /** Enables or disables a script. A disabled script's loop ends; enabling it again starts a new loop. */
  enableExecutionScript(scriptId: string, enabled: boolean) {
    const script = this.executionScripts[scriptId];
    if (!script)
      return null;

    if (enabled) {
      script.running = true;
      this.startScriptLoop(script);
    } else {
      this.cancelScriptLoop(script);
    }

    return script;
  }

  setExecutionScriptSymbols(scriptId: string, symbols: string[]) {
    if (!this.executionScripts[scriptId])
      return null;

    this.executionScripts[scriptId].symbols = symbols;

    return this.executionScripts[scriptId];
  }

  addExecutionScriptSymbols(scriptId: string, symbols: string[]) {
    const script = this.executionScripts[scriptId];
    if (!script)
      return null;

    for (const symbol of symbols) {
      if (!script.symbols.includes(symbol))
        script.symbols.push(symbol);
    }

    return script;
  }

  removeExecutionScriptSymbols(scriptId: string, symbols: string[]) {
    const script = this.executionScripts[scriptId];
    if (!script)
      return null;

    script.symbols = script.symbols.filter(symbol => !symbols.includes(symbol));

    return script;
  }

  getExecutionScriptVariables(scriptId: string) {
    if (!this.executionScripts[scriptId])
      return null;

    return this.executionScripts[scriptId].variables;
  }

  setExecutionScriptVariables(scriptId: string, variables: string) {
    const script = this.executionScripts[scriptId];
    if (!script)
      return false;

    const data = JSON.parse(variables);

    // values arrive as text from the UI; numbers and booleans are restored so scripts can calculate with them
    for (const key of Object.keys(data)) {
      if (script.variables[key] != null)
        script.variables[key] = normalizeScriptValue(data[key]);
    }

    return true;
  }

  /** Called by adapters when their service stops. */
  protected deinitialize() {
    for (const script of Object.values(this.executionScripts))
      this.cancelScriptLoop(script);

    this.subscriptions.clear();
  }

  // ---------------------------------------------------------------------------------------------
  // execution loop
  // ---------------------------------------------------------------------------------------------

  /** Starts the loop of a running script unless one is already scheduled or executing for it. */
  private startScriptLoop(script: ExecutionScript) {
    const current = this.scriptLoops.get(script.id);
    if (current?.script === script)
      return;

    // a loop of a replaced script object: its pending run is dropped, an iteration in flight ends on its own
    if (current)
      this.cancelScriptLoop(current.script);

    const loop: ScriptLoop = { script, timer: null, executing: false };
    this.scriptLoops.set(script.id, loop);

    this.executeScript(loop);
  }

  /**
   * Marks the script as not running and drops its pending run. An iteration that is in flight finishes,
   * sees the flag and does not reschedule itself.
   */
  private cancelScriptLoop(script: ExecutionScript) {
    script.running = false;

    const loop = this.scriptLoops.get(script.id);
    if (!loop || loop.script !== script)
      return;

    if (loop.timer != null) {
      clearTimeout(loop.timer);
      loop.timer = null;
    }

    // an executing loop stays registered until its iteration ends, so enabling meanwhile does not start a second one
    if (!loop.executing)
      this.scriptLoops.delete(script.id);
  }

  private async executeScript(loop: ScriptLoop) {
    const script = loop.script;
    loop.timer = null;

    if (!script.running || this.scriptLoops.get(script.id) !== loop) {
      this.finishScriptLoop(loop);
      return;
    }

    loop.executing = true;

    try {
      await updateAllPrices(this, script.tradeType, SCRIPT_PRICE_MAX_AGE);

      var executedCount = 0;
      var failed = false;

      for (const symbol of script.symbols) {
        const response = await mtsExecuteScript(this, script, symbol);
        if (response.error) {
          this.handleScriptError(script, response.error);
          failed = true;
          break;
        }

        executedCount += response.executedCount;
      }

      // errors are counted consecutively: a run without errors clears the count
      if (!failed)
        script.errorCount = 0;

      this.trimScriptLogs(script);

      if (!script.running || executedCount > 0) {
        if (!script.running) {
          const log = `[${script.id}] script has been disabled.`;
          script.logs.push({ time: getCurrentTimeString(), level: LiquidityLogLevel.WARNING, log });
          logger.warn(log);
        }

        this.broadcastScript(script);
      }
    } catch (error) {
      this.handleScriptError(script, error);
    } finally {
      // whatever happened above, the loop either continues or is cleaned up; it never dies silently
      loop.executing = false;

      if (script.running && this.scriptLoops.get(script.id) === loop) {
        const interval = Math.max(Number(script.interval) || 0, MIN_SCRIPT_INTERVAL_SECONDS);
        loop.timer = setTimeout(() => this.executeScript(loop), interval * 1000);
      } else {
        this.finishScriptLoop(loop);
      }
    }
  }

  private finishScriptLoop(loop: ScriptLoop) {
    if (this.scriptLoops.get(loop.script.id) === loop)
      this.scriptLoops.delete(loop.script.id);
  }

  private trimScriptLogs(script: ExecutionScript) {
    if (script.logs.length > MAX_SCRIPT_LOG_COUNT)
      script.logs.splice(0, script.logs.length - MAX_SCRIPT_LOG_COUNT);
  }

  private broadcastScript(script: ExecutionScript) {
    try {
      broadcastDataToSocketClients(EXECUTION_SCRIPT_EVENT, { sessionId: this.sessionId, script });
    } catch (error) {
      logger.error(`[broadcastScript] ${this.exchange} ${script.id} broadcast failed. `, error);
    }
  }

  /** Records a script error and stops the script when the consecutive error count passes its limit. Never throws. */
  private handleScriptError(script: ExecutionScript, error) {
    try {
      script.errorCount++;

      const stop = script.errorCount > script.maxErrorCount;
      const time = getCurrentTimeString();
      const log = `[${script.id}] script encountered an error. ${stop ? "script stopped by reaching max error count." : ""} error count = ${script.errorCount} max error count = ${script.maxErrorCount} ${error}`;
      script.logs.push({ time, level: LiquidityLogLevel.ERROR, log });
      logger.error(log);

      if (stop)
        script.running = false;

      this.trimScriptLogs(script);
      this.broadcastScript(script);
    } catch (handlerError) {
      logger.error(`[handleScriptError] ${this.exchange} ${script.id} error handling failed. `, handlerError);
    }
  }
}
