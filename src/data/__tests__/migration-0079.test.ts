import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RUN_KINDS } from "@/data/run-notifications";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0079 (run notifications for every batch). */
const DIR = "supabase/migrations";
const FILE = "0079_run_notification_kinds.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0079: every batch can be told about", () => {
  it("follows 0078, and leaves 0078 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0078_run_notifications.sql");
    expect(checksumOf(readFileSync(`${DIR}/0078_run_notifications.sql`, "utf8"))).toBe(
      "8e6aa2d991bb48e0bdc1dabb0f9d901b33230227bd7b3afdc19861a07488be8a",
    );
  });

  it("allows exactly the batch kinds (0080 adds the episode video), and changes nothing else", () => {
    const batches = RUN_KINDS.filter((k) => k !== "render");
    expect(code).toContain(`check (kind in (${batches.map((k) => `'${k}'`).join(", ")}));`);
    expect(code).not.toMatch(/\bgrant\b|\bpolicy\b|\bupdate \w+ set\b|\bdelete from\b|\bdrop table\b/i);
  });
});
