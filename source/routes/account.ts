import { createRoute } from "./route-helper";

export const getAccountDetails = createRoute("getAccountDetails", { required: ["tradeType"] }, ({ data, trade }) =>
  trade.mtsGetAccountDetails(data.tradeType, data.symbols));

export const getAccountInfo = createRoute("getAccountInfo", { required: ["tradeType", "asset"] }, ({ data, trade }) =>
  trade.mtsGetAccountInfo(data.tradeType, data.symbol, data.asset));

export const getFuturesLeverage = createRoute("getFuturesLeverage", { required: ["symbol"] }, ({ data, trade }) =>
  trade.mtsGetFuturesLeverage(data.symbol));

export const setFuturesLeverage = createRoute("setFuturesLeverage", { required: ["symbol", "leverage"] }, async ({ data, trade }) => {
  const leverageInfo = await trade.mtsSetFuturesLeverage(data.symbol, data.leverage);

  return { leverageInfo };
});

export const transfer = createRoute("transfer", { required: ["type", "asset", "amount"] }, async ({ data, trade }) => {
  const success = await trade.mtsTransfer(data.type, data.asset, data.amount);

  return { success };
});

export const withdraw = createRoute("withdraw", { required: ["asset", "address", "amount"] }, async ({ data, trade }) => {
  const success = await trade.mtsWithdraw(data.asset, data.network, data.address, data.amount);

  return { success };
});

export const deposit = createRoute("deposit", { required: ["asset"] }, async ({ data, trade }) => {
  // amount is optional: leaving it out deposits the whole wallet balance
  const success = await trade.mtsDeposit(data.asset, data.network, data.amount);

  return { success };
});

export const getFuturesPnl = createRoute("getFuturesPnl", {}, ({ trade }) =>
  trade.mtsGetFuturesPnl());
