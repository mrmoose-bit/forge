import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { CreateProjectForm } from "@/components/create-project-form";
import { StatusDot } from "@/components/ui";
import { requireUserOrRedirect } from "@/lib/auth";
import { configStatus } from "@/lib/env";
import { projectRepository } from "@/lib/projects";

export const metadata = { title: "Studio" };

export default async function StudioHome() {
  const user = await requireUserOrRedirect();
  const projects = await (await projectRepository()).list(user.id);
  const status = configStatus();

  return (
    <main className="grid-bg h-screen overflow-y-auto">
      <div className="mx-auto max-w-5xl px-8 py-12">
        <p className="font-mono text-[11px] uppercase tracking-[0.25em] text-ember">Engineering studio</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">Start a new project</h1>
        <p className="mt-1 max-w-xl text-sm text-muted">
          Projects hold your blueprint, source files, conversation and build history. Create one, then describe
          what you want to build.
        </p>

        {!status.aiReady ? (
          <div className="mt-6 flex items-center gap-2 rounded-lg border border-warn/30 bg-warn/5 px-4 py-3 text-xs text-warn">
            <StatusDot tone="warn" />
            No AI provider is configured, so generation is unavailable.
            <Link href="/setup" className="ml-auto font-medium underline-offset-2 hover:underline">
              Configure a provider
            </Link>
          </div>
        ) : null}

        <div className="mt-8 grid gap-8 lg:grid-cols-[minmax(0,380px)_1fr]">
          <section className="rounded-xl border border-line bg-surface/90 p-6">
            <CreateProjectForm />
          </section>

          <section aria-labelledby="projects-heading">
            <h2 id="projects-heading" className="font-mono text-[11px] uppercase tracking-wider text-faint">
              Your projects · {projects.length}
            </h2>
            {projects.length === 0 ? (
              <p className="mt-3 text-sm text-muted">Nothing here yet — your first project will appear here.</p>
            ) : (
              <ul className="mt-3 grid gap-2 sm:grid-cols-2">
                {projects.map((p) => (
                  <li key={p.id}>
                    <Link
                      href={`/studio/${p.id}`}
                      className="group block rounded-lg border border-line bg-surface/90 p-4 transition-colors hover:border-ember/40"
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium">{p.name}</span>
                        <ArrowUpRight className="size-3.5 shrink-0 text-faint group-hover:text-ember" />
                      </span>
                      <span className="mt-1 line-clamp-2 block min-h-8 text-xs text-muted">
                        {p.description || "No description"}
                      </span>
                      <span className="mt-3 block font-mono text-[10px] text-faint">
                        updated {new Date(p.updatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
