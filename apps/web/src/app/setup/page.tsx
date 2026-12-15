import Link from "next/link";
import { CheckCircle2, CircleDashed } from "lucide-react";
import { Logo } from "@/components/logo";
import { configStatus } from "@/lib/env";

export const dynamic = "force-dynamic";
export const metadata = { title: "Setup" };

export default function SetupPage() {
  const status = configStatus();
  return (
    <main className="grid-bg flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-2xl rounded-xl border border-line bg-surface/90 p-8 backdrop-blur">
        <Logo />
        <h1 className="mt-6 text-xl font-semibold">Configure FORGE</h1>
        <p className="mt-1 text-sm text-muted">
          FORGE never pretends an integration works. Configure the services below in{" "}
          <code className="font-mono text-fg">apps/web/.env.local</code> and restart the server. Values are read
          server-side only and are never shown here.
        </p>

        <ul className="mt-6 divide-y divide-line rounded-lg border border-line">
          {status.checks.map((check) => (
            <li key={check.id} className="flex gap-3 p-4">
              {check.ready ? (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" aria-label="configured" />
              ) : (
                <CircleDashed className="mt-0.5 size-4 shrink-0 text-faint" aria-label="not configured" />
              )}
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {check.label}
                  <span className="ml-2 font-mono text-[10px] uppercase tracking-wider text-faint">
                    {check.required ? "required" : "optional"}
                  </span>
                </p>
                <p className="mt-1 text-xs text-muted">{check.help}</p>
                <p className="mt-2 flex flex-wrap gap-1.5">
                  {check.variables.map((v) => (
                    <code key={v} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-muted">
                      {v}
                    </code>
                  ))}
                </p>
              </div>
            </li>
          ))}
        </ul>

        <div className="mt-6 flex items-center justify-between text-xs text-muted">
          <span>
            {status.aiReady
              ? "At least one AI provider is configured."
              : "No AI provider configured yet — generation will be unavailable until one is."}
          </span>
          {status.platformReady ? (
            <Link href="/studio" className="font-medium text-ember hover:underline">
              Open studio →
            </Link>
          ) : (
            <span className="font-mono text-faint">Supabase required to continue</span>
          )}
        </div>
      </div>
    </main>
  );
}
