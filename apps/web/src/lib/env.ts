import "server-only";
import { getConfigStatus, parseServerEnv, type ConfigStatus, type ServerEnv } from "@forge/shared/env";

let cached: ServerEnv | undefined;

/** Server-side environment. Never import this module from a client component. */
export function serverEnv(): ServerEnv {
  cached ??= parseServerEnv(process.env);
  return cached;
}

export function configStatus(): ConfigStatus {
  return getConfigStatus(serverEnv());
}

export function supabaseConfig(): { url: string; anonKey: string } | null {
  const env = serverEnv();
  if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) return null;
  return { url: env.NEXT_PUBLIC_SUPABASE_URL, anonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY };
}
