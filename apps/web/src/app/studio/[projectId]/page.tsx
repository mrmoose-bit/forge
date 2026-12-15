import { notFound } from "next/navigation";
import { WorkspaceShell } from "@/components/workspace-shell";
import { aiService, providerDescriptors } from "@/lib/ai";
import { requireUserOrRedirect } from "@/lib/auth";
import { configStatus } from "@/lib/env";
import { GenerationService } from "@/lib/generations";
import { getPreference } from "@/lib/preferences";
import { projectRepository } from "@/lib/projects";

export default async function ProjectPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const user = await requireUserOrRedirect();
  const project = await (await projectRepository()).get(user.id, projectId);
  if (!project) notFound();

  const { aiReady } = configStatus();
  const latest = await (await GenerationService.forUser(user)).latest(project.id);
  const providers = aiReady
    ? providerDescriptors()
        .filter((d) => d.configured)
        .map((d) => ({ id: d.id, label: d.label, defaultModel: d.defaultModel ?? null }))
    : [];

  // The default is shown so the user knows what will run before they start;
  // nothing is chosen silently on their behalf at start time.
  let defaultSelection: { provider: string; model: string } | null = null;
  if (aiReady) {
    try {
      const preference = await getPreference(user.id);
      const selected = aiService().select(
        undefined,
        preference.provider ? { provider: preference.provider, model: preference.model ?? undefined } : undefined,
      );
      defaultSelection = { provider: selected.provider, model: selected.model };
    } catch {
      defaultSelection = null;
    }
  }

  return (
    <WorkspaceShell
      project={project}
      aiReady={aiReady}
      initialSession={latest}
      providers={providers}
      defaultSelection={defaultSelection}
    />
  );
}

export async function generateMetadata({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  const user = await requireUserOrRedirect();
  const project = await (await projectRepository()).get(user.id, projectId);
  return { title: project?.name ?? "Project" };
}
