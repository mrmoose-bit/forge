import { ProviderError, asProviderError } from "./errors";
import type { ProviderId, StreamEvent } from "./types";

/**
 * Timeouts, cancellation and bounded retries, applied uniformly around every
 * provider call. Adapters perform exactly one network attempt; all retrying
 * happens here so behaviour is identical across vendors.
 */
export interface CallPolicy {
  /** Deadline for one attempt (for streams: maximum silence between chunks). */
  timeoutMs: number;
  /** Additional attempts after the first, for retryable failures only. */
  maxRetries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** A Retry-After longer than this fails fast instead of blocking. */
  maxRetryAfterMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const TIMEOUT = Symbol("forge.timeout");
const CANCEL = Symbol("forge.cancel");

function cancelledError(provider: ProviderId): ProviderError {
  return new ProviderError(provider, "CANCELLED", "The request was cancelled.", { retryable: false });
}

function timeoutError(provider: ProviderId, timeoutMs: number): ProviderError {
  return new ProviderError(provider, "TIMEOUT", `The provider did not respond within ${timeoutMs} ms.`, {
    retryable: true,
    diagnostics: { timeoutMs },
  });
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** An AbortController that fires on caller cancellation or after `timeoutMs`. */
class Deadline {
  readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onParentAbort = () => this.controller.abort(CANCEL);

  constructor(
    private readonly timeoutMs: number,
    private readonly parent?: AbortSignal,
  ) {
    parent?.addEventListener("abort", this.onParentAbort, { once: true });
    this.reset();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Restart the timer (used between stream chunks). */
  reset(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.controller.abort(TIMEOUT), this.timeoutMs);
  }

  /** Resolves never; rejects when the deadline fires. Guards against adapters that ignore the signal. */
  readonly aborted: Promise<never> = new Promise((_, reject) => {
    this.controller.signal.addEventListener("abort", () => reject(this.controller.signal.reason), { once: true });
  });

  normalize(provider: ProviderId, error: unknown): ProviderError {
    if (this.signal.reason === CANCEL || this.parent?.aborted) return cancelledError(provider);
    if (this.signal.reason === TIMEOUT) return timeoutError(provider, this.timeoutMs);
    return asProviderError(provider, error);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.onParentAbort);
    // Release any in-flight work bound to this attempt.
    if (!this.signal.aborted) this.controller.abort(CANCEL);
  }
}

/** Run one attempt with a deadline and the caller's cancellation signal. */
export async function runWithDeadline<T>(
  provider: ProviderId,
  fn: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs: number; signal?: AbortSignal | undefined },
): Promise<T> {
  if (options.signal?.aborted) throw cancelledError(provider);
  const deadline = new Deadline(options.timeoutMs, options.signal);
  deadline.aborted.catch(() => undefined);
  try {
    return await Promise.race([fn(deadline.signal), deadline.aborted]);
  } catch (error) {
    throw deadline.normalize(provider, error);
  } finally {
    deadline.dispose();
  }
}

export function retryDelayMs(error: ProviderError, attempt: number, policy: CallPolicy): number {
  if (error.retryAfterMs !== undefined) return error.retryAfterMs;
  const base = policy.baseDelayMs ?? 500;
  const max = policy.maxDelayMs ?? 8_000;
  const exp = Math.min(max, base * 2 ** attempt);
  const random = policy.random ?? Math.random;
  return Math.round(exp * (0.5 + random() / 2)); // "equal jitter"
}

function shouldRetry(error: ProviderError, attempt: number, policy: CallPolicy): boolean {
  if (attempt >= policy.maxRetries) return false;
  if (!error.retryable || error.code === "CANCELLED") return false;
  if (error.retryAfterMs !== undefined && error.retryAfterMs > (policy.maxRetryAfterMs ?? 20_000)) return false;
  return true;
}

/** Bounded retries around single attempts that each get their own deadline. */
export async function callWithPolicy<T>(
  provider: ProviderId,
  fn: (signal: AbortSignal) => Promise<T>,
  policy: CallPolicy,
  signal?: AbortSignal,
): Promise<T> {
  const sleep = policy.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await runWithDeadline(provider, fn, { timeoutMs: policy.timeoutMs, signal });
    } catch (raw) {
      const error = asProviderError(provider, raw);
      if (!shouldRetry(error, attempt, policy)) throw withAttempts(error, attempt + 1);
      try {
        await sleep(retryDelayMs(error, attempt, policy), signal);
      } catch {
        throw cancelledError(provider);
      }
    }
  }
}

function withAttempts(error: ProviderError, attempts: number): ProviderError {
  if (attempts > 1) error.diagnostics.attempts = attempts;
  return error;
}

/**
 * Streams with an idle deadline (reset on every chunk) and retries that are
 * only allowed before the first chunk: once text has been delivered, a
 * failure surfaces as an interrupted stream rather than silently restarting.
 */
export async function* streamWithPolicy(
  provider: ProviderId,
  open: (signal: AbortSignal) => AsyncIterable<StreamEvent>,
  policy: CallPolicy,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const sleep = policy.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw cancelledError(provider);
    const deadline = new Deadline(policy.timeoutMs, signal);
    deadline.aborted.catch(() => undefined);
    let delivered = 0;
    let iterator: AsyncIterator<StreamEvent> | undefined;
    try {
      iterator = open(deadline.signal)[Symbol.asyncIterator]();
      while (true) {
        const next = await Promise.race([iterator.next(), deadline.aborted]);
        if (next.done) return;
        deadline.reset();
        delivered++;
        yield next.value;
      }
    } catch (raw) {
      const error = deadline.normalize(provider, raw);
      if (delivered > 0) {
        error.diagnostics.interrupted = true;
        throw new ProviderError(
          provider,
          error.code === "CANCELLED" ? "CANCELLED" : error.code,
          error.code === "CANCELLED" ? error.message : `The stream was interrupted: ${error.message}`,
          { retryable: false, cause: error, details: { interrupted: true }, diagnostics: error.diagnostics },
        );
      }
      if (!shouldRetry(error, attempt, policy)) throw withAttempts(error, attempt + 1);
      try {
        await sleep(retryDelayMs(error, attempt, policy), signal);
      } catch {
        throw cancelledError(provider);
      }
    } finally {
      // Abort first so a well-behaved adapter releases its connection, then
      // close the iterator. The close is bounded: an adapter stuck in an
      // await that ignores its signal must not hang the caller forever.
      deadline.dispose();
      if (iterator?.return) await settleWithin(iterator.return(), 1000);
    }
  }
}
