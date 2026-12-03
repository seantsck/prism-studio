import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0075 (music: a scene's music as its own attempt subject, the scene's choice, the edit's). */
const DIR = "supabase/migrations";
const FILE = "0075_scene_music.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0075: scene music", () => {
  it("follows 0074, and leaves 0074 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0074_shot_sounds.sql");
    expect(checksumOf(readFileSync(`${DIR}/0074_shot_sounds.sql`, "utf8"))).toBe(
      "6723b060baca5596bf9bc7757c29b24573925623b6327e1ad9c46375170d85c4",
    );
  });

  it("adds the music subject in the same project, as audio; still exactly one subject, or the cover", () => {
    expect(code).toContain("alter table generation_attempts add column if not exists music_scene_id uuid;");
    expect(code).toContain(
      "foreign key (music_scene_id, project_id) references scenes (id, project_id) on delete cascade",
    );
    expect(code).toContain(
      "num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id, music_scene_id) = 1",
    );
    expect(code).toContain("or sound_shot_id is not null or music_scene_id is not null))");
    expect(code).toContain(
      "create unique index if not exists attempts_music_number on generation_attempts (music_scene_id, attempt_number) where music_scene_id is not null;",
    );
    expect(code).not.toMatch(/\bupdate\b(?! of)|\bdelete from\b|\bpolicy\b|\bgrant\b|\bdrop table\b/i);
  });

  it("keeps the append-only guard identical to 0074's, plus music_scene_id", () => {
    const guard = (sql: string) =>
      sql.slice(
        sql.indexOf("create or replace function guard_attempt_history"),
        sql.indexOf("$$;", sql.indexOf("create or replace function guard_attempt_history")),
      );
    const before = guard(readFileSync(`${DIR}/0074_shot_sounds.sql`, "utf8"));
    expect(guard(raw).replace("     or new.music_scene_id is distinct from old.music_scene_id\n", "")).toBe(
      before,
    );
  });

  it("checks a scene's choice and the edit's music", () => {
    expect(code).toContain(
      "alter table scenes add column if not exists music_silent boolean not null default false;",
    );
    expect(code).toContain("raise exception 'a scene''s music must be music made in this project';");
    expect(code).toContain(
      "alter table episode_edits add column if not exists music jsonb not null default '[]'::jsonb;",
    );
    expect(code).toContain("raise exception 'a scene has at most one music';");
    expect(code).toContain("raise exception 'the music must be under a scene of this episode';");
  });
});
