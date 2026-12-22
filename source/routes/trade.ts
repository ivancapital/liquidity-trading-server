import { createRoute } from "./route-helper";

export const getPositions = createRoute("getPositions", { required: ["tradeType"] }, ({ data, trade }) =>
  trade.mtsGetPositions(data.tradeType, data.symbol));

export const getOpenOrders = createRoute("getOpenOrders", { required: ["tradeType"] }, ({ data, trade }) =>
  trade.mtsGetOpenOrders(data.tradeType, data.symbol));

export const executeOrder = createRoute("executeOrder", { required: ["tradeType", "symbol", "orderSide", "orderType"] }, ({ data, trade }) =>
  trade.mtsExecuteOrder(data.tradeType, data.symbol, data.orderSide, data.orderType, data.price, data.quantity, data.amount));

export const cancelOrder = createRoute("cancelOrder", { required: ["tradeType", "symbol", "orderId"] }, async ({ data, trade }) => {
  const response = await trade.mtsCancelOrder(data.tradeType, data.symbol, data.orderId, data.isAlgo);

  return { response };
});

export const getTradeHistory = createRoute("getTradeHistory", {}, ({ data, trade }) =>
  trade.mtsGetFuturesUserTrades(data.symbol, data.limit));
