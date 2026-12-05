-- 0081: picture checks before filming (docs/picture-checks.md).
--
--   * picture_checks: one row per check of one Shot picture. The creator's side freezes what the check needs when it
--     is asked for: the picture, the reference images to compare it with (the characters' main pictures and the
--     place's), and a short brief (the series style, who should be in the frame and in which outfit, who is speaking).
--     The generation worker claims a queued check, shows the pictures to a vision model, and writes back what it saw
--     (`result`) and a verdict. A check ADVISES: it never changes, approves or rejects a picture.
--   * picture_check_settings: per project, whether new Shot pictures are checked automatically.
--
-- Owner-only, like every creative table. The worker role (prism_generation_worker) may read checks (Postgres checks an
-- updated row against the SELECT policy too, so a check it finishes must stay readable to it), write the execution
-- columns of a queued or running check only, and read the assets a queued or running check names (to send them to the
-- model). It gets no other new privilege. Nothing existing changes; the app reads both tables defensively, so code
-- shipped before this migration only loses the checks.

create table if not exists picture_checks (
  id                   uuid primary key default gen_random_uuid(),
  project_id           uuid not null references projects (id) on delete cascade,
  user_id              uuid not null references auth.users (id) on delete cascade,
  shot_id              uuid not null references shots (id) on delete cascade,
  frame_asset_id       uuid not null references assets (id) on delete cascade,
  reference_asset_ids  uuid[] not null default '{}' check (cardinality(reference_asset_ids) <= 8),
  brief                jsonb not null check (octet_length(brief::text) <= 20000),
  status               text not null default 'queued'
                         check (status in ('queued', 'running', 'done', 'failed', 'stopped')),
  -- the most this check may cost (provider cost, USD), worked out before it was asked for; the worker refuses more
  estimate_usd         numeric(10, 6) not null check (estimate_usd >= 0 and estimate_usd <= 1),
  created_at           timestamptz not null default now(),
  started_at           timestamptz,
  lease_until          timestamptz,
  finished_at          timestamptz,
  verdict              text check (verdict is null or verdict in ('looks_right', 'needs_a_look')),
  result               jsonb check (result is null or octet_length(result::text) <= 20000),
  model                text check (model is null or char_length(model) <= 100),
  cost_usd             numeric(10, 6) check (cost_usd is null or cost_usd >= 0),
  error                text check (error is null or char_length(error) <= 500)
);
create index if not exists picture_checks_due_idx on picture_checks (created_at) where status in ('queued', 'running');
create index if not exists picture_checks_shot_idx on picture_checks (project_id, shot_id, created_at desc);

alter table picture_checks enable row level security;
create policy picture_checks_owner on picture_checks for all to authenticated
  using (user_id = auth.uid() and is_project_owner(project_id))
  with check (user_id = auth.uid() and is_project_owner(project_id));
grant select, insert, update, delete on picture_checks to authenticated;

create table if not exists picture_check_settings (
  project_id  uuid primary key references projects (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  auto        boolean not null default false,
  updated_at  timestamptz not null default now()
);
alter table picture_check_settings enable row level security;
create policy picture_check_settings_owner on picture_check_settings for all to authenticated
  using (user_id = auth.uid() and is_project_owner(project_id))
  with check (user_id = auth.uid() and is_project_owner(project_id));
grant select, insert, update, delete on picture_check_settings to authenticated;

-- ── the generation worker: claim and run checks, read only the images a running check names ──
grant select on picture_checks to prism_generation_worker;
grant update (status, started_at, lease_until, finished_at, verdict, result, model, cost_usd, error)
  on picture_checks to prism_generation_worker;
create policy picture_checks_worker_select on picture_checks for select to prism_generation_worker
  using (true);
-- a finished check is history: the worker can no longer touch it
create policy picture_checks_worker_update on picture_checks for update to prism_generation_worker
  using (status in ('queued', 'running'))
  with check (true);

create policy assets_worker_select_check_inputs on assets for select to prism_generation_worker
  using (exists (
    select 1 from picture_checks c
    where c.project_id = assets.project_id
      and c.status in ('queued', 'running')
      and (assets.id = c.frame_asset_id or assets.id = any (c.reference_asset_ids))
  ));
