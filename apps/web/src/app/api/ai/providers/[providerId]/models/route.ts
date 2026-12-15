import { ForgeError } from "@forge/shared";
import { apiRoute } from "@/lib/api";
import { aiService, isKnownProvider } from "@/lib/ai";
import { requireUser } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ providerId: string }> };

export const GET = apiRoute<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  const { providerId } = await ctx.params;
  if (!isKnownProvider(providerId)) throw new ForgeError("NOT_FOUND", "Unknown provider.");
  rateLimit(`models:${user.id}`, 20, 60_000);
  return { models: await aiService().listModels(providerId, req.signal) };
});
