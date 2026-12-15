import { ForgeError } from "@forge/shared";

/**
 * Minimal fixed-window limiter, per process. Protects endpoints that trigger
 * outbound provider calls (health checks, model listing) from being used to
 * hammer a provider with the platform's key. Not shared across instances —
 * a distributed limiter arrives with the generation endpoints (M2).
 */
const windows = new Map<string, { start: number; count: number }>();

export function rateLimit(key: string, limit: number, windowMs: number, now = Date.now()): void {
  const entry = windows.get(key);
  if (!entry || now - entry.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 10_000) {
      for (const [k, v] of windows) if (now - v.start >= windowMs) windows.delete(k);
    }
    return;
  }
  if (entry.count >= limit) {
    throw new ForgeError("RATE_LIMITED", "Too many requests. Try again shortly.", {
      retryAfterMs: windowMs - (now - entry.start),
    });
  }
  entry.count++;
}
