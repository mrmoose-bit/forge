import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { createAIService } from "@forge/ai-providers";
import { Orchestrator } from "@forge/orchestration";
import { createLogger } from "@forge/shared";
import { parseWorkerEnv } from "@forge/shared/env";
import { PgAIBudget } from "./budget";
import { createPool } from "./db";
import { Worker } from "./worker";

/**
 * FORGE worker entry point: `pnpm --filter @forge/worker start`.
 * Reads configuration from the environment (see docs/ENVIRONMENT.md).
 */
async function main(): Promise<void> {
  const env = parseWorkerEnv(process.env);
  const logger = createLogger({ level: env.LOG_LEVEL, base: { service: "forge-worker" } });
  const workerId = env.FORGE_WORKER_ID ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  // Pool: one connection per concurrent session plus heartbeats/recovery.
  const pool = createPool(env.DATABASE_URL, env.FORGE_WORKER_CONCURRENCY * 2 + 2);
  const ai = createAIService(env, { onCall: (record) => logger.info("ai.call", { ...record }) });
  if (ai.registry.ids().length === 0) {
    logger.warn("worker.no_providers", { note: "No AI provider is configured; sessions will fail with NOT_CONFIGURED." });
  }
  const maxTokens = env.FORGE_AI_MAX_OUTPUT_TOKENS;
  const orchestrator = new Orchestrator({
    ai,
    budget: new PgAIBudget(pool, env.FORGE_RATE_LIMIT_AI_CALLS_PER_HOUR),
    limits: {
      analysisMaxOutputTokens: Math.min(4096, maxTokens),
      blueprintMaxOutputTokens: maxTokens,
      planMaxOutputTokens: maxTokens,
    },
    logger: logger.child({ component: "orchestrator" }),
  });
  const worker = new Worker({
    pool,
    orchestrator,
    workerId,
    concurrency: env.FORGE_WORKER_CONCURRENCY,
    pollIntervalMs: env.FORGE_WORKER_POLL_INTERVAL_MS,
    leaseSeconds: env.FORGE_WORKER_LEASE_SECONDS,
    heartbeatMs: env.FORGE_WORKER_HEARTBEAT_MS,
    sessionTimeoutMs: env.FORGE_SESSION_TIMEOUT_MS,
    logger,
  });

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("worker.shutdown", { signal });
    void worker
      .stop()
      .then(() => pool.end())
      .then(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  worker.start();
}

main().catch((error: unknown) => {
  // Configuration errors name variables only, never values.
  process.stderr.write(`forge-worker failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
