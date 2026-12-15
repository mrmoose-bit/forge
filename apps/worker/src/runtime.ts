import type { AIService } from "@forge/ai-core";
import { createAIService } from "@forge/ai-providers";
import { Orchestrator } from "@forge/orchestration";
import type { Logger } from "@forge/shared";
import type { WorkerEnv } from "@forge/shared/env";
import { PgAIBudget } from "./budget";
import type { Pool } from "./db";

/**
 * The production wiring of the AI service and orchestrator, shared by the
 * worker entry point and the opt-in real-model validation so the latter
 * exercises exactly what production runs.
 */
export function createProductionAI(env: WorkerEnv, logger: Logger): AIService {
  return createAIService(env, { onCall: (record) => logger.info("ai.call", { ...record }) });
}

export function createProductionOrchestrator(env: WorkerEnv, pool: Pool, ai: AIService, logger: Logger): Orchestrator {
  const maxTokens = env.FORGE_AI_MAX_OUTPUT_TOKENS;
  return new Orchestrator({
    ai,
    budget: new PgAIBudget(pool, env.FORGE_RATE_LIMIT_AI_CALLS_PER_HOUR),
    limits: {
      analysisMaxOutputTokens: Math.min(4096, maxTokens),
      blueprintMaxOutputTokens: maxTokens,
      planMaxOutputTokens: maxTokens,
    },
    logger: logger.child({ component: "orchestrator" }),
  });
}
