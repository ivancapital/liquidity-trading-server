import { createRoute } from "./route-helper";

export const getAllPrices = createRoute("getAllPrices", { required: ["tradeType"] }, ({ data, trade }) =>
  trade.mtsGetAllPrices(data.tradeType));
