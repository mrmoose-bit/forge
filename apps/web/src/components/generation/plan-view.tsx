"use client";

import { useState } from "react";
import type { PlanView as PlanData, TaskView } from "@/lib/generation-types";
import { cx } from "../ui";

/**
 * The validated implementation plan: dependency-ordered parallel groups of
 * tasks, with acceptance criteria and risks. Task status is the persisted
 * status — in this milestone tasks are planned, not executed.
 */
export function PlanView({ plan, tasks }: { plan: PlanData; tasks: TaskView[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const focus = selected ? byKey.get(selected) : undefined;
  const related = new Set(focus ? [...focus.dependsOn, ...tasks.filter((t) => t.dependsOn.includes(focus.key)).map((t) => t.key)] : []);

  return (
    <article className="mx-auto max-w-6xl space-y-5 p-6 text-sm">
      <header className="space-y-1">
        <p className="font-mono text-[10px] uppercase tracking-wider text-faint">
          Plan v{plan.version} · {tasks.length} tasks · {plan.plan.parallelGroups.length} dependency levels · blueprint v{plan.plan.metadata.blueprintVersion}
        </p>
        <p className="text-muted">{plan.plan.summary}</p>
        <p className="text-[11px] text-faint">
          All tasks are <span className="text-muted">pending</span>: this milestone produces the plan; code generation executes it in a later milestone.
        </p>
      </header>

      <div className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
        {plan.plan.parallelGroups.map((group, i) => (
          <div key={i} className="min-w-0">
            <p className="mb-2 font-mono text-[10px] uppercase tracking-wider text-faint">
              Level {i + 1}
              {group.length > 1 ? ` · ${group.length} in parallel` : ""}
            </p>
            <div className="space-y-2">
              {group.map((key) => {
                const task = byKey.get(key);
                if (!task) return null;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSelected(selected === key ? null : key)}
                    aria-pressed={selected === key}
                    className={cx(
                      "w-full rounded-md border bg-surface p-2.5 text-left transition-colors",
                      selected === key ? "border-ember/60" : related.has(key) ? "border-signal/50" : "border-line hover:border-line-strong",
                    )}
                  >
                    <p className="break-words text-xs font-medium">{task.title}</p>
                    <p className="mt-1 flex flex-wrap gap-1 font-mono text-[10px] text-faint">
                      <span>{task.type}</span>·<span>{task.complexity}</span>·<span>{task.status}</span>
                    </p>
                    {task.dependsOn.length ? <p className="mt-1 truncate font-mono text-[10px] text-faint">after {task.dependsOn.join(", ")}</p> : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {focus ? <TaskDetail task={focus} /> : <p className="text-xs text-faint">Select a task to see its description, outputs and acceptance criteria. Dependencies and dependents are highlighted.</p>}

      {plan.plan.risks.length ? (
        <section>
          <h3 className="mb-2 border-b border-line pb-1 font-mono text-[10px] uppercase tracking-wider text-muted">Risks</h3>
          <ul className="space-y-2 text-[13px]">
            {plan.plan.risks.map((r, i) => (
              <li key={i}>
                <span className={cx("font-mono text-[10px] uppercase", r.impact === "high" ? "text-danger" : "text-warn")}>
                  {r.likelihood} likelihood · {r.impact} impact
                </span>
                <p>{r.description}</p>
                <p className="text-muted">Mitigation: {r.mitigation}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}

function TaskDetail({ task }: { task: TaskView }) {
  return (
    <section aria-label={`Task ${task.key}`} className="rounded-md border border-line bg-surface p-4 text-[13px]">
      <p className="font-mono text-[10px] text-faint">
        {task.key} · level {(task.group ?? 0) + 1} · attempts {task.attempts}/{task.maxAttempts}
      </p>
      <h3 className="mt-1 font-medium">{task.title}</h3>
      <p className="mt-1 text-muted">{task.description}</p>
      <div className="mt-3 grid gap-4 md:grid-cols-3">
        <Block title="Expected outputs" items={task.expectedOutputs} />
        <Block title="Acceptance criteria" items={task.acceptanceCriteria} />
        <Block title="Implements" items={task.blueprintRefs} mono />
      </div>
    </section>
  );
}

function Block({ title, items, mono }: { title: string; items: string[]; mono?: boolean }) {
  return (
    <div>
      <p className="mb-1 font-mono text-[10px] uppercase tracking-wider text-faint">{title}</p>
      {items.length ? (
        <ul className={cx("list-disc space-y-0.5 pl-4", mono && "font-mono text-[11px]")}>
          {items.map((i) => (
            <li key={i}>{i}</li>
          ))}
        </ul>
      ) : (
        <p className="text-faint">—</p>
      )}
    </div>
  );
}
