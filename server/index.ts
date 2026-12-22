import dotenv from 'dotenv';
dotenv.config();

import express, { Application } from 'express';

import { assignRoutes } from './routes';
import { logger } from './monitor/logger';
import { startSocketServer } from './services/socket-api';
import { startCoinglassService } from './services/coinglass';
import { generateKeys } from './utils/hash';

// sessions and running scripts live in memory; log stray async failures instead of letting them kill the process
process.on('unhandledRejection', reason => {
  logger.error(`unhandled promise rejection `, reason);
});

// state may be corrupt after an uncaught exception; exit and let the process manager (pm2) restart
process.on('uncaughtException', error => {
  console.error(`uncaught exception`, error);
  logger.error(`uncaught exception `, error);
  process.exit(1);
});

// payload encryption keys must exist before the first request is served
generateKeys();

const app: Application = express();

// body parsing middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// routes
assignRoutes(app);

// start server
const server = app.listen(parseInt(process.env.HTTP_PORT), '0.0.0.0', async (): Promise<void> => {
  logger.info(`liquidity trading server started.`);
  logger.info(`liquidity trading server listening on ${process.env.HTTP_PORT} port...`);

  await startSocketServer(app);
  await startCoinglassService();
});

server.on('error', error => {
  logger.error(`starting server error! `, error);
});
