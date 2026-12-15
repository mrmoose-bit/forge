import type { z } from "zod";
import { ForgeError } from "@forge/shared";
import { ProviderError, asProviderError } from "./errors";
import { callWithPolicy, streamWithPolicy, type CallPolicy } from "./reliability";
import type { ProviderRegistry } from "./registry";
import { resolveSelection, type ResolvedSelection, type SelectionDefaults, type SelectionRequest } from "./selection";
import { generateStructuredWith } from "./structured";
import type {
  AIProvider,
  GenerateInput,
  GenerateResult,
  ModelCapabilities,
  ModelInfo,
  ProviderHealth,
  ProviderId,
  StreamEvent,
  StructuredInput,
  StructuredResult,
  Usage,
} from "./types";

export type Operation = "generate" | "stream" | "structured" | "listModels" | "health";

/** Emitted once per logical call, for logs and usage tracking. Contains no prompt content. */
export interface CallRecord {
  provider: ProviderId;
  model?: string | undefined;
  operation: Operation;
  outcome: "ok" | "error";
  latencyMs: number;
  usage?: Usage | undefined;
  errorCode?: string | undefined;
  selectionSource?: ResolvedSelection["source"] | undefined;
}

export interface CapabilityRequirements {
  streaming?: boolean;
  structuredOutput?: boolean;
  /** Minimum context window in tokens. Unknown windows do not satisfy this. */
  minContextWindow?: number;
}

export interface AIServiceOptions {
  registry: ProviderRegistry;
  policy: CallPolicy;
  defaults?: Omit<SelectionDefaults, "userPreference">;
  onCall?: (record: CallRecord) => void;
  /** Model lists are cached this long (default 5 minutes). */
  modelCacheMs?: number;
  now?: () => number;
}

/** Per-request options accepted by AIService on top of the provider input. */
export interface Routed {
  /** Explicit provider/model choice for this request (binding). */
  selection?: SelectionRequest;
  /** The signed-in user's saved preference (binding when set). */
  userPreference?: SelectionDefaults["userPreference"];
  requirements?: CapabilityRequirements;
}

/**
 * The single entry point the rest of FORGE uses for AI calls. It resolves
 * provider + model, checks capabilities, and applies timeouts, cancellation
 * and bounded retries. Callers never import a vendor adapter.
 */
export class AIService {
  private readonly modelCache = new Map<ProviderId, { at: number; models: ModelInfo[] }>();

  constructor(private readonly options: AIServiceOptions) {}

  get registry(): ProviderRegistry {
    return this.options.registry;
  }

  select(selection?: SelectionRequest, userPreference?: SelectionDefaults["userPreference"]): ResolvedSelection {
    return resolveSelection(this.options.registry, selection, { ...this.options.defaults, userPreference });
  }

  async generate(input: GenerateInput & Routed): Promise<GenerateResult> {
    const { selection, userPreference, requirements, ...rest } = input;
    const chosen = this.select(selection, userPreference);
    const provider = this.options.registry.get(chosen.provider);
    return this.track("generate", chosen, async () => {
      await this.assertCapabilities(provider, chosen.model, requirements, rest.signal);
      return callWithPolicy(
        chosen.provider,
        (signal) => provider.generate({ ...rest, model: chosen.model, signal }),
        this.options.policy,
        rest.signal,
      );
    }, (r) => r.usage);
  }

  async *stream(input: GenerateInput & Routed): AsyncGenerator<StreamEvent> {
    const { selection, userPreference, requirements, ...rest } = input;
    const chosen = this.select(selection, userPreference);
    const provider = this.options.registry.get(chosen.provider);
    const started = this.now();
    let usage: Usage | undefined;
    try {
      await this.assertCapabilities(provider, chosen.model, { ...requirements, streaming: true }, rest.signal);
      for await (const event of streamWithPolicy(
        chosen.provider,
        (signal) => provider.stream({ ...rest, model: chosen.model, signal }),
        this.options.policy,
        rest.signal,
      )) {
        if (event.type === "done") usage = event.usage;
        yield event;
      }
      this.emit({ provider: chosen.provider, model: chosen.model, operation: "stream", outcome: "ok", latencyMs: this.now() - started, usage, selectionSource: chosen.source });
    } catch (error) {
      const normalized = asProviderError(chosen.provider, error);
      this.emit({ provider: chosen.provider, model: chosen.model, operation: "stream", outcome: "error", latencyMs: this.now() - started, errorCode: normalized.code, selectionSource: chosen.source });
      throw normalized;
    }
  }

  async generateStructured<S extends z.ZodType>(
    input: StructuredInput<S> & Routed,
  ): Promise<StructuredResult<z.output<S>>> {
    const { selection, userPreference, requirements, ...rest } = input;
    const chosen = this.select(selection, userPreference);
    const provider = this.options.registry.get(chosen.provider);
    return this.track("structured", chosen, async () => {
      await this.assertCapabilities(provider, chosen.model, { ...requirements, structuredOutput: true }, rest.signal);
      // Each model call (including corrections) gets its own deadline and retry budget.
      return generateStructuredWith(
        chosen.provider,
        provider.features,
        (call) => callWithPolicy(chosen.provider, (signal) => provider.generate({ ...call, signal }), this.options.policy, rest.signal),
        { ...rest, model: chosen.model },
      );
    }, (r) => r.usage);
  }

  async listModels(providerId: ProviderId, signal?: AbortSignal): Promise<ModelInfo[]> {
    const cached = this.modelCache.get(providerId);
    if (cached && this.now() - cached.at < (this.options.modelCacheMs ?? 300_000)) return cached.models;
    const provider = this.options.registry.get(providerId);
    const models = await this.track("listModels", { provider: providerId, model: undefined }, () =>
      callWithPolicy(providerId, (s) => provider.listModels(s), this.options.policy, signal),
    );
    this.modelCache.set(providerId, { at: this.now(), models });
    return models;
  }

  async describeModel(providerId: ProviderId, model: string, signal?: AbortSignal): Promise<ModelInfo | undefined> {
    return (await this.listModels(providerId, signal)).find((m) => m.id === model);
  }

  /** Never throws: an unhealthy provider is a result, not an exception. */
  async checkHealth(providerId: ProviderId, signal?: AbortSignal): Promise<ProviderHealth> {
    const provider = this.options.registry.get(providerId);
    const started = this.now();
    try {
      const health = await runHealth(provider, this.options.policy.timeoutMs, signal);
      this.emit({ provider: providerId, operation: "health", outcome: health.status === "ok" ? "ok" : "error", latencyMs: health.latencyMs, errorCode: health.errorCode });
      return health;
    } catch (error) {
      const normalized = asProviderError(providerId, error);
      const latencyMs = this.now() - started;
      this.emit({ provider: providerId, operation: "health", outcome: "error", latencyMs, errorCode: normalized.code });
      return { provider: providerId, status: "unavailable", latencyMs, message: normalized.message, errorCode: normalized.code };
    }
  }

  private async assertCapabilities(
    provider: AIProvider,
    model: string,
    requirements: CapabilityRequirements | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!requirements) return;
    const unsupported = (what: string) =>
      new ProviderError(provider.id, "UNSUPPORTED", `${provider.label} model "${model}" does not support ${what}.`, {
        model,
        retryable: false,
      });
    if (requirements.streaming && !provider.features.streaming) throw unsupported("streaming");
    if (requirements.structuredOutput && provider.features.structuredOutput === "none") throw unsupported("structured output");
    if (requirements.minContextWindow !== undefined) {
      const info = await this.describeModel(provider.id, model, signal);
      const window = info?.capabilities.contextWindow;
      if (window === undefined) throw unsupported(`a verifiable context window of ${requirements.minContextWindow} tokens (unknown)`);
      if (window < requirements.minContextWindow) {
        throw unsupported(`a context window of ${requirements.minContextWindow} tokens (has ${window})`);
      }
    }
  }

  private async track<T>(
    operation: Operation,
    chosen: { provider: ProviderId; model: string | undefined; source?: ResolvedSelection["source"] },
    fn: () => Promise<T>,
    usageOf?: (result: T) => Usage | undefined,
  ): Promise<T> {
    const started = this.now();
    try {
      const result = await fn();
      this.emit({ provider: chosen.provider, model: chosen.model, operation, outcome: "ok", latencyMs: this.now() - started, usage: usageOf?.(result), selectionSource: chosen.source });
      return result;
    } catch (error) {
      const normalized = error instanceof ForgeError ? error : asProviderError(chosen.provider, error);
      this.emit({ provider: chosen.provider, model: chosen.model, operation, outcome: "error", latencyMs: this.now() - started, errorCode: normalized.code, selectionSource: chosen.source });
      throw normalized;
    }
  }

  private emit(record: CallRecord): void {
    try {
      this.options.onCall?.(record);
    } catch {
      // Observability must never break a call.
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

async function runHealth(provider: AIProvider, timeoutMs: number, signal?: AbortSignal): Promise<ProviderHealth> {
  // Single attempt, no retries: health should report the current state.
  return callWithPolicy(provider.id, (s) => provider.checkHealth(s), { timeoutMs, maxRetries: 0 }, signal);
}

/** Intersect adapter features with model-reported facts. */
export function modelCapabilities(
  features: AIProvider["features"],
  facts: { contextWindow?: number | undefined; maxOutputTokens?: number | undefined; vision?: boolean; toolCalling?: boolean } = {},
): ModelCapabilities {
  const caps: ModelCapabilities = {
    streaming: features.streaming,
    structuredOutput: features.structuredOutput,
    toolCalling: features.toolCalling && (facts.toolCalling ?? false),
    vision: features.vision && (facts.vision ?? false),
  };
  if (facts.contextWindow !== undefined && facts.contextWindow > 0) caps.contextWindow = facts.contextWindow;
  if (facts.maxOutputTokens !== undefined && facts.maxOutputTokens > 0) caps.maxOutputTokens = facts.maxOutputTokens;
  return caps;
}
