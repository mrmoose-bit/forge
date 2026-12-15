import type { GenerationSessionState } from "@forge/shared";
import type { GenerationEventView, GenerationSessionView } from "@/lib/generation-types";

export const STATE_LABELS: Record<GenerationSessionState, string> = {
  QUEUED: "Queued",
  ANALYZING: "Analyzing requirements",
  ARCHITECTING: "Designing architecture",
  VALIDATING_BLUEPRINT: "Validating blueprint",
  WAITING_FOR_APPROVAL: "Waiting for approval",
  PLANNING: "Planning tasks",
  VALIDATING_PLAN: "Validating plan",
  READY: "Ready",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

export type StageStatus = "done" | "active" | "pending" | "failed" | "cancelled";

export interface StageRow {
  state: GenerationSessionState;
  label: string;
  status: StageStatus;
  /** Measured from persisted state-change events; absent until known. */
  durationMs?: number;
}

/**
 * Derive the stage list from the session's persisted state and its
 * state-change events. No percentages or estimates: a stage is done,
 * active, failed/cancelled, or not reached.
 */
export function stageRows(session: GenerationSessionView, events: GenerationEventView[]): StageRow[] {
  const order: GenerationSessionState[] = [
    "QUEUED",
    "ANALYZING",
    "ARCHITECTING",
    "VALIDATING_BLUEPRINT",
    ...(session.reviewBlueprint ? (["WAITING_FOR_APPROVAL"] as const) : []),
    "PLANNING",
    "VALIDATING_PLAN",
    "READY",
  ];
  const terminalFailure = session.state === "FAILED" || session.state === "CANCELLED";
  const stopState = terminalFailure ? (session.error?.stage as GenerationSessionState | undefined) : session.state;
  const currentIndex = stopState ? order.indexOf(stopState) : -1;

  // Entry time of each state from the ordered state.changed events.
  const entered = new Map<string, number>([["QUEUED", Date.parse(session.createdAt)]]);
  const changes = events.filter((e) => e.type === "state.changed");
  for (const e of changes) entered.set(String(e.data.to), Date.parse(e.createdAt));
  const durationOf = (state: GenerationSessionState): number | undefined => {
    const start = entered.get(state);
    if (start === undefined) return undefined;
    const next = changes.find((e) => e.data.from === state);
    return next ? Date.parse(next.createdAt) - start : undefined;
  };

  return order.map((state, i) => {
    let status: StageStatus = "pending";
    if (session.state === "READY") status = "done";
    else if (i < currentIndex) status = "done";
    else if (i === currentIndex) status = terminalFailure ? (session.state === "FAILED" ? "failed" : "cancelled") : "active";
    const durationMs = status === "done" ? durationOf(state) : undefined;
    return { state, label: STATE_LABELS[state], status, ...(durationMs !== undefined ? { durationMs } : {}) };
  });
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} m ${Math.round(s % 60)} s`;
}
