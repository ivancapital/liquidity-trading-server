import { LiquidityOrderSide, LiquidityOrderType, LiquidityOrderStatus } from "./enums"

export type LiquidityPosition = {
  symbol: string,
  size: number,
  amount: number,
  side: LiquidityOrderSide,
  entryPrice: number,
  marketPrice: number,
  liquidationPrice: number,
  unRealizedProfit: number,
  maxNotionalValue: number,
  leverage: number,
  updateTime: number,
}

export type LiquidityOrder = {
  orderId: string,
  symbol: string,
  status: LiquidityOrderStatus,
  clientOrderId: string
  price: number,
  originalSize: number,
  filledSize: number,
  side: LiquidityOrderSide,
  updateTime: number,
}

export type LiquidityFuturesOrder = {
  orderId: string,
  symbol: string,
  status: LiquidityOrderStatus,
  type: LiquidityOrderType,
  clientOrderId: string
  price: number,
  stopPrice: number,
  originalSize: number,
  filledSize: number,
  side: LiquidityOrderSide,
  updateTime: number,
}

export type LiquidityFuturesTrade = {
  id: string,
  orderId: string,
  symbol: string,
  side: LiquidityOrderSide,
  price: number,
  size: number,
  quoteSize: number,
  profit: number,
  commission: number,
  time: number,
}

export type LiquidityFuturesPnl = {
  today: number,
  recent7Days: number,
  recent30Days: number,
  recent60Days: number,
  recent90Days: number,
  recent180Days: number,
  recent365Days: number,
  allTime: number,
}
