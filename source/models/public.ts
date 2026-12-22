import { ExchangeType, Timeframe, TradeType } from "./enums";

export type BarEventCallback = (exchange: ExchangeType, tradeType: TradeType, symbol: string, timeframe: Timeframe, bar: Bar, isNew: boolean) => any;
export type TickEventCallback = (exchange: ExchangeType, tradeType: TradeType, symbol: string, tick: Tick) => any;

export type Bar = {
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
  timestamp: number,
}

export type Tick = {
  askPrice1: number,
  askPrice2: number,
  askPrice3: number,
  bidPrice1: number,
  bidPrice2: number,
  bidPrice3: number,
  askVolume1: number,
  askVolume2: number,
  askVolume3: number,
  bidVolume1: number,
  bidVolume2: number,
  bidVolume3: number,
  timestamp: number
}

export type LiquiditySymbol = {
  symbol: string,
  baseAsset: string,
  quoteAsset: string,
  pricePrecision: number,
  quantityPrecision: number,
  maxOrderQuantity: number,
  minOrderQuantity: number,
  minQuoteAmount: number
}