import { isForgeError } from "@forge/shared";
import { apiRoute } from "@/lib/api";
import { aiService, providerDescriptors } from "@/lib/ai";
import { requireUser } from "@/lib/auth";
import { getPreference } from "@/lib/preferences";

export const dynamic = "force-dynamic";

/** Built-in providers, whether each is configured, and the user's effective selection. No secrets. */
export const GET = apiRoute(async () => {
  const user = await requireUser();
  const preference = await getPreference(user.id);
  let selection: { provider: string; model: string; source: string } | null = null;
  let selectionError: { code: string; message: string } | null = null;
  try {
    selection = aiService().select(undefined, preference.provider ? { provider: preference.provider, model: preference.model ?? undefined } : undefined);
  } catch (error) {
    if (!isForgeError(error)) throw error;
    selectionError = { code: error.code, message: error.message };
  }
  return {
    providers: providerDescriptors().map(({ id, label, configured, defaultModel, features, variables }) => ({
      id,
      label,
      configured,
      defaultModel: defaultModel ?? null,
      features,
      variables,
    })),
    preference,
    selection,
    selectionError,
  };
});
