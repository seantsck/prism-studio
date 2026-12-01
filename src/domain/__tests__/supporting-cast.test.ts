import { describe, expect, it } from "vitest";
import { castMatcher } from "../episode-prep";
import { cueOf, parseScreenplay, renameCues, syncScript } from "../script";
import {
  castGroups,
  castInstruction,
  castSides,
  isCastLead,
  isCastRequest,
  isRoleCharacter,
  isRoleName,
  openCastGroups,
  parseCastIdeas,
  PERSON_LINES,
} from "../supporting-cast";
import type { Character, DialogueLine, Episode, ProjectData, Scene } from "../schemas";
import { LIMITS, requestedCount } from "../story/writing";

const P = "00000000-0000-4000-8000-0000000000aa";
const ep = (id: string, number: number) => ({ id, number }) as unknown as Episode;
const character = (
  id: string,
  name: string,
  partSize: "lead" | "supporting" | null = "supporting",
  description = "",
) => ({ id, name, partSize, trashedAt: null, description, physicalDescription: "" }) as unknown as Character;
const scene = (id: string, episodeId: string, slugline: string) =>
  ({ id, episodeId, slugline, characterIds: [] }) as unknown as Scene;
let n = 0;
const line = (
  episodeId: string,
  sceneId: string,
  speakerLabel: string,
  characterId: string | null = null,
  originalText = `t${n}`,
) =>
  ({
    id: `l${n++}`,
    episodeId,
    sceneId,
    speakerLabel,
    characterId,
    originalText,
    order: n,
  }) as unknown as DialogueLine;

const sean = character("c-sean", "Sean (Slam Dunk style)", "lead");
const yumeko = character("c-yumeko", "Yumeko", "lead");
// a role with a sheet (described before the cast was settled), a named person, and a blank placeholder
const teammate = character("c-team", "Teammate", "supporting", "A high-school girl with a ponytail.");
const sato = character("c-sato", "Coach Sato", "supporting", "Yumeko's coach.");
const kenji = character("c-kenji", "Kenji");
const data = {
  project: { id: P },
  characters: [sean, yumeko, teammate, sato, kenji],
  episodes: [ep("e1", 1), ep("e2", 2)],
  scenes: [
    scene("s1", "e1", "INT. COASTAL HIGH SCHOOL GYM - DAY"),
    scene("s2", "e1", "INT. RIVAL HIGH SCHOOL GYM - NIGHT"),
    scene("s3", "e2", "INT. MUNICIPAL GYM - DAY"),
    scene("s4", "e2", "EXT. STREET - DAY"),
  ],
  dialogueLines: [
    line("e1", "s1", "YUMEKO", "c-yumeko"),
    line("e1", "s1", "TEAMMATE", "c-team", "Pass it!"),
    line("e1", "s1", "TEAMMATE (O.S.)", "c-team"),
    line("e1", "s1", "COACH SATO", "c-sato"),
    line("e1", "s2", "SEAN", "c-sean"),
    line("e1", "s2", "TEAMMATE", "c-team"),
    line("e1", "s2", "COACH"),
    line("e2", "s3", "SEAN", "c-sean"),
    line("e2", "s3", "YUMEKO", "c-yumeko"),
    line("e2", "s3", "TEAMMATE", "c-team"),
    ...Array.from({ length: PERSON_LINES + 2 }, (_, i) =>
      line("e2", "s3", "GIRL", null, i === 0 ? "あの人と、何を話してたの？" : undefined),
    ),
    line("e2", "s4", "FANS"),
  ],
} as unknown as ProjectData;

describe("supporting cast: a role is not a person yet", () => {
  it("a name made only of role words and qualifiers is a role; any other word makes it a person's", () => {
    for (const role of [
      "Teammate",
      "COACH",
      "A Teammate",
      "Another Teammate",
      "Sean's Coach",
      "YUMEKO’S CENTER",
      "Opposing Guard",
      "Head Coach",
      "Students",
      "Girl 2",
      "チームメイト",
      "生徒A",
    ])
      expect(isRoleName(role), role).toBe(true);
    for (const person of ["Coach Sato", "Mitsuki Tanaka", "Kenji", "Test Teammate of Yumeko", "美月", ""])
      expect(isRoleName(person), person).toBe(false);
  });
  it("a role keeps being one however much is written about it; a blank placeholder is one too; a lead never", () => {
    expect(isRoleCharacter(teammate)).toBe(true);
    expect(isRoleCharacter(kenji)).toBe(true);
    expect(isRoleCharacter(sato)).toBe(false);
    expect(isRoleCharacter(character("x", "Coach", "lead"))).toBe(false);
    // a size of part not chosen reads as a lead elsewhere; a role name made by hand without one is still a role
    expect(isRoleCharacter(character("y", "Teammate", null, "A tall girl."))).toBe(true);
    expect(isCastLead(character("y", "Teammate", null))).toBe(false);
    expect(isCastLead(character("z", "Takumi", null))).toBe(true);
  });
});

describe("supporting cast: the evidence", () => {
  it("a scene's side is the leads who speak in it", () => {
    const sideOf = castSides(data);
    expect(sideOf("s1")).toEqual({ key: "YUMEKO", label: "with Yumeko" });
    expect(sideOf("s3")).toEqual({ key: "SEAN+YUMEKO", label: "with Sean and Yumeko" });
    expect(sideOf("s4")).toEqual({ key: "NONE", label: "with no lead" });
  });
  it("each role cue is a group per Episode AND side, described or not; a person's cue is left alone", () => {
    const groups = castGroups(data);
    expect(groups.map((g) => g.id)).toEqual([
      "1:TEAMMATE:YUMEKO",
      "1:COACH:SEAN",
      "1:TEAMMATE:SEAN",
      "2:GIRL:SEAN+YUMEKO",
      "2:FANS:NONE",
      "2:TEAMMATE:SEAN+YUMEKO",
    ]);
    expect(groups[0]).toMatchObject({
      lines: 2,
      sideLabel: "with Yumeko",
      places: ["COASTAL HIGH SCHOOL GYM"],
      characterId: "c-team",
      held: { "c-team": 2 },
      sample: "Pass it!",
    });
    expect(groups[1]).toMatchObject({ lines: 1, characterId: null, held: {}, sideLabel: "with Sean" });
    expect(groups[3]).toMatchObject({ lines: PERSON_LINES + 2, sample: "あの人と、何を話してたの？" });
  });
  it("who a group is is not asked again once it is set to a person, but it stays listed until its cue is their name", () => {
    const d = {
      ...data,
      dialogueLines: [
        line("e1", "s1", "YUMEKO", "c-yumeko"),
        line("e1", "s1", "COACH", "c-sato"),
        line("e1", "s1", "TEAMMATE", "c-team"),
        line("e1", "s1", "GIRL"),
      ],
    };
    expect(castGroups(d).map((g) => g.id)).toEqual(["1:COACH:YUMEKO", "1:GIRL:YUMEKO", "1:TEAMMATE:YUMEKO"]);
    expect(openCastGroups(d).map((g) => g.id)).toEqual(["1:GIRL:YUMEKO", "1:TEAMMATE:YUMEKO"]);
  });
  it("the request asks for one idea per group in a count the writing request reads back, and names the roles", () => {
    const groups = castGroups(data);
    const { text, sent } = castInstruction(data, groups);
    expect(sent).toHaveLength(6);
    expect(isCastRequest(text, P)).toBe(true);
    expect(isCastRequest(text, "other")).toBe(false);
    expect(requestedCount(text, "ideas")).toBe(6);
    expect(text).toContain(
      "Leads: Sean, Yumeko. Named characters so far: Coach Sato. Roles that are not names yet: Teammate.",
    );
    expect(text).toContain("E1 TEAMMATE [with Yumeko] · 2 lines · at COASTAL HIGH SCHOOL GYM");
    expect(text).toContain(
      'E2 GIRL [with Sean and Yumeko] · 12 lines · at MUNICIPAL GYM · says: "あの人と、何を話してたの？"',
    );
    expect(text).toContain("E2 FANS [with no lead] · 1 line · at STREET");
  });
  it("a long cast keeps what the big parts say and drops the small parts' places first", () => {
    // the shape of a real ten-episode series: 32 groups, 8 of them big, long place names
    const base = castGroups(data)[0]!;
    const groups = Array.from({ length: 32 }, (_, i) => ({
      ...base,
      id: `${i}:TEAMMATE:SEAN+YUMEKO`,
      episodeNumber: (i % 10) + 1,
      sideLabel: "with Sean and Yumeko",
      lines: i < 8 ? 40 : 3,
      places: ["COASTAL HIGH SCHOOL GYMNASIUM"],
      sample: "最近、あっちのチームの動き、よく見てるよね。あの人に何か教えてるなら困る。".slice(0, 40),
    }));
    const { text, sent } = castInstruction(data, groups);
    expect(sent).toHaveLength(32);
    expect(text.length).toBeLessThanOrEqual(LIMITS.instruction);
    expect(text.match(/says: "/g)).toHaveLength(8);
    expect(text.match(/ · at COASTAL/g)).toHaveLength(8);
  });
  it("a cast too large for one request leaves the smallest groups out, and still asks for what it sends", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      ...castGroups(data)[0]!,
      id: `${i}:A VERY LONG CUE NAME INDEED:YUMEKO`,
      cue: "A VERY LONG CUE NAME INDEED",
      episodeNumber: i + 1,
      lines: i + 1,
    }));
    const { text, sent } = castInstruction(data, many);
    expect(text.length).toBeLessThanOrEqual(LIMITS.instruction);
    expect(sent.length).toBeGreaterThan(10);
    expect(sent.length).toBeLessThan(120);
    expect(requestedCount(text, "ideas")).toBe(sent.length);
    // the biggest are kept
    expect(sent.at(-1)!.lines).toBe(120);
    expect(Math.min(...sent.map((g) => g.lines))).toBe(120 - sent.length + 1);
  });
});

describe("supporting cast: Prism's answer", () => {
  it("the same name is the same person; an extra is no one; a title is found however it is echoed", () => {
    const plan = parseCastIdeas(
      [
        {
          title: "E1 TEAMMATE [with Yumeko]",
          detail: "Person: Mika Hayashi\nWho: Yumeko's teammate.\nLook: Tall.",
        },
        {
          title: "e1 coach (with sean)",
          detail: "**Person:** Coach Kimura\n**Who:** Sean's coach.\n**Look:** Grey.",
        },
        {
          title: "E1 Teammate with Sean",
          detail: "Person: DAICHI MORI\nWho: Sean's teammate, a quick guard.\nLook: Lean.",
        },
        { title: "4. E2 FANS [with no lead]", detail: "Person: extra\nWho: a crowd\nLook: -" },
        {
          title: "- E2 TEAMMATE [with Sean and Yumeko] · 1 line · at MUNICIPAL GYM",
          detail: "Person: Mika Hayashi\nWho: Yumeko's teammate, the team's centre.\nLook: Tall, ponytail.",
        },
        { title: "E9 NOBODY [with Sean]", detail: "Person: Ghost" },
      ],
      castGroups(data),
    );
    expect(plan.people.map((p) => [p.key, p.name])).toEqual([
      ["MIKA HAYASHI", "Mika Hayashi"],
      ["COACH KIMURA", "Coach Kimura"],
      ["DAICHI MORI", "Daichi Mori"],
    ]);
    // the fullest description of a person wins
    expect(plan.people[0]).toMatchObject({
      who: "Yumeko's teammate, the team's centre.",
      look: "Tall, ponytail.",
    });
    expect(plan.assign).toEqual({
      "1:TEAMMATE:YUMEKO": "MIKA HAYASHI",
      "1:COACH:SEAN": "COACH KIMURA",
      "1:TEAMMATE:SEAN": "DAICHI MORI",
      "2:FANS:NONE": "extra",
      "2:TEAMMATE:SEAN+YUMEKO": "MIKA HAYASHI",
    });
  });
  it("a part too big for an extra that got no real name is a person for the creator to name", () => {
    const groups = castGroups(data);
    for (const said of ["extra", "Girl", ""]) {
      const plan = parseCastIdeas(
        [
          {
            title: "E2 GIRL [with Sean and Yumeko]",
            detail: `Person: ${said}\nWho: A student who confronts Yumeko.\nLook: Short hair.`,
          },
          { title: "E1 COACH [with Sean]", detail: `Person: ${said}\nWho: a coach\nLook: -` },
        ],
        groups,
      );
      expect(plan.people).toEqual([
        {
          key: "UNNAMED 2:GIRL:SEAN+YUMEKO",
          name: "",
          who: "A student who confronts Yumeko.",
          look: "Short hair.",
        },
      ]);
      // a small part with no real name stays an extra
      expect(plan.assign).toEqual({
        "2:GIRL:SEAN+YUMEKO": "UNNAMED 2:GIRL:SEAN+YUMEKO",
        "1:COACH:SEAN": "extra",
      });
    }
  });
});

describe("a cue set to different people in different Episodes stays so", () => {
  it("the matcher prefers who the cue is in the same Episode", () => {
    const k = character("c-k", "Kenji Mori", "supporting", "x");
    const aiko = character("c-aiko", "Aiko", "supporting", "x");
    const lines = [
      line("e1", "s1", "TEAMMATE", "c-k"),
      line("e2", "s2", "TEAMMATE", "c-aiko"),
      line("e2", "s2", "TEAMMATE", "c-aiko"),
    ];
    const find = castMatcher({ characters: [k, aiko], dialogueLines: lines });
    expect(find("TEAMMATE", "e1")).toBe("c-k");
    expect(find("TEAMMATE", "e2")).toBe("c-aiko");
    expect(find("TEAMMATE")).toBe("c-aiko");
  });
  it("a stored line set to a named person is still found by its cue when the script is synced again", () => {
    const parsed = parseScreenplay("INT. GYM - DAY\n\nTEAMMATE\nPass it!\n");
    const stored = {
      id: "keep-me",
      sceneId: "sx",
      speakerLabel: "TEAMMATE",
      characterId: "c-k",
      originalText: "Pass it!",
      order: 0,
      locked: false,
    } as unknown as DialogueLine;
    const sync = syncScript(
      parsed,
      [{ id: "sx", slugline: "INT. GYM - DAY", order: 0 } as unknown as Scene],
      [stored],
      () => ["KENJI MORI", "TEAMMATE"],
    );
    expect(sync.scenes[0]!.lines[0]!.existingId).toBe("keep-me");
  });
  it("a cue renamed to its person keeps its line, with or without parentheses on the cue", () => {
    const stored = (id: string, speakerLabel: string, originalText: string, order: number) =>
      ({
        id,
        sceneId: "sx",
        speakerLabel,
        characterId: "c-k",
        originalText,
        order,
        locked: false,
      }) as unknown as DialogueLine;
    const lines = [
      stored("plain", "TEAMMATE", "Pass it!", 0),
      stored("off", "TEAMMATE (O.S.)", "Over here!", 1),
      stored("more", "TEAMMATE (CONT'D)", "Now!", 2),
    ];
    const scenes = [{ id: "sx", slugline: "INT. GYM - DAY", order: 0 } as unknown as Scene];
    const names = (l: DialogueLine) => ["KENJI MORI", l.speakerLabel];
    const renamed = parseScreenplay(
      "INT. GYM - DAY\n\nKENJI MORI\nPass it!\n\nKENJI MORI (O.S.)\nOver here!\n\nKENJI MORI (CONT’D)\nNow!\n",
    );
    const sync = syncScript(renamed, scenes, lines, names);
    expect(sync.scenes[0]!.lines.map((l) => l.existingId)).toEqual(["plain", "off", "more"]);
    expect(sync.removedLineIds).toEqual([]);
    // an extension added to a cue, the words unchanged: the same line; changed words under another form are new
    const voiced = parseScreenplay(
      "INT. GYM - DAY\n\nTEAMMATE (V.O.)\nPass it!\n\nTEAMMATE (V.O.)\nSomething else.\n",
    );
    const again = syncScript(voiced, scenes, lines, (l) => l.speakerLabel);
    expect(again.scenes[0]!.lines.map((l) => l.existingId)).toEqual(["plain", null]);
  });
});

describe("names written into a script", () => {
  const text = [
    "INT. GYM - DAY",
    "",
    "The TEAMMATE waves.",
    "",
    "TEAMMATE",
    "Teammate, pass it!",
    "",
    "    TEAMMATE (O.S.)",
    "Over here!",
    "",
    "COACH: Run it again.",
    "",
    "SEAN",
    "Okay.",
  ].join("\n");
  it("a name becomes a cue: upper case, no accents or parentheses; a name that cannot be one is refused", () => {
    expect(cueOf("Kōji Mori")).toBe("KOJI MORI");
    expect(cueOf("Sean (Slam Dunk style)")).toBe("SEAN");
    expect(cueOf("健二")).toBeNull();
  });
  it("only the chosen cues change, keeping their parentheses and indent; dialogue and action stay as written", () => {
    const out = renameCues(
      text,
      new Map([
        ["TEAMMATE", "KENJI"],
        ["COACH", "COACH TAKEDA"],
      ]),
    );
    expect(out.renamed).toBe(3);
    expect(out.text.split("\n")).toEqual([
      "INT. GYM - DAY",
      "",
      "The TEAMMATE waves.",
      "",
      "KENJI",
      "Teammate, pass it!",
      "",
      "    KENJI (O.S.)",
      "Over here!",
      "",
      "COACH TAKEDA: Run it again.",
      "",
      "SEAN",
      "Okay.",
    ]);
  });
  it("line by line: the same cue on another line is left alone, or becomes someone else", () => {
    const out = renameCues(text, (cue, at) =>
      cue !== "TEAMMATE" ? undefined : at === 5 ? "MIKA HAYASHI" : at === 8 ? "DAICHI MORI" : undefined,
    );
    expect(out.renamed).toBe(2);
    const lines = out.text.split("\n");
    expect(lines[4]).toBe("MIKA HAYASHI");
    expect(lines[7]).toBe("    DAICHI MORI (O.S.)");
    expect(lines[10]).toBe("COACH: Run it again.");
  });
});
