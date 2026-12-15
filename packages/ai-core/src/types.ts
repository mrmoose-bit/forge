import type { z } from "zod";

/**
 * Provider-independent AI contract.
 *
 * Nothing in this file knows about any vendor. Provider ids are open strings
 * so a new adapter can be added without editing this module.
 */
export type ProviderId = string;

export type MessageRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: MessageRole;
  content: string;
}

/** JSON Schema object (draft 2020-12 subset), as produced by `z.toJSONSchema`. */
export type JsonSchema = Record<string, unknown>;

export type ResponseFormat =
  | { type: "text" }
  /**
   * Ask for a JSON document. When `schema` is given, adapters whose models
   * support schema-constrained decoding pass it through; others rely on JSON
   * mode plus instructions. The caller still validates the result.
   */
  | { type: "json"; schema?: JsonSchema; name?: string };

export interface GenerateInput {
  /** Model id. Omit to use the provider's configured default model. */
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  responseFormat?: ResponseFormat;
  /** Cancels the request. Adapters must pass it to the network layer. */
  signal?: AbortSignal;
}

export type FinishReason = "stop" | "length" | "content_filter" | "other";

/** Token counts as reported by the provider; absent when not reported. */
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface GenerateResult {
  provider: ProviderId;
  model: string;
  text: string;
  finishReason: FinishReason;
  usage?: Usage;
}

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "done"; provider: ProviderId; model: string; finishReason: FinishReason; usage?: Usage };

export interface StructuredInput<S extends z.ZodType> extends Omit<GenerateInput, "responseFormat"> {
  schema: S;
  /** Short identifier for the schema, sent to providers that accept one. */
  schemaName?: string;
  /**
   * How many times to re-prompt the model with validation errors before
   * giving up with INVALID_MODEL_OUTPUT. Default 1, maximum 3.
   */
  maxCorrections?: number;
}

export interface StructuredResult<T> {
  provider: ProviderId;
  model: string;
  data: T;
  /** Number of model calls made, including corrections. */
  attempts: number;
  usage?: Usage;
}

/**
 * How an adapter obtains JSON:
 *  - "native-schema": the provider constrains decoding to the JSON Schema.
 *  - "json-mode": the provider guarantees syntactically valid JSON; the schema
 *    is conveyed in instructions.
 *  - "none": not supported.
 * In every mode FORGE validates the result with Zod before returning it.
 */
export type StructuredOutputSupport = "native-schema" | "json-mode" | "none";

/** What a FORGE adapter actually implements (not what the vendor offers). */
export interface ProviderFeatures {
  streaming: boolean;
  structuredOutput: StructuredOutputSupport;
  /** Not implemented by any adapter in Milestone 1. */
  toolCalling: boolean;
  /** Not implemented by any adapter in Milestone 1 (text-only messages). */
  vision: boolean;
}

/**
 * Effective capabilities of one model through FORGE: the adapter's features
 * intersected with what the provider reports for the model. Unknown limits
 * are left undefined rather than guessed.
 */
export interface ModelCapabilities extends ProviderFeatures {
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  capabilities: ModelCapabilities;
}

export type HealthStatus = "ok" | "degraded" | "unavailable";

export interface ProviderHealth {
  provider: ProviderId;
  status: HealthStatus;
  latencyMs: number;
  /** Human-readable explanation; never contains secrets. */
  message: string;
  /** Normalized error code when status is not "ok". */
  errorCode?: string;
  defaultModel?: string;
  defaultModelAvailable?: boolean;
}

export interface AIProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly features: ProviderFeatures;
  /** Model used when a request does not name one; undefined if none configured. */
  readonly defaultModel: string | undefined;

  generate(input: GenerateInput): Promise<GenerateResult>;
  stream(input: GenerateInput): AsyncIterable<StreamEvent>;
  generateStructured<S extends z.ZodType>(input: StructuredInput<S>): Promise<StructuredResult<z.output<S>>>;
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  checkHealth(signal?: AbortSignal): Promise<ProviderHealth>;
}
