import Link from "next/link";
import { Cpu, FolderKanban, LogOut, Plus, Settings2 } from "lucide-react";
import type { Project } from "@forge/project-system";
import { signOut } from "@/app/login/actions";
import { Logo } from "./logo";
import { SidebarProjectLink } from "./sidebar-project-link";

export function Sidebar({ projects, email }: { projects: Project[]; email: string | null }) {
  return (
    <aside className="flex h-screen w-60 shrink-0 flex-col border-r border-line bg-surface">
      <div className="flex h-12 items-center border-b border-line px-4">
        <Link href="/studio" aria-label="FORGE home">
          <Logo />
        </Link>
      </div>

      <div className="p-3">
        <Link
          href="/studio"
          className="flex h-8 items-center gap-2 rounded-md border border-line bg-raised px-3 text-xs font-medium hover:border-ember/50"
        >
          <Plus className="size-3.5 text-ember" /> New project
        </Link>
      </div>

      <nav aria-label="Projects" className="min-h-0 flex-1 overflow-y-auto px-2">
        <p className="flex items-center gap-1.5 px-2 pb-1.5 font-mono text-[10px] uppercase tracking-wider text-faint">
          <FolderKanban className="size-3" /> Recent projects
        </p>
        {projects.length === 0 ? (
          <p className="px-2 py-1 text-xs text-faint">No projects yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {projects.map((p) => (
              <li key={p.id}>
                <SidebarProjectLink id={p.id} name={p.name} />
              </li>
            ))}
          </ul>
        )}
      </nav>

      <div className="space-y-1 border-t border-line p-2">
        <Link
          href="/studio/settings"
          className="flex h-8 items-center gap-2 rounded-md px-2 text-xs text-muted hover:bg-raised hover:text-fg"
        >
          <Cpu className="size-3.5" /> AI providers
        </Link>
        <Link
          href="/setup"
          className="flex h-8 items-center gap-2 rounded-md px-2 text-xs text-muted hover:bg-raised hover:text-fg"
        >
          <Settings2 className="size-3.5" /> Configuration
        </Link>
        <form action={signOut}>
          <button
            type="submit"
            className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-xs text-muted hover:bg-raised hover:text-fg"
          >
            <LogOut className="size-3.5" />
            <span className="truncate">Sign out{email ? ` · ${email}` : ""}</span>
          </button>
        </form>
      </div>
    </aside>
  );
}
