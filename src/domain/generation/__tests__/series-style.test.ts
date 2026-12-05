import { describe, expect, it } from "vitest";
import { buildSeedProject } from "@/data/seed";
import { buildShotContext } from "@/domain/context";
import { assembleGenerationPackage } from "@/domain/generation-package";
import {
  buildPromptPlan,
  DRAWN_ANIMATION_LINE,
  DRAWN_STYLE_LINE,
  LOOK_WINS_LINE,
  renderPromptPlan,
  seriesStyleLine,
} from "../prompt-plan";

const at = new Date("2026-01-01T00:00:00Z");
const STYLE = "A hand-drawn, 1990s-inspired basketball anime look";

function setup(drawn: boolean) {
  const data = buildSeedProject();
  data.bible.visualStyle = STYLE;
  const shot = data.shots.find((s) => s.characters.length > 0)!;
  // the lead keeps NO style of their own (drawn from photographs); the rest of the cast is drawn
  const [lead] = shot.characters;
  if (drawn)
    for (const c of data.characters) if (c.id !== lead!.characterId) c.artStyle = "hand-drawn 1990s anime";
  return { data, shot, pkg: assembleGenerationPackage(buildShotContext(data, shot.id), at) };
}

describe("the series style in every Shot picture", () => {
  it("a drawn series: the picture opens with the style, drawn not photographed, for every character", () => {
    const { pkg } = setup(true);
    expect(pkg.style.drawnStyle).toBe("hand-drawn 1990s anime");
    const plan = buildPromptPlan(pkg, undefined, { purpose: "production_frame" });
    expect(plan.sections[0]!.key).toBe("subject");
    expect(plan.sections[0]!.lines.slice(0, 2)).toEqual([seriesStyleLine(STYLE), DRAWN_STYLE_LINE]);
    const hard = plan.sections.find((s) => s.key === "hard_constraints")!.lines;
    expect(hard).toContain(DRAWN_STYLE_LINE);
    expect(renderPromptPlan(plan).startsWith(`Subject: ${seriesStyleLine(STYLE)}`)).toBe(true);
  });

  it("a clip keeps its first frame's drawn style, and never re-describes the look", () => {
    const { pkg } = setup(true);
    const plan = buildPromptPlan(pkg, undefined, { purpose: "animate_production_frame" });
    const hard = plan.sections.find((s) => s.key === "hard_constraints")!.lines;
    expect(hard).toContain(DRAWN_ANIMATION_LINE);
    expect(plan.sections.find((s) => s.key === "subject")!.lines).not.toContain(seriesStyleLine(STYLE));
  });

  it("a live-action project: the look is stated, nothing is called an illustration, the package is unchanged", () => {
    const { pkg } = setup(false);
    expect("drawnStyle" in pkg.style).toBe(false);
    const text = renderPromptPlan(buildPromptPlan(pkg, undefined, { purpose: "production_frame" }));
    expect(text).toContain(seriesStyleLine(STYLE));
    expect(text).not.toContain(DRAWN_STYLE_LINE);
  });

  it("an outfit the Shot assigns wins over an older description of clothes or hair", () => {
    const { pkg } = setup(true);
    const withLook = {
      ...pkg,
      characters: pkg.characters.map((c, i) => (i === 0 ? { ...c, look: c.look ?? lookOf() } : c)),
    };
    const hard = buildPromptPlan(withLook, undefined, { purpose: "production_frame" }).sections.find(
      (s) => s.key === "hard_constraints",
    )!.lines;
    expect(hard).toContain(LOOK_WINS_LINE);
  });

  it("an old frozen package with no style still builds", () => {
    const { pkg } = setup(true);
    const old = { ...pkg, style: undefined } as unknown as typeof pkg;
    expect(() => buildPromptPlan(old, undefined, { purpose: "production_frame" })).not.toThrow();
  });
});

function lookOf() {
  return {
    id: "look-1",
    name: "Team uniform",
    locked: true,
    wardrobe: "white jersey",
    shoes: "",
    hair: "",
    makeup: "",
    jewelry: "",
    accessories: "",
  } as unknown as NonNullable<ReturnType<typeof assembleGenerationPackage>["characters"][number]["look"]>;
}
