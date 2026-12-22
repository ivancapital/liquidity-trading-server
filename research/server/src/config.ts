import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The `research` folder. */
const researchRoot = path.resolve(here, '..', '..');
/** The liquidity-trading-server repository. */
const repoRoot = path.resolve(researchRoot, '..');

// Optional research/.env (QUOTES_DIR, RESEARCH_PORT, ...). Values already in the environment win.
const envFile = path.join(researchRoot, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export const config = {
  researchRoot,
  /** Trading server sources; the script interpreter is imported from here. */
  sourceDir: path.join(repoRoot, 'source'),
  /**
   * Folder holding `YYYY-MM/<exchange>_<symbol>_<timeframe>_<date>[-info].csv`. Read in place by the viewer and
   * the backtester. Defaults to the quotes folder of a liquidity-trading-research checkout
   * next to this repository.
   */
  quotesDir: path.resolve(process.env.QUOTES_DIR ?? path.join(repoRoot, '..', 'liquidity-trading-research', 'quotes')),
  /** Built client bundle (`npm run build`). */
  clientDist: path.join(researchRoot, 'client', 'dist'),
  port: Number(process.env.RESEARCH_PORT ?? 3320),
  host: process.env.RESEARCH_HOST ?? '0.0.0.0',
  exchange: process.env.EXCHANGE ?? 'binance',
  symbol: process.env.SYMBOL ?? 'BTCUSDT',
  /** Bar length in seconds. The local history only has 5 minute data. */
  timeframe: Number(process.env.TIMEFRAME ?? 300),
  /**
   * Fallback offset (minutes) between the CSV wall-clock strings and UTC, used only
   * when a snapshot carries no order-book timestamp to derive it from.
   */
  defaultSourceOffsetMinutes: Number(process.env.SOURCE_TZ_OFFSET_MINUTES ?? 120),
};
