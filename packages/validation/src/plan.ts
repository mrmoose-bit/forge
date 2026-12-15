import { z } from "zod";
import { addIssues, issuesOf, list, refId, text, unknownRefs, type Issue } from "./common";
import { analyzeTaskGraph, describeGraphIssue } from "./task-graph";

/**
 * Implementation plan: the Planner's breakdown of a validated blueprint into
 * a dependency-aware task graph. Like the blueprint, it is a specification —
 * nothing in it is executed in Milestone 2.
 */
export const PLAN_SCHEMA_VERSION = 1;

export const TASK_TYPES = [
  "setup",
  "architecture",
  "data-model",
  "state",
  "component",
  "page",
  "feature",
  "integration",
  "styling",
  "asset",
  "runtime",
  "testing",
  "documentation",
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_COMPLEXITIES = ["trivial", "low", "medium", "high"] as const;

/** Mirrors the `generation_tasks.status` CHECK constraint. */
export const TASK_STATUSES = ["pending", "running", "succeeded", "failed", "skipped", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const MAX_PLAN_TASKS = 60;

export const planTaskDraftSchema = z.object({
  id: refId,
  title: text(120),
  description: text(1000),
  type: z.enum(TASK_TYPES),
  dependsOn: list(refId, 20),
  expectedOutputs: list(text(300), 10, 1),
  acceptanceCriteria: list(text(300), 10, 1),
  complexity: z.enum(TASK_COMPLEXITIES),
  /** Blueprint ids (pages, components, features, …) this task implements. */
  blueprintRefs: list(refId, 20),
});
export type PlanTaskDraft = z.infer<typeof planTaskDraftSchema>;

export const planRiskSchema = z.object({
  description: text(400),
  likelihood: z.enum(["low", "medium", "high"]),
  impact: z.enum(["low", "medium", "high"]),
  mitigation: text(400),
  relatedTasks: list(refId, 10),
});

const planDraftShape = z.object({
  summary: text(1000),
  tasks: list(planTaskDraftSchema, MAX_PLAN_TASKS, 1),
  risks: list(planRiskSchema, 20),
});
export type PlanDraft = z.infer<typeof planDraftShape>;

export interface PlanCheckOptions {
  /** Blueprint ids tasks may reference; omit to skip the check. */
  blueprintRefs?: ReadonlySet<string>;
}

/** Dependency-graph and reference validation, reported as Zod-style issues. */
export function planIssues(draft: Pick<PlanDraft, "tasks" | "risks">, options: PlanCheckOptions = {}): Issue[] {
  const issues: Issue[] = [];
  const analysis = analyzeTaskGraph(draft.tasks);
  if (!analysis.ok) {
    for (const issue of analysis.issues) {
      const path = issue.kind === "cycle" ? ["tasks"] : ["tasks", issue.index, issue.kind === "duplicate" ? "id" : "dependsOn"];
      issues.push({ path, message: describeGraphIssue(issue) });
    }
  }
  const taskIds = new Set(draft.tasks.map((t) => t.id));
  draft.risks.forEach((risk, i) => issues.push(...unknownRefs(risk.relatedTasks, taskIds, ["risks", i, "relatedTasks"], "task")));
  if (options.blueprintRefs) {
    const known = options.blueprintRefs;
    draft.tasks.forEach((task, i) =>
      issues.push(...unknownRefs(task.blueprintRefs, known, ["tasks", i, "blueprintRefs"], "blueprint id")),
    );
  }
  return issues;
}

/** The schema the Planner must satisfy, bound to the blueprint being planned. */
export function createPlanDraftSchema(options: PlanCheckOptions = {}) {
  return planDraftShape.superRefine((draft, ctx) => addIssues(ctx, planIssues(draft, options)));
}
export const planDraftSchema = createPlanDraftSchema();

export const planTaskSchema = planTaskDraftSchema.extend({
  status: z.enum(TASK_STATUSES),
  /** 0-based parallel group: all tasks in a group can run concurrently. */
  group: z.number().int().min(0),
  order: z.number().int().min(0),
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1).max(10),
});
export type PlanTask = z.infer<typeof planTaskSchema>;

export const planSchema = z
  .object({
    schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
    metadata: z.object({
      sessionId: z.uuid(),
      blueprintId: z.uuid(),
      blueprintVersion: z.number().int().min(1),
      generatedAt: z.iso.datetime(),
      generator: z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(200) }),
    }),
    summary: text(1000),
    tasks: list(planTaskSchema, MAX_PLAN_TASKS, 1),
    risks: list(planRiskSchema, 20),
    executionOrder: z.array(refId),
    parallelGroups: z.array(z.array(refId)),
  })
  .superRefine((plan, ctx) => {
    addIssues(ctx, planIssues(plan));
    const analysis = analyzeTaskGraph(plan.tasks);
    if (analysis.ok && JSON.stringify(analysis.order) !== JSON.stringify(plan.executionOrder)) {
      ctx.addIssue({ code: "custom", path: ["executionOrder"], message: "executionOrder does not match the dependency graph." });
    }
  });
export type Plan = z.infer<typeof planSchema>;

export class PlanValidationError extends Error {
  constructor(
    message: string,
    readonly issues: Issue[],
  ) {
    super(message);
    this.name = "PlanValidationError";
  }
}

export interface PlanMetadata {
  sessionId: string;
  blueprintId: string;
  blueprintVersion: number;
  generatedAt: string;
  generator: { provider: string; model: string };
}

/**
 * Turn a validated draft into the persisted plan: compute the topological
 * order and parallel groups, and initialise status/retry metadata. Status is
 * always system-assigned (`pending`); the model never sets it.
 */
export function buildPlan(
  draft: PlanDraft,
  metadata: PlanMetadata,
  options: PlanCheckOptions & { maxAttempts?: number } = {},
): Plan {
  const issues = planIssues(draft, options);
  const analysis = analyzeTaskGraph(draft.tasks);
  if (issues.length > 0 || !analysis.ok) throw new PlanValidationError("The plan failed validation.", issues);
  const orderIndex = new Map(analysis.order.map((id, i) => [id, i]));
  const tasks = draft.tasks
    .map((task) => ({
      ...task,
      status: "pending" as const,
      group: analysis.depth[task.id]!,
      order: orderIndex.get(task.id)!,
      attempts: 0,
      maxAttempts: options.maxAttempts ?? 3,
    }))
    .sort((a, b) => a.order - b.order);
  return parsePlan({
    schemaVersion: PLAN_SCHEMA_VERSION,
    metadata,
    summary: draft.summary,
    tasks,
    risks: draft.risks,
    executionOrder: analysis.order,
    parallelGroups: analysis.levels,
  });
}

export function parsePlan(raw: unknown): Plan {
  const result = planSchema.safeParse(raw);
  if (!result.success) throw new PlanValidationError("The plan failed validation.", issuesOf(result.error));
  return result.data;
}
