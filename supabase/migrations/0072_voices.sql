-- 0072: voices (docs/voices.md). Speech is made on the existing pipeline (attempt -> job -> worker -> provider ->
-- ingest -> outputs, costs), like covers and Character images.
--
--   * generation_attempts.dialogue_line_id: an attempt that speaks ONE dialogue line. A row still has exactly one
--     subject (or is the project's cover); every existing row keeps its subject.
--   * A voice attempt is AUDIO: a dialogue line's speech, or a Character's sample voices (design / keep). Images keep
--     every subject they had. Shot attempts are unchanged.
--   * Line attempts are numbered per line (partial unique index beside the per-subject ones).
--   * dialogue_line_id is immutable like the rest of the attempt's creative request (the append-only history guard).
--
-- Additive: no row is rewritten, no policy or grant changes (RLS is project-owner on project_id; the worker role has
-- select on the whole table and never reads the subject). The app writes dialogue_line_id only on a line's speech,
-- so code that ships before this migration keeps working.

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dialogue_lines_id_project_key') then
    alter table dialogue_lines add constraint dialogue_lines_id_project_key unique (id, project_id);
  end if;
end $$;

alter table generation_attempts add column if not exists dialogue_line_id uuid;

alter table generation_attempts drop constraint if exists generation_attempts_dialogue_line_fk;
alter table generation_attempts
  add constraint generation_attempts_dialogue_line_fk
    foreign key (dialogue_line_id, project_id) references dialogue_lines (id, project_id) on delete cascade;

alter table generation_attempts drop constraint if exists generation_attempts_one_subject;
alter table generation_attempts
  add constraint generation_attempts_one_subject
    check (
      (not project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id) = 1)
      or (project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id) = 0)
    );

-- 0051 said every attempt without a Shot is an image; a voice is audio (a line's speech, or a Character's voice)
alter table generation_attempts drop constraint if exists generation_attempts_subject_is_image;
alter table generation_attempts drop constraint if exists generation_attempts_subject_media;
alter table generation_attempts
  add constraint generation_attempts_subject_media
    check (
      shot_id is not null
      or (modality = 'image' and dialogue_line_id is null)
      or (modality = 'audio' and (character_id is not null or dialogue_line_id is not null))
    );

create unique index if not exists attempts_line_number on generation_attempts (dialogue_line_id, attempt_number)
  where dialogue_line_id is not null;

-- the 0069 guard, plus dialogue_line_id (everything else is identical)
create or replace function guard_attempt_history() returns trigger
language plpgsql as $$
begin
  if new.project_id is distinct from old.project_id
     or new.shot_id is distinct from old.shot_id
     or new.character_id is distinct from old.character_id
     or new.location_id is distinct from old.location_id
     or new.dialogue_line_id is distinct from old.dialogue_line_id
     or new.project_cover is distinct from old.project_cover
     or new.attempt_number is distinct from old.attempt_number
     or new.provider is distinct from old.provider
     or new.model is distinct from old.model
     or new.modality is distinct from old.modality
     or new.request_modality is distinct from old.request_modality
     or new.prompt is distinct from old.prompt
     or new.negative_prompt is distinct from old.negative_prompt
     or new.package_snapshot is distinct from old.package_snapshot
     or new.package_fingerprint is distinct from old.package_fingerprint
     or new.prompt_plan is distinct from old.prompt_plan
     or new.request is distinct from old.request
     or new.compatibility is distinct from old.compatibility
     or new.acknowledged_ignored is distinct from old.acknowledged_ignored
     or new.adaptation_plan is distinct from old.adaptation_plan
     or new.model_settings is distinct from old.model_settings
     or new.input_asset_ids is distinct from old.input_asset_ids then
    raise exception 'generation attempt % is append-only; only execution and review fields may change', old.id;
  end if;
  return new;
end;
$$;
