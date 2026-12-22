import { DEFAULT_SETTINGS } from '../../../shared/backtest.js';
import { runBacktest } from '../backtest/engine.js';
import { EXECUTION_DIR, readScriptText, savePerformance, scriptFiles } from '../scripts/catalog.js';

/**
 * Backtests example execution scripts over the whole local history with the default settings, and records each
 * summary in scripts/performance.json for the Scripts page.
 *
 *   npm run script-performance                          the strategies (scripts/execution/strategies)
 *   npm run script-performance -- consolidation         only the named ones (file name, with or without extension,
 *                                                       or "<category>/<file name>")
 *   npm run script-performance -- --all                 every execution script, in any category folder
 */
const args = process.argv.slice(2);
const all = args.includes('--all');
const wanted = args.filter((a) => a !== '--all');
const matches = (file: string, name: string) => {
  const base = file.slice(file.indexOf('/') + 1);
  return file === name || base === name || base.replace(/\.(txt|json)$/, '') === name;
};
const files = scriptFiles(EXECUTION_DIR).filter((f) =>
  wanted.length ? wanted.some((w) => matches(f, w)) : all || f.startsWith('strategies/'),
);
if (files.length === 0) {
  console.error(wanted.length ? `no execution script named ${wanted.join(', ')} in ${EXECUTION_DIR}` : `no scripts in ${EXECUTION_DIR}`);
  process.exit(1);
}

for (const file of files) {
  const text = readScriptText(EXECUTION_DIR, file);
  process.stdout.write(`${file} ... `);
  try {
    const result = await runBacktest(text, DEFAULT_SETTINGS);
    savePerformance(file, text, result);
    const s = result.summary;
    console.log(
      `${s.trades} trades, win ${(s.winRate * 100).toFixed(1)}%, PF ${s.profitFactor?.toFixed(2) ?? '∞'}, ` +
        `P&L ${s.totalPnl.toFixed(2)} (${s.returnPct.toFixed(2)}%), MDD ${s.maxDrawdownPct.toFixed(1)}% ` +
        `in ${(result.elapsedMs / 1000).toFixed(1)} s${result.error ? ` · stopped: ${result.error.message}` : ''}`,
    );
  } catch (e) {
    console.log(`failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
