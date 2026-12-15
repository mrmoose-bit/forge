import "server-only";
import { SupabaseProjectRepository, type ProjectRepository } from "@forge/project-system";
import { createSupabaseServerClient } from "./supabase/server";

/** Project repository bound to the signed-in user's RLS-scoped client. */
export async function projectRepository(): Promise<ProjectRepository> {
  return new SupabaseProjectRepository(await createSupabaseServerClient());
}
