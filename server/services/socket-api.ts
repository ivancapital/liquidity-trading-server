import { Application } from "express";
import { createServer } from "http";
import { Server, Socket } from "socket.io";

import { logger } from '../monitor/logger';

export const EXECUTION_SCRIPT_EVENT = "executionScriptEvent";
export const DISCOVERY_SCRIPT_EVENT = "discoveryScriptEvent";
export const BINANCE_FUTURES_EVENT = "binanceFuturesEvent";

// events of the browser extension that places orders on the mexc web site (extension/mexc-web-order)
export const MEXC_EXTENSION_REGISTER_EVENT = "registerMexcExtension";
export const MEXC_WEB_ORDER_EVENT = "mexcWebOrderRequest";

const MEXC_WEB_ORDER_TIMEOUT = 30 * 1000;

export type MexcWebOrder = { symbol: string, tradeType: string, side: string, price: number, quantity: number };
export type MexcWebOrderResponse = { success: boolean, message?: string };

/** an extension registers once per connection; with a session key it only serves that session */
type MexcExtension = { socket: Socket, sessionKey: string };

var _io: Server = null;
const _mexcExtensions = new Map<string, MexcExtension>();

export const startSocketServer = async (app: Application) => {
  const http = createServer(app);
  _io = new Server(http);

  _io.on("connection", socket => {
    logger.info(`a new socket connected. ${socket.id}`);

    socket.on(MEXC_EXTENSION_REGISTER_EVENT, (data, ack) => registerMexcExtension(socket, data, ack));

    socket.on("disconnect", () => {
      if (_mexcExtensions.delete(socket.id))
        logger.info(`mexc extension disconnected. ${socket.id}`);

      logger.info(`socket disconnected. ${socket.id}`);
    });
  });

  http.listen(process.env.SOCKET_PORT, () => {
    logger.info(`socket server listening on ${process.env.SOCKET_PORT} port...`);
  });
};

export const broadcastDataToSocketClients = (eventName: string, data) => {
  _io?.emit(eventName, JSON.stringify(data));
}

const registerMexcExtension = (socket: Socket, data: any, ack?: (response: MexcWebOrderResponse) => void) => {
  const reply = (response: MexcWebOrderResponse) => { if (typeof ack == "function") ack(response); };
  const token = process.env.MEXC_EXTENSION_TOKEN || "";

  if (token == "")
    logger.warn(`MEXC_EXTENSION_TOKEN is empty, any socket client may register as the mexc extension`);
  else if (data?.token !== token) {
    logger.warn(`mexc extension rejected, invalid token. ${socket.id}`);
    reply({ success: false, message: "invalid token" });
    return;
  }

  const sessionKey = typeof data?.sessionKey == "string" ? data.sessionKey.trim() : "";
  _mexcExtensions.set(socket.id, { socket, sessionKey });

  logger.info(`mexc extension registered. ${socket.id} sessionKey=${sessionKey || "(any session)"}`);
  reply({ success: true });
}

export const getMexcExtensionCount = () => _mexcExtensions.size;

/**
 * Sends a limit order to the mexc extension and waits for its answer. The extension registered for the
 * session is preferred, otherwise one registered without a session key serves every session.
 */
export const requestMexcWebOrder = async (sessionId: string, order: MexcWebOrder, timeout: number = MEXC_WEB_ORDER_TIMEOUT): Promise<MexcWebOrderResponse> => {
  const extensions = [..._mexcExtensions.values()];
  const extension = extensions.find(e => e.sessionKey == sessionId) ?? extensions.find(e => e.sessionKey == "");

  if (!extension)
    return { success: false, message: "no mexc extension is connected" };

  try {
    const response = await extension.socket.timeout(timeout).emitWithAck(MEXC_WEB_ORDER_EVENT, order);
    return { success: response?.success === true, message: typeof response?.message == "string" ? response.message : "" };
  } catch {
    return { success: false, message: `no answer from the mexc extension within ${timeout} ms` };
  }
}
