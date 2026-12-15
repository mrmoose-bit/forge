import "server-only";
import { createServerClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { ForgeError } from "@forge/shared";
import { supabaseConfig } from "../env";

/**
 * Supabase client bound to the current user's session (anon key + cookies).
 * Row Level Security applies to every query made with it.
 */
export async function createSupabaseServerClient(): Promise<SupabaseClient> {
  const config = supabaseConfig();
  if (!config) throw new ForgeError("NOT_CONFIGURED", "Supabase is not configured. Visit /setup.");
  const cookieStore = await cookies();
  return createServerClient(config.url, config.anonKey, {
    cookies: {
      getAll: () => cookieStore.getAll(),
      setAll: (toSet) => {
        try {
          for (const { name, value, options } of toSet) cookieStore.set(name, value, options);
        } catch {
          // Called from a Server Component, where cookies are read-only.
          // The proxy refreshes the session on the next request.
        }
      },
    },
  });
}
