import { apiRoute } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { GenerationService } from "@/lib/generations";
import { limitUser } from "@/lib/limits";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ sessionId: string }> };

/** Request cancellation. The worker aborts in-flight model calls and marks the session CANCELLED. */
export const POST = apiRoute<Ctx>(async (_req, ctx) => {
  const user = await requireUser();
  await limitUser("sessionAction");
  const { sessionId } = await ctx.params;
  return { session: await (await GenerationService.forUser(user)).cancel(sessionId) };
});
