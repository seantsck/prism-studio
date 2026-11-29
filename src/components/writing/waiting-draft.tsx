import Link from "next/link";
import type { WritingProposal } from "@/data/writing-repository";
import type { Episode } from "@/domain/schemas";
import { estimateScreenMinutes } from "@/domain/story/writing";
import { getWritingRepo } from "@/server/story";

/** The newest whole-Episode request (written or rewritten in parts) of each Episode, or none. */
export async function newestWholeDrafts(
  projectId: string,
  episodes: readonly Episode[],
): Promise<Map<string, WritingProposal>> {
  const writing = await getWritingRepo({ startInlineWorker: false });
  const out = new Map<string, WritingProposal>();
  for (const e of episodes) {
    let best: WritingProposal | null = null;
    for (const s of await writing.listSessions(projectId, e.id))
      for (const p of await writing.listProposals(projectId, s.id))
        if (p.context.longForm && (!best || p.createdAt > best.createdAt)) best = p;
    if (best) out.set(e.id, best);
  }
  return out;
}

/** The whole text a finished long-form request proposes, or null. */
export function draftTextOf(p: WritingProposal): string | null {
  const t = (p.result as { alternatives?: Array<{ text?: unknown }> } | null)?.alternatives?.[0]?.text;
  return typeof t === "string" && t.trim() ? t : null;
}

/** "about 22 min · 17 scenes": how long a screenplay runs (an estimate) and how many scene headings it has. */
export function runsLine(text: string): string {
  const scenes = (text.match(/^\s*(INT\.|EXT\.|INT\/EXT\.|I\/E\.)/gim) ?? []).length;
  return `about ${Math.max(1, Math.round(estimateScreenMinutes(text)))} min · ${scenes} scene${scenes === 1 ? "" : "s"}`;
}

/**
 * A draft of the whole Episode that is being written or waits for review (it never replaces the screenplay on its own):
 * a line that says so, with a link to read and accept it on the Write page.
 */
export function WaitingDraft({
  draft,
  writeHref,
  className,
}: {
  draft: WritingProposal | undefined;
  writeHref: string;
  className?: string;
}) {
  if (!draft) return null;
  const href = `${writeHref}?session=${draft.sessionId}`;
  if (draft.status === "queued" || draft.status === "running")
    return (
      <span className={className} data-testid="waiting-draft" data-state="writing">
        <span className="text-muted">Prism is writing a new draft…</span>
      </span>
    );
  if (draft.status !== "ready") return null;
  const text = draftTextOf(draft);
  return (
    <span className={className} data-testid="waiting-draft" data-state="ready">
      <Link
        href={href}
        className="font-medium text-accent hover:underline"
        data-testid="waiting-draft-review"
      >
        New draft ready to review{text ? ` (${runsLine(text)})` : ""}
      </Link>
    </span>
  );
}

/** The waiting-draft line of one Episode, looked up where it is shown (the Script page). */
export async function EpisodeWaitingDraft({
  projectId,
  episode,
  writeHref,
}: {
  projectId: string;
  episode: Episode;
  writeHref: string;
}) {
  const draft = (await newestWholeDrafts(projectId, [episode])).get(episode.id);
  if (!draft || (draft.status !== "ready" && draft.status !== "queued" && draft.status !== "running"))
    return null;
  return (
    <div
      className="mx-6 mt-4 rounded-[3px] border border-accent/50 bg-accent/5 px-3 py-2 text-[13px]"
      data-testid="script-waiting-draft"
    >
      <WaitingDraft draft={draft} writeHref={writeHref} />
      {draft.status === "ready" ? (
        <span className="ml-2 text-muted">
          It replaces this screenplay only when you accept it on the Write page.
        </span>
      ) : null}
    </div>
  );
}
