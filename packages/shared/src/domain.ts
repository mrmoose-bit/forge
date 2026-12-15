/**
 * Domain vocabulary shared between the platform, orchestration and runtimes.
 * These mirror enum-like CHECK constraints and triggers in supabase/migrations.
 */
export const PROJECT_TYPES = ["web", "3d", "simulation", "data", "hybrid"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];

/**
 * Generation session states (Milestone 2: understanding → blueprint → plan).
 * Later milestones add code generation, build and test states together with
 * their transitions; a state is only listed once something can enter it.
 */
export const GENERATION_SESSION_STATES = [
  "QUEUED",
  "ANALYZING",
  "ARCHITECTING",
  "VALIDATING_BLUEPRINT",
  "WAITING_FOR_APPROVAL",
  "PLANNING",
  "VALIDATING_PLAN",
  "READY",
  "FAILED",
  "CANCELLED",
] as const;
export type GenerationSessionState = (typeof GENERATION_SESSION_STATES)[number];

export const TERMINAL_SESSION_STATES: readonly GenerationSessionState[] = ["READY", "FAILED", "CANCELLED"];

/** States in which a worker holds the session and is actively working on it. */
export const RUNNING_SESSION_STATES: readonly GenerationSessionState[] = [
  "ANALYZING",
  "ARCHITECTING",
  "VALIDATING_BLUEPRINT",
  "PLANNING",
  "VALIDATING_PLAN",
];

/**
 * The complete transition table. Mirrored by the
 * `generation_sessions_validate_transition` trigger in the database, so an
 * invalid transition is rejected even if application code is wrong.
 *
 * - `X → QUEUED` for running states is recovery of an abandoned session
 *   (expired worker lease), never a user action.
 * - `QUEUED → PLANNING` / `QUEUED → WAITING_FOR_APPROVAL` resume a recovered
 *   session whose blueprint was already validated and persisted.
 * - Terminal states have no outgoing transitions: a failed or cancelled
 *   session can only be followed by a new session.
 */
export const SESSION_TRANSITIONS: Readonly<Record<GenerationSessionState, readonly GenerationSessionState[]>> = {
  QUEUED: ["ANALYZING", "PLANNING", "WAITING_FOR_APPROVAL", "FAILED", "CANCELLED"],
  ANALYZING: ["ARCHITECTING", "QUEUED", "FAILED", "CANCELLED"],
  ARCHITECTING: ["VALIDATING_BLUEPRINT", "QUEUED", "FAILED", "CANCELLED"],
  VALIDATING_BLUEPRINT: ["PLANNING", "WAITING_FOR_APPROVAL", "QUEUED", "FAILED", "CANCELLED"],
  WAITING_FOR_APPROVAL: ["PLANNING", "FAILED", "CANCELLED"],
  PLANNING: ["VALIDATING_PLAN", "QUEUED", "FAILED", "CANCELLED"],
  VALIDATING_PLAN: ["READY", "QUEUED", "FAILED", "CANCELLED"],
  READY: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransition(from: GenerationSessionState, to: GenerationSessionState): boolean {
  return SESSION_TRANSITIONS[from].includes(to);
}

export function isTerminalState(state: GenerationSessionState): boolean {
  return TERMINAL_SESSION_STATES.includes(state);
}

export function isSessionState(value: unknown): value is GenerationSessionState {
  return typeof value === "string" && (GENERATION_SESSION_STATES as readonly string[]).includes(value);
}

/** Coarse status derived from the state (never stored, so it cannot drift). */
export type SessionStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled";

export function sessionStatus(state: GenerationSessionState): SessionStatus {
  switch (state) {
    case "QUEUED":
      return "queued";
    case "WAITING_FOR_APPROVAL":
      return "waiting";
    case "READY":
      return "succeeded";
    case "FAILED":
      return "failed";
    case "CANCELLED":
      return "cancelled";
    default:
      return "running";
  }
}

export const AGENT_ROLES = ["architect", "planner", "builder", "debugger", "tester", "conversation"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
