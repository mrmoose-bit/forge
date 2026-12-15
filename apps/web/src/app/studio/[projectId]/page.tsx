import { notFound } from "next/navigation";
import { WorkspaceShell } from "@/components/workspace-shell";
import { requireUserOrRedirect } from "@/lib/auth";
import { configStatus } from "@/lib/env";
import { projectRepository } from "@/lib/projects";

export default async function ProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const user = await requireUserOrRedirect();
  const project = await (await projectRepository()).get(user.id, projectId);
  if (!project) notFound();
  return <WorkspaceShell project={project} aiReady={configStatus().aiReady} />;
}

export async function generateMetadata({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const user = await requireUserOrRedirect();
  const project = await (await projectRepository()).get(user.id, projectId);
  return { title: project?.name ?? "Project" };
}
