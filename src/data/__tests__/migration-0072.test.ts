import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0072 (voices: an audio attempt whose subject is a dialogue line, or a Character). */
const DIR = "supabase/migrations";
const FILE = "0072_voices.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0072: voices", () => {
  it("is the latest migration, follows 0071, and leaves 0071 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0071_character_actor.sql");
    expect(files.at(-1)).toBe(FILE);
    expect(checksumOf(readFileSync(`${DIR}/0071_character_actor.sql`, "utf8"))).toBe(
      "0a0b4bdc248e98e66c984eb10a17fc2a9ae9b305b1470a65186e638c790a4119",
    );
  });

  it("adds the line subject in the same project; still exactly one subject, or the cover", () => {
    expect(code).toContain("alter table generation_attempts add column if not exists dialogue_line_id uuid;");
    expect(code).toContain(
      "foreign key (dialogue_line_id, project_id) references dialogue_lines (id, project_id) on delete cascade",
    );
    expect(code).toContain(
      "(not project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id) = 1) or (project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id) = 0)",
    );
    expect(code).toContain(
      "shot_id is not null or (modality = 'image' and dialogue_line_id is null) or (modality = 'audio' and (character_id is not null or dialogue_line_id is not null))",
    );
    expect(code).toContain(
      "create unique index if not exists attempts_line_number on generation_attempts (dialogue_line_id, attempt_number) where dialogue_line_id is not null;",
    );
    expect(code).not.toMatch(/\bupdate\b|\bdelete from\b|\bpolicy\b|\bgrant\b|\bdrop table\b/i);
  });

  it("keeps the append-only guard identical to 0069's, plus dialogue_line_id", () => {
    const guard = (sql: string) =>
      sql.slice(
        sql.indexOf("create or replace function guard_attempt_history"),
        sql.indexOf("$$;", sql.indexOf("create or replace function guard_attempt_history")),
      );
    const before = guard(readFileSync(`${DIR}/0069_project_cover_art.sql`, "utf8"));
    expect(
      guard(raw).replace("     or new.dialogue_line_id is distinct from old.dialogue_line_id\n", ""),
    ).toBe(before);
  });
});
