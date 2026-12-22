import { LiquidityLogLevel, LiquidityOrderSide, LiquidityOrderType } from "../models/enums";
import { ExecutionScript } from "../models/script";
import { logger } from '../monitor/logger';
import { LiquidityTradeBase } from "../services/liquidity-trade/liquidity-trade-base";
import { MexcWebOrder, requestMexcWebOrder } from "../services/socket-api";
import { delay, getCurrentTimeString } from "../utils/utilsHelper";
import { createEvaluationContext } from "./discover";
import { createExecutionContext, describeScriptError, executeStatements, flagArgument, hasArgument, numberArgument, parseScript, runFunction,
  ScriptError, ScriptProgram, ScriptValue, textArgument, toBoolean, toNumber, toScriptError, toText } from "./language";
import { mtsSendTelegramMessage } from "./notify";

type ScriptCommand = (trade: LiquidityTradeBase, script: ExecutionScript, params: ScriptValue[], defaultSymbol: string) => Promise<void> | void;

// parsed programs by script id, reused until the script text changes
const programs = new Map<string, { source: string, program: ScriptProgram }>();

const getProgram = (script: ExecutionScript) => {
  const cached = programs.get(script.id);
  if (cached && cached.source == script.executionScript)
    return cached.program;

  const program = parseScript(script.executionScript);
  programs.set(script.id, { source: script.executionScript, program });

  return program;
}

/**
 * Runs the script for one symbol. On the first execution the top level statements and `function init`
 * run before `function main`; afterwards only `function main` runs (or the top level statements when
 * there is no main function).
 */
export const mtsExecuteScript = async (trade: LiquidityTradeBase, executionScript: ExecutionScript, defaultSymbol: string): Promise<{ executedCount?: number, error?: string }> => {
  const variables = executionScript.variables;
  var program: ScriptProgram;

  try {
    program = getProgram(executionScript);

    const context = createExecutionContext(createEvaluationContext(trade, executionScript.tradeType, defaultSymbol, variables, { closedBars: true }), {
      commands: bindCommands(trade, executionScript, defaultSymbol),
      userFunctions: program.functions,
    });

    const key = `${defaultSymbol}_IsFirstExecution!`;
    const firstExecution = variables[key] == null;
    const main = program.functions.main;

    if (firstExecution) {
      variables[key] = "1";

      await executeStatements(program.body, context);

      if (program.functions.init)
        await runFunction(context, "init");
    } else if (!main) {
      await executeStatements(program.body, context);
    }

    // a script disabled by its own initialisation must not trade in the same run
    if (main && executionScript.running)
      await runFunction(context, "main");

    return { executedCount: context.executedCommandCount };
  } catch (e) {
    const error = `[mtsExecuteScript] error occured during script execution. ${describeScriptError(toScriptError(e), program)}`;
    logger.error(error);

    return { error };
  }
}

const addScriptLog = (script: ExecutionScript, level: LiquidityLogLevel, log: string, writeToFile: boolean = true) => {
  script.logs.push({ time: getCurrentTimeString(), level, log });

  if (!writeToFile)
    return;

  switch (level) {
    case LiquidityLogLevel.DEBUG: logger.debug(log); break;
    case LiquidityLogLevel.INFO: logger.info(log); break;
    case LiquidityLogLevel.WARNING: logger.warn(log); break;
    case LiquidityLogLevel.ERROR: logger.error(log); break;
  }
}

const bindCommands = (trade: LiquidityTradeBase, script: ExecutionScript, defaultSymbol: string) => {
  const commands: { [name: string]: (params: ScriptValue[]) => Promise<void> } = {};

  for (const [name, command] of Object.entries(SCRIPT_COMMANDS)) {
    commands[name] = async params => {
      logger.info(`[${script.id}] script executing ${name}(${params.map(param => JSON.stringify(param)).join(", ")})`);
      await command(trade, script, params, defaultSymbol);
    };
  }

  return commands;
}

const sideAt = (params: ScriptValue[], index: number) => {
  const text = textArgument(params, index);
  if (text == "")
    return LiquidityOrderSide.BOTH;

  const side = LiquidityOrderSide[text.toUpperCase()];
  if (!side)
    throw new ScriptError(`invalid order side '${text}'`);

  return side;
}

const orderTypeAt = (params: ScriptValue[], index: number) => {
  const text = textArgument(params, index);
  const type = LiquidityOrderType[text.toUpperCase()];

  if (!type)
    throw new ScriptError(`invalid order type '${text}'`);

  return type;
}

const oppositeSide = (side: LiquidityOrderSide) => side == LiquidityOrderSide.BUY ? LiquidityOrderSide.SELL : LiquidityOrderSide.BUY;

// execute_order(symbol, side, type, price, quantity, tpPrice = 0, slPrice = 0)
const executeOrder: ScriptCommand = async (trade, script, params, defaultSymbol) => {
  const exchange = script.exchange;
  const tradeType = script.tradeType;

  const symbol = textArgument(params, 0, defaultSymbol);
  const side = sideAt(params, 1);
  const type = orderTypeAt(params, 2);
  const price = numberArgument(params, 3);
  const quantity = numberArgument(params, 4);
  const tpPrice = numberArgument(params, 5, 0);
  const slPrice = numberArgument(params, 6, 0);

  if (side == LiquidityOrderSide.BOTH)
    throw new ScriptError("execute_order needs a buy or sell side");

  const closeSide = oppositeSide(side);

  try {
    logger.info(`[executeOrder] mtsExecuteOrder request ${exchange} ${tradeType} ${symbol} ${side} ${type} ${price} ${quantity} ${tpPrice} ${slPrice}`);

    var response = await trade.mtsExecuteOrder(tradeType, symbol, side, type, price, quantity, 0);
    logger.info(`[executeOrder] mtsExecuteOrder response `, response);
    addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] executeOrder success ${exchange} ${tradeType} ${symbol} ${side} ${type} ${price} ${quantity}`, false);

    // protective orders are placed only if the previous order went through
    const protectiveOrders: [string, LiquidityOrderType, number][] = [
      ["tp", LiquidityOrderType.TAKE_PROFIT_MARKET, tpPrice],
      ["sl", LiquidityOrderType.STOP_MARKET, slPrice],
    ];

    for (const [name, orderType, orderPrice] of protectiveOrders) {
      if (response == null || orderPrice == 0)
        continue;

      logger.info(`[executeOrder] ${name} mtsExecuteOrder request ${exchange} ${tradeType} ${symbol} ${closeSide} ${orderType} ${orderPrice} ${quantity}`);
      response = await trade.mtsExecuteOrder(tradeType, symbol, closeSide, orderType, orderPrice, quantity, 0);
      logger.info(`[executeOrder] ${name} mtsExecuteOrder response `, response);

      addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] executeOrder(${name}) success ${exchange} ${tradeType} ${symbol} ${closeSide} ${orderPrice} ${quantity}`, false);
    }
  } catch (error) {
    logger.error(`[executeOrder] error=${error}`);
    throw error;
  }
}

// execute_mexc_order(symbol, side, price, quantity)
// limit order placed on the mexc web site by the browser extension (extension/mexc-web-order), which has no api fee
const executeMexcWebOrder: ScriptCommand = async (trade, script, params, defaultSymbol) => {
  const symbol = textArgument(params, 0, defaultSymbol);
  const side = sideAt(params, 1);
  const price = numberArgument(params, 2);
  const quantity = numberArgument(params, 3);

  if (side == LiquidityOrderSide.BOTH)
    throw new ScriptError("execute_mexc_order needs a buy or sell side");

  if (!(price > 0) || !(quantity > 0))
    throw new ScriptError("execute_mexc_order needs a price and a quantity above 0");

  const order: MexcWebOrder = { symbol, tradeType: script.tradeType, side, price, quantity };

  logger.info(`[executeMexcWebOrder] request `, order);
  const response = await requestMexcWebOrder(trade.sessionId, order);
  logger.info(`[executeMexcWebOrder] response `, response);

  const detail = `${script.tradeType} ${symbol} ${side} ${price} ${quantity}`;

  if (!response.success) {
    addScriptLog(script, LiquidityLogLevel.ERROR, `[${script.id}] executeMexcWebOrder failed ${detail}. ${response.message}`);
    throw new ScriptError(`execute_mexc_order failed. ${response.message}`);
  }

  addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] executeMexcWebOrder success ${detail}. ${response.message}`);
}

// cancel_order(symbol, side = both, price = 0, filledQuantity = 0, isAlgo = false)
const cancelOrder: ScriptCommand = async (trade, script, params, defaultSymbol) => {
  const exchange = script.exchange;
  const tradeType = script.tradeType;

  const symbol = textArgument(params, 0, defaultSymbol);
  const side = sideAt(params, 1);
  const entryPrice = numberArgument(params, 2, 0);
  const quantity = numberArgument(params, 3, 0);
  const isAlgo = flagArgument(params, 4, false);

  try {
    if (side == LiquidityOrderSide.BOTH) {
      logger.info(`[cancelOrder] mtsCancelAllOrders request ${exchange} ${tradeType} ${symbol} ${isAlgo}`);
      const response = await trade.mtsCancelAllOrders(tradeType, symbol, isAlgo);
      logger.info(`[cancelOrder] mtsCancelAllOrders response `, response);
    } else {
      logger.info(`[cancelOrder] mtsGetOpenOrders request ${exchange} ${tradeType} ${symbol} ${isAlgo}`);
      const openOrders = await trade.mtsGetOpenOrders(tradeType, symbol);
      logger.info(`[cancelOrder] mtsGetOpenOrders response `, openOrders);

      for (const order of openOrders) {
        if (side == order.side && (entryPrice == 0 || order.price == entryPrice) && (quantity == 0 || order.filledSize == quantity)) {
          logger.info(`[cancelOrder] mtsCancelOrder request ${exchange} ${tradeType} ${symbol} ${side} ${entryPrice} ${quantity} ${order.orderId}`);
          const response = await trade.mtsCancelOrder(tradeType, symbol, order.orderId, isAlgo);
          logger.info(`[cancelOrder] mtsCancelOrder response `, response);
        }
      }
    }

    addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] cancelOrder success ${exchange} ${tradeType} ${symbol} ${side}`);
  } catch (error) {
    logger.error(`[cancelOrder] error=${error}`);
    throw error;
  }
}

// close_positions(symbols, side = both, quantity = 0 (all), totalTP, totalSL)
const closePositions: ScriptCommand = async (trade, script, params) => {
  const exchange = script.exchange;
  const tradeType = script.tradeType;

  const symbols = textArgument(params, 0);
  const side = sideAt(params, 1);
  const quantity = numberArgument(params, 2, 0);
  const totalTP = hasArgument(params, 3) ? toNumber(params[3]) : null;
  const totalSL = hasArgument(params, 4) ? toNumber(params[4]) : null;

  try {
    logger.info(`[closePositions] mtsGetPositions request ${exchange} ${tradeType}`);
    const positions = await trade.mtsGetPositions(tradeType, symbols);
    logger.info(`[closePositions] mtsGetPositions response `, positions);

    if (positions == null || positions.length == 0) {
      addScriptLog(script, LiquidityLogLevel.WARNING, `[${script.id}] no positions to close ${symbols} ${side} ${quantity} ${totalTP} ${totalSL}`);
      return;
    }

    const targetPositions = positions.filter(position =>
      (symbols == "" || symbols.includes(position.symbol)) && (side == LiquidityOrderSide.BOTH || position.side == side));
    const totalPnL = targetPositions.reduce((total, position) => total + position.unRealizedProfit, 0);

    var closedCount = 0, errorCount = 0;
    const tpReached = totalTP == null || totalPnL >= totalTP;
    const slReached = totalSL == null || -totalPnL >= totalSL;

    if (tpReached && slReached) {
      for (const position of targetPositions) {
        const orderSide = oppositeSide(position.side);
        const closeQuantity = quantity == 0 ? position.size : Math.min(quantity, position.size);

        logger.info(`[closePositions] mtsCloseOrder request ${exchange} ${tradeType} ${position.symbol} ${orderSide} ${closeQuantity}`);
        const orderResponse = await trade.mtsCloseOrder(tradeType, position.symbol, orderSide, quantity == 0 ? 0 : closeQuantity);
        logger.info(`[closePositions] mtsCloseOrder response `, orderResponse);

        if (orderResponse == null) {
          errorCount++;
          continue;
        }

        const profit = Math.round(position.unRealizedProfit / position.size * closeQuantity * 100) / 100;
        addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] closePosition success ${exchange} ${tradeType} ${position.symbol} ${side} pnl=${profit}`);
        closedCount++;
      }
    }

    addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] closePositions all success closedCount=${closedCount} errorCount=${errorCount} totalPnl=${totalPnL} ${exchange} ${tradeType} ${symbols} ${side} ${totalTP} ${totalSL}`);
  } catch (error) {
    logger.error(`[closePositions] error=${error}`);
    throw error;
  }
}

// enable_script(enabled = false, scriptId = current)
const enableScript: ScriptCommand = (trade, script, params) => {
  const enabled = params.length > 0 && toBoolean(params[0]);
  const scriptId = textArgument(params, 1, script.id);

  if (trade.enableExecutionScript(scriptId, enabled) == null)
    addScriptLog(script, LiquidityLogLevel.ERROR, `[${script.id}] enableScript failed. cannot find script. scriptId=${scriptId}`);
  else
    addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] enableScript success. scriptId=${scriptId} enabled=${enabled}`);
}

// set_symbols / add_symbols / remove_symbols("SYMBOL1,SYMBOL2", scriptId = current)
const updateScriptSymbols = (name: string, update: (trade: LiquidityTradeBase, scriptId: string, symbols: string[]) => ExecutionScript): ScriptCommand =>
  (trade, script, params) => {
    const symbols = textArgument(params, 0).split(",").map(s => s.trim()).filter(s => s != "");
    const scriptId = textArgument(params, 1, script.id);

    if (update(trade, scriptId, symbols) == null)
      addScriptLog(script, LiquidityLogLevel.ERROR, `[${script.id}] ${name} failed. cannot find script. scriptId=${scriptId}`);
    else
      addScriptLog(script, LiquidityLogLevel.INFO, `[${script.id}] ${name} success. scriptId=${scriptId} symbols=${symbols}`);
  };

// send_telegram_message(chatId, message...)
const sendTelegramMessage: ScriptCommand = async (trade, script, params) => {
  const chatId = textArgument(params, 0);
  const message = params.slice(1).map(toText).join(" ");

  if (!await mtsSendTelegramMessage(chatId, message))
    addScriptLog(script, LiquidityLogLevel.ERROR, `[${script.id}] sendTelegramMessage failed. id=${chatId}`);
}

// add_log(message..., level = info)
const addUserLog: ScriptCommand = (trade, script, params) => {
  const lastParam = params.length > 0 ? toText(params[params.length - 1]).toUpperCase() : "";
  const hasLevel = LiquidityLogLevel[lastParam] != null;
  const level = hasLevel ? LiquidityLogLevel[lastParam] : LiquidityLogLevel.INFO;
  const messageParams = hasLevel ? params.slice(0, -1) : params;
  const message = messageParams.map(param => ` ${toText(param)}`).join("");

  // user logs are only kept on the script, not written to the log file
  addScriptLog(script, level, `[${script.id}] [user log]${message}`, false);
}

const SCRIPT_COMMANDS: { [name: string]: ScriptCommand } = {
  execute_order: executeOrder,
  execute_mexc_order: executeMexcWebOrder,
  cancel_order: cancelOrder,
  close_positions: closePositions,
  enable_script: enableScript,
  set_symbols: updateScriptSymbols("setScriptSymbols", (trade, scriptId, symbols) => trade.setExecutionScriptSymbols(scriptId, symbols)),
  add_symbols: updateScriptSymbols("addScriptSymbols", (trade, scriptId, symbols) => trade.addExecutionScriptSymbols(scriptId, symbols)),
  remove_symbols: updateScriptSymbols("removeScriptSymbols", (trade, scriptId, symbols) => trade.removeExecutionScriptSymbols(scriptId, symbols)),
  add_log: addUserLog,
  delay: async (trade, script, params) => { await delay(numberArgument(params, 0)); },
  send_telegram_message: sendTelegramMessage,
};
