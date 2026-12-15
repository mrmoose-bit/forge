import { describe, expect, it } from "vitest";
import { rateLimit } from "./rate-limit";

describe("rateLimit", () => {
  it("allows up to the limit per window, then throws RATE_LIMITED with a retry hint", () => {
    const key = `t:${Math.random()}`;
    for (let i = 0; i < 3; i++) rateLimit(key, 3, 1000, 0);
    expect(() => rateLimit(key, 3, 1000, 400)).toThrow(expect.objectContaining({ code: "RATE_LIMITED", retryAfterMs: 600 }));
    expect(() => rateLimit(key, 3, 1000, 1000)).not.toThrow();
  });
});
