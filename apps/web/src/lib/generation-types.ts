import type { GenerationSessionState, SessionStatus } from "@forge/shared";
import type { Blueprint, Plan } from "@forge/validation";

/**
 * Client-safe views of persisted orchestration data, returned by the
 * generation API and rendered by the Studio. No lease tokens, worker ids or
 * other internals.
 */
export interface GenerationSessionView {
  id: string;
  projectId: string;
  prompt: string;
  state: GenerationSessionState;
  status: SessionStatus;
  provider: string | null;
  model: string | null;
  selectionSource: string | null;
  reviewBlueprint: boolean;
  approvedAt: string | null;
  cancelRequested: boolean;
  cancelRequestedAt: string | null;
  error: { code: string; message: string; stage?: string; retryable?: boolean; details?: Record<string, unknown> } | null;
  attempt: number;
  maxAttempts: number;
  blueprintId: string | null;
  planId: string | null;
  lastEventSeq: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface GenerationEventView {
  seq: number;
  type: string;
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface BlueprintView {
  id: string;
  version: number;
  schemaVersion: number;
  createdAt: string;
  blueprint: Blueprint;
}

export interface PlanView {
  id: string;
  version: number;
  createdAt: string;
  plan: Plan;
}

export interface TaskView {
  id: string;
  key: string;
  title: string;
  description: string;
  type: string | null;
  complexity: string | null;
  status: string;
  dependsOn: string[];
  order: number;
  group: number | null;
  attempts: number;
  maxAttempts: number;
  expectedOutputs: string[];
  acceptanceCriteria: string[];
  blueprintRefs: string[];
}
