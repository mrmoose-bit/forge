import { Sidebar } from "@/components/sidebar";
import { requireUserOrRedirect } from "@/lib/auth";
import { projectRepository } from "@/lib/projects";

export default async function StudioLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUserOrRedirect();
  const projects = await (await projectRepository()).list(user.id);
  return (
    <div className="flex h-screen overflow-hidden">
      <Sidebar projects={projects} email={user.email} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
