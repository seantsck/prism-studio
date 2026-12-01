"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { canPlanScene, type EpisodeShotScene, type EpisodeShotsState } from "@/domain/episode-shots";
import { priceText } from "@/domain/pricing/user-price";
import { cn } from "@/lib/utils";
import type { ActionResult } from "@/server/action-result";
import { createEpisodeShots, planEpisodeShots } from "@/server/shot-list-actions";

const PLAN_FORM = "all-shots-plan";
const CREATE_FORM = "all-shots-create";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The browser's own confirmation. null when it answered "no" at once: its dialogs are switched off for this page, so
 * the question is asked in the page instead of doing nothing silently.
 */
function confirmNow(question: string): boolean | null {
  const asked = performance.now();
  if (window.confirm(question)) return true;
  return performance.now() - asked < 40 ? null : false;
}

/**
 * One press of a button here: the question asked first and the form as it stood when pressed; for creating, also the
 * scenes ticked at that moment.
 */
type Step = { question: string; data: FormData } & (
  { kind: "plan" } | { kind: "create"; scenes: Array<Pick<EpisodeShotScene, "sceneId" | "number" | "plan">> }
);

/**
 * The Shots of a whole Episode at once, like All locations, All characters and All looks: 1) Prism plans the Shots of
 * every ticked Scene, all for one total price and one confirmation; 2) the creator looks the plans over (each Scene's
 * plan has its own page for changes) and creates them together. Every new Shot gets its Scene's Location, the people
 * in frame and what each one wears there, which can be changed here per Scene before the Shots are made.
 */
export function AllShotsPanel({
  slug,
  episodeId,
  scenes,
  writer,
  off,
}: {
  slug: string;
  episodeId: string;
} & EpisodeShotsState) {
  // scenes the creator left out of planning; planned scenes the creator ticked or unticked for creating (until then a
  // scene's planned shots are created unless it has shots already: creating adds to them)
  const [unpicked, setUnpicked] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  // what someone wears in a scene, where the creator changed the first guess (`${sceneId}:${characterId}` → Look id)
  const [wear, setWear] = useState<Record<string, string>>({});
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"plan" | "create" | null>(null);
  // a confirmation asked in the page, when the browser's own dialogs are blocked
  const [asking, setAsking] = useState<Step | null>(null);
  // how far creating has come
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const router = useRouter();
  // run here rather than through a form's own result: the form is gone once nothing is left for it to do, and what
  // it did has to stay on screen
  const run = (step: Step) => {
    if (busy) return;
    const answer = confirmNow(step.question);
    if (answer) void go(step);
    else if (answer === null) setAsking(step);
  };
  const go = async (step: Step) => {
    setAsking(null);
    setBusy(step.kind);
    setError(null);
    setDone(null);
    try {
      if (step.kind === "plan") {
        // planning shows in the rows themselves, as long as it lasts
        const r = await planEpisodeShots(step.data);
        if (!r.ok) setError(r.error);
        return;
      }
      // created scene by scene: each request is short, the rows fill in as it goes, and a scene that cannot be
      // created does not hold back the others
      let shots = 0;
      let made = 0;
      const refused: string[] = [];
      setProgress({ done: 0, total: step.scenes.length });
      for (const [i, scene] of step.scenes.entries()) {
        const form = new FormData();
        form.set("projectSlug", slug);
        form.set("episodeId", episodeId);
        form.set("proposalId", scene.plan!.id);
        for (const [k, v] of step.data.entries())
          if (k.startsWith(`look:${scene.sceneId}:`) && typeof v === "string") form.set(k, v);
        let r: ActionResult;
        try {
          r = await createEpisodeShots(form);
        } catch {
          r = { ok: false, error: "It could not be done right now. Try again." };
        }
        if (r.ok) {
          shots += Number(/Created (\d+) shot/.exec(r.message ?? "")?.[1] ?? scene.plan!.shots);
          made++;
        } else refused.push(`Scene ${scene.number}: ${r.error}`);
        setProgress({ done: i + 1, total: step.scenes.length });
      }
      // what was created stays on screen
      if (made) setDone(`Created ${plural(shots, "shot")} in ${plural(made, "scene")}.`);
      if (refused.length)
        setError(
          `Not created: ${refused.slice(0, 3).join(" ")}${refused.length > 3 ? ` (and ${refused.length - 3} more)` : ""}`,
        );
    } catch {
      setError("It could not be done right now. Try again.");
    } finally {
      setBusy(null);
      setProgress(null);
      // also after a refusal: some scenes may have been started before it
      router.refresh();
    }
  };
  const toggle = (set: Set<string>, id: string) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const made = scenes.filter((s) => s.shots > 0);
  const shots = scenes.reduce((n, s) => n + s.shots, 0);
  const planning = scenes.filter((s) => s.status === "planning");
  const planned = scenes.filter((s) => s.status === "planned" && s.plan);
  const toPlan = scenes.filter((s) => canPlanScene(s) && !unpicked.has(s.sceneId));
  const creating = (s: EpisodeShotScene) => picked[s.sceneId] ?? s.shots === 0;
  const toCreate = planned.filter(creating);
  const planCost = toPlan.reduce((n, s) => n + (s.costUsd ?? 0), 0);
  const price = writer?.paid ? priceText(planCost) : "free";
  const newShots = toCreate.reduce((n, s) => n + (s.plan?.shots ?? 0), 0);
  const unplaced = scenes.filter((s) => !s.placed && s.status !== "made").length;

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="all-shots">
      <RefreshWhileActive active={planning.length > 0} intervalMs={4000} />
      <p className="text-muted">
        Each scene is split into shots: who is in frame, how close, and which lines each shot covers. Prism
        proposes them from the script. You look them over here (each scene&apos;s plan can be changed on its
        own page), then they are created with their location, the people in frame and what each one wears.
      </p>
      <p data-testid="all-shots-summary">
        <span className={made.length === scenes.length && scenes.length > 0 ? "text-pass" : undefined}>
          {made.length === scenes.length && scenes.length > 0 ? "✓ " : ""}
          {made.length} of {plural(scenes.length, "scene")} {made.length === 1 ? "has" : "have"} shots
          {shots ? ` (${plural(shots, "shot")})` : ""}.
        </span>
        {planning.length ? (
          <span className="text-muted" data-testid="all-shots-planning">
            {" "}
            Prism is planning {plural(planning.length, "scene")}, one after the other. You can leave this
            page: it carries on.
          </span>
        ) : null}
      </p>
      {done ? (
        <p className="text-pass" data-testid="all-shots-done">
          {done}
        </p>
      ) : null}
      {unplaced ? (
        <p className="text-warn" data-testid="all-shots-unplaced-note">
          {plural(unplaced, "scene")} {unplaced === 1 ? "has" : "have"} no location yet, so{" "}
          {unplaced === 1 ? "its" : "their"} shots would have none. Set the places first (step 1 of getting
          this episode ready).
        </p>
      ) : null}

      <ul className="divide-y divide-line border border-line" data-testid="all-shots-scenes">
        {scenes.map((s) => (
          <SceneRow
            key={s.sceneId}
            s={s}
            plan={canPlanScene(s) && !unpicked.has(s.sceneId)}
            create={s.status === "planned" && creating(s)}
            onPlan={() => setUnpicked((u) => toggle(u, s.sceneId))}
            onCreate={() => setPicked((p) => ({ ...p, [s.sceneId]: !creating(s) }))}
            wear={wear}
            onWear={(characterId, lookId) =>
              setWear((w) => ({ ...w, [`${s.sceneId}:${characterId}`]: lookId }))
            }
          />
        ))}
      </ul>

      <div className="flex flex-wrap items-start gap-3">
        {toCreate.length ? (
          <form
            id={CREATE_FORM}
            onSubmit={(e) => {
              e.preventDefault();
              run({
                kind: "create",
                data: new FormData(e.currentTarget),
                scenes: toCreate.map(({ sceneId, number, plan }) => ({ sceneId, number, plan })),
                question: `Create ${plural(newShots, "shot")} in ${plural(toCreate.length, "scene")}, as planned? Each one gets its scene's location, the people in frame and their outfits. You can change any shot afterwards.`,
              });
            }}
          >
            <Button type="submit" variant="primary" disabled={busy !== null} data-testid="all-shots-create">
              {busy === "create"
                ? `Creating… ${progress ? `${progress.done} of ${plural(progress.total, "scene")} done` : ""}`
                : `Create the ${plural(newShots, "shot")} of ${plural(toCreate.length, "scene")}`}
            </Button>
            {busy === "create" ? (
              <span className="ml-2 text-muted" data-testid="all-shots-creating">
                Keep this page open until it finishes.
              </span>
            ) : null}
          </form>
        ) : null}
        {toPlan.length && writer ? (
          <form
            id={PLAN_FORM}
            onSubmit={(e) => {
              e.preventDefault();
              run({
                kind: "plan",
                data: new FormData(e.currentTarget),
                question: `Have Prism plan the shots of ${plural(toPlan.length, "scene")} with ${writer.label} for ${price}? It plans one scene after the other, so a long episode takes several minutes. Nothing is created until you have looked the plans over.`,
              });
            }}
          >
            <input type="hidden" name="projectSlug" value={slug} />
            <input type="hidden" name="episodeId" value={episodeId} />
            <input type="hidden" name="model" value={writer.model} />
            <input type="hidden" name="confirmedTotalUsd" value={planCost.toFixed(4)} />
            <Button
              type="submit"
              variant={toCreate.length ? undefined : "primary"}
              disabled={busy !== null}
              data-testid="all-shots-plan"
            >
              {busy === "plan"
                ? "Starting…"
                : `Plan the shots of ${plural(toPlan.length, "scene")} with Prism · ${price}`}
            </Button>
          </form>
        ) : null}
      </div>
      {asking ? (
        <div
          role="alertdialog"
          aria-label="Confirm"
          className="flex flex-wrap items-center gap-2 rounded-[3px] border border-accent/60 bg-accent/5 p-2"
          data-testid="all-shots-confirm"
        >
          <span className="max-w-[70ch]">{asking.question}</span>
          <Button type="button" variant="primary" onClick={() => void go(asking)} data-testid="all-shots-yes">
            Yes, go ahead
          </Button>
          <button
            type="button"
            className="px-2 py-0.5 text-muted hover:text-fg"
            onClick={() => setAsking(null)}
          >
            Cancel
          </button>
        </div>
      ) : null}
      {error ? (
        <p className="text-fail" role="alert" data-testid="all-shots-error">
          {error}
        </p>
      ) : null}
      {!writer && off && scenes.some((s) => s.status !== "made") ? (
        <p className="text-muted" data-testid="all-shots-off">
          {off}
        </p>
      ) : null}
    </div>
  );
}

function SceneRow({
  s,
  plan,
  create,
  onPlan,
  onCreate,
  wear,
  onWear,
}: {
  s: EpisodeShotScene;
  /** ticked to be planned / to have its planned shots created */
  plan: boolean;
  create: boolean;
  onPlan: () => void;
  onCreate: () => void;
  wear: Record<string, string>;
  onWear: (characterId: string, lookId: string) => void;
}) {
  const plannable = canPlanScene(s);
  const planned = s.status === "planned" && s.plan;
  return (
    <li
      className="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2"
      data-testid="all-shots-scene"
      data-scene={s.number}
      data-status={s.status}
    >
      <span className="w-4 shrink-0 pt-0.5">
        {plannable ? (
          <input
            type="checkbox"
            name="sceneId"
            value={s.sceneId}
            form={PLAN_FORM}
            checked={plan}
            onChange={onPlan}
            className="!w-auto"
            aria-label={`Plan scene ${s.number}`}
          />
        ) : planned ? (
          <input
            type="checkbox"
            name="proposalId"
            value={s.plan!.id}
            form={CREATE_FORM}
            checked={create}
            onChange={onCreate}
            className="!w-auto"
            aria-label={`Create the shots of scene ${s.number}`}
          />
        ) : null}
      </span>
      <span className="w-7 shrink-0 font-mono text-muted">{s.number}</span>
      <span className="min-w-0 flex-1 basis-64">
        <span className="font-medium">{s.heading}</span>{" "}
        <span className="text-muted">
          · {s.lines} line{s.lines === 1 ? "" : "s"}
        </span>
        {!s.placed && s.status !== "made" ? (
          <span className="text-warn" data-testid="all-shots-unplaced">
            {" "}
            · no location yet
          </span>
        ) : null}
        {planned && s.wardrobe.length ? (
          <span
            className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted"
            data-testid="all-shots-wear"
          >
            <span>Wearing:</span>
            {s.wardrobe.map((w) =>
              w.looks.length === 0 ? (
                <span key={w.characterId} className="text-warn">
                  {w.name}: no look yet
                </span>
              ) : w.looks.length === 1 ? (
                <span key={w.characterId}>
                  {w.name}: {w.looks[0]!.name}
                </span>
              ) : (
                <label key={w.characterId} className="inline-flex items-center gap-1">
                  {w.name}
                  <select
                    name={`look:${s.sceneId}:${w.characterId}`}
                    form={CREATE_FORM}
                    value={wear[`${s.sceneId}:${w.characterId}`] ?? w.lookId ?? ""}
                    onChange={(e) => onWear(w.characterId, e.target.value)}
                    className="!w-auto !py-0.5"
                    aria-label={`What ${w.name} wears in scene ${s.number}`}
                  >
                    {w.looks.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                    <option value="">No look</option>
                  </select>
                </label>
              ),
            )}
          </span>
        ) : null}
        {planned && s.plan!.list.length ? (
          <details className="group mt-1 text-muted" data-testid="all-shots-list">
            <summary className="text-accent hover:underline">
              <span className="group-open:hidden">Show</span>
              <span className="hidden group-open:inline">Hide</span>{" "}
              {s.plan!.list.length === 1 ? "the shot" : `the ${s.plan!.list.length} shots`}
            </summary>
            <ol className="mt-1 list-decimal space-y-0.5 pl-5">
              {s.plan!.list.map((x, i) => (
                <li key={i}>
                  <span className="text-fg">{x.title}</span> · {x.detail}
                </li>
              ))}
            </ol>
          </details>
        ) : null}
      </span>
      <span
        className={cn(
          "shrink-0 text-right",
          s.status === "made"
            ? "text-pass"
            : s.status === "failed" || s.status === "stale"
              ? "text-warn"
              : "text-muted",
        )}
        data-testid="all-shots-status"
      >
        {s.status === "made" ? (
          <>
            ✓ {plural(s.shots, "shot")}{" "}
            <Link
              href={s.href}
              className="text-muted hover:text-fg hover:underline"
              data-testid="all-shots-again"
            >
              · {s.plan ? "plan again" : "plan with Prism"}
            </Link>
          </>
        ) : s.status === "planning" ? (
          s.running ? (
            "Prism is planning it now…"
          ) : (
            "Waiting its turn"
          )
        ) : planned ? (
          <>
            <span className="text-fg">{plural(s.plan!.shots, "shot")} planned</span>
            {s.shots ? ` (it has ${s.shots} already)` : ""} ·{" "}
            <Link href={s.plan!.href} className="text-accent hover:underline" data-testid="all-shots-review">
              Change it
            </Link>
          </>
        ) : s.status === "stale" ? (
          "Its script changed after it was planned: plan it again"
        ) : s.status === "failed" ? (
          <>
            Prism could not plan it: try again
            {s.failure ? <span className="block max-w-[44ch] text-muted">{s.failure}</span> : null}
          </>
        ) : s.costUsd == null ? (
          (s.reason ?? "It cannot be planned.")
        ) : (
          "Not planned yet"
        )}
      </span>
    </li>
  );
}
