import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ProviderError } from "./errors";
import { ProviderRegistry } from "./registry";
import { resolveSelection } from "./selection";
import { AIService, type CallRecord } from "./service";
import { MockProvider } from "./testing";
import type { AIProvider, GenerateInput, GenerateResult, ModelInfo, ProviderHealth, StreamEvent } from "./types";

const user = [{ role: "user" as const, content: "hello" }];

function setup(...providers: AIProvider[]) {
  const registry = new ProviderRegistry();
  for (const p of providers) registry.register(p);
  const records: CallRecord[] = [];
  const service = new AIService({
    registry,
    policy: { timeoutMs: 1000, maxRetries: 1, sleep: async () => undefined },
    defaults: { providerOrder: ["gemini", "groq", "ollama"] },
    onCall: (r) => records.push(r),
  });
  return { registry, service, records };
}

describe("ProviderRegistry", () => {
  it("registers, lists and retrieves providers", () => {
    const { registry } = setup(new MockProvider({ id: "gemini" }), new MockProvider({ id: "groq" }));
    expect(registry.ids()).toEqual(["gemini", "groq"]);
    expect(registry.get("groq").id).toBe("groq");
  });
  it("rejects duplicates and invalid ids", () => {
    const registry = new ProviderRegistry().register(new MockProvider({ id: "gemini" }));
    expect(() => registry.register(new MockProvider({ id: "gemini" }))).toThrow(/already registered/);
    expect(() => registry.register(new MockProvider({ id: "Bad Id" }))).toThrow(/Invalid provider id/);
  });
  it("reports unconfigured providers as NOT_CONFIGURED", () => {
    expect(() => new ProviderRegistry().get("gemini")).toThrow(expect.objectContaining({ code: "NOT_CONFIGURED" }));
  });
});

describe("resolveSelection", () => {
  const { registry } = setup(new MockProvider({ id: "groq", defaultModel: "g-default" }), new MockProvider({ id: "ollama", defaultModel: "llama3.2" }));

  it("honours an explicit provider and model", () => {
    expect(resolveSelection(registry, { provider: "ollama", model: "qwen" })).toEqual({ provider: "ollama", model: "qwen", source: "explicit" });
  });
  it("uses the provider's default model when only the provider is chosen", () => {
    expect(resolveSelection(registry, { provider: "groq" })).toMatchObject({ model: "g-default" });
  });
  it("never substitutes an unconfigured explicit provider, even when others exist", () => {
    expect(() => resolveSelection(registry, { provider: "gemini" })).toThrow(expect.objectContaining({ code: "NOT_CONFIGURED" }));
  });
  it("requires a provider when a model is chosen", () => {
    expect(() => resolveSelection(registry, { model: "x" })).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
  });
  it("applies the user's preference, including its model", () => {
    expect(resolveSelection(registry, {}, { userPreference: { provider: "ollama", model: "mistral" } })).toEqual({ provider: "ollama", model: "mistral", source: "user-preference" });
  });
  it("treats an unconfigured preferred provider as an error, not a fallback", () => {
    expect(() => resolveSelection(registry, {}, { userPreference: { provider: "gemini" } })).toThrow(expect.objectContaining({ code: "NOT_CONFIGURED" }));
  });
  it("does not apply the preferred model to a different explicit provider", () => {
    expect(resolveSelection(registry, { provider: "groq" }, { userPreference: { provider: "ollama", model: "mistral" } })).toMatchObject({ provider: "groq", model: "g-default" });
  });
  it("treats the operator default as binding", () => {
    expect(resolveSelection(registry, {}, { defaultProvider: "ollama" })).toMatchObject({ provider: "ollama", source: "configured-default" });
    expect(() => resolveSelection(registry, {}, { defaultProvider: "gemini" })).toThrow(expect.objectContaining({ code: "NOT_CONFIGURED" }));
  });
  it("falls back to the first configured provider only when nothing was chosen", () => {
    expect(resolveSelection(registry, {}, { providerOrder: ["gemini", "groq", "ollama"] })).toMatchObject({ provider: "groq", source: "first-configured" });
  });
  it("errors when no provider is configured or no model is known", () => {
    expect(() => resolveSelection(new ProviderRegistry())).toThrow(expect.objectContaining({ code: "NOT_CONFIGURED" }));
    const r = new ProviderRegistry().register(new MockProvider({ id: "ollama", defaultModel: undefined }));
    expect(() => resolveSelection(r, { provider: "ollama" })).toThrow(/No model/);
  });
});

describe("AIService", () => {
  it("routes to the selected provider and model and records usage without content", async () => {
    const gemini = new MockProvider({ id: "gemini", steps: [{ kind: "text", text: "hi", usage: { inputTokens: 2, outputTokens: 1 } }] });
    const { service, records } = setup(gemini);
    const result = await service.generate({ messages: user, selection: { provider: "gemini", model: "gemini-pro-latest" } });
    expect(result).toMatchObject({ provider: "gemini", model: "gemini-pro-latest", text: "hi" });
    expect(gemini.calls[0]!.model).toBe("gemini-pro-latest");
    expect(records).toEqual([expect.objectContaining({ provider: "gemini", operation: "generate", outcome: "ok", usage: { inputTokens: 2, outputTokens: 1 }, selectionSource: "explicit" })]);
    expect(JSON.stringify(records)).not.toContain("hello");
  });

  it("does NOT fall back to another provider when the explicitly selected one fails", async () => {
    const gemini = new MockProvider({ id: "gemini", steps: [
      { kind: "error", error: new ProviderError("gemini", "PROVIDER_UNAVAILABLE", "down") },
      { kind: "error", error: new ProviderError("gemini", "PROVIDER_UNAVAILABLE", "down") },
    ] });
    const groq = new MockProvider({ id: "groq", steps: [{ kind: "text", text: "should never be used" }] });
    const ollama = new MockProvider({ id: "ollama", steps: [{ kind: "text", text: "should never be used" }] });
    const { service } = setup(gemini, groq, ollama);
    const error = await service.generate({ messages: user, selection: { provider: "gemini" } }).catch((e) => e);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE", provider: "gemini" });
    expect(gemini.calls).toHaveLength(2); // one bounded retry, same provider
    expect(groq.calls).toHaveLength(0);
    expect(ollama.calls).toHaveLength(0);
  });

  it("does not fall back when the user's default provider fails either", async () => {
    const gemini = new MockProvider({ id: "gemini", steps: [{ kind: "error", error: new ProviderError("gemini", "INVALID_CREDENTIALS", "bad key", { retryable: false }) }] });
    const groq = new MockProvider({ id: "groq", steps: [{ kind: "text", text: "nope" }] });
    const { service } = setup(gemini, groq);
    await expect(service.generate({ messages: user })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(groq.calls).toHaveLength(0);
  });

  it("streams text and reports usage from the done event", async () => {
    const { service, records } = setup(new MockProvider({ id: "groq", steps: [{ kind: "chunks", chunks: ["a", "b", "c"], usage: { outputTokens: 3 } }] }));
    const events: StreamEvent[] = [];
    for await (const e of service.stream({ messages: user })) events.push(e);
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("abc");
    expect(events.at(-1)).toMatchObject({ type: "done", provider: "groq" });
    expect(records[0]).toMatchObject({ operation: "stream", outcome: "ok", usage: { outputTokens: 3 } });
  });

  it("validates structured output through the service", async () => {
    const { service } = setup(new MockProvider({ id: "ollama", steps: [{ kind: "text", text: '{"n":2}' }] }));
    const result = await service.generateStructured({ schema: z.object({ n: z.number() }), messages: user });
    expect(result.data).toEqual({ n: 2 });
  });

  it("rejects requests needing capabilities the provider lacks", async () => {
    const noStream = new MockProvider({ id: "groq", features: { streaming: false, structuredOutput: "none" } });
    const { service } = setup(noStream);
    await expect(async () => {
      for await (const _ of service.stream({ messages: user })) void _;
    }).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(service.generateStructured({ schema: z.object({}), messages: user })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(noStream.calls).toHaveLength(0);
  });

  it("checks minimum context windows from model metadata", async () => {
    const models: ModelInfo[] = [
      { id: "big", capabilities: { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false, contextWindow: 1_000_000 } },
      { id: "small", capabilities: { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false, contextWindow: 8_000 } },
      { id: "unknown", capabilities: { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false } },
    ];
    const provider = new MockProvider({ id: "gemini", models, steps: [{ kind: "text", text: "ok" }] });
    const { service } = setup(provider);
    const req = (model: string) => service.generate({ messages: user, selection: { provider: "gemini", model }, requirements: { minContextWindow: 100_000 } });
    await expect(req("small")).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(req("unknown")).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(req("big")).resolves.toMatchObject({ text: "ok" });
  });

  it("times out a hanging provider", async () => {
    const registry = new ProviderRegistry().register(new MockProvider({ id: "ollama", steps: [{ kind: "hang" }] }));
    const service = new AIService({ registry, policy: { timeoutMs: 25, maxRetries: 0 } });
    await expect(service.generate({ messages: user })).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("propagates cancellation to the provider", async () => {
    const provider = new MockProvider({ id: "ollama", steps: [{ kind: "hang" }] });
    const { service } = setup(provider);
    const controller = new AbortController();
    const pending = service.generate({ messages: user, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 10)); // let the request reach the provider
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(provider.calls[0]!.signal?.aborted).toBe(true);
  });

  it("does not call the provider when cancelled before dispatch", async () => {
    const provider = new MockProvider({ id: "ollama", steps: [{ kind: "text", text: "x" }] });
    const { service } = setup(provider);
    const controller = new AbortController();
    controller.abort();
    await expect(service.generate({ messages: user, signal: controller.signal })).rejects.toMatchObject({ code: "CANCELLED" });
    expect(provider.calls).toHaveLength(0);
  });

  it("reports health failures as results, not exceptions", async () => {
    const provider = new MockProvider({ id: "groq" });
    provider.health = new ProviderError("groq", "INVALID_CREDENTIALS", "Groq rejected the configured API key.");
    const { service } = setup(provider);
    await expect(service.checkHealth("groq")).resolves.toMatchObject({ status: "unavailable", errorCode: "INVALID_CREDENTIALS" });
  });

  it("accepts a new provider implemented directly against AIProvider (no core changes)", async () => {
    class EchoProvider implements AIProvider {
      readonly id = "acme-echo";
      readonly label = "Acme Echo";
      readonly defaultModel = "echo-1";
      readonly features = { streaming: true, structuredOutput: "json-mode" as const, toolCalling: false, vision: false };
      async generate(input: GenerateInput): Promise<GenerateResult> {
        const last = input.messages.at(-1)!.content;
        return { provider: this.id, model: input.model ?? this.defaultModel, text: input.responseFormat?.type === "json" ? JSON.stringify({ echo: last }) : last, finishReason: "stop" };
      }
      async *stream(input: GenerateInput): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: input.messages.at(-1)!.content };
        yield { type: "done", provider: this.id, model: this.defaultModel, finishReason: "stop" };
      }
      generateStructured: AIProvider["generateStructured"] = () => Promise.reject(new Error("unused: AIService drives structured output"));
      async listModels(): Promise<ModelInfo[]> {
        return [];
      }
      async checkHealth(): Promise<ProviderHealth> {
        return { provider: this.id, status: "ok", latencyMs: 0, message: "ok" };
      }
    }
    const { service } = setup(new EchoProvider());
    await expect(service.generate({ messages: user, selection: { provider: "acme-echo" } })).resolves.toMatchObject({ text: "hello" });
    const structured = await service.generateStructured({ schema: z.object({ echo: z.string() }), messages: user });
    expect(structured.data.echo).toBe("hello");
  });
});
