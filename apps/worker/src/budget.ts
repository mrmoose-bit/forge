import type { AIBudget } from "@forge/orchestration";
import { ForgeError } from "@forge/shared";
import { query, type Pool } from "./db";

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterMs: number;
}

/** Atomic, shared fixed-window counter (see `consume_rate_limit_internal`). */
export async function consumeRateLimit(
  pool: Pool,
  subject: string,
  bucket: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitDecision> {
  const { rows } = await query<{ decision: RateLimitDecision }>(
    pool,
    "select public.consume_rate_limit_internal($1, $2, $3, $4) as decision",
    [subject, bucket, limit, windowSeconds],
  );
  return rows[0]!.decision;
}

/**
 * Per-user budget for model calls, shared by every worker (and visible to
 * the web app's limiter, which uses the same table).
 */
export class PgAIBudget implements AIBudget {
  constructor(
    private readonly pool: Pool,
    private readonly callsPerHour: number,
  ) {}

  async consume(userId: string): Promise<void> {
    const decision = await consumeRateLimit(this.pool, userId, "ai:calls", this.callsPerHour, 3600);
    if (!decision.allowed) {
      throw new ForgeError(
        "RATE_LIMITED",
        `AI usage limit reached (${decision.limit} model calls per hour). Try again later.`,
        { retryAfterMs: decision.retryAfterMs, details: { limit: decision.limit } },
      );
    }
  }
}
