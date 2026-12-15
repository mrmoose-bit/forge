import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OllamaProvider, sameModel } from "./ollama";
import { brokenStream, connectionRefused, json, ndjsonResponse, scriptedFetch, user, type Handler } from "./test-utils";

const BASE = "http://127.0.0.1:11434";

function ollama(handlers: Handler[], ...model: [string | undefined] | []) {
  const defaultModel = model.length ? model[0] : "llama3.2";
  const f = scriptedFetch(...handlers);
  return { provider: new OllamaProvider({ baseUrl: BASE + "/", defaultModel, fetch: f.fetch }), requests: f.requests };
}

const chat = (content: string, extra: Record<string, unknown> = {}) =>
  json({ model: "llama3.2", message: { role: "assistant", content }, done: true, done_reason: "stop", prompt_eval_count: 11, eval_count: 5, ...extra });

describe("OllamaProvider", () => {
  it("maps the request and normalizes the response", async () => {
    const { provider, requests } = ollama([() => chat("hi")]);
    const result = await provider.generate({ messages: [{ role: "system", content: "s" }, ...user], temperature: 0.1, maxOutputTokens: 64 });
    expect(requests[0]).toMatchObject({ method: "POST", url: `${BASE}/api/chat` });
    expect(requests[0]!.body).toEqual({
      model: "llama3.2",
      messages: [{ role: "system", content: "s" }, { role: "user", content: "hello" }],
      stream: false,
      options: { temperature: 0.1, num_predict: 64 },
    });
    expect(result).toEqual({ provider: "ollama", model: "llama3.2", text: "hi", finishReason: "stop", usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 } });
  });

  it("passes JSON Schema via `format` and validates structured output", async () => {
    const { provider, requests } = ollama([() => chat('{"title":"x"}')]);
    const result = await provider.generateStructured({ schema: z.object({ title: z.string() }), messages: user });
    expect(result.data).toEqual({ title: "x" });
    expect((requests[0]!.body as { format: unknown }).format).toMatchObject({ type: "object", properties: { title: { type: "string" } } });
  });

  it("streams NDJSON chunks", async () => {
    const { provider } = ollama([
      () =>
        ndjsonResponse([
          { message: { content: "Hel" }, done: false },
          { message: { content: "lo" }, done: false },
          { message: { content: "" }, done: true, done_reason: "length", prompt_eval_count: 2, eval_count: 2 },
        ]),
    ]);
    const events = [];
    for await (const e of provider.stream({ messages: user })) events.push(e);
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "done", provider: "ollama", model: "llama3.2", finishReason: "length", usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } },
    ]);
  });

  it("reports a stream that ends early or drops as interrupted", async () => {
    const early = ollama([() => ndjsonResponse([{ message: { content: "a" }, done: false }])]).provider;
    await expect((async () => { for await (const _ of early.stream({ messages: user })) void _; })()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", details: { interrupted: true } });
    const dropped = ollama([() => brokenStream('{"message":{"content":"a"},"done":false}\n')]).provider;
    await expect((async () => { for await (const _ of dropped.stream({ messages: user })) void _; })()).rejects.toMatchObject({ provider: "ollama", code: "PROVIDER_UNAVAILABLE" });
  });

  it("explains when Ollama is not running", async () => {
    const error = await ollama([connectionRefused]).provider.generate({ messages: user }).catch((e) => e);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
    expect(error.message).toMatch(/not reachable/);
    expect(error.message).not.toContain(BASE); // internal URL stays in diagnostics
  });

  it("explains how to install a missing model", async () => {
    const { provider } = ollama([() => json({ error: 'model "qwen9" not found, try pulling it first' }, 404)]);
    const error = await provider.generate({ messages: user, model: "qwen9" }).catch((e) => e);
    expect(error).toMatchObject({ code: "MODEL_NOT_FOUND", retryable: false });
    expect(error.message).toContain("ollama pull qwen9");
  });

  it("requires a model when none is configured", async () => {
    const { provider, requests } = ollama([() => chat("x")], undefined);
    await expect(provider.generate({ messages: user })).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    expect(requests).toHaveLength(0);
  });

  it("maps server errors and cancellation", async () => {
    await expect(ollama([() => json({ error: "out of memory" }, 500)]).provider.generate({ messages: user })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    const controller = new AbortController();
    controller.abort();
    await expect(ollama([() => chat("x")]).provider.generate({ messages: user, signal: controller.signal })).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("lists installed chat models with per-model facts; adapter-unimplemented features stay false", async () => {
    const { provider } = ollama([
      (req) => {
        if (req.url.endsWith("/api/tags")) return json({ models: [{ name: "llava:7b" }, { name: "nomic-embed-text:latest" }, { name: "old:latest" }] });
        const model = (req.body as { model: string }).model;
        if (model === "llava:7b") return json({ capabilities: ["completion", "vision"], model_info: { "llama.context_length": 32768 } });
        if (model === "nomic-embed-text:latest") return json({ capabilities: ["embedding"], model_info: {} });
        return json({ model_info: {} }); // older Ollama: no capabilities field
      },
    ]);
    expect(await provider.listModels()).toEqual([
      { id: "llava:7b", capabilities: { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false, contextWindow: 32768 } },
      { id: "old:latest", capabilities: { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false } },
    ]);
  });

  it("health: ok, model missing, no model configured, unreachable", async () => {
    const route = (tags: string[]): Handler => (req) => (req.url.endsWith("/api/version") ? json({ version: "0.9.0" }) : json({ models: tags.map((name) => ({ name })) }));
    expect(await ollama([route(["llama3.2:latest"])]).provider.checkHealth()).toMatchObject({ status: "ok", defaultModelAvailable: true });
    const missing = await ollama([route(["mistral:latest"])]).provider.checkHealth();
    expect(missing).toMatchObject({ status: "degraded", errorCode: "MODEL_NOT_FOUND", defaultModelAvailable: false });
    expect(missing.message).toContain("ollama pull llama3.2");
    expect(await ollama([route([])], undefined).provider.checkHealth()).toMatchObject({ status: "degraded", errorCode: "NOT_CONFIGURED" });
    expect(await ollama([connectionRefused]).provider.checkHealth()).toMatchObject({ status: "unavailable", errorCode: "PROVIDER_UNAVAILABLE" });
  });

  it("treats untagged names as :latest", () => {
    expect(sameModel("llama3.2", "llama3.2:latest")).toBe(true);
    expect(sameModel("llama3.2:1b", "llama3.2")).toBe(false);
  });
});
