import { Request, RequestHandler, Response } from "express";

import { logger } from "../monitor/logger";
import { getSessionByKey } from "../global/session";
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";
import { decryptData, toErrorPayload } from "../utils/utilsHelper";

export type RouteContext = {
  data: any,
  trade: LiquidityTradeBase,
};

type RouteOptions = {
  // payload fields that must be present (truthy)
  required?: string[],
  // resolve `data.sessionKey` into `trade` (default true)
  session?: boolean,
};

export class RouteError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
  }
}

export const decryptPayload = (payload: string) => {
  try {
    const decoded = Buffer.from(payload, 'base64').toString('binary');
    return JSON.parse(decryptData(decoded));
  } catch {
    return null;
  }
}

/**
 * Builds an express handler for an encrypted API endpoint.
 * The encrypted payload is read from `data` in the body (POST) or query string (GET).
 */
export const createRoute = (name: string, options: RouteOptions, handler: (context: RouteContext) => Promise<any> | any): RequestHandler => {
  const required = options.required || [];
  const useSession = options.session ?? true;

  return async (req: Request, res: Response): Promise<Response> => {
    try {
      const payload = req.body?.data ?? req.query?.data;
      if (!payload)
        throw new RouteError("data parameter is required.");

      const data = decryptPayload(payload.toString());
      if (!data)
        throw new RouteError("invalid data parameter.");

      if (useSession && !data.sessionKey)
        throw new RouteError("sessionKey parameter is required.");

      for (const key of required) {
        if (!data[key])
          throw new RouteError(`${key} parameter is required.`);
      }

      var trade: LiquidityTradeBase = null;
      if (useSession) {
        trade = getSessionByKey(data.sessionKey);
        if (!trade)
          throw new RouteError(`invalid session key. key=${data.sessionKey}`, 401);
      }

      const result = await handler({ data, trade });

      // res.send(number) would be treated as a status code
      return typeof result == 'number' ? res.status(200).json(result) : res.status(200).send(result);
    } catch (error) {
      if (error instanceof RouteError)
        return res.status(error.status).json({ error: error.message });

      logger.error(`${name} error => `, error);
      return res.status(500).json({ error: toErrorPayload(error) });
    }
  };
}
