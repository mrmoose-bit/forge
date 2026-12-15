import { describe, expect, it } from "vitest";
import { parseServerEnv } from "@forge/shared/env";
import { enforceRateLimit, rateLimitRules, type RateLimitRule } from "./rate-limit";

const rule: RateLimitRule = { bucket: "generation:start", limit: 2, windowSeconds: 3600 };

describe("enforceRateLimit", () => {
  it("passes allowed decisions through", async () => {
    const decision = { allowed: true, limit: 2, remaining: 1, retryAfterMs: 0 };
    await expect(enforceRateLimit(async () => decision, rule)).resolves.toEqual(decision);
  });

  it("throws RATE_LIMITED with a retry hint when the budget is spent", async () => {
    const rpc = async () => ({ allowed: false, limit: 2, remaining: 0, retryAfterMs: 1234 });
    await expect(enforceRateLimit(rpc, rule)).rejects.toMatchObject({
      code: "RATE_LIMITED",
      httpStatus: 429,
      retryAfterMs: 1234,
      details: { limit: 2, windowSeconds: 3600 },
    });
  });

  it("fails closed when the limiter is unavailable or answers garbage", async () => {
    await expect(enforceRateLimit(async () => Promise.reject(new Error("db down")), rule)).rejects.toMatchObject({ code: "INTERNAL" });
    await expect(enforceRateLimit(async () => ({ nope: true }) as never, rule)).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("enforces exactly the limit across concurrent callers sharing one counter", async () => {
    // Model of the database function: one atomic counter shared by all callers.
    let count = 0;
    const rpc = async () => {
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      count += 1;
      return { allowed: count <= 5, limit: 5, remaining: Math.max(5 - count, 0), retryAfterMs: count <= 5 ? 0 : 1000 };
    };
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => enforceRateLimit(rpc, { ...rule, limit: 5 })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
  });
});

describe("rateLimitRules", () => {
  it("reads configurable limits from the environment", () => {
    const rules = rateLimitRules(parseServerEnv({ FORGE_RATE_LIMIT_GENERATIONS_PER_HOUR: "7" }));
    expect(rules.generationStart).toEqual({ bucket: "generation:start", limit: 7, windowSeconds: 3600 });
    expect(rules.providerChecks.limit).toBe(20);
  });
});
