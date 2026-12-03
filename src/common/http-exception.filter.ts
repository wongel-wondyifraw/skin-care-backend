import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { type Response } from 'express';

const SAFE_BY_STATUS: Record<number, string> = {
  400: 'The request could not be completed. Please check your input and try again.',
  401: 'Authentication required. Please sign in again.',
  403: 'You do not have permission to perform this action.',
  404: 'The requested item could not be found.',
  409: 'This item already exists.',
  413: 'The uploaded file is too large.',
  422: 'Some of the submitted data is invalid.',
  429: 'Too many requests. Please wait a moment and try again.',
  500: 'Something went wrong. Please try again later.',
  503: 'The server is busy right now. Please try again in a moment.',
};

const SERVICE_BUSY_MESSAGE =
  'The server is busy right now. Please try again in a moment.';

// Postgres / driver codes that mean "the database can't take us right now"
// (connection slots full, starting up, connection dropped or refused).
const DB_UNAVAILABLE_CODES = new Set([
  '53300', // too_many_connections
  '53400', // configuration_limit_exceeded
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'EPIPE',
]);

const DB_UNAVAILABLE_MESSAGE =
  /remaining connection slots|too many clients|connection terminated|timeout exceeded when trying to connect|database system is (starting up|shutting down)|connect econnrefused|connection refused/i;

/** True when the error means the database is unreachable or full. */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as {
    code?: unknown;
    message?: unknown;
    driverError?: { code?: unknown; message?: unknown };
  };
  const codes = [e.code, e.driverError?.code].map((c) => String(c ?? ''));
  if (codes.some((c) => DB_UNAVAILABLE_CODES.has(c))) return true;
  const text = `${String(e.message ?? '')} ${String(e.driverError?.message ?? '')}`;
  return DB_UNAVAILABLE_MESSAGE.test(text);
}

const SENSITIVE =
  /password|token|secret|sql|stack|exception|econn|errno|postgres|typeorm|query failed|connection refused|enotfound|internal server/i;

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalHttpExceptionFilter.name);
  private lastDbWarning = 0;

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let rawMessage: string | string[] = SAFE_BY_STATUS[500];

    if (!(exception instanceof HttpException) && isDatabaseUnavailable(exception)) {
      // One short line every 10s instead of a stack trace per request.
      const now = Date.now();
      if (now - this.lastDbWarning > 10_000) {
        this.lastDbWarning = now;
        const msg = exception instanceof Error ? exception.message : String(exception);
        this.logger.warn(`Database unavailable, answering 503: ${msg}`);
      }
      res.setHeader('Retry-After', '5');
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        message: SERVICE_BUSY_MESSAGE,
        error: 'SERVICE_BUSY',
      });
      return;
    }

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        rawMessage = body;
      } else if (body && typeof body === 'object' && 'message' in body) {
        rawMessage = (body as { message: string | string[] }).message;
      }
    } else if (exception instanceof Error) {
      this.logger.error(exception.message, exception.stack);
      rawMessage = SAFE_BY_STATUS[500];
    } else {
      this.logger.error(`Unhandled non-error exception: ${String(exception)}`);
    }

    const message = this.sanitize(rawMessage, status);

    res.status(status).json({
      statusCode: status,
      message,
      error: HttpStatus[status] ?? 'Error',
    });
  }

  private sanitize(raw: string | string[], status: number): string {
    const joined = Array.isArray(raw) ? raw.join(', ') : String(raw ?? '');
    const trimmed = joined.trim();
    const fallback = SAFE_BY_STATUS[status] ?? SAFE_BY_STATUS[500];

    if (!trimmed) return fallback;
    if (status >= 500) return fallback;
    if (SENSITIVE.test(trimmed)) return fallback;
    if (trimmed.length > 180) return fallback;
    return trimmed;
  }
}
