import { describe, expect, it } from "vitest";
import { GEMINI_DEFAULT_MODEL, GeminiProvider, GroqProvider, OllamaProvider, createAIService, createProviderRegistry, describeProviders } from "./index";
import { connectionRefused, json, scriptedFetch, user } from "./test-utils";

const base = { FORGE_AI_REQUEST_TIMEOUT_MS: 5000, FORGE_AI_MAX_RETRIES: 0 };

describe("provider factory", () => {
  it("registers only configured providers", () => {
    expect(createProviderRegistry({}).ids()).toEqual([]);
    expect(createProviderRegistry({ GROQ_API_KEY: "gsk_x", OLLAMA_BASE_URL: "http://localhost:11434" }).ids()).toEqual(["groq", "ollama"]);
  });

  it("describes all built-in providers without exposing secrets", () => {
    const env = { GEMINI_API_KEY: "AIzaSECRET", GEMINI_MODEL: "gemini-custom" };
    const descriptors = describeProviders(env);
    expect(descriptors.map((d) => [d.id, d.configured])).toEqual([["gemini", true], ["groq", false], ["ollama", false]]);
    expect(descriptors[0]!.defaultModel).toBe("gemini-custom");
    expect(JSON.stringify(descriptors)).not.toContain("SECRET");
    expect(describeProviders({})[0]!.defaultModel).toBe(GEMINI_DEFAULT_MODEL);
  });

  it("keeps descriptor features in sync with the adapters", () => {
    const instances = [new GeminiProvider({ apiKey: "k" }), new GroqProvider({ apiKey: "k" }), new OllamaProvider({ baseUrl: "http://x" })];
    for (const [i, d] of describeProviders({}).entries()) expect(d.features).toEqual(instances[i]!.features);
  });

  it("defaults to Gemini when configured, else the next configured provider", () => {
    expect(createAIService({ ...base, GEMINI_API_KEY: "k", GROQ_API_KEY: "k" }).select()).toMatchObject({ provider: "gemini", source: "first-configured" });
    expect(createAIService({ ...base, GROQ_API_KEY: "k", OLLAMA_BASE_URL: "http://x", OLLAMA_MODEL: "m" }).select()).toMatchObject({ provider: "groq" });
    expect(createAIService({ ...base, GEMINI_API_KEY: "k", OLLAMA_BASE_URL: "http://x", OLLAMA_MODEL: "m", FORGE_DEFAULT_PROVIDER: "ollama" }).select()).toMatchObject({ provider: "ollama", source: "configured-default" });
  });

  it("an unavailable provider does not affect a working one", async () => {
    const f = scriptedFetch((req) => {
      if (req.url.startsWith("http://ollama.invalid")) return connectionRefused(req);
      return json({ candidates: [{ content: { parts: [{ text: "from gemini" }] }, finishReason: "STOP" }] });
    });
    const service = createAIService(
      { ...base, GEMINI_API_KEY: "k", OLLAMA_BASE_URL: "http://ollama.invalid", OLLAMA_MODEL: "llama3.2" },
      { fetch: f.fetch },
    );
    await expect(service.generate({ messages: user, selection: { provider: "ollama" } })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", provider: "ollama" });
    await expect(service.generate({ messages: user, selection: { provider: "gemini" } })).resolves.toMatchObject({ text: "from gemini" });
    expect(await service.checkHealth("ollama")).toMatchObject({ status: "unavailable" });
  });
});
