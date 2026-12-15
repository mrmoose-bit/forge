"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  BlueprintView,
  GenerationEventView,
  GenerationSessionView,
  PlanView,
  TaskView,
} from "@/lib/generation-types";

type Envelope<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  let body: Envelope<T>;
  try {
    body = (await res.json()) as Envelope<T>;
  } catch {
    throw new ApiError("BAD_RESPONSE", `Unexpected response (${res.status}).`);
  }
  if (!body.ok) throw new ApiError(body.error.code, body.error.message);
  return body.data;
}

export type Connection = "idle" | "connecting" | "live" | "reconnecting" | "closed" | "unavailable";

export interface StartInput {
  prompt: string;
  provider?: string;
  reviewBlueprint: boolean;
}

/**
 * Client state for the project's current generation session. Everything
 * shown comes from persisted rows: the session, its ordered events (live via
 * SSE, resumable), and — once they exist — the validated blueprint, plan and
 * tasks. Nothing is simulated or estimated on the client.
 */
export function useGeneration(projectId: string, initial: GenerationSessionView | null) {
  const [session, setSession] = useState<GenerationSessionView | null>(initial);
  const [eventLog, setEventLog] = useState<{ sessionId: string | null; events: GenerationEventView[] }>({ sessionId: null, events: [] });
  const [connection, setConnection] = useState<{ sessionId: string | null; state: Connection }>({ sessionId: null, state: "idle" });
  const [blueprint, setBlueprint] = useState<BlueprintView | null>(null);
  const [planData, setPlanData] = useState<{ planId: string; plan: PlanView; tasks: TaskView[] } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const sessionId = session?.id ?? null;
  const events = eventLog.sessionId === sessionId ? eventLog.events : [];

  // Live progress over SSE. The browser resumes with Last-Event-ID after drops.
  useEffect(() => {
    if (!sessionId) return;
    const source = new EventSource(`/api/generations/${sessionId}/events/stream`);
    const mark = (state: Connection) => setConnection({ sessionId, state });
    source.onopen = () => mark("live");
    source.onerror = () => mark(source.readyState === EventSource.CLOSED ? "unavailable" : "reconnecting");
    source.addEventListener("progress", (e) => {
      const event = JSON.parse((e as MessageEvent<string>).data) as GenerationEventView;
      setEventLog((prev) => {
        const base = prev.sessionId === sessionId ? prev.events : [];
        if (base.some((x) => x.seq === event.seq)) return prev;
        return { sessionId, events: [...base, event].sort((a, b) => a.seq - b.seq) };
      });
    });
    source.addEventListener("session", (e) => {
      const next = JSON.parse((e as MessageEvent<string>).data) as GenerationSessionView;
      setSession((prev) => (prev && prev.id === next.id ? next : prev));
    });
    source.addEventListener("end", () => {
      source.close();
      mark("closed");
    });
    return () => source.close();
  }, [sessionId]);

  // Load the blueprint once the session has one.
  const blueprintId = session?.blueprintId ?? null;
  useEffect(() => {
    if (!sessionId || !blueprintId || blueprint?.id === blueprintId) return;
    let cancelled = false;
    api<{ blueprint: BlueprintView }>(`/api/generations/${sessionId}/blueprint`)
      .then((d) => !cancelled && setBlueprint(d.blueprint))
      .catch((e: Error) => !cancelled && setLoadError(e.message));
    return () => {
      cancelled = true;
    };
  }, [sessionId, blueprintId, blueprint?.id]);

  // Load the plan and tasks once the session has a plan.
  const planId = session?.planId ?? null;
  useEffect(() => {
    if (!sessionId || !planId || planData?.planId === planId) return;
    let cancelled = false;
    Promise.all([
      api<{ plan: PlanView }>(`/api/generations/${sessionId}/plan`),
      api<{ tasks: TaskView[] }>(`/api/generations/${sessionId}/tasks`),
    ])
      .then(([p, t]) => !cancelled && setPlanData({ planId, plan: p.plan, tasks: t.tasks }))
      .catch((e: Error) => !cancelled && setLoadError(e.message));
    return () => {
      cancelled = true;
    };
  }, [sessionId, planId, planData?.planId]);

  const start = useCallback(
    async (input: StartInput) => {
      const data = await api<{ session: GenerationSessionView }>(`/api/projects/${projectId}/generations`, {
        method: "POST",
        body: JSON.stringify(input),
      });
      setLoadError(null);
      setSession(data.session);
    },
    [projectId],
  );

  const act = useCallback(async (action: "cancel" | "approve") => {
    if (!sessionId) return;
    const data = await api<{ session: GenerationSessionView }>(`/api/generations/${sessionId}/${action}`, { method: "POST", body: "{}" });
    setSession(data.session);
  }, [sessionId]);

  return {
    session,
    events,
    connection: connection.sessionId === sessionId ? connection.state : sessionId ? "connecting" : "idle",
    // Only show artifacts that belong to the current session.
    blueprint: blueprint && blueprint.id === blueprintId ? blueprint : null,
    plan: planData && planData.planId === planId ? planData.plan : null,
    tasks: planData && planData.planId === planId ? planData.tasks : null,
    loadError,
    start,
    cancel: () => act("cancel"),
    approve: () => act("approve"),
  };
}

export type GenerationState = ReturnType<typeof useGeneration>;
