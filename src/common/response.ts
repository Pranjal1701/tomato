import { Response } from 'express';

export interface ErrorResponseBody {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export function sendError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): Response<ErrorResponseBody> {
  const error: ErrorResponseBody['error'] = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return res.status(statusCode).json({
    success: false,
    error,
  });
}
