import type { z } from "zod";
import { ForgeError, type ErrorCode } from "./errors";

/**
 * Consistent JSON envelope used by every FORGE HTTP endpoint.
 *
 *   { ok: true,  data, requestId }
 *   { ok: false, error: { code, message, details? }, requestId }
 */
export interface ApiSuccess<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiFailure {
  ok: false;
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
  requestId: string;
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

export function apiSuccess<T>(data: T, requestId: string): ApiSuccess<T> {
  return { ok: true, data, requestId };
}

export function apiFailure(error: ForgeError, requestId: string): ApiFailure {
  return {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
    requestId,
  };
}

/** Parse untrusted input with a Zod schema, throwing a VALIDATION_FAILED ForgeError. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ForgeError("VALIDATION_FAILED", "Request validation failed.", {
      details: { issues: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
      retryable: false,
    });
  }
  return result.data;
}
