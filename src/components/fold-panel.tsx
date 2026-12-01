"use client";

import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A Panel that is folded away once its step is done, so the next step is the one in front. How it stood when the page
 * was opened decides: a step finished while the page is open stays open, so what was just done stays on screen.
 */
export function FoldPanel({
  title,
  done,
  summary,
  children,
  className,
  testId,
  id,
}: {
  title: ReactNode;
  /** done: folded when the page opens (it can always be unfolded) */
  done: boolean;
  /** where it stands, in a few words: shown beside the title while it is folded */
  summary?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
  id?: string;
}) {
  const [open, setOpen] = useState(!done);
  return (
    <details
      id={id}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className={cn("group scroll-mt-4 rounded-[3px] border border-line bg-panel", className)}
      data-testid={testId}
      data-done={done}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <h2
            className={cn(
              "text-[11px] font-semibold uppercase tracking-[0.08em]",
              done ? "text-pass" : "text-muted",
            )}
          >
            {done ? "✓ " : ""}
            {title}
          </h2>
          {summary ? <span className="text-[11.5px] text-muted group-open:hidden">{summary}</span> : null}
        </span>
        <span className="shrink-0 text-[11.5px] text-accent" data-testid="fold-toggle">
          <span className="group-open:hidden">Show</span>
          <span className="hidden group-open:inline">Hide</span>
        </span>
      </summary>
      <div className="border-t border-line p-3">{children}</div>
    </details>
  );
}
