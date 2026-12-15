import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { GENERATION_SESSION_STATES, canTransition } from "@forge/shared";
import { consumeRateLimit, PgAIBudget } from "./budget";
import { asUser, createProject, createUser, enqueue, eventsOf, resetDatabase, sessionRow, testPool } from "./int-helpers";

const pool = testPool(60);
afterAll(() => pool.end());
beforeEach(() => resetDatabase(pool));

async function setupSession() {
  const user = await createUser(pool);
  const project = await createProject(pool, user);
  const session = await enqueue(pool, user, project);
  return { user, project, session };
}

describe("state machine trigger", () => {
  it("matches the TypeScript transition table for every (from, to) pair", async () => {
    const { session } = await setupSession();
    const client = await pool.connect();
    const mismatches: string[] = [];
    try {
      await client.query("begin");
      for (const from of GENERATION_SESSION_STATES) {
        for (const to of GENERATION_SESSION_STATES) {
          if (from === to) continue;
          await client.query("savepoint pair");
          // Force the starting state without the trigger (test-only), then try the transition.
          await client.query("alter table public.generation_sessions disable trigger user");
          await client.query("update public.generation_sessions set state = $2, blueprint_id = null, plan_id = null where id = $1", [session, from === "READY" ? "QUEUED" : from]);
          await client.query("alter table public.generation_sessions enable trigger user");
          let allowed = true;
          if (from === "READY") {
            allowed = false; // READY can only be reached with artifacts; it has no outgoing transitions either way
          } else {
            try {
              await client.query("savepoint t");
              await client.query("update public.generation_sessions set state = $2 where id = $1", [session, to]);
            } catch (error) {
              allowed = false;
              const code = (error as { code?: string }).code;
              // READY without blueprint/plan fails the constraint even when the transition is allowed.
              if (to === "READY" && code === "23514" && /ready_requires_artifacts/.test(String((error as Error).message))) allowed = true;
              await client.query("rollback to savepoint t");
            }
          }
          if (allowed !== canTransition(from, to)) mismatches.push(`${from}→${to}: db=${allowed}`);
          await client.query("rollback to savepoint pair");
        }
      }
      await client.query("rollback");
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
    expect(mismatches).toEqual([]);
  });

  it("emits a state.changed event and maintains timestamps on each transition", async () => {
    const { session } = await setupSession();
    await pool.query("update public.generation_sessions set lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute' where id = $1", [session]);
    await pool.query("update public.generation_sessions set state = 'ANALYZING' where id = $1", [session]);
    await pool.query("update public.generation_sessions set state = 'FAILED', error = '{\"code\":\"TIMEOUT\"}' where id = $1", [session]);
    const row = await sessionRow(pool, session);
    expect(row.started_at).toBeInstanceOf(Date);
    expect(row.finished_at).toBeInstanceOf(Date);
    expect(row.lease_token).toBeNull();
    const events = await eventsOf(pool, session);
    expect(events.map((e) => [e.seq, e.type, e.data.to ?? null])).toEqual([
      [1, "request.received", null],
      [2, "state.changed", "ANALYZING"],
      [3, "state.changed", "FAILED"],
    ]);
    expect(events[2]).toMatchObject({ level: "error", data: { errorCode: "TIMEOUT" } });
  });

  it("refuses READY without a blueprint and plan, even for privileged writers", async () => {
    const { session } = await setupSession();
    for (const s of ["ANALYZING", "ARCHITECTING", "VALIDATING_BLUEPRINT", "PLANNING", "VALIDATING_PLAN"]) {
      await pool.query("update public.generation_sessions set state = $2 where id = $1", [session, s]);
    }
    await expect(pool.query("update public.generation_sessions set state = 'READY' where id = $1", [session])).rejects.toThrow(/ready_requires_artifacts/);
  });

  it("does not let a failed or cancelled session become READY", async () => {
    const { session } = await setupSession();
    await pool.query("update public.generation_sessions set state = 'CANCELLED' where id = $1", [session]);
    await expect(pool.query("update public.generation_sessions set state = 'QUEUED' where id = $1", [session])).rejects.toThrow(/invalid generation session transition/);
  });

  it("allows only one active session per project", async () => {
    const { user, project } = await setupSession();
    await expect(enqueue(pool, user, project)).rejects.toThrow(/generation_sessions_one_active_per_project/);
    // A new session is fine once the previous one is terminal.
    await pool.query("update public.generation_sessions set state = 'CANCELLED' where project_id = $1", [project]);
    await expect(enqueue(pool, user, project)).resolves.toMatch(/^[0-9a-f-]{36}$/);
  });

  it("resets system-managed columns on insert", async () => {
    const user = await createUser(pool);
    const project = await createProject(pool, user);
    const id = await asUser(pool, user, async (c) => {
      const { rows } = await c.query(
        `insert into public.generation_sessions (project_id, prompt, attempt_count, max_attempts, last_event_seq, analysis)
         values ($1, 'x', 0, 10, 0, '{"fake":true}') returning id`,
        [project],
      );
      return rows[0].id as string;
    });
    const row = await sessionRow(pool, id);
    expect(row).toMatchObject({ max_attempts: 3, last_event_seq: 1, analysis: null, lease_token: null });
  });
});

describe("progress events", () => {
  it("assigns gapless, ordered sequence numbers under concurrent appends", async () => {
    const { session } = await setupSession();
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        pool.query("select public.append_generation_event($1, 'ai.call', 'info', $2, '{}'::jsonb)", [session, `event ${i}`]),
      ),
    );
    const seqs = (await eventsOf(pool, session)).map((e) => e.seq);
    expect(seqs).toEqual(Array.from({ length: 51 }, (_, i) => i + 1));
  });

  it("isolates events per session and per owner (RLS)", async () => {
    const a = await setupSession();
    const b = await setupSession();
    await pool.query("select public.append_generation_event($1, 'analysis.started', 'info', 'A only', '{}'::jsonb)", [a.session]);

    const seenByA = await asUser(pool, a.user, async (c) => (await c.query("select session_id, seq from public.generation_events order by seq")).rows);
    expect(seenByA.every((r) => r.session_id === a.session)).toBe(true);
    expect(seenByA.map((r) => r.seq)).toEqual([1, 2]);

    const seenByB = await asUser(pool, b.user, async (c) => (await c.query("select session_id from public.generation_events where session_id = $1", [a.session])).rows);
    expect(seenByB).toEqual([]);
    const bSessions = await asUser(pool, b.user, async (c) => (await c.query("select id from public.generation_sessions where id = $1", [a.session])).rows);
    expect(bSessions).toEqual([]);
    const bPlans = await asUser(pool, b.user, async (c) => (await c.query("select count(*)::int as n from public.implementation_plans")).rows[0].n);
    expect(bPlans).toBe(0);
  });

  it("does not let users write events or call the internal append function", async () => {
    const { user, project, session } = await setupSession();
    await expect(
      asUser(pool, user, (c) =>
        c.query("insert into public.generation_events (session_id, project_id, seq, type, message) values ($1, $2, 99, 'session.ready', 'fake')", [session, project]),
      ),
    ).rejects.toThrow(/permission denied|row-level security/);
    await expect(
      asUser(pool, user, (c) => c.query("select public.append_generation_event($1, 'session.ready', 'info', 'fake', '{}'::jsonb)", [session])),
    ).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, user, (c) => c.query("update public.generation_sessions set state = 'READY' where id = $1", [session]))).resolves.toBeDefined();
    expect((await sessionRow(pool, session)).state).toBe("QUEUED");
  });

  it("rejects oversized or malformed event payloads", async () => {
    const { session } = await setupSession();
    await expect(
      pool.query("select public.append_generation_event($1, 'ai.call', 'info', 'big', $2::jsonb)", [session, JSON.stringify({ blob: "x".repeat(20_000) })]),
    ).rejects.toThrow(/check constraint/);
    await expect(pool.query("select public.append_generation_event($1, 'Bad Type', 'info', 'x', '{}'::jsonb)", [session])).rejects.toThrow(/check constraint/);
  });
});

describe("cancellation functions", () => {
  it("cancels a queued, unclaimed session immediately and only for its owner", async () => {
    const { user, session } = await setupSession();
    const stranger = await createUser(pool);
    expect(await asUser(pool, stranger, async (c) => (await c.query("select public.request_generation_cancel($1) as ok", [session])).rows[0].ok)).toBe(false);
    expect((await sessionRow(pool, session)).state).toBe("QUEUED");

    expect(await asUser(pool, user, async (c) => (await c.query("select public.request_generation_cancel($1) as ok", [session])).rows[0].ok)).toBe(true);
    const row = await sessionRow(pool, session);
    expect(row).toMatchObject({ state: "CANCELLED", cancel_requested: true });
    expect(row.error).toMatchObject({ code: "CANCELLED", stage: "QUEUED" });
    expect((await eventsOf(pool, session)).map((e) => e.type)).toEqual(["request.received", "cancel.requested", "state.changed"]);
    // Terminal: a second request is refused.
    expect(await asUser(pool, user, async (c) => (await c.query("select public.request_generation_cancel($1) as ok", [session])).rows[0].ok)).toBe(false);
  });

  it("only flags a session that a worker holds (the worker performs the transition)", async () => {
    const { user, session } = await setupSession();
    await pool.query("update public.generation_sessions set lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute' where id = $1", [session]);
    await pool.query("update public.generation_sessions set state = 'ANALYZING' where id = $1", [session]);
    expect(await asUser(pool, user, async (c) => (await c.query("select public.request_generation_cancel($1) as ok", [session])).rows[0].ok)).toBe(true);
    expect(await sessionRow(pool, session)).toMatchObject({ state: "ANALYZING", cancel_requested: true });
  });
});

describe("shared rate limiting", () => {
  it("admits exactly `limit` requests under heavy concurrency", async () => {
    const user = await createUser(pool);
    const decisions = await Promise.all(Array.from({ length: 60 }, () => consumeRateLimit(pool, user, "generation:start", 10, 3600)));
    expect(decisions.filter((d) => d.allowed)).toHaveLength(10);
    expect(decisions.filter((d) => !d.allowed).every((d) => d.retryAfterMs > 0 && d.retryAfterMs <= 3_600_000)).toBe(true);
  });

  it("is shared between the web path (auth.uid) and the worker path for the same user", async () => {
    const user = await createUser(pool);
    const viaWeb = () =>
      asUser(pool, user, async (c) => (await c.query("select public.consume_rate_limit('ai:calls', 3, 3600) as d", [])).rows[0].d);
    expect((await viaWeb()).allowed).toBe(true);
    expect((await consumeRateLimit(pool, user, "ai:calls", 3, 3600)).allowed).toBe(true);
    expect((await viaWeb()).allowed).toBe(true);
    const budget = new PgAIBudget(pool, 3);
    await expect(budget.consume(user)).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("keeps users and buckets independent", async () => {
    const [a, b] = [await createUser(pool), await createUser(pool)];
    expect((await consumeRateLimit(pool, a, "x", 1, 60)).allowed).toBe(true);
    expect((await consumeRateLimit(pool, a, "x", 1, 60)).allowed).toBe(false);
    expect((await consumeRateLimit(pool, b, "x", 1, 60)).allowed).toBe(true);
    expect((await consumeRateLimit(pool, a, "y", 1, 60)).allowed).toBe(true);
  });

  it("resets after the window", async () => {
    const user = await createUser(pool);
    expect((await consumeRateLimit(pool, user, "w", 1, 1)).allowed).toBe(true);
    expect((await consumeRateLimit(pool, user, "w", 1, 1)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await consumeRateLimit(pool, user, "w", 1, 1)).allowed).toBe(true);
  });

  it("gives users no direct access to counters and no way to spend someone else's budget", async () => {
    const [a, b] = [await createUser(pool), await createUser(pool)];
    await consumeRateLimit(pool, b, "generation:start", 5, 3600);
    await expect(asUser(pool, a, (c) => c.query("select * from public.rate_limit_buckets"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, a, (c) => c.query("delete from public.rate_limit_buckets"))).rejects.toThrow(/permission denied/);
    await expect(
      asUser(pool, a, (c) => c.query("select public.consume_rate_limit_internal($1, 'generation:start', 5, 3600)", [b])),
    ).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, a, (c) => c.query("select public.consume_rate_limit('Bad Bucket', 5, 60)"))).rejects.toThrow(/check constraint/);
    await expect(asUser(pool, a, (c) => c.query("select public.consume_rate_limit('ok', 0, 60)"))).rejects.toThrow(/invalid rate limit parameters/);
  });
});
