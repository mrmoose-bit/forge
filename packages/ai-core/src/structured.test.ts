import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ProviderError } from "./errors";
import { extractJson, generateStructuredWith, toJsonSchema } from "./structured";
import { MockProvider } from "./testing";

const Plan = z.object({ title: z.string(), steps: z.array(z.string()).min(1) });

describe("extractJson", () => {
  it.each([
    ['{"a":1}', { a: 1 }],
    ['```json\n{"a":1}\n```', { a: 1 }],
    ['Sure! Here it is: {"a":1} hope that helps', { a: 1 }],
    ["[1,2]", [1, 2]],
  ])("extracts %j", (text, value) => {
    expect(extractJson(text)).toEqual({ ok: true, value });
  });
  it("reports empty and invalid output", () => {
    expect(extractJson("  ")).toMatchObject({ ok: false });
    expect(extractJson("not json")).toMatchObject({ ok: false });
  });
});

describe("toJsonSchema", () => {
  it("emits anyOf instead of oneOf for discriminated unions, and keeps refinements out of the schema", () => {
    const Shape = z
      .object({
        shape: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("circle"), r: z.number() }),
          z.object({ kind: z.literal("square"), side: z.number() }),
        ]),
      })
      .refine(() => true);
    const json = JSON.stringify(toJsonSchema(Shape));
    expect(json).not.toContain("oneOf");
    expect(json).toContain("anyOf");
  });

  it("returns undefined for unrepresentable schemas", () => {
    expect(toJsonSchema(z.string().transform((s) => s.length))).toBeUndefined();
  });
});

describe("generateStructuredWith", () => {
  it("returns validated data and passes the JSON schema to the provider", async () => {
    const mock = new MockProvider({ steps: [{ kind: "text", text: '{"title":"t","steps":["a"]}', usage: { inputTokens: 5, outputTokens: 3 } }] });
    const result = await mock.generateStructured({ schema: Plan, schemaName: "plan", messages: [{ role: "user", content: "plan it" }] });
    expect(result).toMatchObject({ provider: "mock", model: "mock-model", data: { title: "t", steps: ["a"] }, attempts: 1, usage: { inputTokens: 5, outputTokens: 3 } });
    const call = mock.calls[0]!;
    expect(call.responseFormat).toMatchObject({ type: "json", name: "plan", schema: toJsonSchema(Plan) });
    expect(call.messages[0]).toMatchObject({ role: "system" });
    expect(call.messages[0]!.content).toContain('"steps"');
  });

  it("re-prompts with validation issues and accepts the corrected output", async () => {
    const mock = new MockProvider({
      steps: [
        { kind: "text", text: '{"title":"t","steps":[]}', usage: { inputTokens: 5, outputTokens: 3 } },
        { kind: "text", text: '{"title":"t","steps":["x"]}', usage: { inputTokens: 9, outputTokens: 4 } },
      ],
    });
    const result = await mock.generateStructured({ schema: Plan, messages: [{ role: "user", content: "go" }] });
    expect(result.attempts).toBe(2);
    expect(result.usage).toEqual({ inputTokens: 14, outputTokens: 7 });
    const correction = mock.calls[1]!.messages.at(-1)!;
    expect(correction.role).toBe("user");
    expect(correction.content).toContain("steps");
  });

  it("fails with INVALID_MODEL_OUTPUT after the correction budget", async () => {
    const mock = new MockProvider({ steps: [{ kind: "text", text: "nope" }, { kind: "text", text: '{"title":1}' }] });
    const error = await mock.generateStructured({ schema: Plan, messages: [{ role: "user", content: "go" }], maxCorrections: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: "INVALID_MODEL_OUTPUT", retryable: false });
    expect(mock.calls).toHaveLength(2);
  });

  it("does not loop beyond 3 corrections even if asked to", async () => {
    const mock = new MockProvider({ steps: Array.from({ length: 10 }, () => ({ kind: "text" as const, text: "bad" })) });
    await mock.generateStructured({ schema: Plan, messages: [{ role: "user", content: "go" }], maxCorrections: 50 }).catch(() => undefined);
    expect(mock.calls).toHaveLength(4);
  });

  it("does not re-prompt truncated output", async () => {
    const mock = new MockProvider({ steps: [{ kind: "text", text: '{"title":"t","st', finishReason: "length" }] });
    const error = await mock.generateStructured({ schema: Plan, messages: [{ role: "user", content: "go" }] }).catch((e) => e);
    expect(error).toMatchObject({ code: "INVALID_MODEL_OUTPUT" });
    expect(mock.calls).toHaveLength(1);
  });

  it("propagates transport errors without spending corrections", async () => {
    const mock = new MockProvider({ steps: [{ kind: "error", error: new ProviderError("mock", "RATE_LIMITED", "slow down") }] });
    const error = await mock.generateStructured({ schema: Plan, messages: [{ role: "user", content: "go" }] }).catch((e) => e);
    expect(error).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("rejects providers without structured output support", async () => {
    const error = await generateStructuredWith(
      "x",
      { streaming: true, structuredOutput: "none", toolCalling: false, vision: false },
      async () => {
        throw new Error("should not be called");
      },
      { schema: Plan, messages: [{ role: "user", content: "go" }] },
    ).catch((e) => e);
    expect(error).toMatchObject({ code: "UNSUPPORTED" });
  });
});
