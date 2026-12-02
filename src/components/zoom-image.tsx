"use client";

import { fullUrl } from "@/lib/utils";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * A picture that opens large when clicked (Escape, the ✕ or a click outside closes it). What is passed as children is
 * shown under the large picture: the actions that belong to it (use it, lock it, open its shot …).
 *
 * The large view is put on the page itself, not inside whatever holds the small picture: it covers the whole window
 * wherever the picture sits (a column that stays in place while the page scrolls, a clipped box, a folded section).
 */
export function ZoomImage({
  src,
  alt,
  className,
  style,
  loading,
  caption,
  children,
  testId,
  wrapperClassName = "block",
}: {
  src: string;
  alt: string;
  className?: string;
  /** the small picture's own shape (an aspect ratio known only when the page is built) */
  style?: CSSProperties;
  /** "lazy" where a page holds many pictures: one is fetched as it comes into view */
  loading?: "lazy" | "eager";
  caption?: ReactNode;
  children?: ReactNode;
  testId?: string;
  /** the clickable box around the picture ("block h-full w-full" to fill a sized frame) */
  wrapperClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);
  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        className={`${wrapperClassName} cursor-zoom-in p-0`}
        title="Click to see it large"
        data-testid="zoom-open"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} className={className} style={style} loading={loading} data-testid={testId} />
      </button>
      {open
        ? createPortal(
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
              role="dialog"
              aria-modal="true"
              aria-label={alt}
              onClick={(e) => {
                // a click in the large view is never a click on what holds the small picture
                e.stopPropagation();
                setOpen(false);
              }}
              data-testid="zoom-dialog"
            >
              <div
                className="flex max-h-full max-w-full flex-col items-center gap-2"
                onClick={(e) => e.stopPropagation()}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={fullUrl(src)}
                  alt={alt}
                  className="max-h-[82vh] max-w-[90vw] rounded-[3px] object-contain"
                  data-testid="zoom-image"
                />
                {caption ? <div className="text-[12.5px] text-fg">{caption}</div> : null}
                <div className="flex flex-wrap items-center justify-center gap-2 text-[12px]">
                  {children}
                  <button
                    type="button"
                    className="rounded-[3px] border border-line2 px-2 py-1 text-[12px] text-fg hover:bg-panel2"
                    onClick={() => setOpen(false)}
                    data-testid="zoom-close"
                  >
                    ✕ Close
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
