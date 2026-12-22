import { ExchangeType, LiquidityOrderSide, Timeframe, TradeType } from "./enums"
import { Tick } from "./public"

export type TradingPair = {
  exchange1: ExchangeType,
  symbol1: string,
  baseAsset1: string,
  tradeType1: TradeType,
  symbolTimeframes1: Timeframe[],
  tradingFee1: number,
  maxSpread1: number,
  exchange2: ExchangeType,
  symbol2: string,
  baseAsset2: string,
  tradeType2: TradeType,
  symbolTimeframes2: Timeframe[],
  tradingFee2: number,
  maxSpread2: number,
  expireDate: string,
  ignoreTickDiff: number,
  maPeriod: number,
  tradeAmount: number,
  tradeSize: number,
  middle: number,
  tp: number,
  sl: number,
  maxTradeCount: number,
  running: boolean,
  data: any
}

export type BBTrendSymbol = {
  exchange: ExchangeType,
  symbol: string,
  baseAsset: string,
  tradeType: TradeType,
  timeframe: Timeframe[],
  tradeAmount: number,
  sizePrecision: number,
  leverage: number,
  buySellMode: BuySellMode,
  bbPeriod: number,
  bbDeviations: number,
  trendPeriod: number,
  trendSerie: number[],
  tp: number,
  slBBHeight: number,
  bbHeightChange: number,
  maxPrevBBHeight: number,
  running: boolean,
  ticks: Tick[],
  ignoreTickDiff: number,
  prevMACrossIndex: number,
  prevBBHeight: number,
  prevClose: number,
  lastBarTime: number,
  hasPosition: boolean,
  bbSerie: number[],
  orderSide: LiquidityOrderSide,
  orderSize: number,
  orderPrice: number,
  tradeCount: number,
  errorCount: number,
}

export enum BuySellMode {
  BUY = 0,
  SELL = 1,
  BOTH = 2,
}

export enum Strategy {
  BB_UP_TREND = 'bb up trend',
  PAIR_TRADING_OKX = 'pair-trading-okx',
}