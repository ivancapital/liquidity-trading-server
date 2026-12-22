import { parentPort, workerData } from 'node:worker_threads';
import type { BacktestRequest } from '../../../shared/backtest.js';
import { runBacktest } from './engine.js';

/** Runs one backtest off the server's event loop so the heatmap viewer stays responsive. */
const { script, settings } = workerData as BacktestRequest;

runBacktest(script, settings, (done, total) => parentPort?.postMessage({ type: 'progress', done, total }))
  .then((result) => parentPort?.postMessage({ type: 'result', result }))
  .catch((e: unknown) => parentPort?.postMessage({ type: 'failed', error: e instanceof Error ? e.message : String(e) }));
