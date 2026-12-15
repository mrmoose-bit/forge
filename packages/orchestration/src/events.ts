import { redact } from "@forge/shared";

/**
 * The closed catalogue of progress events the orchestrator emits. The
 * database adds `request.received`, `state.changed`, `cancel.requested`,
 * `approval.granted` and `session.recovered` itself.
 */
export const EVENT_TYPES = [
  "request.received",
  "state.changed",
  "session.claimed",
  "session.resumed",
  "session.recovered",
  "session.requeued",
  "analysis.started",
  "analysis.completed",
  "architect.started",
  "blueprint.generated",
  "blueprint.validated",
  "blueprint.persisted",
  "approval.requested",
  "approval.granted",
  "planner.started",
  "plan.generated",
  "plan.validated",
  "tasks.created",
  "session.ready",
  "session.failed",
  "cancel.requested",
  "session.cancelled",
  "ai.call",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const MAX_STRING = 300;
const MAX_ITEMS = 25;
const MAX_DEPTH = 4;

/**
 * Event data is structured metadata (counts, ids, codes, provider/model,
 * usage). This bounds its size and runs it through the shared secret
 * redactor, as a second line of defence: callers already never put prompts,
 * model output or credentials in events.
 */
export function sanitizeEventData(data: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!data) return {};
  return redact(bound(data, 0)) as Record<string, unknown>;
}

function bound(value: unknown, depth: number): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((v) => bound(v, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `… ${value.length - MAX_ITEMS} more`] : items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, MAX_ITEMS)) if (v !== undefined) out[k] = bound(v, depth + 1);
    return out;
  }
  return undefined;
}

export function boundMessage(message: string): string {
  const trimmed = message.trim() || "Event";
  return trimmed.length > 500 ? `${trimmed.slice(0, 497)}…` : trimmed;
}
