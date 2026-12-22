import { Application, Request, Response } from 'express';
import { getAllPrices } from './symbol';
import { getAllParameters, getParameter, runStrategy, setParameter } from './strategy';
import { discoverSymbols, getAllScripts, getScriptById, getScriptVariables, removeScript, runScript, setScriptVariables, stopScript } from './script';
import { login, startSession, stopSession } from './session';
import { cancelOrder, executeOrder, getOpenOrders, getPositions, getTradeHistory } from './trade';
import { getAccountInfo, getAccountDetails, getFuturesLeverage, setFuturesLeverage, transfer, withdraw, deposit, getFuturesPnl } from './account';
import { createIsolatedMarginAccount, disableIsolatedMarginAccount, isolatedMarginBorrow, isolatedMarginMaxBorrow, isolatedMarginRepay, marginIsolatedTransfer } from './margin';
import { getLiquidationHeatMapRoute, getNetPositionsRoute, getOrderbookHeatMapRoute } from './coinglass';

export const assignRoutes = (app: Application) => {
  app.get("/", async (req: Request, res: Response): Promise<Response> => {
    return res.status(200).send("*** liquidity trading server is running! ***");
  });

  // session
  app.post("/api/session/login", login);
  app.post("/api/session/start", startSession);
  app.post("/api/session/stop", stopSession);

  // symbols
  app.get("/api/symbol/allPrices", getAllPrices);

  // strategy
  app.get("/api/strategy/run", runStrategy);
  app.get("/api/strategy/allParams", getAllParameters);
  app.get("/api/strategy/param", getParameter);
  app.post("/api/strategy/param", setParameter);

  // script
  app.get("/api/script/allScripts", getAllScripts);
  app.get("/api/script/id", getScriptById);
  app.post("/api/script/run", runScript);
  app.get("/api/script/stop", stopScript);
  app.get("/api/script/remove", removeScript);
  app.post("/api/script/discover", discoverSymbols);
  app.get("/api/script/variables", getScriptVariables);
  app.post("/api/script/variables", setScriptVariables);

  // account
  app.get("/api/account/accountDetails", getAccountDetails);
  app.get("/api/account/accountInfo", getAccountInfo);
  app.get("/api/account/futuresPnl", getFuturesPnl);
  app.get("/api/account/leverage", getFuturesLeverage);
  app.post("/api/account/leverage", setFuturesLeverage);
  app.post("/api/account/transfer", transfer);
  app.post("/api/account/withdraw", withdraw);
  app.post("/api/account/deposit", deposit);

  // trade
  app.get("/api/trade/positions", getPositions);
  app.get("/api/trade/openOrders", getOpenOrders);
  app.post("/api/trade/executeOrder", executeOrder);
  app.post("/api/trade/cancelOrder", cancelOrder);
  app.get("/api/trade/tradeHistory", getTradeHistory);

  // margin
  app.get("/api/margin/createAccount", createIsolatedMarginAccount);
  app.get("/api/margin/disableAccount", disableIsolatedMarginAccount);
  app.get("/api/margin/transfer", marginIsolatedTransfer);
  app.get("/api/margin/borrow", isolatedMarginBorrow);
  app.get("/api/margin/repay", isolatedMarginRepay);
  app.get("/api/margin/maxBorrow", isolatedMarginMaxBorrow);

  // coinglass data: plain query string, authenticated by key = payload iv (see routes/coinglass.ts)
  app.get("/api/coinglass/liq-heatmap", getLiquidationHeatMapRoute);
  app.get("/api/coinglass/orderbook-heatmap", getOrderbookHeatMapRoute);
  app.get("/api/coinglass/net-positions", getNetPositionsRoute);
};
