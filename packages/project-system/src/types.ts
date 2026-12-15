import { z } from "zod";
import { PROJECT_TYPES, type ProjectType } from "@forge/shared";

export interface Project {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  projectType: ProjectType | null;
  createdAt: string;
  updatedAt: string;
}

const name = z.string().trim().min(1, "Name is required.").max(120, "Name must be at most 120 characters.");
const description = z.string().trim().max(2000, "Description must be at most 2000 characters.");

export const createProjectInputSchema = z.object({
  name,
  description: description.default(""),
  projectType: z.enum(PROJECT_TYPES).nullable().default(null),
});
export type CreateProjectInput = z.input<typeof createProjectInputSchema>;

export const updateProjectInputSchema = z
  .object({
    name: name.optional(),
    description: description.optional(),
    projectType: z.enum(PROJECT_TYPES).nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "At least one field must be provided." });
export type UpdateProjectInput = z.input<typeof updateProjectInputSchema>;

/**
 * Persistence boundary for projects. Every method is scoped to an owner:
 * implementations MUST NOT return or mutate rows that belong to another
 * user, even when given a valid id. (Supabase additionally enforces this
 * with Row Level Security — see supabase/migrations.)
 */
export interface ProjectRepository {
  list(ownerId: string): Promise<Project[]>;
  get(ownerId: string, projectId: string): Promise<Project | null>;
  create(ownerId: string, input: CreateProjectInput): Promise<Project>;
  update(ownerId: string, projectId: string, input: UpdateProjectInput): Promise<Project>;
  delete(ownerId: string, projectId: string): Promise<void>;
  duplicate(ownerId: string, projectId: string): Promise<Project>;
}
