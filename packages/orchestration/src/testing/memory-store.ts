import { canTransition, type GenerationSessionState } from "@forge/shared";
import type { Blueprint, Plan, RequestAnalysis } from "@forge/validation";
import { CancellationRequestedError, LeaseLostError, StoreUnavailableError } from "../errors";
import { sanitizeEventData, boundMessage } from "../events";
import type {
  AgentExecutionRecord,
  EventPublisher,
  InterruptReason,
  OrchestrationEvent,
  PersistedRef,
  ProjectContext,
  SessionErrorInfo,
  SessionRecord,
  SessionRun,
  SessionStore,
} from "../ports";

export interface StoredEvent {
  sessionId: string;
  seq: number;
  type: string;
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown>;
}

interface MemorySession extends SessionRecord {
  error: SessionErrorInfo | null;
  analysis: RequestAnalysis | null;
  leaseToken: string | null;
}

let counter = 0;
const nextId = () => {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, "0")}`;
};

/**
 * In-memory implementation of the orchestration ports, with the same rules
 * as the Postgres store: validated transitions, a state-change event per
 * transition, lease fencing, cancel checks, gapless event sequence numbers,
 * and fault injection. For deterministic tests only.
 */
export class MemoryDatabase {
  readonly sessions = new Map<string, MemorySession>();
  readonly projects = new Map<string, ProjectContext>();
  readonly events: StoredEvent[] = [];
  readonly blueprints: { id: string; projectId: string; version: number; content: Blueprint }[] = [];
  readonly plans: { id: string; projectId: string; version: number; content: Plan }[] = [];
  /** projectId → blueprint id of its last READY session (projects.current_blueprint_id). */
  readonly currentBlueprintIds = new Map<string, string>();
  readonly executions: (AgentExecutionRecord & { sessionId: string })[] = [];
  /** Return an error to make the next matching store operation fail. */
  fault: ((operation: string) => Error | undefined) | undefined;

  addProject(context: ProjectContext = { name: "Test project", description: "" }): string {
    const id = nextId();
    this.projects.set(id, context);
    return id;
  }

  addSession(partial: Partial<SessionRecord> & { projectId: string }): string {
    const id = partial.id ?? nextId();
    this.sessions.set(id, {
      id,
      userId: "00000000-0000-4000-8000-00000000000a",
      prompt: "Build a task manager",
      state: "QUEUED",
      provider: "mock",
      model: "mock-model",
      reviewBlueprint: false,
      approvedAt: null,
      cancelRequested: false,
      blueprintId: null,
      planId: null,
      attempt: 1,
      maxAttempts: 3,
      ...partial,
      error: null,
      analysis: null,
      leaseToken: null,
    });
    this.append(id, { type: "request.received", message: "Request received and queued." });
    return id;
  }

  session(id: string): MemorySession {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`no session ${id}`);
    return s;
  }

  eventsFor(sessionId: string): StoredEvent[] {
    return this.events.filter((e) => e.sessionId === sessionId);
  }

  states(sessionId: string): string[] {
    return this.eventsFor(sessionId)
      .filter((e) => e.type === "state.changed")
      .map((e) => String(e.data.to));
  }

  append(sessionId: string, event: OrchestrationEvent): void {
    const seq = this.eventsFor(sessionId).length + 1;
    this.events.push({
      sessionId,
      seq,
      type: event.type,
      level: event.level ?? "info",
      message: boundMessage(event.message),
      data: sanitizeEventData(event.data),
    });
  }

  requestCancel(sessionId: string): void {
    const s = this.session(sessionId);
    if (["READY", "FAILED", "CANCELLED"].includes(s.state)) return;
    s.cancelRequested = true;
    this.append(sessionId, { type: "cancel.requested", level: "warn", message: "Cancellation requested." });
  }

  /** Claim: returns a fenced store/run for the session (like the worker's claim). */
  claim(sessionId: string, controller = new AbortController()): SessionRun & { abort(reason: InterruptReason): void; leaseToken: string } {
    const s = this.session(sessionId);
    s.leaseToken = nextId();
    s.attempt = s.attempt || 1;
    let reason: InterruptReason | undefined;
    const store = new MemorySessionStore(this, sessionId, s.leaseToken);
    const events: EventPublisher = { publish: async (e) => store.guard("publish", () => this.append(sessionId, e)) };
    return {
      session: { ...s },
      store,
      events,
      signal: controller.signal,
      interruptReason: () => reason,
      abort: (r) => {
        reason = r;
        controller.abort(new Error(r));
      },
      leaseToken: s.leaseToken,
    };
  }
}

export class MemorySessionStore implements SessionStore {
  constructor(
    private readonly db: MemoryDatabase,
    private readonly sessionId: string,
    private readonly leaseToken: string,
  ) {}

  async guard<T>(operation: string, fn: () => T): Promise<T> {
    const injected = this.db.fault?.(operation);
    if (injected) throw injected;
    const s = this.db.session(this.sessionId);
    if (s.leaseToken !== this.leaseToken) throw new LeaseLostError();
    return fn();
  }

  loadProject(): Promise<ProjectContext> {
    return this.guard("loadProject", () => {
      const projectId = this.db.session(this.sessionId).projectId;
      const current = this.db.blueprints.find((b) => b.id === this.db.currentBlueprintIds.get(projectId));
      return {
        ...this.db.projects.get(projectId)!,
        currentBlueprint: current ? { id: current.id, version: current.version, blueprint: structuredClone(current.content) } : null,
      };
    });
  }

  transition(to: GenerationSessionState, options: { error?: SessionErrorInfo; events?: OrchestrationEvent[] } = {}): Promise<void> {
    return this.guard(`transition:${to}`, () => this.apply(to, options));
  }

  private apply(to: GenerationSessionState, options: { error?: SessionErrorInfo; events?: OrchestrationEvent[] }): void {
    const s = this.db.session(this.sessionId);
    if (!canTransition(s.state, to)) throw new Error(`invalid transition ${s.state} -> ${to}`);
    if (s.cancelRequested && to !== "CANCELLED" && to !== "FAILED") throw new CancellationRequestedError();
    const from = s.state;
    s.state = to;
    if (options.error) s.error = options.error;
    this.db.append(this.sessionId, {
      type: "state.changed",
      level: to === "FAILED" ? "error" : to === "CANCELLED" ? "warn" : "info",
      message: `State ${from} → ${to}.`,
      data: { from, to },
    });
    for (const e of options.events ?? []) this.db.append(this.sessionId, e);
    if (["READY", "FAILED", "CANCELLED", "QUEUED", "WAITING_FOR_APPROVAL"].includes(to)) s.leaseToken = null;
  }

  isCancelRequested(): Promise<boolean> {
    return this.guard("isCancelRequested", () => this.db.session(this.sessionId).cancelRequested);
  }

  saveAnalysis(analysis: RequestAnalysis): Promise<void> {
    return this.guard("saveAnalysis", () => {
      this.db.session(this.sessionId).analysis = analysis;
    });
  }

  saveBlueprint(blueprint: Blueprint): Promise<PersistedRef> {
    return this.guard("saveBlueprint", () => {
      const s = this.db.session(this.sessionId);
      const version = this.db.blueprints.filter((b) => b.projectId === s.projectId).length + 1;
      const id = nextId();
      this.db.blueprints.push({ id, projectId: s.projectId, version, content: structuredClone(blueprint) });
      s.blueprintId = id;
      return { id, version };
    });
  }

  loadBlueprint(): Promise<(PersistedRef & { blueprint: Blueprint }) | null> {
    return this.guard("loadBlueprint", () => {
      const s = this.db.session(this.sessionId);
      const row = this.db.blueprints.find((b) => b.id === s.blueprintId);
      return row ? { id: row.id, version: row.version, blueprint: structuredClone(row.content) } : null;
    });
  }

  completeWithPlan(plan: Plan, events: OrchestrationEvent[]): Promise<PersistedRef> {
    return this.guard("completeWithPlan", () => {
      const s = this.db.session(this.sessionId);
      if (s.cancelRequested) throw new CancellationRequestedError();
      const version = this.db.plans.filter((p) => p.projectId === s.projectId).length + 1;
      const id = nextId();
      this.db.plans.push({ id, projectId: s.projectId, version, content: structuredClone(plan) });
      s.planId = id;
      this.apply("READY", { events });
      if (s.blueprintId) this.db.currentBlueprintIds.set(s.projectId, s.blueprintId);
      return { id, version };
    });
  }

  recordExecution(record: AgentExecutionRecord): Promise<void> {
    return this.guard("recordExecution", () => {
      this.db.executions.push({ ...record, sessionId: this.sessionId });
    });
  }
}

export { StoreUnavailableError };
