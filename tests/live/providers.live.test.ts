/**
 * OPT-IN live smoke tests against real providers.
 *
 *   pnpm test:live
 *
 * Each provider is tested only if its configuration is present in the
 * environment (GEMINI_API_KEY, GROQ_API_KEY, OLLAMA_BASE_URL + OLLAMA_MODEL);
 * otherwise its suite is skipped. These make real, small, billable requests
 * and are never part of `pnpm test` or CI.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAIService, describeProviders } from "@forge/ai-providers";
import { parseServerEnv } from "@forge/shared/env";

const env = parseServerEnv(process.env);
const service = createAIService({ ...env, FORGE_AI_MAX_RETRIES: 1 });
const configured = new Set(describeProviders(env).filter((d) => d.configured).map((d) => d.id));
if (env.OLLAMA_BASE_URL && !env.OLLAMA_MODEL) configured.delete("ollama");

for (const id of ["gemini", "groq", "ollama"] as const) {
  describe.skipIf(!configured.has(id))(`live: ${id}`, { timeout: 120_000 }, () => {
    const selection = { provider: id };

    it("is healthy", async () => {
      const health = await service.checkHealth(id);
      expect(health.status, health.message).toBe("ok");
    });

    it("generates text", async () => {
      const result = await service.generate({
        selection,
        messages: [{ role: "user", content: "Reply with exactly the word: pong" }],
        maxOutputTokens: 512,
        temperature: 0,
      });
      expect(result.provider).toBe(id);
      expect(result.text.toLowerCase()).toContain("pong");
    });

    it("streams text", async () => {
      let text = "";
      let done = false;
      for await (const e of service.stream({ selection, messages: [{ role: "user", content: "Count from 1 to 5, separated by spaces." }], maxOutputTokens: 512 })) {
        if (e.type === "text") text += e.text;
        else done = true;
      }
      expect(done).toBe(true);
      expect(text).toMatch(/1\D+2\D+3/);
    });

    it("returns validated structured output", async () => {
      const Planet = z.object({ name: z.string(), moons: z.number().int().nonnegative() });
      const result = await service.generateStructured({
        selection,
        schema: Planet,
        schemaName: "planet",
        messages: [{ role: "user", content: "Give the name of the planet Mars and its number of natural moons." }],
        maxOutputTokens: 1024,
        temperature: 0,
      });
      expect(result.data.name.toLowerCase()).toContain("mars");
      expect(result.data.moons).toBe(2);
    });

    it("lists models", async () => {
      const models = await service.listModels(id);
      expect(models.length).toBeGreaterThan(0);
    });

    it("reports an unknown model as MODEL_NOT_FOUND", async () => {
      await expect(
        service.generate({ selection: { provider: id, model: "forge-does-not-exist-123" }, messages: [{ role: "user", content: "hi" }] }),
      ).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
    });
  });
}

describe("live: configuration", () => {
  it(`providers under test: ${[...configured].join(", ") || "none (all live suites skipped)"}`, () => {
    expect(configured.size).toBeGreaterThanOrEqual(0);
  });
});
