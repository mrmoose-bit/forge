/**
 * Normalized error model shared by every FORGE subsystem.
 *
 * Every error that crosses a module boundary (API route, provider adapter,
 * sandbox, orchestrator) is converted to a ForgeError so callers can make
 * decisions on `code` instead of parsing vendor-specific messages.
 */
export const ERROR_CODES = [
  "BAD_REQUEST",
  "VALIDATION_FAILED",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "TIMEOUT",
  "CANCELLED",
  "NOT_CONFIGURED",
  "INVALID_CREDENTIALS",
  "MODEL_NOT_FOUND",
  "PROVIDER_ERROR",
  "PROVIDER_UNAVAILABLE",
  "INVALID_MODEL_OUTPUT",
  "UNSUPPORTED",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const HTTP_STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  TIMEOUT: 504,
  CANCELLED: 499,
  NOT_CONFIGURED: 503,
  // A provider rejected FORGE's server-side credentials: an operator problem,
  // not the caller's, so it is reported as a bad gateway.
  INVALID_CREDENTIALS: 502,
  MODEL_NOT_FOUND: 400,
  PROVIDER_ERROR: 502,
  PROVIDER_UNAVAILABLE: 503,
  INVALID_MODEL_OUTPUT: 502,
  UNSUPPORTED: 400,
  INTERNAL: 500,
};

export interface ForgeErrorOptions {
  /** Safe-to-display structured details. Never put secrets here. */
  details?: Record<string, unknown>;
  /** Whether repeating the same operation might succeed. */
  retryable?: boolean;
  /** Suggested delay before retrying, when known (e.g. Retry-After). */
  retryAfterMs?: number;
  cause?: unknown;
}

export class ForgeError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(code: ErrorCode, message: string, options: ForgeErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ForgeError";
    this.code = code;
    this.details = options.details;
    this.retryable = options.retryable ?? (code === "RATE_LIMITED" || code === "TIMEOUT" || code === "PROVIDER_UNAVAILABLE");
    this.retryAfterMs = options.retryAfterMs;
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }
}

export function isForgeError(value: unknown): value is ForgeError {
  return value instanceof ForgeError;
}

/** Convert anything thrown into a ForgeError without leaking internals. */
export function toForgeError(value: unknown): ForgeError {
  if (isForgeError(value)) return value;
  if (value instanceof Error && value.name === "AbortError") {
    return new ForgeError("CANCELLED", "The operation was cancelled.", { cause: value });
  }
  return new ForgeError("INTERNAL", "An unexpected error occurred.", { cause: value, retryable: false });
}

export function httpStatusFor(code: ErrorCode): number {
  return HTTP_STATUS[code];
}
