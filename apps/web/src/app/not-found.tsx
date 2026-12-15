import Link from "next/link";

export default function NotFound() {
  return (
    <main className="grid-bg flex h-screen flex-col items-center justify-center gap-2 p-6 text-center">
      <p className="font-mono text-xs uppercase tracking-[0.3em] text-ember">404</p>
      <h1 className="text-lg font-semibold">Not found</h1>
      <p className="text-sm text-muted">This page or project does not exist, or you do not have access to it.</p>
      <Link href="/studio" className="mt-2 text-xs text-fg hover:text-ember">
        Back to studio
      </Link>
    </main>
  );
}
