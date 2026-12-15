"use client";

import { useState } from "react";
import { Activity, Loader2 } from "lucide-react";
import { Button, StatusDot } from "./ui";

interface HealthResult {
  status: "ok" | "degraded" | "unavailable";
  message: string;
  latencyMs: number;
  errorCode?: string;
}

/** Runs a real, token-free connection check against the provider on the server. */
export function ProviderHealthButton({ providerId }: { providerId: string }) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<HealthResult | { error: string } | null>(null);

  async function check() {
    setPending(true);
    setResult(null);
    try {
      const res = await fetch(`/api/ai/providers/${providerId}/health`, { cache: "no-store" });
      const body = (await res.json()) as { ok: boolean; data?: { health: HealthResult }; error?: { message: string } };
      setResult(body.ok && body.data ? body.data.health : { error: body.error?.message ?? `Request failed (${res.status}).` });
    } catch {
      setResult({ error: "Could not reach the FORGE server." });
    } finally {
      setPending(false);
    }
  }

  const tone = !result ? "idle" : "error" in result ? "danger" : result.status === "ok" ? "ok" : result.status === "degraded" ? "warn" : "danger";
  return (
    <div className="space-y-2">
      <Button type="button" onClick={check} disabled={pending}>
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Activity className="size-3.5" />}
        Check connection
      </Button>
      {result ? (
        <p role="status" className="flex items-start gap-2 text-xs text-muted">
          <span className="mt-1.5">
            <StatusDot tone={tone} />
          </span>
          <span>
            {"error" in result ? result.error : result.message}
            {"error" in result ? null : <span className="ml-1 font-mono text-faint">· {result.latencyMs} ms</span>}
          </span>
        </p>
      ) : null}
    </div>
  );
}
