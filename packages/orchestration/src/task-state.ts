import {
  analyzeTaskGraph,
  describeGraphIssue,
  transitiveDependents,
  type GraphNode,
  type TaskStatus,
} from "@forge/validation";

export interface TaskStateInput extends GraphNode {
  maxAttempts: number;
  status?: TaskStatus;
  attempts?: number;
}

export interface TaskState {
  id: string;
  dependsOn: readonly string[];
  status: TaskStatus;
  attempts: number;
  maxAttempts: number;
  lastError?: { code: string; message: string } | undefined;
  /** Why a task was skipped (e.g. a dependency failed permanently). */
  skippedBecause?: string | undefined;
}

export class TaskGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskGraphError";
  }
}

/**
 * Execution state of a validated task graph: which tasks are ready, task
 * start/success/failure, bounded retries, and propagation of permanent
 * failures to dependents. Pure and synchronous; persistence is the caller's
 * job. In Milestone 2 plans are not executed, so this models the rules the
 * builder (Milestone 3+) will follow and is fully unit tested now.
 */
export class TaskGraphState {
  private readonly tasks = new Map<string, TaskState>();
  private readonly order: string[];
  private readonly nodes: readonly GraphNode[];

  constructor(inputs: readonly TaskStateInput[]) {
    const analysis = analyzeTaskGraph(inputs);
    if (!analysis.ok) throw new TaskGraphError(analysis.issues.map(describeGraphIssue).join(" "));
    this.order = analysis.order;
    this.nodes = inputs;
    for (const input of inputs) {
      if (input.maxAttempts < 1) throw new TaskGraphError(`Task "${input.id}" needs maxAttempts ≥ 1.`);
      this.tasks.set(input.id, {
        id: input.id,
        dependsOn: input.dependsOn,
        status: input.status ?? "pending",
        attempts: input.attempts ?? 0,
        maxAttempts: input.maxAttempts,
      });
    }
  }

  get(id: string): TaskState {
    const task = this.tasks.get(id);
    if (!task) throw new TaskGraphError(`Unknown task "${id}".`);
    return { ...task };
  }

  /** Pending tasks whose dependencies have all succeeded, in topological order. */
  ready(): string[] {
    return this.order.filter((id) => {
      const task = this.tasks.get(id)!;
      return task.status === "pending" && task.dependsOn.every((dep) => this.tasks.get(dep)!.status === "succeeded");
    });
  }

  start(id: string): void {
    if (!this.ready().includes(id)) throw new TaskGraphError(`Task "${id}" is not ready to start.`);
    const task = this.tasks.get(id)!;
    task.status = "running";
    task.attempts += 1;
  }

  succeed(id: string): void {
    const task = this.mustBe(id, "running");
    task.status = "succeeded";
    task.lastError = undefined;
  }

  /**
   * Record a failure. Retryable failures with attempts left go back to
   * `pending`; otherwise the task fails permanently and every task that
   * (transitively) depends on it is skipped — it can no longer run.
   */
  fail(id: string, error: { code: string; message: string; retryable: boolean }): "retrying" | "failed" {
    const task = this.mustBe(id, "running");
    task.lastError = { code: error.code, message: error.message };
    if (error.retryable && task.attempts < task.maxAttempts) {
      task.status = "pending";
      return "retrying";
    }
    task.status = "failed";
    for (const dependent of transitiveDependents(this.nodes, id)) {
      const t = this.tasks.get(dependent)!;
      if (t.status === "pending") {
        t.status = "skipped";
        t.skippedBecause = `Dependency "${id}" failed.`;
      }
    }
    return "failed";
  }

  /** Stop scheduling: every pending or running task becomes cancelled. */
  cancel(): string[] {
    const cancelled: string[] = [];
    for (const id of this.order) {
      const task = this.tasks.get(id)!;
      if (task.status === "pending" || task.status === "running") {
        task.status = "cancelled";
        cancelled.push(id);
      }
    }
    return cancelled;
  }

  isFinished(): boolean {
    return [...this.tasks.values()].every((t) => t.status !== "pending" && t.status !== "running");
  }

  counts(): Record<TaskStatus, number> {
    const counts: Record<TaskStatus, number> = { pending: 0, running: 0, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 };
    for (const task of this.tasks.values()) counts[task.status] += 1;
    return counts;
  }

  private mustBe(id: string, status: TaskStatus): TaskState {
    const task = this.tasks.get(id);
    if (!task) throw new TaskGraphError(`Unknown task "${id}".`);
    if (task.status !== status) throw new TaskGraphError(`Task "${id}" is ${task.status}, expected ${status}.`);
    return task;
  }
}
