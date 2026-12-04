"use client";

import { useState, type ReactNode } from "react";
import { ActionForm } from "@/components/action-form";
import { MAX_ART_STYLE_CHARS } from "@/domain/generation/subject-image";
import { cn } from "@/lib/utils";
import { createCharacter } from "@/server/actor-actions";

/**
 * The home page's cast box: create a Character (a role in one of the projects, optionally played by an Actor and drawn
 * in an anime style) or an Actor (who someone is and how they look: their photos and views).
 */
export function HomeCastBox({
  projects,
  actors,
  actorBox,
}: {
  projects: Array<{ slug: string; title: string }>;
  actors: Array<{ id: string; name: string }>;
  /** the existing "Create an actor" box */
  actorBox: ReactNode;
}) {
  const [tab, setTab] = useState<"character" | "actor">("character");
  return (
    <div className="w-full space-y-2">
      <div
        className="flex rounded-full border border-line p-0.5 text-[12px]"
        role="tablist"
        aria-label="Create"
      >
        {(
          [
            ["character", "Character"],
            ["actor", "Actor"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              "flex-1 rounded-full px-3 py-1 transition-colors",
              tab === id ? "bg-fg text-bg" : "text-muted hover:text-fg",
            )}
            data-testid={`home-cast-tab-${id}`}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "actor" ? actorBox : <NewStoryCharacter projects={projects} actors={actors} />}
    </div>
  );
}

function NewStoryCharacter({
  projects,
  actors,
}: {
  projects: Array<{ slug: string; title: string }>;
  actors: Array<{ id: string; name: string }>;
}) {
  const field =
    "w-full rounded-lg border border-line bg-bg/40 px-3 py-1.5 text-[12.5px] placeholder:text-faint";
  return (
    <ActionForm
      action={createCharacter}
      successMessage=""
      className="w-full"
      data-testid="new-story-character"
    >
      <div className="new-subject-card space-y-2 rounded-xl border border-line2 bg-panel/90 p-4 backdrop-blur transition-colors focus-within:border-accent/60">
        <div>
          <div className="text-[14px] font-semibold tracking-tight">Create a character</div>
          <p className="pt-0.5 text-[11.5px] leading-snug text-muted">
            A role in one of your stories. Choose the actor who plays them, and a style to draw them in.
          </p>
        </div>
        {projects.length === 0 ? (
          <p className="text-[12px] text-muted">Start a project first: a character is a role in a story.</p>
        ) : (
          <>
            <label className="block">
              <span className="mb-0.5 block text-[11.5px] text-muted">Story</span>
              <select name="projectSlug" required className={field} data-testid="new-story-character-project">
                {projects.map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.title}
                  </option>
                ))}
              </select>
            </label>
            <input
              name="name"
              required
              maxLength={120}
              placeholder="Name, e.g. Sean"
              aria-label="Name"
              className={field}
              data-testid="new-story-character-name"
            />
            <textarea
              name="description"
              rows={2}
              placeholder="Who they are in this story (optional): a transfer student and former sprinter…"
              aria-label="Who they are in this story"
              className={cn(field, "resize-none")}
              data-testid="new-story-character-description"
            />
            <label className="block">
              <span className="mb-0.5 block text-[11.5px] text-muted">Played by</span>
              <select
                name="actorId"
                className={field}
                data-testid="new-story-character-actor"
                defaultValue=""
              >
                <option value="">No actor (described in words)</option>
                {actors.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-0.5 block text-[11.5px] text-muted">Anime version (optional)</span>
              <input
                name="style"
                maxLength={MAX_ART_STYLE_CHARS}
                placeholder="90s sports anime, bold ink lines, cel shading…"
                className={field}
                data-testid="new-story-character-style"
              />
            </label>
            <p className="text-[11px] text-faint">
              Free. Their pictures are made on their page, from the actor&apos;s photos, priced first.
            </p>
            <div className="flex justify-end">
              <button
                type="submit"
                className="inline-flex h-8 items-center rounded-full prism-gradient shadow-glow px-4 text-[12.5px] font-semibold text-white transition-[filter] hover:brightness-110"
                data-testid="new-story-character-create"
              >
                Create character
              </button>
            </div>
          </>
        )}
      </div>
    </ActionForm>
  );
}
