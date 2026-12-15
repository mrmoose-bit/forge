/**
 * Pure dependency-graph analysis for implementation plans.
 *
 * Reports every structural problem (duplicate ids, self-dependencies,
 * unknown dependencies, cycles with their path) and, for a valid graph,
 * a deterministic topological order plus "parallel groups": sets of tasks
 * whose dependencies are all satisfied by earlier groups and which can
 * therefore run concurrently.
 */
export interface GraphNode {
  id: string;
  dependsOn: readonly string[];
}

export type GraphIssue =
  | { kind: "duplicate"; taskId: string; index: number }
  | { kind: "self-dependency"; taskId: string; index: number }
  | { kind: "unknown-dependency"; taskId: string; index: number; dependency: string }
  | { kind: "duplicate-dependency"; taskId: string; index: number; dependency: string }
  | { kind: "cycle"; cycle: string[] };

export type GraphAnalysis =
  | { ok: true; order: string[]; levels: string[][]; depth: Record<string, number> }
  | { ok: false; issues: GraphIssue[] };

export function analyzeTaskGraph(nodes: readonly GraphNode[]): GraphAnalysis {
  const issues: GraphIssue[] = [];
  const index = new Map<string, number>();
  nodes.forEach((node, i) => {
    if (index.has(node.id)) issues.push({ kind: "duplicate", taskId: node.id, index: i });
    else index.set(node.id, i);
  });
  nodes.forEach((node, i) => {
    const seen = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.id) issues.push({ kind: "self-dependency", taskId: node.id, index: i });
      else if (!index.has(dep)) issues.push({ kind: "unknown-dependency", taskId: node.id, index: i, dependency: dep });
      else if (seen.has(dep)) issues.push({ kind: "duplicate-dependency", taskId: node.id, index: i, dependency: dep });
      seen.add(dep);
    }
  });
  if (issues.length > 0) return { ok: false, issues };

  // Kahn's algorithm, level by level; ties broken by declaration order so the
  // result is deterministic for the same input.
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.id, new Set(node.dependsOn).size);
    for (const dep of new Set(node.dependsOn)) dependents.set(dep, [...(dependents.get(dep) ?? []), node.id]);
  }
  const byDeclaration = (a: string, b: string) => index.get(a)! - index.get(b)!;
  let frontier = nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  const levels: string[][] = [];
  const depth: Record<string, number> = {};
  while (frontier.length > 0) {
    frontier.sort(byDeclaration);
    levels.push(frontier);
    const next: string[] = [];
    for (const id of frontier) {
      depth[id] = levels.length - 1;
      order.push(id);
      for (const dependent of dependents.get(id) ?? []) {
        const remaining = indegree.get(dependent)! - 1;
        indegree.set(dependent, remaining);
        if (remaining === 0) next.push(dependent);
      }
    }
    frontier = next;
  }
  if (order.length === nodes.length) return { ok: true, order, levels, depth };

  const remaining = new Set(nodes.map((n) => n.id).filter((id) => !(id in depth)));
  return { ok: false, issues: findCycles(nodes, remaining).map((cycle) => ({ kind: "cycle", cycle })) };
}

/** Extract concrete cycles (e.g. a → b → c → a) from the nodes Kahn could not order. */
function findCycles(nodes: readonly GraphNode[], remaining: Set<string>): string[][] {
  const deps = new Map(nodes.map((n) => [n.id, n.dependsOn.filter((d) => remaining.has(d))]));
  const state = new Map<string, "visiting" | "done">();
  const cycles: string[][] = [];
  const stack: string[] = [];
  const visit = (id: string) => {
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      const s = state.get(dep);
      if (s === "visiting") {
        const start = stack.indexOf(dep);
        cycles.push([...stack.slice(start), dep]);
      } else if (s === undefined) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(id, "done");
  };
  for (const node of nodes) if (remaining.has(node.id) && !state.has(node.id)) visit(node.id);
  return cycles.slice(0, 10);
}

export function describeGraphIssue(issue: GraphIssue): string {
  switch (issue.kind) {
    case "duplicate":
      return `Duplicate task id "${issue.taskId}".`;
    case "self-dependency":
      return `Task "${issue.taskId}" depends on itself.`;
    case "unknown-dependency":
      return `Task "${issue.taskId}" depends on "${issue.dependency}", which is not a task in this plan.`;
    case "duplicate-dependency":
      return `Task "${issue.taskId}" lists dependency "${issue.dependency}" more than once.`;
    case "cycle":
      return `Circular dependency: ${issue.cycle.join(" → ")}.`;
  }
}

/** All tasks that (transitively) depend on `id`. */
export function transitiveDependents(nodes: readonly GraphNode[], id: string): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const node of nodes) for (const dep of node.dependsOn) dependents.set(dep, [...(dependents.get(dep) ?? []), node.id]);
  const out = new Set<string>();
  const queue = [...(dependents.get(id) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (out.has(next)) continue;
    out.add(next);
    queue.push(...(dependents.get(next) ?? []));
  }
  return out;
}
