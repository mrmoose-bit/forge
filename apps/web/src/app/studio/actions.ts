"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createProjectInputSchema, updateProjectInputSchema } from "@forge/project-system";
import { isForgeError } from "@forge/shared";
import { requireUser } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { projectRepository } from "@/lib/projects";

export interface ProjectFormState {
  error?: string;
}

function failure(error: unknown, fallback: string): ProjectFormState {
  if (isForgeError(error) && error.httpStatus < 500) return { error: error.message };
  logger().error("studio.action_failed", { error, cause: isForgeError(error) ? error.cause : undefined });
  return { error: fallback };
}

export async function createProject(_prev: ProjectFormState, formData: FormData): Promise<ProjectFormState> {
  const parsed = createProjectInputSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description") ?? "",
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input." };
  let projectId: string;
  try {
    const user = await requireUser();
    projectId = (await (await projectRepository()).create(user.id, parsed.data)).id;
  } catch (error) {
    return failure(error, "Could not create the project.");
  }
  revalidatePath("/studio", "layout");
  redirect(`/studio/${projectId}`);
}

export async function renameProject(_prev: ProjectFormState, formData: FormData): Promise<ProjectFormState> {
  const projectId = String(formData.get("projectId") ?? "");
  const parsed = updateProjectInputSchema.safeParse({ name: formData.get("name") });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input." };
  try {
    const user = await requireUser();
    await (await projectRepository()).update(user.id, projectId, parsed.data);
  } catch (error) {
    return failure(error, "Could not rename the project.");
  }
  revalidatePath("/studio", "layout");
  return {};
}

export async function duplicateProject(_prev: ProjectFormState, formData: FormData): Promise<ProjectFormState> {
  const projectId = String(formData.get("projectId") ?? "");
  let copyId: string;
  try {
    const user = await requireUser();
    copyId = (await (await projectRepository()).duplicate(user.id, projectId)).id;
  } catch (error) {
    return failure(error, "Could not duplicate the project.");
  }
  revalidatePath("/studio", "layout");
  redirect(`/studio/${copyId}`);
}

export async function deleteProject(_prev: ProjectFormState, formData: FormData): Promise<ProjectFormState> {
  const projectId = String(formData.get("projectId") ?? "");
  const confirmation = String(formData.get("confirmation") ?? "");
  try {
    const user = await requireUser();
    const repo = await projectRepository();
    const project = await repo.get(user.id, projectId);
    if (!project) return { error: "Project not found." };
    // Confirmation is verified server-side, not just in the dialog.
    if (confirmation !== project.name) return { error: "Type the project name exactly to confirm deletion." };
    await repo.delete(user.id, projectId);
  } catch (error) {
    return failure(error, "Could not delete the project.");
  }
  revalidatePath("/studio", "layout");
  redirect("/studio");
}
