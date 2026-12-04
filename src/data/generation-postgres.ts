import { REFUSED_PAUSE, WAITING_RUN_AT } from "./generation-waiting";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ZodType } from "zod";
import {
  assetSchema,
  generationAttemptSchema,
  subjectImageAttemptSchema,
  workerAttemptSchema,
  type GenerationAttempt,
  type SubjectImageAttempt,
} from "@/domain/schemas";
import {
  ACTIVE_STATUSES,
  WORKABLE_STATUSES,
  assertTransition,
  isTerminal,
} from "@/domain/generation/job-state";
import { attemptStatusForJob } from "@/domain/generation/job-state-mirror";
import {
  generationCostSchema,
  generationEventSchema,
  generationJobSchema,
  generationOutputSchema,
  isShotOutputAttempt,
  type GenerationCost,
  type GenerationEvent,
  type GenerationJob,
  type GenerationOutput,
} from "@/domain/generation/schemas";
import {
  GenerationSubmitError,
  STALE_ANIMATION_SOURCE_MESSAGE,
  NOT_SHOT_OUTPUT_APPROVAL_MESSAGE,
  LeaseLostError,
  type AttemptView,
  type ClaimedJob,
  type CreateAttemptInput,
  type FinalizeSuccess,
  type GenerationFilters,
  type GenerationRepository,
  type SubjectReviewInput,
  type GenerationStore,
  type JobPatch,
  type ProjectGenerationRow,
  type ReviewInput,
  type CreateSubjectImageAttemptInput,
  type ImageSubjectRef,
  type AttemptOutputView,
} from "./generation-repository";
import { COLLECTIONS, flatFromRow, flatToRow, type CollectionSpec, type Row } from "./postgres-mapping";
import { upsertRow } from "./postgres-repository";

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

const jobSpec = (table: string, schema: ZodType, numeric: string[] = []): CollectionSpec => ({
  table,
  schema,
  json: [],
  numeric,
  projectScoped: true,
  virtual: [],
});
const JOB = jobSpec("generation_jobs", generationJobSchema, ["estimatedCost", "actualCost"]);
const OUTPUT = { ...jobSpec("generation_outputs", generationOutputSchema), json: ["provenance"] };
const COST = jobSpec("generation_costs", generationCostSchema, ["amount", "units"]);
const EVENT = jobSpec("generation_job_events", generationEventSchema);

const active = ACTIVE_STATUSES.map((s) => `'${s}'`).join(", ");
const workable = WORKABLE_STATUSES.map((s) => `'${s}'`).join(", ");

/** one worker at a time releases waiting jobs (several worker processes may claim at once) */
const WAITING_LOCK = 770_077;

const parseJob = (r: Row): GenerationJob => generationJobSchema.parse(flatFromRow(r, JOB));
const parseOutput = (r: Row): GenerationOutput => generationOutputSchema.parse(flatFromRow(r, OUTPUT));
const parseCost = (r: Row): GenerationCost => generationCostSchema.parse(flatFromRow(r, COST));
const parseEvent = (r: Row): GenerationEvent => generationEventSchema.parse(flatFromRow(r, EVENT));
const parseAttempt = (r: Row): GenerationAttempt =>
  generationAttemptSchema.parse(flatFromRow(r, COLLECTIONS.attempts));
const parseSubjectAttempt = (r: Row): SubjectImageAttempt =>
  subjectImageAttemptSchema.parse(flatFromRow(r, COLLECTIONS.attempts));

/** camelCase JobPatch key → column. Only these are ever written by the worker. */
const PATCH_COLUMNS: Record<string, string> = {
  providerJobId: "provider_job_id",
  providerStatus: "provider_status",
  nextRunAt: "next_run_at",
  attemptCount: "attempt_count",
  pollCount: "poll_count",
  submittedAt: "submitted_at",
  startedAt: "started_at",
  completedAt: "completed_at",
  failedAt: "failed_at",
  cancelledAt: "cancelled_at",
  cancelOutcome: "cancel_outcome",
  lastPolledAt: "last_polled_at",
  lastErrorCode: "last_error_code",
  lastErrorCategory: "last_error_category",
  lastErrorMessage: "last_error_message",
  actualCost: "actual_cost",
};

/**
 * The revision-covered package inputs: what `loadProject` fed into a generation package when this digest was built
 * (see buildShotContext). NOT every package input: the later Production Frame, Location View and Character
 * Continuity selection tables are not covered yet (a separate hardening task, docs/roadmap.md); Animate checks its
 * Production Frame selection atomically in createAttemptWithJob instead. Generation history (attempts, jobs, costs,
 * outputs) and continuity checks are deliberately absent: they are not package inputs, and including them would
 * make concurrent generations invalidate each other.
 */
const REVISION_SOURCES: Array<{ name: string; sql: string }> = [
  { name: "projects", sql: "select * from projects where id = $1" },
  ...[
    "project_bibles",
    "characters",
    "character_identity_refs",
    "character_looks",
    "voice_profiles",
    "locations",
    "props",
    "episodes",
    "scenes",
    "shots",
    "dialogue_lines",
    "action_blocks",
    "performance_directions",
    "performance_takes",
    "storyboard_frames",
  ].map((t) => ({ name: t, sql: `select * from ${q(t)} where project_id = $1` })),
  // Generated outputs are new assets created by the worker, not inputs of any package.
  { name: "assets", sql: "select * from assets where project_id = $1 and purpose <> 'generation_output'" },
  ...[
    ["scene_characters", "scenes", "scene_id"],
    ["scene_props", "scenes", "scene_id"],
    ["shot_characters", "shots", "shot_id"],
    ["shot_props", "shots", "shot_id"],
    ["shot_dialogue_lines", "shots", "shot_id"],
    ["shot_reference_assets", "shots", "shot_id"],
    ["shot_script_sources", "shots", "shot_id"],
  ].map(([t, parent, col]) => ({
    name: t!,
    sql: `select j.* from ${q(t!)} j join ${q(parent!)} p on p.id = j.${col} where p.project_id = $1`,
  })),
];

/** Row-content digest of all package inputs of one project, computed on `c`. */
async function readProjectRevision(c: PoolClient, projectId: string): Promise<string> {
  const h = createHash("sha256");
  for (const src of REVISION_SOURCES) {
    const r = await c.query(
      `select coalesce(md5(string_agg(x::text, E'\\n' order by x::text)), '') as d, count(*)::int as n
       from (${src.sql}) x`,
      [projectId],
    );
    h.update(`${src.name}:${r.rows[0].n}:${r.rows[0].d}|`);
  }
  return h.digest("hex");
}

/**
 * Postgres generation persistence. `preamble` decides the security context, exactly like the project
 * repositories: an RLS preamble for the application path, a plain `begin` for the worker.
 */
export class PostgresGenerationData implements GenerationRepository, GenerationStore {
  constructor(
    private readonly pool: Pool,
    private readonly preamble: string,
  ) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(this.preamble);
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // ───────────────────────── GenerationRepository ─────────────────────────

  async projectRevision(slug: string) {
    return this.tx(async (c) => {
      // RLS limits this to the signed-in user's projects.
      const p = await c.query("select id from projects where slug = $1", [slug]);
      if (p.rowCount === 0) return null;
      const projectId = String(p.rows[0].id);
      return { projectId, revision: await readProjectRevision(c, projectId) };
    });
  }

  async createAttemptWithJob(input: CreateAttemptInput) {
    const a = input.attempt;
    return this.tx(async (c) => {
      // Serialises concurrent submits for this project: duplicate/limit checks below are race-free.
      const project = await c.query("select id from projects where id = $1 for update", [a.projectId]);
      if (project.rowCount === 0)
        throw new GenerationSubmitError("not_found", "That project no longer exists.");

      const replay = await c.query(
        "select * from generation_jobs where project_id = $1 and idempotency_key = $2",
        [a.projectId, input.job.idempotencyKey],
      );
      if (replay.rows[0]) {
        const job = parseJob(replay.rows[0]);
        const att = await c.query("select * from generation_attempts where id = $1", [job.attemptId]);
        // 0051 compatibility: a key of a Character / Location attempt is not this Shot submission's
        if (att.rows[0]?.shot_id == null)
          throw new GenerationSubmitError("not_found", "That submission belongs to another generation.");
        return { attempt: parseAttempt(att.rows[0]), job, duplicate: true };
      }

      const shot = await c.query(
        "select date_trunc('milliseconds', updated_at) = $3::timestamptz as same from shots where id = $1 and project_id = $2",
        [a.shotId, a.projectId, input.expectedShotUpdatedAt],
      );
      if (shot.rowCount === 0) throw new GenerationSubmitError("not_found", "That shot no longer exists.");
      if (!shot.rows[0].same) {
        throw new GenerationSubmitError(
          "stale_shot",
          "This shot changed while you were preparing the generation. Review it and try again.",
        );
      }

      if (input.expectedAnimationProductionFrameId) {
        // Phase 2H: an animation is accepted only while its Production Frame is STILL the Shot's selection. The
        // selection table is not revision-covered and moving it does not touch shots.updated_at, so a plain read
        // could pass and then lose a race with a concurrent re-selection before COMMIT. FOR SHARE locks the
        // selection row until this transaction ends: it cannot be updated or deleted between "matches" and the
        // attempt/job commit (a concurrent select/clear waits, then applies after this attempt exists).
        const sel = await c.query(
          `select production_frame_id from shot_production_frame_selections
            where project_id = $1 and shot_id = $2 for share`,
          [a.projectId, a.shotId],
        );
        if (String(sel.rows[0]?.production_frame_id ?? "") !== input.expectedAnimationProductionFrameId)
          throw new GenerationSubmitError("stale_animation_source", STALE_ANIMATION_SOURCE_MESSAGE);
      }

      if (input.expectedProjectRevision !== null) {
        // Optimistic concurrency over the revision-covered package inputs (looks, takes, locations, assets,
        // neighbours...; not the later selection tables). The revision was read before the data the package was
        // built from, so equality proves those inputs of the frozen package are exactly what is committed now.
        const current = await readProjectRevision(c, a.projectId);
        if (current !== input.expectedProjectRevision) {
          throw new GenerationSubmitError(
            "stale_package",
            "Something this shot depends on changed while you were preparing the generation. Review the shot and try again.",
          );
        }
      }

      const onShot = input.allowConcurrentOnShot
        ? { rowCount: 0 }
        : await c.query(
            `select 1 from generation_jobs j join generation_attempts t on t.id = j.attempt_id
             where t.shot_id = $1 and j.status in (${active}) limit 1`,
            [a.shotId],
          );
      if (onShot.rowCount) {
        throw new GenerationSubmitError(
          "duplicate_active",
          "A generation for this shot is already in progress. Wait for it to finish or cancel it first.",
        );
      }
      const open = await c.query(
        `select count(*)::int as n from generation_jobs
          where project_id = $1 and status in (${active}) and not waiting_for_slot`,
        [a.projectId],
      );
      if (!input.waitForSlot && open.rows[0].n >= input.limits.maxActivePerProject) {
        throw new GenerationSubmitError(
          "project_busy",
          `This project already has ${open.rows[0].n} active generations (limit ${input.limits.maxActivePerProject}).`,
        );
      }
      const recent = await c.query(
        `select count(*)::int as n from generation_attempts
         where project_id = $1 and created_by is not distinct from $2::uuid
           and created_at > $3::timestamptz - interval '60 seconds'`,
        [a.projectId, a.createdBy, input.now],
      );
      if (!input.waitForSlot && recent.rows[0].n >= input.limits.maxSubmitsPerMinutePerUser) {
        throw new GenerationSubmitError(
          "throttled",
          "You are submitting generations too quickly. Wait a moment and try again.",
        );
      }

      const num = await c.query(
        "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where shot_id = $1",
        [a.shotId],
      );
      const attempt: GenerationAttempt = generationAttemptSchema.parse({
        ...a,
        attemptNumber: Number(num.rows[0].n),
        status: "queued",
      });
      await upsertRow(c, "generation_attempts", {
        ...flatToRow(attempt, COLLECTIONS.attempts),
        project_id: a.projectId,
      });

      const jobRow: Row = {
        id: input.job.id,
        project_id: a.projectId,
        attempt_id: attempt.id,
        provider: attempt.provider,
        model: attempt.model,
        status: "queued",
        idempotency_key: input.job.idempotencyKey,
        queue_priority: input.job.queuePriority,
        max_attempts: input.job.maxAttempts,
        // a job on the waiting list is never due until the worker releases it (an older worker never claims it)
        next_run_at: input.waitForSlot ? WAITING_RUN_AT : input.now,
        estimated_cost: input.estimate.amount,
        currency: input.job.currency,
        created_by: attempt.createdBy,
        ...(input.waitForSlot ? { waiting_for_slot: true } : {}),
      };
      const cols = Object.keys(jobRow);
      const inserted = await c.query(
        `insert into generation_jobs (${cols.map(q).join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
        cols.map((k) => jobRow[k]),
      );
      const job = parseJob(inserted.rows[0]);

      await c.query(
        `insert into generation_costs (project_id, attempt_id, job_id, provider, model, kind, amount, currency, basis, units, recorded_at)
         values ($1, $2, $3, $4, $5, 'estimated', $6, $7, $8, $9, $10)`,
        [
          a.projectId,
          attempt.id,
          job.id,
          attempt.provider,
          attempt.model,
          input.estimate.amount,
          input.estimate.currency,
          input.estimate.basis,
          input.estimate.units,
          input.now,
        ],
      );
      await c.query(
        `insert into generation_job_events (project_id, job_id, attempt_id, at, from_status, to_status, note)
         values ($1, $2, $3, $4, null, 'queued', $5)`,
        [
          a.projectId,
          job.id,
          attempt.id,
          input.now,
          input.waitForSlot ? "Submitted by user: waiting for a free slot" : "Submitted by user",
        ],
      );
      return { attempt, job, duplicate: false };
    });
  }

  async getJob(jobId: string) {
    const r = await this.tx(
      async (c) => (await c.query("select * from generation_jobs where id = $1", [jobId])).rows,
    );
    return r[0] ? parseJob(r[0]) : null;
  }

  private async views(c: PoolClient, attemptRows: Row[]): Promise<AttemptView[]> {
    return this.viewsOf(c, attemptRows, parseAttempt);
  }

  /** Attempt rows + their jobs, outputs and costs, with the attempt parsed by `parse` (Shot or subject attempts). */
  private async viewsOf<A>(
    c: PoolClient,
    attemptRows: Row[],
    parse: (r: Row) => A,
  ): Promise<
    Array<{ attempt: A; job: GenerationJob | null; outputs: AttemptOutputView[]; costs: GenerationCost[] }>
  > {
    if (attemptRows.length === 0) return [];
    const ids = attemptRows.map((r) => String(r.id));
    // One client, one query at a time (pg does not support overlapping queries on a connection).
    const jobs = await c.query(
      "select * from generation_jobs where attempt_id = any($1::uuid[]) order by created_at desc",
      [ids],
    );
    const outputs = await c.query(
      `select o.*, row_to_json(a.*) as asset_json from generation_outputs o
       join assets a on a.id = o.asset_id where o.attempt_id = any($1::uuid[]) order by o.position`,
      [ids],
    );
    const costs = await c.query(
      "select * from generation_costs where attempt_id = any($1::uuid[]) order by recorded_at",
      [ids],
    );
    return attemptRows.map((r) => {
      const id = String(r.id);
      return {
        attempt: parse(r),
        job: jobs.rows.filter((j) => j.attempt_id === id).map(parseJob)[0] ?? null,
        outputs: outputs.rows
          .filter((o) => o.attempt_id === id)
          .map((o) => {
            const { asset_json, ...outRow } = o as Row & { asset_json: Row };
            return {
              output: parseOutput(outRow),
              asset: assetSchema.parse(flatFromRow(asset_json, COLLECTIONS.assets)),
            };
          }),
        costs: costs.rows.filter((k) => k.attempt_id === id).map(parseCost),
      };
    });
  }

  async getAttemptView(attemptId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query("select * from generation_attempts where id = $1 and shot_id is not null", [attemptId])
      ).rows;
      return (await this.views(c, rows))[0] ?? null;
    });
  }

  // ───────────────────────── Phase 5B-I1: Character / Location image attempts ─────────────────────────

  async createSubjectImageAttempt(input: CreateSubjectImageAttemptInput) {
    const a = input.attempt;
    return this.tx(async (c) => {
      // same serialisation as a Shot submit: the project row lock makes the limit checks race-free
      const project = await c.query("select id from projects where id = $1 for update", [a.projectId]);
      if (project.rowCount === 0)
        throw new GenerationSubmitError("not_found", "That project no longer exists.");

      const replay = await c.query(
        "select * from generation_jobs where project_id = $1 and idempotency_key = $2",
        [a.projectId, input.job.idempotencyKey],
      );
      if (replay.rows[0]) {
        const job = parseJob(replay.rows[0]);
        const att = await c.query("select * from generation_attempts where id = $1", [job.attemptId]);
        if (att.rows[0]?.shot_id != null)
          throw new GenerationSubmitError("not_found", "That submission belongs to another generation.");
        return { attempt: parseSubjectAttempt(att.rows[0]), job, duplicate: true };
      }

      // the subject must exist IN THIS PROJECT (the composite foreign key enforces it too)
      const subject = a.projectCover
        ? { rowCount: 1 }
        : (a.musicSceneId ?? a.ambienceSceneId)
          ? await c.query("select 1 from scenes where id = $1 and project_id = $2", [
              a.musicSceneId ?? a.ambienceSceneId,
              a.projectId,
            ])
          : a.soundShotId
            ? await c.query("select 1 from shots where id = $1 and project_id = $2", [
                a.soundShotId,
                a.projectId,
              ])
            : a.dialogueLineId
              ? await c.query("select 1 from dialogue_lines where id = $1 and project_id = $2", [
                  a.dialogueLineId,
                  a.projectId,
                ])
              : a.characterId
                ? await c.query("select 1 from characters where id = $1 and project_id = $2", [
                    a.characterId,
                    a.projectId,
                  ])
                : await c.query("select 1 from locations where id = $1 and project_id = $2", [
                    a.locationId,
                    a.projectId,
                  ]);
      if (subject.rowCount === 0)
        throw new GenerationSubmitError(
          "not_found",
          (a.musicSceneId ?? a.ambienceSceneId)
            ? "That scene no longer exists."
            : a.soundShotId
              ? "That shot no longer exists."
              : a.dialogueLineId
                ? "That line no longer exists."
                : a.characterId
                  ? "That character no longer exists."
                  : "That location no longer exists.",
        );

      const open = await c.query(
        `select count(*)::int as n from generation_jobs
          where project_id = $1 and status in ('queued','submitting','submitted','processing','ingesting','cancel_requested')
            and not waiting_for_slot`,
        [a.projectId],
      );
      if (!input.waitForSlot && open.rows[0].n >= input.limits.maxActivePerProject) {
        throw new GenerationSubmitError(
          "project_busy",
          `This project already has ${open.rows[0].n} active generations (limit ${input.limits.maxActivePerProject}).`,
        );
      }
      const recent = await c.query(
        `select count(*)::int as n from generation_attempts
         where project_id = $1 and created_by is not distinct from $2::uuid
           and created_at > $3::timestamptz - interval '60 seconds'`,
        [a.projectId, a.createdBy, input.now],
      );
      if (!input.waitForSlot && recent.rows[0].n >= input.limits.maxSubmitsPerMinutePerUser) {
        throw new GenerationSubmitError(
          "throttled",
          "You are submitting generations too quickly. Wait a moment and try again.",
        );
      }

      const num = await c.query(
        a.projectCover
          ? "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where project_id = $1 and project_cover"
          : a.ambienceSceneId
            ? "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where ambience_scene_id = $1"
            : a.musicSceneId
              ? "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where music_scene_id = $1"
              : a.soundShotId
                ? "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where sound_shot_id = $1"
                : a.dialogueLineId
                  ? "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where dialogue_line_id = $1"
                  : a.characterId
                    ? "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where character_id = $1"
                    : "select coalesce(max(attempt_number), 0) + 1 as n from generation_attempts where location_id = $1",
        [
          a.projectCover
            ? a.projectId
            : (a.ambienceSceneId ??
              a.musicSceneId ??
              a.soundShotId ??
              a.dialogueLineId ??
              a.characterId ??
              a.locationId),
        ],
      );
      const attempt: SubjectImageAttempt = subjectImageAttemptSchema.parse({
        ...a,
        attemptNumber: Number(num.rows[0].n),
        status: "queued",
        approved: false,
      });
      await upsertRow(c, "generation_attempts", {
        ...flatToRow(attempt, COLLECTIONS.attempts),
        project_id: a.projectId,
      });

      const jobRow: Row = {
        id: input.job.id,
        project_id: a.projectId,
        attempt_id: attempt.id,
        provider: attempt.provider,
        model: attempt.model,
        status: "queued",
        idempotency_key: input.job.idempotencyKey,
        queue_priority: input.job.queuePriority,
        max_attempts: input.job.maxAttempts,
        // a job on the waiting list is never due until the worker releases it
        next_run_at: input.waitForSlot ? WAITING_RUN_AT : input.now,
        estimated_cost: input.estimate.amount,
        currency: input.job.currency,
        created_by: attempt.createdBy,
        ...(input.waitForSlot ? { waiting_for_slot: true } : {}),
      };
      const cols = Object.keys(jobRow);
      const inserted = await c.query(
        `insert into generation_jobs (${cols.map(q).join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
        cols.map((k) => jobRow[k]),
      );
      const job = parseJob(inserted.rows[0]);
      await c.query(
        `insert into generation_costs (project_id, attempt_id, job_id, provider, model, kind, amount, currency, basis, units, recorded_at)
         values ($1, $2, $3, $4, $5, 'estimated', $6, $7, $8, $9, $10)`,
        [
          a.projectId,
          attempt.id,
          job.id,
          attempt.provider,
          attempt.model,
          input.estimate.amount,
          input.estimate.currency,
          input.estimate.basis,
          input.estimate.units,
          input.now,
        ],
      );
      await c.query(
        `insert into generation_job_events (project_id, job_id, attempt_id, at, from_status, to_status, note)
         values ($1, $2, $3, $4, null, 'queued', $5)`,
        [
          a.projectId,
          job.id,
          attempt.id,
          input.now,
          input.waitForSlot ? "Submitted by user: waiting for a free slot" : "Submitted by user",
        ],
      );
      return { attempt, job, duplicate: false };
    });
  }

  async listSubjectImageAttempts(subject: ImageSubjectRef) {
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          subject.kind === "character"
            ? "select * from generation_attempts where character_id = $1 and modality = 'image' order by attempt_number desc"
            : subject.kind === "cover"
              ? "select * from generation_attempts where project_id = $1 and project_cover order by attempt_number desc"
              : "select * from generation_attempts where location_id = $1 and modality = 'image' order by attempt_number desc",
          [
            subject.kind === "character"
              ? subject.characterId
              : subject.kind === "cover"
                ? subject.projectId
                : subject.locationId,
          ],
        )
      ).rows;
      return this.viewsOf(c, rows, parseSubjectAttempt);
    });
  }

  async getSubjectImageAttempt(attemptId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query("select * from generation_attempts where id = $1 and shot_id is null", [attemptId])
      ).rows;
      return (await this.viewsOf(c, rows, parseSubjectAttempt))[0] ?? null;
    });
  }

  async listProjectSubjectImageAttempts(projectId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          `select * from generation_attempts where project_id = $1 and shot_id is null and modality = 'image'
            order by created_at desc, attempt_number desc`,
          [projectId],
        )
      ).rows;
      return this.viewsOf(c, rows, parseSubjectAttempt);
    });
  }

  async listVoiceAttempts(projectId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          `select * from generation_attempts where project_id = $1 and shot_id is null and modality = 'audio'
            order by created_at desc, attempt_number desc`,
          [projectId],
        )
      ).rows;
      // a Shot's sound (0074) is not a voice; a database without the column has none
      return this.viewsOf(
        c,
        rows.filter(
          (r) => r.sound_shot_id == null && r.music_scene_id == null && r.ambience_scene_id == null,
        ),
        parseSubjectAttempt,
      );
    });
  }

  async listMusicAttempts(projectId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          `select * from generation_attempts where project_id = $1 and music_scene_id is not null
            order by created_at desc, attempt_number desc`,
          [projectId],
        )
      ).rows;
      return this.viewsOf(c, rows, parseSubjectAttempt);
    });
  }

  async listAmbienceAttempts(projectId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          `select * from generation_attempts where project_id = $1 and ambience_scene_id is not null
            order by created_at desc, attempt_number desc`,
          [projectId],
        )
      ).rows;
      return this.viewsOf(c, rows, parseSubjectAttempt);
    });
  }

  async listSoundAttempts(projectId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query(
          `select * from generation_attempts where project_id = $1 and sound_shot_id is not null
            order by created_at desc, attempt_number desc`,
          [projectId],
        )
      ).rows;
      return this.viewsOf(c, rows, parseSubjectAttempt);
    });
  }

  async reviewSubjectImageAttempt(attemptId: string, review: SubjectReviewInput) {
    return this.tx(async (c) => {
      // review fields only (the append-only guard allows nothing else); `approved` stays false (0051 check)
      const r = await c.query(
        `update generation_attempts set review_status = $2, rejection_categories = $3, rejection_reason = $4,
           reviewed_at = $5 where id = $1 and shot_id is null returning *`,
        [
          attemptId,
          review.status,
          review.status === "rejected" ? review.categories : [],
          review.status === "rejected" ? review.reason : "",
          review.status === "unreviewed" ? null : review.now,
        ],
      );
      return r.rows[0] ? parseSubjectAttempt(r.rows[0]) : null;
    });
  }

  async subjectImageAssetPins(projectId: string, assetId: string) {
    return this.tx(async (c) =>
      (
        await c.query(
          `select a.attempt_number, coalesce(ch.name, l.name, 'Unknown') as subject,
                  case when a.modality = 'audio' then 'Voice of'
                       when a.character_id is not null then 'Character'
                       when a.location_id is not null then 'Location' else 'Cover art' end as kind
             from generation_attempts a
             left join characters ch on ch.id = a.character_id
             left join locations l on l.id = a.location_id
            where a.project_id = $1 and a.shot_id is null and $2::uuid = any (a.input_asset_ids)
            order by a.attempt_number`,
          [projectId, assetId],
        )
      ).rows.map((r: { attempt_number: number; subject: string; kind: string }) =>
        r.kind === "Cover art"
          ? `Cover art · image attempt ${r.attempt_number} input`
          : `${r.kind} "${r.subject}" · ${r.kind === "Voice of" ? "voice" : "image"} attempt ${r.attempt_number} input`,
      ),
    );
  }

  async listShotAttempts(shotId: string) {
    return this.tx(async (c) => {
      const rows = (
        await c.query("select * from generation_attempts where shot_id = $1 order by attempt_number", [
          shotId,
        ])
      ).rows;
      return this.views(c, rows);
    });
  }

  async listActiveProjectJobs(projectId: string, opts: { withWaiting?: boolean } = {}) {
    return this.tx(async (c) =>
      (
        await c.query(
          `select * from generation_jobs where project_id = $1 and status in (${active})
             ${opts.withWaiting ? "" : "and not waiting_for_slot"} order by created_at`,
          [projectId],
        )
      ).rows.map(parseJob),
    );
  }

  async listProjectGenerations(
    projectId: string,
    f: GenerationFilters = {},
  ): Promise<ProjectGenerationRow[]> {
    return this.tx(async (c) => {
      const where = ["a.project_id = $1", "a.shot_id is not null"]; // Shot generations (0051 subjects excluded)
      const params: unknown[] = [projectId];
      const add = (sql: string, value: unknown) => {
        params.push(value);
        where.push(sql.replace("?", `$${params.length}`));
      };
      if (f.provider) add("a.provider = ?", f.provider);
      if (f.model) add("a.model = ?", f.model);
      if (f.review) add("a.review_status = ?", f.review);
      if (f.shotIds?.length) add("a.shot_id = any(?::uuid[])", f.shotIds);
      if (f.statuses?.length) add("j.status = any(?::text[])", f.statuses);
      const rows = (
        await c.query(
          `select a.id, a.shot_id, a.attempt_number, a.provider, a.model, a.status, a.review_status, a.approved,
                  a.rejection_categories, a.created_at, a.request_modality, a.output_asset_id,
                  to_json(j.*) as job_json,
                  (select amount from generation_costs k where k.attempt_id = a.id and k.kind = 'estimated') as est,
                  (select amount from generation_costs k where k.attempt_id = a.id and k.kind = 'actual') as act,
                  coalesce((select currency from generation_costs k where k.attempt_id = a.id limit 1), 'USD') as cur
           from generation_attempts a
           left join lateral (select * from generation_jobs x where x.attempt_id = a.id order by x.created_at desc limit 1) j on true
           where ${where.join(" and ")}
           order by a.created_at desc ${f.limit ? `limit ${Math.max(1, Math.floor(f.limit))}` : ""}`,
          params,
        )
      ).rows;
      return rows.map((r) => ({
        attempt: {
          id: String(r.id),
          shotId: String(r.shot_id),
          attemptNumber: r.attempt_number,
          provider: r.provider,
          model: r.model,
          status: r.status,
          reviewStatus: r.review_status,
          approved: r.approved,
          rejectionCategories: r.rejection_categories ?? [],
          createdAt: (r.created_at as Date).toISOString(),
          requestModality: r.request_modality,
        },
        job: r.job_json && r.job_json.id ? generationJobSchema.parse(jobFromJson(r.job_json)) : null,
        primaryAssetId: r.output_asset_id ? String(r.output_asset_id) : null,
        estimated: r.est == null ? null : Number(r.est),
        actual: r.act == null ? null : Number(r.act),
        currency: r.cur,
      }));
    });
  }

  async listJobEvents(jobId: string) {
    return this.tx(async (c) =>
      (
        await c.query("select * from generation_job_events where job_id = $1 order by at, id", [jobId])
      ).rows.map(parseEvent),
    );
  }

  async requestCancel(jobId: string, now: string) {
    return this.tx(async (c) => {
      const cur = (await c.query("select * from generation_jobs where id = $1 for update", [jobId])).rows[0];
      if (!cur) return null;
      const job = parseJob(cur);
      if (isTerminal(job.status) || job.status === "cancel_requested") return job;
      if (job.status === "queued") {
        const r = await c.query(
          `update generation_jobs set status = 'cancelled', cancel_requested_at = $2, cancelled_at = $2,
             cancel_outcome = 'local_only', lease_owner = null, lease_token = null, lease_expires_at = null
           where id = $1 returning *`,
          [jobId, now],
        );
        await c.query("update generation_attempts set status = 'cancelled' where id = $1", [job.attemptId]);
        await this.event(c, job, "queued", "cancelled", "Cancelled before submission", now);
        return parseJob(r.rows[0]);
      }
      const r = await c.query(
        `update generation_jobs set status = 'cancel_requested', cancel_requested_at = $2, next_run_at = $2
         where id = $1 returning *`,
        [jobId, now],
      );
      await this.event(c, job, job.status, "cancel_requested", "Cancellation requested by user", now);
      return parseJob(r.rows[0]);
    });
  }

  async reviewAttempt(attemptId: string, review: ReviewInput) {
    return this.tx(async (c) => {
      const cur = (
        await c.query("select * from generation_attempts where id = $1 and shot_id is not null for update", [
          attemptId,
        ])
      ).rows[0];
      if (!cur) return null;
      const attempt = parseAttempt(cur);
      if (review.status === "approved") {
        if (attempt.status !== "succeeded") throw new Error("Only a completed generation can be approved.");
        if (!isShotOutputAttempt(attempt)) throw new Error(NOT_SHOT_OUTPUT_APPROVAL_MESSAGE);
        // Supersede the previously approved attempt of this shot (its history is untouched).
        await c.query(
          `update generation_attempts set approved = false, review_status = 'unreviewed', reviewed_at = null
           where shot_id = $1 and id <> $2 and approved`,
          [attempt.shotId, attemptId],
        );
      }
      const r = await c.query(
        `update generation_attempts set review_status = $2, approved = $3, rejection_categories = $4,
           rejection_reason = $5, notes = $6, reviewed_at = $7 where id = $1 returning *`,
        [
          attemptId,
          review.status,
          review.status === "approved",
          review.status === "rejected" ? review.categories : [],
          review.status === "rejected" ? review.reason : "",
          review.notes,
          review.status === "unreviewed" ? null : review.now,
        ],
      );
      return parseAttempt(r.rows[0]);
    });
  }

  // ───────────────────────── GenerationStore (worker) ─────────────────────────

  private async event(
    c: PoolClient,
    job: Pick<GenerationJob, "id" | "projectId" | "attemptId">,
    from: string | null,
    to: string,
    note: string,
    at: string,
  ) {
    await c.query(
      `insert into generation_job_events (project_id, job_id, attempt_id, at, from_status, to_status, note)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [job.projectId, job.id, job.attemptId, at, from, to, note],
    );
  }

  async claim(opts: {
    workerId: string;
    now: string;
    leaseMs: number;
    limit: number;
    maxActivePerProject?: number;
  }): Promise<ClaimedJob[]> {
    return this.tx(async (c) => {
      if (opts.maxActivePerProject) await this.releaseWaiting(c, opts.now, opts.maxActivePerProject);
      const claimed = (
        await c.query(
          `with due as (
             select id from generation_jobs
             where status in (${workable}) and next_run_at <= $2::timestamptz
               and (lease_token is null or lease_expires_at <= $2::timestamptz)
             order by queue_priority desc, next_run_at asc
             limit $4
             for update skip locked
           )
           update generation_jobs j
              set lease_owner = $1, lease_token = gen_random_uuid()::text,
                  lease_expires_at = $2::timestamptz + ($3::int * interval '1 millisecond'), heartbeat_at = $2::timestamptz
             from due where j.id = due.id
           returning j.*`,
          [opts.workerId, opts.now, opts.leaseMs, opts.limit],
        )
      ).rows;
      if (claimed.length === 0) return [];
      const attempts = (
        await c.query(
          `select a.*, p.user_id as owner_user_id from generation_attempts a
           join projects p on p.id = a.project_id where a.id = any($1::uuid[])`,
          [claimed.map((r) => String(r.attempt_id))],
        )
      ).rows;
      return claimed.flatMap((r) => {
        const a = attempts.find((x) => String(x.id) === String(r.attempt_id));
        if (!a) return [];
        const { owner_user_id, ...attemptRow } = a as Row & { owner_user_id: string };
        return [
          {
            job: parseJob(r),
            attempt: workerAttemptSchema.parse(flatFromRow(attemptRow, COLLECTIONS.attempts)),
            ownerUserId: String(owner_user_id),
          },
        ];
      });
    });
  }

  /**
   * The waiting list (docs/film-waiting-list.md): each project's waiting jobs, oldest first, are made due as far as
   * the project has free slots (its active jobs that are not waiting). Same transaction as the claim, so a released
   * job is claimed at once. An engine that is turning the project's requests away (a rate limit) is left alone, as
   * the Film and picture pages used to do: nothing more of it starts while one of its jobs waits to try again; after
   * a refusal (the last 15 minutes) it gets one job at a time; after REFUSED_PAUSE refusals in a row (none made since,
   * the last 2 hours) nothing more of it starts until that passes (a longer limit, such as a daily allowance). An
   * engine that said the account is out of credit (`quota`, none made since) starts nothing more for 30 minutes: what
   * waits stays waiting instead of failing one after another, and after that one is tried (not charged if refused).
   */
  private async releaseWaiting(c: PoolClient, now: string, maxActivePerProject: number) {
    await c.query("select pg_advisory_xact_lock($1)", [WAITING_LOCK]);
    const released = (
      await c.query(
        `with waiting as (
           select id, project_id, provider,
                  row_number() over (partition by project_id order by created_at, id) as n,
                  row_number() over (partition by project_id, provider order by created_at, id) as np
             from generation_jobs where waiting_for_slot and status = 'queued'
         ),
         busy as (
           select project_id, count(*)::int as n from generation_jobs
            where status in (${active}) and not waiting_for_slot
              and project_id in (select project_id from waiting)
            group by project_id
         ),
         engine as (
           select g.project_id, g.provider,
                  count(*) filter (where g.status in (${active}) and not g.waiting_for_slot)::int as running,
                  bool_or(g.status in (${active}) and not g.waiting_for_slot
                          and g.last_error_category = 'rate_limit') as turned_away_now,
                  bool_or(g.last_error_category = 'rate_limit'
                          and g.updated_at > $1::timestamptz - interval '15 minutes') as slow,
                  count(*) filter (
                    where g.status = 'failed' and g.last_error_category = 'rate_limit'
                      and g.failed_at > $1::timestamptz - interval '2 hours'
                      and g.failed_at > coalesce((
                        select max(s.completed_at) from generation_jobs s
                         where s.project_id = g.project_id and s.provider = g.provider and s.status = 'succeeded'
                      ), '-infinity'::timestamptz)
                  )::int as refused_in_a_row,
                  bool_or(
                    g.status = 'failed' and g.last_error_category = 'quota'
                      and g.failed_at > $1::timestamptz - interval '30 minutes'
                      and g.failed_at > coalesce((
                        select max(s.completed_at) from generation_jobs s
                         where s.project_id = g.project_id and s.provider = g.provider and s.status = 'succeeded'
                      ), '-infinity'::timestamptz)
                  ) as out_of_credit
             from generation_jobs g
            where (g.project_id, g.provider) in (select project_id, provider from waiting)
            group by g.project_id, g.provider
         )
         update generation_jobs j
            set waiting_for_slot = false, next_run_at = $1::timestamptz
           from waiting w
           left join busy b on b.project_id = w.project_id
           left join engine e on e.project_id = w.project_id and e.provider = w.provider
          where j.id = w.id
            and w.n <= $2::int - coalesce(b.n, 0)
            and not coalesce(e.turned_away_now, false)
            and coalesce(e.refused_in_a_row, 0) < $3::int
            and not coalesce(e.out_of_credit, false)
            and (not coalesce(e.slow, false) or (coalesce(e.running, 0) = 0 and w.np = 1))
          returning j.*`,
        [now, maxActivePerProject, REFUSED_PAUSE],
      )
    ).rows.map(parseJob);
    for (const job of released) await this.event(c, job, "queued", "queued", "A slot came free", now);
  }

  async heartbeat(jobId: string, leaseToken: string, now: string, leaseMs: number) {
    return this.tx(async (c) => {
      const r = await c.query(
        `update generation_jobs set heartbeat_at = $3::timestamptz,
           lease_expires_at = $3::timestamptz + ($4::int * interval '1 millisecond')
         where id = $1 and lease_token = $2`,
        [jobId, leaseToken, now, leaseMs],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  async update(jobId: string, leaseToken: string, patch: JobPatch, now: string) {
    return this.tx(async (c) => {
      const cur = (await c.query("select * from generation_jobs where id = $1 for update", [jobId])).rows[0];
      if (!cur || cur.lease_token !== leaseToken) throw new LeaseLostError(jobId);
      const job = parseJob(cur);
      const sets: string[] = [];
      const params: unknown[] = [];
      const put = (col: string, value: unknown) => {
        params.push(value);
        sets.push(`${q(col)} = $${params.length}`);
      };
      const nextStatus = patch.status && patch.status !== job.status ? patch.status : null;
      if (nextStatus) {
        assertTransition(job.status, nextStatus);
        put("status", nextStatus);
      }
      for (const [key, col] of Object.entries(PATCH_COLUMNS)) {
        const value = (patch as Record<string, unknown>)[key];
        if (value !== undefined) put(col, value);
      }
      const terminal = isTerminal(nextStatus ?? job.status);
      if (patch.releaseLease || terminal) {
        sets.push("lease_owner = null", "lease_token = null", "lease_expires_at = null");
      }
      // Attempt first, job second: while the job is still active the attempt stays visible to the worker role
      // (RLS follows active jobs), and both writes are one transaction anyway.
      if (nextStatus) {
        await c.query("update generation_attempts set status = $2 where id = $1", [
          job.attemptId,
          attemptStatusForJob(nextStatus),
        ]);
      }
      params.push(jobId);
      const r = await c.query(
        `update generation_jobs set ${sets.length ? sets.join(", ") : "status = status"} where id = $${params.length} returning *`,
        params,
      );
      if (nextStatus) {
        await this.event(c, job, job.status, nextStatus, patch.note ?? "", now);
      } else if (patch.note) {
        await this.event(c, job, job.status, job.status, patch.note, now);
      }
      return parseJob(r.rows[0]);
    });
  }

  async finalizeSuccess(input: FinalizeSuccess) {
    return this.tx(async (c) => {
      const cur = (await c.query("select * from generation_jobs where id = $1 for update", [input.jobId]))
        .rows[0];
      if (!cur || cur.lease_token !== input.leaseToken) throw new LeaseLostError(input.jobId);
      const job = parseJob(cur);
      assertTransition(job.status, "succeeded");

      for (const o of input.outputs) {
        const asset = assetSchema.parse(o.asset);
        // INSERT-only: the worker role has no UPDATE on assets (least privilege), and generated assets are
        // immutable facts. A replay of the same asset id is a no-op.
        const assetRow: Row = { ...flatToRow(asset, COLLECTIONS.assets), project_id: job.projectId };
        const assetCols = Object.keys(assetRow);
        await c.query(
          `insert into assets (${assetCols.map(q).join(", ")}) values (${assetCols.map((_, i) => `$${i + 1}`).join(", ")})
           on conflict (id) do nothing`,
          assetCols.map((k) => assetRow[k]),
        );
        await c.query(
          `insert into generation_outputs (project_id, attempt_id, asset_id, role, position, provenance, created_at)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            job.projectId,
            input.attemptId,
            asset.id,
            o.role,
            o.position,
            JSON.stringify(o.provenance),
            input.now,
          ],
        );
      }
      const primary = input.outputs.find((o) => o.role === "primary") ?? input.outputs[0];
      await c.query(
        `update generation_attempts set status = 'succeeded', output_asset_id = $2, duration_ms = $3, cost_usd = $4
         where id = $1`,
        [
          input.attemptId,
          primary?.asset.id ?? null,
          input.durationMs,
          input.cost.currency === "USD" ? input.cost.amount : null,
        ],
      );
      await c.query(
        `insert into generation_costs (project_id, attempt_id, job_id, provider, model, kind, amount, currency, basis, units, recorded_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict do nothing`,
        [
          job.projectId,
          input.attemptId,
          job.id,
          job.provider,
          job.model,
          input.cost.kind,
          input.cost.amount,
          input.cost.currency,
          input.cost.basis,
          input.cost.units,
          input.now,
        ],
      );
      const r = await c.query(
        `update generation_jobs set status = 'succeeded', completed_at = $2, provider_status = $3, actual_cost = $4,
           lease_owner = null, lease_token = null, lease_expires_at = null where id = $1 returning *`,
        [job.id, input.now, input.providerStatus, input.cost.amount],
      );
      await this.event(c, job, job.status, "succeeded", "Output saved to Prism Storage", input.now);
      return parseJob(r.rows[0]);
    });
  }

  async recordUnknownCost(args: {
    jobId: string;
    attemptId: string;
    projectId: string;
    provider: string;
    model: string;
    currency: string;
    basis: string;
    now: string;
    amount?: number | null;
  }) {
    await this.tx(async (c) => {
      const known = args.amount != null;
      await c.query(
        `insert into generation_costs (id, project_id, attempt_id, job_id, provider, model, kind, amount, currency, basis, recorded_at)
         values ($1, $2, $3, $4, $5, $6, $10, $11, $7, $8, $9) on conflict do nothing`,
        [
          randomUUID(),
          args.projectId,
          args.attemptId,
          args.jobId,
          args.provider,
          args.model,
          args.currency,
          args.basis,
          args.now,
          known ? "actual" : "unknown",
          known ? args.amount : null,
        ],
      );
    });
  }

  async findInputAsset(attemptId: string, assetId: string) {
    return this.tx(async (c) => {
      // RLS (worker role) already limits this to inputs of active attempts; the join makes it explicit.
      const r = await c.query(
        `select s.id, s.object_path, s.bucket, s.storage_provider, s.mime, s.byte_size, s.checksum
         from assets s join generation_attempts t on t.project_id = s.project_id
         where t.id = $1 and s.id = $2 and s.id = any (t.input_asset_ids)`,
        [attemptId, assetId],
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        assetId: String(row.id),
        objectPath: row.object_path ?? null,
        bucket: row.bucket ?? null,
        storageProvider: String(row.storage_provider),
        mime: row.mime ?? null,
        byteSize: row.byte_size == null ? null : Number(row.byte_size),
        checksum: row.checksum ?? null,
      };
    });
  }

  async countProviderActive(provider: string, model: string) {
    return this.tx(async (c) => {
      const r = await c.query(
        `select count(*)::int as n from generation_jobs
         where provider = $1 and model = $2 and status in ('submitting', 'submitted', 'processing')`,
        [provider, model],
      );
      return r.rows[0].n as number;
    });
  }
}

/** row_to_json() yields snake_case keys with ISO strings and numeric-as-string; normalise like flatFromRow. */
function jobFromJson(json: Record<string, unknown>): Record<string, unknown> {
  const row: Row = {};
  for (const [k, v] of Object.entries(json)) row[k] = v;
  const out = flatFromRow(row, JOB);
  for (const key of ["estimatedCost", "actualCost"]) if (out[key] != null) out[key] = Number(out[key]);
  return out;
}
