import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ForgeError, apiFailure, apiSuccess, createLogger, parseInput, redact, resolveRequestId, toForgeError } from "./index";
import { getConfigStatus, parseServerEnv } from "./env";

describe("ForgeError", () => {
  it("maps codes to HTTP status and retryability", () => {
    expect(new ForgeError("NOT_FOUND", "x").httpStatus).toBe(404);
    expect(new ForgeError("RATE_LIMITED", "x").retryable).toBe(true);
    expect(new ForgeError("VALIDATION_FAILED", "x").retryable).toBe(false);
  });

  it("normalizes unknown errors without leaking their message", () => {
    const err = toForgeError(new Error("db password=hunter2"));
    expect(err.code).toBe("INTERNAL");
    expect(err.message).not.toContain("hunter2");
  });

  it("maps AbortError to CANCELLED", () => {
    const abort = new DOMException("aborted", "AbortError");
    expect(toForgeError(abort).code).toBe("CANCELLED");
  });
});

describe("API envelope", () => {
  it("builds success and failure envelopes", () => {
    expect(apiSuccess({ a: 1 }, "rid")).toEqual({ ok: true, data: { a: 1 }, requestId: "rid" });
    const failure = apiFailure(new ForgeError("FORBIDDEN", "nope"), "rid");
    expect(failure).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "nope" }, requestId: "rid" });
  });

  it("parseInput throws VALIDATION_FAILED with issue paths", () => {
    const schema = z.object({ name: z.string().min(1) });
    try {
      parseInput(schema, { name: "" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ForgeError);
      expect((e as ForgeError).code).toBe("VALIDATION_FAILED");
      expect(JSON.stringify((e as ForgeError).details)).toContain("name");
    }
  });
});

describe("logger redaction", () => {
  it("redacts sensitive keys and token-like values", () => {
    const out = redact({
      apiKey: "abc",
      nested: { Authorization: "Bearer abcdefghijklmnop" },
      note: "key AIzaSyA1234567890abcdefghijklmnop and gsk_abcdefghijklmnopqrstuvwxyz",
      ok: "fine",
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toContain("abcdefghijklmnop");
    expect(text).not.toContain("AIzaSy");
    expect(text).not.toContain("gsk_");
    expect(out.ok).toBe("fine");
  });

  it("redacts token-named keys but keeps token usage counters", () => {
    const out = redact({
      token: "t1",
      accessToken: "t2",
      refresh_token: "t3",
      lease_token: "t4",
      usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 },
    }) as Record<string, unknown>;
    expect(out).toMatchObject({ token: "[REDACTED]", accessToken: "[REDACTED]", refresh_token: "[REDACTED]", lease_token: "[REDACTED]" });
    expect(out.usage).toEqual({ inputTokens: 12, outputTokens: 34, totalTokens: 46 });
  });

  it("emits one JSON line per record at or above the level", () => {
    const lines: string[] = [];
    const log = createLogger({ level: "info", sink: (l) => lines.push(l) }).child({ requestId: "r1" });
    log.debug("hidden");
    log.info("shown", { password: "p" });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!);
    expect(record).toMatchObject({ level: "info", msg: "shown", requestId: "r1", password: "[REDACTED]" });
  });
});

describe("request ids", () => {
  it("accepts well-formed inbound ids and replaces bad ones", () => {
    expect(resolveRequestId("abc12345-xyz")).toBe("abc12345-xyz");
    expect(resolveRequestId("<script>")).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveRequestId(null)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("environment", () => {
  it("treats empty strings as unset and applies defaults", () => {
    const env = parseServerEnv({ GEMINI_API_KEY: "", NEXT_PUBLIC_SUPABASE_URL: "" });
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.FORGE_AI_MAX_RETRIES).toBe(2);
  });

  it("rejects malformed values without echoing them", () => {
    expect(() => parseServerEnv({ OLLAMA_BASE_URL: "not a url secret123" })).toThrow(/OLLAMA_BASE_URL/);
    expect(() => parseServerEnv({ OLLAMA_BASE_URL: "not a url secret123" })).not.toThrow(/secret123/);
  });

  it("reports readiness without exposing values", () => {
    const status = getConfigStatus(
      parseServerEnv({
        NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
        GROQ_API_KEY: "gsk_secret",
      }),
    );
    expect(status.platformReady).toBe(true);
    expect(status.aiReady).toBe(true);
    expect(JSON.stringify(status)).not.toContain("gsk_secret");
    expect(getConfigStatus(parseServerEnv({})).aiReady).toBe(false);
  });
});
