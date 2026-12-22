
import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, Timeframe, TradeType } from "../models/enums";
import { BBTrendSymbol, BuySellMode } from "../models/strategy";

export const getBBTrendSymbols = () => symbols;

// input parameters
const symbols: BBTrendSymbol[] = [
  {
    exchange: ExchangeType.BINANCE,
    symbol: "SOLUSDT",
    baseAsset: "USDT",
    tradeType: TradeType.FUTURES,
    timeframe: [Timeframe.H1], // H1
    tradeAmount: 10000, // 20000
    sizePrecision: 0,
    leverage: 10,
    buySellMode: BuySellMode.BUY,
    tp: 30, // 35
    slBBHeight: 90, // 100
    bbPeriod: 21,
    bbDeviations: 2,
    trendPeriod: 1500, // 1500
    trendSerie: [],
    bbHeightChange: 200, // 200
    maxPrevBBHeight: 20,
    running: false,
    ticks: [],
    ignoreTickDiff: 0.5,
    prevMACrossIndex: -1,
    prevBBHeight: 0,
    prevClose: 0,
    lastBarTime: 0,
    hasPosition: false,
    bbSerie: [],
    orderSide: LiquidityOrderSide.BUY,
    orderSize: 0,
    orderPrice: 0,
    tradeCount: 0,
    errorCount: 0,
  },
  {
    exchange: ExchangeType.BINANCE,
    symbol: "INJUSDT",
    baseAsset: "USDT",
    tradeType: TradeType.FUTURES,
    timeframe: [Timeframe.H1], // H1
    tradeAmount: 10000, // 20000
    sizePrecision: 1,
    leverage: 10,
    buySellMode: BuySellMode.BUY,
    bbPeriod: 21,
    bbDeviations: 2,
    trendPeriod: 1500, // 1500
    trendSerie: [],
    tp: 3, // 35
    slBBHeight: 90, // 100
    bbHeightChange: 200, // 200
    maxPrevBBHeight: 20,
    running: false,
    ticks: [],
    ignoreTickDiff: 0.3,
    prevMACrossIndex: -1,
    prevBBHeight: 0,
    prevClose: 0,
    lastBarTime: 0,
    hasPosition: false,
    bbSerie: [],
    orderSide: LiquidityOrderSide.BUY,
    orderSize: 0,
    orderPrice: 0,
    tradeCount: 0,
    errorCount: 0,
  }
];
