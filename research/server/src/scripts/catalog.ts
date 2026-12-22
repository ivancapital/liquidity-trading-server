import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BacktestResult } from '../../../shared/backtest.js';
import type { DiscoveryScriptCard, ExecutionScriptCard, ScriptCategory, ScriptPerformance, ScriptsResponse } from '../../../shared/scripts.js';
import { config } from '../config.js';

/**
 * The example scripts shown on the Scripts page, one sub-folder per category:
 *
 *   scripts/execution/<category>/*.txt    execution script text (strategies)
 *   scripts/execution/<category>/*.json   execution scripts copied from the trading client (`npm run import-scripts`)
 *   scripts/discovery/<category>/*.json   discovery scripts copied from the trading client
 *   scripts/discovery/<category>/*.txt    discovery script text
 *   scripts/performance.json              latest backtest of execution scripts (`npm run script-performance`)
 *   scripts/discovery/stats.json          likes (the like button) and, for .txt scripts, symbol counts
 *   scripts/execution/stats.json          likes of the execution scripts
 *
 * Scripts are keyed by "<category>/<file name>".
 */
const SCRIPTS_DIR = path.join(config.researchRoot, 'scripts');
export const EXECUTION_DIR = path.join(SCRIPTS_DIR, 'execution');
export const DISCOVERY_DIR = path.join(SCRIPTS_DIR, 'discovery');
const PERFORMANCE_FILE = path.join(SCRIPTS_DIR, 'performance.json');
const DISCOVERY_STATS_FILE = path.join(DISCOVERY_DIR, 'stats.json');
const EXECUTION_STATS_FILE = path.join(EXECUTION_DIR, 'stats.json');

/** Known categories, in the order the page shows them. Other sub-folders follow, named after the folder. */
const EXECUTION_CATEGORIES: ScriptCategory[] = [{ key: 'strategies', label: 'Strategies' }];
const DISCOVERY_CATEGORIES: ScriptCategory[] = [{ key: 'completed', label: 'Completed' }];

/** An execution script as exported by the trading client (the fields that are kept). */
interface ClientExecutionScript {
  Id: string;
  Exchange?: string;
  TradeType?: string;
  Symbols?: string[];
  ExecutionScript: string;
}

/** A discovery script as exported by the trading client (the fields that are kept). */
interface ClientDiscoveryScript {
  Name: string;
  ConditionScript: string;
  ResultFormat?: string;
  AppliedSymbols?: string[];
  CheckIntervalSeconds?: number;
}

type StoredPerformance = Omit<ScriptPerformance, 'current'> & { hash: string };
interface DiscoveryStats {
  symbols?: number;
  likes?: number;
}

export const textHash = (text: string) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Written to a temporary file first, so a crash never leaves half a file behind. */
function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The categories of a script folder: its sub-folders, known ones first. */
function categoriesOf(dir: string, known: ScriptCategory[]): ScriptCategory[] {
  let folders: string[] = [];
  try {
    folders = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
  const ordered = known.filter((c) => folders.includes(c.key));
  const extra = folders
    .filter((f) => !known.some((c) => c.key === f))
    .sort()
    .map((key) => ({ key, label: capitalize(key.replace(/[-_]+/g, ' ')) }));
  return [...ordered, ...extra];
}

/** Script files of every category of a folder, as "<category>/<file name>", in category then name order. */
export function scriptFiles(dir: string, known: ScriptCategory[] = dir === DISCOVERY_DIR ? DISCOVERY_CATEGORIES : EXECUTION_CATEGORIES): string[] {
  return categoriesOf(dir, known).flatMap((c) => {
    try {
      return fs
        .readdirSync(path.join(dir, c.key), { withFileTypes: true })
        .filter((e) => e.isFile() && (e.name.endsWith('.txt') || e.name.endsWith('.json')))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => `${c.key}/${name}`);
    } catch {
      return [];
    }
  });
}

/** A "<category>/<file name>" that is one of the scripts of `dir` (never anything else). */
export function isScriptFile(dir: string, file: string): boolean {
  return scriptFiles(dir).includes(file);
}

/** The script text of a script file (.txt as it is, .json the script field of a trading client export). */
export function readScriptText(dir: string, file: string): string {
  const raw = fs.readFileSync(path.join(dir, file), 'utf8');
  if (!file.endsWith('.json')) return raw;
  const j = JSON.parse(raw) as Partial<ClientExecutionScript & ClientDiscoveryScript>;
  return j.ExecutionScript ?? j.ConditionScript ?? '';
}

const BANNER = /^\/\/\s*\*{3,}/;

/**
 * The first paragraph of the comment at the top of a script, after a "// ***** Name ***** modified on ..." banner.
 * "input parameters" and similar section labels are not a description.
 */
function headerComment(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let i = 0;
  while (i < lines.length && (lines[i] === '' || BANNER.test(lines[i]))) i++;
  const paragraph: string[] = [];
  for (; i < lines.length && lines[i].startsWith('//'); i++) {
    const body = lines[i].replace(/^\/\/\s*/, '');
    if (body === '') break;
    paragraph.push(body);
  }
  const joined = paragraph.join(' ');
  // A comment right above a function documents that function, not the script.
  if (/^function\b/.test(lines[i] ?? '')) return '';
  return /^input parameters\b/i.test(joined) ? '' : joined;
}

/** Name and description of a plain script file: "// Name: what it does" on top, or the file name. */
function describeText(file: string, text: string): { name: string; description: string } {
  const fallbackName = capitalize(path.basename(file).replace(/\.txt$/, '').replace(/[-_]+/g, ' '));
  const comment = headerComment(text);
  const colon = comment.indexOf(':');
  if (colon > 0 && colon <= 60) return { name: comment.slice(0, colon).trim(), description: capitalize(comment.slice(colon + 1).trim()) };
  return { name: fallbackName, description: capitalize(comment) };
}

const every = (seconds: number | undefined) => {
  if (!seconds) return '';
  return seconds % 3600 === 0 ? ` every ${seconds / 3600} h` : seconds % 60 === 0 ? ` every ${seconds / 60} min` : ` every ${seconds} s`;
};

export function listScripts(): ScriptsResponse {
  const performance = readJson<Record<string, StoredPerformance>>(PERFORMANCE_FILE, {});
  const executionStats = readJson<Record<string, { likes?: number }>>(EXECUTION_STATS_FILE, {});
  const execution: ExecutionScriptCard[] = scriptFiles(EXECUTION_DIR).map((file) => {
    const category = file.slice(0, file.indexOf('/'));
    const text = readScriptText(EXECUTION_DIR, file);
    let name: string;
    let description: string;
    let symbols: string[] | null = null;
    if (file.endsWith('.json')) {
      const j = readJson<Partial<ClientExecutionScript>>(path.join(EXECUTION_DIR, file), {});
      name = (j.Id ?? path.basename(file, '.json')).replace(/_/g, ' ');
      symbols = Array.isArray(j.Symbols) ? j.Symbols : [];
      const setUp = symbols.length ? `Set up for ${symbols.join(', ')}${j.TradeType ? ` ${j.TradeType}` : ''}.` : '';
      description = capitalize(headerComment(text)) || setUp;
    } else {
      ({ name, description } = describeText(file, text));
    }
    const stored = performance[file];
    let perf: ScriptPerformance | null = null;
    if (stored) {
      const { hash, ...rest } = stored;
      perf = { ...rest, current: hash === textHash(text) };
    }
    const likes = executionStats[file]?.likes;
    return { file, category, name, description, text, symbols, performance: perf, likes: typeof likes === 'number' ? likes : 0 };
  });

  const stats = readJson<Record<string, DiscoveryStats>>(DISCOVERY_STATS_FILE, {});
  const discovery: DiscoveryScriptCard[] = scriptFiles(DISCOVERY_DIR).map((file) => {
    const category = file.slice(0, file.indexOf('/'));
    const text = readScriptText(DISCOVERY_DIR, file);
    const s = stats[file] ?? {};
    let name: string;
    let description: string;
    let symbolCount: number | null = typeof s.symbols === 'number' ? s.symbols : null;
    if (file.endsWith('.json')) {
      const j = readJson<Partial<ClientDiscoveryScript>>(path.join(DISCOVERY_DIR, file), {});
      name = j.Name ?? path.basename(file, '.json');
      if (Array.isArray(j.AppliedSymbols)) symbolCount = j.AppliedSymbols.length;
      const runs = symbolCount != null ? `Checks ${symbolCount} symbol${symbolCount === 1 ? '' : 's'}${every(j.CheckIntervalSeconds)}.` : '';
      description = capitalize(headerComment(text)) || runs;
    } else {
      ({ name, description } = describeText(file, text));
    }
    return { file, category, name, description, text, symbolCount, likes: typeof s.likes === 'number' ? s.likes : 0 };
  });

  return {
    categories: { discovery: categoriesOf(DISCOVERY_DIR, DISCOVERY_CATEGORIES), execution: categoriesOf(EXECUTION_DIR, EXECUTION_CATEGORIES) },
    discovery,
    execution,
  };
}

/** Adds (+1) or takes back (-1) a like of a discovery or execution script; returns the new count. */
export function likeScript(kind: 'discovery' | 'execution', file: string, delta: 1 | -1): number {
  const statsFile = kind === 'discovery' ? DISCOVERY_STATS_FILE : EXECUTION_STATS_FILE;
  const stats = readJson<Record<string, DiscoveryStats>>(statsFile, {});
  const entry = (stats[file] ??= {});
  entry.likes = Math.max(0, (entry.likes ?? 0) + delta);
  writeJson(statsFile, stats);
  return entry.likes;
}

/** Records the backtest of an example execution script ("<category>/<file name>"). */
export function savePerformance(file: string, text: string, result: BacktestResult): void {
  const performance = readJson<Record<string, StoredPerformance>>(PERFORMANCE_FILE, {});
  const s = result.summary;
  performance[file] = {
    hash: textHash(text),
    trades: s.trades,
    winRate: s.winRate,
    profitFactor: s.profitFactor,
    totalPnl: s.totalPnl,
    returnPct: s.returnPct,
    maxDrawdownPct: s.maxDrawdownPct,
    maxDrawdownUsd: s.maxDrawdownUsd,
    startBalance: result.settings.startBalance,
    periodStart: s.periodStart,
    periodEnd: s.periodEnd,
    ranAt: result.generatedAt,
    ...(result.error ? { error: result.error.message } : {}),
  };
  writeJson(PERFORMANCE_FILE, performance);
}
