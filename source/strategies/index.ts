import { getPairTradingOkxParameters, isPairTradingOkxStrategyActive, startPairTradingOkxStrategy } from "./pair-trading-okx";
import { logger } from '../monitor/logger';
import { Strategy } from '../models/strategy';
import { getBBUpTrendParameters, isBBUpTrendStrategyActive, startBBUpTrendStrategy } from './bb-up-trend';

var _strategy: Strategy;

const STRATEGIES = {
  [Strategy.BB_UP_TREND]: { isActive: isBBUpTrendStrategyActive, start: startBBUpTrendStrategy },
  [Strategy.PAIR_TRADING_OKX]: { isActive: isPairTradingOkxStrategyActive, start: startPairTradingOkxStrategy },
};

/** Starts a strategy in the background. Returns false when it is unknown or already running. */
export const startStrategy = async (strategy: Strategy) => {
  const entry = STRATEGIES[strategy];
  if (!entry) {
    logger.error(`${strategy} has not been found. starting strategy failed.`);
    return false;
  }

  if (entry.isActive()) {
    logger.warn(`${strategy} is already running.`);
    return false;
  }

  // strategies loop until they stop, so they are not awaited
  entry.start().catch(error => logger.error(`${strategy} strategy error. `, error));

  _strategy = strategy;

  return true;
};

export const getStrategyAllParameters = () => {
  switch(_strategy) {
    case Strategy.BB_UP_TREND:
      return getBBUpTrendParameters();
    case Strategy.PAIR_TRADING_OKX:
      return getPairTradingOkxParameters();
  }
}

export const getStrategyParameter = (key: string) => {
  switch(_strategy) {
    case Strategy.BB_UP_TREND:
      return getValue(key, getBBUpTrendParameters());
    case Strategy.PAIR_TRADING_OKX:
      return getValue(key, getPairTradingOkxParameters());
  }
}

export const setStrategyParameter = (key: string, value: any) => {
  switch(_strategy) {
    case Strategy.BB_UP_TREND:
      return setValue(key, value, getBBUpTrendParameters());
    case Strategy.PAIR_TRADING_OKX:
      return setValue(key, value, getPairTradingOkxParameters());
    default:
      return false;
  }
}

// "a.b[0].c" -> ["a", "b", "0", "c"]
const getPath = (expression: string) => expression.replace(/[/g, '.').replace(/]/g, '').split('.');

export const getValue = (expression: string, obj) => {
  return getPath(expression).reduce((variable, key) => variable?.[key], obj);
}

export const setValue = (expression: string, value: string, obj) => {
  const names = getPath(expression);
  const lastName = names.pop();
  const target = names.reduce((variable, key) => variable?.[key], obj);

  if (target == null)
    return undefined;

  // keep the type of the existing value
  if (typeof target[lastName] == 'number')
    target[lastName] = parseFloat(value);
  else if (typeof target[lastName] == 'boolean')
    target[lastName] = `${value}`.toLowerCase() == 'true';
  else
    target[lastName] = value;

  return target[lastName];
}