import { apiRoute } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { GenerationService } from "@/lib/generations";
import { limitUser } from "@/lib/limits";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ sessionId: string }> };

export const GET = apiRoute<Ctx>(async (_req, ctx) => {
  const user = await requireUser();
  await limitUser("reads");
  const { sessionId } = await ctx.params;
  return { blueprint: await (await GenerationService.forUser(user)).blueprint(sessionId) };
});
