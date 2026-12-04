import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CastCheck, EpisodeFrameShot, EpisodeFramesState, OutfitFix } from "@/server/episode-frames";

/**
 * Pictures for every shot, as the page first shows it (markup only: nothing runs, the server actions are stubbed).
 * What is checked here is what is SAID before anything is made: the price of exactly the pictures chosen, and which of
 * them the engine would draw without a picture of their place.
 */
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...rest }, children),
}));
vi.mock("@/components/images/refresh-while-active", () => ({ RefreshWhileActive: () => null }));
vi.mock("@/server/episode-frame-actions", () => ({
  makeEpisodeFrames: vi.fn(),
  readyEpisodeScene: vi.fn(),
  swapShotPerson: vi.fn(),
}));

const { AllFramesPanel } = await import("../all-frames-panel");

const PAID = "openai-image/gpt-image-2.5-flare";
const TEST = "mock/mock-image-1";
const shot = (code: string, extra: Partial<EpisodeFrameShot> = {}): EpisodeFrameShot => ({
  id: `shot-${code}`,
  code,
  title: `Shot ${code}`,
  href: `/projects/p/episodes/ep-1/shots/shot-${code}`,
  picture: null,
  outdated: false,
  making: null,
  failed: null,
  failedTry: null,
  refused: false,
  unused: null,
  settle: false,
  needsDetails: false,
  blockers: [],
  ...extra,
});
/**
 * Two scenes, three shots ready to draw (1A, 1B, 2A) and one whose finished picture waits on the shot to be chosen
 * (2B: it is not drawn again here): details filled in, nothing made.
 */
const CHOOSE = { settle: true, unused: "A picture is ready: open the shot to use it." } as const;
const state = (over: Partial<EpisodeFramesState> = {}): EpisodeFramesState => ({
  scenes: [
    { id: "s1", number: "1", heading: "INT. GYM - DAY", outdoors: false, shots: [shot("1A"), shot("1B")] },
    {
      id: "s2",
      number: "2",
      heading: "EXT. GATE - DAY",
      outdoors: true,
      shots: [shot("2A"), shot("2B", CHOOSE)],
    },
  ],
  details: {
    sceneIds: [],
    counts: { shots: 0, links: 0, camera: 0, blocking: 0, weather: 0, outdoor: 0, dressed: 0, outdated: 0 },
    looks: [],
    locations: [],
    weather: "Clear",
    maxWeather: 120,
  },
  engines: [
    { value: PAID, label: "GPT Image 2.5 Flare", paid: true, test: false },
    { value: TEST, label: "Mock Image 1", paid: false, test: true },
  ],
  suggested: PAID,
  prices: {
    [PAID]: { "shot-1A": 0.2318, "shot-1B": 0.2318, "shot-2A": 0.0248, "shot-2B": 0.2318 },
    [TEST]: { "shot-1A": 0, "shot-1B": 0, "shot-2A": 0, "shot-2B": 0 },
  },
  problems: { [PAID]: {}, [TEST]: {} },
  placeLeftOut: {
    [PAID]: { limit: 16, takesPlaces: true, shotIds: [] },
    [TEST]: { limit: 0, takesPlaces: false, shotIds: ["shot-1A", "shot-1B", "shot-2A", "shot-2B"] },
  },
  outfitFixes: [],
  castChecks: [],
  atOnce: 3,
  activeInProject: 0,
  refusing: 0,
  ...over,
});
const html = (s: EpisodeFramesState) =>
  renderToStaticMarkup(createElement(AllFramesPanel, { slug: "p", episodeId: "e1", ...s }));
/** The text of the one element with this test id ("" when it is not on the page). */
const said = (markup: string, testId: string) => {
  const m = markup.match(new RegExp(`<([a-z0-9]+)[^>]*data-testid="${testId}"[^>]*>(.*?)</\\1>`, "s"));
  return m
    ? m[2]!
        .replace(/<!-- -->/g, "")
        .replace(/<[^>]+>/g, "")
        .replace(/&#x27;/g, "'")
        .replace(/&amp;/g, "&")
    : "";
};

describe("pictures for every shot: what is said before anything is made", () => {
  it("prices exactly the pictures to be made (each at three times its cost, in whole cents)", () => {
    const page = html(state());
    // 1A and 1B at $0.70 each, 2A at $0.08; 2B's picture is made already and waits to be chosen on the shot
    expect(said(page, "all-frames-make")).toBe("Make 3 pictures · $1.48");
    // a shot with lines is drawn like any other (a voice chosen later does not mark its picture): nothing is left out
    // on that account, and nothing is asked about it
    expect(page).not.toContain("all-frames-lines");
    expect(page).not.toContain("with lines");
    expect(page).not.toContain('data-testid="all-frames-no-place"');
    // several scenes can be made: all of them can be ticked or unticked at once
    expect(said(page, "all-frames-tick-all")).toBe("tick all");
    expect(said(page, "all-frames-tick-none")).toBe("untick all");
  });

  it("says how many of those pictures the engine would draw without a picture of their place, and why", () => {
    const some = html(
      state({
        placeLeftOut: {
          [PAID]: { limit: 16, takesPlaces: true, shotIds: ["shot-1A", "shot-1B", "shot-2B"] },
          [TEST]: { limit: 0, takesPlaces: false, shotIds: [] },
        },
      }),
    );
    // 2B is among them but is not being made (its picture waits to be chosen): it is not counted
    expect(said(some, "all-frames-no-place")).toBe(
      "2 of these 3 pictures are drawn without a picture of their place: GPT Image 2.5 Flare takes at most 16 reference pictures, and each person's main picture and outfit come first. The place is then drawn from its description alone, so it can look different from shot to shot. Open a shot to see what its picture is drawn from.",
    );
    const all = html(
      state({
        placeLeftOut: {
          [PAID]: { limit: null, takesPlaces: true, shotIds: ["shot-1A", "shot-1B", "shot-2A"] },
          [TEST]: { limit: 0, takesPlaces: false, shotIds: [] },
        },
      }),
    );
    expect(said(all, "all-frames-no-place")).toMatch(
      /^All 3 of these pictures are drawn without a picture of their place: GPT Image 2\.5 Flare takes only so many reference pictures, and/,
    );
    // an engine that takes no pictures of places at all says so
    const none = html(
      state({
        placeLeftOut: {
          [PAID]: { limit: 16, takesPlaces: false, shotIds: ["shot-2A"] },
          [TEST]: { limit: 0, takesPlaces: false, shotIds: [] },
        },
      }),
    );
    expect(said(none, "all-frames-no-place")).toMatch(
      /^1 of these 3 pictures is drawn without a picture of their place: GPT Image 2\.5 Flare takes no pictures of places\. The place is then/,
    );
  });

  it("says nothing of the kind for a test engine (a test pattern is drawn from nothing), nor when nothing is to be made", () => {
    // only the test engine is offered: it is the one chosen
    const test = html(
      state({
        engines: [{ value: TEST, label: "Mock Image 1", paid: false, test: true }],
        suggested: TEST,
      }),
    );
    expect(said(test, "all-frames-make")).toBe("Make 3 pictures · free");
    expect(test).not.toContain('data-testid="all-frames-no-place"');
    // the details are not filled in yet: nothing is priced, nothing can be made, and nothing is said about places
    const before = html(
      state({
        scenes: [
          {
            id: "s1",
            number: "1",
            heading: "INT. GYM - DAY",
            outdoors: false,
            shots: [shot("1A", { needsDetails: true })],
          },
        ],
        details: { ...state().details, sceneIds: ["s1"], counts: { ...state().details.counts, shots: 1 } },
        prices: { [PAID]: {}, [TEST]: {} },
        placeLeftOut: {
          [PAID]: { limit: 16, takesPlaces: true, shotIds: [] },
          [TEST]: { limit: 0, takesPlaces: false, shotIds: [] },
        },
      }),
    );
    expect(said(before, "all-frames-make")).toBe("Nothing to make right now");
    expect(said(before, "all-frames-why-none")).toBe("Fill in the details above first.");
    expect(before).not.toContain('data-testid="all-frames-no-place"');
    // one scene only: there is nothing to tick all of
    expect(before).not.toContain('data-testid="all-frames-pick-all"');
  });
});

describe("pictures for every shot: someone in the shots has no outfit", () => {
  const WHY = "Coach has no outfit (look) yet";
  /** Scene 1's two shots cannot be drawn: Coach, who has no outfit, is in both. */
  const blocked = (fix: Partial<OutfitFix> | null, codes: string[] = ["1A", "1B"]) =>
    state({
      scenes: [
        {
          id: "s1",
          number: "1",
          heading: "INT. RIVAL GYM - EVENING",
          outdoors: false,
          shots: [
            shot("1A", { blockers: [WHY] }),
            shot("1B", codes.includes("1B") ? { blockers: [WHY] } : {}),
          ],
        },
        state().scenes[1]!,
      ],
      outfitFixes: fix
        ? [
            {
              characterId: "c-coach",
              name: "Coach",
              shots: codes.map((code) => ({ id: `shot-${code}`, code })),
              alone: 0,
              lines: 0,
              choices: [
                {
                  id: "c-nakamura",
                  name: "Coach Nakamura",
                  wears: "Rival-school coaching tracksuit",
                  locks: true,
                  already: 0,
                },
                { id: "c-sato", name: "Coach Sato", wears: null, locks: false, already: 0 },
              ],
              suggested: { id: "c-nakamura", why: "Coach Nakamura speaks in other scenes at Rival Gym" },
              ...fix,
            },
          ]
        : [],
    });
  /** The choices of the one list of who could be there instead, as shown (the chosen one marked). */
  const choices = (markup: string) =>
    [...markup.matchAll(/<option value="([^"]*)"( selected="")?>(.*?)<\/option>/g)]
      .filter((m) => /^(|c-.*|nobody)$/.test(m[1]!))
      .map((m) => `${m[2] ? "> " : ""}${m[3]!.replace(/<!-- -->/g, "")}`);

  it("offers one press that puts the suggested person in those shots, and says why and what they wear", () => {
    const page = html(blocked({}));
    expect(said(page, "all-frames-blocked")).toBe(`2 shots can't be drawn yet.${WHY}: 1A, 1B`);
    expect(said(page, "all-frames-fix-go")).toBe("Put Coach Nakamura in these 2 shots instead · free");
    expect(page).toMatch(/Who is Coach in 1A and 1B\?/);
    expect(choices(page)).toEqual(["> Coach Nakamura (suggested)", "Coach Sato", "Nobody: take Coach out"]);
    expect(said(page, "all-frames-fix-why")).toBe(
      "Suggested because Coach Nakamura speaks in other scenes at Rival Gym. Coach Nakamura wears “Rival-school coaching tracksuit” there. Nothing else in the shots changes. If Coach is not one of these people, give Coach an outfit on Looks instead.",
    );
    // the way to give Coach an outfit instead is still one click away
    expect(page).toContain('href="/projects/p/looks"');
    // the shots that can be drawn are still priced: 2A alone ($0.0248 × 3, in whole cents)
    expect(said(page, "all-frames-make")).toBe("Make 1 picture · $0.08");
  });

  it("asks who it is when nothing points at one person: nothing can be pressed until someone is chosen", () => {
    const page = html(blocked({ suggested: null }, ["1A"]));
    expect(page).toMatch(/Who is Coach in 1A\?/);
    expect(choices(page)).toEqual(["> Choose…", "Coach Nakamura", "Coach Sato", "Nobody: take Coach out"]);
    expect(said(page, "all-frames-fix-go")).toBe("Choose who it is first");
    expect(page).toMatch(/<button[^>]*disabled=""[^>]*data-testid="all-frames-fix-go"/);
    expect(said(page, "all-frames-fix-why")).toBe(
      "Nothing else in the shot changes. If Coach is not one of these people, give Coach an outfit on Looks instead.",
    );
  });

  it("without anything to press here (a locked shot, another kind of reason) it says to settle it on the shot", () => {
    // nobody to offer: the hint to Looks stays beside the reason
    const none = html(blocked(null));
    expect(said(none, "all-frames-blocked")).toBe(
      `2 shots can't be drawn yet. Open a shot to fix it, then come back.${WHY}: 1A, 1B (give them one on Looks, or change who is in the shot)`,
    );
    expect(none).not.toContain('data-testid="all-frames-fixes"');
    // a reason of another kind beside it is still settled on the shot
    const mixed = html({
      ...blocked({}, ["1A"]),
      scenes: [
        {
          id: "s1",
          number: "1",
          heading: "INT. RIVAL GYM - EVENING",
          outdoors: false,
          shots: [shot("1A", { blockers: [WHY] }), shot("1B", { blockers: ["No location chosen"] })],
        },
      ],
    });
    expect(said(mixed, "all-frames-blocked")).toBe(
      `2 shots can't be drawn yet. Open a shot to fix it, then come back.${WHY}: 1ANo location chosen: 1B`,
    );
    expect(said(mixed, "all-frames-fix-go")).toBe("Put Coach Nakamura in this shot instead · free");
  });
});

describe("pictures for every shot: a part that looks to be on the wrong side", () => {
  /** Teammate (Yumeko's) is in 1A and 1B of a scene that is Sean's; the shots can be drawn as they are. */
  const check = (over: Partial<CastCheck> = {}): CastCheck => ({
    key: "c-teammate:s1",
    characterId: "c-teammate",
    name: "Teammate",
    scene: { id: "s1", number: "1", heading: "INT. GYM - DAY" },
    reason:
      "Teammate is described as “Supporting — Yumeko’s teammate”, but Yumeko is not in scene 1: it is Sean’s scene.",
    wearsNow: ["Coastal team game/practice uniform"],
    shots: [
      { id: "shot-1A", code: "1A" },
      { id: "shot-1B", code: "1B" },
    ],
    alone: 0,
    lines: 0,
    choices: [
      { id: "c-daichi", name: "Daichi Mori", wears: "Rival team uniform", locks: false, already: 1 },
      { id: "c-sato", name: "Coach Sato", wears: null, locks: false, already: 0 },
    ],
    suggested: null,
    ...over,
  });
  const choices = (markup: string) =>
    [...markup.matchAll(/<option value="([^"]*)"( selected="")?>(.*?)<\/option>/g)]
      .filter((m) => /^(|c-.*|nobody)$/.test(m[1]!))
      .map((m) => `${m[2] ? "> " : ""}${m[3]!.replace(/<!-- -->/g, "")}`);

  it("says which part, where and why, and offers to take it out when nobody fits; the creator can say it is right", () => {
    const page = html(state({ castChecks: [check()] }));
    expect(said(page, "all-frames-checks")).toMatch(
      /^Check who is in this scene before making its pictures\. The shots can be drawn as they are\./,
    );
    expect(said(page, "all-frames-check-reason")).toBe(
      "Teammate is described as “Supporting — Yumeko’s teammate”, but Yumeko is not in scene 1: it is Sean’s scene. In 1A and 1B, wearing “Coastal team game/practice uniform”.",
    );
    // nobody is suggested: taking the part out is what one press does, and nothing has to be chosen first
    expect(choices(page)).toEqual(["Daichi Mori", "Coach Sato", "> Nobody: take Teammate out"]);
    expect(said(page, "all-frames-fix-go")).toBe("Take Teammate out of these 2 shots · free");
    expect(page).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="all-frames-fix-go"/);
    expect(said(page, "all-frames-check-ok")).toBe("It's right, leave it");
    // (nothing more to say about a part that is simply taken out: the question asked on the press says the rest)
    expect(page).not.toContain('data-testid="all-frames-fix-why"');
    // it holds nothing back: the shots are still among the pictures to make, and that is said beside the price
    expect(page).not.toContain('data-testid="all-frames-blocked"');
    expect(said(page, "all-frames-make")).toBe("Make 3 pictures · $1.48");
    expect(said(page, "all-frames-unsure")).toBe(
      "2 of these 3 pictures have Teammate in them, still to be checked in step 1. Settle that first, or they are drawn as they are.",
    );
  });

  it("puts the suggested person first, and says where they already are", () => {
    const page = html(
      state({
        castChecks: [
          check({ suggested: { id: "c-daichi", why: "Daichi Mori speaks in scene 1" } }),
          check({
            key: "c-teammate:s2",
            scene: { id: "s2", number: "2", heading: "EXT. GATE - DAY" },
            shots: [{ id: "shot-2B", code: "2B" }],
            choices: [],
          }),
        ],
      }),
    );
    expect(said(page, "all-frames-checks")).toMatch(
      /^Check who is in these scenes before making their pictures\./,
    );
    expect(said(page, "all-frames-fix-go")).toBe("Put Daichi Mori in these 2 shots instead · free");
    // (the page says what the step's state says: here the one chosen is in one of the two shots already)
    expect(said(page, "all-frames-fix-why")).toBe(
      "Suggested because Daichi Mori speaks in scene 1. Daichi Mori is already in 1 of the shots: there Teammate simply leaves. Daichi Mori wears “Rival team uniform” there.",
    );
    // each scene has its own row; the second has nobody to offer but taking the part out
    expect(page.match(/data-testid="all-frames-check"/g)).toHaveLength(2);
    expect(page).toContain("Take Teammate out of this shot · free");
    // 2B is not being made (its picture waits to be chosen), so only scene 1's two pictures are counted
    expect(said(page, "all-frames-unsure")).toMatch(/^2 of these 3 pictures have Teammate in them/);
  });
});

describe("pictures for every shot: a shot's tile", () => {
  const PREVIEW = "/api/assets/11111111-1111-4111-8111-111111111111/preview";
  const page = html(
    state({
      scenes: [
        {
          id: "s1",
          number: "1",
          heading: "INT. GYM - DAY",
          outdoors: false,
          shots: [
            shot("1A", { picture: { url: PREVIEW } }),
            shot("1B", { picture: { url: PREVIEW }, outdated: true }),
            shot("1C"),
          ],
        },
      ],
    }),
  );
  /** A tile's own markup: from its opening tag to the next tile (or the end of the page). */
  const tile = (code: string) => {
    const parts = page.split('data-testid="all-frames-shot"');
    const part = parts.find((x) => x.startsWith(` data-shot="${code}"`));
    if (!part) throw new Error(`no tile for ${code}`);
    return part;
  };

  it("a finished picture opens large where it is, and the name under it opens the shot", () => {
    const made = tile("1A");
    // the tile is no longer one link: its picture is a button that opens it large, drawn from the small preview
    expect(page.match(/<([a-z]+)[^>]*data-testid="all-frames-shot"/)![1]).toBe("div");
    expect(made).toContain('data-testid="zoom-open"');
    expect(made).toMatch(
      new RegExp(`<img[^>]*src="${PREVIEW}"[^>]*loading="lazy"[^>]*data-testid="all-frames-picture"`),
    );
    // the button is closed before the tile's one link begins: a click on the picture never opens the shot
    expect(made.indexOf("</button>")).toBeGreaterThan(-1);
    expect(made.indexOf("</button>")).toBeLessThan(made.indexOf("<a "));
    expect(made.match(/<a /g)).toHaveLength(1);
    expect(made).toMatch(
      /<a [^>]*href="\/projects\/p\/episodes\/ep-1\/shots\/shot-1A"[^>]*data-testid="all-frames-shot-link"/,
    );
    expect(said(page, "all-frames-shot-link")).toBe("1A Shot 1A");
  });

  it("says so under a picture that is out of date", () => {
    const old = tile("1B");
    expect(old).toContain('data-outdated="true"');
    expect(old).toContain('data-testid="zoom-open"');
    expect(old).toMatch(/data-testid="all-frames-shot-link"[^>]*>.*1B.*Shot 1B.*out of date/s);
  });

  it("a shot without a picture opens the shot from its box and from its name: there is nothing to enlarge", () => {
    const none = tile("1C");
    expect(none).not.toContain('data-testid="zoom-open"');
    expect(none.match(/<a [^>]*href="\/projects\/p\/episodes\/ep-1\/shots\/shot-1C"/g)).toHaveLength(2);
  });
});

describe("pictures for every shot: a picture the engine turned away", () => {
  const REFUSED = "the engine kept turning it away (too many requests in a short time). Nothing was charged.";
  const page = html(
    state({
      scenes: [
        {
          id: "s1",
          number: "1",
          heading: "INT. GYM - DAY",
          outdoors: false,
          shots: [
            shot("1A", { failed: REFUSED, failedTry: "try-1", refused: true }),
            shot("1B", { failed: "The engine could not draw this.", failedTry: "try-2" }),
          ],
        },
        { id: "s2", number: "2", heading: "EXT. GATE - DAY", outdoors: true, shots: [shot("2A")] },
      ],
    }),
  );
  const tile = (code: string) => {
    const part = page
      .split('data-testid="all-frames-shot"')
      .find((x) => x.startsWith(` data-shot="${code}"`));
    if (!part) throw new Error(`no tile for ${code}`);
    return part;
  };

  it("is said as not made and not charged, apart from a picture that really failed, with what to do about it", () => {
    const list = said(page, "all-frames-failed");
    expect(list).toContain(`1A was not made: ${REFUSED}`);
    expect(list).toContain("1B failed: The engine could not draw this.");
    expect(said(page, "all-frames-refused-again")).toBe("Press Make to make it again.");
    // it is marked as such (and not in the colour of a failure)
    expect(page).toMatch(/<li class="text-warn" data-refused="true">/);
    expect(page.match(/data-refused="true"/g)).toHaveLength(1);
    expect(tile("1A")).toContain(">not made<");
    expect(tile("1B")).toContain(">failed<");
  });

  it("is simply made again: it is counted and priced in the Make button like any shot without a picture", () => {
    // 1A and 1B at $0.70 each, 2A at $0.08
    expect(said(page, "all-frames-make")).toBe("Make 3 pictures · $1.48");
  });

  it("nothing is said about the engine's pace when no run of pictures is in progress", () => {
    expect(page).not.toContain('data-testid="all-frames-slow"');
    // …even while the engine is turning a picture of the project away (one made on a shot's own page, say)
    expect(html(state({ refusing: 1 }))).not.toContain('data-testid="all-frames-slow"');
    // while pictures wait their turn on the server, the engine's pause is what holds them back: said
    const waits = state({ refusing: 1 });
    waits.scenes[0]!.shots[0] = shot("1A", {
      making: {
        status: "queued",
        startedAt: null,
        createdAt: "",
        engine: PAID,
        retrying: null,
        waiting: true,
      },
    });
    expect(html(waits)).toContain('data-testid="all-frames-slow"');
  });
});
