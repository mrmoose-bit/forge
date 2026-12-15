import { describe, expect, it } from "vitest";
import {
  PlanValidationError,
  analyzeTaskGraph,
  blueprintRefIds,
  buildPlan,
  createPlanDraftSchema,
  parsePlan,
  transitiveDependents,
  type PlanDraft,
} from "./index";
import { sampleBlueprintDraft, samplePlanDraft } from "./testing";

const metadata = {
  sessionId: "30000000-0000-4000-8000-000000000001",
  blueprintId: "40000000-0000-4000-8000-000000000001",
  blueprintVersion: 1,
  generatedAt: "2026-12-15T10:00:00.000Z",
  generator: { provider: "mock", model: "mock-model" },
};

const nodes = (edges: Record<string, string[]>) => Object.entries(edges).map(([id, dependsOn]) => ({ id, dependsOn }));

describe("task graph analysis", () => {
  it("orders a valid graph topologically and finds parallel groups", () => {
    const result = analyzeTaskGraph(nodes({ a: [], b: ["a"], c: ["a"], d: ["b", "c"], e: [] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.levels).toEqual([["a", "e"], ["b", "c"], ["d"]]);
    expect(result.order).toEqual(["a", "e", "b", "c", "d"]);
    const position = new Map(result.order.map((id, i) => [id, i]));
    for (const n of nodes({ a: [], b: ["a"], c: ["a"], d: ["b", "c"] })) {
      for (const dep of n.dependsOn) expect(position.get(dep)!).toBeLessThan(position.get(n.id)!);
    }
  });

  it("is deterministic for the same input", () => {
    const graph = nodes({ x: [], y: [], z: ["x", "y"] });
    expect(analyzeTaskGraph(graph)).toEqual(analyzeTaskGraph(graph));
  });

  it("reports missing, self and duplicate dependencies and duplicate ids", () => {
    const result = analyzeTaskGraph([
      { id: "a", dependsOn: ["ghost"] },
      { id: "b", dependsOn: ["b"] },
      { id: "c", dependsOn: ["a", "a"] },
      { id: "a", dependsOn: [] },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => i.kind).sort()).toEqual(["duplicate", "duplicate-dependency", "self-dependency", "unknown-dependency"]);
  });

  it("detects circular dependencies and reports the cycle path", () => {
    const result = analyzeTaskGraph(nodes({ start: [], a: ["start", "c"], b: ["a"], c: ["b"], tail: ["c"] }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toEqual([{ kind: "cycle", cycle: ["a", "c", "b", "a"] }]);
  });

  it("finds transitive dependents", () => {
    expect([...transitiveDependents(nodes({ a: [], b: ["a"], c: ["b"], d: [] }), "a")].sort()).toEqual(["b", "c"]);
  });
});

describe("plan schema", () => {
  const schema = createPlanDraftSchema({ blueprintRefs: blueprintRefIds(sampleBlueprintDraft()) });
  const issues = (draft: PlanDraft) => {
    const r = schema.safeParse(draft);
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };

  it("accepts a valid plan and builds ordered, grouped, pending tasks", () => {
    expect(issues(samplePlanDraft())).toEqual([]);
    const plan = buildPlan(samplePlanDraft(), metadata, { blueprintRefs: blueprintRefIds(sampleBlueprintDraft()) });
    expect(plan.executionOrder).toEqual(["setup-project", "task-store", "task-components", "project-components", "pages", "tests"]);
    expect(plan.parallelGroups).toEqual([["setup-project"], ["task-store"], ["task-components", "project-components"], ["pages"], ["tests"]]);
    expect(plan.tasks.every((t) => t.status === "pending" && t.attempts === 0 && t.maxAttempts === 3)).toBe(true);
    expect(parsePlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });

  it("rejects cycles, unknown dependencies and unknown blueprint references with actionable messages", () => {
    const draft = samplePlanDraft();
    draft.tasks[0]!.dependsOn = ["tests"];
    draft.tasks[1]!.dependsOn.push("ghost-task");
    draft.tasks[2]!.blueprintRefs.push("not-in-blueprint");
    const out = issues(draft);
    expect(out).toContainEqual('Task "task-store" depends on "ghost-task", which is not a task in this plan.');
    expect(out).toContainEqual('Unknown blueprint id "not-in-blueprint".');
    expect(() => buildPlan(draft, metadata)).toThrow(PlanValidationError);

    const cyclic = samplePlanDraft();
    cyclic.tasks[0]!.dependsOn = ["tests"];
    expect(issues(cyclic)).toContainEqual(expect.stringMatching(/^Circular dependency: .*→/));
  });

  it("requires acceptance criteria and expected outputs on every task", () => {
    const draft = samplePlanDraft();
    draft.tasks[0]!.acceptanceCriteria = [];
    draft.tasks[1]!.expectedOutputs = [];
    expect(issues(draft).length).toBeGreaterThanOrEqual(2);
  });

  it("rejects a persisted plan whose execution order was tampered with", () => {
    const plan = buildPlan(samplePlanDraft(), metadata);
    expect(() => parsePlan({ ...plan, executionOrder: [...plan.executionOrder].reverse() })).toThrow(PlanValidationError);
    expect(() => parsePlan({ ...plan, tasks: plan.tasks.map((t) => ({ ...t, status: "done" })) })).toThrow(PlanValidationError);
  });
});
