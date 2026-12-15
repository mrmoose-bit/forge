import { z } from "zod";
import { ProviderError } from "./errors";
import type {
  ChatMessage,
  GenerateInput,
  GenerateResult,
  JsonSchema,
  ProviderFeatures,
  ProviderId,
  StructuredInput,
  StructuredResult,
  Usage,
} from "./types";

const MAX_CORRECTIONS = 3;

/**
 * Convert a Zod schema to JSON Schema; undefined if the schema is not
 * representable. `oneOf` (emitted for discriminated unions) is rewritten to
 * `anyOf`, which more providers' constrained decoders accept; the exact
 * union is still enforced afterwards by Zod.
 */
export function toJsonSchema(schema: z.ZodType): JsonSchema | undefined {
  try {
    const json = z.toJSONSchema(schema, { unrepresentable: "throw" }) as JsonSchema;
    delete json.$schema;
    return oneOfToAnyOf(json) as JsonSchema;
  } catch {
    return undefined;
  }
}

function oneOfToAnyOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(oneOfToAnyOf);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) out[key === "oneOf" ? "anyOf" : key] = oneOfToAnyOf(child);
  return out;
}

/**
 * Extract a JSON value from model text. Tolerates markdown code fences and
 * leading/trailing prose, which some models emit even in JSON mode.
 */
export function extractJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) candidates.push(fence[1].trim());
  const firstBrace = trimmed.search(/[[{]/);
  const lastBrace = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // try next candidate
    }
  }
  return { ok: false, reason: trimmed.length === 0 ? "The response was empty." : "The response was not valid JSON." };
}

function addUsage(total: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!next) return total;
  const sum = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  const out: Usage = {};
  const input = sum(total?.inputTokens, next.inputTokens);
  const output = sum(total?.outputTokens, next.outputTokens);
  const all = sum(total?.totalTokens, next.totalTokens);
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (all !== undefined) out.totalTokens = all;
  return out;
}

function schemaInstruction(schema: JsonSchema | undefined): string {
  const base = "Respond with a single JSON value only: no prose, no markdown code fences.";
  return schema ? `${base}\nThe JSON must conform to this JSON Schema:\n${JSON.stringify(schema)}` : base;
}

/**
 * Provider-neutral structured generation on top of a `generate` function.
 *
 * 1. Request JSON (schema passed natively where the adapter supports it, and
 *    always described in instructions).
 * 2. Parse and validate with Zod.
 * 3. On failure, re-prompt with the concrete validation issues, up to
 *    `maxCorrections` times; then throw INVALID_MODEL_OUTPUT.
 *
 * Transport failures (rate limits, timeouts, cancellation) propagate
 * immediately; they are not counted as corrections.
 */
export async function generateStructuredWith<S extends z.ZodType>(
  provider: ProviderId,
  features: ProviderFeatures,
  generate: (input: GenerateInput) => Promise<GenerateResult>,
  input: StructuredInput<S>,
): Promise<StructuredResult<z.output<S>>> {
  if (features.structuredOutput === "none") {
    throw new ProviderError(provider, "UNSUPPORTED", "This provider does not support structured output.", {
      retryable: false,
    });
  }
  const maxCorrections = Math.min(Math.max(input.maxCorrections ?? 1, 0), MAX_CORRECTIONS);
  const jsonSchema = toJsonSchema(input.schema);
  const { schema, schemaName, maxCorrections: _ignored, ...rest } = input;

  const messages: ChatMessage[] = [{ role: "system", content: schemaInstruction(jsonSchema) }, ...rest.messages];
  let usage: Usage | undefined;
  let lastIssue = "";

  for (let attempt = 1; attempt <= maxCorrections + 1; attempt++) {
    const result = await generate({
      ...rest,
      messages,
      responseFormat: { type: "json", ...(jsonSchema ? { schema: jsonSchema } : {}), ...(schemaName ? { name: schemaName } : {}) },
    });
    usage = addUsage(usage, result.usage);

    const parsed = extractJson(result.text);
    let feedback: string;
    if (!parsed.ok) {
      lastIssue = parsed.reason;
      feedback = parsed.reason;
    } else {
      const validated = schema.safeParse(parsed.value);
      if (validated.success) {
        return {
          provider,
          model: result.model,
          data: validated.data,
          attempts: attempt,
          ...(usage ? { usage } : {}),
        };
      }
      const issues = validated.error.issues
        .slice(0, 20)
        .map((i) => `- ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
      lastIssue = issues.join("\n");
      feedback = `The JSON did not match the required schema:\n${lastIssue}`;
    }

    if (result.finishReason === "length") {
      // Truncated output will not be fixed by re-prompting with the same limit.
      throw new ProviderError(provider, "INVALID_MODEL_OUTPUT", "The model output was truncated before the JSON was complete.", {
        model: result.model,
        retryable: false,
        diagnostics: { attempts: attempt },
      });
    }

    messages.push(
      { role: "assistant", content: result.text.slice(0, 20_000) },
      { role: "user", content: `${feedback}\nReturn the corrected JSON only.` },
    );
  }

  throw new ProviderError(
    provider,
    "INVALID_MODEL_OUTPUT",
    `The model did not produce valid structured output after ${maxCorrections + 1} attempt(s).`,
    { retryable: false, details: { issues: lastIssue.slice(0, 2000) }, diagnostics: { attempts: maxCorrections + 1 } },
  );
}
