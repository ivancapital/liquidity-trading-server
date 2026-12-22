
export type LiquiditySpotAccount = {
  asset: string,
  free: number,
  locked: number,
  enabled: boolean,
}

export type LiquidityCrossMarginAccount = {
  asset: string,
  free: number,
  locked: number,
  borrowed: number,
  interest: number,
  netAsset: number,
}

export type LiquidityIsolatedMarginAccount = {
  symbol: string,
  marginLevel: number,
  indexPrice: number,
  liquidatePrice: number
  baseBorrowed: number,
  baseFree: number,
  baseInterest: number,
  baseLocked: number,
  baseTotalAsset: number,
  quoteBorrowed: number,
  quoteFree: number,
  quoteInterest: number,
  quoteLocked: number,
  quoteTotalAsset: number,
  enabled: boolean,
}

export type LiquidityFuturesAccount = {
  asset: string,
  balance: number,
  crossWalletBalance: number,
  crossUnPnl: number,
  availableBalance: number,
  maxWithdrawAmount: number,
  enabled: boolean,  
}

export type LiquidityFuturesAccountDetails = {
  totalInitialMargin: number
  totalMaintMargin: number
  totalWalletBalance: number
  totalUnrealizedProfit: number
  totalMarginBalance: number
  totalPositionInitialMargin: number
  totalOpenOrderInitialMargin: number
  totalCrossWalletBalance: number
  totalCrossUnPnl: number
  availableBalance: number
  maxWithdrawAmount: number 
}