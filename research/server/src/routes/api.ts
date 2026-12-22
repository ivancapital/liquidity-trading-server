import { Router, json } from 'express';
import type { BacktestRequest } from '../../../shared/backtest.js';
import { PERIOD_HOURS, type DaysResponse, type PeriodHours } from '../../../shared/types.js';
import { normalizeSettings } from '../backtest/engine.js';
import { cancelJob, getJob, startJob } from '../backtest/jobs.js';
import { getBookHeatmap } from '../data/bookStore.js';
import { config } from '../config.js';
import { hasInfoFile } from '../data/infoStore.js';
import { getPeriodView } from '../data/periodService.js';
import { getSnapshotView, listDays, listSnapshotTimes, locateSnapshot } from '../data/snapshotService.js';
import { isValidDate, isValidTime } from '../data/time.js';
import { DISCOVERY_DIR, EXECUTION_DIR, isScriptFile, likeScript, listScripts } from '../scripts/catalog.js';

export const api = Router();

const MAX_SCRIPT_LENGTH = 200_000;

/** Starts a backtest of an execution script over the local history: body `{ script, settings }` → job. */
api.post('/backtest', json({ limit: '512kb' }), (req, res) => {
  const body = (req.body ?? {}) as Partial<BacktestRequest>;
  if (typeof body.script !== 'string' || body.script.trim() === '') {
    res.status(400).json({ error: 'script is required' });
    return;
  }
  if (body.script.length > MAX_SCRIPT_LENGTH) {
    res.status(400).json({ error: `script is longer than ${MAX_SCRIPT_LENGTH} characters` });
    return;
  }
  try {
    res.json(startJob({ script: body.script, settings: normalizeSettings(body.settings) }));
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/** The example scripts of the Scripts page, with their recorded performance / stats. */
api.get('/scripts', (_req, res) => {
  res.json(listScripts());
});

/** Like (`{ liked: true }`) or unlike (`{ liked: false }`) a discovery or execution script → `{ likes }`. */
api.post('/scripts/:kind/:file/like', json(), (req, res) => {
  const kind = String(req.params.kind);
  const file = String(req.params.file);
  if ((kind !== 'discovery' && kind !== 'execution') || !isScriptFile(kind === 'discovery' ? DISCOVERY_DIR : EXECUTION_DIR, file)) {
    res.status(404).json({ error: 'unknown script' });
    return;
  }
  const liked = (req.body as { liked?: unknown } | undefined)?.liked;
  if (typeof liked !== 'boolean') {
    res.status(400).json({ error: 'liked must be true or false' });
    return;
  }
  res.json({ likes: likeScript(kind, file, liked ? 1 : -1) });
});

/** Progress, and the result once the job has finished. */
api.get('/backtest/:id', (req, res) => {
  const job = getJob(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: 'unknown backtest job' });
    return;
  }
  res.json(job);
});

api.post('/backtest/:id/cancel', (req, res) => {
  const job = cancelJob(String(req.params.id));
  if (!job) {
    res.status(404).json({ error: 'unknown backtest job' });
    return;
  }
  res.json(job);
});

api.get('/days', (_req, res) => {
  const body: DaysResponse = {
    exchange: config.exchange,
    symbol: config.symbol,
    timeframe: config.timeframe,
    days: listDays(),
  };
  res.json(body);
});

api.get('/days/:date/snapshots', (req, res) => {
  const date = String(req.params.date);
  if (!isValidDate(date)) {
    res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    return;
  }
  if (!hasInfoFile(date)) {
    res.status(404).json({ error: `no data for ${date}` });
    return;
  }
  res.json(listSnapshotTimes(date));
});

/** Multi-snapshot history heatmap ending at a snapshot: ?date=&time=&hours=24|48|72|168|336|720 */
api.get('/period', (req, res) => {
  const date = String(req.query.date ?? '');
  const time = String(req.query.time ?? '');
  const hours = Number(req.query.hours);
  if (!isValidDate(date) || !isValidTime(time)) {
    res.status(400).json({ error: 'date (YYYY-MM-DD) and time ("YYYY-MM-DD HH:MM:SS") are required' });
    return;
  }
  if (!(PERIOD_HOURS as readonly number[]).includes(hours)) {
    res.status(400).json({ error: `hours must be one of ${PERIOD_HOURS.join(', ')}` });
    return;
  }
  const started = Date.now();
  const view = getPeriodView(date, time, hours as PeriodHours, req.query.history === 'snapshot' ? 'snapshot' : 'asof');
  if (!view) {
    res.status(404).json({ error: `no snapshot ${time} in ${date}` });
    return;
  }
  res.setHeader('X-Build-Ms', String(Date.now() - started));
  res.json(view);
});

/** Snapshot at (or latest before) a UTC epoch-ms timestamp → { date, time, timestamp }. */
api.get('/locate', (req, res) => {
  const ts = Number(req.query.ts);
  if (!Number.isFinite(ts)) {
    res.status(400).json({ error: 'ts must be epoch milliseconds' });
    return;
  }
  const found = locateSnapshot(ts);
  if (!found) {
    res.status(404).json({ error: 'no snapshot near that time' });
    return;
  }
  res.json(found);
});

api.get('/snapshot', (req, res) => {
  const date = String(req.query.date ?? '');
  const time = String(req.query.time ?? '');
  if (!isValidDate(date)) {
    res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    return;
  }
  if (!isValidTime(time)) {
    res.status(400).json({ error: 'time must be "YYYY-MM-DD HH:MM:SS"' });
    return;
  }
  const history = req.query.history === 'asof' ? 'asof' : 'snapshot';
  const view = getSnapshotView(date, time, history);
  if (!view) {
    res.status(404).json({ error: `no snapshot ${time} in ${date}` });
    return;
  }
  res.json(view);
});

/** Order-book liquidity heatmap on the slots of the snapshot window (no `hours`) or of a period. */
api.get('/book', (req, res) => {
  const date = String(req.query.date ?? '');
  const time = String(req.query.time ?? '');
  if (!isValidDate(date) || !isValidTime(time)) {
    res.status(400).json({ error: 'date (YYYY-MM-DD) and time ("YYYY-MM-DD HH:MM:SS") are required' });
    return;
  }
  let hours: PeriodHours | null = null;
  if (req.query.hours !== undefined) {
    const h = Number(req.query.hours);
    if (!(PERIOD_HOURS as readonly number[]).includes(h)) {
      res.status(400).json({ error: `hours must be one of ${PERIOD_HOURS.join(', ')}` });
      return;
    }
    hours = h as PeriodHours;
  }
  const started = Date.now();
  const book = getBookHeatmap(date, time, hours);
  if (!book) {
    res.status(404).json({ error: `no snapshot ${time} in ${date}` });
    return;
  }
  res.setHeader('X-Build-Ms', String(Date.now() - started));
  res.json(book);
});
