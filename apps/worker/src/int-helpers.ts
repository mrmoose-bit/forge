import { randomUUID } from "node:crypto";
import pg from "pg";
import { AIService, ProviderRegistry, type AIProvider } from "@forge/ai-core";
import { Orchestrator } from "@forge/orchestration";
import { createLogger } from "@forge/shared";
import { Worker, type WorkerOptions } from "./worker";

/**
 * Helpers for the Postgres integration suite (`*.int.test.ts`). Not used by
 * production code.
 */
export function testDatabaseUrl(): string {
  const url = process.env.FORGE_TEST_DATABASE_URL;
  if (!url) throw new Error("FORGE_TEST_DATABASE_URL is not set; run `pnpm test:db`.");
  return url;
}

export function testPool(max = 20): pg.Pool {
  return new pg.Pool({ connectionString: testDatabaseUrl(), max });
}

export async function resetDatabase(pool: pg.Pool): Promise<void> {
  await pool.query("truncate auth.users, public.rate_limit_buckets cascade");
}

export async function createUser(pool: pg.Pool): Promise<string> {
  const id = randomUUID();
  await pool.query("insert into auth.users (id, email) values ($1, $2)", [id, `${id.slice(0, 8)}@example.test`]);
  return id;
}

/** Run statements as a signed-in Supabase user (RLS applies). */
export async function asUser<T>(pool: pg.Pool, userId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId, role: "authenticated" })]);
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function createProject(pool: pg.Pool, ownerId: string, name = "Taskboard"): Promise<string> {
  return asUser(pool, ownerId, async (c) => {
    const { rows } = await c.query<{ id: string }>("insert into public.projects (name) values ($1) returning id", [name]);
    return rows[0]!.id;
  });
}

/** Enqueue the way the web app does: an RLS-checked insert by the user. */
export async function enqueue(
  pool: pg.Pool,
  userId: string,
  projectId: string,
  options: { prompt?: string; provider?: string; model?: string; reviewBlueprint?: boolean } = {},
): Promise<string> {
  return asUser(pool, userId, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `insert into public.generation_sessions (project_id, prompt, provider, model, selection_source, review_blueprint)
       values ($1, $2, $3, $4, 'explicit', $5) returning id`,
      [
        projectId,
        options.prompt ?? "Build a task manager with projects",
        options.provider ?? "fixture",
        options.model ?? "fixture-model",
        options.reviewBlueprint ?? false,
      ],
    );
    return rows[0]!.id;
  });
}

export async function sessionRow(pool: pg.Pool, id: string) {
  const { rows } = await pool.query("select * from public.generation_sessions where id = $1", [id]);
  return rows[0];
}

export async function eventsOf(pool: pg.Pool, id: string) {
  const { rows } = await pool.query<{ seq: number; type: string; level: string; message: string; data: Record<string, unknown> }>(
    "select seq, type, level, message, data from public.generation_events where session_id = $1 order by seq",
    [id],
  );
  return rows;
}

export function aiWith(...providers: AIProvider[]): AIService {
  const registry = new ProviderRegistry();
  for (const p of providers) registry.register(p);
  return new AIService({ registry, policy: { timeoutMs: 10_000, maxRetries: 0 } });
}

export const silentLogger = createLogger({ level: "error", sink: () => undefined });

export function testWorker(pool: pg.Pool, ai: AIService, overrides: Partial<WorkerOptions> = {}): Worker {
  return new Worker({
    pool,
    orchestrator: new Orchestrator({ ai }),
    workerId: `test-${randomUUID().slice(0, 6)}`,
    concurrency: 1,
    pollIntervalMs: 20,
    leaseSeconds: 30,
    heartbeatMs: 50,
    sessionTimeoutMs: 60_000,
    logger: silentLogger,
    ...overrides,
  });
}

export async function waitFor(condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}
