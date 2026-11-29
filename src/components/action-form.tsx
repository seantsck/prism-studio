"use client";

import {
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
  type FormHTMLAttributes,
  type ReactNode,
} from "react";
import { AlertTriangle, Check, Loader2, Undo2 } from "lucide-react";
import type { ActionResult } from "@/server/action-result";
import { cn } from "@/lib/utils";
import { actionStatusVisible } from "./action-form-status";

type ServerAction = (form: FormData) => Promise<ActionResult>;

interface ActionFormProps extends Omit<FormHTMLAttributes<HTMLFormElement>, "action" | "onSubmit"> {
  action: ServerAction;
  children: ReactNode;
  /** Text shown briefly after success. Pass "" to stay silent. */
  successMessage?: string;
  /** Clear the inputs after a successful submit (e.g. "add take"). */
  resetOnSuccess?: boolean;
  /** Hide the "Saving…" / "Saved" status line (the surrounding UI already shows the state). A failure is always shown. */
  quiet?: boolean;
  /** Ask the user to confirm first (destructive actions). */
  confirmMessage?: string;
  /** Told each result once it arrives (for a caller that must react to a refusal, e.g. by re-reading a price). */
  onResult?: (result: ActionResult) => void;
  /**
   * Save by itself a moment after typing stops, and when a field is left, so nothing is lost by forgetting to press
   * Save; "Undo last change" brings back what was saved before. The fields stay editable while it saves.
   */
  saveAsYouType?: boolean;
}

/** A form's values, in order (what would be submitted). */
const snapshotOf = (form: HTMLFormElement) =>
  JSON.stringify([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === "string" ? v : ""]));

/** Puts a snapshot's values back into the form's fields. */
function restore(form: HTMLFormElement, snapshot: string) {
  const pairs = JSON.parse(snapshot) as Array<[string, string]>;
  const values = new Map<string, string[]>();
  for (const [k, v] of pairs) values.set(k, [...(values.get(k) ?? []), v]);
  for (const el of Array.from(form.elements)) {
    const f = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (!f.name || (f as HTMLInputElement).type === "hidden" || (f as HTMLInputElement).type === "file")
      continue;
    const v = values.get(f.name);
    if ((f as HTMLInputElement).type === "checkbox" || (f as HTMLInputElement).type === "radio")
      (f as HTMLInputElement).checked = !!v?.includes((f as HTMLInputElement).value);
    else f.value = v?.[0] ?? "";
  }
}

/**
 * <form> for server actions with consistent feedback:
 *   - controls are disabled while the request is in flight (no double submits),
 *   - "Saving…" while pending, "Saved" after success (aria-live),
 *   - expected failures (validation, locked entity, asset in use…) render inline instead of an error page.
 * The browser never sees stack traces or SQL: the server returns a sanitised message.
 */
export function ActionForm({
  action,
  children,
  successMessage = "Saved",
  resetOnSuccess = false,
  quiet = false,
  confirmMessage,
  onResult,
  saveAsYouType = false,
  className,
  ...rest
}: ActionFormProps) {
  const [state, formAction, pending] = useActionState<ActionResult | null, FormData>(
    async (_prev, form) => action(form),
    null,
  );
  const ref = useRef<HTMLFormElement>(null);
  // The "Saved" note is visible until this particular result is dismissed by the timer below.
  const [dismissed, setDismissed] = useState<ActionResult | null>(null);
  const showSaved = state?.ok === true && dismissed !== state;

  useEffect(() => {
    if (state?.ok !== true) return;
    if (resetOnSuccess) ref.current?.reset();
    const t = setTimeout(() => setDismissed(state), 2200);
    return () => clearTimeout(t);
  }, [state, resetOnSuccess]);

  // the latest callback, without re-running the notification when the parent re-renders
  const notify = useRef(onResult);
  useEffect(() => {
    notify.current = onResult;
  }, [onResult]);
  useEffect(() => {
    if (state) notify.current?.(state);
  }, [state]);

  // a confirmation asked in the page (the browser's dialogs are blocked): the form's data waits for "Yes"
  const [asking, setAsking] = useState<FormData | null>(null);

  // autosave: what was last sent (nothing is sent twice) and what each save replaced (for "Undo last change")
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSent = useRef<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  useEffect(() => {
    if (saveAsYouType && ref.current && lastSent.current === null) lastSent.current = snapshotOf(ref.current);
  }, [saveAsYouType]);
  const saveNow = (undoing = false) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const form = ref.current;
    if (!form) return;
    const now = snapshotOf(form);
    if (now === lastSent.current) return;
    if (!undoing && lastSent.current !== null) setHistory((h) => [...h.slice(-19), lastSent.current!]);
    lastSent.current = now;
    startTransition(() => formAction(new FormData(form)));
  };
  const schedule = () => {
    if (!saveAsYouType) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => saveNow(), 1200);
  };
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const undo = () => {
    const form = ref.current;
    const previous = history.at(-1);
    if (!form || previous === undefined) return;
    restore(form, previous);
    setHistory((h) => h.slice(0, -1));
    saveNow(true);
  };

  return (
    <form
      ref={ref}
      className={className}
      // Submitted manually (not via <form action>) so React does not auto-reset the inputs when the
      // action returns a validation error: the user keeps what they typed.
      onSubmit={(e) => {
        e.preventDefault();
        if (saveAsYouType && !confirmMessage) {
          saveNow();
          return;
        }
        const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
        if (confirmMessage) {
          // the browser's own confirmation; one it answers "no" instantly (the creator told the browser to stop this
          // page's dialogs, or none can be shown) is asked here, in the page, instead of doing nothing silently
          const asked = performance.now();
          const yes = window.confirm(confirmMessage);
          if (!yes) {
            if (performance.now() - asked < 40) setAsking(data);
            return;
          }
        }
        startTransition(() => formAction(data));
      }}
      onInput={saveAsYouType ? schedule : undefined}
      onChange={saveAsYouType ? schedule : undefined}
      onBlur={saveAsYouType ? () => saveNow() : undefined}
      aria-busy={pending}
      {...rest}
    >
      {/* an autosaving form stays editable while it saves (typing goes on; the next pause saves again) */}
      <fieldset disabled={pending && !saveAsYouType} className={cn("contents")}>
        {children}
      </fieldset>
      {actionStatusVisible({ quiet, pending, state, showSaved }) ? (
        <div
          className="mt-1.5 min-h-4 text-[11px]"
          aria-live="polite"
          role={state && !state.ok ? "alert" : undefined}
        >
          {pending ? (
            <span className="inline-flex items-center gap-1 text-muted">
              <Loader2 className="h-3 w-3 animate-spin" /> Saving…
            </span>
          ) : state && !state.ok ? (
            <span className="inline-flex items-start gap-1 text-fail">
              <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
              <span>
                {state.error}
                {state.fieldErrors
                  ? Object.entries(state.fieldErrors).map(([k, v]) => (
                      <span key={k} className="block text-[10.5px] text-fail/80">
                        {k === "_" ? v : `${k}: ${v}`}
                      </span>
                    ))
                  : null}
              </span>
            </span>
          ) : showSaved && successMessage ? (
            <span className="inline-flex items-center gap-1 text-pass" data-testid="autosave-saved">
              <Check className="h-3 w-3" /> {saveAsYouType ? "Saved automatically" : successMessage}
            </span>
          ) : null}
        </div>
      ) : null}
      {asking ? (
        <div
          role="alertdialog"
          aria-label="Confirm"
          className="mt-1.5 flex flex-wrap items-center gap-2 rounded-[3px] border border-accent/60 bg-accent/5 p-2 text-[12px]"
          data-testid="action-confirm"
        >
          <span className="max-w-[60ch]">{confirmMessage}</span>
          <button
            type="button"
            className="rounded-[3px] border border-accent bg-accent/20 px-2 py-0.5 text-fg"
            onClick={() => {
              const data = asking;
              setAsking(null);
              startTransition(() => formAction(data));
            }}
            data-testid="action-confirm-yes"
          >
            Yes, go ahead
          </button>
          <button
            type="button"
            className="px-2 py-0.5 text-muted hover:text-fg"
            onClick={() => setAsking(null)}
            data-testid="action-confirm-cancel"
          >
            Cancel
          </button>
        </div>
      ) : null}
      {saveAsYouType && history.length > 0 ? (
        <button
          type="button"
          onClick={undo}
          disabled={pending}
          className="mt-1 inline-flex items-center gap-1 text-[11.5px] text-accent hover:underline disabled:opacity-50"
          data-testid="autosave-undo"
        >
          <Undo2 className="h-3 w-3" /> Undo last change
        </button>
      ) : null}
    </form>
  );
}
