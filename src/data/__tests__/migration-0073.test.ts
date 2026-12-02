import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0073 (an extra's voice is for one scene; the attempt a voice accounts for). */
const DIR = "supabase/migrations";
const FILE = "0073_voice_profile_scene.sql";
const code = readFileSync(`${DIR}/${FILE}`, "utf8").replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0073: a voice per scene for an extra", () => {
  it("is the latest migration, follows 0072, and leaves 0072 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0072_voices.sql");
    expect(files.at(-1)).toBe(FILE);
    expect(checksumOf(readFileSync(`${DIR}/0072_voices.sql`, "utf8"))).toBe(
      "391a0c98129df469b8f074437ea3ea11731c56b1693358c7cf9558b5f843f845",
    );
  });

  it("adds two nullable columns and an index, and nothing else", () => {
    expect(code).toContain(
      "alter table voice_profiles add column if not exists scene_id uuid references scenes (id) on delete cascade;",
    );
    expect(code).toContain("alter table voice_profiles add column if not exists source_attempt_id uuid;");
    expect(code).toContain(
      "create index if not exists voice_profiles_scene_idx on voice_profiles (scene_id) where scene_id is not null;",
    );
    expect(code).not.toMatch(/uuid not null|\bupdate\b|\bdelete from\b|\bpolicy\b|\bgrant\b|\bdrop\b/i);
  });
});
