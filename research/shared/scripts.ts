/** Types of the example script catalog (the Scripts page). */

/** Backtest of an example execution script, kept in scripts/performance.json by `npm run script-performance`. */
export interface ScriptPerformance {
  trades: number;
  winRate: number;
  /** null when there is no losing trade. */
  profitFactor: number | null;
  totalPnl: number;
  returnPct: number;
  maxDrawdownPct: number;
  maxDrawdownUsd: number;
  startBalance: number;
  periodStart: number;
  periodEnd: number;
  /** UTC ms of the run. */
  ranAt: number;
  /** Set when the run stopped early; the numbers cover the bars before that. */
  error?: string;
  /** False when the script file changed after the run. */
  current: boolean;
}

/** A group of scripts: a sub-folder of scripts/execution or scripts/discovery. */
export interface ScriptCategory {
  key: string;
  label: string;
}

interface ScriptCardBase {
  /** Path inside scripts/execution or scripts/discovery: "<category>/<file name>". */
  file: string;
  category: string;
  name: string;
  /** The script's own header comment, or a line about what it was set up for. */
  description: string;
  text: string;
}

export interface ExecutionScriptCard extends ScriptCardBase {
  /** Symbols the trading client ran the script on; null for a plain script file, which runs on any symbol. */
  symbols: string[] | null;
  performance: ScriptPerformance | null;
  likes: number;
}

export interface DiscoveryScriptCard extends ScriptCardBase {
  /** Symbols the script is applied to in the trading client; null when not recorded. */
  symbolCount: number | null;
  likes: number;
}

export interface ScriptsResponse {
  categories: { discovery: ScriptCategory[]; execution: ScriptCategory[] };
  discovery: DiscoveryScriptCard[];
  execution: ExecutionScriptCard[];
}
