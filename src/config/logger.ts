import pino from 'pino';
import { env } from './env';

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
  base: { service: 'tomato-backend' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'password',
      'passwordHash',
      'token',
    ],
    censor: '[REDACTED]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});
