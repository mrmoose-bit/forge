import type { z } from "zod";
import { ProviderError } from "./errors";
import { generateStructuredWith } from "./structured";
import type {
  AIProvider,
  GenerateInput,
  GenerateResult,
  ModelInfo,
  ProviderFeatures,
  ProviderHealth,
  ProviderId,
  StreamEvent,
  StructuredInput,
  StructuredResult,
} from "./types";

/**
 * Convenience base for adapters: supplies `generateStructured` on top of the
 * adapter's single-attempt `generate`, and model resolution. Adapters may
 * implement AIProvider directly instead; nothing depends on this class.
 */
export abstract class BaseProvider implements AIProvider {
  abstract readonly id: ProviderId;
  abstract readonly label: string;
  abstract readonly features: ProviderFeatures;
  abstract readonly defaultModel: string | undefined;

  abstract generate(input: GenerateInput): Promise<GenerateResult>;
  abstract stream(input: GenerateInput): AsyncIterable<StreamEvent>;
  abstract listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  abstract checkHealth(signal?: AbortSignal): Promise<ProviderHealth>;

  generateStructured<S extends z.ZodType>(input: StructuredInput<S>): Promise<StructuredResult<z.output<S>>> {
    return generateStructuredWith(this.id, this.features, (call) => this.generate(call), input);
  }

  protected resolveModel(input: { model?: string | undefined }): string {
    const model = input.model ?? this.defaultModel;
    if (!model) {
      throw new ProviderError(this.id, "NOT_CONFIGURED", `No ${this.label} model is selected or configured.`, {
        retryable: false,
      });
    }
    return model;
  }
}
