import { AuthForm } from "@/components/auth-form";
import { AuthShell } from "@/components/auth-shell";
import { signUp } from "../login/actions";

export const metadata = { title: "Create account" };

export default function SignupPage() {
  return (
    <AuthShell title="Create your account" subtitle="Describe a product. Get working software.">
      <AuthForm mode="signup" action={signUp} />
    </AuthShell>
  );
}
