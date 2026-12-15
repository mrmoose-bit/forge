import { parseInput } from "@forge/shared";
import { apiRoute, readJson } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { getPreference, providerPreferenceSchema, savePreference } from "@/lib/preferences";

export const dynamic = "force-dynamic";

export const GET = apiRoute(async () => {
  const user = await requireUser();
  return { preference: await getPreference(user.id) };
});

/** Body: { provider: "gemini" | "groq" | "ollama" | null, model?: string | null } */
export const PUT = apiRoute(async (req) => {
  const user = await requireUser();
  const input = parseInput(providerPreferenceSchema, await readJson(req));
  return { preference: await savePreference(user.id, input) };
});
