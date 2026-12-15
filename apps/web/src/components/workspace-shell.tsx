"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Activity,
  Boxes,
  FileJson,
  FlaskConical,
  ListTree,
  MonitorPlay,
  PanelBottom,
  PanelRight,
  ScrollText,
  Sparkles,
  Stethoscope,
  TerminalSquare,
} from "lucide-react";
import { useRouter } from "next/navigation";
import type { Project } from "@forge/project-system";
import type { GenerationSessionView } from "@/lib/generation-types";
import { BlueprintView } from "./generation/blueprint-view";
import { EventTimeline } from "./generation/event-timeline";
import { GenerationPanel, toneOf, type ProviderOption } from "./generation/generation-panel";
import { PlanView } from "./generation/plan-view";
import { STATE_LABELS } from "./generation/stages";
import { useGeneration } from "./generation/use-generation";
import { ProjectHeader } from "./project-header";
import { StatusDot, cx } from "./ui";

const BOTTOM_TABS = [
  { id: "progress", label: "Progress", icon: Activity, empty: "No generation yet. Progress events are persisted and streamed here as the worker records them." },
  { id: "terminal", label: "Terminal", icon: TerminalSquare, empty: "No sandbox has run for this project yet." },
  { id: "build", label: "Build logs", icon: ScrollText, empty: "No builds yet. Build output is captured from the isolated sandbox." },
  { id: "tests", label: "Tests", icon: FlaskConical, empty: "No test runs yet. Build, runtime, test and requirement checks are reported separately." },
  { id: "diagnostics", label: "Diagnostics", icon: Stethoscope, empty: "No diagnostics." },
] as const;

type TabId = (typeof BOTTOM_TABS)[number]["id"];
type CenterTab = "preview" | "blueprint" | "plan";

export function WorkspaceShell({
  project,
  aiReady,
  initialSession,
  providers,
  defaultSelection,
}: {
  project: Project;
  aiReady: boolean;
  initialSession: GenerationSessionView | null;
  providers: ProviderOption[];
  defaultSelection: { provider: string; model: string } | null;
}) {
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [bottomOpen, setBottomOpen] = useState(true);
  const [tab, setTab] = useState<TabId>("progress");
  const [center, setCenter] = useState<CenterTab>("preview");
  const activeTab = BOTTOM_TABS.find((t) => t.id === tab) ?? BOTTOM_TABS[0];
  const generation = useGeneration(project.id, initialSession);
  const { session, blueprint, plan, tasks } = generation;
  const router = useRouter();
  const readyId = session?.state === "READY" ? session.id : null;
  // A READY session updates the project record (type, current blueprint) on the
  // server; re-render the server components so the header and inspector match.
  // Skipped when the page was already rendered with this READY session.
  const renderedReadyId = initialSession?.state === "READY" ? initialSession.id : null;
  useEffect(() => {
    if (readyId && readyId !== renderedReadyId) router.refresh();
  }, [readyId, renderedReadyId, router]);

  return (
    <div className="flex h-screen flex-col">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
        <ProjectHeader projectId={project.id} name={project.name} />
        <span className="ml-2 inline-flex items-center gap-1.5 rounded-full border border-line px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted">
          <StatusDot tone={session ? toneOf(session.state) : "idle"} /> {session ? STATE_LABELS[session.state] : "Idle"}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <ToggleButton pressed={bottomOpen} onClick={() => setBottomOpen((v) => !v)} label="Toggle bottom panel">
            <PanelBottom className="size-4" />
          </ToggleButton>
          <ToggleButton pressed={inspectorOpen} onClick={() => setInspectorOpen((v) => !v)} label="Toggle inspector">
            <PanelRight className="size-4" />
          </ToggleButton>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            {/* Main workspace: preview, blueprint and plan */}
            <section aria-label="Workspace" className="flex min-w-0 flex-1 flex-col">
              <div role="tablist" aria-label="Workspace views" className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-surface px-2">
                <CenterTabButton id="preview" current={center} onSelect={setCenter} icon={<MonitorPlay className="size-3.5" />} label="Preview" />
                <CenterTabButton
                  id="blueprint"
                  current={center}
                  onSelect={setCenter}
                  icon={<FileJson className="size-3.5" />}
                  label={blueprint ? `Blueprint v${blueprint.version}` : "Blueprint"}
                />
                <CenterTabButton id="plan" current={center} onSelect={setCenter} icon={<ListTree className="size-3.5" />} label={tasks ? `Plan · ${tasks.length} tasks` : "Plan"} />
              </div>
              <div role="tabpanel" className={cx("min-h-0 flex-1 overflow-auto", center === "preview" && "grid-bg flex items-center justify-center p-6")}>
                {center === "preview" ? (
                  <EmptyState
                    icon={<MonitorPlay className="size-5" />}
                    title="No preview yet"
                    body="Previews are served from a running build inside an isolated sandbox — never a screenshot. Code generation and builds arrive in later milestones; this milestone produces the validated blueprint and plan."
                  />
                ) : center === "blueprint" ? (
                  blueprint ? (
                    <BlueprintView data={blueprint} />
                  ) : (
                    <CenteredEmpty title="No blueprint yet" body="The Architect produces a validated, versioned blueprint before any code is written. Start a generation to create one." />
                  )
                ) : plan && tasks ? (
                  <PlanView plan={plan} tasks={tasks} />
                ) : (
                  <CenteredEmpty title="No implementation plan yet" body="After the blueprint is validated, the Planner breaks it into a dependency-checked task graph." />
                )}
              </div>
            </section>

            {/* Generation panel */}
            <section aria-label="Generate" className="flex w-96 shrink-0 flex-col border-l border-line bg-surface">
              <PanelTitle icon={<Sparkles className="size-3.5" />}>Generate</PanelTitle>
              <GenerationPanel generation={generation} aiReady={aiReady} providers={providers} defaultSelection={defaultSelection} />
            </section>
          </div>

          {/* Bottom panel */}
          <AnimatePresence initial={false}>
            {bottomOpen ? (
              <motion.section
                key="bottom"
                aria-label="Output"
                initial={{ height: 0 }}
                animate={{ height: 208 }}
                exit={{ height: 0 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                className="shrink-0 overflow-hidden border-t border-line bg-surface"
              >
                <div role="tablist" aria-label="Output panels" className="flex h-9 items-center gap-1 border-b border-line px-2">
                  {BOTTOM_TABS.map((t) => (
                    <button
                      key={t.id}
                      role="tab"
                      type="button"
                      aria-selected={tab === t.id}
                      onClick={() => setTab(t.id)}
                      className={cx(
                        "inline-flex h-7 items-center gap-1.5 rounded px-2 text-xs",
                        tab === t.id ? "bg-raised text-fg" : "text-muted hover:text-fg",
                      )}
                    >
                      <t.icon className="size-3.5" /> {t.label}
                    </button>
                  ))}
                </div>
                <div role="tabpanel" className="h-[calc(100%-2.25rem)] overflow-auto p-3 font-mono text-xs text-faint">
                  {tab === "progress" ? (
                    <EventTimeline events={generation.events} empty={activeTab.empty} />
                  ) : tab === "diagnostics" && session?.error ? (
                    <pre className="whitespace-pre-wrap text-danger">{JSON.stringify(session.error, null, 2)}</pre>
                  ) : (
                    activeTab.empty
                  )}
                </div>
              </motion.section>
            ) : null}
          </AnimatePresence>
        </div>

        {/* Right inspector */}
        <AnimatePresence initial={false}>
          {inspectorOpen ? (
            <motion.aside
              key="inspector"
              aria-label="Inspector"
              initial={{ width: 0 }}
              animate={{ width: 272 }}
              exit={{ width: 0 }}
              transition={{ duration: 0.18, ease: "easeOut" }}
              className="shrink-0 overflow-hidden border-l border-line bg-surface"
            >
              <div className="w-[272px]">
                <PanelTitle icon={<Boxes className="size-3.5" />}>Inspector</PanelTitle>
                <dl className="space-y-3 p-4 text-xs">
                  <Field label="Project id" value={<code className="break-all font-mono text-[11px]">{project.id}</code>} />
                  <Field label="Type" value={project.projectType ?? "Not determined yet"} />
                  <Field label="Description" value={project.description || "—"} />
                  <Field label="Created" value={formatDate(project.createdAt)} />
                  <Field label="Updated" value={formatDate(project.updatedAt)} />
                </dl>
                <div className="border-t border-line p-4">
                  <p className="font-mono text-[10px] uppercase tracking-wider text-faint">Architecture</p>
                  {blueprint ? (
                    <dl className="mt-2 space-y-2 text-xs">
                      <Field label="Blueprint" value={`v${blueprint.version} · ${blueprint.blueprint.identity.name}`} />
                      <Field label="Runtime" value={blueprint.blueprint.runtime.kind} />
                      <Field
                        label="Scope"
                        value={`${blueprint.blueprint.interface.pages.length} pages · ${blueprint.blueprint.interface.components.length} components · ${blueprint.blueprint.functional.features.length} features`}
                      />
                      {plan ? <Field label="Plan" value={`v${plan.version} · ${plan.plan.tasks.length} tasks · ${plan.plan.parallelGroups.length} levels`} /> : null}
                    </dl>
                  ) : (
                    <p className="mt-2 text-xs text-muted">
                      No blueprint yet. The architect produces a validated, versioned blueprint before any code is written.
                    </p>
                  )}
                </div>
              </div>
            </motion.aside>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}

function CenterTabButton({
  id,
  current,
  onSelect,
  icon,
  label,
}: {
  id: CenterTab;
  current: CenterTab;
  onSelect: (id: CenterTab) => void;
  icon: ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={current === id}
      onClick={() => onSelect(id)}
      className={cx("inline-flex h-7 items-center gap-1.5 rounded px-2 text-xs", current === id ? "bg-raised text-fg" : "text-muted hover:text-fg")}
    >
      {icon} {label}
    </button>
  );
}

function CenteredEmpty({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <EmptyState title={title} body={body} />
    </div>
  );
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

function ToggleButton({
  pressed,
  onClick,
  label,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cx("rounded p-1.5", pressed ? "bg-raised text-fg" : "text-faint hover:text-fg")}
    >
      {children}
    </button>
  );
}

function PanelTitle({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex h-9 items-center gap-1.5 border-b border-line px-3 font-mono text-[10px] uppercase tracking-wider text-muted">
      {icon}
      {children}
    </div>
  );
}

function Field({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">{label}</dt>
      <dd className="mt-0.5 text-fg">{value}</dd>
    </div>
  );
}

function EmptyState({ icon, title, body, action }: { icon?: ReactNode; title: string; body: string; action?: ReactNode }) {
  return (
    <div className="max-w-sm text-center">
      {icon ? (
        <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-lg border border-line bg-raised text-muted">
          {icon}
        </div>
      ) : null}
      <p className="text-sm font-medium">{title}</p>
      <p className="mt-1 text-xs leading-relaxed text-muted">{body}</p>
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}
