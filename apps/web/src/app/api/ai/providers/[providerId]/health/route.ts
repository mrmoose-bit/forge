import { ForgeError } from "@forge/shared";
import { apiRoute } from "@/lib/api";
import { aiService, isKnownProvider } from "@/lib/ai";
import { requireUser } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ providerId: string }> };

/** Performs a real, token-free request to the provider (metadata lookup). */
export const GET = apiRoute<Ctx>(async (req, ctx) => {
  const user = await requireUser();
  const { providerId } = await ctx.params;
  if (!isKnownProvider(providerId)) throw new ForgeError("NOT_FOUND", "Unknown provider.");
  rateLimit(`health:${user.id}`, 10, 60_000);
  return { health: await aiService().checkHealth(providerId, req.signal) };
});
