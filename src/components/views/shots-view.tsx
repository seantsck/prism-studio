import Link from "next/link";
import { FoldPanel } from "@/components/fold-panel";
import { ReadinessBadge, ScoreBar } from "@/components/shared";
import { AllFramesPanel } from "@/components/shots/all-frames-panel";
import { AllShotsPanel } from "@/components/shots/all-shots-panel";
import { RedoShotsPanel, type TileCheck } from "@/components/shots/redo-shots-panel";
import { PictureChecksPanel, type PictureChecksSummary } from "@/components/shots/picture-checks-panel";
import { userPrice } from "@/domain/pricing/user-price";
import { requireUser } from "@/server/auth";
import { currentPictures, episodeChecksWithAuto, planChecks } from "@/server/picture-checks";
import { Badge, Button, PageHeader, Panel, STATUS_TONE } from "@/components/ui";
import { formatSeconds } from "@/domain/duration";
import type { Episode, ProjectData } from "@/domain/schemas";
import { dialogueSummary, summarizeEpisode } from "@/domain/summary";
import { QA_STATUS_LABELS } from "@/domain/continuity/status";
import { shotPath } from "@/lib/paths";
import { autoUseShotPictures, episodeFramesStateOrNull } from "@/server/episode-frames";
import { episodeRedoStateOrNull } from "@/server/episode-redo";
import { autoUseShotClips } from "@/server/episode-clips";
import { autoUseVoices, episodeVoicesStateOrNull } from "@/server/episode-voices";
import { episodeShotsState } from "@/server/episode-shots";
import { loadPipeline } from "@/server/pipeline";
import { createShot } from "@/server/actions";
import { ActionForm } from "@/components/action-form";

export async function ShotsView({ data: loaded, episode }: { data: ProjectData; episode: Episode }) {
  // a finished picture becomes its Shot's picture (a Shot with none only; one already chosen is never replaced)
  // and a finished recording becomes its line's chosen take; a kept voice its speaker's voice
  // finished pictures, voices and clips are put to use before the page is drawn
  const data = await autoUseShotClips(
    await autoUseVoices(await autoUseShotPictures(loaded, episode.id)),
    episode.id,
  );
  const summaries = summarizeEpisode(data, episode);
  const pipeline = await loadPipeline(data);
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const slug = data.project.slug;
  const step = scenes.length ? await episodeShotsState(data, episode) : null;
  // (worked out apart from the rest: if it cannot be, the page says so and the Shots below are still listed)
  const frames = summaries.length ? await episodeFramesStateOrNull(data, episode) : null;
  const voices = summaries.length ? await episodeVoicesStateOrNull(data, episode) : null;
  const redo = summaries.length ? await episodeRedoStateOrNull(data, episode) : null;
  const checked = redo && redo.scenes.length ? await pictureChecksOf(data, episode) : null;
  // every scene has its shots and no plan is waiting: the step is done, and the next one is the one in front
  const planned = !!step && step.scenes.length > 0 && step.scenes.every((s) => s.status === "made");
  const shotCount = step ? step.scenes.reduce((n, s) => n + s.shots, 0) : 0;

  return (
    <div>
      <PageHeader
        title={`Shots — ${episode.title}`}
        subtitle={`${summaries.length} shots · ${summaries.filter((s) => s.report.ready).length} ready to generate`}
      />
      <div className="space-y-6 p-6">
        {step ? (
          <FoldPanel
            id="all-shots"
            title="All shots: plan every scene of this episode"
            done={planned}
            summary={`${shotCount} shot${shotCount === 1 ? "" : "s"} in ${step.scenes.length} scene${step.scenes.length === 1 ? "" : "s"}`}
            testId="all-shots-fold"
          >
            <AllShotsPanel slug={slug} episodeId={episode.id} {...step} />
          </FoldPanel>
        ) : null}
        {frames ? (
          <Panel title="Pictures for every shot">
            <div id="all-frames" className="scroll-mt-4">
              <AllFramesPanel slug={slug} episodeId={episode.id} {...frames} />
            </div>
          </Panel>
        ) : summaries.length ? (
          <Panel title="Pictures for every shot">
            <p
              id="all-frames"
              className="scroll-mt-4 text-[12.5px] text-warn"
              data-testid="all-frames-unavailable"
            >
              This step could not be shown right now. The shots below are not affected: open a shot to make
              its picture there. Reload the page to try again.
            </p>
          </Panel>
        ) : null}
        {checked ? (
          <Panel title="Check pictures before filming">
            <div id="check-pictures" className="scroll-mt-4">
              <PictureChecksPanel slug={slug} episodeId={episode.id} summary={checked.summary} />
            </div>
          </Panel>
        ) : null}
        {redo && redo.scenes.length ? (
          <Panel title="Redo pictures">
            <div id="redo-pictures" className="scroll-mt-4">
              <RedoShotsPanel slug={slug} episodeId={episode.id} checks={checked?.tiles ?? {}} {...redo} />
            </div>
          </Panel>
        ) : null}
        {summaries.length ? (
          <p className="text-[12.5px] text-muted" data-testid="shots-film-link">
            Clips of the shots are made on their own page, once the lines are recorded:{" "}
            <Link className="text-accent hover:underline" href={`/projects/${slug}/film?ep=${episode.slug}`}>
              Film
            </Link>
            .
          </p>
        ) : null}
        {voices && voices.lines.length ? (
          <p className="text-[12.5px] text-muted" data-testid="shots-voices-link">
            Voices for the {voices.lines.length} spoken line{voices.lines.length === 1 ? "" : "s"} now have
            their own page:{" "}
            <Link
              className="text-accent hover:underline"
              href={`/projects/${slug}/voices?ep=${episode.slug}`}
            >
              Voices
            </Link>
            .
          </p>
        ) : null}
        {scenes.map((scene) => {
          const items = summaries.filter((s) => s.ctx.shot.sceneId === scene.id);
          return (
            <section key={scene.id}>
              <div className="mb-1.5 flex items-center justify-between">
                <h2 className="text-[12px] font-semibold">
                  <span className="mr-2 font-mono text-muted">{scene.sceneNumber}</span>
                  {scene.slugline}
                </h2>
                <ActionForm action={createShot} className="flex items-center gap-1">
                  <input type="hidden" name="projectSlug" value={slug} />
                  <input type="hidden" name="sceneId" value={scene.id} />
                  <input name="title" placeholder="New shot title" className="!w-44 !py-0.5" />
                  <Button size="sm" type="submit">
                    + Shot
                  </Button>
                </ActionForm>
              </div>
              <div className="border border-line">
                <table className="w-full text-left text-[12px]">
                  <thead className="bg-panel text-[10.5px] uppercase tracking-wide text-muted">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Shot</th>
                      <th className="font-medium">Title</th>
                      <th className="font-medium">Location</th>
                      <th className="font-medium">Cast</th>
                      <th className="font-medium">Dialogue</th>
                      <th className="font-medium">Duration</th>
                      <th className="font-medium">Status</th>
                      <th className="font-medium">Prep</th>
                      <th className="font-medium">Preflight</th>
                      <th className="font-medium">Pipeline</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map(({ ctx, report }) => (
                      <tr key={ctx.shot.id} className="border-t border-line hover:bg-panel2">
                        <td className="px-3 py-1.5 font-mono">
                          <Link
                            className="text-accent hover:underline"
                            href={shotPath(slug, episode.slug, ctx.shot.id)}
                          >
                            {ctx.shot.shotCode}
                          </Link>
                        </td>
                        <td>
                          <Link href={shotPath(slug, episode.slug, ctx.shot.id)} className="hover:underline">
                            {ctx.shot.title}
                          </Link>
                        </td>
                        <td className="text-muted">{ctx.location?.name ?? "—"}</td>
                        <td className="text-muted">
                          {ctx.characters.map((c) => c.character?.name).join(", ") || "—"}
                        </td>
                        <td className="max-w-56 truncate text-muted">{dialogueSummary(ctx) || "—"}</td>
                        <td className="font-mono">
                          {formatSeconds(ctx.duration.durationMs)}
                          <span className="ml-1 text-[10px] text-faint">
                            {ctx.duration.source === "performance"
                              ? "perf"
                              : ctx.duration.source === "manual_fallback"
                                ? "fallback"
                                : ""}
                          </span>
                        </td>
                        <td>
                          <Badge tone={STATUS_TONE[ctx.shot.status]}>{ctx.shot.status}</Badge>
                        </td>
                        <td>
                          <ScoreBar score={report.score} />
                        </td>
                        <td>
                          <ReadinessBadge report={report} />
                        </td>
                        <td data-testid="shot-pipeline" data-shot={ctx.shot.shotCode}>
                          {(() => {
                            const p = pipeline.shots.get(ctx.shot.id);
                            return (
                              <div className="flex flex-wrap gap-1">
                                <Badge tone={report.ready ? "pass" : "warn"}>
                                  {report.ready ? "PREP READY" : "PREP"}
                                </Badge>
                                <Badge tone={p?.generated ? "info" : "neutral"}>
                                  {p?.generated ? "GENERATED" : "NOT GENERATED"}
                                </Badge>
                                <Badge
                                  tone={
                                    p?.qaStatus === "failed"
                                      ? "fail"
                                      : p?.qaStatus === "passed"
                                        ? "pass"
                                        : p?.qaStatus === "passed_with_warnings"
                                          ? "warn"
                                          : "neutral"
                                  }
                                >
                                  {QA_STATUS_LABELS[p?.qaStatus ?? "not_started"].replace(/^QA /, "QA ")}
                                </Badge>
                                <Badge tone={p?.approved ? "pass" : "neutral"}>
                                  {p?.approved ? "APPROVED" : "NOT APPROVED"}
                                </Badge>
                              </div>
                            );
                          })()}
                        </td>
                      </tr>
                    ))}
                    {items.length === 0 ? (
                      <tr>
                        <td colSpan={10} className="px-3 py-3 text-muted">
                          No shots in this scene yet.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** The picture checks of this Episode (docs/picture-checks.md): a summary for the box, one result per picture tile. */
async function pictureChecksOf(
  data: ProjectData,
  episode: Episode,
): Promise<{ summary: PictureChecksSummary; tiles: Record<string, TileCheck> } | null> {
  try {
    const checks = await episodeChecksWithAuto(data, episode);
    const tiles: Record<string, TileCheck> = {};
    let lookedRight = 0;
    let needALook = 0;
    for (const [shotId, c] of checks.byShot) {
      tiles[shotId] = { status: c.status, verdict: c.verdict, problems: c.problems };
      if (c.verdict === "looks_right") lookedRight++;
      if (c.verdict === "needs_a_look") needALook++;
    }
    const pictures = currentPictures(data, episode);
    const unchecked = new Set(checks.unchecked);
    const scenes = data.scenes
      .filter((s) => s.episodeId === episode.id)
      .sort((a, b) => a.order - b.order)
      .map((s) => ({
        id: s.id,
        number: s.sceneNumber,
        heading: s.slugline,
        unchecked: pictures.filter((p) => p.sceneId === s.id && unchecked.has(p.shotId)).length,
      }))
      .filter((s) => pictures.some((p) => p.sceneId === s.id));
    // the most a picture's check can cost, from a few of this Episode's pictures
    const user = await requireUser();
    const sample = planChecks(
      data,
      episode,
      pictures.slice(0, 10).map((p) => p.shotId),
      user.id,
    );
    const most = sample.length ? Math.max(...sample.map((p) => p.estimateUsd)) : null;
    const failedIds = new Set(checks.failed);
    const lastError =
      [...checks.byShot]
        .filter(([id]) => failedIds.has(id))
        .map(([, c]) => c)
        .sort((a, b) => (b.checkedAt ?? "").localeCompare(a.checkedAt ?? ""))[0]?.error ?? null;
    return {
      summary: {
        scenes,
        lookedRight,
        needALook,
        unchecked: checks.unchecked.length,
        failed: checks.failed.length,
        queued: checks.queued,
        auto: checks.auto,
        unavailable: checks.unavailable,
        perPictureUsd: most == null ? null : userPrice(most),
        lastError,
      },
      tiles,
    };
  } catch (err) {
    console.error("[picture-checks] the check box could not be read", { episodeId: episode.id, err });
    return null;
  }
}
