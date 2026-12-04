import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0078 (run notifications). Behaviour: `npm run db:run-notifications`. */
const DIR = "supabase/migrations";
const FILE = "0078_run_notifications.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0078: run notifications", () => {
  it("follows 0077, and leaves 0077 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0077_film_waiting_list.sql");
    expect(checksumOf(readFileSync(`${DIR}/0077_film_waiting_list.sql`, "utf8"))).toBe(
      "3eeccbf14b72bea74535cc6a987d6b4f6bc4faaa2b8477510b7eaba596e90f2a",
    );
  });

  it("two new owner-only tables; nothing existing is changed", () => {
    expect(code).toContain("create table if not exists run_notifications (");
    expect(code).toContain("create table if not exists push_subscriptions (");
    expect(code).toContain("using (user_id = auth.uid() and is_project_owner(project_id))");
    expect(code).toContain("using (user_id = auth.uid()) with check (user_id = auth.uid())");
    expect(code).not.toMatch(/\balter table (?!run_notifications|push_subscriptions)\w+/i);
    expect(code).not.toMatch(/\bdrop\b|\bdelete from\b|\bupdate \w+ set\b/i);
  });

  it("the worker may only read, mark a run's status, welcome a device and drop a gone one", () => {
    const worker = code.match(/grant [^;]* to prism_generation_worker;/g) ?? [];
    expect(worker).toEqual([
      "grant select on run_notifications to prism_generation_worker;",
      "grant update (stalled_notified_at, finished_at, notified_at, outcome) on run_notifications to prism_generation_worker;",
      "grant select, delete on push_subscriptions to prism_generation_worker;",
      "grant update (welcomed_at) on push_subscriptions to prism_generation_worker;",
    ]);
    // a run told about is history to the worker
    expect(code).toContain("for update to prism_generation_worker using (notified_at is null)");
  });
});
