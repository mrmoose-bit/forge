import { ForgeError } from "@forge/shared";
import type { ServerEnv } from "@forge/shared/env";

/**
 * Shared, database-backed rate limiting (see `consume_rate_limit` in
 * supabase/migrations). Every web instance and worker uses the same atomic
 * counters, so limits hold across processes. This module is transport-free
 * (the RPC is injected) so it can be unit tested.
 */
export interface RateLimitRule {
  bucket: string;
  limit: number;
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterMs: number;
}

export type RateLimitRpc = (rule: RateLimitRule) => Promise<RateLimitDecision>;

export type RateLimitName = "generationStart" | "sessionAction" | "reads" | "providerChecks";

export function rateLimitRules(env: ServerEnv): Record<RateLimitName, RateLimitRule> {
  return {
    generationStart: { bucket: "generation:start", limit: env.FORGE_RATE_LIMIT_GENERATIONS_PER_HOUR, windowSeconds: 3600 },
    sessionAction: { bucket: "generation:action", limit: env.FORGE_RATE_LIMIT_SESSION_ACTIONS_PER_MINUTE, windowSeconds: 60 },
    reads: { bucket: "generation:read", limit: env.FORGE_RATE_LIMIT_READS_PER_MINUTE, windowSeconds: 60 },
    providerChecks: { bucket: "provider:check", limit: env.FORGE_RATE_LIMIT_PROVIDER_CHECKS_PER_MINUTE, windowSeconds: 60 },
  };
}

/**
 * Consume one unit; throw RATE_LIMITED (429, with a retry hint) when the
 * budget is spent. Fails closed: if the limiter itself is unavailable the
 * request is refused rather than allowed through unmetered.
 */
export async function enforceRateLimit(rpc: RateLimitRpc, rule: RateLimitRule): Promise<RateLimitDecision> {
  let decision: RateLimitDecision;
  try {
    decision = await rpc(rule);
  } catch (cause) {
    throw new ForgeError("INTERNAL", "Rate limiting is temporarily unavailable. Try again shortly.", { cause });
  }
  if (!isDecision(decision)) throw new ForgeError("INTERNAL", "Rate limiting returned an unexpected response.");
  if (!decision.allowed) {
    throw new ForgeError("RATE_LIMITED", "Too many requests. Try again shortly.", {
      retryAfterMs: decision.retryAfterMs,
      details: { limit: decision.limit, windowSeconds: rule.windowSeconds, retryAfterMs: decision.retryAfterMs },
    });
  }
  return decision;
}

function isDecision(value: unknown): value is RateLimitDecision {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.allowed === "boolean" && typeof v.limit === "number" && typeof v.retryAfterMs === "number";
}
