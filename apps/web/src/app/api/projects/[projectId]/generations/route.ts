import { apiRoute, readJson } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { GenerationService } from "@/lib/generations";
import { limitUser } from "@/lib/limits";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ projectId: string }> };

/** Recent generation sessions for a project (newest first). */
export const GET = apiRoute<Ctx>(async (_req, ctx) => {
  const user = await requireUser();
  await limitUser("reads");
  const { projectId } = await ctx.params;
  return { sessions: await (await GenerationService.forUser(user)).list(projectId) };
});

/**
 * Start a generation: validates input and ownership, resolves the binding
 * provider/model, and enqueues a QUEUED session for the worker. The request
 * returns immediately; progress is observed through the events API.
 */
export const POST = apiRoute<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  const body = await readJson(req);
  await limitUser("generationStart");
  const { projectId } = await ctx.params;
  return { session: await (await GenerationService.forUser(user)).start(projectId, body) };
});
