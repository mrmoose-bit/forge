import { apiRoute } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { GenerationService } from "@/lib/generations";
import { limitUser } from "@/lib/limits";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ sessionId: string }> };

/** Approve the blueprint of a session waiting for approval; planning starts next. */
export const POST = apiRoute<Ctx>(async (_req, ctx) => {
  const user = await requireUser();
  await limitUser("sessionAction");
  const { sessionId } = await ctx.params;
  return { session: await (await GenerationService.forUser(user)).approve(sessionId) };
});
