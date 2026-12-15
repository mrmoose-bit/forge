/**
 * Domain vocabulary shared between the platform, orchestration and runtimes.
 * These mirror enum-like CHECK constraints in supabase/migrations.
 */
export const PROJECT_TYPES = ["web", "3d", "simulation", "data", "hybrid"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];

export const GENERATION_SESSION_STATES = [
  "QUEUED",
  "ANALYZING",
  "PLANNING",
  "GENERATING",
  "BUILDING",
  "TESTING",
  "READY",
  "FAILED",
  "CANCELLED",
  "WAITING_FOR_APPROVAL",
] as const;
export type GenerationSessionState = (typeof GENERATION_SESSION_STATES)[number];

export const TERMINAL_SESSION_STATES: readonly GenerationSessionState[] = ["READY", "FAILED", "CANCELLED"];

export const AGENT_ROLES = ["architect", "planner", "builder", "debugger", "tester", "conversation"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
