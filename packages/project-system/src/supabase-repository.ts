import type { SupabaseClient } from "@supabase/supabase-js";
import { ForgeError, isUuid } from "@forge/shared";
import { copyName } from "./memory-repository";
import {
  createProjectInputSchema,
  updateProjectInputSchema,
  type CreateProjectInput,
  type Project,
  type ProjectRepository,
  type UpdateProjectInput,
} from "./types";

interface ProjectRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  project_type: Project["projectType"];
  created_at: string;
  updated_at: string;
}

const COLUMNS = "id, owner_id, name, description, project_type, created_at, updated_at";

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    description: row.description,
    projectType: row.project_type,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function dbError(operation: string, error: { message: string; code?: string }): ForgeError {
  // Do not forward raw database messages to clients; keep them as the cause for logs.
  return new ForgeError("INTERNAL", `Failed to ${operation} project.`, { cause: error, retryable: false });
}

/**
 * Supabase-backed repository.
 *
 * Expects a client authenticated AS THE USER (anon key + user session), so
 * Row Level Security applies. As defense in depth every query also filters
 * on owner_id explicitly — a misconfigured service-role client still cannot
 * cross tenant boundaries through this class.
 */
export class SupabaseProjectRepository implements ProjectRepository {
  constructor(private readonly client: SupabaseClient) {}

  async list(ownerId: string): Promise<Project[]> {
    const { data, error } = await this.client
      .from("projects")
      .select(COLUMNS)
      .eq("owner_id", ownerId)
      .order("updated_at", { ascending: false })
      .limit(200);
    if (error) throw dbError("list", error);
    return ((data ?? []) as ProjectRow[]).map(toProject);
  }

  async get(ownerId: string, projectId: string): Promise<Project | null> {
    if (!isUuid(projectId)) return null;
    const { data, error } = await this.client
      .from("projects")
      .select(COLUMNS)
      .eq("id", projectId)
      .eq("owner_id", ownerId)
      .maybeSingle();
    if (error) throw dbError("load", error);
    return data ? toProject(data as ProjectRow) : null;
  }

  async create(ownerId: string, input: CreateProjectInput): Promise<Project> {
    const parsed = createProjectInputSchema.parse(input);
    const { data, error } = await this.client
      .from("projects")
      .insert({ owner_id: ownerId, name: parsed.name, description: parsed.description, project_type: parsed.projectType })
      .select(COLUMNS)
      .single();
    if (error) throw dbError("create", error);
    return toProject(data as ProjectRow);
  }

  async update(ownerId: string, projectId: string, input: UpdateProjectInput): Promise<Project> {
    const parsed = updateProjectInputSchema.parse(input);
    if (!isUuid(projectId)) throw new ForgeError("NOT_FOUND", "Project not found.");
    const patch: Partial<ProjectRow> = {};
    if (parsed.name !== undefined) patch.name = parsed.name;
    if (parsed.description !== undefined) patch.description = parsed.description;
    if (parsed.projectType !== undefined) patch.project_type = parsed.projectType;
    const { data, error } = await this.client
      .from("projects")
      .update(patch)
      .eq("id", projectId)
      .eq("owner_id", ownerId)
      .select(COLUMNS)
      .maybeSingle();
    if (error) throw dbError("update", error);
    if (!data) throw new ForgeError("NOT_FOUND", "Project not found.");
    return toProject(data as ProjectRow);
  }

  async delete(ownerId: string, projectId: string): Promise<void> {
    if (!isUuid(projectId)) throw new ForgeError("NOT_FOUND", "Project not found.");
    const { data, error } = await this.client
      .from("projects")
      .delete()
      .eq("id", projectId)
      .eq("owner_id", ownerId)
      .select("id");
    if (error) throw dbError("delete", error);
    if (!data || data.length === 0) throw new ForgeError("NOT_FOUND", "Project not found.");
  }

  async duplicate(ownerId: string, projectId: string): Promise<Project> {
    const existing = await this.get(ownerId, projectId);
    if (!existing) throw new ForgeError("NOT_FOUND", "Project not found.");
    // Milestone 0 duplicates metadata only; file trees are copied once project_files
    // are written by the generation pipeline (Milestone 3, see docs/ROADMAP.md).
    return this.create(ownerId, {
      name: copyName(existing.name),
      description: existing.description,
      projectType: existing.projectType,
    });
  }
}
