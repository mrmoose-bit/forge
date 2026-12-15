import { ApiError, GoogleGenAI, type Content, type GenerateContentConfig, type GenerateContentResponse } from "@google/genai";
import {
  BaseProvider,
  ProviderError,
  isAbortError,
  isNetworkError,
  isProviderError,
  modelCapabilities,
  truncate,
  type GenerateInput,
  type GenerateResult,
  type ModelInfo,
  type ProviderFeatures,
  type ProviderHealth,
  type StreamEvent,
} from "@forge/ai-core";
import { isForgeError } from "@forge/shared";
import { elapsed, finishReason, requireMessages, systemText, usage } from "./common";

/** Google's rolling alias for the current Flash model. Override with GEMINI_MODEL. */
export const GEMINI_DEFAULT_MODEL = "gemini-flash-latest";

export interface GeminiConfig {
  apiKey: string;
  defaultModel?: string | undefined;
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch;
  baseUrl?: string;
}

const FINISH: Record<string, GenerateResult["finishReason"]> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
};

/** Gemini via the official @google/genai SDK (Gemini Developer API). */
export class GeminiProvider extends BaseProvider {
  readonly id = "gemini";
  readonly label = "Google Gemini";
  readonly features: ProviderFeatures = {
    streaming: true,
    structuredOutput: "native-schema", // responseMimeType=application/json + responseJsonSchema
    toolCalling: false,
    vision: false,
  };
  readonly defaultModel: string;
  private readonly client: GoogleGenAI;

  constructor(config: GeminiConfig) {
    super();
    if (!config.apiKey) throw new ProviderError("gemini", "NOT_CONFIGURED", "GEMINI_API_KEY is not set.");
    this.defaultModel = config.defaultModel ?? GEMINI_DEFAULT_MODEL;
    this.client = new GoogleGenAI({
      vertexai: false,
      apiKey: config.apiKey,
      httpOptions: {
        // FORGE owns retries (ai-core reliability); the SDK default is 5 attempts.
        retryOptions: { attempts: 1 },
        ...(config.fetch ? { fetch: config.fetch } : {}),
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      },
    });
  }

  private request(input: GenerateInput, model: string) {
    requireMessages(input.messages);
    const contents: Content[] = input.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
    const config: GenerateContentConfig = {};
    const system = systemText(input.messages);
    if (system) config.systemInstruction = system;
    if (input.temperature !== undefined) config.temperature = input.temperature;
    if (input.maxOutputTokens !== undefined) config.maxOutputTokens = input.maxOutputTokens;
    if (input.signal) config.abortSignal = input.signal;
    if (input.responseFormat?.type === "json") {
      config.responseMimeType = "application/json";
      if (input.responseFormat.schema) config.responseJsonSchema = input.responseFormat.schema;
    }
    return { model, contents, config };
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    const model = this.resolveModel(input);
    let response: GenerateContentResponse;
    try {
      response = await this.client.models.generateContent(this.request(input, model));
    } catch (error) {
      throw this.normalize(error, model);
    }
    this.assertNotBlocked(response, model);
    const candidate = response.candidates?.[0];
    const meta = response.usageMetadata;
    const result: GenerateResult = {
      provider: this.id,
      model,
      text: textOf(response),
      finishReason: finishReason(candidate?.finishReason, FINISH),
    };
    const u = meta && usage(meta.promptTokenCount, outputTokens(meta), meta.totalTokenCount);
    if (u) result.usage = u;
    return result;
  }

  async *stream(input: GenerateInput): AsyncGenerator<StreamEvent> {
    const model = this.resolveModel(input);
    let last: GenerateContentResponse | undefined;
    try {
      const chunks = await this.client.models.generateContentStream(this.request(input, model));
      for await (const chunk of chunks) {
        this.assertNotBlocked(chunk, model);
        last = chunk;
        const text = textOf(chunk);
        if (text) yield { type: "text", text };
      }
    } catch (error) {
      throw this.normalize(error, model);
    }
    const meta = last?.usageMetadata;
    const u = meta && usage(meta.promptTokenCount, outputTokens(meta), meta.totalTokenCount);
    yield {
      type: "done",
      provider: this.id,
      model,
      finishReason: finishReason(last?.candidates?.[0]?.finishReason, FINISH),
      ...(u ? { usage: u } : {}),
    };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    try {
      const pager = await this.client.models.list({ config: { pageSize: 100, ...(signal ? { abortSignal: signal } : {}) } });
      for await (const m of pager) {
        if (!m.name || !(m.supportedActions ?? []).includes("generateContent")) continue;
        const info: ModelInfo = {
          id: m.name.replace(/^models\//, ""),
          capabilities: modelCapabilities(this.features, {
            contextWindow: m.inputTokenLimit,
            maxOutputTokens: m.outputTokenLimit,
          }),
        };
        if (m.displayName) info.displayName = m.displayName;
        models.push(info);
        if (models.length >= 500) break;
      }
    } catch (error) {
      throw this.normalize(error);
    }
    return models;
  }

  /** Verifies the key and the default model with a metadata lookup (no tokens consumed). */
  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    const started = performance.now();
    try {
      await this.client.models.get({ model: this.defaultModel, ...(signal ? { config: { abortSignal: signal } } : {}) });
      return {
        provider: this.id,
        status: "ok",
        latencyMs: elapsed(started),
        message: "Gemini accepted the API key and the default model is available.",
        defaultModel: this.defaultModel,
        defaultModelAvailable: true,
      };
    } catch (raw) {
      const error = this.normalize(raw, this.defaultModel);
      const modelMissing = error.code === "MODEL_NOT_FOUND";
      return {
        provider: this.id,
        status: modelMissing ? "degraded" : "unavailable",
        latencyMs: elapsed(started),
        message: modelMissing ? `The API key works but the default model "${this.defaultModel}" was not found.` : error.message,
        errorCode: error.code,
        defaultModel: this.defaultModel,
        ...(modelMissing ? { defaultModelAvailable: false } : {}),
      };
    }
  }

  private assertNotBlocked(response: GenerateContentResponse, model: string): void {
    const reason = response.promptFeedback?.blockReason;
    if (reason && !response.candidates?.length) {
      throw new ProviderError(this.id, "PROVIDER_ERROR", "Gemini blocked the prompt.", {
        model,
        retryable: false,
        details: { blockReason: String(reason) },
      });
    }
  }

  normalize(error: unknown, model?: string): ProviderError {
    if (isProviderError(error)) return error;
    if (isForgeError(error)) return new ProviderError(this.id, error.code, error.message, { model, retryable: error.retryable });
    if (isAbortError(error)) return new ProviderError(this.id, "CANCELLED", "The request was cancelled.", { model, retryable: false });
    if (error instanceof ApiError) {
      const message = error.message ?? "";
      const diagnostics = { status: error.status, upstreamMessage: truncate(message) };
      // Gemini reports an invalid key as HTTP 400 INVALID_ARGUMENT / API_KEY_INVALID.
      if (error.status === 401 || error.status === 403 || /API_KEY_INVALID|API key not valid|API key expired/i.test(message)) {
        return new ProviderError(this.id, "INVALID_CREDENTIALS", "Gemini rejected the configured API key.", { model, diagnostics, retryable: false });
      }
      if (error.status === 404) {
        return new ProviderError(this.id, "MODEL_NOT_FOUND", model ? `Gemini does not offer the model "${model}".` : "Gemini resource not found.", { model, diagnostics, retryable: false });
      }
      if (error.status === 429) {
        return new ProviderError(this.id, "RATE_LIMITED", "Gemini rate limit or quota exceeded.", { model, diagnostics, retryAfterMs: geminiRetryDelay(message) });
      }
      if (error.status === 408 || error.status === 504) {
        return new ProviderError(this.id, "TIMEOUT", "Gemini timed out.", { model, diagnostics });
      }
      if (error.status >= 500) {
        return new ProviderError(this.id, "PROVIDER_UNAVAILABLE", "Gemini is temporarily unavailable.", { model, diagnostics });
      }
      return new ProviderError(this.id, "PROVIDER_ERROR", `Gemini rejected the request (HTTP ${error.status}).`, { model, diagnostics, retryable: false });
    }
    if (isNetworkError(error)) {
      return new ProviderError(this.id, "PROVIDER_UNAVAILABLE", "Could not reach the Gemini API.", { model, cause: error });
    }
    return new ProviderError(this.id, "PROVIDER_ERROR", "Gemini returned an unexpected response.", {
      model,
      retryable: false,
      cause: error,
      diagnostics: { errorName: error instanceof Error ? error.name : typeof error },
    });
  }
}

function textOf(response: GenerateContentResponse): string {
  // Concatenate text parts, skipping "thought" parts from thinking models.
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  return parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("");
}

function outputTokens(meta: NonNullable<GenerateContentResponse["usageMetadata"]>): number | undefined {
  if (meta.candidatesTokenCount === undefined && meta.thoughtsTokenCount === undefined) return undefined;
  return (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0);
}

/** Gemini puts RetryInfo.retryDelay ("12s") in the error body. */
function geminiRetryDelay(message: string): number | undefined {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return match ? Math.round(Number(match[1]) * 1000) : undefined;
}
