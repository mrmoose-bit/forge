import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LeaseLostError } from "@forge/orchestration";
import { FixtureProvider } from "@forge/orchestration/testing";
import { ProviderError } from "@forge/ai-core";
import { parseBlueprint, parsePlan } from "@forge/validation";
import { PgSessionStore } from "./pg-store";
import { claimNext, heartbeat, recoverAbandoned } from "./queue";
import {
  aiWith,
  asUser,
  createProject,
  createUser,
  enqueue,
  eventsOf,
  resetDatabase,
  sessionRow,
  testPool,
  testWorker,
  waitFor,
} from "./int-helpers";

const pool = testPool(40);
afterAll(() => pool.end());
beforeEach(() => resetDatabase(pool));

async function setupSession(options: Parameters<typeof enqueue>[3] = {}) {
  const user = await createUser(pool);
  const project = await createProject(pool, user);
  const session = await enqueue(pool, user, project, options);
  return { user, project, session };
}

describe("worker: full pipeline against Postgres", () => {
  it("processes a queued session to READY with persisted blueprint, plan, tasks and events", async () => {
    const { project, session } = await setupSession();
    const provider = new FixtureProvider();
    const worker = testWorker(pool, aiWith(provider));
    const claimed = await claimNext(pool, "w1", 30);
    expect(claimed?.record.id).toBe(session);

    const outcome = await worker.process(claimed!);

    expect(outcome).toMatchObject({ kind: "ready", blueprint: { version: 1 }, plan: { version: 1 } });
    const row = await sessionRow(pool, session);
    expect(row).toMatchObject({ state: "READY", lease_token: null, locked_by: null, attempt_count: 1 });
    expect(row.finished_at).toBeInstanceOf(Date);
    expect(row.started_at).toBeInstanceOf(Date);
    expect(row.analysis).toMatchObject({ runtime: "web" });

    const bp = await pool.query("select * from public.blueprints where id = $1", [row.blueprint_id]);
    const blueprint = parseBlueprint(bp.rows[0].content);
    expect(blueprint.metadata.originalRequest).toBe("Build a task manager with projects");
    expect(bp.rows[0]).toMatchObject({ project_id: project, version: 1, schema_version: 1 });

    const plan = await pool.query("select * from public.implementation_plans where id = $1", [row.plan_id]);
    expect(parsePlan(plan.rows[0].content).tasks).toHaveLength(6);

    const tasks = await pool.query(
      "select key, status, depends_on, order_index, parallel_group, task_type, acceptance_criteria, blueprint_refs from public.generation_tasks where session_id = $1 order by order_index",
      [session],
    );
    expect(tasks.rows.map((t) => t.key)).toEqual(["setup-project", "task-store", "task-components", "project-components", "pages", "tests"]);
    expect(tasks.rows[4]).toMatchObject({ depends_on: ["task-components", "project-components"], parallel_group: 3, status: "pending", task_type: "page" });
    expect(tasks.rows[1].blueprint_refs).toEqual(["task-store", "task"]);
    expect(Array.isArray(tasks.rows[0].acceptance_criteria)).toBe(true);

    const projectRow = await pool.query("select current_blueprint_id, project_type from public.projects where id = $1", [project]);
    expect(projectRow.rows[0]).toEqual({ current_blueprint_id: row.blueprint_id, project_type: "web" });

    const executions = await pool.query("select role, status, provider, model, input_tokens from public.agent_executions where session_id = $1 order by started_at", [session]);
    expect(executions.rows.map((e) => `${e.role}:${e.status}`)).toEqual(["architect:succeeded", "architect:succeeded", "planner:succeeded"]);
    expect(executions.rows[0]).toMatchObject({ provider: "fixture", model: "fixture-model", input_tokens: 10 });

    const events = await eventsOf(pool, session);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events[0]!.type).toBe("request.received");
    expect(events.filter((e) => e.type === "state.changed").map((e) => e.data.to)).toEqual([
      "ANALYZING",
      "ARCHITECTING",
      "VALIDATING_BLUEPRINT",
      "PLANNING",
      "VALIDATING_PLAN",
      "READY",
    ]);
    expect(events.find((e) => e.type === "tasks.created")!.data).toMatchObject({ tasks: 6, planVersion: 1 });
    expect(JSON.stringify(events)).not.toContain("Build a task manager");
  });

  it("allocates blueprint and plan versions per project", async () => {
    const { user, project, session } = await setupSession();
    const worker = testWorker(pool, aiWith(new FixtureProvider()));
    await worker.process((await claimNext(pool, "w1", 30))!);
    expect((await sessionRow(pool, session)).state).toBe("READY");
    const second = await enqueue(pool, user, project);
    const outcome = await worker.process((await claimNext(pool, "w1", 30))!);
    expect(outcome).toMatchObject({ kind: "ready", blueprint: { version: 2 }, plan: { version: 2 } });
    const bp = await pool.query("select parent_id from public.blueprints where id = $1", [(await sessionRow(pool, second)).blueprint_id]);
    expect(bp.rows[0].parent_id).toBe((await sessionRow(pool, session)).blueprint_id);
    // The second request was designed as a revision of the READY v1 (loaded
    // from projects.current_blueprint_id and re-validated).
    const validated = (await eventsOf(pool, second)).find((e) => e.type === "blueprint.validated");
    expect(validated?.data).toMatchObject({ revision: { baseVersion: 1, removedCount: 0, keptRatio: 1 } });
    const first = (await eventsOf(pool, session)).find((e) => e.type === "blueprint.validated");
    expect(first?.data).not.toHaveProperty("revision");
  });

  it("fails explicitly when the project's current blueprint no longer validates", async () => {
    const { user, project } = await setupSession();
    const worker = testWorker(pool, aiWith(new FixtureProvider()));
    await worker.process((await claimNext(pool, "w1", 30))!);
    await pool.query(
      "update public.blueprints set content = content || '{\"schemaVersion\": 99}'::jsonb where project_id = $1",
      [project],
    );
    const next = await enqueue(pool, user, project);
    await worker.process((await claimNext(pool, "w1", 30))!);
    const row = await sessionRow(pool, next);
    expect(row.state).toBe("FAILED");
    expect(row.error).toMatchObject({ code: "INTERNAL", stage: "ANALYZING" });
  });

  it("records provider failures explicitly", async () => {
    const { session } = await setupSession();
    const provider = new FixtureProvider({
      failOn: { schema: "request_analysis", error: new ProviderError("fixture", "INVALID_CREDENTIALS", "Fixture rejected the API key.", { retryable: false }) },
    });
    const outcome = await testWorker(pool, aiWith(provider)).process((await claimNext(pool, "w1", 30))!);
    expect(outcome).toMatchObject({ kind: "failed", error: { code: "INVALID_CREDENTIALS" } });
    const row = await sessionRow(pool, session);
    expect(row.state).toBe("FAILED");
    expect(row.error).toMatchObject({ code: "INVALID_CREDENTIALS", stage: "ANALYZING", retryable: false });
    const events = await eventsOf(pool, session);
    expect(events.at(-1)).toMatchObject({ type: "session.failed", level: "error" });
    expect(events.find((e) => e.type === "state.changed" && e.data.to === "FAILED")!.data).toMatchObject({ errorCode: "INVALID_CREDENTIALS" });
  });

  it("fails with NOT_CONFIGURED when the session's provider is not registered in the worker (no switching)", async () => {
    const { session } = await setupSession({ provider: "groq", model: "some-model" });
    const fixture = new FixtureProvider();
    await testWorker(pool, aiWith(fixture)).process((await claimNext(pool, "w1", 30))!);
    expect((await sessionRow(pool, session)).error).toMatchObject({ code: "NOT_CONFIGURED" });
    expect(fixture.calls).toHaveLength(0);
  });
});

describe("worker: claiming", () => {
  it("never hands the same session to two concurrent workers", async () => {
    const user = await createUser(pool);
    const sessions: string[] = [];
    for (let i = 0; i < 24; i++) sessions.push(await enqueue(pool, user, await createProject(pool, user, `P${i}`)));

    const claimed: string[] = [];
    await Promise.all(
      Array.from({ length: 10 }, async (_, w) => {
        for (;;) {
          const c = await claimNext(pool, `worker-${w}`, 30);
          if (!c) return;
          claimed.push(c.record.id);
        }
      }),
    );

    expect(claimed).toHaveLength(24);
    expect(new Set(claimed).size).toBe(24);
    expect(new Set(claimed)).toEqual(new Set(sessions));
    const { rows } = await pool.query("select count(*)::int as n from public.generation_sessions where lease_token is not null and attempt_count = 1");
    expect(rows[0].n).toBe(24);
  });

  it("does not claim a session with a live lease, and claims in creation order", async () => {
    const { user, project } = await setupSession();
    const other = await enqueue(pool, user, await createProject(pool, user, "Second"));
    const first = await claimNext(pool, "a", 30);
    const second = await claimNext(pool, "b", 30);
    expect(second?.record.id).toBe(other);
    expect(first?.record.projectId).toBe(project);
    expect(await claimNext(pool, "c", 30)).toBeNull();
  });

  it("fences writes: a worker that lost its lease cannot write", async () => {
    const { session, project } = await setupSession();
    const a = (await claimNext(pool, "a", 30))!;
    const storeA = new PgSessionStore(pool, session, project, a.leaseToken);
    await storeA.transition("ANALYZING");

    // A stalls; its lease expires; recovery requeues; B claims.
    await pool.query("update public.generation_sessions set lease_expires_at = now() - interval '1 second' where id = $1", [session]);
    expect(await recoverAbandoned(pool)).toEqual({ requeued: [session], failed: [] });
    const b = (await claimNext(pool, "b", 30))!;
    expect(b.record.attempt).toBe(2);

    await expect(storeA.transition("ARCHITECTING")).rejects.toBeInstanceOf(LeaseLostError);
    await expect(storeA.saveAnalysis({} as never)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await heartbeat(pool, session, a.leaseToken, 30)).toEqual({ held: false });
    expect(await heartbeat(pool, session, b.leaseToken, 30)).toEqual({ held: true, cancelRequested: false });
  });
});

describe("worker: abandoned-session recovery", () => {
  it("requeues expired running sessions and resumes from the persisted blueprint", async () => {
    const { session } = await setupSession();
    const provider = new FixtureProvider({ hangOn: "implementation_plan" });
    const worker = testWorker(pool, aiWith(provider));
    const claimed = (await claimNext(pool, "crashing", 30))!;
    const run = worker.process(claimed);
    await waitFor(async () => (await sessionRow(pool, session)).state === "PLANNING");

    // Simulate a crash: the worker stops heartbeating (we stop it hard by stealing the lease clock).
    await pool.query("update public.generation_sessions set lease_expires_at = now() - interval '1 second', lease_token = gen_random_uuid() where id = $1", [session]);
    await run; // the original run notices it lost the lease and stops writing
    expect((await sessionRow(pool, session)).state).toBe("PLANNING");

    expect((await recoverAbandoned(pool)).requeued).toEqual([session]);
    expect((await sessionRow(pool, session)).state).toBe("QUEUED");

    const resumed = new FixtureProvider();
    const outcome = await testWorker(pool, aiWith(resumed)).process((await claimNext(pool, "healthy", 30))!);
    expect(outcome.kind).toBe("ready");
    expect(resumed.calls.map((c) => c.schema)).toEqual(["implementation_plan"]);
    const types = (await eventsOf(pool, session)).map((e) => e.type);
    expect(types).toContain("session.recovered");
    expect(types).toContain("session.resumed");
    const { rows } = await pool.query("select count(*)::int as n from public.blueprints");
    expect(rows[0].n).toBe(1);
  });

  it("fails sessions explicitly once their attempts are exhausted", async () => {
    const { session } = await setupSession();
    await pool.query(
      "update public.generation_sessions set lease_token = gen_random_uuid(), lease_expires_at = now() - interval '1 second', attempt_count = 3 where id = $1",
      [session],
    );
    await pool.query("update public.generation_sessions set state = 'ANALYZING' where id = $1", [session]);
    expect(await recoverAbandoned(pool)).toEqual({ requeued: [], failed: [session] });
    const row = await sessionRow(pool, session);
    expect(row.state).toBe("FAILED");
    expect(row.error).toMatchObject({ code: "WORKER_INTERRUPTED", stage: "ANALYZING" });
  });

  it("fails a queued session that was claimed max times without progress", async () => {
    const { session } = await setupSession();
    await pool.query("update public.generation_sessions set attempt_count = 3 where id = $1", [session]);
    expect(await claimNext(pool, "w", 30)).toBeNull();
    expect((await recoverAbandoned(pool)).failed).toEqual([session]);
  });

  it("leaves healthy leased sessions alone", async () => {
    const { session, project } = await setupSession();
    const claimed = (await claimNext(pool, "w", 30))!;
    await new PgSessionStore(pool, session, project, claimed.leaseToken).transition("ANALYZING");
    expect(await recoverAbandoned(pool)).toEqual({ requeued: [], failed: [] });
  });
});

describe("worker: cancellation, shutdown and timeouts", () => {
  it("cancels an in-flight model call when the user requests cancellation", async () => {
    const { user, session } = await setupSession();
    const provider = new FixtureProvider({ hangOn: "architecture_blueprint" });
    const worker = testWorker(pool, aiWith(provider));
    const run = worker.process((await claimNext(pool, "w", 30))!);
    await waitFor(async () => (await sessionRow(pool, session)).state === "ARCHITECTING");

    const accepted = await asUser(pool, user, async (c) => (await c.query("select public.request_generation_cancel($1) as ok", [session])).rows[0].ok);
    expect(accepted).toBe(true);

    expect(await run).toEqual({ kind: "cancelled", stage: "ARCHITECTING" });
    const row = await sessionRow(pool, session);
    expect(row).toMatchObject({ state: "CANCELLED", cancel_requested: true, lease_token: null });
    expect(row.error).toMatchObject({ code: "CANCELLED", stage: "ARCHITECTING" });
    expect(row.cancel_requested_at).toBeInstanceOf(Date);
    const types = (await eventsOf(pool, session)).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["cancel.requested", "session.cancelled"]));
    const executions = await pool.query("select status from public.agent_executions where session_id = $1 order by started_at", [session]);
    expect(executions.rows.map((r) => r.status)).toEqual(["succeeded", "cancelled"]);
  });

  it("requeues a running session on graceful shutdown", async () => {
    const { session } = await setupSession();
    const worker = testWorker(pool, aiWith(new FixtureProvider({ hangOn: "request_analysis" })), { concurrency: 1 });
    worker.start();
    await waitFor(async () => (await sessionRow(pool, session)).state === "ANALYZING");
    await worker.stop();

    const row = await sessionRow(pool, session);
    expect(row).toMatchObject({ state: "QUEUED", lease_token: null, attempt_count: 1 });
    expect((await eventsOf(pool, session)).map((e) => e.type)).toContain("session.requeued");
    // Another worker can pick it up and finish.
    const outcome = await testWorker(pool, aiWith(new FixtureProvider())).process((await claimNext(pool, "next", 30))!);
    expect(outcome.kind).toBe("ready");
  });

  it("fails a session that exceeds its time limit", async () => {
    const { session } = await setupSession();
    const worker = testWorker(pool, aiWith(new FixtureProvider({ hangOn: "request_analysis" })), { sessionTimeoutMs: 300 });
    expect(await worker.process((await claimNext(pool, "w", 30))!)).toMatchObject({ kind: "failed", error: { code: "TIMEOUT" } });
    expect((await sessionRow(pool, session)).state).toBe("FAILED");
  });
});

describe("worker: approval flow", () => {
  it("waits for approval, refuses claims until approved, then plans", async () => {
    const { user, session } = await setupSession({ reviewBlueprint: true });
    const provider = new FixtureProvider();
    const worker = testWorker(pool, aiWith(provider));
    expect((await worker.process((await claimNext(pool, "w", 30))!)).kind).toBe("waiting-for-approval");
    expect((await sessionRow(pool, session)).state).toBe("WAITING_FOR_APPROVAL");
    expect(await claimNext(pool, "w", 30)).toBeNull();

    const stranger = await createUser(pool);
    const denied = await asUser(pool, stranger, async (c) => (await c.query("select public.approve_generation_blueprint($1) as ok", [session])).rows[0].ok);
    expect(denied).toBe(false);
    const approved = await asUser(pool, user, async (c) => (await c.query("select public.approve_generation_blueprint($1) as ok", [session])).rows[0].ok);
    expect(approved).toBe(true);

    expect((await worker.process((await claimNext(pool, "w", 30))!)).kind).toBe("ready");
    expect(provider.calls.map((c) => c.schema)).toEqual(["request_analysis", "architecture_blueprint", "implementation_plan"]);
    expect((await eventsOf(pool, session)).map((e) => e.type)).toEqual(expect.arrayContaining(["approval.requested", "approval.granted"]));
  });
});

describe("worker: polling loop", () => {
  it("drains the queue with concurrent loops", async () => {
    const user = await createUser(pool);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await enqueue(pool, user, await createProject(pool, user, `Loop ${i}`)));
    const provider = new FixtureProvider({ delayMs: 20 });
    const workers = [testWorker(pool, aiWith(provider), { concurrency: 2 }), testWorker(pool, aiWith(provider), { concurrency: 2 })];
    workers.forEach((w) => w.start());
    try {
      await waitFor(async () => {
        const { rows } = await pool.query("select count(*)::int as n from public.generation_sessions where state = 'READY'");
        return rows[0].n === 5;
      });
    } finally {
      await Promise.all(workers.map((w) => w.stop()));
    }
    expect(provider.calls).toHaveLength(15); // exactly 3 model calls per session: no duplicate processing
    const { rows } = await pool.query("select attempt_count from public.generation_sessions");
    expect(rows.every((r) => r.attempt_count === 1)).toBe(true);
  });
});

describe("worker: orchestrator wiring", () => {
  it("rejects sessions whose creator no longer owns the project", async () => {
    const { project, session } = await setupSession();
    const newOwner = await createUser(pool);
    await pool.query("update public.projects set owner_id = $2 where id = $1", [project, newOwner]);
    const provider = new FixtureProvider();
    const worker = testWorker(pool, aiWith(provider));
    const claimed = (await claimNext(pool, "w", 30))!;
    expect(claimed.ownerVerified).toBe(false);
    expect((await worker.process(claimed)).kind).toBe("failed");
    expect((await sessionRow(pool, session)).error).toMatchObject({ code: "FORBIDDEN" });
    expect(provider.calls).toHaveLength(0);
  });

});
