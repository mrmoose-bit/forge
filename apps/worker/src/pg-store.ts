import type { Usage } from "@forge/ai-core";
import {
  CancellationRequestedError,
  LeaseLostError,
  boundMessage,
  sanitizeEventData,
  type AgentExecutionRecord,
  type EventPublisher,
  type OrchestrationEvent,
  type PersistedRef,
  type ProjectContext,
  type SessionErrorInfo,
  type SessionStore,
} from "@forge/orchestration";
import { ForgeError, canTransition, isSessionState, type GenerationSessionState } from "@forge/shared";
import { parseBlueprint, type Blueprint, type Plan, type RequestAnalysis } from "@forge/validation";
import { query, withTransaction, type Pool, type PoolClient } from "./db";

/**
 * Postgres implementation of the orchestration ports for one claimed
 * session. Every statement is fenced by `lease_token`: if another worker has
 * reclaimed the session, the statement matches no row and `LeaseLostError`
 * is thrown — this worker can never overwrite the new owner's work.
 */
export class PgSessionStore implements SessionStore {
  constructor(
    private readonly pool: Pool,
    private readonly sessionId: string,
    private readonly projectId: string,
    private readonly leaseToken: string,
  ) {}

  async loadProject(): Promise<ProjectContext> {
    const { rows } = await query<{
      name: string;
      description: string;
      blueprint_id: string | null;
      blueprint_version: number | null;
      blueprint_content: unknown;
    }>(
      this.pool,
      `select p.name, p.description, b.id as blueprint_id, b.version as blueprint_version, b.content as blueprint_content
         from public.projects p
         join public.generation_sessions s on s.project_id = p.id
         left join public.blueprints b on b.id = p.current_blueprint_id and b.project_id = p.id
        where s.id = $1 and s.lease_token = $2`,
      [this.sessionId, this.leaseToken],
    );
    const row = rows[0];
    if (!row) throw new LeaseLostError();
    let currentBlueprint: ProjectContext["currentBlueprint"] = null;
    if (row.blueprint_id && row.blueprint_version !== null) {
      // The base of a revision is re-validated like any stored blueprint. A
      // stored blueprint that no longer validates is a data problem, reported
      // as such rather than silently designing from scratch.
      try {
        currentBlueprint = { id: row.blueprint_id, version: row.blueprint_version, blueprint: parseBlueprint(row.blueprint_content) };
      } catch (error) {
        throw new ForgeError("INTERNAL", `The project's current blueprint (v${row.blueprint_version}) failed validation and cannot be revised.`, {
          cause: error,
        });
      }
    }
    return { name: row.name, description: row.description, currentBlueprint };
  }

  async transition(
    to: GenerationSessionState,
    options: { error?: SessionErrorInfo; events?: OrchestrationEvent[] } = {},
  ): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      const current = await this.lock(client);
      if (current.cancelRequested && to !== "CANCELLED" && to !== "FAILED") throw new CancellationRequestedError();
      if (!canTransition(current.state, to)) {
        throw new Error(`Invalid session transition ${current.state} → ${to}.`);
      }
      await query(
        client,
        `update public.generation_sessions
            set state = $2, error = coalesce($3::jsonb, error)
          where id = $1`,
        [this.sessionId, to, options.error ? JSON.stringify(options.error) : null],
      );
      for (const event of options.events ?? []) await appendEvent(client, this.sessionId, event);
    });
  }

  async isCancelRequested(): Promise<boolean> {
    const { rows } = await query<{ cancel_requested: boolean }>(
      this.pool,
      "select cancel_requested from public.generation_sessions where id = $1 and lease_token = $2",
      [this.sessionId, this.leaseToken],
    );
    if (!rows[0]) throw new LeaseLostError();
    return rows[0].cancel_requested;
  }

  async saveAnalysis(analysis: RequestAnalysis): Promise<void> {
    const { rowCount } = await query(
      this.pool,
      "update public.generation_sessions set analysis = $3 where id = $1 and lease_token = $2",
      [this.sessionId, this.leaseToken, JSON.stringify(analysis)],
    );
    if (!rowCount) throw new LeaseLostError();
  }

  async saveBlueprint(blueprint: Blueprint): Promise<PersistedRef> {
    return withTransaction(this.pool, async (client) => {
      await this.lock(client);
      // Serialize version allocation per project.
      const project = await query<{ current_blueprint_id: string | null }>(
        client,
        "select current_blueprint_id from public.projects where id = $1 for update",
        [this.projectId],
      );
      const { rows } = await query<{ id: string; version: number }>(
        client,
        `insert into public.blueprints (project_id, version, schema_version, parent_id, content, change_summary)
         select $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5
           from public.blueprints where project_id = $1
         returning id, version`,
        [
          this.projectId,
          blueprint.schemaVersion,
          project.rows[0]?.current_blueprint_id ?? null,
          JSON.stringify(blueprint),
          `Generated by session ${this.sessionId}`,
        ],
      );
      const ref = rows[0]!;
      await query(client, "update public.generation_sessions set blueprint_id = $2 where id = $1", [this.sessionId, ref.id]);
      return ref;
    });
  }

  async loadBlueprint(): Promise<(PersistedRef & { blueprint: Blueprint }) | null> {
    const { rows } = await query<{ held: boolean; id: string | null; version: number | null; content: unknown }>(
      this.pool,
      `select s.lease_token = $2 as held, b.id, b.version, b.content
         from public.generation_sessions s
         left join public.blueprints b on b.id = s.blueprint_id
        where s.id = $1`,
      [this.sessionId, this.leaseToken],
    );
    const row = rows[0];
    if (!row?.held) throw new LeaseLostError();
    if (!row.id || row.version === null) return null;
    // Re-validated on every read: stored data is not trusted blindly.
    return { id: row.id, version: row.version, blueprint: parseBlueprint(row.content) };
  }

  async completeWithPlan(plan: Plan, events: OrchestrationEvent[]): Promise<PersistedRef> {
    return withTransaction(this.pool, async (client) => {
      const current = await this.lock(client);
      if (current.cancelRequested) throw new CancellationRequestedError();
      if (current.state !== "VALIDATING_PLAN" || !current.blueprintId) {
        throw new Error(`Cannot complete a session in state ${current.state}.`);
      }
      await query(client, "select 1 from public.projects where id = $1 for update", [this.projectId]);
      const { rows } = await query<{ id: string; version: number }>(
        client,
        `insert into public.implementation_plans (project_id, session_id, blueprint_id, version, schema_version, content)
         select $1, $2, $3, coalesce(max(version), 0) + 1, $4, $5
           from public.implementation_plans where project_id = $1
         returning id, version`,
        [this.projectId, this.sessionId, current.blueprintId, plan.schemaVersion, JSON.stringify(plan)],
      );
      const ref = rows[0]!;
      await query(
        client,
        `insert into public.generation_tasks
           (session_id, project_id, plan_id, key, title, description, status, depends_on, order_index,
            attempts, max_attempts, task_type, complexity, expected_outputs, acceptance_criteria, blueprint_refs, parallel_group)
         select $1, $2, $3, t.id, t.title, t.description, t.status, t."dependsOn", t."order",
                t.attempts, t."maxAttempts", t.type, t.complexity, t."expectedOutputs", t."acceptanceCriteria",
                t."blueprintRefs", t."group"
           from jsonb_to_recordset($4::jsonb) as t(
             id text, title text, description text, status text, "dependsOn" text[], "order" int, attempts int,
             "maxAttempts" int, type text, complexity text, "expectedOutputs" jsonb, "acceptanceCriteria" jsonb,
             "blueprintRefs" text[], "group" int)`,
        [this.sessionId, this.projectId, ref.id, JSON.stringify(plan.tasks)],
      );
      await query(client, "update public.generation_sessions set plan_id = $2, state = 'READY' where id = $1", [
        this.sessionId,
        ref.id,
      ]);
      await query(
        client,
        `update public.projects p
            set current_blueprint_id = b.id,
                project_type = b.content->'runtime'->>'kind'
           from public.blueprints b
          where p.id = $1 and b.id = $2`,
        [this.projectId, current.blueprintId],
      );
      for (const event of events) {
        await appendEvent(client, this.sessionId, {
          ...event,
          data: { ...event.data, ...(event.type === "tasks.created" ? { planId: ref.id, planVersion: ref.version } : {}) },
        });
      }
      return ref;
    });
  }

  async recordExecution(record: AgentExecutionRecord): Promise<void> {
    const usage: Usage = record.usage ?? {};
    const { rowCount } = await query(
      this.pool,
      `insert into public.agent_executions
         (session_id, project_id, role, provider, model, attempt, status, input_tokens, output_tokens,
          latency_ms, summary, error, started_at, finished_at)
       select s.id, s.project_id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now()
         from public.generation_sessions s
        where s.id = $1 and s.lease_token = $2`,
      [
        this.sessionId,
        this.leaseToken,
        record.role,
        record.provider,
        record.model,
        Math.max(1, record.attempts),
        record.status,
        usage.inputTokens ?? null,
        usage.outputTokens ?? null,
        Math.max(0, Math.round(record.latencyMs)),
        JSON.stringify(sanitizeEventData({ step: record.step, ...record.summary })),
        record.errorCode ? JSON.stringify({ code: record.errorCode }) : null,
        record.startedAt,
      ],
    );
    if (!rowCount) throw new LeaseLostError();
  }

  /** Lock the session row if (and only if) this worker still holds it. */
  private async lock(client: PoolClient) {
    const { rows } = await query<{ state: string; cancel_requested: boolean; blueprint_id: string | null }>(
      client,
      "select state, cancel_requested, blueprint_id from public.generation_sessions where id = $1 and lease_token = $2 for update",
      [this.sessionId, this.leaseToken],
    );
    const row = rows[0];
    if (!row) throw new LeaseLostError();
    if (!isSessionState(row.state)) throw new Error(`Unknown session state ${row.state}.`);
    return { state: row.state, cancelRequested: row.cancel_requested, blueprintId: row.blueprint_id };
  }
}

export class PgEventPublisher implements EventPublisher {
  constructor(
    private readonly pool: Pool,
    private readonly sessionId: string,
    private readonly leaseToken: string,
  ) {}

  async publish(event: OrchestrationEvent): Promise<void> {
    const { rowCount } = await query(
      this.pool,
      `select public.append_generation_event(s.id, $3, $4, $5, $6::jsonb)
         from public.generation_sessions s
        where s.id = $1 and s.lease_token = $2`,
      [this.sessionId, this.leaseToken, ...eventArgs(event)],
    );
    if (!rowCount) throw new LeaseLostError();
  }
}

export async function appendEvent(client: PoolClient | Pool, sessionId: string, event: OrchestrationEvent): Promise<void> {
  await query(client, "select public.append_generation_event($1, $2, $3, $4, $5::jsonb)", [sessionId, ...eventArgs(event)]);
}

function eventArgs(event: OrchestrationEvent): [string, string, string, string] {
  return [event.type, event.level ?? "info", boundMessage(event.message), JSON.stringify(sanitizeEventData(event.data))];
}
