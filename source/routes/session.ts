import { Request, Response } from "express";

import { logger } from '../monitor/logger';
import { createRoute, RouteError } from "./route-helper";
import { createSession, removeSession } from "../global/session";
import { getKey, verifyLoginPassword } from "../utils/hash";
import { toErrorPayload } from "../utils/utilsHelper";

export const login = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.password) {
      return res.status(400).json({ error: "password parameter is required." });
    }

    const password = Buffer.from(req.body.password, 'base64').toString('binary');

    if (!await verifyLoginPassword(password)) {
      return res.status(401).json({ error: "invalid login password." });
    }

    return res.status(200).send({ key: getKey() });
  } catch (error) {
    logger.error(`login error => ${error}`);
    return res.status(500).json({ error: toErrorPayload(error) });
  }
};

export const startSession = createRoute("startSession", { session: false, required: ["exchange", "apiKey"] }, async ({ data }) => {
  const options = {
    apiKey: data.apiKey,
    apiSecret: data.apiSecret,
    apiPass: data.apiPass,
    accessKey: data.accessKey,
    secretKey: data.secretKey,
    // exchange specific credentials, see the adapter of each exchange
    accountId: data.accountId,
    privateKey: data.privateKey,
    futuresApiKey: data.futuresApiKey,
    futuresApiSecret: data.futuresApiSecret,
    accountIndex: data.accountIndex,
    apiKeyIndex: data.apiKeyIndex
  };

  const sessionKey = await createSession(data.exchange, options);
  if (!sessionKey)
    throw new RouteError(`unsupported exchange. exchange=${data.exchange}`);

  return { sessionKey };
});

export const stopSession = createRoute("stopSession", { session: false, required: ["sessionKey"] }, async ({ data }) => {
  const success = await removeSession(data.sessionKey);

  return { success };
});
