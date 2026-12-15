import Groq, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "groq-sdk";
import type { ChatCompletionCreateParamsNonStreaming, ChatCompletionMessageParam } from "groq-sdk/resources/chat/completions";
import {
  BaseProvider,
  ProviderError,
  errorFromHttpStatus,
  isAbortError,
  isNetworkError,
  isProviderError,
  modelCapabilities,
  parseRetryAfter,
  truncate,
  type GenerateInput,
  type GenerateResult,
  type ModelInfo,
  type ProviderFeatures,
  type ProviderHealth,
  type StreamEvent,
} from "@forge/ai-core";
import { isForgeError } from "@forge/shared";
import { elapsed, finishReason, requireMessages, usage } from "./common";

/** Default Groq model; override with GROQ_MODEL. */
export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-20b";

export interface GroqConfig {
  apiKey: string;
  defaultModel?: string | undefined;
  fetch?: typeof fetch;
  baseUrl?: string;
}

const FINISH: Record<string, GenerateResult["finishReason"]> = { stop: "stop", length: "length" };

/** Models that are listed by Groq but are not chat-completion models. */
const NON_CHAT = /whisper|tts|orpheus|playai|distil-whisper/i;

/** Groq via the official groq-sdk (OpenAI-compatible chat completions). */
export class GroqProvider extends BaseProvider {
  readonly id = "groq";
  readonly label = "Groq";
  readonly features: ProviderFeatures = {
    streaming: true,
    // JSON mode (response_format json_object) works across Groq chat models;
    // schema-constrained json_schema is only offered on some models, so the
    // schema is conveyed in instructions and validated by FORGE.
    structuredOutput: "json-mode",
    toolCalling: false,
    vision: false,
  };
  readonly defaultModel: string;
  private readonly client: Groq;

  constructor(config: GroqConfig) {
    super();
    if (!config.apiKey) throw new ProviderError("groq", "NOT_CONFIGURED", "GROQ_API_KEY is not set.");
    this.defaultModel = config.defaultModel ?? GROQ_DEFAULT_MODEL;
    this.client = new Groq({
      apiKey: config.apiKey,
      maxRetries: 0, // FORGE owns retries
      timeout: 10 * 60_000, // FORGE owns deadlines; this is only a backstop
      ...(config.fetch ? { fetch: config.fetch } : {}),
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
    });
  }

  private params(input: GenerateInput, model: string): ChatCompletionCreateParamsNonStreaming {
    requireMessages(input.messages);
    const messages: ChatCompletionMessageParam[] = input.messages.map((m) => ({ role: m.role, content: m.content }));
    const params: ChatCompletionCreateParamsNonStreaming = { model, messages };
    if (input.temperature !== undefined) params.temperature = input.temperature;
    if (input.maxOutputTokens !== undefined) params.max_completion_tokens = input.maxOutputTokens;
    if (input.responseFormat?.type === "json") {
      params.response_format = { type: "json_object" };
      // Groq's JSON mode requires the word "JSON" to appear in the messages.
      if (!input.messages.some((m) => /json/i.test(m.content))) {
        messages.unshift({ role: "system", content: "Respond with valid JSON." });
      }
    }
    return params;
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    const model = this.resolveModel(input);
    try {
      const completion = await this.client.chat.completions.create(this.params(input, model), {
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const choice = completion.choices[0];
      const result: GenerateResult = {
        provider: this.id,
        model,
        text: choice?.message.content ?? "",
        finishReason: finishReason(choice?.finish_reason, FINISH),
      };
      const u = completion.usage && usage(completion.usage.prompt_tokens, completion.usage.completion_tokens, completion.usage.total_tokens);
      if (u) result.usage = u;
      return result;
    } catch (error) {
      // In JSON mode Groq rejects output that is not valid JSON (HTTP 400
      // json_validate_failed) and returns the failed generation. Hand it back
      // as text so FORGE's validation/correction loop can deal with it.
      const failed = failedGeneration(error);
      if (failed !== undefined && input.responseFormat?.type === "json") {
        return { provider: this.id, model, text: failed, finishReason: "other" };
      }
      throw this.normalize(error, model);
    }
  }

  async *stream(input: GenerateInput): AsyncGenerator<StreamEvent> {
    const model = this.resolveModel(input);
    let reason: string | null | undefined;
    let u: ReturnType<typeof usage>;
    try {
      const stream = await this.client.chat.completions.create(
        { ...this.params(input, model), stream: true },
        { ...(input.signal ? { signal: input.signal } : {}) },
      );
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (choice?.finish_reason) reason = choice.finish_reason;
        const xu = chunk.x_groq?.usage;
        if (xu) u = usage(xu.prompt_tokens, xu.completion_tokens, xu.total_tokens);
        const text = choice?.delta?.content;
        if (text) yield { type: "text", text };
      }
    } catch (error) {
      throw this.normalize(error, model);
    }
    yield { type: "done", provider: this.id, model, finishReason: finishReason(reason, FINISH), ...(u ? { usage: u } : {}) };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    try {
      const list = await this.client.models.list({ ...(signal ? { signal } : {}) });
      return list.data
        .filter((m) => !NON_CHAT.test(m.id) && (m as { active?: unknown }).active !== false)
        .map((m) => {
          // context_window is returned by the API but not declared in the SDK types.
          const window = (m as { context_window?: unknown }).context_window;
          const maxOut = (m as { max_completion_tokens?: unknown }).max_completion_tokens;
          return {
            id: m.id,
            capabilities: modelCapabilities(this.features, {
              contextWindow: typeof window === "number" ? window : undefined,
              maxOutputTokens: typeof maxOut === "number" ? maxOut : undefined,
            }),
          };
        });
    } catch (error) {
      throw this.normalize(error);
    }
  }

  /** Verifies the key and the default model with a metadata lookup (no tokens consumed). */
  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    const started = performance.now();
    try {
      await this.client.models.retrieve(this.defaultModel, { ...(signal ? { signal } : {}) });
      return {
        provider: this.id,
        status: "ok",
        latencyMs: elapsed(started),
        message: "Groq accepted the API key and the default model is available.",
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

  normalize(error: unknown, model?: string): ProviderError {
    if (isProviderError(error)) return error;
    if (isForgeError(error)) return new ProviderError(this.id, error.code, error.message, { model, retryable: error.retryable });
    if (error instanceof APIUserAbortError || isAbortError(error)) {
      return new ProviderError(this.id, "CANCELLED", "The request was cancelled.", { model, retryable: false });
    }
    if (error instanceof APIConnectionTimeoutError) {
      return new ProviderError(this.id, "TIMEOUT", "Groq timed out.", { model });
    }
    if (error instanceof APIConnectionError || isNetworkError(error)) {
      return new ProviderError(this.id, "PROVIDER_UNAVAILABLE", "Could not reach the Groq API.", { model, cause: error });
    }
    if (error instanceof APIError && typeof error.status === "number") {
      const code = errorCode(error);
      if (code === "model_not_found" || code === "model_decommissioned") {
        return new ProviderError(this.id, "MODEL_NOT_FOUND", `Groq does not offer the model "${model ?? "?"}".`, {
          model,
          retryable: false,
          diagnostics: { status: error.status, upstreamCode: code },
        });
      }
      if (code === "invalid_api_key") {
        return new ProviderError(this.id, "INVALID_CREDENTIALS", "Groq rejected the configured API key.", { model, retryable: false });
      }
      return errorFromHttpStatus({
        provider: this.id,
        label: "Groq",
        status: error.status,
        model,
        retryAfterMs: parseRetryAfter(error.headers?.get("retry-after")),
        upstreamMessage: truncate(error.message),
      });
    }
    return new ProviderError(this.id, "PROVIDER_ERROR", "Groq returned an unexpected response.", {
      model,
      retryable: false,
      cause: error,
      diagnostics: { errorName: error instanceof Error ? error.name : typeof error },
    });
  }
}

function errorBody(error: unknown): { code?: unknown; failed_generation?: unknown } | undefined {
  if (!(error instanceof APIError)) return undefined;
  const body = error.error as { error?: { code?: unknown; failed_generation?: unknown }; code?: unknown } | undefined;
  return body?.error ?? (body as { code?: unknown } | undefined);
}

function errorCode(error: APIError): string | undefined {
  const code = errorBody(error)?.code;
  return typeof code === "string" ? code : undefined;
}

function failedGeneration(error: unknown): string | undefined {
  const body = errorBody(error);
  if (body?.code !== "json_validate_failed") return undefined;
  return typeof body.failed_generation === "string" ? body.failed_generation : "";
}
