import { LiquidityFuturesOrder, LiquidityFuturesTrade, LiquidityOrder, LiquidityPosition } from "../models/trade";
import { ExchangeType, LiquidityOrderSide, LiquidityOrderStatus, LiquidityOrderType, Timeframe } from "../models/enums";
import { AccountPosition, AlgoOrderDetailsResult, AlgoOrderListItem, OrderDetails, OrderFill, OrderListItem, OrderResult as OkxOrderResult } from "okx-api";
import { Bar, LiquiditySymbol, Tick } from "../models/public";

// best three levels, skipping empty (zero price / quantity) levels at the top of the book
const getTopLevels = (levels: any[][]): any[][] => {
  const start = levels.findIndex(level => parseFloat(level[0]) != 0 && parseFloat(level[1]) != 0);

  return start < 0 ? [] : levels.slice(start, start + 3);
}

const levelValue = (levels: any[][], index: number, field: number) => index < levels.length ? parseFloat(levels[index][field]) : 0;

const convertLevelsToTick = (asks: any[][], bids: any[][], timestamp: number): Tick => ({
  askPrice1: levelValue(asks, 0, 0),
  askPrice2: levelValue(asks, 1, 0),
  askPrice3: levelValue(asks, 2, 0),
  bidPrice1: levelValue(bids, 0, 0),
  bidPrice2: levelValue(bids, 1, 0),
  bidPrice3: levelValue(bids, 2, 0),
  askVolume1: levelValue(asks, 0, 1),
  askVolume2: levelValue(asks, 1, 1),
  askVolume3: levelValue(asks, 2, 1),
  bidVolume1: levelValue(bids, 0, 1),
  bidVolume2: levelValue(bids, 1, 1),
  bidVolume3: levelValue(bids, 2, 1),
  timestamp
});

export const convertBinanceMarketDepthToTick = (depth: any) : Tick => {
  return convertLevelsToTick(getTopLevels(depth.a), getTopLevels(depth.b), depth.E);
}

// the futures stream is read with bids in reverse order (best bid last)
export const convertBinanceFuturesDepthToTick = (depth: any) : Tick => {
  return convertLevelsToTick(getTopLevels(depth.a), getTopLevels([...depth.b].reverse()), depth.E);
}

export const convertBinanceSymbolInfo = (data) : LiquiditySymbol => {
  const filter = data.filters.find(f => f.filterType == 'MARKET_LOT_SIZE');

  const liquiditySymbol: LiquiditySymbol = {
    symbol: data.symbol,
    baseAsset: data.baseAsset,
    quoteAsset: data.quoteAsset,
    pricePrecision: data.pricePrecision,
    quantityPrecision: data.quantityPrecision,
    maxOrderQuantity: filter.maxQty,
    minOrderQuantity: filter.minQty,
    minQuoteAmount: 0
  }

  return liquiditySymbol;
}

/** Converts an okx order size (contracts for swaps / futures) at a price into base asset units. */
export type OkxSizeConverter = (instId: string, size: number, price: number) => number;

// okx sends empty strings for values that do not apply
export const okxNumber = (value): number => {
  const number = parseFloat(value);

  return Number.isFinite(number) ? number : 0;
}

// drops float residue such as 0.1 * 3 = 0.30000000000000004
const trimFloat = (value: number) => parseFloat(value.toPrecision(12));

export const getDecimalPlaces = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0)
    return 0;

  const decimals = value.toFixed(12).replace(/0+$/, '').split('.')[1];

  return decimals ? decimals.length : 0;
}

/** Base asset units of one okx contract (linear) or its quote value (inverse). 0 for spot instruments. */
export const getOkxContractValue = (data): number => trimFloat(okxNumber(data.ctVal) * (okxNumber(data.ctMult) || 1));

/**
 * Quantities are in base asset units. Okx sizes swaps / futures in contracts, so the limits of linear
 * contracts are converted with the contract value. Inverse contracts are worth a fixed quote amount, so
 * they have no fixed base quantity: their minimum is given as minQuoteAmount and the quantity precision
 * is the precision of that quote amount.
 */
export const convertOkxSymbolInfo = (data) : LiquiditySymbol => {
  const isContract = data.instType == 'SWAP' || data.instType == 'FUTURES';
  const isInverse = isContract && data.ctType == 'inverse';
  const contractValue = isContract ? getOkxContractValue(data) : 1;
  // contracts have no base / quote currency fields, only the underlying (BTC-USDT)
  const [underlyingBase, underlyingQuote] = `${data.uly || data.instFamily || ''}`.split('-');
  const minQuantity = trimFloat(okxNumber(data.minSz) * contractValue);
  // the spot market order limit is a quote amount, its limit order limit is in base units
  const maxQuantity = trimFloat(okxNumber(isContract ? data.maxMktSz : data.maxLmtSz) * contractValue);

  const liquiditySymbol: LiquiditySymbol = {
    symbol: data.instId,
    baseAsset: data.baseCcy || underlyingBase || '',
    quoteAsset: data.quoteCcy || underlyingQuote || '',
    pricePrecision: getDecimalPlaces(okxNumber(data.tickSz)),
    quantityPrecision: getDecimalPlaces(trimFloat(okxNumber(data.lotSz) * contractValue)),
    minOrderQuantity: isInverse ? 0 : minQuantity,
    maxOrderQuantity: isInverse ? 0 : maxQuantity,
    minQuoteAmount: isInverse ? minQuantity : 0,
  }

  return liquiditySymbol;
}

export const convertBinanceFuturesOrderResult = (orderResult) : LiquidityFuturesOrder => {
  const orderId = orderResult.orderId;
  const symbol = orderResult.symbol;
  const status = LiquidityOrderStatus[orderResult.status];
  const type = orderResult.type ? LiquidityOrderType[orderResult.type] : LiquidityOrderType.NONE;
  const clientOrderId = orderResult.clientOrderId;
  const price = parseFloat(orderResult.avgPrice);
  const stopPrice = 0;
  const originalSize = parseFloat(orderResult.origQty);
  const filledSize = parseFloat(orderResult.executedQty);
  const side = orderResult.side == 'BUY' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = orderResult.updateTime;

  const order: LiquidityFuturesOrder = {
    orderId, symbol, status, type, clientOrderId, price, stopPrice, originalSize, filledSize, side, updateTime
  };

  return order;
}

export const convertBinanceFuturesPosition = (futuresPosition) : LiquidityPosition => {
  if (parseFloat(futuresPosition.positionAmt) == 0)
    return null;

  const symbol = futuresPosition.symbol;
  const size = parseFloat(futuresPosition.positionAmt);
  const amount = parseFloat(futuresPosition.notional);
  const entryPrice = parseFloat(futuresPosition.entryPrice);
  const marketPrice = parseFloat(futuresPosition.markPrice);
  const liquidationPrice = parseFloat(futuresPosition.liquidationPrice);
  const unRealizedProfit = parseFloat(futuresPosition.unRealizedProfit);
  const maxNotionalValue = parseFloat(futuresPosition.maxNotionalValue);
  const leverage = parseInt(futuresPosition.leverage);
  const positionSide = size > 0 ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = futuresPosition.updateTime;

  const position: LiquidityPosition = {
    symbol, size: Math.abs(size), amount, entryPrice, marketPrice, liquidationPrice, 
    unRealizedProfit, maxNotionalValue, leverage, side: positionSide, updateTime
  };

  return position;
}

export const convertHyperliquidFuturesPosition = (position) : LiquidityPosition => {
  const size = parseFloat(position.szi);
  if (!size)
    return null;

  const symbol = `${position.coin}/USDC`;
  const amount = parseFloat(position.positionValue);
  const entryPrice = parseFloat(position.entryPx);
  const liquidationPrice = position.liquidationPx ? parseFloat(position.liquidationPx) : 0;
  const unRealizedProfit = parseFloat(position.unrealizedPnl);
  const maxNotionalValue = parseFloat(position.positionValue);
  const marketPrice = entryPrice + unRealizedProfit / size;
  const leverage = position.leverage ? position.leverage.value : parseInt(position.maxLeverage);
  const positionSide = size > 0 ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = Date.now();

  const liquidityPosition: LiquidityPosition = {
    symbol, size: Math.abs(size), amount, entryPrice, marketPrice, liquidationPrice, 
    unRealizedProfit, maxNotionalValue, leverage, side: positionSide, updateTime
  };

  return liquidityPosition;
}

export const convertOkxFuturesPosition = (position: AccountPosition, toBaseSize: OkxSizeConverter): LiquidityPosition => {
  const contracts = okxNumber(position?.pos);
  if (contracts == 0)
    return null;

  const symbol = position.instId;
  const amount = okxNumber(position.notionalUsd);
  const entryPrice = okxNumber(position.avgPx);
  const marketPrice = okxNumber(position.markPx);
  const size = toBaseSize(symbol, Math.abs(contracts), marketPrice || entryPrice);
  const liquidationPrice = okxNumber(position.liqPx);
  const unRealizedProfit = okxNumber(position.upl);
  const leverage = okxNumber(position.lever);
  const maxNotionalValue = 0;
  // one-way mode signs the position; hedge mode keeps it positive and names the side
  const isShort = position.posSide == 'short' || position.posSide != 'long' && contracts < 0;
  const positionSide = isShort ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;
  const updateTime = okxNumber(position.uTime);

  const liquidityPostion: LiquidityPosition = {
    symbol, size, amount, entryPrice, marketPrice, liquidationPrice,
    unRealizedProfit, maxNotionalValue, leverage, side: positionSide, updateTime
  };

  return liquidityPostion;
}

export const convertDiscoverTimeframeToTimeframe = (timeframe: string) => {
  switch (timeframe) {
    case 'm1': return Timeframe.M1;
    case 'm5': return Timeframe.M5;
    case 'm15': return Timeframe.M15;
    case 'm30': return Timeframe.M30;
    case 'h1': return Timeframe.H1;
    case 'h2': return Timeframe.H2;
    case 'h4': return Timeframe.H4;
    case 'h6':
    case '6h': return Timeframe.H6;
    case 'h12': return Timeframe.H12;
    case 'd1': return Timeframe.D1;
  }
}

export const convertToBiananceTimeframeToString = (timeframe: Timeframe) => {
  switch (timeframe) {
    case Timeframe.M1: return '1m';
    case Timeframe.M5: return '5m';
    case Timeframe.M15: return '15m';
    case Timeframe.M30: return '30m';
    case Timeframe.H1: return '1h';
    case Timeframe.H2: return '2h';
    case Timeframe.H4: return '4h';
    case Timeframe.H6: return '6h';
    case Timeframe.H12: return '12h';
    case Timeframe.D1: return '1d';
  }
}

export const convertToOkxTimeframeString = (timeframe: Timeframe) => {
  switch (timeframe) {
    case Timeframe.M1: return '1m';
    case Timeframe.M5: return '5m';
    case Timeframe.M15: return '15m';
    case Timeframe.M30: return '30m';
    case Timeframe.H1: return '1H';
    case Timeframe.H2: return '2H';
    case Timeframe.H4: return '4H';
    // plain 6H / 12H / 1D bars open on Hong Kong time; the utc ones line up with the other exchanges
    case Timeframe.H6: return '6Hutc';
    case Timeframe.H12: return '12Hutc';
    case Timeframe.D1: return '1Dutc';
  }
}

export const convertOkxTimeframeToTimeframe = (timeframe: string) => {
  switch (timeframe) {
    case '1m': return Timeframe.M1;
    case '5m': return Timeframe.M5;
    case '15m': return Timeframe.M15;
    case '30m': return Timeframe.M30;
    case '1H': return Timeframe.H1;
    case '2H': return Timeframe.H2;
    case '4H': return Timeframe.H4;
    case '6Hutc': return Timeframe.H6;
    case '12Hutc': return Timeframe.H12;
    case '1Dutc': return Timeframe.D1;
  }
}

export const convertToCoinglassTimeframeString = (timeframe: Timeframe) => {
  switch (timeframe) {
    case Timeframe.M1: return '1m';
    case Timeframe.M5: return '5m';
    case Timeframe.M15: return '15m';
    case Timeframe.M30: return '30m';
    case Timeframe.H1: return '1h';
    case Timeframe.H2: return '2h';
    case Timeframe.H4: return '4h';
    case Timeframe.H6: return '6h';
    case Timeframe.H12: return '12h';
    case Timeframe.D1: return '1d';
    default: return "unknown";
  }
}

export const convertToCoinglassExchangeString = (exchange: ExchangeType) => {
  switch(exchange) {
    case ExchangeType.BINANCE: return "binance";
    case ExchangeType.OKX: return "okx";
    default: return "unknown";
  }
}

export const convertBinanceCandlesToBars = (candles): Bar[] => {
  const bars: Bar[] = [];

  for (const candle of candles || []) {
    var timestamp = candle.openTime ? candle.openTime : candle.startTime;

    const bar: Bar = {
      open: parseFloat(candle.open),
      high: parseFloat(candle.high),
      low: parseFloat(candle.low),
      close: parseFloat(candle.close),
      volume: parseFloat(candle.quoteVolume),
      timestamp,
    }

    bars.push(bar);
  }

  return bars;
}

export const convertHyperliquidCandlesToBars = (candles): Bar[] => {
  const bars: Bar[] = [];

  for (const candle of candles || []) {
    var timestamp = candle.t;

    const bar: Bar = {
      open: parseFloat(candle.o),
      high: parseFloat(candle.h),
      low: parseFloat(candle.l),
      close: parseFloat(candle.c),
      volume: parseFloat(candle.v),
      timestamp,
    }

    bars.push(bar);
  }

  return bars;
}

export const convertOkxCandlesToBars = (candles): Bar[] => {
  if (!candles || candles.length == 0)
    return [];

  const bars: Bar[] = [];

  // okx candles are [ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm], newest first
  for (var i = candles.length - 1; i >=0; i--) {
    const bar: Bar = {
      open: parseFloat(candles[i][1]),
      high: parseFloat(candles[i][2]),
      low: parseFloat(candles[i][3]),
      close: parseFloat(candles[i][4]),
      // quote volume, as on the other exchanges; vol is in contracts for swaps / futures
      volume: okxNumber(candles[i][7] ?? candles[i][6] ?? candles[i][5]),
      timestamp: parseInt(candles[i][0]),
    }

    bars.push(bar);
  }

  return bars;
}

export const convertOkxTick = (data): Tick => {
  const askPrice = parseFloat(data.askPx);
  const bidPrice = parseFloat(data.bidPx);
  const askVolume = parseFloat(data.askSz);
  const bidVolume = parseFloat(data.bidSz);
  const timestamp = parseFloat(data.ts);

  const tick: Tick = {
    askPrice1: askPrice,
    askPrice2: askPrice,
    askPrice3: askPrice,
    bidPrice1: bidPrice,
    bidPrice2: bidPrice,
    bidPrice3: bidPrice,
    askVolume1: askVolume,
    askVolume2: askVolume,
    askVolume3: askVolume,
    bidVolume1: bidVolume,
    bidVolume2: bidVolume,
    bidVolume3: bidVolume,
    timestamp: timestamp
  };

  return tick;
}

export const convertBinanceOrderResponse = (response): LiquidityOrder => {
  const orderId = response.orderId.toString();
  const symbol = response.symbol;
  const status = response.status as LiquidityOrderStatus;
  const clientOrderId = response.clientOrderId;
  const price = parseFloat(response.price);
  const originalSize = parseFloat(response.origQty);
  const filledSize = parseFloat(response.executedQty);
  const side = response.side == 'BUY' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = response.updateTime;

  const order: LiquidityOrder = {
    orderId, symbol, status, clientOrderId, price, originalSize, filledSize, side, updateTime
  };
  
  return order;
}

export const convertBinanceFuturesOrderResponse = (response): LiquidityFuturesOrder => {
  const orderId = response.orderId ? response.orderId : response.algoId;
  const symbol = response.symbol;
  const status = response.status ? response.status as LiquidityOrderStatus : response.algoStatus as LiquidityOrderStatus;
  const type = response.type ? LiquidityOrderType[response.type] : LiquidityOrderType[response.orderType];
  const clientOrderId = response.clientOrderId ? response.clientOrderId : response.clientAlgoId;
  const price = response.avgPrice ? parseFloat(response.avgPrice) : 0;
  const stopPrice = response.stopPrice ? parseFloat(response.stopPrice) : 0;
  const originalSize = response.origQty ? parseFloat(response.origQty) : 0;
  const filledSize = response.executedQty ? parseFloat(response.executedQty) : 0;
  const side = response.side == 'BUY' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = response.updateTime;

  const order: LiquidityFuturesOrder = {
    orderId, symbol, status, type, clientOrderId, price, stopPrice, originalSize, filledSize, side, updateTime
  };
  
  return order;
}

// an accepted order: okx only acknowledges the request, fills are read from the order details
export const convertOkxOrderResponse = (response: OkxOrderResult, symbol: string, size: number, side: LiquidityOrderSide, type: LiquidityOrderType = LiquidityOrderType.NONE): LiquidityFuturesOrder => {
  const orderId = response.ordId;
  const status = response.sCode == '0' ? LiquidityOrderStatus.NEW : LiquidityOrderStatus.REJECTED;
  const clientOrderId = response.clOrdId;
  const price = 0;
  const stopPrice = 0;
  const updateTime = okxNumber(response.ts) || Date.now();
  const originalSize = size;
  const filledSize = 0;

  const order: LiquidityFuturesOrder = {
    orderId, symbol, status, type, clientOrderId, price, stopPrice, originalSize, filledSize, side, updateTime
  };

  return order;
}

const convertOkxOrderStatus = (state: string): LiquidityOrderStatus => {
  switch (state) {
    case 'live': return LiquidityOrderStatus.NEW;
    case 'partially_filled': return LiquidityOrderStatus.PARTIALLY_FILLED;
    case 'filled': return LiquidityOrderStatus.FILLED;
    case 'canceled':
    case 'mmp_canceled': return LiquidityOrderStatus.CANCELED;
    default: return LiquidityOrderStatus.REJECTED;
  }
}

const convertOkxAlgoOrderStatus = (state: string): LiquidityOrderStatus => {
  switch (state) {
    case 'live':
    case 'pause': return LiquidityOrderStatus.NEW;
    case 'partially_effective': return LiquidityOrderStatus.PARTIALLY_FILLED;
    case 'effective': return LiquidityOrderStatus.FILLED;
    case 'canceled': return LiquidityOrderStatus.CANCELED;
    default: return LiquidityOrderStatus.REJECTED;
  }
}

export const convertOkxOrderDetailsResponse = (response: OrderDetails | OrderListItem, toBaseSize: OkxSizeConverter): LiquidityFuturesOrder => {
  const orderId = response.ordId;
  const symbol = response.instId;
  const status = convertOkxOrderStatus(response.state);
  const type = response.ordType == 'market' || response.ordType == 'optimal_limit_ioc' ? LiquidityOrderType.MARKET : LiquidityOrderType.LIMIT;
  const clientOrderId = response.clOrdId;
  // average fill price once filled, the limit price before that
  const price = okxNumber(response.avgPx) || okxNumber(response.px);
  const stopPrice = 0;
  const filledSize = toBaseSize(symbol, okxNumber(response.accFillSz), price);
  // spot market buys can be sized in quote currency
  const originalSize = response.tgtCcy == 'quote_ccy'
    ? (price > 0 ? trimFloat(okxNumber(response.sz) / price) : 0)
    : toBaseSize(symbol, okxNumber(response.sz), price);
  const side = response.side == 'buy' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = okxNumber(response.uTime) || okxNumber(response.fillTime) || okxNumber(response.cTime);

  const order: LiquidityFuturesOrder = {
    orderId, symbol, status, type, clientOrderId, price, stopPrice, originalSize, filledSize, side, updateTime
  };

  return order;
}

export const convertOkxSpotOrder = (response: OrderDetails | OrderListItem, toBaseSize: OkxSizeConverter): LiquidityOrder => {
  const { type, stopPrice, ...order } = convertOkxOrderDetailsResponse(response, toBaseSize);

  return order;
}

/**
 * Converts an okx algo order. Trigger orders become STOP (limit) / STOP_MARKET, conditional orders
 * TAKE_PROFIT(_MARKET) / STOP(_MARKET). An oco order carries both legs, so it yields two orders with the
 * same id. A close-position order has no size of its own and is reported with size 0.
 */
export const convertOkxAlgoOrder = (response: AlgoOrderListItem | AlgoOrderDetailsResult, toBaseSize: OkxSizeConverter): LiquidityFuturesOrder[] => {
  const isMarket = (orderPrice: string) => orderPrice == '-1' || orderPrice == '';
  const legs: { type: LiquidityOrderType, stopPrice: number, price: number }[] = [];

  if (okxNumber(response.tpTriggerPx) > 0) {
    const market = isMarket(response.tpOrdPx);
    legs.push({ type: market ? LiquidityOrderType.TAKE_PROFIT_MARKET : LiquidityOrderType.TAKE_PROFIT, stopPrice: okxNumber(response.tpTriggerPx), price: market ? 0 : okxNumber(response.tpOrdPx) });
  }

  if (okxNumber(response.slTriggerPx) > 0) {
    const market = isMarket(response.slOrdPx);
    legs.push({ type: market ? LiquidityOrderType.STOP_MARKET : LiquidityOrderType.STOP, stopPrice: okxNumber(response.slTriggerPx), price: market ? 0 : okxNumber(response.slOrdPx) });
  }

  if (okxNumber(response.triggerPx) > 0) {
    const market = isMarket(response.ordPx);
    legs.push({ type: market ? LiquidityOrderType.STOP_MARKET : LiquidityOrderType.STOP, stopPrice: okxNumber(response.triggerPx), price: market ? 0 : okxNumber(response.ordPx) });
  }

  if (legs.length == 0)
    legs.push({ type: LiquidityOrderType.NONE, stopPrice: 0, price: 0 });

  const status = convertOkxAlgoOrderStatus(response.state);
  const side = response.side == 'buy' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL;
  const updateTime = okxNumber(response.triggerTime) || okxNumber(response.cTime);

  return legs.map(leg => {
    const referencePrice = leg.price || leg.stopPrice;

    return {
      orderId: response.algoId,
      symbol: response.instId,
      status,
      type: leg.type,
      clientOrderId: response.algoClOrdId,
      price: leg.price,
      stopPrice: leg.stopPrice,
      originalSize: toBaseSize(response.instId, okxNumber(response.sz), referencePrice),
      filledSize: toBaseSize(response.instId, okxNumber(response.actualSz), okxNumber(response.actualPx) || referencePrice),
      side,
      updateTime
    };
  });
}

export const convertOkxUserTrade = (fill: OrderFill, toBaseSize: OkxSizeConverter): LiquidityFuturesTrade => {
  const price = okxNumber(fill.fillPx);
  const size = toBaseSize(fill.instId, okxNumber(fill.fillSz), price);

  const liquidityTrade: LiquidityFuturesTrade = {
    id: fill.tradeId,
    orderId: fill.ordId,
    symbol: fill.instId,
    side: fill.side == 'buy' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
    price,
    size,
    quoteSize: trimFloat(size * price),
    profit: okxNumber(fill["fillPnl"]),
    // okx reports a charged fee as a negative amount
    commission: -okxNumber(fill.fee) || 0,
    time: okxNumber(fill.ts),
  }

  return liquidityTrade;
}

export const convertBinanceUserTrade = (trade): LiquidityFuturesTrade => {
  const liquidityTrade: LiquidityFuturesTrade = {
    id: trade.id.toString(),
    orderId: trade.orderId.toString(),
    symbol: trade.symbol,
    side: trade.side == 'BUY' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
    price: parseFloat(trade.price),
    size: parseFloat(trade.qty),
    quoteSize: parseFloat(trade.quoteQty),
    profit: parseFloat(trade.realizedPnl),
    commission: parseFloat(trade.commission),
    time: trade.time,
  }

  return liquidityTrade;
}

export const convertHyperliquidUserTrade = (trade): LiquidityFuturesTrade => {
  const liquidityTrade: LiquidityFuturesTrade = {
    id: trade.hash.toString(),
    orderId: trade.tid.toString(),
    symbol: `${trade.coin}/USDC`,
    side: trade.side == 'B' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
    price: parseFloat(trade.px),
    size: parseFloat(trade.sz),
    quoteSize: 0,
    profit: parseFloat(trade.closedPnl),
    commission: parseFloat(trade.fee),
    time: trade.time,
  }

  return liquidityTrade;
}

export const convertOrderResultToLiquidityOrder = (order): LiquidityOrder => {
  const liquidityOrder: LiquidityOrder = {
    orderId: order.orderId.toString(),
    symbol: order.symbol,
    status: LiquidityOrderStatus[order.status],
    clientOrderId: order.clientOrderId,
    price: parseFloat(order.price),
    originalSize: parseFloat(order.origQty),
    filledSize: parseFloat(order.executedQty),
    side: LiquidityOrderSide[order.side],
    updateTime: order.updateTime
  }

  return liquidityOrder;
}

export const convertFuturesOrdersToLiquidityOrder = (order): LiquidityFuturesOrder => {
  const liquidityFuturesOrder: LiquidityFuturesOrder = {
    orderId: order.orderId.toString(),
    symbol: order.symbol,
    status: LiquidityOrderStatus[order.status],
    type: LiquidityOrderType[order.type],
    clientOrderId: order.clientOrderId,
    price: parseFloat(order.price),
    stopPrice: parseFloat(order.stopPrice),
    originalSize: parseFloat(order.origQty),
    filledSize: parseFloat(order.executedQty),
    side: LiquidityOrderSide[order.side],
    updateTime: order.updateTime,
  }

  return liquidityFuturesOrder;
}

export const convertFuturesAlgoOrdersToLiquidityOrder = (order): LiquidityFuturesOrder => {
  const liquidityFuturesOrder: LiquidityFuturesOrder = {
    orderId: order.algoId,
    symbol: order.symbol,
    status: LiquidityOrderStatus[order.algoStatus],
    type: LiquidityOrderType[order.orderType],
    clientOrderId: order.clientAlgoId,
    price: parseFloat(order.triggerPrice),
    stopPrice: parseFloat(order.triggerPrice),
    originalSize: parseFloat(order.quantity),
    filledSize: parseFloat(order.quantity),
    side: LiquidityOrderSide[order.side],
    updateTime: order.updateTime,
  }

  return liquidityFuturesOrder;
}

// spot orders report the pair id ("@107") as their coin, so the caller passes the resolved symbol
export const convertHyperliquidOrdersToLiquidityOrder = (order, symbol?: string): LiquidityFuturesOrder => {
  const liquidityFuturesOrder: LiquidityFuturesOrder = {
    orderId: order.oid.toString(),
    symbol: symbol || `${order.coin}/USDC`,
    status: LiquidityOrderStatus.NEW,
    type: ConvertHyperliquidOrderTypeToLiquidityOrderType(order.orderType),
    clientOrderId: order.cloid ? order.cloid.toString() : "",
    price: parseFloat(order.limitPx),
    stopPrice: parseFloat(order.triggerPx),
    originalSize: parseFloat(order.origSz),
    filledSize: parseFloat(order.origSz) - parseFloat(order.sz),
    side: order.side == 'B' ? LiquidityOrderSide.BUY : LiquidityOrderSide.SELL,
    updateTime: order.timestamp,
  }

  return liquidityFuturesOrder;
}

export const getCoinglassErrorMessage = (code: number) => {
  switch (code) {
    case 400: return "Missing or invalid parameters";
    case 401: return "Invalid or missing API key";
    case 404: return "The requested resource does not exist";
    case 405: return "Unsupported HTTP method";
    case 408: return "The request took too long to complete";
    case 422: return "Parameters valid but not acceptable";
    case 429: return "Rate limit exceeded";
    case 500: return "An unexpected error occurred on the server";
    default: return "Unknown Error";
  }
}

export const ConvertHyperliquidOrderTypeToLiquidityOrderType = (orderType: string): LiquidityOrderType => {
  switch(orderType) {
    case 'Limit': return LiquidityOrderType.LIMIT;
    case 'Market': return LiquidityOrderType.MARKET;
    case 'Take Profit Limit': return LiquidityOrderType.TAKE_PROFIT;
    case 'Stop Limit': return LiquidityOrderType.STOP;
    case 'Take Profit Market': return LiquidityOrderType.TAKE_PROFIT_MARKET;
    case 'Stop Market': return LiquidityOrderType.STOP_MARKET;
    default: return LiquidityOrderType.NONE;
  }
}