import { describe, expect, it } from "vitest";
import { episodeLines, readsAsMinor, sampleTextFor, voiceDescriptionFor } from "../voices";

const line = (
  id: string,
  sceneId: string,
  order: number,
  text: string,
  characterId: string | null = "c1",
) => ({
  id,
  projectId: "p",
  episodeId: "e1",
  sceneId,
  characterId,
  speakerLabel: "",
  originalText: text,
  language: "ja",
  translation: null,
  pronunciationNotes: "",
  dramaticContext: "",
  subtext: "",
  locked: false,
  order,
  sourceStartLine: null,
  sourceEndLine: null,
});

describe("voices: what is spoken and how a voice is asked for", () => {
  it("lists the lines the episode's shots carry, once each, in scene then script order, with their neighbours", () => {
    const data = {
      scenes: [
        { id: "s2", episodeId: "e1", order: 2, sceneNumber: "2" },
        { id: "s1", episodeId: "e1", order: 1, sceneNumber: "1" },
      ],
      shots: [
        {
          id: "a",
          episodeId: "e1",
          sceneId: "s2",
          order: 1,
          shotCode: "2A",
          audio: { dialogueLineIds: ["l3"] },
        },
        {
          id: "b",
          episodeId: "e1",
          sceneId: "s1",
          order: 1,
          shotCode: "1A",
          audio: { dialogueLineIds: ["l2", "l1"] },
        },
        {
          id: "c",
          episodeId: "e1",
          sceneId: "s1",
          order: 2,
          shotCode: "1B",
          audio: { dialogueLineIds: ["l1"] },
        },
      ],
      dialogueLines: [
        line("l3", "s2", 1, "三"),
        line("l2", "s1", 2, "二"),
        line("l1", "s1", 1, "一"),
        line("l4", "s1", 3, "四"),
      ],
    } as unknown as Parameters<typeof episodeLines>[0];
    const out = episodeLines(data, "e1");
    // l4 is in no shot: not needed yet
    expect(out.map((l) => [l.line.id, l.shotCode, l.previousText, l.nextText])).toEqual([
      ["l1", "1A", "", "二"],
      ["l2", "1A", "一", "四"],
      ["l3", "2A", "", ""],
    ]);
  });

  it("reads a new voice in the speaker's own lines, repeated up to 100 characters, never past 1,000", () => {
    expect(sampleTextFor([])).toBeNull();
    const short = sampleTextFor([
      { originalText: "その形を忘れるな。" },
      { originalText: "次も同じとは限らない。" },
    ])!;
    expect([...short].length).toBeGreaterThanOrEqual(100);
    expect(short.startsWith("その形を忘れるな。 次も同じとは限らない。 その形")).toBe(true);
    const long = sampleTextFor(
      Array.from({ length: 50 }, (_, i) => ({ originalText: `${i}`.padEnd(60, "あ") })),
    )!;
    expect([...long].length).toBeLessThanOrEqual(1000);
    expect([...long].length).toBeGreaterThanOrEqual(100);
  });

  it("writes a first description from the character, in the lines' language", () => {
    const d = voiceDescriptionFor(
      {
        name: "Yumeko",
        role: "",
        description: "A Japanese woman in her late 20s. She plays point guard.",
        personality: "Composed, dryly funny.",
      },
      "ja",
    );
    expect(d).toContain("Voice for Yumeko");
    expect(d).toContain("late 20s");
    expect(d).toContain("Composed, dryly funny.");
    expect(d).toContain("Speaks natural, native Japanese.");
    // how they look comes first: it says who they are (a woman in her 40s), what a voice engine needs most
    const coach = voiceDescriptionFor(
      {
        name: "Coach Sato",
        role: "",
        description: "Yumeko's demanding coach.",
        personality: "",
        physicalDescription:
          "Optional visual design: A Japanese woman in her 40s with an athletic build. Short black hair.",
      },
      "ja",
    );
    expect(coach).toContain(
      "Voice for Coach Sato, a character in an anime series. A Japanese woman in her 40s",
    );
    expect(
      [...voiceDescriptionFor({ name: "X", role: "", description: "a".repeat(5000), personality: "" }, "en")]
        .length,
    ).toBeLessThanOrEqual(1000);
  });

  it("a school-age part is described as the adult voice that plays it, never as a child's or a teenager's voice", () => {
    // the hosted Student sheet, whose descriptions ElevenLabs turned down (HTTP 403) on 2026-12-02
    const student = voiceDescriptionFor(
      {
        name: "Student",
        role: "",
        description:
          "A student at a coastal Japanese high school who follows the basketball teams and their regional tournament campaign.",
        personality: "Curious about the teams and quick to join school chatter.",
        physicalDescription:
          "Optional visual design: a Japanese high-school-aged student of average height and slim build, with a youthful oval face, dark eyes, and short, straight black hair.",
      },
      "ja",
    );
    expect(student).toBe(
      "Voice for Student, a character in an anime series, voiced by an adult voice actor in their early twenties: a young adult's voice, light and lively. Curious about the teams and quick to join school chatter. Speaks natural, native Japanese. Clear, close-miked dialogue.",
    );
    expect(readsAsMinor(student)).toBe(false);
    // the gender the sheet says is kept
    const mitsuki = voiceDescriptionFor(
      {
        name: "Mitsuki Tanaka",
        role: "",
        description: "Yumeko's teammate.",
        personality: "Driven, warm.",
        physicalDescription: "A Japanese high-school girl in her late teens, average height and athletic.",
      },
      "ja",
    );
    expect(mitsuki).toContain(
      "voiced by an adult voice actor in their early twenties: a young woman's voice",
    );
    expect(mitsuki).not.toMatch(/high-school|teens/);
    const daichi = voiceDescriptionFor(
      {
        name: "Daichi Mori",
        role: "",
        description: "",
        personality: "Quick, cheeky.",
        physicalDescription: "A Japanese high-school boy in his late teens, lean and quick.",
      },
      "ja",
    );
    expect(daichi).toContain("a young man's voice");
    // personality words that read as a minor are left out too
    expect(
      voiceDescriptionFor(
        {
          name: "Kid",
          role: "",
          description: "A teenage boy.",
          personality: "Childish and loud.",
          physicalDescription: "",
        },
        "en",
      ),
    ).not.toMatch(/Childish/);
    // every default written for a school-age part passes the page's own warning
    for (const d of [student, mitsuki, daichi]) expect(readsAsMinor(d)).toBe(false);
    // an adult is unchanged: who they are, as the sheet says
    expect(
      voiceDescriptionFor(
        {
          name: "Coach Sato",
          role: "",
          description: "",
          personality: "",
          physicalDescription: "A Japanese woman in her 40s with an athletic build.",
        },
        "ja",
      ),
    ).toContain("A Japanese woman in her 40s");
  });

  it("knows the words that read as a child's or a minor's voice", () => {
    for (const t of [
      "a high-school boy",
      "a highschool girl",
      "a teenage girl",
      "in her late teens",
      "a 16-year-old",
      "a youthful face",
      "a little girl",
      "a junior high student",
      "a child",
    ])
      expect([t, readsAsMinor(t)]).toEqual([t, true]);
    for (const t of [
      "a woman in her 40s",
      "a young man in his early twenties",
      "a university student",
      "a coach",
    ])
      expect([t, readsAsMinor(t)]).toEqual([t, false]);
  });
});
