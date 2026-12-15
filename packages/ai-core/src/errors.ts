import { ForgeError, isForgeError, type ErrorCode, type ForgeErrorOptions } from "@forge/shared";
import type { ProviderId } from "./types";

/**
 * A ForgeError raised by (or on behalf of) an AI provider.
 *
 * `details` is client-safe (provider id, model). `diagnostics` holds internal
 * context for logs only — it is never serialized into API responses — and
 * must not contain credentials or prompt content.
 */
export class ProviderError extends ForgeError {
  readonly provider: ProviderId;
  readonly diagnostics: Record<string, unknown>;

  constructor(
    provider: ProviderId,
    code: ErrorCode,
    message: string,
    options: ForgeErrorOptions & { model?: string | undefined; diagnostics?: Record<string, unknown> } = {},
  ) {
    super(code, message, {
      ...options,
      details: { provider, ...(options.model ? { model: options.model } : {}), ...options.details },
    });
    this.name = "ProviderError";
    this.provider = provider;
    this.diagnostics = options.diagnostics ?? {};
  }
}

export function isProviderError(value: unknown): value is ProviderError {
  return value instanceof ProviderError;
}

export interface HttpErrorContext {
  provider: ProviderId;
  label: string;
  status: number;
  model?: string | undefined;
  retryAfterMs?: number | undefined;
  /** Vendor message, kept for diagnostics only. */
  upstreamMessage?: string | undefined;
}

/** Shared mapping from an upstream HTTP status to a normalized error. */
export function errorFromHttpStatus(ctx: HttpErrorContext): ProviderError {
  const { provider, label, status, model } = ctx;
  const diagnostics = { status, upstreamMessage: truncate(ctx.upstreamMessage) };
  const base = { model, diagnostics, cause: undefined };
  if (status === 401 || status === 403) {
    return new ProviderError(provider, "INVALID_CREDENTIALS", `${label} rejected the configured credentials.`, base);
  }
  if (status === 404) {
    return new ProviderError(
      provider,
      "MODEL_NOT_FOUND",
      model ? `${label} does not offer the model "${model}".` : `${label} resource not found.`,
      base,
    );
  }
  if (status === 429) {
    return new ProviderError(provider, "RATE_LIMITED", `${label} rate limit exceeded.`, {
      ...base,
      retryAfterMs: ctx.retryAfterMs,
    });
  }
  if (status === 408 || status === 504) {
    return new ProviderError(provider, "TIMEOUT", `${label} timed out.`, base);
  }
  if (status >= 500) {
    return new ProviderError(provider, "PROVIDER_UNAVAILABLE", `${label} is temporarily unavailable.`, base);
  }
  return new ProviderError(provider, "PROVIDER_ERROR", `${label} rejected the request (HTTP ${status}).`, {
    ...base,
    retryable: false,
  });
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return undefined;
}

export function truncate(value: string | undefined, max = 500): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? value.slice(0, max) + "…" : value;
}

/** True for errors produced by an AbortSignal (any runtime / SDK flavour). */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "APIUserAbortError" || name === "TimeoutError";
}

/** True when fetch failed before receiving a response (DNS, refused, reset). */
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "APIConnectionError") return true;
  if (error instanceof TypeError && /fetch failed|network|socket|ECONN|ENOTFOUND/i.test(error.message)) return true;
  const code = (error as { cause?: { code?: unknown } }).cause?.code;
  return typeof code === "string" && /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_)/.test(code);
}

export function asProviderError(provider: ProviderId, error: unknown): ProviderError {
  if (isProviderError(error)) return error;
  if (isForgeError(error)) {
    return new ProviderError(provider, error.code, error.message, {
      retryable: error.retryable,
      retryAfterMs: error.retryAfterMs,
      cause: error,
    });
  }
  return new ProviderError(provider, "PROVIDER_ERROR", "The provider returned an unexpected response.", {
    retryable: false,
    cause: error,
    diagnostics: { errorName: error instanceof Error ? error.name : typeof error },
  });
}
