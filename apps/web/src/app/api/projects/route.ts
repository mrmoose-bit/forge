import { createProjectInputSchema } from "@forge/project-system";
import { parseInput } from "@forge/shared";
import { apiRoute, readJson } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { projectRepository } from "@/lib/projects";

export const dynamic = "force-dynamic";

export const GET = apiRoute(async () => {
  const user = await requireUser();
  const projects = await (await projectRepository()).list(user.id);
  return { projects };
});

export const POST = apiRoute(async (req) => {
  const user = await requireUser();
  const input = parseInput(createProjectInputSchema, await readJson(req));
  const project = await (await projectRepository()).create(user.id, input);
  return { project };
});
