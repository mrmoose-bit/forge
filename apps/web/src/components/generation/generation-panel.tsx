"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Check, Circle, CirclePause, Loader2, OctagonX, Sparkles, X } from "lucide-react";
import { isTerminalState } from "@forge/shared";
import type { GenerationSessionView } from "@/lib/generation-types";
import { Button, FormError, StatusDot, cx } from "../ui";
import { STATE_LABELS, formatDuration, stageRows, type StageStatus } from "./stages";
import type { GenerationState } from "./use-generation";

export interface ProviderOption {
  id: string;
  label: string;
  defaultModel: string | null;
}

/**
 * Right-hand "Generate" panel: the prompt form, and for the current session
 * its real stage, controls (cancel / approve) and errors.
 */
export function GenerationPanel({
  generation,
  aiReady,
  providers,
  defaultSelection,
}: {
  generation: GenerationState;
  aiReady: boolean;
  providers: ProviderOption[];
  defaultSelection: { provider: string; model: string } | null;
}) {
  const { session } = generation;
  const active = session !== null && !isTerminalState(session.state);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {session ? <SessionCard session={session} generation={generation} /> : null}
      {!active ? (
        aiReady ? (
          <PromptForm generation={generation} providers={providers} defaultSelection={defaultSelection} retryPrompt={session?.state !== "READY" ? session?.prompt : undefined} />
        ) : (
          <div className="p-4 text-xs text-muted">
            <p className="font-medium text-fg">No AI provider configured</p>
            <p className="mt-1 leading-relaxed">Generation is unavailable until Gemini, Groq or Ollama is configured on the server.</p>
            <Link href="/setup" className="mt-2 inline-block font-medium text-ember hover:underline">
              Configure a provider →
            </Link>
          </div>
        )
      ) : null}
    </div>
  );
}

function PromptForm({
  generation,
  providers,
  defaultSelection,
  retryPrompt,
}: {
  generation: GenerationState;
  providers: ProviderOption[];
  defaultSelection: { provider: string; model: string } | null;
  retryPrompt: string | undefined;
}) {
  const [prompt, setPrompt] = useState("");
  const [provider, setProvider] = useState("");
  const [review, setReview] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await generation.start({ prompt, reviewBlueprint: review, ...(provider ? { provider } : {}) });
      setPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the generation.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3 border-b border-line p-4">
      <div>
        <label htmlFor="prompt" className="mb-1.5 block font-mono text-[10px] uppercase tracking-wider text-muted">
          What should FORGE build?
        </label>
        <textarea
          id="prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={6}
          maxLength={20_000}
          required
          minLength={10}
          placeholder="e.g. A habit tracker with streaks, weekly charts and reminders."
          className="w-full resize-y rounded-md border border-line bg-void px-3 py-2 text-sm leading-relaxed text-fg placeholder:text-faint focus:border-ember/60 focus:outline-none"
        />
        {retryPrompt ? (
          <button type="button" onClick={() => setPrompt(retryPrompt)} className="mt-1 text-[11px] text-muted hover:text-fg">
            Reuse the previous prompt
          </button>
        ) : null}
      </div>
      <div>
        <label htmlFor="provider" className="mb-1.5 block font-mono text-[10px] uppercase tracking-wider text-muted">
          Provider
        </label>
        <select
          id="provider"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          className="h-8 w-full rounded-md border border-line bg-void px-2 text-xs text-fg focus:border-ember/60 focus:outline-none"
        >
          <option value="">
            Default{defaultSelection ? ` — ${defaultSelection.provider} · ${defaultSelection.model}` : ""}
          </option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
              {p.defaultModel ? ` · ${p.defaultModel}` : ""}
            </option>
          ))}
        </select>
        <p className="mt-1 text-[11px] text-faint">
          The chosen provider is binding: FORGE never switches it silently. Change defaults in{" "}
          <Link href="/studio/settings" className="text-muted underline-offset-2 hover:underline">
            AI providers
          </Link>
          .
        </p>
      </div>
      <label className="flex items-start gap-2 text-xs text-muted">
        <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} className="mt-0.5 accent-[#ff6b35]" />
        <span>Review the blueprint before planning starts</span>
      </label>
      <FormError message={error} />
      <Button type="submit" variant="primary" disabled={pending || prompt.trim().length < 10} className="w-full">
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
        {pending ? "Queuing…" : "Generate blueprint & plan"}
      </Button>
    </form>
  );
}

function SessionCard({ session, generation }: { session: GenerationSessionView; generation: GenerationState }) {
  const [busy, setBusy] = useState<"cancel" | "approve" | null>(null);
  const [error, setError] = useState<string | undefined>();
  const rows = stageRows(session, generation.events);
  const terminal = isTerminalState(session.state);

  async function run(action: "cancel" | "approve") {
    setBusy(action);
    setError(undefined);
    try {
      await (action === "cancel" ? generation.cancel() : generation.approve());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-label="Current generation" className="space-y-3 border-b border-line p-4">
      <div className="flex items-center gap-2">
        <StatusDot tone={toneOf(session.state)} />
        <p className="text-xs font-medium">{STATE_LABELS[session.state]}</p>
        <span className="ml-auto font-mono text-[10px] text-faint">
          {session.provider ?? "?"} · {session.model ?? "?"}
        </span>
      </div>
      <p className="line-clamp-3 text-xs leading-relaxed text-muted" title={session.prompt}>
        {session.prompt}
      </p>

      <ol className="space-y-1" aria-label="Stages">
        {rows.map((row) => (
          <li key={row.state} className="flex items-center gap-2 text-xs">
            <StageIcon status={row.status} waiting={row.state === "WAITING_FOR_APPROVAL"} />
            <span className={cx(row.status === "pending" ? "text-faint" : row.status === "active" ? "text-fg" : "text-muted")}>{row.label}</span>
            {row.durationMs !== undefined ? <span className="ml-auto font-mono text-[10px] text-faint">{formatDuration(row.durationMs)}</span> : null}
          </li>
        ))}
      </ol>

      {session.state === "QUEUED" && !session.cancelRequested ? (
        <p className="text-[11px] leading-relaxed text-faint">
          Waiting for a worker to claim this session. If it stays queued, check that <code className="font-mono">apps/worker</code> is running.
        </p>
      ) : null}
      {session.cancelRequested && !terminal ? <p className="text-[11px] text-warn">Cancellation requested — stopping the current stage.</p> : null}
      {session.state === "WAITING_FOR_APPROVAL" ? (
        <p className="text-[11px] leading-relaxed text-muted">Review the blueprint in the center panel. Approve it to start planning, or cancel.</p>
      ) : null}
      {session.error && session.state === "FAILED" ? (
        <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
          <p className="font-mono text-[10px] uppercase tracking-wider">{session.error.code}</p>
          <p className="mt-0.5">{session.error.message}</p>
        </div>
      ) : null}
      {session.attempt > 1 ? (
        <p className="text-[11px] text-faint">
          Attempt {session.attempt} of {session.maxAttempts} (a previous worker was interrupted).
        </p>
      ) : null}
      <FormError message={error ?? generation.loadError ?? undefined} />

      {!terminal ? (
        <div className="flex gap-2">
          {session.state === "WAITING_FOR_APPROVAL" ? (
            <Button variant="primary" disabled={busy !== null || !generation.blueprint} onClick={() => run("approve")} className="flex-1">
              {busy === "approve" ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />} Approve blueprint
            </Button>
          ) : null}
          <Button variant="danger" disabled={busy !== null || session.cancelRequested} onClick={() => run("cancel")} className="flex-1">
            {busy === "cancel" ? <Loader2 className="size-3.5 animate-spin" /> : <X className="size-3.5" />} Cancel
          </Button>
        </div>
      ) : null}
      <p className="font-mono text-[10px] text-faint">
        Live updates: {generation.connection}
      </p>
    </section>
  );
}

function StageIcon({ status, waiting }: { status: StageStatus; waiting: boolean }) {
  // Waiting for approval is idle until the user acts: no spinner.
  if (status === "active" && waiting) return <CirclePause className="size-3.5 text-warn" aria-label="waiting for you" />;
  switch (status) {
    case "done":
      return <Check className="size-3.5 text-ok" aria-label="done" />;
    case "active":
      return <Loader2 className="size-3.5 animate-spin text-ember" aria-label="in progress" />;
    case "failed":
      return <OctagonX className="size-3.5 text-danger" aria-label="failed" />;
    case "cancelled":
      return <X className="size-3.5 text-warn" aria-label="cancelled" />;
    default:
      return <Circle className="size-3.5 text-line-strong" aria-label="not reached" />;
  }
}

export function toneOf(state: GenerationSessionView["state"]): "ok" | "warn" | "danger" | "idle" {
  if (state === "READY") return "ok";
  if (state === "FAILED") return "danger";
  if (state === "CANCELLED" || state === "WAITING_FOR_APPROVAL") return "warn";
  if (state === "QUEUED") return "idle";
  return "warn";
}
