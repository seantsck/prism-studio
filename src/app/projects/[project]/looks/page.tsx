import Link from "next/link";
import { notFound } from "next/navigation";
import { LooksEditor } from "@/components/characters/looks-editor";
import { AllLooksPanel, type AllLooksCharacter } from "@/components/looks/all-looks-panel";
import { PageHeader, Panel } from "@/components/ui";
import type { WritingProposal } from "@/data/writing-repository";
import { titleCase } from "@/domain/episode-prep";
import { isLooksRequest, lookEvidence, looksInstruction, parseLookIdeas } from "@/domain/look-plan";
import { getGenerationConfig, getGenerationRepo } from "@/server/generation";
import {
  autoAddLookPictures,
  hasOwnPicture,
  lookPictureState,
  quoteLookPictures,
} from "@/server/look-pictures";
import { studioModels } from "@/server/reference-studio";
import { SUGGESTED_VIEWS_MODEL } from "@/server/reference-views";
import { requireProject, requireProjectFresh } from "@/server/repo";
import { quoteLooksPlan } from "@/server/series-start";
import { getWritingRepo } from "@/server/story";

export const dynamic = "force-dynamic";

/**
 * Every Character's Looks in one place: a Look is an outfit (wardrobe, shoes, jewelry, hair, makeup, accessories) a
 * Character wears in some scenes, with its own pictures. A Shot uses the Look its Character wears there.
 */
export default async function LooksPage({ params }: { params: Promise<{ project: string }> }) {
  const { project: slug } = await params;
  let data = await requireProject(slug);
  if (!data) notFound();

  // the all-looks step (a story only): the looks the scripts need, planned by Prism, and a picture of each
  let all: Parameters<typeof AllLooksPanel>[0] | null = null;
  if (data.project.purpose !== "library") {
    const cast = () => data.characters.filter((c) => !c.trashedAt);
    const generation = await getGenerationRepo({ startInlineWorker: false });
    const attemptsOf = new Map(
      await Promise.all(
        cast()
          .filter((c) => data.looks.some((l) => l.characterId === c.id))
          .map(
            async (c) =>
              [
                c.id,
                await generation.listSubjectImageAttempts({ kind: "character", characterId: c.id }),
              ] as const,
          ),
      ),
    );
    // a finished picture made here becomes its Look's picture (a Look with none only)
    if ((await autoAddLookPictures(slug, data, attemptsOf)).length) data = await requireProjectFresh(slug);

    const evidence = lookEvidence(data);
    const { covered } = looksInstruction(data, evidence);
    const q = quoteLooksPlan(data);
    // the newest plan request (kept with Episode 1), while it is not applied or discarded
    let latest: WritingProposal | null = null;
    const firstEpisode = [...data.episodes].sort((a, b) => a.number - b.number)[0];
    if (firstEpisode) {
      const writing = await getWritingRepo();
      for (const s of await writing.listSessions(data.project.id, firstEpisode.id))
        for (const p of await writing.listProposals(data.project.id, s.id))
          if (isLooksRequest(p.instruction, data.project.id) && (!latest || p.createdAt > latest.createdAt))
            latest = p;
    }
    const open = latest && latest.status !== "rejected" && latest.status !== "accepted" ? latest : null;

    const characters: AllLooksCharacter[] = cast()
      .filter((c) => data.looks.some((l) => l.characterId === c.id))
      .map((c) => ({
        id: c.id,
        name: c.name,
        hasViews: hasOwnPicture(data, c.id),
        looks: data.looks
          .filter((l) => l.characterId === c.id)
          .map((l) => lookPictureState(data, l, attemptsOf.get(c.id) ?? [])),
      }));
    const engines = studioModels()
      .models.filter((m) => m.available && (m.images || m.text))
      .map((m) => ({ value: m.value, label: m.label, paid: m.paid, test: m.test }));
    // priced only where a picture can be made now: no picture, not being made, not locked, a character with pictures
    const toPrice = data.looks.filter((l) => {
      const c = characters.find((x) => x.id === l.characterId);
      const state = c?.looks.find((x) => x.id === l.id);
      return !!c?.hasViews && !!state && !state.picture && !state.making && !l.locked;
    });
    const { prices } = await quoteLookPictures(data, toPrice, engines);
    all = {
      slug,
      toPlan: covered.map((e) => ({
        id: e.character.id,
        name: e.character.name,
        where: e.occasions
          .slice(0, 2)
          .map((o) => titleCase(o.where))
          .join(", "),
      })),
      more: evidence.length - covered.length,
      quote: q.ok
        ? { ok: true, model: q.model, label: q.label, paid: q.paid, usd: q.usd }
        : { ok: false, reason: q.reason },
      request: open
        ? {
            id: open.id,
            status: open.status,
            plan: open.status === "ready" && open.result ? parseLookIdeas(open.result.ideas, cast()) : null,
          }
        : null,
      characters,
      engines,
      suggested: SUGGESTED_VIEWS_MODEL,
      prices,
      atOnce: getGenerationConfig().limits.maxActivePerProject,
      activeInProject: (await (await getGenerationRepo()).listActiveProjectJobs(data.project.id)).length,
    };
  }
  const total = data.looks.length;
  return (
    <div>
      <PageHeader
        title="Looks"
        subtitle={`${total} Look${total === 1 ? "" : "s"} across ${data.characters.length} character${data.characters.length === 1 ? "" : "s"}`}
      />
      <div className="space-y-4 p-6">
        <p className="max-w-[80ch] text-[12.5px] text-muted" data-testid="looks-explainer">
          A Look is an outfit a character wears in some scenes: wardrobe, shoes, jewelry, hair, makeup and
          accessories, with its own pictures. A shot uses the Look its character wears there, so the clothes
          match from shot to shot. Lock a Look when it is final: a locked Look can&apos;t be edited by
          accident. A character&apos;s face comes from their reference set, not from a Look.
        </p>
        {all ? (
          <Panel title="All looks: what everyone wears, and a picture of each" className="max-w-4xl">
            <div className="p-3" id="all-looks">
              <AllLooksPanel {...all} />
            </div>
          </Panel>
        ) : null}
        {data.characters.length === 0 ? <p className="text-[12.5px] text-faint">No characters yet.</p> : null}
        {data.characters.map((c) => {
          const looks = data.looks.filter((l) => l.characterId === c.id);
          return (
            <div key={c.id} id={`looks-${c.id}`} className="scroll-mt-4" data-testid="looks-character">
              <Panel
                title={`${c.name} · ${looks.length} Look${looks.length === 1 ? "" : "s"}`}
                actions={
                  <Link
                    href={`/projects/${slug}/characters/${c.id}`}
                    className="text-[12px] text-accent hover:underline"
                  >
                    Open {c.name}
                  </Link>
                }
              >
                <LooksEditor
                  slug={slug}
                  character={c}
                  looks={looks}
                  episodes={data.episodes}
                  assets={data.assets}
                />
              </Panel>
            </div>
          );
        })}
      </div>
    </div>
  );
}
