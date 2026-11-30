import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Problem } from '@jobfinder/contracts';
import { captureError } from '@jobfinder/observability';
import { AccountLockedException } from '../auth/login-limiter.service';

/**
 * Uniform error shape. Unknown errors are logged with their stack but never leaked
 * to the client (only a generic message + the request id for correlation).
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<Request & { id?: string | number }>();
    const requestId = request.id !== undefined ? String(request.id) : undefined;

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let error = 'Internal Server Error';
    let message: string | string[] = 'Internal server error';

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else {
        const payload = body as { message?: string | string[]; error?: string };
        message = payload.message ?? exception.message;
        error = payload.error ?? exception.name;
      }
      if (statusCode >= 500) {
        this.logger.error(exception.message, exception.stack);
        captureError(exception, { requestId });
      }
      if (exception instanceof AccountLockedException) {
        response.setHeader('Retry-After', String(exception.retryAfterSeconds));
      }
    } else {
      this.logger.error(
        exception instanceof Error ? exception.message : 'Unknown error',
        exception instanceof Error ? exception.stack : undefined,
      );
      captureError(exception, { requestId });
    }
    // The id the client sees is the id in the logs, the audit trail and Sentry.
    if (requestId) response.setHeader('x-request-id', requestId);

    const problem: Problem = { statusCode, error, message, requestId };
    response.status(statusCode).json(problem);
  }
}
