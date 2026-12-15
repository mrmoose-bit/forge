"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { logger } from "@/lib/logger";
import { safeNextPath } from "@/lib/redirects";
import { serverEnv } from "@/lib/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export interface AuthFormState {
  error?: string;
  notice?: string;
}

const credentialsSchema = z.object({
  email: z.email("Enter a valid email address.").max(320),
  password: z.string().min(8, "Password must be at least 8 characters.").max(200),
  next: z.string().optional(),
});

function readCredentials(formData: FormData) {
  return credentialsSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
    next: formData.get("next") ?? undefined,
  });
}

export async function signIn(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = readCredentials(formData);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input." };
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signInWithPassword({ email: parsed.data.email, password: parsed.data.password });
  if (error) {
    logger().warn("auth.sign_in_failed", { status: error.status });
    // Generic message: do not reveal whether the account exists.
    return { error: "Invalid email or password." };
  }
  redirect(safeNextPath(parsed.data.next));
}

export async function signUp(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = readCredentials(formData);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input." };
  const supabase = await createSupabaseServerClient();
  const appUrl = serverEnv().NEXT_PUBLIC_APP_URL;
  const { data, error } = await supabase.auth.signUp({
    email: parsed.data.email,
    password: parsed.data.password,
    ...(appUrl ? { options: { emailRedirectTo: `${appUrl}/auth/callback` } } : {}),
  });
  if (error) {
    logger().warn("auth.sign_up_failed", { status: error.status });
    return { error: error.status === 429 ? "Too many attempts. Try again shortly." : "Could not create the account." };
  }
  if (!data.session) {
    return { notice: "Check your email to confirm your account, then sign in." };
  }
  redirect("/studio");
}

export async function signOut(): Promise<void> {
  const supabase = await createSupabaseServerClient();
  await supabase.auth.signOut();
  redirect("/login");
}
