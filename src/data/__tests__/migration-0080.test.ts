import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RUN_KINDS } from "@/data/run-notifications";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0080 (telling the creator when an episode video is ready). */
const DIR = "supabase/migrations";
const FILE = "0080_render_notifications.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0080: the episode video is told about", () => {
  it("follows 0079, and leaves 0079 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0079_run_notification_kinds.sql");
    expect(checksumOf(readFileSync(`${DIR}/0079_run_notification_kinds.sql`, "utf8"))).toBe(
      "3c2abf92cb2dc4a1a41950649aef499faa35a829fbb2ade6cc2b82a847228fe2",
    );
  });

  it("allows every kind the app writes", () => {
    expect(code).toContain(`check (kind in (${RUN_KINDS.map((k) => `'${k}'`).join(", ")}));`);
  });

  it("lets the notifier read a render's status and times only, and change nothing of it", () => {
    expect(code).toContain(
      "grant select (id, status, created_at, started_at, heartbeat_at, completed_at, failed_at) on episode_renders to prism_generation_worker;",
    );
    expect(code).not.toMatch(/grant (update|insert|delete|all)[^;]*episode_renders/i);
    expect(code).not.toMatch(/\bmanifest\b|\boutput\b/i);
    expect(code).not.toMatch(/\bupdate \w+ set\b|\bdelete from\b|\bdrop table\b/i);
  });
});
