import { logger } from '../monitor/logger';
import { createRoute } from "./route-helper";
import { mtsDiscoverSymbols } from "../scripts/discover";
import { ExecutionScript } from "../models/script";

export const getAllScripts = createRoute("getAllScripts", {}, ({ trade }) =>
  trade.getAllExecutionScripts());

export const getScriptById = createRoute("getScriptById", { required: ["scriptId"] }, ({ data, trade }) =>
  trade.getExecutionScriptById(data.scriptId));

export const stopScript = createRoute("stopScript", { required: ["scriptId"] }, ({ data, trade }) => {
  logger.info(`[stopScript] `, data.scriptId);

  return trade.stopExecutionScript(data.scriptId);
});

export const removeScript = createRoute("removeScript", { required: ["scriptId"] }, ({ data, trade }) => {
  logger.info(`[removeScript] `, data.scriptId);
  trade.removeExecutionScript(data.scriptId);

  return { success: true };
});

export const runScript = createRoute("runScript", { required: ["script"] }, ({ data, trade }) => {
  const executionScript = data.script as ExecutionScript;
  logger.info(`[runScript] `, executionScript.id);

  const script = trade.runExecutionScript(executionScript);

  return { script };
});

export const discoverSymbols = createRoute("discoverSymbols", { required: ["tradeType", "script", "result", "symbols"] }, ({ data, trade }) => {
  logger.info(`[discoverSymbols] ${data.name}`);

  const symbols = data.symbols.split(',').map(symbol => symbol.trim());

  // results are delivered through the socket server when discovery finishes
  mtsDiscoverSymbols(trade, data.name, data.tradeType, data.script, data.result, symbols, {})
    .catch(error => logger.error(`[discoverSymbols] ${data.name} error`, error));

  return { success: true };
});

export const getScriptVariables = createRoute("getScriptVariables", { required: ["scriptId"] }, ({ data, trade }) =>
  trade.getExecutionScriptVariables(data.scriptId));

export const setScriptVariables = createRoute("setScriptVariables", { required: ["scriptId", "variables"] }, ({ data, trade }) =>
  trade.setExecutionScriptVariables(data.scriptId, data.variables));
