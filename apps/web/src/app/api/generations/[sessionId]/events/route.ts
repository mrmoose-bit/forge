import { z } from "zod";
import { apiRoute } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { GenerationService } from "@/lib/generations";
import { limitUser } from "@/lib/limits";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ sessionId: string }> };

const querySchema = z.object({
  after: z.coerce.number().int().min(0).max(2_000_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

/** Persisted progress events with seq > `after`, in order. */
export const GET = apiRoute<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  await limitUser("reads");
  const { sessionId } = await ctx.params;
  const { after, limit } = querySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
  const events = await (await GenerationService.forUser(user)).events(sessionId, after, limit);
  return { events, nextAfter: events.at(-1)?.seq ?? after };
});
