import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0077 (the Film waiting list on the server). Behaviour: `npm run db:film-waiting`. */
const DIR = "supabase/migrations";
const FILE = "0077_film_waiting_list.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0077: the Film waiting list", () => {
  it("follows 0076, and leaves 0076 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0076_scene_background.sql");
    expect(checksumOf(readFileSync(`${DIR}/0076_scene_background.sql`, "utf8"))).toBe(
      "7ffb890b1bef57f08ee91f813d5810b26fa75e93c6b54d91e6beb11a2b74bc80",
    );
  });

  it("adds one flag, false for every existing job; the worker may change only that one more column", () => {
    expect(code).toContain(
      "alter table generation_jobs add column if not exists waiting_for_slot boolean not null default false;",
    );
    expect(code).toContain("grant update (waiting_for_slot) on generation_jobs to prism_generation_worker;");
    // nothing else is granted, no policy changes, no row is rewritten
    expect(code.match(/\bgrant\b/gi)).toHaveLength(1);
    expect(code).not.toMatch(/\bpolicy\b|\bdelete from\b|\bdrop table\b|\bupdate generation_jobs set\b/i);
  });

  it("a job waits only while queued, and once released never waits again", () => {
    expect(code).toContain("if new.waiting_for_slot and new.status <> 'queued' then");
    expect(code).toContain("if new.waiting_for_slot and not old.waiting_for_slot then");
    expect(code).toContain("new.waiting_for_slot := false;");
    expect(code).toContain("before insert or update on generation_jobs");
  });
});
