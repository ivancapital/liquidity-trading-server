import { Request, RequestHandler, Response } from "express";

import { Timeframe } from "../models/enums";
import { logger } from "../monitor/logger";
import { getLiquidationHeatMap, getNetPositions, getOrderbookHeatMap } from "../services/coinglass";
import { convertDiscoverTimeframeToTimeframe } from "../utils/convertHelper";
import { getIV } from "../utils/hash";
import { toErrorPayload } from "../utils/utilsHelper";

/**
 * Plain GET endpoints for coinglass data. Unlike the other routes they take their parameters from the
 * query string without encryption; the caller proves it belongs to this build with `key`, the payload IV
 * printed on startup (it changes whenever the source changes).
 */

type Query = { [name: string]: string };

class QueryError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
  }
}

const textParam = (query: Query, name: string) => {
  const value = query[name];
  if (value == null || value === "")
    throw new QueryError(`${name} parameter is required.`);

  return value;
}

const numberParam = (query: Query, name: string) => {
  const value = Number(textParam(query, name));
  if (!Number.isFinite(value))
    throw new QueryError(`${name} parameter must be a number.`);

  return value;
}

const flagParam = (query: Query, name: string, defaultValue: boolean) => {
  const value = query[name];
  if (value == null || value === "")
    return defaultValue;

  return !/^(false|0|no)$/i.test(value);
}

// accepts the enum value in seconds (900), the enum name (M15) or the script style name (m15)
const timeframeParam = (query: Query, name: string = "timeframe"): Timeframe => {
  const value = textParam(query, name);

  if (/^\d+$/.test(value) && Timeframe[Number(value)] != null)
    return Number(value) as Timeframe;

  const timeframe = Timeframe[value.toUpperCase()] ?? convertDiscoverTimeframeToTimeframe(value.toLowerCase());
  if (timeframe == null)
    throw new QueryError(`${name} parameter is not a valid timeframe. value=${value}`);

  return timeframe;
}

const createCoinglassRoute = (name: string, handler: (query: Query) => Promise<any>): RequestHandler => {
  return async (req: Request, res: Response): Promise<Response> => {
    const query: Query = {};
    for (const [key, value] of Object.entries(req.query))
      query[key] = Array.isArray(value) ? String(value[0]) : String(value ?? "");

    try {
      if (!query.key)
        throw new QueryError("key parameter is required.", 401);

      if (query.key !== getIV())
        throw new QueryError("invalid key.", 401);

      return res.status(200).json(await handler(query));
    } catch (error) {
      if (error instanceof QueryError)
        return res.status(error.status).json({ error: error.message });

      logger.error(`${name} error => `, error);
      return res.status(500).json({ error: toErrorPayload(error) });
    }
  };
}

// /api/coinglass/liq-heatmap?key=&exchange=binance&symbol=BTCUSDT&timeframe=m15&useCache=true
export const getLiquidationHeatMapRoute = createCoinglassRoute("getLiquidationHeatMap", query =>
  getLiquidationHeatMap(textParam(query, "exchange"), textParam(query, "symbol"), timeframeParam(query), flagParam(query, "useCache", true)));

// /api/coinglass/orderbook-heatmap?key=&exchange=binance&symbol=BTCUSDT&timeframe=m15&startTime=&endTime=
export const getOrderbookHeatMapRoute = createCoinglassRoute("getOrderbookHeatMap", query =>
  getOrderbookHeatMap(textParam(query, "exchange"), textParam(query, "symbol"), timeframeParam(query), numberParam(query, "startTime"), numberParam(query, "endTime")));

// /api/coinglass/net-positions?key=&exchange=binance&symbol=BTCUSDT&timeframe=h1&startTime=&endTime=
export const getNetPositionsRoute = createCoinglassRoute("getNetPositions", query =>
  getNetPositions(textParam(query, "exchange"), textParam(query, "symbol"), timeframeParam(query), numberParam(query, "startTime"), numberParam(query, "endTime")));
