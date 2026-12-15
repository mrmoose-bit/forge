import { CheckCircle2, CircleDashed } from "lucide-react";
import { isForgeError } from "@forge/shared";
import { ProviderHealthButton } from "@/components/provider-health-button";
import { ProviderPreferenceForm } from "@/components/provider-preference-form";
import { aiService, providerDescriptors } from "@/lib/ai";
import { requireUserOrRedirect } from "@/lib/auth";
import { getPreference } from "@/lib/preferences";

export const metadata = { title: "AI providers" };

const STRUCTURED_LABEL = {
  "native-schema": "Schema-constrained JSON",
  "json-mode": "JSON mode + schema instructions",
  none: "Not supported",
} as const;

export default async function SettingsPage() {
  const user = await requireUserOrRedirect();
  const providers = providerDescriptors();
  const preference = await getPreference(user.id);
  let effective: string;
  try {
    const s = aiService().select(undefined, preference.provider ? { provider: preference.provider, model: preference.model ?? undefined } : undefined);
    effective = `${s.provider} · ${s.model}`;
  } catch (error) {
    effective = isForgeError(error) ? error.message : "Unavailable";
  }

  return (
    <main className="grid-bg h-screen overflow-y-auto">
      <div className="mx-auto max-w-5xl px-8 py-12">
        <p className="font-mono text-[11px] uppercase tracking-[0.25em] text-ember">Settings</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">AI providers</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          Providers are configured by the server operator with environment variables. Keys stay on the server and are
          never sent to your browser. Effective selection: <span className="font-mono text-fg">{effective}</span>
        </p>

        <div className="mt-8 grid gap-8 lg:grid-cols-[1fr_minmax(0,340px)]">
          <ul className="space-y-3">
            {providers.map((p) => (
              <li key={p.id} className="rounded-xl border border-line bg-surface/90 p-5">
                <div className="flex items-center gap-2">
                  {p.configured ? (
                    <CheckCircle2 className="size-4 text-ok" aria-label="configured" />
                  ) : (
                    <CircleDashed className="size-4 text-faint" aria-label="not configured" />
                  )}
                  <h2 className="text-sm font-semibold">{p.label}</h2>
                  <span className="ml-auto font-mono text-[10px] uppercase tracking-wider text-faint">
                    {p.configured ? "configured" : "not configured"}
                  </span>
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">Default model</dt>
                    <dd className="mt-0.5 font-mono">{p.defaultModel ?? "— (set " + p.variables[1] + ")"}</dd>
                  </div>
                  <div>
                    <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">Structured output</dt>
                    <dd className="mt-0.5">{STRUCTURED_LABEL[p.features.structuredOutput]}</dd>
                  </div>
                  <div>
                    <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">Streaming</dt>
                    <dd className="mt-0.5">{p.features.streaming ? "Yes" : "No"}</dd>
                  </div>
                  <div>
                    <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">Tools · Vision</dt>
                    <dd className="mt-0.5">Not yet supported by FORGE</dd>
                  </div>
                </dl>
                <div className="mt-4">
                  {p.configured ? (
                    <ProviderHealthButton providerId={p.id} />
                  ) : (
                    <p className="text-xs text-muted">
                      Set{" "}
                      {p.variables.map((v) => (
                        <code key={v} className="mr-1 rounded bg-raised px-1.5 py-0.5 font-mono text-[11px]">
                          {v}
                        </code>
                      ))}
                      on the server to enable.
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>

          <section className="h-fit rounded-xl border border-line bg-surface/90 p-6">
            <h2 className="mb-4 text-sm font-semibold">Your default</h2>
            {providers.some((p) => p.configured) ? (
              <ProviderPreferenceForm
                options={providers.filter((p) => p.configured).map(({ id, label, defaultModel }) => ({ id, label, defaultModel: defaultModel ?? null }))}
                current={preference}
              />
            ) : (
              <p className="text-xs text-muted">No provider is configured on this server yet.</p>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
