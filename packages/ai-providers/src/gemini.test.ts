import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GeminiProvider } from "./gemini";
import { connectionRefused, json, scriptedFetch, sse, user, type Handler } from "./test-utils";

const KEY = "AIzaSyTEST_SECRET_KEY_000000000000";

function gemini(...handlers: Handler[]) {
  const f = scriptedFetch(...handlers);
  return { provider: new GeminiProvider({ apiKey: KEY, defaultModel: "gemini-test", fetch: f.fetch }), requests: f.requests };
}

const ok = (text: string, extra: Record<string, unknown> = {}) =>
  json({
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 12 },
    ...extra,
  });

const apiError = (status: number, message: string, extra: Record<string, unknown> = {}) =>
  json({ error: { code: status, message, status: "X", ...extra } }, status);

describe("GeminiProvider", () => {
  it("maps messages, options and JSON schema to the Gemini request; key only in a header", async () => {
    const { provider, requests } = gemini(() => ok('{"a":1}'));
    const result = await provider.generate({
      messages: [{ role: "system", content: "be terse" }, { role: "user", content: "q" }, { role: "assistant", content: "a" }, { role: "user", content: "q2" }],
      temperature: 0.3,
      maxOutputTokens: 100,
      responseFormat: { type: "json", schema: { type: "object" } },
    });
    const req = requests[0]!;
    expect(req.url).toMatch(/\/models\/gemini-test:generateContent$/);
    expect(req.url).not.toContain(KEY);
    expect(req.headers.get("x-goog-api-key")).toBe(KEY);
    expect(req.body).toEqual({
      contents: [
        { role: "user", parts: [{ text: "q" }] },
        { role: "model", parts: [{ text: "a" }] },
        { role: "user", parts: [{ text: "q2" }] },
      ],
      systemInstruction: { role: "user", parts: [{ text: "be terse" }] },
      generationConfig: { temperature: 0.3, maxOutputTokens: 100, responseMimeType: "application/json", responseJsonSchema: { type: "object" } },
    });
    expect(result).toEqual({
      provider: "gemini",
      model: "gemini-test",
      text: '{"a":1}',
      finishReason: "stop",
      usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 },
    });
  });

  it("excludes thinking parts from text and maps MAX_TOKENS", async () => {
    const { provider } = gemini(() =>
      json({ candidates: [{ content: { parts: [{ text: "thinking…", thought: true }, { text: "answer" }] }, finishReason: "MAX_TOKENS" }] }),
    );
    expect(await provider.generate({ messages: user })).toMatchObject({ text: "answer", finishReason: "length" });
  });

  it("uses an explicitly requested model", async () => {
    const { provider, requests } = gemini(() => ok("x"));
    await provider.generate({ messages: user, model: "gemini-pro-latest" });
    expect(requests[0]!.url).toContain("/models/gemini-pro-latest:generateContent");
  });

  it("streams text chunks and reports final usage", async () => {
    const { provider, requests } = gemini(() =>
      sse([
        { candidates: [{ content: { parts: [{ text: "Hel" }] } }] },
        { candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 } },
      ]),
    );
    const events = [];
    for await (const e of provider.stream({ messages: user })) events.push(e);
    expect(requests[0]!.url).toContain(":streamGenerateContent?alt=sse");
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "done", provider: "gemini", model: "gemini-test", finishReason: "stop", usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } },
    ]);
  });

  it("produces validated structured output", async () => {
    const { provider, requests } = gemini(() => ok('{"name":"Orbit","moons":2}'));
    const result = await provider.generateStructured({ schema: z.object({ name: z.string(), moons: z.number() }), messages: user });
    expect(result.data).toEqual({ name: "Orbit", moons: 2 });
    const config = (requests[0]!.body as { generationConfig: Record<string, unknown> }).generationConfig;
    expect(config.responseMimeType).toBe("application/json");
    expect(config.responseJsonSchema).toMatchObject({ type: "object", required: ["name", "moons"] });
  });

  it.each<[string, Handler, Record<string, unknown>]>([
    ["invalid key (400 API_KEY_INVALID)", () => apiError(400, "API key not valid. Please pass a valid API key. API_KEY_INVALID"), { code: "INVALID_CREDENTIALS", retryable: false }],
    ["forbidden", () => apiError(403, "Permission denied"), { code: "INVALID_CREDENTIALS" }],
    ["unknown model", () => apiError(404, "models/gemini-test is not found"), { code: "MODEL_NOT_FOUND", retryable: false }],
    ["rate limit with RetryInfo", () => apiError(429, "Quota exceeded", { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] }), { code: "RATE_LIMITED", retryable: true, retryAfterMs: 12000 }],
    ["server error", () => apiError(503, "overloaded"), { code: "PROVIDER_UNAVAILABLE", retryable: true }],
    ["gateway timeout", () => apiError(504, "deadline"), { code: "TIMEOUT", retryable: true }],
    ["bad request", () => apiError(400, "Invalid JSON payload"), { code: "PROVIDER_ERROR", retryable: false }],
    ["network failure", connectionRefused, { code: "PROVIDER_UNAVAILABLE", retryable: true }],
  ])("normalizes %s", async (_name, handler, expected) => {
    const { provider } = gemini(handler);
    const error = await provider.generate({ messages: user }).catch((e) => e);
    expect(error).toMatchObject({ provider: "gemini", ...expected });
    expect(JSON.stringify({ m: error.message, d: error.details, g: error.diagnostics })).not.toContain(KEY);
  });

  it("reports blocked prompts as provider errors", async () => {
    const { provider } = gemini(() => json({ promptFeedback: { blockReason: "SAFETY" } }));
    await expect(provider.generate({ messages: user })).rejects.toMatchObject({ code: "PROVIDER_ERROR", details: { blockReason: "SAFETY" } });
  });

  it("maps an aborted request to CANCELLED", async () => {
    const { provider } = gemini(() => ok("x"));
    const controller = new AbortController();
    controller.abort();
    await expect(provider.generate({ messages: user, signal: controller.signal })).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("lists generateContent models with their token limits", async () => {
    const { provider } = gemini(() =>
      json({
        models: [
          { name: "models/gemini-test", displayName: "Gemini Test", supportedGenerationMethods: ["generateContent", "countTokens"], inputTokenLimit: 1048576, outputTokenLimit: 65536 },
          { name: "models/text-embedding", supportedGenerationMethods: ["embedContent"] },
        ],
      }),
    );
    expect(await provider.listModels()).toEqual([
      {
        id: "gemini-test",
        displayName: "Gemini Test",
        capabilities: { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false, contextWindow: 1048576, maxOutputTokens: 65536 },
      },
    ]);
  });

  it("health: ok, degraded (model missing) and unavailable (bad key)", async () => {
    expect(await gemini(() => json({ name: "models/gemini-test" })).provider.checkHealth()).toMatchObject({ status: "ok", defaultModelAvailable: true });
    expect(await gemini(() => apiError(404, "not found")).provider.checkHealth()).toMatchObject({ status: "degraded", errorCode: "MODEL_NOT_FOUND" });
    const bad = await gemini(() => apiError(400, "API key not valid")).provider.checkHealth();
    expect(bad).toMatchObject({ status: "unavailable", errorCode: "INVALID_CREDENTIALS" });
    expect(JSON.stringify(bad)).not.toContain(KEY);
  });

  it("refuses to construct without a key", () => {
    expect(() => new GeminiProvider({ apiKey: "" })).toThrow(expect.objectContaining({ code: "NOT_CONFIGURED" }));
  });

  it("makes exactly one HTTP attempt per call (SDK retries disabled)", async () => {
    const { provider, requests } = gemini(() => apiError(503, "overloaded"));
    await provider.generate({ messages: user }).catch(() => undefined);
    expect(requests).toHaveLength(1);
  });
});
