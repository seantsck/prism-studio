import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0076 (a background for each scene; the episode's music style). */
const DIR = "supabase/migrations";
const FILE = "0076_scene_background.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0076: scene backgrounds and the music style", () => {
  it("follows 0075, and leaves 0075 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0075_scene_music.sql");
    expect(checksumOf(readFileSync(`${DIR}/0075_scene_music.sql`, "utf8"))).toBe(
      "33a04af6a9637a5d54ea21a25f107d5cf735893b8d66a03e8ba880934fad4144",
    );
  });

  it("adds the background subject in the same project, as audio; still exactly one subject, or the cover", () => {
    expect(code).toContain(
      "alter table generation_attempts add column if not exists ambience_scene_id uuid;",
    );
    expect(code).toContain(
      "foreign key (ambience_scene_id, project_id) references scenes (id, project_id) on delete cascade",
    );
    expect(code).toContain(
      "num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id, music_scene_id, ambience_scene_id) = 1",
    );
    expect(code).toContain("or ambience_scene_id is not null))");
    expect(code).toContain(
      "create unique index if not exists attempts_ambience_number on generation_attempts (ambience_scene_id, attempt_number) where ambience_scene_id is not null;",
    );
    expect(code).not.toMatch(/\bupdate\b(?! of)|\bdelete from\b|\bpolicy\b|\bgrant\b|\bdrop table\b/i);
  });

  it("keeps the append-only guard identical to 0075's, plus ambience_scene_id", () => {
    const guard = (sql: string) =>
      sql.slice(
        sql.indexOf("create or replace function guard_attempt_history"),
        sql.indexOf("$$;", sql.indexOf("create or replace function guard_attempt_history")),
      );
    const before = guard(readFileSync(`${DIR}/0075_scene_music.sql`, "utf8"));
    expect(
      guard(raw).replace("     or new.ambience_scene_id is distinct from old.ambience_scene_id\n", ""),
    ).toBe(before);
  });

  it("adds the episode's style (bounded, empty by default) and checks the edit's backgrounds", () => {
    expect(code).toContain(
      "alter table episodes add column if not exists music_style text not null default '';",
    );
    expect(code).toContain("check (char_length(music_style) <= 300)");
    expect(code).toContain(
      "alter table episode_edits add column if not exists ambience jsonb not null default '[]'::jsonb;",
    );
    expect(code).toContain("raise exception 'a scene has at most one background';");
    expect(code).toContain("raise exception 'the background must be under a scene of this episode';");
    expect(code).toContain("att.ambience_scene_id is null");
  });
});
