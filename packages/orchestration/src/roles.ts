import type { AIService, StructuredResult } from "@forge/ai-core";
import type { z } from "zod";
import {
  blueprintDraftSchema,
  blueprintRefIds,
  createPlanDraftSchema,
  requestAnalysisSchema,
  type BlueprintDraft,
  type PlanDraft,
  type RequestAnalysis,
} from "@forge/validation";
import { analysisMessages, blueprintMessages, planMessages } from "./prompts";
import type { ProjectContext } from "./ports";

export interface RoleLimits {
  /** Re-prompts with validation errors per structured call (bounded by ai-core at 3). */
  maxCorrections: number;
  temperature: number;
  analysisMaxOutputTokens: number;
  blueprintMaxOutputTokens: number;
  planMaxOutputTokens: number;
}

export const DEFAULT_ROLE_LIMITS: RoleLimits = {
  maxCorrections: 2,
  temperature: 0.2,
  analysisMaxOutputTokens: 4096,
  blueprintMaxOutputTokens: 16384,
  planMaxOutputTokens: 12288,
};

export interface RoleCall {
  provider: string;
  model: string;
  signal: AbortSignal;
}

export type RoleResult<T> = StructuredResult<T>;

/**
 * Architect: understands the request (analysis) and designs the blueprint.
 * Produces validated data only — never code.
 */
export class Architect {
  constructor(
    private readonly ai: AIService,
    private readonly limits: RoleLimits = DEFAULT_ROLE_LIMITS,
  ) {}

  analyze(prompt: string, project: ProjectContext, call: RoleCall): Promise<RoleResult<RequestAnalysis>> {
    return this.structured(requestAnalysisSchema, "request_analysis", analysisMessages(prompt, project), this.limits.analysisMaxOutputTokens, call);
  }

  design(prompt: string, project: ProjectContext, analysis: RequestAnalysis, call: RoleCall): Promise<RoleResult<BlueprintDraft>> {
    return this.structured(
      blueprintDraftSchema,
      "architecture_blueprint",
      blueprintMessages(prompt, project, analysis),
      this.limits.blueprintMaxOutputTokens,
      call,
    );
  }

  private structured<S extends z.ZodType>(
    schema: S,
    schemaName: string,
    messages: ReturnType<typeof analysisMessages>,
    maxOutputTokens: number,
    call: RoleCall,
  ): Promise<RoleResult<z.output<S>>> {
    return this.ai.generateStructured({
      schema,
      schemaName,
      messages,
      maxOutputTokens,
      temperature: this.limits.temperature,
      maxCorrections: this.limits.maxCorrections,
      // Binding selection: the session's provider/model, never silently replaced.
      selection: { provider: call.provider, model: call.model },
      signal: call.signal,
    });
  }
}

/**
 * Planner: turns a validated blueprint into a dependency-aware task graph.
 * The schema it must satisfy is bound to the blueprint, so tasks can only
 * reference blueprint ids that exist, and cycles/missing dependencies are
 * reported back to the model as correctable validation errors.
 */
export class Planner {
  constructor(
    private readonly ai: AIService,
    private readonly limits: RoleLimits = DEFAULT_ROLE_LIMITS,
  ) {}

  plan(blueprint: BlueprintDraft, call: RoleCall): Promise<RoleResult<PlanDraft>> {
    return this.ai.generateStructured({
      schema: createPlanDraftSchema({ blueprintRefs: blueprintRefIds(blueprint) }),
      schemaName: "implementation_plan",
      messages: planMessages(blueprint),
      maxOutputTokens: this.limits.planMaxOutputTokens,
      temperature: this.limits.temperature,
      maxCorrections: this.limits.maxCorrections,
      selection: { provider: call.provider, model: call.model },
      signal: call.signal,
    });
  }
}

/** Strip the system-authored parts of a blueprint before showing it to the Planner. */
export function draftOf(blueprint: BlueprintDraft & { schemaVersion?: number; metadata?: unknown }): BlueprintDraft {
  const { identity, runtime, architecture, functional, analysis } = blueprint;
  return { identity, runtime, architecture, interface: blueprint.interface, functional, analysis };
}
