import { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../common/errors';
import { sendError } from '../common/response';
import { logger } from '../config/logger';

export function notFoundHandler(req: Request, res: Response): void {
  sendError(res, 404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error({ err, path: req.path, method: req.method }, 'Server AppError');
    }
    sendError(res, err.statusCode, err.code, err.message, err.details);
    return;
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    sendError(res, 400, 'VALIDATION_ERROR', 'Request validation failed', details);
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
    sendError(res, 400, 'INVALID_JSON', 'Malformed JSON request body');
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      sendError(res, 409, 'UNIQUE_CONSTRAINT_VIOLATION', 'A record with this value already exists');
      return;
    }
    if (err.code === 'P2025') {
      sendError(res, 404, 'RECORD_NOT_FOUND', 'Requested record was not found');
      return;
    }
    if (err.code === 'P2003') {
      sendError(res, 400, 'FOREIGN_KEY_VIOLATION', 'Referenced record does not exist');
      return;
    }
    logger.error({ err, path: req.path, method: req.method }, 'Prisma known error');
    sendError(res, 500, 'DATABASE_ERROR', 'Database operation failed');
    return;
  }

  logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');
  sendError(res, 500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred');
}
