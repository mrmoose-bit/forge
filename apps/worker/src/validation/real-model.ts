/**
 * Opt-in validation of the M2 pipeline against a REAL hosted model.
 *
 *   FORGE_VALIDATION_DATABASE_URL=postgres://… GEMINI_API_KEY=… pnpm validate:real [--out dir] [--only A,B,C,F1,…]
 *
 * - Makes billable requests (a bounded number; see SCENARIOS / FAILURES).
 * - Needs a DISPOSABLE database with FORGE's migrations applied (it creates
 *   users, projects and sessions there; it never deletes anything).
 * - Runs exactly the production wiring (runtime.ts): the real Gemini adapter,
 *   AIService policy, orchestrator limits, Postgres store, worker and queue.
 * - Every verdict comes from data read back from the database and validated
 *   again here (`inspect`), never from the orchestrator's return value.
 * - Fault injection (F1, F2) wraps the real provider and corrupts responses it
 *   really returned; it is labelled as such in the report.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:http";
import { ProviderRegistry, type AIProvider, type AIService, type CallRecord, type GenerateInput, type GenerateResult } from "@forge/ai-core";
import { createAIService, GeminiProvider } from "@forge/ai-providers";
import { createLogger, isTerminalState, type Logger } from "@forge/shared";
import { parseWorkerEnv, type WorkerEnv } from "@forge/shared/env";
import {
  analyzeTaskGraph,
  blueprintRefIds,
  blueprintSemanticIssues,
  parseBlueprint,
  parsePlan,
  requestAnalysisSchema,
  type Blueprint,
  type Plan,
} from "@forge/validation";
import pg from "pg";
import { createProductionOrchestrator } from "../runtime";
import { Worker } from "../worker";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const argValue = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const OUT = resolve(argValue("--out") ?? "real-model-report");
const ONLY = argValue("--only")?.split(",").map((s) => s.trim().toUpperCase());
const selected = (id: string) => !ONLY || ONLY.includes(id);

const DB_URL = process.env.FORGE_VALIDATION_DATABASE_URL;
if (!DB_URL) {
  process.stderr.write("FORGE_VALIDATION_DATABASE_URL is required (a disposable database with migrations applied).\n");
  process.exit(2);
}
const env: WorkerEnv = parseWorkerEnv({ ...process.env, DATABASE_URL: DB_URL });
if (!env.GEMINI_API_KEY) {
  process.stderr.write("GEMINI_API_KEY is not set: this validation needs a real Gemini key.\n");
  process.exit(2);
}

const PROVIDER = "gemini";
/**
 * Harness self-test ONLY: points the Gemini adapter at a local fake endpoint so
 * the harness itself can be debugged without spending real requests. Results
 * of a self-test say nothing about model quality and are marked as such.
 */
const SELFTEST_URL = process.env.FORGE_VALIDATION_SELFTEST_GEMINI_URL;
const WORKER_DIR = resolve(import.meta.dirname, "../..");
const pool = new pg.Pool({ connectionString: DB_URL, max: 10 });
const callLog: (CallRecord & { at: string })[] = [];
const logLines: string[] = [];
const logger: Logger = createLogger({
  level: "info",
  base: { service: "forge-real-model" },
  sink: (line) => logLines.push(line),
});

/** Production AIService, plus a record of every call for the statistics. */
function productionAI(registry?: ProviderRegistry): AIService {
  const effective = registry ?? (SELFTEST_URL ? registryWith(geminiProvider()) : undefined);
  return createAIService(env, {
    ...(effective ? { registry: effective } : {}),
    onCall: (record) => {
      callLog.push({ ...record, at: new Date().toISOString() });
      logger.info("ai.call", { ...record });
    },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Database helpers (same paths as the web app: RLS-checked user inserts)
// ---------------------------------------------------------------------------

async function asUser<T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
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

async function createUser(): Promise<string> {
  const id = randomUUID();
  await pool.query("insert into auth.users (id, email) values ($1, $2)", [id, `validation-${id.slice(0, 8)}@example.test`]);
  return id;
}

async function createProject(userId: string, name: string, description = ""): Promise<string> {
  return asUser(userId, async (c) => {
    const { rows } = await c.query<{ id: string }>("insert into public.projects (name, description) values ($1, $2) returning id", [name, description]);
    return rows[0]!.id;
  });
}

async function enqueue(userId: string, projectId: string, prompt: string, model: string): Promise<string> {
  return asUser(userId, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `insert into public.generation_sessions (project_id, prompt, provider, model, selection_source)
       values ($1, $2, $3, $4, 'explicit') returning id`,
      [projectId, prompt, PROVIDER, model],
    );
    return rows[0]!.id;
  });
}

async function requestCancel(userId: string, sessionId: string): Promise<boolean> {
  return asUser(userId, async (c) => {
    const { rows } = await c.query<{ ok: boolean }>("select public.request_generation_cancel($1) as ok", [sessionId]);
    return rows[0]!.ok;
  });
}

async function sessionRow(id: string) {
  const { rows } = await pool.query(
    `select id, project_id, state, provider, model, attempt_count, error, blueprint_id, plan_id,
            created_at, started_at, finished_at, cancel_requested
       from public.generation_sessions where id = $1`,
    [id],
  );
  return rows[0];
}

async function waitForState(id: string, predicate: (state: string) => boolean, timeoutMs: number): Promise<string> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const row = await sessionRow(id);
    if (predicate(row.state)) return row.state;
    if (Date.now() > end) throw new Error(`Timed out waiting on session ${id} (state ${row.state}).`);
    await sleep(250);
  }
}

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

function inProcessWorker(ai: AIService, overrides: Partial<{ leaseSeconds: number; heartbeatMs: number }> = {}): Worker {
  return new Worker({
    pool,
    orchestrator: createProductionOrchestrator(env, pool, ai, logger),
    workerId: `validation-${randomUUID().slice(0, 6)}`,
    concurrency: 1,
    pollIntervalMs: 250,
    leaseSeconds: overrides.leaseSeconds ?? env.FORGE_WORKER_LEASE_SECONDS,
    heartbeatMs: overrides.heartbeatMs ?? env.FORGE_WORKER_HEARTBEAT_MS,
    sessionTimeoutMs: env.FORGE_SESSION_TIMEOUT_MS,
    logger: logger,
  });
}

/** Run one session to a terminal state on an in-process production worker. */
async function runToTerminal(id: string, ai: AIService = productionAI(), timeoutMs = 600_000): Promise<string> {
  const worker = inProcessWorker(ai);
  worker.start();
  try {
    return await waitForState(id, (s) => isTerminalState(s as never), timeoutMs);
  } finally {
    await worker.stop();
  }
}

/** The real worker binary (src/main.ts) as a child process. */
function spawnWorker(id: string, extraEnv: Record<string, string>): ChildProcess {
  // `node --import tsx` keeps the worker in ONE process, so SIGKILL really
  // kills it (the tsx CLI would fork a child that survives the signal).
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: WORKER_DIR,
    env: { ...process.env, DATABASE_URL: DB_URL, FORGE_WORKER_ID: id, LOG_LEVEL: "info", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => logLines.push(...d.toString().trim().split("\n").map((l) => `[${id}] ${l}`)));
  child.stderr?.on("data", (d: Buffer) => logLines.push(`[${id}:stderr] ${d.toString().trim()}`));
  return child;
}

// ---------------------------------------------------------------------------
// Independent inspection of persisted results
// ---------------------------------------------------------------------------

type Inspection = Awaited<ReturnType<typeof inspect>>;

async function inspect(id: string) {
  const session = await sessionRow(id);
  const { rows: events } = await pool.query<{ seq: number; type: string; message: string; data: Record<string, unknown> }>(
    "select seq, type, message, data from public.generation_events where session_id = $1 order by seq",
    [id],
  );
  const { rows: executions } = await pool.query<{
    role: string;
    attempt: number;
    status: string;
    input_tokens: number | null;
    output_tokens: number | null;
    latency_ms: number | null;
    summary: Record<string, unknown>;
    error: Record<string, unknown> | null;
  }>(
    `select role, attempt, status, input_tokens, output_tokens, latency_ms, summary, error
       from public.agent_executions where session_id = $1 order by started_at`,
    [id],
  );
  const { rows: analysisRows } = await pool.query<{ analysis: unknown }>("select analysis from public.generation_sessions where id = $1", [id]);

  const problems: string[] = [];
  const seqs = events.map((e) => e.seq);
  if (!seqs.every((s, i) => s === i + 1)) problems.push("event sequence has gaps");

  let analysis: ReturnType<typeof requestAnalysisSchema.parse> | undefined;
  if (analysisRows[0]?.analysis) {
    const parsed = requestAnalysisSchema.safeParse(analysisRows[0].analysis);
    if (parsed.success) analysis = parsed.data;
    else problems.push("persisted analysis does not validate");
  }

  let blueprint: { id: string; version: number; parentId: string | null; content: Blueprint } | undefined;
  if (session.blueprint_id) {
    const { rows } = await pool.query("select id, version, parent_id, content from public.blueprints where id = $1", [session.blueprint_id]);
    try {
      const content = parseBlueprint(rows[0].content);
      const semantic = blueprintSemanticIssues(content);
      if (semantic.length) problems.push(`blueprint semantic issues: ${semantic.map((i) => i.message).join("; ")}`);
      blueprint = { id: rows[0].id, version: rows[0].version, parentId: rows[0].parent_id, content };
    } catch (error) {
      problems.push(`persisted blueprint does not validate: ${(error as Error).message}`);
    }
  }

  let plan: { id: string; version: number; content: Plan } | undefined;
  let tasks: { key: string; status: string; depends_on: string[]; blueprint_refs: string[]; acceptance_criteria: string[] }[] = [];
  if (session.plan_id) {
    const { rows } = await pool.query("select id, version, content from public.implementation_plans where id = $1", [session.plan_id]);
    try {
      plan = { id: rows[0].id, version: rows[0].version, content: parsePlan(rows[0].content) };
    } catch (error) {
      problems.push(`persisted plan does not validate: ${(error as Error).message}`);
    }
    tasks = (
      await pool.query(
        `select key, status, depends_on, blueprint_refs, acceptance_criteria
           from public.generation_tasks where session_id = $1 order by order_index`,
        [id],
      )
    ).rows;
    // The persisted task rows on their own must form a valid graph.
    const graph = analyzeTaskGraph(tasks.map((t) => ({ id: t.key, dependsOn: t.depends_on })));
    if (!graph.ok) problems.push(`persisted task rows do not form a valid graph: ${JSON.stringify(graph.issues).slice(0, 300)}`);
    if (plan) {
      if (plan.content.metadata.blueprintId !== session.blueprint_id) problems.push("plan is linked to a different blueprint");
      const planKeys = plan.content.executionOrder.join(",");
      if (tasks.map((t) => t.key).join(",") !== planKeys) problems.push("task rows differ from the plan's execution order");
      if (tasks.some((t) => t.status !== "pending")) problems.push("tasks are not all pending");
      if (blueprint) {
        const refs = blueprintRefIds(blueprint.content);
        const unknown = tasks.flatMap((t) => t.blueprint_refs.filter((r) => !refs.has(r)));
        if (unknown.length) problems.push(`tasks reference unknown blueprint ids: ${unknown.join(", ")}`);
      }
    }
  }
  if (session.state === "READY" && (!blueprint || !plan || tasks.length === 0)) problems.push("READY without a valid blueprint, plan and tasks");

  const durationMs = session.finished_at ? new Date(session.finished_at).getTime() - new Date(session.created_at).getTime() : null;
  return { session, events, executions, analysis, blueprint, plan, tasks, problems, durationMs };
}

/** Facts for a quality assessment; judgement is left to the reader of the report. */
function blueprintFacts(bp: Blueprint) {
  const f = bp.functional;
  const ui = bp.interface;
  const references = f.dataModels.flatMap((m) =>
    m.fields.filter((x) => x.references).map((x) => `${m.id}.${x.name} → ${x.references}`),
  );
  const runtime = bp.runtime;
  return {
    name: bp.identity.name,
    category: bp.identity.category,
    runtime: runtime.kind,
    runtimeDetail:
      runtime.kind === "3d"
        ? { cameraModel: runtime.cameraModel, physics: runtime.physics, objects: runtime.objects.map((o) => o.id), assets: runtime.assets.map((a) => `${a.id}:${a.kind}`) }
        : runtime,
    pages: ui.pages.map((p) => `${p.id} ${p.route ?? ""}`.trim()),
    components: ui.components.length,
    componentKinds: countBy(ui.components.map((c) => c.kind)),
    interactions: ui.interactions.length,
    navigation: ui.navigation.items.map((i) => i.page),
    features: f.features.map((x) => `${x.id} (${x.priority})`),
    workflows: f.workflows.map((w) => w.id),
    dataModels: f.dataModels.map((m) => `${m.id} [${m.fields.length} fields]`),
    references,
    stores: f.state.stores.map((s) => s.id),
    subsystems: bp.architecture.subsystems.map((s) => s.id),
    libraries: bp.architecture.libraries.map((l) => l.name),
    storage: bp.architecture.data.storage,
    integrations: bp.architecture.integrations.map((i) => i.name),
  };
}

function planFacts(plan: Plan, bp: Blueprint | undefined) {
  const tasks = plan.tasks;
  const refs = new Set(tasks.flatMap((t) => t.blueprintRefs));
  const must = bp?.functional.features.filter((f) => f.priority === "must").map((f) => f.id) ?? [];
  const pages = bp?.interface.pages.map((p) => p.id) ?? [];
  const models = bp?.functional.dataModels.map((m) => m.id) ?? [];
  const uncovered = (ids: string[]) => ids.filter((id) => !refs.has(id));
  return {
    tasks: tasks.length,
    levels: plan.parallelGroups.length,
    maxParallel: Math.max(...plan.parallelGroups.map((g) => g.length)),
    types: countBy(tasks.map((t) => t.type)),
    first: plan.executionOrder[0],
    avgAcceptanceCriteria: round(avg(tasks.map((t) => t.acceptanceCriteria.length))),
    avgDescriptionChars: Math.round(avg(tasks.map((t) => t.description.length))),
    tasksWithoutBlueprintRefs: tasks.filter((t) => t.blueprintRefs.length === 0).map((t) => t.id),
    mustFeaturesNotCovered: uncovered(must),
    pagesNotCovered: uncovered(pages),
    dataModelsNotCovered: uncovered(models),
    risks: plan.risks.length,
    order: plan.executionOrder,
  };
}

function callStats(i: Inspection) {
  return i.executions.map((e) => ({
    role: e.role,
    step: e.summary.step,
    status: e.status,
    attempts: e.attempt,
    inputTokens: e.input_tokens,
    outputTokens: e.output_tokens,
    latencyMs: e.latency_ms,
    ...(e.error ? { error: e.error } : {}),
  }));
}

function summarize(i: Inspection) {
  const executions = callStats(i);
  const sum = (k: "inputTokens" | "outputTokens") => executions.reduce((a, e) => a + (e[k] ?? 0), 0);
  const blueprintCall = executions.find((e) => e.step === "blueprint");
  const planCall = executions.find((e) => e.step === "plan");
  return {
    sessionId: i.session.id,
    finalState: i.session.state,
    provider: i.session.provider,
    model: i.session.model,
    attempt: i.session.attempt_count,
    durationMs: i.durationMs,
    roleCalls: executions.length,
    modelRequests: executions.reduce((a, e) => a + (e.attempts ?? 0), 0),
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    blueprintFirstAttempt: blueprintCall ? blueprintCall.status === "succeeded" && blueprintCall.attempts === 1 : null,
    correctionsNeeded: executions.filter((e) => (e.attempts ?? 1) > 1).map((e) => `${e.step}:${e.attempts}`),
    plannerValidGraph: planCall?.status === "succeeded" && i.plan !== undefined && !i.problems.some((p) => p.includes("graph")),
    error: i.session.error,
    independentChecks: i.problems.length === 0 ? "passed" : i.problems,
    executions,
    revision: i.events.find((e) => e.type === "blueprint.validated")?.data.revision,
  };
}

// ---------------------------------------------------------------------------
// Fault injection around the REAL provider
// ---------------------------------------------------------------------------

type Corruption = (text: string, call: { schema: string | undefined; index: number }) => string | undefined;

class FaultInjectingProvider implements AIProvider {
  readonly id: string;
  readonly label: string;
  readonly features: AIProvider["features"];
  readonly defaultModel: string | undefined;
  readonly corrupted: { schema: string | undefined; index: number }[] = [];
  private readonly counts = new Map<string, number>();

  constructor(
    private readonly inner: AIProvider,
    private readonly corrupt: Corruption,
  ) {
    this.id = inner.id;
    this.label = inner.label;
    this.features = inner.features;
    this.defaultModel = inner.defaultModel;
  }

  async generate(input: GenerateInput): Promise<GenerateResult> {
    const result = await this.inner.generate(input);
    const schema = input.responseFormat?.type === "json" ? input.responseFormat.name : undefined;
    const index = (this.counts.get(schema ?? "") ?? 0) + 1;
    this.counts.set(schema ?? "", index);
    const replaced = this.corrupt(result.text, { schema, index });
    if (replaced === undefined) return result;
    this.corrupted.push({ schema, index });
    return { ...result, text: replaced };
  }
  stream(input: GenerateInput) {
    return this.inner.stream(input);
  }
  generateStructured: AIProvider["generateStructured"] = (input) => this.inner.generateStructured(input);
  listModels(signal?: AbortSignal) {
    return this.inner.listModels(signal);
  }
  checkHealth(signal?: AbortSignal) {
    return this.inner.checkHealth(signal);
  }
}

function geminiProvider(baseUrl?: string): GeminiProvider {
  const url = baseUrl ?? SELFTEST_URL;
  return new GeminiProvider({ apiKey: env.GEMINI_API_KEY!, defaultModel: env.GEMINI_MODEL, ...(url ? { baseUrl: url } : {}) });
}

function registryWith(provider: AIProvider): ProviderRegistry {
  return new ProviderRegistry().register(provider);
}

/** A local HTTP endpoint that accepts requests and never answers. */
async function blackHole(): Promise<{ url: string; server: Server }> {
  const server = createServer(() => undefined);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return { url: `http://127.0.0.1:${address.port}`, server };
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

const PROMPTS = {
  A: "Design a project management application with user authentication, organizations, projects, tasks, task assignments, deadlines, task statuses, and an analytics dashboard. Include the data models, application pages, navigation, important user workflows, and required functionality.",
  B: "Design an interactive 3D solar system explorer. Users should be able to explore planets, control camera movement, adjust simulation speed, inspect planetary information, and interact with the environment. Include the 3D scene architecture, objects, interactions, UI panels, and relevant runtime configuration.",
  C: "Extend this application with team collaboration, task dependencies, activity history, and notifications.",
  SMALL: "A personal habit tracker: habits with a daily check-off, streak counts and a simple weekly overview.",
};

const report: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  provider: PROVIDER,
  policy: {
    requestTimeoutMs: env.FORGE_AI_REQUEST_TIMEOUT_MS,
    maxRetries: env.FORGE_AI_MAX_RETRIES,
    maxOutputTokens: env.FORGE_AI_MAX_OUTPUT_TOKENS,
    maxCorrections: 2,
  },
  scenarios: {},
};
const scenarios = report.scenarios as Record<string, unknown>;

function save(name: string, value: unknown) {
  writeFileSync(join(OUT, name), `${JSON.stringify(value, null, 2)}\n`);
}

async function scenario(id: string, title: string, fn: () => Promise<Record<string, unknown>>) {
  if (!selected(id)) return;
  process.stdout.write(`\n▶ ${id} — ${title}\n`);
  const started = Date.now();
  try {
    const result = await fn();
    scenarios[id] = { title, wallMs: Date.now() - started, ...result };
    const label = result.verdict === "pass" ? "PASS" : result.verdict === "skipped" ? "SKIP" : "FAIL";
    process.stdout.write(`  ${label} ${JSON.stringify(result.checks ?? result.reason ?? {})}\n`);
  } catch (error) {
    scenarios[id] = { title, wallMs: Date.now() - started, verdict: "error", error: String((error as Error)?.stack ?? error) };
    process.stdout.write(`  ERROR ${(error as Error).message}\n`);
  }
  save("report.json", report);
}

const verdict = (checks: Record<string, boolean>) => (Object.values(checks).every(Boolean) ? "pass" : "fail");

async function main() {
  mkdirSync(OUT, { recursive: true });
  const ai = productionAI();
  const model = ai.select({ provider: PROVIDER }).model;
  report.model = model;
  if (SELFTEST_URL) report.selfTest = "HARNESS SELF-TEST against a fake endpoint: not a real model, results prove nothing about model quality";
  process.stdout.write(`Real-model validation: ${PROVIDER} / ${model}\nReport: ${OUT}\n`);

  const user = await createUser();
  const projectA = await createProject(user, "Project management", "Validation scenario A/C");

  await scenario("A", "Full-stack application architecture", async () => {
    const id = await enqueue(user, projectA, PROMPTS.A, model);
    await runToTerminal(id, ai);
    const i = await inspect(id);
    save("A-blueprint.json", i.blueprint?.content);
    save("A-plan.json", i.plan?.content);
    save("A-analysis.json", i.analysis);
    const checks = {
      ready: i.session.state === "READY",
      independentlyValid: i.problems.length === 0,
      webRuntime: i.blueprint?.content.runtime.kind === "web",
      hasReferences: (i.blueprint ? blueprintFacts(i.blueprint.content).references.length : 0) > 0,
    };
    return {
      verdict: verdict(checks),
      checks,
      stats: summarize(i),
      ...(i.blueprint ? { blueprint: blueprintFacts(i.blueprint.content) } : {}),
      ...(i.plan ? { plan: planFacts(i.plan.content, i.blueprint?.content) } : {}),
      analysis: i.analysis,
    };
  });

  await scenario("B", "3D experience architecture", async () => {
    const projectB = await createProject(user, "Solar system explorer", "Validation scenario B");
    const id = await enqueue(user, projectB, PROMPTS.B, model);
    await runToTerminal(id, ai);
    const i = await inspect(id);
    save("B-blueprint.json", i.blueprint?.content);
    save("B-plan.json", i.plan?.content);
    save("B-analysis.json", i.analysis);
    const runtime = i.blueprint?.content.runtime;
    const is3d = runtime?.kind === "3d" || (runtime?.kind === "hybrid" && runtime.primary === "3d");
    const checks = { ready: i.session.state === "READY", independentlyValid: i.problems.length === 0, threeDRuntime: Boolean(is3d) };
    return {
      verdict: verdict(checks),
      checks,
      stats: summarize(i),
      ...(i.blueprint ? { blueprint: blueprintFacts(i.blueprint.content) } : {}),
      ...(i.plan ? { plan: planFacts(i.plan.content, i.blueprint?.content) } : {}),
      analysis: i.analysis,
    };
  });

  await scenario("C", "Blueprint revision of scenario A's project", async () => {
    const before = (await pool.query("select current_blueprint_id from public.projects where id = $1", [projectA])).rows[0];
    if (!before.current_blueprint_id) throw new Error("Scenario A did not leave a current blueprint; C needs it.");
    const id = await enqueue(user, projectA, PROMPTS.C, model);
    await runToTerminal(id, ai);
    const i = await inspect(id);
    save("C-blueprint.json", i.blueprint?.content);
    save("C-plan.json", i.plan?.content);
    const { rows: versions } = await pool.query(
      "select id, version, parent_id, content from public.blueprints where project_id = $1 order by version",
      [projectA],
    );
    const previousReadable = versions.slice(0, -1).every((v) => {
      try {
        parseBlueprint(v.content);
        return true;
      } catch {
        return false;
      }
    });
    const v1 = versions[0] ? parseBlueprint(versions[0].content) : undefined;
    const v1Ids = v1 ? blueprintRefIds(v1) : new Set<string>();
    const v2Ids = i.blueprint ? blueprintRefIds(i.blueprint.content) : new Set<string>();
    const kept = [...v1Ids].filter((x) => v2Ids.has(x));
    const added = [...v2Ids].filter((x) => !v1Ids.has(x));
    const text = JSON.stringify(i.blueprint?.content.functional ?? {}).toLowerCase();
    const requested = {
      collaboration: /collaborat|team|comment|mention/.test(text),
      taskDependencies: /depend|blocked|blocking|predecessor/.test(text),
      activityHistory: /activity|history|audit/.test(text),
      notifications: /notif/.test(text),
    };
    const after = (await pool.query("select current_blueprint_id from public.projects where id = $1", [projectA])).rows[0];
    const checks = {
      ready: i.session.state === "READY",
      independentlyValid: i.problems.length === 0,
      newVersion: i.blueprint?.version === versions.at(-1)?.version && (i.blueprint?.version ?? 0) >= 2,
      parentIsPrevious: i.blueprint?.parentId === before.current_blueprint_id,
      previousVersionsReadable: previousReadable,
      mostIdsPreserved: v1Ids.size > 0 && kept.length / v1Ids.size >= 0.8,
      requirementsIncorporated: Object.values(requested).every(Boolean),
      projectPointsAtNewVersion: after.current_blueprint_id === i.blueprint?.id,
    };
    return {
      verdict: verdict(checks),
      checks,
      stats: summarize(i),
      preservation: {
        v1Ids: v1Ids.size,
        kept: kept.length,
        keptRatio: round(kept.length / Math.max(v1Ids.size, 1)),
        removed: [...v1Ids].filter((x) => !v2Ids.has(x)),
        added,
      },
      requested,
      ...(i.blueprint ? { blueprint: blueprintFacts(i.blueprint.content) } : {}),
      ...(i.plan ? { plan: planFacts(i.plan.content, i.blueprint?.content) } : {}),
    };
  });

  // ----- Failure scenarios (bounded) -----

  const failureProject = await createProject(user, "Habit tracker", "Validation failure scenarios");

  await scenario("F1", "Invalid structured output, recovered by a real correction (fault-injected)", async () => {
    // The first REAL analysis response is cut in half (invalid JSON). The
    // correction loop must send the issue back and the model must fix it.
    const faulty = new FaultInjectingProvider(geminiProvider(), (text, c) =>
      c.schema === "request_analysis" && c.index === 1 ? text.slice(0, Math.floor(text.length / 2)) : undefined,
    );
    const id = await enqueue(user, failureProject, PROMPTS.SMALL, model);
    await runToTerminal(id, productionAI(registryWith(faulty)));
    const i = await inspect(id);
    const analysisCall = i.executions.find((e) => e.summary.step === "analysis");
    const checks = {
      corruptionInjected: faulty.corrupted.length === 1,
      correctedOnSecondAttempt: analysisCall?.attempt === 2 && analysisCall.status === "succeeded",
      ready: i.session.state === "READY",
      independentlyValid: i.problems.length === 0,
    };
    return { verdict: verdict(checks), checks, injected: faulty.corrupted, stats: summarize(i) };
  });

  await scenario("F2", "Invalid blueprint after all correction attempts (fault-injected)", async () => {
    // Every REAL blueprint response gets a page pointing at a component that
    // does not exist: structurally valid JSON, semantically invalid.
    const faulty = new FaultInjectingProvider(geminiProvider(), (text, c) => {
      if (c.schema !== "architecture_blueprint") return undefined;
      try {
        const value = JSON.parse(text);
        value.interface.pages[0].components = [...(value.interface.pages[0].components ?? []), "component-that-does-not-exist"];
        return JSON.stringify(value);
      } catch {
        return undefined;
      }
    });
    const id = await enqueue(user, failureProject, PROMPTS.SMALL, model);
    await runToTerminal(id, productionAI(registryWith(faulty)));
    const i = await inspect(id);
    const blueprintCall = i.executions.find((e) => e.summary.step === "blueprint");
    const checks = {
      failed: i.session.state === "FAILED",
      code: i.session.error?.code === "INVALID_MODEL_OUTPUT",
      boundedAttempts: blueprintCall?.attempt === 3 && faulty.corrupted.length === 3,
      issueNamed: JSON.stringify(i.session.error ?? {}).includes("component-that-does-not-exist"),
      noBlueprintPersisted: !i.session.blueprint_id,
      neverReady: !i.events.some((e) => e.type === "session.ready"),
    };
    return { verdict: verdict(checks), checks, error: i.session.error, stats: summarize(i) };
  });

  await scenario("F3", "Provider timeout (real Gemini host, deadline shorter than the call)", async () => {
    const shortEnv = { ...env, FORGE_AI_REQUEST_TIMEOUT_MS: 1500, FORGE_AI_MAX_RETRIES: 1 };
    const shortAI = createAIService(shortEnv, {
      ...(SELFTEST_URL ? { registry: registryWith(geminiProvider()) } : {}),
      onCall: (r) => callLog.push({ ...r, at: new Date().toISOString() }),
    });
    const id = await enqueue(user, failureProject, PROMPTS.A, model);
    await runToTerminal(id, shortAI);
    const i = await inspect(id);
    const checks = {
      failed: i.session.state === "FAILED",
      timeoutCode: i.session.error?.code === "TIMEOUT",
      retryableFlagged: i.session.error?.retryable === true,
      stoppedAtAnalysis: i.session.error?.stage === "ANALYZING",
      neverReady: !i.events.some((e) => e.type === "session.ready"),
    };
    return { verdict: verdict(checks), checks, error: i.session.error, stats: summarize(i) };
  });

  await scenario("F4", "Provider unavailable (Gemini adapter pointed at a closed port)", async () => {
    const unavailable = productionAI(registryWith(geminiProvider("http://127.0.0.1:9")));
    const id = await enqueue(user, failureProject, PROMPTS.SMALL, model);
    await runToTerminal(id, unavailable);
    const i = await inspect(id);
    const checks = {
      failed: i.session.state === "FAILED",
      unavailableCode: i.session.error?.code === "PROVIDER_UNAVAILABLE",
      sameProviderRecorded: i.session.provider === PROVIDER,
      neverReady: !i.events.some((e) => e.type === "session.ready"),
    };
    return { verdict: verdict(checks), checks, error: i.session.error, stats: summarize(i) };
  });

  await scenario("F4b", "Provider timeout (endpoint that never answers)", async () => {
    const hole = await blackHole();
    try {
      const shortEnv = { ...env, FORGE_AI_REQUEST_TIMEOUT_MS: 2000, FORGE_AI_MAX_RETRIES: 1 };
      const silent = createAIService(shortEnv, { registry: registryWith(geminiProvider(hole.url)) });
      const id = await enqueue(user, failureProject, PROMPTS.SMALL, model);
      await runToTerminal(id, silent);
      const i = await inspect(id);
      const checks = { failed: i.session.state === "FAILED", timeoutCode: i.session.error?.code === "TIMEOUT" };
      return { verdict: verdict(checks), checks, error: i.session.error, stats: summarize(i) };
    } finally {
      hole.server.closeAllConnections();
      hole.server.close();
    }
  });

  await scenario("F5", "Cancellation during a real AI request", async () => {
    const id = await enqueue(user, failureProject, PROMPTS.A, model);
    const worker = inProcessWorker(ai, { heartbeatMs: 1000, leaseSeconds: 10 });
    worker.start();
    let requestedAt: number;
    try {
      await waitForState(id, (s) => s === "ARCHITECTING", 120_000);
      await sleep(1500); // the blueprint request is in flight
      requestedAt = Date.now();
      await requestCancel(user, id);
      await waitForState(id, (s) => isTerminalState(s as never), 60_000);
    } finally {
      await worker.stop();
    }
    const cancelLatencyMs = Date.now() - requestedAt;
    const i = await inspect(id);
    const blueprintCall = i.executions.find((e) => e.summary.step === "blueprint");
    const checks = {
      cancelled: i.session.state === "CANCELLED",
      stage: i.session.error?.stage === "ARCHITECTING" || i.events.some((e) => e.type === "session.cancelled"),
      inFlightCallCancelled: blueprintCall?.status === "cancelled",
      noBlueprint: !i.session.blueprint_id,
      noTasks: i.tasks.length === 0,
      historyKept: i.events.some((e) => e.type === "cancel.requested"),
    };
    return { verdict: verdict(checks), checks, cancelLatencyMs, stats: summarize(i) };
  });

  await scenario("F6", "Worker crash (SIGKILL) and restart during a real generation", async () => {
    if (SELFTEST_URL) return { verdict: "skipped", reason: "self-test: spawned workers use the real provider configuration" };
    const id = await enqueue(user, failureProject, PROMPTS.SMALL, model);
    const workerEnv = { FORGE_WORKER_LEASE_SECONDS: "12", FORGE_WORKER_HEARTBEAT_MS: "2000", FORGE_WORKER_POLL_INTERVAL_MS: "500" };
    const first = spawnWorker("crash-1", workerEnv);
    let killedIn: string;
    try {
      killedIn = await waitForState(id, (s) => s === "ARCHITECTING" || s === "PLANNING" || isTerminalState(s as never), 120_000);
      first.kill("SIGKILL");
    } finally {
      if (first.exitCode === null) first.kill("SIGKILL");
    }
    const killedAt = Date.now();
    const second = spawnWorker("crash-2", workerEnv);
    let final: string;
    try {
      final = await waitForState(id, (s) => isTerminalState(s as never), 300_000);
    } finally {
      second.kill("SIGTERM");
      await sleep(1500);
      if (second.exitCode === null) second.kill("SIGKILL");
    }
    const i = await inspect(id);
    const checks = {
      killedMidRun: killedIn === "ARCHITECTING" || killedIn === "PLANNING",
      recovered: i.events.some((e) => e.type === "session.recovered"),
      secondAttempt: i.session.attempt_count === 2,
      ready: final === "READY",
      independentlyValid: i.problems.length === 0,
    };
    return { verdict: verdict(checks), checks, killedIn, recoveryMs: Date.now() - killedAt, stats: summarize(i) };
  });

  report.finishedAt = new Date().toISOString();
  report.totalModelCallsLogged = callLog.filter((c) => c.operation === "structured").length;
  report.calls = callLog;
  save("report.json", report);
  writeFileSync(join(OUT, "worker.log"), `${logLines.join("\n")}\n`);
  const results = Object.entries(scenarios).map(([k, v]) => `${k}: ${(v as { verdict: string }).verdict}`);
  process.stdout.write(`\n${results.join("\n")}\n`);
}

// ---------------------------------------------------------------------------

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}
function avg(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
function round(n: number): number {
  return Math.round(n * 100) / 100;
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`validation aborted: ${(error as Error)?.stack ?? String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
