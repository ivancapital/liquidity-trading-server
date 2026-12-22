
export enum ExchangeType {
  BINANCE = "binance",
  MEXC = "mexc",
  OKX = "okx",
  KRAKEN = "kraken",
  HYPERLIQUID = "hyperliquid",
  BYBIT = "bybit",
  COINBASE = "coinbase",
  GATE = "gate",
  BITGET = "bitget",
  BINGX = "bingx",
  LBANK = "lbank",
  CRYPTOCOM = "cryptocom",
  KUCOIN = "kucoin",
  LIGHTER = "lighter",
  ASTER = "aster",
  EDGEX = "edgex",
  PARADEX = "paradex",
}

export enum TradeType {
  SPOT = "spot",
  CROSS_MARGIN = "cross_margin",
  ISOLATED_MARGIN = "isolated_margin",
  FUTURES = "futures",
  DELIVERY = "delivery",
  UNKNOWN = "unknown",
}

export enum Timeframe {
  M1 = 60,
  M5 = 300,
  M15 = 900,
  M30 = 1800,
  H1 = 3600,
  H2 = 7200,
  H4 = 14400,
  H6 = 21600,
  H12 = 43200,
  D1 = 86400,
}

export enum PriceType {
  OPEN = 0,
  HIGH,
  LOW,
  CLOSE,
}

export enum PairSerieTransform {
  SPREAD = 0,
  SELF_SPREAD,
  SPREAD_PERCENT,
  NORMALIZED_PRICE_INDEX,
  NORMALIZED_SPREAD,
  LOG_PRICE_SPREAD,
  LOG_SPREAD,
  LOG_SPREAD_WITHOUT_AVERAGE,
  AB_RATE,
  AB_RATE_SPREAD
}

export enum CCType {
  DEFAULT = 0,
  BETA,
  AUTO_CC_OPTIMIZED,
  PVALUE_OPTIMIZED,
  CUSTOM
};

export enum LiquidityOrderSide {
  BUY = 'BUY',
  SELL = 'SELL',
  BOTH = 'BOTH',
}

export enum LiquidityOrderType {
  MARKET = 'MARKET',
  LIMIT = 'LIMIT',
  STOP = 'STOP',
  TAKE_PROFIT = 'TAKE_PROFIT',
  STOP_MARKET = 'STOP_MARKET',
  TAKE_PROFIT_MARKET = 'TAKE_PROFIT_MARKET',
  TRAILING_STOP_MARKET = 'TRAILING_STOP_MARKET',
  NONE = '',
}

export enum LiquidityPositionStatus {
  OPEN = 'OPEN',
  CLOSE = 'CLOSE',
  FORCE_CLOSE = 'FORCE CLOSE',
}

export enum LiquidityOrderStatus {
  CANCELED = 'CANCELED',
  EXPIRED = 'EXPIRED',
  FILLED = 'FILLED',
  NEW = 'NEW',
  PARTIALLY_FILLED = 'PARTIALLY_FILLED',
  PENDING_CANCEL = 'PENDING_CANCEL',
  REJECTED = 'REJECTED',
}

export enum LiquiditySideEffectType {
  NO_SIDE_EFFECT = 'NO_SIDE_EFFECT',
  MARGIN_BUY = 'MARGIN_BUY',
  AUTO_REPAY = 'AUTO_REPAY',
}

export enum PriceMode {
  TICK_MODE,
  AVERAGE_MODE,
}

export enum LiquidityLogLevel {
  DEBUG = 'DEBUG',
  INFO = 'INFO',
  WARNING = 'WARNING',
  ERROR = 'ERROR',
}
