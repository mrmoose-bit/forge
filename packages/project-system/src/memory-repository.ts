import { ForgeError, isUuid } from "@forge/shared";
import {
  createProjectInputSchema,
  updateProjectInputSchema,
  type CreateProjectInput,
  type Project,
  type ProjectRepository,
  type UpdateProjectInput,
} from "./types";

/**
 * In-memory implementation used by tests and as an executable reference of
 * the repository contract. Not used in production.
 */
export class InMemoryProjectRepository implements ProjectRepository {
  private readonly rows = new Map<string, Project>();
  private clock: () => Date;

  constructor(options: { clock?: () => Date } = {}) {
    this.clock = options.clock ?? (() => new Date());
  }

  async list(ownerId: string): Promise<Project[]> {
    return [...this.rows.values()]
      .filter((p) => p.ownerId === ownerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(ownerId: string, projectId: string): Promise<Project | null> {
    if (!isUuid(projectId)) return null;
    const row = this.rows.get(projectId);
    return row && row.ownerId === ownerId ? { ...row } : null;
  }

  async create(ownerId: string, input: CreateProjectInput): Promise<Project> {
    const parsed = createProjectInputSchema.parse(input);
    const now = this.clock().toISOString();
    const project: Project = {
      id: crypto.randomUUID(),
      ownerId,
      name: parsed.name,
      description: parsed.description,
      projectType: parsed.projectType,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(project.id, project);
    return { ...project };
  }

  async update(ownerId: string, projectId: string, input: UpdateProjectInput): Promise<Project> {
    const parsed = updateProjectInputSchema.parse(input);
    const existing = await this.get(ownerId, projectId);
    if (!existing) throw new ForgeError("NOT_FOUND", "Project not found.");
    const next: Project = {
      ...existing,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.projectType !== undefined ? { projectType: parsed.projectType } : {}),
      updatedAt: this.clock().toISOString(),
    };
    this.rows.set(projectId, next);
    return { ...next };
  }

  async delete(ownerId: string, projectId: string): Promise<void> {
    const existing = await this.get(ownerId, projectId);
    if (!existing) throw new ForgeError("NOT_FOUND", "Project not found.");
    this.rows.delete(projectId);
  }

  async duplicate(ownerId: string, projectId: string): Promise<Project> {
    const existing = await this.get(ownerId, projectId);
    if (!existing) throw new ForgeError("NOT_FOUND", "Project not found.");
    return this.create(ownerId, {
      name: copyName(existing.name),
      description: existing.description,
      projectType: existing.projectType,
    });
  }
}

export function copyName(name: string): string {
  const suffix = " (copy)";
  return (name.length + suffix.length > 120 ? name.slice(0, 120 - suffix.length) : name) + suffix;
}
