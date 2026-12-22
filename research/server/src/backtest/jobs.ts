import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { BacktestJob, BacktestRequest, BacktestResult } from '../../../shared/backtest.js';

type WorkerMessage =
  | { type: 'progress'; done: number; total: number }
  | { type: 'result'; result: BacktestResult }
  | { type: 'failed'; error: string };

/** Finished jobs kept so a client that is still polling can read its result. */
const KEEP_JOBS = 5;

const jobs = new Map<string, BacktestJob>();
let running: { id: string; worker: Worker } | null = null;

function finish(id: string, update: Partial<BacktestJob>): void {
  const job = jobs.get(id);
  if (!job || job.status !== 'running') return;
  Object.assign(job, update);
  if (running?.id === id) running = null;
}

/** Starts a backtest in a worker thread. Only one runs at a time; a new run cancels the previous one. */
export function startJob(request: BacktestRequest): BacktestJob {
  if (running) cancelJob(running.id);

  const job: BacktestJob = { id: randomUUID(), status: 'running', done: 0, total: 0 };
  jobs.set(job.id, job);
  while (jobs.size > KEEP_JOBS) jobs.delete(jobs.keys().next().value as string);

  const worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: request });
  running = { id: job.id, worker };

  worker.on('message', (message: WorkerMessage) => {
    if (message.type === 'progress') {
      job.done = message.done;
      job.total = message.total;
    } else if (message.type === 'result') {
      finish(job.id, { status: 'done', result: message.result });
    } else {
      finish(job.id, { status: 'failed', error: message.error });
    }
  });
  worker.on('error', (e) => finish(job.id, { status: 'failed', error: e.message }));
  worker.on('exit', () => finish(job.id, { status: 'failed', error: 'the backtest worker stopped unexpectedly' }));

  return job;
}

export function getJob(id: string): BacktestJob | undefined {
  return jobs.get(id);
}

export function cancelJob(id: string): BacktestJob | undefined {
  const job = jobs.get(id);
  if (job && running?.id === id) {
    const { worker } = running;
    finish(id, { status: 'cancelled' });
    void worker.terminate();
  }
  return job;
}
