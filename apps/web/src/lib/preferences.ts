import "server-only";
import { z } from "zod";
import { ForgeError } from "@forge/shared";
import { aiService, isKnownProvider } from "./ai";
import { createSupabaseServerClient } from "./supabase/server";

export interface ProviderPreference {
  provider: string | null;
  model: string | null;
}

export const providerPreferenceSchema = z
  .object({
    provider: z.string().trim().min(1).max(32).nullable(),
    model: z.string().trim().min(1).max(200).nullable().default(null),
  })
  .refine((v) => v.provider !== null || v.model === null, { message: "A model can only be set together with a provider.", path: ["model"] });

/** The signed-in user's saved provider/model choice (RLS-scoped). */
export async function getPreference(userId: string): Promise<ProviderPreference> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("provider_preferences")
    .select("default_provider, default_model")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new ForgeError("INTERNAL", "Failed to load provider preferences.", { cause: error });
  return { provider: data?.default_provider ?? null, model: data?.default_model ?? null };
}

export async function savePreference(userId: string, input: z.input<typeof providerPreferenceSchema>): Promise<ProviderPreference> {
  const pref = providerPreferenceSchema.parse(input);
  if (pref.provider !== null) {
    if (!isKnownProvider(pref.provider)) {
      throw new ForgeError("VALIDATION_FAILED", `Unknown provider "${pref.provider}".`, { details: { provider: pref.provider } });
    }
    // Saving a preference for a provider the platform cannot serve would only fail later.
    if (!aiService().registry.has(pref.provider)) {
      throw new ForgeError("NOT_CONFIGURED", `AI provider "${pref.provider}" is not configured on this server.`, { details: { provider: pref.provider } });
    }
  }
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase
    .from("provider_preferences")
    .upsert({ user_id: userId, default_provider: pref.provider, default_model: pref.model }, { onConflict: "user_id" });
  if (error) throw new ForgeError("INTERNAL", "Failed to save provider preferences.", { cause: error });
  return pref;
}
