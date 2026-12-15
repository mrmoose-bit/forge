import { BaseProvider, type GenerateInput, type GenerateResult, type ModelInfo, type ProviderHealth, type StreamEvent } from "@forge/ai-core";
import { sampleAnalysis, sampleBlueprintDraft, samplePlanDraft } from "@forge/validation/testing";

/**
 * Deterministic provider for TESTS ONLY (exported from
 * `@forge/orchestration/testing`; never registered by the production
 * factory). It answers each structured request by schema name with the
 * validation fixtures, so many concurrent sessions can share it.
 * `delayMs` simulates latency and honours the abort signal.
 */
export class FixtureProvider extends BaseProvider {
  readonly id: string;
  readonly label = "Fixture";
  readonly defaultModel = "fixture-model";
  readonly features = { streaming: false, structuredOutput: "native-schema" as const, toolCalling: false, vision: false };
  readonly calls: { schema: string | undefined; model: string }[] = [];

  constructor(
    private readonly options: { id?: string; delayMs?: number; hangOn?: string; failOn?: { schema: string; error: Error } } = {},
  ) {
    super();
    this.id = options.id ?? "fixture";
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    const format = input.responseFormat;
    const schema = format && format.type === "json" ? format.name : undefined;
    const model = this.resolveModel(input);
    this.calls.push({ schema, model });
    const failOn = this.options.failOn;
    if (failOn && failOn.schema === schema) throw failOn.error;
    const delay = this.options.hangOn === schema ? 3_600_000 : (this.options.delayMs ?? 0);
    if (delay > 0) await sleep(delay, input.signal);
    const body =
      schema === "request_analysis"
        ? sampleAnalysis()
        : schema === "architecture_blueprint"
          ? sampleBlueprintDraft()
          : schema === "implementation_plan"
            ? samplePlanDraft()
            : { unknown: schema };
    return { provider: this.id, model, text: JSON.stringify(body), finishReason: "stop", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } };
  }

  // eslint-disable-next-line require-yield
  async *stream(): AsyncGenerator<StreamEvent> {
    throw new Error("FixtureProvider does not stream.");
  }

  async listModels(): Promise<ModelInfo[]> {
    return [];
  }

  async checkHealth(): Promise<ProviderHealth> {
    return { provider: this.id, status: "ok", latencyMs: 0, message: "Fixture provider." };
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      },
      { once: true },
    );
  });
}
