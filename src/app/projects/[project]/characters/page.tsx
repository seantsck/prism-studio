import Link from "next/link";
import { Badge, Button, Field, PageHeader, Panel } from "@/components/ui";
import { saveCharacter } from "@/server/actions";
import { requireProject, requireProjectFresh } from "@/server/repo";
import { ActionForm } from "@/components/action-form";
import { LibraryPanel } from "@/components/characters/library";
import { loadLibrary } from "@/server/character-library";
import { AllCharactersPanel, type AllCharactersItem } from "@/components/characters/all-characters-panel";
import { isCharacterRequest, partSizeOf } from "@/domain/character-ai";
import type { WritingProposal } from "@/data/writing-repository";
import { autoAddMadeViews, syncCanonicalToFront } from "@/server/auto-add-views";
import { characterViewsState } from "@/server/character-set";
import { getGenerationConfig, getGenerationRepo } from "@/server/generation";
import { quoteReferenceViews, SUGGESTED_VIEWS_MODEL } from "@/server/reference-views";
import { studioModels } from "@/server/reference-studio";
import { quoteCastPlan, quoteCharacterFill } from "@/server/series-start";
import { SupportingCastPanel } from "@/components/characters/supporting-cast-panel";
import {
  castGroups,
  isCastRequest,
  isRoleCharacter,
  parseCastIdeas,
  type CastGroup,
  type CastPlan,
} from "@/domain/supporting-cast";
import { autoFillCharacter } from "@/server/sheet-autofill";
import { getWritingRepo } from "@/server/story";

export const dynamic = "force-dynamic";

export default async function CharactersPage({ params }: { params: Promise<{ project: string }> }) {
  const { project: slug } = await params;
  let data = await requireProject(slug);
  const library = await loadLibrary();
  const inStory = data.project.purpose !== "library";

  // the all-characters step: each Character's description from Prism and the reference views its part needs
  let castLatest: WritingProposal | null = null;
  let castStep: {
    groups: CastGroup[];
    quote: Parameters<typeof SupportingCastPanel>[0]["quote"];
    request: { id: string; status: string; plan: CastPlan | null } | null;
  } | null = null;
  let all: {
    items: AllCharactersItem[];
    engines: Array<{ value: string; label: string; paid: boolean; test: boolean }>;
  } | null = null;
  if (inStory) {
    const cast = () => data.characters.filter((c) => !c.trashedAt);
    // finished views go into their empty slots, and Prism's answers fill each sheet's empty fields, as on each page
    let changed = false;
    for (const c of cast()) {
      if ((await autoAddMadeViews(data, c.id)).length) changed = true;
      if (await syncCanonicalToFront(data, c.id)) changed = true;
    }
    if (changed) data = await requireProjectFresh(slug);
    // the newest "Fill in with Prism" request per Character (kept with Episode 1), until it is applied or discarded
    const latest = new Map<string, WritingProposal>();
    const firstEpisode = [...data.episodes].sort((a, b) => a.number - b.number)[0];
    if (firstEpisode) {
      const writing = await getWritingRepo();
      for (const s of await writing.listSessions(data.project.id, firstEpisode.id))
        for (const p of await writing.listProposals(data.project.id, s.id))
          for (const c of cast())
            if (isCharacterRequest(p.instruction, c.id) && p.createdAt > (latest.get(c.id)?.createdAt ?? ""))
              latest.set(c.id, p);
    }
    // the newest "Settle the supporting cast" request, while it is not applied or discarded
    if (firstEpisode) {
      const writing = await getWritingRepo();
      for (const s of await writing.listSessions(data.project.id, firstEpisode.id))
        for (const p of await writing.listProposals(data.project.id, s.id))
          if (
            isCastRequest(p.instruction, data.project.id) &&
            (!castLatest || p.createdAt > castLatest.createdAt)
          )
            castLatest = p;
    }
    const open = (id: string) => {
      const p = latest.get(id);
      return p && p.status !== "rejected" && p.status !== "accepted" ? p : null;
    };
    let filled = false;
    const closed = new Set<string>();
    for (const c of cast()) {
      const auto = await autoFillCharacter(data, c, open(c.id));
      if (auto.filled.length) filled = true;
      if (auto.proposalDone) closed.add(c.id);
    }
    if (filled) data = await requireProjectFresh(slug);
    const engines = studioModels()
      .models.filter((m) => m.available && (m.images || m.text))
      .map((m) => ({ value: m.value, label: m.label, paid: m.paid, test: m.test }));
    const generation = await getGenerationRepo({ startInlineWorker: false });
    const items: AllCharactersItem[] = [];
    for (const c of cast()) {
      const attempts = await generation.listSubjectImageAttempts({ kind: "character", characterId: c.id });
      const views = characterViewsState(data, c, attempts);
      const missing = views.filter((v) => v.needed && !v.picture && !v.making);
      // each missing view's price with each engine (only for a Character with something to make)
      const prices: Record<string, Record<string, number | null>> = {};
      if (missing.length) {
        const done = new Set(views.filter((v) => v.picture || v.making).map((v) => v.id));
        for (const e of engines) {
          const q = await quoteReferenceViews(data, c, done, null, e.value);
          prices[e.value] = Object.fromEntries(q.views.map((v) => [v.id, v.costUsd]));
        }
      }
      const request = closed.has(c.id) ? null : open(c.id);
      const fill = quoteCharacterFill(data, c.id, undefined, { size: partSizeOf(c) });
      items.push({
        id: c.id,
        name: c.name,
        size: partSizeOf(c),
        described: !!(c.physicalDescription.trim() || c.description.trim()),
        describing: !!request && (request.status === "queued" || request.status === "running"),
        fillUsd: fill.ok ? (fill.paid ? fill.usd : 0) : null,
        fillWriter: fill.ok ? { model: fill.model, label: fill.label, paid: fill.paid } : null,
        views: views.filter((v) => v.needed || v.picture || v.making),
        missing: missing.map((v) => ({ id: v.id, label: v.label })),
        prices,
      });
    }
    all = { items, engines };
    const groups = castGroups(data);
    // shown whenever the scripts have dialogue: once everyone is a named person it says so (and keeps the result of
    // the plan just applied on screen, instead of disappearing with its last open cue)
    if (groups.length || data.dialogueLines.length) {
      const q = quoteCastPlan(data);
      const live =
        castLatest && castLatest.status !== "rejected" && castLatest.status !== "accepted"
          ? castLatest
          : null;
      castStep = {
        groups,
        quote: q.ok
          ? { ok: true, model: q.model, label: q.label, paid: q.paid, usd: q.usd }
          : { ok: false, reason: q.reason },
        request: live
          ? {
              id: live.id,
              status: live.status,
              plan: live.status === "ready" && live.result ? parseCastIdeas(live.result.ideas, groups) : null,
            }
          : null,
      };
    }
  }
  const activeInProject = inStory
    ? (await (await getGenerationRepo()).listActiveProjectJobs(data.project.id)).length
    : 0;

  return (
    <div>
      {data.project.purpose === "library" ? (
        <PageHeader
          title="Actors"
          subtitle="Who someone is and how they look: their photos and views. In a project they play Characters."
        />
      ) : (
        <PageHeader
          title="Characters"
          subtitle="Identity, Looks and voices. Shots reference these by id — never by repeated text."
        />
      )}
      <div className="grid gap-6 p-6 lg:grid-cols-[1fr_320px]">
        <div className="space-y-2">
          {castStep ? (
            <Panel title="Supporting cast: who is who in every episode" className="mb-2">
              <div className="p-3" id="supporting-cast">
                <SupportingCastPanel
                  slug={slug}
                  groups={castStep.groups}
                  characters={data.characters
                    .filter((c) => !c.trashedAt)
                    .map((c) => ({
                      id: c.id,
                      name: c.name,
                      role: isRoleCharacter(c),
                      sheet: !!(c.description.trim() || c.physicalDescription.trim()),
                      lines: data.dialogueLines.filter((l) => l.characterId === c.id).length,
                      pictures: new Set(
                        data.identityRefs
                          .filter((r) => r.characterId === c.id && r.assetId)
                          .map((r) => r.assetId),
                      ).size,
                    }))}
                  quote={castStep.quote}
                  request={castStep.request}
                />
              </div>
            </Panel>
          ) : null}
          {all && all.items.length ? (
            <Panel title="All characters: descriptions and pictures" className="mb-2">
              <div className="p-3" id="all-characters">
                <AllCharactersPanel
                  slug={slug}
                  items={all.items}
                  engines={all.engines}
                  suggested={SUGGESTED_VIEWS_MODEL}
                  atOnce={getGenerationConfig().limits.maxActivePerProject}
                  activeInProject={activeInProject}
                />
              </div>
            </Panel>
          ) : null}
          {data.characters.map((c) => {
            const looks = data.looks.filter((l) => l.characterId === c.id);
            const voices = data.voiceProfiles.filter((v) => v.characterId === c.id);
            const refs = data.identityRefs.filter((r) => r.characterId === c.id && r.assetId);
            return (
              <Link
                key={c.id}
                href={`/projects/${slug}/characters/${c.id}`}
                className="block border border-line bg-panel px-4 py-3 hover:border-line2 hover:bg-panel2"
              >
                <div className="flex items-center justify-between">
                  <div className="text-[14px] font-medium">{c.name}</div>
                  <div className="flex gap-1.5">
                    <Badge tone={refs.length >= 4 ? "pass" : "warn"}>{refs.length} identity refs</Badge>
                    <Badge tone={looks.some((l) => l.locked) ? "pass" : "warn"}>{looks.length} looks</Badge>
                    <Badge>{voices.length} voices</Badge>
                  </div>
                </div>
                <div className="text-muted">{c.role}</div>
                <p className="mt-1 line-clamp-2 text-muted">{c.description}</p>
              </Link>
            );
          })}
        </div>
        <div className="space-y-4">
          <Panel title={data.project.purpose === "library" ? "New actor" : "New character"}>
            <ActionForm action={saveCharacter} className="space-y-3">
              <input type="hidden" name="projectSlug" value={slug} />
              <Field label="Name">
                <input name="name" required />
              </Field>
              <Field label="Role">
                <input name="role" />
              </Field>
              <Field label="Description">
                <textarea name="description" rows={3} />
              </Field>
              <Button type="submit" variant="primary">
                Create
              </Button>
            </ActionForm>
          </Panel>
          {data.project.purpose === "library" ? null : (
            <LibraryPanel
              slug={slug}
              projectId={data.project.id}
              characters={library.characters}
              available={library.available}
            />
          )}
        </div>
      </div>
    </div>
  );
}
