/** The Prism family mark (the same prism as Prism Suite's), with "Prism Studio" beside it. */
export function PrismLogo({ size = 22, label = "Prism Studio" }: { size?: number; label?: string | null }) {
  return (
    <span className="inline-flex items-center gap-2">
      <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden>
        <defs>
          <linearGradient id="prism-studio-mark" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="oklch(0.72 0.18 295)" />
            <stop offset="50%" stopColor="oklch(0.82 0.14 210)" />
            <stop offset="100%" stopColor="oklch(0.72 0.22 340)" />
          </linearGradient>
        </defs>
        <path d="M24 6 L35 38 L13 38 Z" fill="url(#prism-studio-mark)" opacity="0.9" />
        <path d="M24 12 L31 32 L17 32 Z" fill="white" opacity="0.2" />
        <line x1="13" y1="38" x2="24" y2="6" stroke="url(#prism-studio-mark)" strokeWidth="2" opacity="0.6" />
        <line x1="35" y1="38" x2="24" y2="6" stroke="url(#prism-studio-mark)" strokeWidth="2" opacity="0.6" />
      </svg>
      {label ? <span className="text-[14px] font-bold tracking-tight">{label}</span> : null}
    </span>
  );
}
