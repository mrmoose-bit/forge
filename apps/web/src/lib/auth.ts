import "server-only";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ForgeError } from "@forge/shared";
import { supabaseConfig } from "./env";
import { createSupabaseServerClient } from "./supabase/server";

export interface CurrentUser {
  id: string;
  email: string | null;
}

/** Returns the authenticated user, or null. Validates with Supabase Auth. */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  // Identity is per-request: never prerender anything that depends on it.
  await connection();
  if (!supabaseConfig()) return null;
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return null;
  return { id: data.user.id, email: data.user.email ?? null };
}

/** For pages: redirect to /setup or /login when the user cannot proceed. */
export async function requireUserOrRedirect(): Promise<CurrentUser> {
  await connection();
  if (!supabaseConfig()) redirect("/setup");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}

/** For API routes and server actions: throw a typed error instead of redirecting. */
export async function requireUser(): Promise<CurrentUser> {
  await connection();
  if (!supabaseConfig()) throw new ForgeError("NOT_CONFIGURED", "Supabase is not configured.");
  const user = await getCurrentUser();
  if (!user) throw new ForgeError("UNAUTHENTICATED", "Sign in required.");
  return user;
}
