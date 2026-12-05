import type { GenerationPackage } from "./generation-package";

/**
 * PICTURE CHECKS (docs/picture-checks.md): before a Shot's picture is filmed, a vision model compares it with what the
 * Shot asks for: the series style, the people who should be in it (their main reference pictures and outfits), who is
 * speaking, and the place. It ADVISES only: a check never changes, approves or rejects a picture. What it finds is
 * turned into plain problems here, by fixed rules: the model answers narrow questions, Prism decides what is a problem.
 */

export const PICTURE_CHECK_MODEL = "gpt-6-luna" as const;
/** Pictures are sent at most this long on their longest side (references smaller): enough for faces and outfits. */
export const CHECK_FRAME_MAX_PX = 1024;
export const CHECK_REFERENCE_MAX_PX = 768;
export const MAX_CHECK_REFERENCES = 8;
export const MAX_CHECK_OUTPUT_TOKENS = 1600;
/** OpenAI's published rates for gpt-6-luna (repo price table, checked 2026-10-13), per 1M tokens. */
export const CHECK_PRICE = { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 } as const;
/** Image tokens: 32 px patches × a deliberately high multiplier (the estimate is a ceiling, never a quote). */
const PATCH_MULTIPLIER = 1.5;
const TEXT_CHARS_PER_TOKEN = 3;
/** The fixed instructions and schema, in tokens (generous). */
const FIXED_TOKENS = 1200;

export interface CheckPerson {
  name: string;
  outfit: string | null;
  /** indexes into the brief's references (their main pictures) */
  refs: number[];
}

/** What a check needs to know, frozen when it is asked for (stored with the check). */
export interface PictureCheckBrief {
  v: 1;
  shotCode: string;
  moment: string;
  style: string;
  drawn: boolean;
  people: CheckPerson[];
  speaker: string | null;
  place: { name: string; ref: number | null } | null;
  /** one label per reference image, in the order they are sent */
  refLabels: string[];
}

export interface CheckInputs {
  brief: PictureCheckBrief;
  referenceAssetIds: string[];
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The brief and the reference images for one Shot's picture, from its generation package. */
export function pictureCheckInputs(pkg: GenerationPackage): CheckInputs {
  const refs: string[] = [];
  const labels: string[] = [];
  const add = (assetId: string | undefined, label: string): number | null => {
    if (!assetId) return null;
    const at = refs.indexOf(assetId);
    if (at >= 0) return at;
    if (refs.length >= MAX_CHECK_REFERENCES) return null;
    refs.push(assetId);
    labels.push(label);
    return refs.length - 1;
  };
  const people: CheckPerson[] = pkg.characters.map((c) => {
    const main = c.canonicalIdentityAssetId ?? c.identityReferenceAssetIds[0];
    const i = add(main, `${c.name}: main reference picture`);
    const look = c.look;
    const outfit = look
      ? clip([look.wardrobe, look.hair && `hair: ${look.hair}`].filter(Boolean).join("; "), 240) || null
      : null;
    return { name: c.name, outfit, refs: i == null ? [] : [i] };
  });
  const set = pkg.set;
  const placeRef = set
    ? (set.visualReferences?.find((r) => r.kind === "canonical")?.assetId ?? set.referenceAssetIds[0])
    : undefined;
  const placeIndex = set ? add(placeRef, `${set.name}: main picture of the place`) : null;
  const style = (pkg.style?.visualStyle ?? "").trim() || (pkg.style?.drawnStyle ?? "").trim();
  return {
    brief: {
      v: 1,
      shotCode: pkg.shot.code,
      moment: clip([pkg.shot.title, pkg.storyIntent.storyBeat].filter(Boolean).join(". "), 400),
      style: clip(style, 600),
      drawn: !!pkg.style?.drawnStyle?.trim(),
      people,
      speaker: pkg.performance[0]?.speaker ?? null,
      place: set ? { name: set.name, ref: placeIndex } : null,
      refLabels: labels,
    },
    referenceAssetIds: refs,
  };
}

const imageTokens = (w: number | null, h: number | null, max: number) => {
  const [a, b] =
    !w || !h ? [max, max] : w >= h ? [max, Math.round((h / w) * max)] : [Math.round((w / h) * max), max];
  // never larger than the image itself
  const ww = w ? Math.min(a, w) : a;
  const hh = h ? Math.min(b, h) : b;
  return Math.ceil(Math.ceil(ww / 32) * Math.ceil(hh / 32) * PATCH_MULTIPLIER);
};

/** The most one check can cost (provider cost, USD): a ceiling worked out before it is asked for. */
export function checkEstimateUsd(args: {
  frame: { width: number | null; height: number | null };
  references: Array<{ width: number | null; height: number | null }>;
  brief: PictureCheckBrief;
}): number {
  const input =
    FIXED_TOKENS +
    Math.ceil(checkQuestion(args.brief).length / TEXT_CHARS_PER_TOKEN) +
    imageTokens(args.frame.width, args.frame.height, CHECK_FRAME_MAX_PX) +
    args.references.reduce((n, r) => n + imageTokens(r.width, r.height, CHECK_REFERENCE_MAX_PX), 0);
  const usd =
    (input * CHECK_PRICE.inputPerMillionUsd + MAX_CHECK_OUTPUT_TOKENS * CHECK_PRICE.outputPerMillionUsd) /
    1_000_000;
  return Math.ceil(usd * 1_000_000) / 1_000_000;
}

/** The actual cost from the provider's reported usage. */
export const checkCostUsd = (inputTokens: number, outputTokens: number) =>
  Math.round(inputTokens * CHECK_PRICE.inputPerMillionUsd + outputTokens * CHECK_PRICE.outputPerMillionUsd) /
  1_000_000;

export const CHECK_INSTRUCTIONS = [
  "You check one still frame from an animated or live-action series before it is turned into a video clip.",
  "The first image is the frame to check. The images after it are references, each labelled.",
  'Answer only what is asked, from what you can see. Use "unsure" when you cannot tell; never guess.',
  "Judge likeness by the face, hair and build, not by the clothes; judge the outfit separately.",
  "Count only people clearly visible in the foreground or middle ground; ignore a distant crowd or blurred background figures.",
  "A frame is not a single image when it is a collage, comic panels, a split screen, or several unrelated views stitched together.",
].join("\n");

/** The question for one check, in words (the images travel with it). */
export function checkQuestion(b: PictureCheckBrief): string {
  const lines = [
    `Shot ${b.shotCode}: ${b.moment || "(no description)"}`,
    b.style
      ? `Series style: ${b.style}${b.drawn ? " — a drawn illustration, never a photograph or photorealistic." : ""}`
      : "Series style: not written down; judge only whether the frame looks like one consistent image.",
    b.people.length
      ? `The people who should be in the frame (${b.people.length}): ${b.people
          .map(
            (p) =>
              `${p.name}${p.refs.length ? ` (reference image ${p.refs.map((i) => i + 2).join(", ")})` : " (no reference image)"}${p.outfit ? `, wearing ${p.outfit}` : ""}`,
          )
          .join("; ")}.`
      : "No named people should be in the frame.",
    b.speaker ? `${b.speaker} is speaking in this moment.` : "Nobody speaks in this moment.",
    b.place
      ? `Place: ${b.place.name}${b.place.ref != null ? ` (reference image ${b.place.ref + 2})` : ""}.`
      : "",
    b.refLabels.length
      ? `Reference images: ${b.refLabels.map((l, i) => `${i + 2} = ${l}`).join("; ")}.`
      : "No reference images.",
  ];
  return lines.filter(Boolean).join("\n");
}

const tri = { type: "string", enum: ["yes", "no", "unsure"] } as const;

/** The strict JSON Schema of the answer (Structured Outputs). */
export const CHECK_ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "style_matches",
    "style_note",
    "people_seen",
    "single_image",
    "characters",
    "speaker_visible",
    "lettering",
    "other_problems",
  ],
  properties: {
    style_matches: { type: "string", enum: ["yes", "no", "unsure"] },
    style_note: { type: "string" },
    people_seen: { type: "integer" },
    single_image: { type: "boolean" },
    characters: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "present", "same_person", "outfit_matches", "note"],
        properties: {
          name: { type: "string" },
          present: tri,
          same_person: tri,
          outfit_matches: tri,
          note: { type: "string" },
        },
      },
    },
    speaker_visible: { type: "string", enum: ["yes", "no", "unsure", "no_speaker"] },
    lettering: { type: "boolean" },
    other_problems: { type: "array", items: { type: "string" } },
  },
} as const;

type Tri = "yes" | "no" | "unsure";
export interface CheckAnswer {
  style_matches: Tri;
  style_note: string;
  people_seen: number;
  single_image: boolean;
  characters: Array<{ name: string; present: Tri; same_person: Tri; outfit_matches: Tri; note: string }>;
  speaker_visible: Tri | "no_speaker";
  lettering: boolean;
  other_problems: string[];
}

export const PROBLEM_KINDS = [
  "style",
  "extra_person",
  "missing_person",
  "wrong_face",
  "wrong_outfit",
  "speaker_missing",
  "collage",
  "lettering",
  "other",
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];
export interface CheckProblem {
  kind: ProblemKind;
  /** the person it is about, when there is one */
  name?: string;
  text: string;
}
export interface CheckResult {
  verdict: "looks_right" | "needs_a_look";
  problems: CheckProblem[];
}

const TRI = new Set(["yes", "no", "unsure"]);
const s = (v: unknown, n = 300) => (typeof v === "string" ? clip(v, n) : "");

/** Reads a model answer; null when it is not the shape asked for. */
export function parseCheckAnswer(raw: unknown): CheckAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!TRI.has(String(r.style_matches)) || typeof r.single_image !== "boolean") return null;
  if (typeof r.people_seen !== "number" || !Number.isFinite(r.people_seen) || r.people_seen < 0) return null;
  if (!Array.isArray(r.characters) || !Array.isArray(r.other_problems)) return null;
  if (![...TRI, "no_speaker"].includes(String(r.speaker_visible)) || typeof r.lettering !== "boolean")
    return null;
  const characters = r.characters.flatMap((c) => {
    const x = c as Record<string, unknown>;
    if (
      !x ||
      !TRI.has(String(x.present)) ||
      !TRI.has(String(x.same_person)) ||
      !TRI.has(String(x.outfit_matches))
    )
      return [];
    return [
      {
        name: s(x.name, 120),
        present: x.present as Tri,
        same_person: x.same_person as Tri,
        outfit_matches: x.outfit_matches as Tri,
        note: s(x.note),
      },
    ];
  });
  return {
    style_matches: r.style_matches as Tri,
    style_note: s(r.style_note),
    people_seen: Math.floor(r.people_seen),
    single_image: r.single_image,
    characters,
    speaker_visible: r.speaker_visible as CheckAnswer["speaker_visible"],
    lettering: r.lettering,
    other_problems: r.other_problems
      .map((p) => s(p, 200))
      .filter(Boolean)
      .slice(0, 3),
  };
}

/**
 * What the answer means, by fixed rules: only a clear "no" is a problem ("unsure" never is), a person is matched to
 * the brief by name (an answer about someone not in the brief is ignored), and the model's own overall opinion is
 * never asked for.
 */
export function judgeCheck(brief: PictureCheckBrief, a: CheckAnswer): CheckResult {
  const problems: CheckProblem[] = [];
  if (a.style_matches === "no")
    problems.push({
      kind: "style",
      text: `Not in the series style${a.style_note ? `: ${a.style_note}` : "."}`,
    });
  if (!a.single_image)
    problems.push({ kind: "collage", text: "Not one picture: panels, a collage or a split frame." });
  if (a.people_seen > brief.people.length)
    problems.push({
      kind: "extra_person",
      text: `${a.people_seen} people are clearly visible; the shot has ${brief.people.length}.`,
    });
  const key = (n: string) => n.trim().toLowerCase();
  const said = new Map(a.characters.map((c) => [key(c.name), c]));
  for (const p of brief.people) {
    const c = said.get(key(p.name));
    if (!c) continue;
    if (c.present === "no") {
      problems.push({ kind: "missing_person", name: p.name, text: `${p.name} is not in the picture.` });
      continue;
    }
    if (c.same_person === "no" && p.refs.length)
      problems.push({
        kind: "wrong_face",
        name: p.name,
        text: `${p.name} does not look like their reference picture${c.note ? `: ${c.note}` : "."}`,
      });
    if (c.outfit_matches === "no" && p.outfit)
      problems.push({
        kind: "wrong_outfit",
        name: p.name,
        text: `${p.name} is not in their outfit (${p.outfit}).`,
      });
  }
  if (brief.speaker && a.speaker_visible === "no")
    problems.push({
      kind: "speaker_missing",
      name: brief.speaker,
      text: `${brief.speaker} is speaking but cannot be seen.`,
    });
  if (a.lettering)
    problems.push({ kind: "lettering", text: "Written words in the picture (speech bubbles or captions)." });
  for (const o of a.other_problems) problems.push({ kind: "other", text: o });
  return { verdict: problems.length ? "needs_a_look" : "looks_right", problems };
}

/** A redo note for the flagged picture, written from its problems (the creator can change it). */
export function redoNoteFrom(problems: CheckProblem[], max = 400): string {
  const text = problems.map((p) => p.text.replace(/\.$/, "")).join(". ");
  return clip(text ? `${text}.` : "", max);
}

/** The people a flagged picture got wrong (for the redo's "who doesn't look like themselves"). */
export const wrongPeople = (problems: CheckProblem[]) => [
  ...new Set(problems.filter((p) => p.kind === "wrong_face" && p.name).map((p) => p.name!)),
];
