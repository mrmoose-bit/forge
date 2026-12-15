import { describe, expect, it } from "vitest";
import { ProviderError } from "./errors";
import { callWithPolicy, runWithDeadline, streamWithPolicy, type CallPolicy } from "./reliability";
import type { StreamEvent } from "./types";

const err = (code: ConstructorParameters<typeof ProviderError>[1], opts: ConstructorParameters<typeof ProviderError>[3] = {}) =>
  new ProviderError("p", code, code, opts);

function policy(overrides: Partial<CallPolicy> = {}): CallPolicy & { slept: number[] } {
  const slept: number[] = [];
  return {
    timeoutMs: 1000,
    maxRetries: 2,
    sleep: async (ms) => {
      slept.push(ms);
    },
    random: () => 1,
    ...overrides,
    slept,
  };
}

const hang = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const abort = () => reject(new DOMException("aborted", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort);
  });

describe("runWithDeadline", () => {
  it("times out with TIMEOUT and aborts the attempt's signal", async () => {
    let seen: AbortSignal | undefined;
    const error = await runWithDeadline("p", (s) => ((seen = s), hang(s)), { timeoutMs: 20 }).catch((e) => e);
    expect(error).toMatchObject({ code: "TIMEOUT", provider: "p", retryable: true });
    expect(seen?.aborted).toBe(true);
  });

  it("times out even if the provider ignores the signal", async () => {
    const error = await runWithDeadline("p", () => new Promise(() => undefined), { timeoutMs: 20 }).catch((e) => e);
    expect(error).toMatchObject({ code: "TIMEOUT" });
  });

  it("maps caller cancellation to CANCELLED", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const error = await runWithDeadline("p", hang, { timeoutMs: 5000, signal: controller.signal }).catch((e) => e);
    expect(error).toMatchObject({ code: "CANCELLED", retryable: false });
  });

  it("rejects immediately when already cancelled, without calling the provider", async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const error = await runWithDeadline("p", async () => (called = true), { timeoutMs: 100, signal: controller.signal }).catch((e) => e);
    expect(error).toMatchObject({ code: "CANCELLED" });
    expect(called).toBe(false);
  });
});

describe("callWithPolicy retries", () => {
  it("retries transient failures a bounded number of times", async () => {
    const p = policy({ maxRetries: 2 });
    let calls = 0;
    const error = await callWithPolicy("p", async () => {
      calls++;
      throw err("PROVIDER_UNAVAILABLE");
    }, p).catch((e) => e);
    expect(calls).toBe(3);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(p.slept).toEqual([500, 1000]);
  });

  it("succeeds after a transient failure", async () => {
    let calls = 0;
    const result = await callWithPolicy("p", async () => {
      if (++calls === 1) throw err("TIMEOUT");
      return "ok";
    }, policy());
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  it.each(["INVALID_CREDENTIALS", "PROVIDER_ERROR", "MODEL_NOT_FOUND", "UNSUPPORTED", "CANCELLED", "BAD_REQUEST"] as const)(
    "does not retry %s",
    async (code) => {
      let calls = 0;
      await callWithPolicy("p", async () => {
        calls++;
        throw err(code, { retryable: false });
      }, policy()).catch(() => undefined);
      expect(calls).toBe(1);
    },
  );

  it("honours Retry-After for rate limits", async () => {
    const p = policy({ maxRetries: 1 });
    let calls = 0;
    await callWithPolicy("p", async () => {
      if (++calls === 1) throw err("RATE_LIMITED", { retryAfterMs: 3000 });
      return "ok";
    }, p);
    expect(p.slept).toEqual([3000]);
  });

  it("fails fast when Retry-After exceeds the cap instead of blocking", async () => {
    let calls = 0;
    const error = await callWithPolicy("p", async () => {
      calls++;
      throw err("RATE_LIMITED", { retryAfterMs: 120_000 });
    }, policy({ maxRetryAfterMs: 20_000 })).catch((e) => e);
    expect(calls).toBe(1);
    expect(error).toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 120_000 });
  });

  it("stops retrying when cancelled during backoff", async () => {
    const controller = new AbortController();
    let calls = 0;
    const error = await callWithPolicy(
      "p",
      async () => {
        calls++;
        throw err("PROVIDER_UNAVAILABLE");
      },
      policy({ sleep: async () => {
        controller.abort();
        throw new Error("aborted");
      } }),
      controller.signal,
    ).catch((e) => e);
    expect(error).toMatchObject({ code: "CANCELLED" });
    expect(calls).toBe(1);
  });

  it("normalizes unknown errors to PROVIDER_ERROR (not retried)", async () => {
    let calls = 0;
    const error = await callWithPolicy("p", async () => {
      calls++;
      throw new Error("weird");
    }, policy()).catch((e) => e);
    expect(error).toMatchObject({ code: "PROVIDER_ERROR", provider: "p" });
    expect(calls).toBe(1);
  });
});

async function collect(iter: AsyncIterable<StreamEvent>): Promise<string> {
  let text = "";
  for await (const e of iter) if (e.type === "text") text += e.text;
  return text;
}

describe("streamWithPolicy", () => {
  it("retries a stream that fails before its first chunk", async () => {
    let opens = 0;
    const text = await collect(
      streamWithPolicy("p", async function* () {
        if (++opens === 1) throw err("PROVIDER_UNAVAILABLE");
        yield { type: "text", text: "hello" } as StreamEvent;
      }, policy()),
    );
    expect(text).toBe("hello");
    expect(opens).toBe(2);
  });

  it("does not retry after text was delivered and marks the stream interrupted", async () => {
    let opens = 0;
    const seen: string[] = [];
    const error = await (async () => {
      for await (const e of streamWithPolicy("p", async function* () {
        opens++;
        yield { type: "text", text: "partial" } as StreamEvent;
        throw err("PROVIDER_UNAVAILABLE");
      }, policy())) if (e.type === "text") seen.push(e.text);
    })().catch((e) => e);
    expect(opens).toBe(1);
    expect(seen).toEqual(["partial"]);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: false, details: { interrupted: true } });
  });

  it("applies an idle timeout between chunks", async () => {
    const error = await collect(
      streamWithPolicy("p", async function* (signal) {
        yield { type: "text", text: "a" } as StreamEvent;
        await hang(signal);
      }, policy({ timeoutMs: 30, maxRetries: 0 })),
    ).catch((e) => e);
    expect(error).toMatchObject({ code: "TIMEOUT", details: { interrupted: true } });
  });

  it("cancels mid-stream with CANCELLED", async () => {
    const controller = new AbortController();
    const error = await collect(
      streamWithPolicy("p", async function* (signal) {
        yield { type: "text", text: "a" } as StreamEvent;
        controller.abort();
        await hang(signal);
      }, policy(), controller.signal),
    ).catch((e) => e);
    expect(error).toMatchObject({ code: "CANCELLED" });
  });

  it("does not hang when a cancelled adapter ignores its signal", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const error = await collect(
      streamWithPolicy("p", async function* () {
        yield { type: "text", text: "a" } as StreamEvent;
        controller.abort();
        await new Promise(() => undefined); // never settles, ignores the signal
      }, policy(), controller.signal),
    ).catch((e) => e);
    expect(error).toMatchObject({ code: "CANCELLED" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("closes the underlying stream when the consumer stops early", async () => {
    let closed = false;
    for await (const _ of streamWithPolicy("p", async function* () {
      try {
        yield { type: "text", text: "a" } as StreamEvent;
        yield { type: "text", text: "b" } as StreamEvent;
      } finally {
        closed = true;
      }
    }, policy())) break;
    expect(closed).toBe(true);
  });
});
