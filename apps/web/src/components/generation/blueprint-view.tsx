"use client";

import type { ReactNode } from "react";
import type { RuntimeConfig } from "@forge/validation";
import type { BlueprintView as BlueprintData } from "@/lib/generation-types";
import { cx } from "../ui";

/** Read-only rendering of a validated, persisted blueprint. */
export function BlueprintView({ data }: { data: BlueprintData }) {
  const bp = data.blueprint;
  return (
    <article className="mx-auto max-w-5xl space-y-6 p-6 text-sm">
      <header className="space-y-1">
        <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
          Blueprint v{data.version} · schema {data.schemaVersion} · {bp.metadata.generator.provider} · {bp.metadata.generator.model}
        </p>
        <h2 className="text-xl font-semibold">{bp.identity.name}</h2>
        <p className="text-muted">{bp.identity.description}</p>
        <div className="flex flex-wrap gap-1.5 pt-1">
          <Tag>{bp.identity.category}</Tag>
          <Tag tone="ember">runtime: {bp.runtime.kind}</Tag>
          <Tag>{bp.architecture.data.storage} storage</Tag>
        </div>
      </header>

      <Grid>
        <Section title="Purpose">
          <p>{bp.identity.primaryPurpose}</p>
          <p className="mt-2 text-muted">{bp.identity.targetExperience}</p>
        </Section>
        <Section title="Original request">
          <p className="whitespace-pre-wrap text-muted">{bp.metadata.originalRequest}</p>
        </Section>
      </Grid>

      <Section title="Runtime">
        <RuntimeDetails runtime={bp.runtime} />
      </Section>

      <Grid>
        <Section title={`Architecture · ${bp.architecture.pattern}`}>
          <List
            items={bp.architecture.subsystems.map((s) => (
              <>
                <Id>{s.id}</Id> {s.name} — <span className="text-muted">{s.responsibility}</span>
                {s.dependsOn.length ? <span className="text-faint"> (uses {s.dependsOn.join(", ")})</span> : null}
              </>
            ))}
          />
          <p className="mt-2 text-muted">{bp.architecture.data.description}</p>
        </Section>
        <Section title="Libraries & integrations">
          <div className="flex flex-wrap gap-1.5">
            {bp.architecture.libraries.map((l) => (
              <span key={l.name} title={l.purpose} className="rounded border border-line px-1.5 py-0.5 font-mono text-[11px]">
                {l.name}
                <span className="text-faint"> · {l.role}{l.dev ? " (dev)" : ""}</span>
              </span>
            ))}
          </div>
          {bp.architecture.integrations.length ? (
            <List items={bp.architecture.integrations.map((i) => <>{i.name} ({i.kind}){i.required ? "" : " — optional"}: <span className="text-muted">{i.purpose}</span></>)} />
          ) : (
            <p className="mt-2 text-faint">No external integrations.</p>
          )}
        </Section>
      </Grid>

      <Grid>
        <Section title={`Pages (${bp.interface.pages.length})`}>
          <List
            items={bp.interface.pages.map((p) => (
              <>
                <Id>{p.id}</Id> {p.name} {p.route ? <code className="font-mono text-[11px] text-faint">{p.route}</code> : null}
                <div className="text-muted">{p.purpose}</div>
                {p.components.length ? <div className="text-[11px] text-faint">components: {p.components.join(", ")}</div> : null}
              </>
            ))}
          />
        </Section>
        <Section title={`Components (${bp.interface.components.length})`}>
          <List
            items={bp.interface.components.map((c) => (
              <>
                <Id>{c.id}</Id> {c.name} <span className="text-faint">· {c.kind}</span>
                <div className="text-muted">{c.purpose}</div>
              </>
            ))}
          />
        </Section>
      </Grid>

      <Grid>
        <Section title="Navigation & layout">
          <p>
            {bp.interface.navigation.kind}
            {bp.interface.navigation.items.length ? `: ${bp.interface.navigation.items.map((i) => i.label).join(" · ")}` : ""}
          </p>
          <p className="mt-2 text-muted">{bp.interface.layout}</p>
          <p className="mt-2 text-muted">
            Responsive: {bp.interface.responsive.targets.join(", ")} — {bp.interface.responsive.notes}
          </p>
        </Section>
        <Section title="Visual direction">
          <p>
            {bp.interface.visualDirection.theme} theme · {bp.interface.visualDirection.mood}
          </p>
          {bp.interface.visualDirection.palette.length ? <p className="mt-1 text-muted">Palette: {bp.interface.visualDirection.palette.join(", ")}</p> : null}
          {bp.interface.interactions.length ? (
            <List items={bp.interface.interactions.map((i) => <>{i.trigger} → <span className="text-muted">{i.effect}</span></>)} />
          ) : null}
        </Section>
      </Grid>

      <Section title={`Features (${bp.functional.features.length})`}>
        <div className="grid gap-2 md:grid-cols-2">
          {bp.functional.features.map((f) => (
            <div key={f.id} className="rounded-md border border-line p-3">
              <div className="flex items-center gap-2">
                <Id>{f.id}</Id>
                <span className="font-medium">{f.name}</span>
                <Tag tone={f.priority === "must" ? "ember" : undefined}>{f.priority}</Tag>
              </div>
              <p className="mt-1 text-muted">{f.description}</p>
            </div>
          ))}
        </div>
      </Section>

      <Grid>
        <Section title="Workflows">
          {bp.functional.workflows.length ? (
            <List items={bp.functional.workflows.map((w) => <>{w.name}: <span className="text-muted">{w.steps.join(" → ")}</span></>)} />
          ) : (
            <p className="text-faint">None specified.</p>
          )}
        </Section>
        <Section title={`State · ${bp.functional.state.approach}`}>
          <List items={bp.functional.state.stores.map((s) => <>{s.name} ({s.persistence}): <span className="text-muted">{s.holds}</span></>)} />
        </Section>
      </Grid>

      <Section title={`Data models (${bp.functional.dataModels.length})`}>
        <div className="grid gap-2 md:grid-cols-2">
          {bp.functional.dataModels.map((m) => (
            <div key={m.id} className="rounded-md border border-line p-3">
              <p className="font-medium">
                {m.name} <span className="text-faint">· {m.description}</span>
              </p>
              <ul className="mt-1 font-mono text-[11px] text-muted">
                {m.fields.map((f) => (
                  <li key={f.name}>
                    {f.name}
                    {f.required ? "" : "?"}: {f.type}
                    {f.references ? ` → ${f.references}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Section>

      <Grid>
        <Section title="Validation & error states">
          <List items={bp.functional.validation.map((v) => <>{v.target}: <span className="text-muted">{v.rule}</span></>)} />
          <List items={bp.functional.errorStates.map((e) => <>{e.condition} → <span className="text-muted">{e.handling}</span></>)} />
        </Section>
        <Section title="Assumptions & open questions">
          <List items={bp.analysis.assumptions.map((a) => a)} />
          <List
            items={bp.analysis.ambiguities.map((a) => (
              <>
                {a.question} <Tag tone={a.impact === "high" ? "danger" : undefined}>{a.impact}</Tag>
                <div className="text-muted">Assumed: {a.assumption}</div>
              </>
            ))}
          />
          {bp.analysis.outOfScope.length ? <p className="mt-2 text-faint">Out of scope: {bp.analysis.outOfScope.join("; ")}</p> : null}
        </Section>
      </Grid>
    </article>
  );
}

function RuntimeDetails({ runtime }: { runtime: RuntimeConfig }) {
  switch (runtime.kind) {
    case "web":
      return (
        <p>
          Web application · {runtime.appStyle} · routing: {runtime.routing}
          {runtime.offlineCapable ? " · offline-capable" : ""}
        </p>
      );
    case "3d":
      return (
        <>
          <p>
            3D scene · {runtime.cameraModel} camera · physics {runtime.physics ? "on" : "off"}
            {runtime.targetFps ? ` · ${runtime.targetFps} fps target` : ""}
          </p>
          <p className="mt-1 text-muted">{runtime.sceneDescription}</p>
          <List items={runtime.objects.map((o) => <>{o.name}: <span className="text-muted">{o.description}</span></>)} />
        </>
      );
    case "simulation":
      return (
        <>
          <p>
            Simulation · {runtime.timeStep.mode} time step{runtime.timeStep.seconds ? ` (${runtime.timeStep.seconds}s)` : ""} ·{" "}
            {runtime.deterministic ? "deterministic" : "stochastic"}
          </p>
          <p className="mt-1 text-muted">{runtime.model}</p>
          <List items={runtime.parameters.map((p) => <>{p.name}{p.unit ? ` (${p.unit})` : ""}: <span className="text-muted">{p.description}</span></>)} />
        </>
      );
    case "data":
      return (
        <>
          <p>Data application · {runtime.sources.length} source(s) · {runtime.visualizations.length} visualization(s)</p>
          <List items={runtime.visualizations.map((v) => <>{v.title} ({v.chartType}) from {v.source}</>)} />
        </>
      );
    case "hybrid":
      return (
        <>
          <p>
            Hybrid · primary {runtime.primary} · parts: {runtime.parts.map((p) => p.kind).join(" + ")}
          </p>
          <p className="mt-1 text-muted">{runtime.integration}</p>
        </>
      );
  }
}

function Grid({ children }: { children: ReactNode }) {
  return <div className="grid gap-6 md:grid-cols-2">{children}</div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 border-b border-line pb-1 font-mono text-[10px] uppercase tracking-wider text-muted">{title}</h3>
      <div className="text-[13px] leading-relaxed">{children}</div>
    </section>
  );
}

function List({ items }: { items: ReactNode[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1.5">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

function Id({ children }: { children: ReactNode }) {
  return <code className="rounded bg-raised px-1 font-mono text-[10px] text-signal">{children}</code>;
}

function Tag({ children, tone }: { children: ReactNode; tone?: "ember" | "danger" | undefined }) {
  return (
    <span
      className={cx(
        "inline-block rounded-full border px-2 py-0.5 font-mono text-[10px]",
        tone === "ember" ? "border-ember/40 text-ember" : tone === "danger" ? "border-danger/40 text-danger" : "border-line text-muted",
      )}
    >
      {children}
    </span>
  );
}
