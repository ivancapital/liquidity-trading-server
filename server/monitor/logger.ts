import * as fs from 'fs';
import util from 'util';
import * as SimpleNodeLogger from 'simple-node-logger';

// simple-node-logger calls util.isDate, which was removed in Node 23
if (typeof util['isDate'] != 'function') {
  util['isDate'] = (value: any) => value instanceof Date;
}

const LOG_DIRECTORY = './log';

// the rolling file appender needs the directory to exist before the first write
fs.mkdirSync(LOG_DIRECTORY, { recursive: true });

const manager = SimpleNodeLogger.createLogManager();
const options = {
  errorEventName:'error',
  logDirectory: LOG_DIRECTORY,
  fileNamePattern:'mts-<DATE>.log',
  dateFormat:'YYYY.MM.DD',
  timestampFormat: 'YYYY-MM-DD HH:mm:ss',
};

manager.createRollingFileAppender(options);

export const logger = manager.createLogger();
