import { createRoute, RouteError } from "./route-helper";
import { LiquidityBinanceTrade } from "../services/liquidity-trade/binance";
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";

// isolated margin endpoints are only implemented for binance
const asBinance = (trade: LiquidityTradeBase): LiquidityBinanceTrade => {
  if (!(trade instanceof LiquidityBinanceTrade))
    throw new RouteError(`isolated margin is not supported on ${trade.exchange}.`);

  return trade;
}

export const createIsolatedMarginAccount = createRoute("createIsolatedMarginAccount", { required: ["base", "quote"] }, ({ data, trade }) =>
  asBinance(trade).createBinanceIsolatedMarginAccount(data.base, data.quote));

export const disableIsolatedMarginAccount = createRoute("disableIsolatedMarginAccount", { required: ["symbol"] }, ({ data, trade }) =>
  asBinance(trade).disableBinanceIsolatedMarginAccount(data.symbol));

export const marginIsolatedTransfer = createRoute("marginIsolatedTransfer", { required: ["asset", "symbol", "transFrom", "transTo", "amount"] }, ({ data, trade }) =>
  asBinance(trade).binanceMarginIsolatedTransfer(data.asset, data.symbol, data.transFrom, data.transTo, data.amount));

export const isolatedMarginBorrow = createRoute("isolatedMarginBorrow", { required: ["symbol", "asset", "amount"] }, ({ data, trade }) =>
  asBinance(trade).binanceIsolatedMarginBorrow(data.symbol, data.asset, data.amount));

export const isolatedMarginRepay = createRoute("isolatedMarginRepay", { required: ["symbol", "asset", "amount"] }, ({ data, trade }) =>
  asBinance(trade).binanceIsolatedMarginRepay(data.symbol, data.asset, data.amount));

export const isolatedMarginMaxBorrow = createRoute("isolatedMarginMaxBorrow", { required: ["isolatedSymbol", "asset"] }, ({ data, trade }) =>
  asBinance(trade).binanceIsolatedMarginMaxBorrow(data.isolatedSymbol, data.asset));
