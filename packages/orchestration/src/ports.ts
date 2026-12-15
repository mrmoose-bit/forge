import type { Usage } from "@forge/ai-core";
import type { GenerationSessionState } from "@forge/shared";
import type { Blueprint, Plan, RequestAnalysis } from "@forge/validation";
import type { EventType } from "./events";

/**
 * Interfaces between the orchestrator and the outside world. The orchestrator
 * depends only on these (plus `AIService`), never on Postgres, Next.js or a
 * vendor SDK, so it is deterministic under test and portable.
 */

export interface SessionRecord {
  id: string;
  projectId: string;
  userId: string;
  prompt: string;
  state: GenerationSessionState;
  /** Concrete provider/model resolved when the session was created (binding). */
  provider: string | null;
  model: string | null;
  reviewBlueprint: boolean;
  approvedAt: string | null;
  cancelRequested: boolean;
  blueprintId: string | null;
  planId: string | null;
  /** 1-based count of claims of this session (bounded by maxAttempts). */
  attempt: number;
  maxAttempts: number;
}

export interface ProjectContext {
  name: string;
  description: string;
  /**
   * The project's current blueprint (from its last READY session), already
   * re-validated. When present, a new request is designed as a revision of it.
   */
  currentBlueprint?: { id: string; version: number; blueprint: Blueprint } | null;
}

export interface OrchestrationEvent {
  type: EventType;
  level?: "info" | "warn" | "error";
  message: string;
  data?: Record<string, unknown>;
}

export interface SessionErrorInfo {
  code: string;
  message: string;
  stage: GenerationSessionState;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface PersistedRef {
  id: string;
  version: number;
}

export interface AgentExecutionRecord {
  role: "architect" | "planner";
  step: "analysis" | "blueprint" | "plan";
  provider: string;
  model: string;
  status: "succeeded" | "failed" | "cancelled";
  attempts: number;
  usage?: Usage | undefined;
  latencyMs: number;
  startedAt: string;
  errorCode?: string | undefined;
  summary?: Record<string, unknown>;
}

/**
 * Persistence for ONE claimed session. Every write is fenced by the worker's
 * lease: implementations throw `LeaseLostError` when this worker no longer
 * holds the session, and `StoreUnavailableError` for infrastructure failures
 * (the session is then requeued, not failed).
 */
export interface SessionStore {
  loadProject(): Promise<ProjectContext>;
  /**
   * Validated state transition, persisted together with `events`. Unless the
   * target is FAILED or CANCELLED, throws `CancellationRequestedError` if the
   * user asked to cancel — so no new stage starts after a cancel request.
   */
  transition(to: GenerationSessionState, options?: { error?: SessionErrorInfo; events?: OrchestrationEvent[] }): Promise<void>;
  isCancelRequested(): Promise<boolean>;
  saveAnalysis(analysis: RequestAnalysis): Promise<void>;
  /** Persist a new blueprint version for the project and link it to the session. */
  saveBlueprint(blueprint: Blueprint): Promise<PersistedRef>;
  loadBlueprint(): Promise<(PersistedRef & { blueprint: Blueprint }) | null>;
  /**
   * Atomically: persist the plan version and its tasks, link it, make the
   * blueprint current for the project, and transition VALIDATING_PLAN → READY.
   * Refuses (CancellationRequestedError) if cancellation was requested.
   */
  completeWithPlan(plan: Plan, events: OrchestrationEvent[]): Promise<PersistedRef>;
  recordExecution(record: AgentExecutionRecord): Promise<void>;
}

export interface EventPublisher {
  publish(event: OrchestrationEvent): Promise<void>;
}

/** Shared per-user budget for model calls (across all workers). */
export interface AIBudget {
  /** Throws a RATE_LIMITED ForgeError when the user's budget is exhausted. */
  consume(userId: string): Promise<void>;
}

/** Why the worker aborted a run (set before the signal fires). */
export type InterruptReason = "cancel" | "lease-lost" | "shutdown" | "timeout";

export interface SessionRun {
  session: SessionRecord;
  store: SessionStore;
  events: EventPublisher;
  /** Aborted on cancellation, lease loss, shutdown or session timeout. */
  signal: AbortSignal;
  interruptReason(): InterruptReason | undefined;
}

export type RunOutcome =
  | { kind: "ready"; blueprint: PersistedRef; plan: PersistedRef }
  | { kind: "waiting-for-approval"; blueprint: PersistedRef }
  | { kind: "failed"; error: SessionErrorInfo }
  | { kind: "cancelled"; stage: GenerationSessionState }
  /** Shutdown or infrastructure failure: the worker should requeue (bounded). */
  | { kind: "interrupted"; stage: GenerationSessionState; reason: string }
  /** Another worker owns the session now: write nothing. */
  | { kind: "lease-lost" };
