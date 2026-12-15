"use client";

import Link from "next/link";
import { useActionState } from "react";
import { Loader2 } from "lucide-react";
import type { AuthFormState } from "@/app/login/actions";
import { Button, FormError, Input, Label } from "./ui";

interface Props {
  mode: "login" | "signup";
  action: (prev: AuthFormState, data: FormData) => Promise<AuthFormState>;
  next?: string | undefined;
}

export function AuthForm({ mode, action, next }: Props) {
  const [state, formAction, pending] = useActionState(action, {});
  const isLogin = mode === "login";
  return (
    <form action={formAction} className="space-y-4">
      {next ? <input type="hidden" name="next" value={next} /> : null}
      <div>
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" autoComplete="email" required />
      </div>
      <div>
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete={isLogin ? "current-password" : "new-password"}
          minLength={8}
          required
        />
      </div>
      <FormError message={state.error} />
      {state.notice ? (
        <p role="status" className="rounded-md border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {state.notice}
        </p>
      ) : null}
      <Button type="submit" variant="primary" className="h-9 w-full" disabled={pending}>
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : null}
        {isLogin ? "Sign in" : "Create account"}
      </Button>
      <p className="text-center text-xs text-muted">
        {isLogin ? "No account yet? " : "Already have an account? "}
        <Link href={isLogin ? "/signup" : "/login"} className="text-fg hover:text-ember">
          {isLogin ? "Create one" : "Sign in"}
        </Link>
      </p>
    </form>
  );
}
