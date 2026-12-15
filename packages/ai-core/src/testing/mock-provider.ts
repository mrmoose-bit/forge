import { BaseProvider } from "../base-provider";
import { ProviderError } from "../errors";
import type {
  FinishReason,
  GenerateInput,
  GenerateResult,
  ModelInfo,
  ProviderFeatures,
  ProviderHealth,
  StreamEvent,
  Usage,
} from "../types";

/**
 * Deterministic, scripted provider for automated tests. It is exported only
 * from `@forge/ai-core/testing` and is never registered by the production
 * provider factory.
 */
export type MockStep =
  | { kind: "text"; text: string; finishReason?: FinishReason; usage?: Usage }
  | { kind: "chunks"; chunks: string[]; failAfter?: number; error?: ProviderError; usage?: Usage }
  | { kind: "error"; error: ProviderError }
  /** Never resolves until the request's signal aborts (for timeout/cancel tests). */
  | { kind: "hang" };

export interface MockProviderOptions {
  id?: string;
  label?: string;
  defaultModel?: string;
  features?: Partial<ProviderFeatures>;
  models?: ModelInfo[];
  steps?: MockStep[];
}

export class MockProvider extends BaseProvider {
  readonly id: string;
  readonly label: string;
  readonly features: ProviderFeatures;
  readonly defaultModel: string | undefined;
  readonly calls: GenerateInput[] = [];
  private readonly steps: MockStep[];
  private readonly models: ModelInfo[];
  health: ProviderHealth | ProviderError | undefined;

  constructor(options: MockProviderOptions = {}) {
    super();
    this.id = options.id ?? "mock";
    this.label = options.label ?? "Mock";
    this.defaultModel = "defaultModel" in options ? options.defaultModel : "mock-model";
    this.features = { streaming: true, structuredOutput: "native-schema", toolCalling: false, vision: false, ...options.features };
    this.models = options.models ?? [];
    this.steps = [...(options.steps ?? [])];
  }

  push(...steps: MockStep[]): this {
    this.steps.push(...steps);
    return this;
  }

  private next(): MockStep {
    const step = this.steps.shift();
    if (!step) throw new Error("MockProvider: no scripted step left");
    return step;
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    this.calls.push(input);
    const model = this.resolveModel(input);
    const step = this.next();
    if (step.kind === "error") throw step.error;
    if (step.kind === "hang") return waitForAbort(input.signal);
    const text = step.kind === "text" ? step.text : step.chunks.join("");
    return {
      provider: this.id,
      model,
      text,
      finishReason: step.kind === "text" ? (step.finishReason ?? "stop") : "stop",
      ...(step.usage ? { usage: step.usage } : {}),
    };
  }

  async *stream(input: GenerateInput): AsyncGenerator<StreamEvent> {
    this.calls.push(input);
    const model = this.resolveModel(input);
    const step = this.next();
    if (step.kind === "error") throw step.error;
    if (step.kind === "hang") return await waitForAbort(input.signal);
    const chunks = step.kind === "text" ? [step.text] : step.chunks;
    for (let i = 0; i < chunks.length; i++) {
      if (step.kind === "chunks" && step.failAfter === i) {
        throw step.error ?? new ProviderError(this.id, "PROVIDER_UNAVAILABLE", "connection reset");
      }
      yield { type: "text", text: chunks[i]! };
    }
    yield { type: "done", provider: this.id, model, finishReason: "stop", ...(step.usage ? { usage: step.usage } : {}) };
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.models;
  }

  async checkHealth(): Promise<ProviderHealth> {
    if (this.health instanceof ProviderError) throw this.health;
    return this.health ?? { provider: this.id, status: "ok", latencyMs: 0, message: "Mock provider is healthy." };
  }
}

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return; // hangs forever; the reliability layer's race still fires
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
}
