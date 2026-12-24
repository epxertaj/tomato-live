import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details: unknown;
    request_id: string;
  };
}

export function buildErrorEnvelope(
  code: string,
  message: string,
  requestId: string,
  details: unknown = null
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      details,
      request_id: requestId
    }
  };
}

export function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  statusCode: number,
  code: string,
  message: string,
  details: unknown = null
): FastifyReply {
  return reply.code(statusCode).send(buildErrorEnvelope(code, message, request.id, details));
}

export function registerErrorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof AppError) {
    reply
      .code(error.statusCode)
      .send(buildErrorEnvelope(error.code, error.message, request.id, error.details));
    return;
  }

  if (error instanceof ZodError) {
    reply
      .code(400)
      .send(
        buildErrorEnvelope(
          "VALIDATION_ERROR",
          "Request validation failed",
          request.id,
          error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
            code: i.code
          }))
        )
      );
    return;
  }

  const fastifyErr = error as { statusCode?: number; code?: string; message?: string; validation?: unknown };
  if (fastifyErr?.code === "23505") {
    reply.code(409).send(buildErrorEnvelope("CONFLICT", "Resource already exists", request.id, null));
    return;
  }

  if (fastifyErr?.validation) {
    reply
      .code(400)
      .send(
        buildErrorEnvelope("VALIDATION_ERROR", "Request validation failed", request.id, fastifyErr.validation)
      );
    return;
  }

  if (fastifyErr?.statusCode === 429) {
    reply
      .code(429)
      .send(buildErrorEnvelope("RATE_LIMITED", "Too many requests, please retry shortly", request.id, null));
    return;
  }

  if (fastifyErr?.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    reply
      .code(fastifyErr.statusCode)
      .send(
        buildErrorEnvelope(
          fastifyErr.code ?? "BAD_REQUEST",
          fastifyErr.message ?? "Bad request",
          request.id,
          null
        )
      );
    return;
  }

  request.log.error({ err: error, request_id: request.id }, "Unhandled internal error");
  reply
    .code(500)
    .send(buildErrorEnvelope("INTERNAL_ERROR", "An unexpected internal error occurred", request.id, null));
}
