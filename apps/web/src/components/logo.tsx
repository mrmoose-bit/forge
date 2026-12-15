export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2 21 7v10l-9 5-9-5V7l9-5Z" stroke="currentColor" strokeWidth="1.5" className="text-line-strong" />
      <path d="M7 9.5h10M7 9.5v5M7 12h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="text-ember" />
    </svg>
  );
}

export function Logo() {
  return (
    <span className="inline-flex items-center gap-2">
      <LogoMark />
      <span className="font-mono text-sm font-semibold tracking-[0.3em] text-fg">FORGE</span>
    </span>
  );
}
