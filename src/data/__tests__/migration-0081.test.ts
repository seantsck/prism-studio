import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checksumOf } from "../../../scripts/lib/migrations.mjs";

/** Static checks of migration 0081 (picture checks before filming). */
const DIR = "supabase/migrations";
const FILE = "0081_picture_checks.sql";
const raw = readFileSync(`${DIR}/${FILE}`, "utf8");
const code = raw.replace(/--.*$/gm, "").replace(/\s+/g, " ");

describe("migration 0081: picture checks", () => {
  it("follows 0080, and leaves 0080 byte-for-byte unchanged (as applied)", () => {
    const files = readdirSync(DIR)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    expect(files[files.indexOf(FILE) - 1]).toBe("0080_render_notifications.sql");
    expect(checksumOf(readFileSync(`${DIR}/0080_render_notifications.sql`, "utf8"))).toBe(
      "b21f63b696ca20b02c66dcacb1e465b0372cacfe261bd88c5526379a5e62f981",
    );
  });

  it("adds two owner-only tables and changes nothing that exists", () => {
    expect(code).toContain("create table if not exists picture_checks (");
    expect(code).toContain("create table if not exists picture_check_settings (");
    expect(code).toMatch(/alter table picture_checks enable row level security/);
    expect(code).toMatch(/alter table picture_check_settings enable row level security/);
    expect(code.match(/using \(user_id = auth\.uid\(\) and is_project_owner\(project_id\)\)/g)).toHaveLength(
      2,
    );
    expect(code).not.toMatch(/\balter table (?!picture_check)/i);
    expect(code).not.toMatch(/\bupdate \w+ set\b|\bdelete from\b|\bdrop (table|policy)\b/i);
  });

  it("gives the worker only what a check needs: the execution columns of queued or running checks, their images", () => {
    expect(code).toContain(
      "grant update (status, started_at, lease_until, finished_at, verdict, result, model, cost_usd, error) on picture_checks to prism_generation_worker;",
    );
    expect(code).not.toMatch(/grant (insert|delete|all)[^;]*to prism_generation_worker/i);
    expect(code).toContain(
      "create policy picture_checks_worker_update on picture_checks for update to prism_generation_worker using (status in ('queued', 'running')) with check (true);",
    );
    expect(code).toContain("(assets.id = c.frame_asset_id or assets.id = any (c.reference_asset_ids))");
    expect(code).not.toMatch(/grant [^;]*on assets/i);
  });

  it("bounds what a check may cost and what it stores", () => {
    expect(code).toContain("check (estimate_usd >= 0 and estimate_usd <= 1)");
    expect(code).toContain("check (cardinality(reference_asset_ids) <= 8)");
    expect(code).toContain("verdict in ('looks_right', 'needs_a_look')");
  });
});
