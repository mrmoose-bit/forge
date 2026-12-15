import {
  BaseProvider,
  ProviderError,
  errorFromHttpStatus,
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
import { elapsed, finishReason, requireMessages, usage } from "./common";

export interface OllamaConfig {
  baseUrl: string;
  /** No default: Ollama serves whatever models the operator has pulled. */
  defaultModel?: string | undefined;
  fetch?: typeof fetch;
}

interface ChatChunk {
  model?: string;
  message?: { role?: string; content?: string; thinking?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

interface ShowResponse {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
}

const FINISH: Record<string, GenerateResult["finishReason"]> = { stop: "stop", length: "length" };

/**
 * Ollama through its local HTTP API (/api/chat, /api/tags, /api/show,
 * /api/version). No SDK: the API is small and fetch keeps the dependency
 * surface minimal. Structured output uses `format: <JSON Schema>`, which
 * requires Ollama 0.5 or newer.
 */
export class OllamaProvider extends BaseProvider {
  readonly id = "ollama";
  readonly label = "Ollama";
  readonly features: ProviderFeatures = {
    streaming: true,
    structuredOutput: "native-schema",
    toolCalling: false,
    vision: false,
  };
  readonly defaultModel: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OllamaConfig) {
    super();
    if (!config.baseUrl) throw new ProviderError("ollama", "NOT_CONFIGURED", "OLLAMA_BASE_URL is not set.");
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.defaultModel = config.defaultModel;
    this.fetchImpl = config.fetch ?? fetch;
  }

  private body(input: GenerateInput, model: string, stream: boolean) {
    requireMessages(input.messages);
    const options: Record<string, number> = {};
    if (input.temperature !== undefined) options.temperature = input.temperature;
    if (input.maxOutputTokens !== undefined) options.num_predict = input.maxOutputTokens;
    return {
      model,
      messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
      stream,
      ...(Object.keys(options).length ? { options } : {}),
      ...(input.responseFormat?.type === "json" ? { format: input.responseFormat.schema ?? "json" } : {}),
    };
  }

  private async post(path: string, body: unknown, signal: AbortSignal | undefined, model?: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      throw this.normalize(error, model);
    }
    if (!response.ok) throw await this.httpError(response, model);
    return response;
  }

  private async get(path: string, signal: AbortSignal | undefined): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...(signal ? { signal } : {}) });
    } catch (error) {
      throw this.normalize(error);
    }
    if (!response.ok) throw await this.httpError(response);
    return response;
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    const model = this.resolveModel(input);
    const response = await this.post("/api/chat", this.body(input, model, false), input.signal, model);
    const data = (await readJson(response, this.id, model)) as ChatChunk;
    if (data.error) throw this.upstreamError(data.error, model);
    if (typeof data.message?.content !== "string") {
      throw new ProviderError(this.id, "PROVIDER_ERROR", "Ollama returned a response without message content.", { model, retryable: false });
    }
    const result: GenerateResult = {
      provider: this.id,
      model,
      text: data.message.content,
      finishReason: finishReason(data.done_reason, FINISH),
    };
    const u = usage(data.prompt_eval_count, data.eval_count);
    if (u) result.usage = u;
    return result;
  }

  async *stream(input: GenerateInput): AsyncGenerator<StreamEvent> {
    const model = this.resolveModel(input);
    const response = await this.post("/api/chat", this.body(input, model, true), input.signal, model);
    if (!response.body) throw new ProviderError(this.id, "PROVIDER_ERROR", "Ollama returned an empty stream.", { model, retryable: false });
    let final: ChatChunk | undefined;
    try {
      for await (const chunk of ndjson(response.body)) {
        const data = chunk as ChatChunk;
        if (data.error) throw this.upstreamError(data.error, model);
        const text = data.message?.content;
        if (text) yield { type: "text", text };
        if (data.done) {
          final = data;
          break;
        }
      }
    } catch (error) {
      throw this.normalize(error, model);
    }
    if (!final) {
      throw new ProviderError(this.id, "PROVIDER_UNAVAILABLE", "The Ollama stream ended before completion.", { model, details: { interrupted: true } });
    }
    const u = usage(final.prompt_eval_count, final.eval_count);
    yield { type: "done", provider: this.id, model, finishReason: finishReason(final.done_reason, FINISH), ...(u ? { usage: u } : {}) };
  }

  /** Installed models, with capabilities and context length reported by /api/show. */
  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const tags = (await readJson(await this.get("/api/tags", signal), this.id)) as { models?: Array<{ name?: string; model?: string }> };
    const names = (tags.models ?? []).map((m) => m.name ?? m.model).filter((n): n is string => !!n).slice(0, 50);
    const infos = await Promise.all(
      names.map(async (name): Promise<ModelInfo | undefined> => {
        const show = await this.show(name, signal).catch((error: unknown) => {
          if (isProviderError(error) && error.code === "CANCELLED") throw error;
          return undefined; // keep the model listed with unknown limits
        });
        const caps = show?.capabilities;
        // Embedding-only models cannot chat.
        if (caps && !caps.includes("completion")) return undefined;
        return {
          id: name,
          capabilities: modelCapabilities(this.features, {
            contextWindow: contextLength(show?.model_info),
            vision: caps?.includes("vision") ?? false,
            toolCalling: caps?.includes("tools") ?? false,
          }),
        };
      }),
    );
    return infos.filter((m): m is ModelInfo => m !== undefined);
  }

  private async show(model: string, signal?: AbortSignal): Promise<ShowResponse> {
    return (await readJson(await this.post("/api/show", { model }, signal, model), this.id, model)) as ShowResponse;
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    const started = performance.now();
    try {
      const version = (await readJson(await this.get("/api/version", signal), this.id)) as { version?: string };
      const versionText = version.version ? ` (version ${version.version})` : "";
      if (!this.defaultModel) {
        return {
          provider: this.id,
          status: "degraded",
          latencyMs: elapsed(started),
          message: `Ollama is reachable${versionText} but OLLAMA_MODEL is not set; requests must name a model.`,
          errorCode: "NOT_CONFIGURED",
        };
      }
      const tags = (await readJson(await this.get("/api/tags", signal), this.id)) as { models?: Array<{ name?: string }> };
      const installed = (tags.models ?? []).map((m) => m.name ?? "");
      const available = installed.some((n) => sameModel(n, this.defaultModel!));
      return {
        provider: this.id,
        status: available ? "ok" : "degraded",
        latencyMs: elapsed(started),
        message: available
          ? `Ollama is reachable${versionText} and "${this.defaultModel}" is installed.`
          : `Ollama is reachable${versionText} but "${this.defaultModel}" is not installed. Run \`ollama pull ${this.defaultModel}\`.`,
        ...(available ? {} : { errorCode: "MODEL_NOT_FOUND" }),
        defaultModel: this.defaultModel,
        defaultModelAvailable: available,
      };
    } catch (raw) {
      const error = this.normalize(raw);
      return { provider: this.id, status: "unavailable", latencyMs: elapsed(started), message: error.message, errorCode: error.code };
    }
  }

  private async httpError(response: Response, model?: string): Promise<ProviderError> {
    let message = "";
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string") message = body.error;
    } catch {
      // non-JSON error body
    }
    if (response.status === 404 && model && /not found/i.test(message)) {
      return modelNotFound(model, message);
    }
    return errorFromHttpStatus({ provider: this.id, label: "Ollama", status: response.status, model, upstreamMessage: message });
  }

  private upstreamError(message: string, model: string): ProviderError {
    if (/model .*not found/i.test(message)) return modelNotFound(model, message);
    return new ProviderError(this.id, "PROVIDER_ERROR", "Ollama reported an error while generating.", {
      model,
      retryable: false,
      diagnostics: { upstreamMessage: truncate(message) },
    });
  }

  normalize(error: unknown, model?: string): ProviderError {
    if (isProviderError(error)) return error;
    if (isForgeError(error)) return new ProviderError(this.id, error.code, error.message, { model, retryable: error.retryable });
    if (isAbortError(error)) return new ProviderError(this.id, "CANCELLED", "The request was cancelled.", { model, retryable: false });
    if (isNetworkError(error)) {
      return new ProviderError(
        this.id,
        "PROVIDER_UNAVAILABLE",
        "Ollama is not reachable at the configured OLLAMA_BASE_URL. Is `ollama serve` running?",
        { model, cause: error, diagnostics: { baseUrl: this.baseUrl } },
      );
    }
    return new ProviderError(this.id, "PROVIDER_ERROR", "Ollama returned an unexpected response.", {
      model,
      retryable: false,
      cause: error,
      diagnostics: { errorName: error instanceof Error ? error.name : typeof error },
    });
  }
}

function modelNotFound(model: string, upstream: string): ProviderError {
  return new ProviderError("ollama", "MODEL_NOT_FOUND", `Ollama model "${model}" is not installed. Run \`ollama pull ${model}\`.`, {
    model,
    retryable: false,
    diagnostics: { upstreamMessage: truncate(upstream) },
  });
}

/** "llama3.2" and "llama3.2:latest" name the same model. */
export function sameModel(a: string, b: string): boolean {
  const norm = (s: string) => (s.includes(":") ? s : `${s}:latest`);
  return norm(a) === norm(b);
}

function contextLength(info: Record<string, unknown> | undefined): number | undefined {
  if (!info) return undefined;
  for (const [key, value] of Object.entries(info)) {
    if (key.endsWith(".context_length") && typeof value === "number") return value;
  }
  return undefined;
}

async function readJson(response: Response, provider: string, model?: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ProviderError(provider, "PROVIDER_ERROR", "The provider returned malformed JSON.", { model, retryable: false, cause: error });
  }
}

/** Parse a newline-delimited JSON byte stream. */
export async function* ndjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield parseLine(line);
      }
    }
    const rest = (buffer + decoder.decode()).trim();
    if (rest) yield parseLine(rest);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new ProviderError("ollama", "PROVIDER_ERROR", "Ollama sent a malformed stream line.", { retryable: false, cause: error });
  }
}
