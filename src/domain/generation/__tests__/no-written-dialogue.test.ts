import { describe, expect, it } from "vitest";
import { buildSeedProject } from "@/data/seed";
import { buildShotContext } from "@/domain/context";
import { assembleGenerationPackage } from "@/domain/generation-package";
import { buildPromptPlan, NO_WRITTEN_DIALOGUE_LINE, renderPromptPlan } from "../prompt-plan";

/** A shot's picture never gets its lines as words to draw (they come back as speech bubbles), and nothing is lettered. */
describe("no written dialogue in pictures or clips", () => {
  const data = buildSeedProject();
  const shot = data.shots.find((s) => s.audio.dialogueLineIds.length > 0)!;
  const pkg = assembleGenerationPackage(buildShotContext(data, shot.id), new Date("2026-01-01T00:00:00Z"));
  const words = pkg.performance.map((p) => p.text.trim()).filter((t) => t.length > 3);

  it("a shot's picture says who speaks and how, never the words; it forbids speech bubbles", () => {
    expect(words.length).toBeGreaterThan(0);
    const text = renderPromptPlan(buildPromptPlan(pkg, undefined, { purpose: "production_frame" }));
    for (const w of words) expect(text).not.toContain(w);
    expect(text).toContain(`${pkg.performance[0]!.speaker} is speaking, mid-line`);
    expect(text).toContain(NO_WRITTEN_DIALOGUE_LINE);
  });

  it("a clip forbids it too, after the lines that protect its first frame", () => {
    const plan = buildPromptPlan(pkg, undefined, { purpose: "animate_production_frame" });
    const hard = plan.sections.find((s) => s.key === "hard_constraints")!.lines;
    expect(hard.at(-1)).toBe(NO_WRITTEN_DIALOGUE_LINE);
    expect(hard[0]).not.toBe(NO_WRITTEN_DIALOGUE_LINE);
  });
});
