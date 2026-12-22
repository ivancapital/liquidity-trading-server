import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { warmColumnsInBackground } from './data/columnStore.js';
import { api } from './routes/api.js';

/**
 * Research server: heatmap history viewer and execution script backtester.
 *
 * It is a separate process from the trading server on purpose. Parsing the snapshot files and replaying
 * scripts is CPU heavy, and the trading server runs every live script on one event loop and exits on an
 * uncaught exception. Nothing here can delay or crash a live script.
 */
const app = express();
app.disable('x-powered-by');

// No login and no access key: anyone who can reach the port can use the API.
app.use('/api', api);

// The built client (`npm run build`). In development Vite serves it (port 5173) and proxies /api here.
if (fs.existsSync(config.clientDist)) {
  app.use(express.static(config.clientDist));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(config.clientDist, 'index.html'));
  });
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: err instanceof Error ? err.message : 'internal error' });
});

app.listen(config.port, config.host, () => {
  console.log(`[research] http://${config.host}:${config.port}  quotes=${config.quotesDir}`);
  console.log(`[research] ${config.exchange} ${config.symbol} ${config.timeframe}s`);
  if (!fs.existsSync(config.quotesDir)) console.warn(`[research] quotes folder not found: ${config.quotesDir} (set QUOTES_DIR)`);
  if (!fs.existsSync(config.clientDist)) console.warn('[research] client is not built: run `npm run build`');
  // Period views need one compact column per snapshot; build them ahead of the first request.
  warmColumnsInBackground();
});
