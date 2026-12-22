import { ScriptVariables } from "../scripts/language"
import { ExchangeType, LiquidityLogLevel, TradeType } from "./enums"
import { LiquidityFuturesTrade } from "./trade"

export type LiquidityLog = {
  time: string,
  level: LiquidityLogLevel,
  log: string,
}

export type ExecutionScript = {
  id: string,
  exchange: ExchangeType,
  tradeType: TradeType,
  symbols: string[],
  executionScript: string,
  errorCount: number,
  maxErrorCount: number,
  interval: number,
  alarmType: number,
  running: boolean,
  trades: LiquidityFuturesTrade[],
  logs: LiquidityLog[],
  /** script variables keyed by `${symbol}_${name}` */
  variables: ScriptVariables,
}
