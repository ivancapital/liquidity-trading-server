import { getStrategyAllParameters, getStrategyParameter, setStrategyParameter, startStrategy } from "../strategies";
import { logger } from '../monitor/logger';
import { createRoute } from "./route-helper";

export const runStrategy = createRoute("runStrategy", { session: false, required: ["strategyId"] }, async ({ data }) => {
  // resolves right after the strategy is launched; false when it is unknown or already running
  const success = await startStrategy(data.strategyId);

  return { success };
});

export const getAllParameters = createRoute("getAllParameters", { session: false }, () =>
  getStrategyAllParameters());

export const getParameter = createRoute("getParameter", { session: false, required: ["key"] }, ({ data }) =>
  ({ value: getStrategyParameter(data.key) }));

export const setParameter = createRoute("setParameter", { session: false, required: ["key", "value"] }, ({ data }) => {
  const result = setStrategyParameter(data.key, data.value);

  logger.info(`set parameter success. result=${result} key=${data.key} value=${data.value}`);

  return { result };
});
