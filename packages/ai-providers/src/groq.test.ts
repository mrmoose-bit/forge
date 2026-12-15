import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GroqProvider } from "./groq";
import { brokenStream, connectionRefused, json, scriptedFetch, sse, user, type Handler } from "./test-utils";

const KEY = "gsk_TESTSECRETKEY000000000000000000";

function groq(...handlers: Handler[]) {
  const f = scriptedFetch(...handlers);
  return { provider: new GroqProvider({ apiKey: KEY, defaultModel: "llama-test", fetch: f.fetch }), requests: f.requests };
}

const completion = (content: string, finish = "stop") =>
  json({
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "llama-test",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
    usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
  });

const apiError = (status: number, error: Record<string, unknown>, headers: Record<string, string> = {}) =>
  json({ error: { message: "x", type: "invalid_request_error", ...error } }, status, headers);

const chunk = (content: string | null, extra: Record<string, unknown> = {}) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 1,
  model: "llama-test",
  choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: null }],
  ...extra,
});

describe("GroqProvider", () => {
  it("maps the request and normalizes the response", async () => {
    const { provider, requests } = groq(() => completion("hi"));
    const result = await provider.generate({
      messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }],
      temperature: 0,
      maxOutputTokens: 50,
    });
    const req = requests[0]!;
    expect(req.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(req.body).toEqual({
      model: "llama-test",
      messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }],
      temperature: 0,
      max_completion_tokens: 50,
    });
    expect(result).toEqual({ provider: "groq", model: "llama-test", text: "hi", finishReason: "stop", usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } });
  });

  it("uses JSON mode and adds the JSON instruction Groq requires", async () => {
    const { provider, requests } = groq(() => completion("{}"));
    await provider.generate({ messages: user, responseFormat: { type: "json" } });
    const body = requests[0]!.body as { response_format: unknown; messages: Array<{ content: string }> };
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages[0]!.content).toMatch(/JSON/);
  });

  it("produces validated structured output, correcting once", async () => {
    const { provider, requests } = groq(
      () => completion('{"count":"three"}'),
      () => completion('{"count":3}'),
    );
    const result = await provider.generateStructured({ schema: z.object({ count: z.number() }), messages: user });
    expect(result).toMatchObject({ data: { count: 3 }, attempts: 2, usage: { inputTokens: 18, outputTokens: 8 } });
    expect(requests).toHaveLength(2);
  });

  it("feeds Groq json_validate_failed output into the correction loop", async () => {
    const { provider } = groq(
      () => apiError(400, { code: "json_validate_failed", failed_generation: "{not json" }),
      () => completion('{"ok":true}'),
    );
    const result = await provider.generateStructured({ schema: z.object({ ok: z.boolean() }), messages: user });
    expect(result).toMatchObject({ data: { ok: true }, attempts: 2 });
  });

  it("streams deltas and reads usage from x_groq", async () => {
    const { provider, requests } = groq(() =>
      sse([
        chunk("Hel"),
        chunk("lo"),
        { ...chunk(null), choices: [{ index: 0, delta: {}, finish_reason: "length" }], x_groq: { id: "r", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } },
        "[DONE]",
      ]),
    );
    const events = [];
    for await (const e of provider.stream({ messages: user })) events.push(e);
    expect((requests[0]!.body as { stream: boolean }).stream).toBe(true);
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "done", provider: "groq", model: "llama-test", finishReason: "length", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
    ]);
  });

  it("surfaces an interrupted stream as an error", async () => {
    const { provider } = groq(() => brokenStream(`data: ${JSON.stringify(chunk("par"))}\n\n`));
    const seen: string[] = [];
    const error = await (async () => {
      for await (const e of provider.stream({ messages: user })) if (e.type === "text") seen.push(e.text);
    })().catch((e) => e);
    expect(seen).toEqual(["par"]);
    expect(error).toMatchObject({ provider: "groq", code: "PROVIDER_UNAVAILABLE" });
  });

  it.each<[string, Handler, Record<string, unknown>]>([
    ["invalid key", () => apiError(401, { code: "invalid_api_key" }), { code: "INVALID_CREDENTIALS", retryable: false }],
    ["unknown model", () => apiError(404, { code: "model_not_found" }), { code: "MODEL_NOT_FOUND", retryable: false }],
    ["decommissioned model", () => apiError(400, { code: "model_decommissioned" }), { code: "MODEL_NOT_FOUND" }],
    ["rate limit with retry-after", () => apiError(429, { code: "rate_limit_exceeded" }, { "retry-after": "7" }), { code: "RATE_LIMITED", retryable: true, retryAfterMs: 7000 }],
    ["server error", () => apiError(503, {}), { code: "PROVIDER_UNAVAILABLE", retryable: true }],
    ["bad request", () => apiError(400, { code: "invalid_request" }), { code: "PROVIDER_ERROR", retryable: false }],
    ["network failure", connectionRefused, { code: "PROVIDER_UNAVAILABLE", retryable: true }],
  ])("normalizes %s", async (_name, handler, expected) => {
    const { provider, requests } = groq(handler);
    const error = await provider.generate({ messages: user }).catch((e) => e);
    expect(error).toMatchObject({ provider: "groq", ...expected });
    expect(requests).toHaveLength(1); // SDK retries are disabled
    expect(JSON.stringify({ m: error.message, d: error.details, g: error.diagnostics })).not.toContain(KEY);
  });

  it("maps an aborted request to CANCELLED", async () => {
    const { provider } = groq(() => completion("x"));
    const controller = new AbortController();
    controller.abort();
    await expect(provider.generate({ messages: user, signal: controller.signal })).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("lists chat models with context windows and skips audio models", async () => {
    const { provider } = groq(() =>
      json({
        object: "list",
        data: [
          { id: "llama-test", object: "model", created: 1, owned_by: "Meta", active: true, context_window: 131072 },
          { id: "whisper-large-v3", object: "model", created: 1, owned_by: "OpenAI", active: true, context_window: 448 },
          { id: "retired", object: "model", created: 1, owned_by: "x", active: false, context_window: 8192 },
        ],
      }),
    );
    expect(await provider.listModels()).toEqual([
      { id: "llama-test", capabilities: { streaming: true, structuredOutput: "json-mode", toolCalling: false, vision: false, contextWindow: 131072 } },
    ]);
  });

  it("health: ok, degraded and unavailable", async () => {
    expect(await groq(() => json({ id: "llama-test", object: "model" })).provider.checkHealth()).toMatchObject({ status: "ok" });
    expect(await groq(() => apiError(404, { code: "model_not_found" })).provider.checkHealth()).toMatchObject({ status: "degraded", errorCode: "MODEL_NOT_FOUND" });
    expect(await groq(() => apiError(401, { code: "invalid_api_key" })).provider.checkHealth()).toMatchObject({ status: "unavailable", errorCode: "INVALID_CREDENTIALS" });
  });
});
