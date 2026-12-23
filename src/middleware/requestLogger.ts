import { RequestHandler } from 'express';
import pinoHttp from 'pino-http';
import { logger } from '../config/logger';

export const requestLogger: RequestHandler = pinoHttp({
  logger,
  autoLogging: {
    ignore: (req) => req.url === '/health',
  },
  customLogLevel: (_req, res, err) => {
    if (res.statusCode >= 500 || err) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
});
