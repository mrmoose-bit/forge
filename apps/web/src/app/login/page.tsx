import { AuthForm } from "@/components/auth-form";
import { AuthShell } from "@/components/auth-shell";
import { safeNextPath } from "@/lib/redirects";
import { signIn } from "./actions";

export const metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  return (
    <AuthShell title="Sign in" subtitle="Continue engineering your projects.">
      {error === "callback" ? (
        <p className="mb-4 text-xs text-danger">That confirmation link is invalid or expired.</p>
      ) : null}
      <AuthForm mode="login" action={signIn} next={next ? safeNextPath(next) : undefined} />
    </AuthShell>
  );
}
