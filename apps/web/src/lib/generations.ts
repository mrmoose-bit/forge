import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { ForgeError, isSessionState, isUuid, sessionStatus } from "@forge/shared";
import { BlueprintValidationError, PlanValidationError, parseBlueprint, parsePlan } from "@forge/validation";
import { aiService } from "./ai";
import type { CurrentUser } from "./auth";
import { getPreference } from "./preferences";
import { projectRepository } from "./projects";
import { createSupabaseServerClient } from "./supabase/server";
import type { BlueprintView, GenerationEventView, GenerationSessionView, PlanView, TaskView } from "./generation-types";

export const startGenerationSchema = z
  .object({
    prompt: z.string().trim().min(10, "Describe what to build in at least 10 characters.").max(20_000),
    provider: z.string().trim().min(1).max(32).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    reviewBlueprint: z.boolean().optional().default(false),
  })
  .strict()
  .refine((v) => v.model === undefined || v.provider !== undefined, {
    message: "A model can only be chosen together with a provider.",
    path: ["model"],
  });

const SESSION_COLUMNS =
  "id, project_id, prompt, state, provider, model, selection_source, review_blueprint, approved_at, cancel_requested, cancel_requested_at, error, attempt_count, max_attempts, blueprint_id, plan_id, last_event_seq, created_at, started_at, finished_at, updated_at";

interface SessionRow {
  id: string;
  project_id: string;
  prompt: string;
  state: string;
  provider: string | null;
  model: string | null;
  selection_source: string | null;
  review_blueprint: boolean;
  approved_at: string | null;
  cancel_requested: boolean;
  cancel_requested_at: string | null;
  error: GenerationSessionView["error"];
  attempt_count: number;
  max_attempts: number;
  blueprint_id: string | null;
  plan_id: string | null;
  last_event_seq: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

function toView(row: SessionRow): GenerationSessionView {
  if (!isSessionState(row.state)) throw new ForgeError("INTERNAL", "Unexpected session state.");
  return {
    id: row.id,
    projectId: row.project_id,
    prompt: row.prompt,
    state: row.state,
    status: sessionStatus(row.state),
    provider: row.provider,
    model: row.model,
    selectionSource: row.selection_source,
    reviewBlueprint: row.review_blueprint,
    approvedAt: row.approved_at,
    cancelRequested: row.cancel_requested,
    cancelRequestedAt: row.cancel_requested_at,
    error: row.error,
    attempt: row.attempt_count,
    maxAttempts: row.max_attempts,
    blueprintId: row.blueprint_id,
    planId: row.plan_id,
    lastEventSeq: row.last_event_seq,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

const dbError = (what: string, cause: unknown) => new ForgeError("INTERNAL", `Failed to ${what}.`, { cause });

/**
 * Generation sessions for the signed-in user. Every query runs with the
 * user's RLS-scoped client AND filters by the user explicitly (defense in
 * depth, ADR-005); missing and foreign ids are indistinguishable (404).
 */
export class GenerationService {
  constructor(
    private readonly supabase: SupabaseClient,
    private readonly user: CurrentUser,
  ) {}

  static async forUser(user: CurrentUser): Promise<GenerationService> {
    return new GenerationService(await createSupabaseServerClient(), user);
  }

  async start(projectId: string, input: unknown): Promise<GenerationSessionView> {
    const parsed = startGenerationSchema.parse(input);
    const project = await (await projectRepository()).get(this.user.id, projectId);
    if (!project) throw new ForgeError("NOT_FOUND", "Project not found.");

    // Resolve provider/model now, so the session records a concrete, binding
    // choice and configuration problems are reported immediately.
    const preference = await getPreference(this.user.id);
    const selection = aiService().select(
      parsed.provider ? { provider: parsed.provider, model: parsed.model } : undefined,
      preference.provider ? { provider: preference.provider, model: preference.model ?? undefined } : undefined,
    );

    const { data, error } = await this.supabase
      .from("generation_sessions")
      .insert({
        project_id: project.id,
        prompt: parsed.prompt,
        provider: selection.provider,
        model: selection.model,
        selection_source: selection.source,
        review_blueprint: parsed.reviewBlueprint,
      })
      .select(SESSION_COLUMNS)
      .single();
    if (error) {
      if (error.code === "23505") {
        throw new ForgeError("CONFLICT", "A generation is already in progress for this project. Wait for it to finish or cancel it.");
      }
      throw dbError("start the generation", error);
    }
    return toView(data as SessionRow);
  }

  async list(projectId: string, limit = 20): Promise<GenerationSessionView[]> {
    if (!isUuid(projectId)) throw new ForgeError("NOT_FOUND", "Project not found.");
    const project = await (await projectRepository()).get(this.user.id, projectId);
    if (!project) throw new ForgeError("NOT_FOUND", "Project not found.");
    const { data, error } = await this.supabase
      .from("generation_sessions")
      .select(SESSION_COLUMNS)
      .eq("project_id", projectId)
      .eq("created_by", this.user.id)
      .order("created_at", { ascending: false })
      .limit(Math.min(Math.max(limit, 1), 50));
    if (error) throw dbError("list generations", error);
    return ((data ?? []) as SessionRow[]).map(toView);
  }

  async latest(projectId: string): Promise<GenerationSessionView | null> {
    return (await this.list(projectId, 1))[0] ?? null;
  }

  async get(sessionId: string): Promise<GenerationSessionView> {
    if (!isUuid(sessionId)) throw new ForgeError("NOT_FOUND", "Generation not found.");
    const { data, error } = await this.supabase
      .from("generation_sessions")
      .select(SESSION_COLUMNS)
      .eq("id", sessionId)
      .eq("created_by", this.user.id)
      .maybeSingle();
    if (error) throw dbError("load the generation", error);
    if (!data) throw new ForgeError("NOT_FOUND", "Generation not found.");
    return toView(data as SessionRow);
  }

  async blueprint(sessionId: string): Promise<BlueprintView> {
    const session = await this.get(sessionId);
    if (!session.blueprintId) throw new ForgeError("NOT_FOUND", "This generation has no blueprint yet.");
    const { data, error } = await this.supabase
      .from("blueprints")
      .select("id, version, schema_version, content, created_at")
      .eq("id", session.blueprintId)
      .eq("project_id", session.projectId)
      .maybeSingle();
    if (error) throw dbError("load the blueprint", error);
    if (!data) throw new ForgeError("NOT_FOUND", "Blueprint not found.");
    try {
      // Validated on read too: stored content is never trusted blindly.
      return { id: data.id, version: data.version, schemaVersion: data.schema_version, createdAt: data.created_at, blueprint: parseBlueprint(data.content) };
    } catch (cause) {
      if (cause instanceof BlueprintValidationError) throw new ForgeError("INTERNAL", "The stored blueprint failed validation.", { cause });
      throw cause;
    }
  }

  async plan(sessionId: string): Promise<PlanView> {
    const session = await this.get(sessionId);
    if (!session.planId) throw new ForgeError("NOT_FOUND", "This generation has no implementation plan yet.");
    const { data, error } = await this.supabase
      .from("implementation_plans")
      .select("id, version, content, created_at")
      .eq("id", session.planId)
      .eq("session_id", session.id)
      .maybeSingle();
    if (error) throw dbError("load the plan", error);
    if (!data) throw new ForgeError("NOT_FOUND", "Plan not found.");
    try {
      return { id: data.id, version: data.version, createdAt: data.created_at, plan: parsePlan(data.content) };
    } catch (cause) {
      if (cause instanceof PlanValidationError) throw new ForgeError("INTERNAL", "The stored plan failed validation.", { cause });
      throw cause;
    }
  }

  async tasks(sessionId: string): Promise<TaskView[]> {
    const session = await this.get(sessionId);
    const { data, error } = await this.supabase
      .from("generation_tasks")
      .select(
        "id, key, title, description, task_type, complexity, status, depends_on, order_index, parallel_group, attempts, max_attempts, expected_outputs, acceptance_criteria, blueprint_refs",
      )
      .eq("session_id", session.id)
      .order("order_index", { ascending: true })
      .limit(200);
    if (error) throw dbError("load tasks", error);
    return (data ?? []).map((t) => ({
      id: t.id,
      key: t.key,
      title: t.title,
      description: t.description,
      type: t.task_type,
      complexity: t.complexity,
      status: t.status,
      dependsOn: t.depends_on ?? [],
      order: t.order_index,
      group: t.parallel_group,
      attempts: t.attempts,
      maxAttempts: t.max_attempts,
      expectedOutputs: t.expected_outputs ?? [],
      acceptanceCriteria: t.acceptance_criteria ?? [],
      blueprintRefs: t.blueprint_refs ?? [],
    }));
  }

  /** Events with seq > `after`, in order. Verifies access to the session first. */
  async events(sessionId: string, after = 0, limit = 200): Promise<GenerationEventView[]> {
    const session = await this.get(sessionId);
    return this.eventsAfter(session.id, after, limit);
  }

  /** Same as `events` without re-checking the session (for the SSE loop, after an initial check). */
  async eventsAfter(sessionId: string, after: number, limit = 200): Promise<GenerationEventView[]> {
    const { data, error } = await this.supabase
      .from("generation_events")
      .select("seq, type, level, message, data, created_at")
      .eq("session_id", sessionId)
      .gt("seq", Math.max(0, Math.floor(after)))
      .order("seq", { ascending: true })
      .limit(Math.min(Math.max(limit, 1), 500));
    if (error) throw dbError("load events", error);
    return (data ?? []).map((e) => ({ seq: e.seq, type: e.type, level: e.level, message: e.message, data: e.data ?? {}, createdAt: e.created_at }));
  }

  async cancel(sessionId: string): Promise<GenerationSessionView> {
    const session = await this.get(sessionId);
    const { data, error } = await this.supabase.rpc("request_generation_cancel", { target_session_id: session.id });
    if (error) throw dbError("request cancellation", error);
    if (data !== true) throw new ForgeError("CONFLICT", "This generation has already finished.");
    return this.get(session.id);
  }

  async approve(sessionId: string): Promise<GenerationSessionView> {
    const session = await this.get(sessionId);
    const { data, error } = await this.supabase.rpc("approve_generation_blueprint", { target_session_id: session.id });
    if (error) throw dbError("approve the blueprint", error);
    if (data !== true) throw new ForgeError("CONFLICT", "This generation is not waiting for blueprint approval.");
    return this.get(session.id);
  }
}
