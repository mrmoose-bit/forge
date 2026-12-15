import type { NextRequest } from "next/server";
import { updateProjectInputSchema } from "@forge/project-system";
import { ForgeError, parseInput } from "@forge/shared";
import { apiRoute, readJson } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { projectRepository } from "@/lib/projects";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ projectId: string }> };

export const GET = apiRoute<Ctx>(async (_req: NextRequest, ctx) => {
  const user = await requireUser();
  const { projectId } = await ctx.params;
  const project = await (await projectRepository()).get(user.id, projectId);
  // Same response for "missing" and "someone else's": ids cannot be probed.
  if (!project) throw new ForgeError("NOT_FOUND", "Project not found.");
  return { project };
});

export const PATCH = apiRoute<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  const { projectId } = await ctx.params;
  const input = parseInput(updateProjectInputSchema, await readJson(req));
  const project = await (await projectRepository()).update(user.id, projectId, input);
  return { project };
});

export const DELETE = apiRoute<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  const { projectId } = await ctx.params;
  // Destructive: require explicit confirmation from the caller.
  if (req.nextUrl.searchParams.get("confirm") !== "true") {
    throw new ForgeError("BAD_REQUEST", "Deleting a project requires ?confirm=true.");
  }
  await (await projectRepository()).delete(user.id, projectId);
  return { deleted: projectId };
});
