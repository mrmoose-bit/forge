"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Bot,
  Boxes,
  FlaskConical,
  MonitorPlay,
  PanelBottom,
  PanelRight,
  ScrollText,
  Stethoscope,
  TerminalSquare,
} from "lucide-react";
import type { Project } from "@forge/project-system";
import { ProjectHeader } from "./project-header";
import { StatusDot, cx } from "./ui";

const BOTTOM_TABS = [
  { id: "terminal", label: "Terminal", icon: TerminalSquare, empty: "No sandbox has run for this project yet." },
  { id: "build", label: "Build logs", icon: ScrollText, empty: "No builds yet. Build output is captured from the isolated sandbox." },
  { id: "tests", label: "Tests", icon: FlaskConical, empty: "No test runs yet. Build, runtime, test and requirement checks are reported separately." },
  { id: "diagnostics", label: "Diagnostics", icon: Stethoscope, empty: "No diagnostics." },
] as const;

type TabId = (typeof BOTTOM_TABS)[number]["id"];

export function WorkspaceShell({ project, aiReady }: { project: Project; aiReady: boolean }) {
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [bottomOpen, setBottomOpen] = useState(true);
  const [tab, setTab] = useState<TabId>("terminal");
  const activeTab = BOTTOM_TABS.find((t) => t.id === tab) ?? BOTTOM_TABS[0];

  return (
    <div className="flex h-screen flex-col">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
        <ProjectHeader projectId={project.id} name={project.name} />
        <span className="ml-2 inline-flex items-center gap-1.5 rounded-full border border-line px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted">
          <StatusDot tone="idle" /> Idle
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
            {/* Main workspace: live preview */}
            <section aria-label="Preview" className="grid-bg flex min-w-0 flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<MonitorPlay className="size-5" />}
                title="No preview yet"
                body="Previews are served from a running build inside an isolated sandbox — never a screenshot. One appears here after this project's first successful generation."
              />
            </section>

            {/* AI panel */}
            <section aria-label="AI assistant" className="flex w-80 shrink-0 flex-col border-l border-line bg-surface">
              <PanelTitle icon={<Bot className="size-3.5" />}>Assistant</PanelTitle>
              <div className="flex flex-1 items-center justify-center p-6">
                {aiReady ? (
                  <EmptyState
                    title="Conversation"
                    body="A provider is configured. Prompting arrives with the orchestration engine; your conversation history will be stored with this project."
                  />
                ) : (
                  <EmptyState
                    title="No AI provider configured"
                    body="Generation is unavailable until Gemini, Groq or Ollama is configured."
                    action={
                      <Link href="/setup" className="text-xs font-medium text-ember hover:underline">
                        Configure a provider →
                      </Link>
                    }
                  />
                )}
              </div>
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
                  {activeTab.empty}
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
                  <p className="mt-2 text-xs text-muted">
                    No blueprint yet. The architect produces a validated, versioned blueprint before any code is written.
                  </p>
                </div>
              </div>
            </motion.aside>
          ) : null}
        </AnimatePresence>
      </div>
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
