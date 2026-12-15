import "server-only";
import { enforceRateLimit, rateLimitRules, type RateLimitName } from "./rate-limit";
import { serverEnv } from "./env";
import { createSupabaseServerClient } from "./supabase/server";

/**
 * Apply a shared rate limit to the signed-in user. The database function
 * keys the counter on auth.uid(), so a caller can only spend their own budget.
 */
export async function limitUser(name: RateLimitName): Promise<void> {
  const supabase = await createSupabaseServerClient();
  await enforceRateLimit(async (rule) => {
    const { data, error } = await supabase.rpc("consume_rate_limit", {
      p_bucket: rule.bucket,
      p_limit: rule.limit,
      p_window_seconds: rule.windowSeconds,
    });
    if (error) throw error;
    return data;
  }, rateLimitRules(serverEnv())[name]);
}
