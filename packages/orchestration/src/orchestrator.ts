import { ProviderError, type AIService, type StructuredResult, type Usage } from "@forge/ai-core";
import { ForgeError, type GenerationSessionState, type Logger } from "@forge/shared";
import {
  BlueprintValidationError,
  PlanValidationError,
  blueprintRefIds,
  buildPlan,
  createBlueprint,
  summarizeAnalysis,
  summarizeBlueprint,
  type Blueprint,
} from "@forge/validation";
import { CancellationRequestedError, InvalidSessionError, LeaseLostError, StoreUnavailableError } from "./errors";
import { boundMessage } from "./events";
import type {
  AgentExecutionRecord,
  AIBudget,
  OrchestrationEvent,
  PersistedRef,
  RunOutcome,
  SessionErrorInfo,
  SessionRun,
} from "./ports";
import { Architect, DEFAULT_ROLE_LIMITS, Planner, draftOf, type RoleLimits } from "./roles";

export interface OrchestratorOptions {
  ai: AIService;
  /** Shared per-user model-call budget. Optional (e.g. in unit tests). */
  budget?: AIBudget;
  limits?: Partial<RoleLimits>;
  /** Max attempts recorded on each planned task (retry metadata for later milestones). */
  taskMaxAttempts?: number;
  now?: () => Date;
  logger?: Logger;
}

/**
 * The orchestration engine for one generation session:
 *
 *   QUEUED → ANALYZING → ARCHITECTING → VALIDATING_BLUEPRINT
 *          → [WAITING_FOR_APPROVAL →] PLANNING → VALIDATING_PLAN → READY
 *
 * Every transition is persisted (and validated by the store and the
 * database) before the stage's work starts, so progress shown to the user is
 * always real. READY is only reached after the blueprint and the plan have
 * both passed validation, and is written atomically with the plan.
 *
 * Provider-independent: model calls go through `AIService` with the
 * session's binding provider/model selection.
 */
export class Orchestrator {
  private readonly architect: Architect;
  private readonly planner: Planner;

  constructor(private readonly options: OrchestratorOptions) {
    const limits = { ...DEFAULT_ROLE_LIMITS, ...options.limits };
    this.architect = new Architect(options.ai, limits);
    this.planner = new Planner(options.ai, limits);
  }

  async run(run: SessionRun): Promise<RunOutcome> {
    const { session, store, events } = run;
    let stage: GenerationSessionState = session.state;
    const transition = async (to: GenerationSessionState, evs?: OrchestrationEvent[]) => {
      checkpoint(run);
      await store.transition(to, evs ? { events: evs } : undefined);
      stage = to;
    };

    try {
      checkpoint(run);
      if (session.cancelRequested) throw new CancellationRequestedError();
      if (session.state !== "QUEUED" && session.state !== "WAITING_FOR_APPROVAL") {
        throw new InvalidSessionError(`A session in state ${session.state} cannot be run.`, "CONFLICT");
      }
      if (!session.provider || !session.model) {
        throw new InvalidSessionError("No AI provider and model were resolved for this session.", "NOT_CONFIGURED");
      }
      const call = { provider: session.provider, model: session.model, signal: run.signal };
      await events.publish({
        type: "session.claimed",
        message: `Worker started attempt ${session.attempt} of ${session.maxAttempts}.`,
        data: { attempt: session.attempt, maxAttempts: session.maxAttempts, provider: call.provider, model: call.model },
      });

      // ---- Blueprint: design it, or resume from the persisted one -------------
      let persisted = session.blueprintId ? await store.loadBlueprint() : null;
      if (session.state === "WAITING_FOR_APPROVAL" && !persisted) {
        throw new InvalidSessionError("The session is waiting for approval but has no blueprint.", "INTERNAL");
      }

      if (!persisted) {
        await transition("ANALYZING", [{ type: "analysis.started", message: "Analyzing requirements." }]);
        const project = await store.loadProject();
        const analysis = await this.invoke(run, "architect", "analysis", (a) => summarizeAnalysis(a), () =>
          this.architect.analyze(session.prompt, project, call),
        );
        await store.saveAnalysis(analysis.data);
        await events.publish({
          type: "analysis.completed",
          message: `Requirements analyzed: ${analysis.data.coreFeatures.length} core features, runtime "${analysis.data.runtime}".`,
          data: { ...summarizeAnalysis(analysis.data), ...callData(analysis) },
        });

        await transition("ARCHITECTING", [{ type: "architect.started", message: "Architect is designing the blueprint." }]);
        const draft = await this.invoke(run, "architect", "blueprint", (d) => summarizeBlueprint(d), () =>
          this.architect.design(session.prompt, project, analysis.data, call),
        );
        await events.publish({
          type: "blueprint.generated",
          message: `Blueprint generated${draft.attempts > 1 ? ` after ${draft.attempts} attempts` : ""}.`,
          data: callData(draft),
        });

        await transition("VALIDATING_BLUEPRINT");
        const blueprint = createBlueprint(draft.data, {
          originalRequest: session.prompt,
          generatedAt: this.now().toISOString(),
          generator: { provider: draft.provider, model: draft.model },
          sessionId: session.id,
        });
        const revision = project.currentBlueprint ? revisionDiff(project.currentBlueprint, blueprint) : undefined;
        await events.publish({
          type: "blueprint.validated",
          message: revision
            ? `Blueprint validation passed (schema and cross-references). Revision of v${revision.baseVersion}: ${revision.kept} ids kept, ${revision.added} added, ${revision.removedCount} removed.`
            : "Blueprint validation passed (schema and cross-references).",
          data: {
            ...summarizeBlueprint(blueprint),
            schemaVersion: blueprint.schemaVersion,
            notes: runtimeNotes(blueprint),
            ...(revision ? { revision } : {}),
          },
        });
        const ref = await store.saveBlueprint(blueprint);
        await events.publish({
          type: "blueprint.persisted",
          message: `Blueprint version ${ref.version} saved.`,
          data: { blueprintId: ref.id, version: ref.version },
        });
        persisted = { ...ref, blueprint };

        if (session.reviewBlueprint) {
          await transition("WAITING_FOR_APPROVAL", [
            { type: "approval.requested", message: "Blueprint ready for review. Approve it to start planning.", data: { blueprintVersion: ref.version } },
          ]);
          return { kind: "waiting-for-approval", blueprint: ref };
        }
      } else {
        await events.publish({
          type: "session.resumed",
          message: `Resuming from blueprint version ${persisted.version}.`,
          data: { blueprintId: persisted.id, version: persisted.version },
        });
        if (session.state === "QUEUED" && session.reviewBlueprint && !session.approvedAt) {
          await transition("WAITING_FOR_APPROVAL", [
            { type: "approval.requested", message: "Blueprint ready for review. Approve it to start planning.", data: { blueprintVersion: persisted.version } },
          ]);
          return { kind: "waiting-for-approval", blueprint: { id: persisted.id, version: persisted.version } };
        }
      }

      // ---- Plan -------------------------------------------------------------------
      const blueprint = persisted.blueprint;
      await transition("PLANNING", [{ type: "planner.started", message: "Planner is breaking the blueprint into tasks." }]);
      const draftPlan = await this.invoke(run, "planner", "plan", (p) => ({ tasks: p.tasks.length, risks: p.risks.length }), () =>
        this.planner.plan(draftOf(blueprint), call),
      );
      await events.publish({
        type: "plan.generated",
        message: `Plan generated with ${draftPlan.data.tasks.length} tasks${draftPlan.attempts > 1 ? ` after ${draftPlan.attempts} attempts` : ""}.`,
        data: { tasks: draftPlan.data.tasks.length, risks: draftPlan.data.risks.length, ...callData(draftPlan) },
      });

      await transition("VALIDATING_PLAN");
      const plan = buildPlan(
        draftPlan.data,
        {
          sessionId: session.id,
          blueprintId: persisted.id,
          blueprintVersion: persisted.version,
          generatedAt: this.now().toISOString(),
          generator: { provider: draftPlan.provider, model: draftPlan.model },
        },
        { blueprintRefs: blueprintRefIds(blueprint), maxAttempts: this.options.taskMaxAttempts ?? 3 },
      );
      await events.publish({
        type: "plan.validated",
        message: `Dependency validation passed: ${plan.tasks.length} tasks in ${plan.parallelGroups.length} ordered groups, no cycles.`,
        data: {
          tasks: plan.tasks.length,
          groups: plan.parallelGroups.length,
          maxParallel: Math.max(...plan.parallelGroups.map((g) => g.length)),
          checks: ["unique-ids", "dependencies-exist", "acyclic", "topological-order", "blueprint-references"],
        },
      });
      const planRef = await store.completeWithPlan(plan, [
        { type: "tasks.created", message: `${plan.tasks.length} tasks created.`, data: { tasks: plan.tasks.length } },
        {
          type: "session.ready",
          message: "Blueprint and implementation plan are ready.",
          data: { blueprintVersion: persisted.version, tasks: plan.tasks.length },
        },
      ]);
      stage = "READY";
      return { kind: "ready", blueprint: { id: persisted.id, version: persisted.version }, plan: planRef };
    } catch (error) {
      return this.handleError(run, error, stage);
    }
  }

  /** One role call: budget check, execution record, normalized errors. */
  private async invoke<T>(
    run: SessionRun,
    role: AgentExecutionRecord["role"],
    step: AgentExecutionRecord["step"],
    summarize: (data: T) => Record<string, unknown>,
    fn: () => Promise<StructuredResult<T>>,
  ): Promise<StructuredResult<T>> {
    const { session } = run;
    await this.options.budget?.consume(session.userId);
    const startedAt = this.now();
    const base = { role, step, provider: session.provider!, model: session.model!, startedAt: startedAt.toISOString() };
    try {
      const result = await fn();
      await run.store.recordExecution({
        ...base,
        provider: result.provider,
        model: result.model,
        status: "succeeded",
        attempts: result.attempts,
        usage: result.usage,
        latencyMs: this.now().getTime() - startedAt.getTime(),
        summary: summarize(result.data),
      });
      return result;
    } catch (error) {
      const code = error instanceof ForgeError ? error.code : "INTERNAL";
      const cancelled = code === "CANCELLED" || run.signal.aborted;
      const diagnostics = error instanceof ProviderError ? error.diagnostics : undefined;
      const attempts = typeof diagnostics?.attempts === "number" ? diagnostics.attempts : 1;
      try {
        await run.store.recordExecution({
          ...base,
          status: cancelled ? "cancelled" : "failed",
          attempts,
          latencyMs: this.now().getTime() - startedAt.getTime(),
          errorCode: code,
        });
      } catch (recordError) {
        // The primary error matters more; a lost lease will surface on the next write.
        this.options.logger?.warn("orchestrator.record_execution_failed", { sessionId: session.id, error: recordError });
      }
      throw error;
    }
  }

  private async handleError(run: SessionRun, error: unknown, stage: GenerationSessionState): Promise<RunOutcome> {
    const { session, store } = run;
    const reason = run.interruptReason();
    const log = this.options.logger?.child({ sessionId: session.id, stage });

    if (error instanceof LeaseLostError || reason === "lease-lost") {
      log?.warn("orchestrator.lease_lost");
      return { kind: "lease-lost" };
    }
    if (reason === "shutdown") return { kind: "interrupted", stage, reason: "shutdown" };
    if (error instanceof StoreUnavailableError) {
      log?.error("orchestrator.store_unavailable", { error });
      return { kind: "interrupted", stage, reason: "store-unavailable" };
    }

    try {
      const cancelled =
        reason === "cancel" ||
        error instanceof CancellationRequestedError ||
        (reason === undefined && error instanceof ForgeError && error.code === "CANCELLED" && (await store.isCancelRequested()));
      if (cancelled) {
        await store.transition("CANCELLED", {
          error: { code: "CANCELLED", message: "Cancelled by the user.", stage, retryable: false },
          events: [{ type: "session.cancelled", level: "warn", message: `Cancelled during ${stage}.`, data: { stage } }],
        });
        return { kind: "cancelled", stage };
      }

      const info = errorInfo(error, stage, reason);
      if (info.code === "INTERNAL") log?.error("orchestrator.internal_error", { error });
      else log?.warn("orchestrator.failed", { code: info.code });
      await store.transition("FAILED", {
        error: info,
        events: [
          {
            type: "session.failed",
            level: "error",
            message: boundMessage(`Generation failed during ${stage}: ${info.message}`),
            data: { code: info.code, stage, retryable: info.retryable, ...(info.details ?? {}) },
          },
        ],
      });
      return { kind: "failed", error: info };
    } catch (finalizeError) {
      if (finalizeError instanceof LeaseLostError) return { kind: "lease-lost" };
      // Could not persist the outcome (e.g. database down). The lease will
      // expire and recovery will requeue or fail the session (bounded).
      log?.error("orchestrator.finalize_failed", { error: finalizeError });
      return { kind: "interrupted", stage, reason: "store-unavailable" };
    }
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}

function checkpoint(run: SessionRun): void {
  if (run.signal.aborted) throw Object.assign(new Error("The run was interrupted."), { name: "AbortError" });
}

function callData(result: StructuredResult<unknown>): Record<string, unknown> {
  return { provider: result.provider, model: result.model, attempts: result.attempts, usage: usageData(result.usage) };
}

function usageData(usage: Usage | undefined): Record<string, number> | undefined {
  if (!usage) return undefined;
  const out: Record<string, number> = {};
  if (usage.inputTokens !== undefined) out.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) out.outputTokens = usage.outputTokens;
  if (usage.totalTokens !== undefined) out.totalTokens = usage.totalTokens;
  return out;
}

/** Honest notes about what later milestones will be able to build. */
function runtimeNotes(blueprint: Blueprint): string[] {
  const kinds = blueprint.runtime.kind === "hybrid" ? blueprint.runtime.parts.map((p) => p.kind) : [blueprint.runtime.kind];
  return kinds
    .filter((k) => k !== "web")
    .map((k) => `Runtime "${k}" is specified; code generation for it arrives in a later milestone.`);
}

const SAFE_DETAIL_KEYS = ["provider", "model", "attempts", "issues", "blockReason", "interrupted"] as const;

export function errorInfo(error: unknown, stage: GenerationSessionState, reason?: string): SessionErrorInfo {
  if (reason === "timeout") {
    return { code: "TIMEOUT", message: "The session exceeded its time limit.", stage, retryable: true };
  }
  if (error instanceof ForgeError) {
    const details: Record<string, unknown> = {};
    for (const key of SAFE_DETAIL_KEYS) {
      const value = error.details?.[key];
      if (value === undefined) continue;
      details[key] = key === "issues" && Array.isArray(value) ? value.slice(0, 20) : value;
    }
    return {
      code: error.code,
      message: error.message,
      stage,
      retryable: error.retryable,
      ...(Object.keys(details).length ? { details } : {}),
    };
  }
  if (error instanceof BlueprintValidationError || error instanceof PlanValidationError) {
    return {
      code: "INVALID_MODEL_OUTPUT",
      message: error.message,
      stage,
      retryable: false,
      details: { issues: error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })) },
    };
  }
  if (error instanceof InvalidSessionError) {
    return { code: error.code, message: error.message, stage, retryable: false };
  }
  return { code: "INTERNAL", message: "An internal error occurred.", stage, retryable: false };
}

export type { PersistedRef };

/**
 * How a revised blueprint relates to the version it was based on, by
 * blueprint ids. Informational: a revision may legitimately remove items, so
 * this is reported, not enforced.
 */
export function revisionDiff(base: { version: number; blueprint: Blueprint }, next: Blueprint) {
  const before = blueprintRefIds(base.blueprint);
  const after = blueprintRefIds(next);
  const removed = [...before].filter((id) => !after.has(id));
  const kept = before.size - removed.length;
  return {
    baseVersion: base.version,
    kept,
    added: [...after].filter((id) => !before.has(id)).length,
    removedCount: removed.length,
    removed: removed.slice(0, 20),
    keptRatio: before.size ? Math.round((kept / before.size) * 1000) / 1000 : 1,
  };
}
