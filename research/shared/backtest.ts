/** Types shared by the script backtester (server) and its panel (client). */

export interface BacktestSettings {
  /** Inclusive UTC file dates "YYYY-MM-DD"; empty = from the first / to the last local day. */
  startDate: string;
  endDate: string;
  /** Starting futures wallet balance (USDT). */
  startBalance: number;
  /** Account leverage: an order needs notional / leverage of free margin. */
  leverage: number;
  /** Fee per fill, percent of notional. */
  feePct: number;
  /** Slippage of market and triggered fills, percent of price. */
  slippagePct: number;
  /** Bars of local history skipped before the first script run so indicators have data to look back on. */
  warmupBars: number;
  /** Script errors tolerated before the run stops (like `maxErrorCount` of a live script). Missing data always stops the run. */
  maxErrorCount: number;
  /** Skip the script on bars whose local snapshot is missing instead of stopping the run. */
  skipMissingSnapshots: boolean;
}

export const DEFAULT_SETTINGS: BacktestSettings = {
  startDate: '',
  endDate: '',
  startBalance: 10_000,
  leverage: 20,
  feePct: 0.05,
  slippagePct: 0,
  warmupBars: 500,
  maxErrorCount: 0,
  skipMissingSnapshots: true,
};

export type Side = 'long' | 'short';

/** One simulated execution. */
export interface Fill {
  /** UTC ms of the bar the fill happened in. */
  ts: number;
  side: 'BUY' | 'SELL';
  price: number;
  qty: number;
  fee: number;
  /** Realised profit of the part of the fill that reduced a position (before fees). */
  pnl: number;
  /** market, limit, stop, take_profit, close_positions, liquidation, end */
  reason: string;
}

/** One round trip: from flat to a position and back to flat. */
export interface Trade {
  id: number;
  side: Side;
  entryTs: number;
  /** Size-weighted average price of the fills that opened / added to the position. */
  entryPrice: number;
  exitTs: number;
  /** Size-weighted average price of the fills that reduced / closed it. */
  exitPrice: number;
  /** Largest position size reached. */
  qty: number;
  /** Net profit after fees. */
  pnl: number;
  fees: number;
  /** Net profit as a percentage of the entry notional. */
  returnPct: number;
  barsHeld: number;
  /** Reason of the fill that closed the position. */
  exitReason: string;
  balanceAfter: number;
  fills: Fill[];
}

export interface GroupStats {
  trades: number;
  wins: number;
  winRate: number;
  pnl: number;
  /** null when there is no losing trade. */
  profitFactor: number | null;
}

export interface BacktestSummary {
  periodStart: number;
  periodEnd: number;
  /** Bars the script ran on. */
  barsRun: number;
  /** Bars skipped because their snapshot is missing (only with `skipMissingSnapshots`). */
  barsSkipped: number;
  commandsExecuted: number;
  scriptErrors: number;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  /** null when there is no losing trade. */
  profitFactor: number | null;
  avgPnl: number;
  totalPnl: number;
  totalFees: number;
  returnPct: number;
  endBalance: number;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  avgBarsHeld: number;
  buyHoldReturnPct: number;
  bySide: Record<string, GroupStats>;
  byMonth: Record<string, GroupStats>;
  byExit: Record<string, GroupStats>;
}

export interface EquityPoint {
  ts: number;
  equity: number;
}

export interface ScriptLog {
  ts: number;
  level: string;
  log: string;
}

export interface BacktestError {
  message: string;
  /** UTC ms of the bar the script was running on, when the error came from the script. */
  ts?: number;
  /** True when the script asked for data that is not in the local history. */
  missingData: boolean;
  /** True when the missing data is one bar's snapshot, which `skipMissingSnapshots` would step over. */
  skippable?: boolean;
}

export interface BacktestResult {
  generatedAt: number;
  elapsedMs: number;
  settings: BacktestSettings;
  summary: BacktestSummary;
  trades: Trade[];
  equity: EquityPoint[];
  /** Newest script and simulator logs (capped). */
  logs: ScriptLog[];
  logsDropped: number;
  /** Script variables after the last run. */
  variables: Record<string, string | number | boolean | null>;
  /** What the simulation assumed, plus data gaps inside the period. */
  notes: string[];
  /** Set when the run stopped early; everything above covers the bars up to that point. */
  error?: BacktestError;
}

export type JobStatus = 'running' | 'done' | 'cancelled' | 'failed';

export interface BacktestJob {
  id: string;
  status: JobStatus;
  /** Bars processed / bars in the period. */
  done: number;
  total: number;
  result?: BacktestResult;
  /** Failure outside the simulation (bad request, crashed worker). */
  error?: string;
}

export interface BacktestRequest {
  script: string;
  settings: Partial<BacktestSettings>;
}
