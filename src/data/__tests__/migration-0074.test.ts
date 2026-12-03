import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0074 (sound: a Shot's sound as its own attempt subject, and pinned under edit items). */
const DIR = "supabase/migrations";
const FILE = "0074_shot_sounds.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0074: shot sounds", () => {
  it("follows 0073, and leaves 0073 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0073_voice_profile_scene.sql");
    expect(checksumOf(readFileSync(`${DIR}/0073_voice_profile_scene.sql`, "utf8"))).toBe(
      "06c48fc52cad884b3e64c9de936aec835a287e1fabe5b8ff7ef8a8c3852fc30a",
    );
  });

  it("adds the sound subject in the same project, as audio; still exactly one subject, or the cover", () => {
    expect(code).toContain("alter table generation_attempts add column if not exists sound_shot_id uuid;");
    expect(code).toContain(
      "foreign key (sound_shot_id, project_id) references shots (id, project_id) on delete cascade",
    );
    expect(code).toContain(
      "(not project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id) = 1) or (project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id) = 0)",
    );
    expect(code).toContain(
      "(modality = 'audio' and (character_id is not null or dialogue_line_id is not null or sound_shot_id is not null))",
    );
    expect(code).toContain(
      "create unique index if not exists attempts_sound_number on generation_attempts (sound_shot_id, attempt_number) where sound_shot_id is not null;",
    );
    // additive only: nothing rewritten, no policy or grant changes
    expect(code).not.toMatch(/\bupdate\b(?! of)|\bdelete from\b|\bpolicy\b|\bgrant\b|\bdrop table\b/i);
  });

  it("keeps the append-only guard identical to 0072's, plus sound_shot_id", () => {
    const guard = (sql: string) =>
      sql.slice(
        sql.indexOf("create or replace function guard_attempt_history"),
        sql.indexOf("$$;", sql.indexOf("create or replace function guard_attempt_history")),
      );
    const before = guard(readFileSync(`${DIR}/0072_voices.sql`, "utf8"));
    expect(guard(raw).replace("     or new.sound_shot_id is distinct from old.sound_shot_id\n", "")).toBe(
      before,
    );
  });

  it("pins an edit item's sound: both or neither, of the item's own Shot, a finished audio output of that attempt", () => {
    expect(code).toContain("check ((sound_attempt_id is null) = (sound_asset_id is null))");
    expect(code).toContain(
      "foreign key (sound_attempt_id, shot_id, project_id) references generation_attempts (id, sound_shot_id, project_id) deferrable initially deferred",
    );
    expect(code).toContain("if not found or att.sound_shot_id is distinct from new.shot_id then");
    expect(code).toContain("if att.status <> 'succeeded' then");
    expect(code).toContain("if not found or a.type <> 'audio' then");
  });
});
