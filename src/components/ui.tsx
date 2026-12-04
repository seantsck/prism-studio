import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  // the Prism family button: a pill; the main action carries the prism gradient
  "inline-flex items-center justify-center gap-1.5 rounded-full border font-semibold transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-45 disabled:pointer-events-none",
  {
    variants: {
      variant: {
        primary: "prism-gradient border-transparent text-white shadow-glow hover:brightness-110",
        secondary: "border-line bg-panel/60 text-fg hover:border-line2 hover:bg-panel2",
        ghost: "border-transparent text-muted hover:bg-fg/5 hover:text-fg",
        danger: "border-transparent bg-fail/15 text-fail hover:bg-fail/25",
      },
      size: { sm: "h-7 px-3 text-[12px]", md: "h-8 px-4 text-[13px]" },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export function Button({
  className,
  variant,
  size,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants>) {
  return <button className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}

type Tone = "neutral" | "pass" | "warn" | "fail" | "info" | "accent";
const TONES: Record<Tone, string> = {
  neutral: "border-line2 text-muted",
  pass: "border-pass/40 text-pass bg-pass/10",
  warn: "border-warn/40 text-warn bg-warn/10",
  fail: "border-fail/40 text-fail bg-fail/10",
  info: "border-info/40 text-info bg-info/10",
  accent: "border-accent/50 text-accent bg-accent/10",
};

export function Badge({
  tone = "neutral",
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-px text-[11px] font-medium leading-4",
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 px-6 pb-4 pt-6 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 space-y-1">
        <h1 className="truncate text-[22px] font-semibold tracking-tight">{title}</h1>
        {subtitle ? <p className="max-w-2xl text-[13.5px] text-muted">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function Panel({
  title,
  actions,
  children,
  className,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("rounded-card border border-line/70 bg-panel/60 shadow-card", className)}>
      {title ? (
        <header className="flex items-center justify-between border-b border-line/60 px-4 py-2.5">
          <h2 className="text-[13px] font-semibold text-fg">{title}</h2>
          {actions}
        </header>
      ) : null}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("block", className)}>
      <span className="mb-1 block text-[11px] text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-0.5 block text-[10.5px] text-faint">{hint}</span> : null}
    </label>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-card border border-dashed border-line p-6 text-center text-muted">{children}</div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-md border border-line2 px-1 font-mono text-[10px] text-muted">{children}</kbd>
  );
}

export const STATUS_TONE: Record<string, Tone> = {
  draft: "neutral",
  prepping: "info",
  ready: "pass",
  generating: "accent",
  review: "warn",
  approved: "pass",
  locked: "accent",
};
