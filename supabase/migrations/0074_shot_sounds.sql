-- 0074: sound for every shot (docs/sound.md). A Shot's ambience and effects are made on the existing pipeline
-- (attempt -> job -> worker -> provider -> ingest -> outputs, costs), like voices, and laid under the Shot in the
-- Episode Edit beside its clip and its recorded lines.
--
--   * generation_attempts.sound_shot_id: an audio attempt that is ONE Shot's sound. It is a subject of its own, NOT
--     shot_id: a Shot attempt is a picture or the Shot's single approved output (its clip), and a sound must never take
--     that approval. A row still has exactly one subject (or is the project's cover); every existing row keeps its own.
--   * Sound attempts are numbered per Shot (partial unique index beside the per-subject ones).
--   * episode_edit_items.sound_attempt_id / sound_asset_id: the sound pinned under an item, from the start of the item,
--     cut at its end. Both or neither. The attempt is a SUCCEEDED sound of the item's own Shot, and the Asset is an
--     audio output of that attempt (trigger). Like every other edit reference, it is immutable history: a newer sound
--     never rewrites an edit; "Use current" re-pins.
--
-- Additive: no row is rewritten, no policy or grant changes (RLS is project-owner on project_id; the worker role has
-- select on generation_attempts and never reads the subject, and no grant on the edit tables). The app writes the new
-- columns only for sounds, so code that ships before this migration keeps working.

alter table generation_attempts add column if not exists sound_shot_id uuid;

alter table generation_attempts drop constraint if exists generation_attempts_sound_shot_fk;
alter table generation_attempts
  add constraint generation_attempts_sound_shot_fk
    foreign key (sound_shot_id, project_id) references shots (id, project_id) on delete cascade;

alter table generation_attempts drop constraint if exists generation_attempts_one_subject;
alter table generation_attempts
  add constraint generation_attempts_one_subject
    check (
      (not project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id) = 1)
      or (project_cover and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id) = 0)
    );

-- 0072's rule, plus: a Shot's sound is audio
alter table generation_attempts drop constraint if exists generation_attempts_subject_media;
alter table generation_attempts
  add constraint generation_attempts_subject_media
    check (
      shot_id is not null
      or (modality = 'image' and dialogue_line_id is null and sound_shot_id is null)
      or (modality = 'audio' and (character_id is not null or dialogue_line_id is not null or sound_shot_id is not null))
    );

create unique index if not exists attempts_sound_number on generation_attempts (sound_shot_id, attempt_number)
  where sound_shot_id is not null;

-- an edit item's sound names (attempt, its Shot, project): the key it is checked against
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'generation_attempts_id_sound_shot_project_key') then
    alter table generation_attempts
      add constraint generation_attempts_id_sound_shot_project_key unique (id, sound_shot_id, project_id);
  end if;
end $$;

-- the 0072 guard, plus sound_shot_id (everything else is identical)
create or replace function guard_attempt_history() returns trigger
language plpgsql as $$
begin
  if new.project_id is distinct from old.project_id
     or new.shot_id is distinct from old.shot_id
     or new.character_id is distinct from old.character_id
     or new.location_id is distinct from old.location_id
     or new.dialogue_line_id is distinct from old.dialogue_line_id
     or new.sound_shot_id is distinct from old.sound_shot_id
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

-- ───────────────────────── the sound under an edit item ─────────────────────────

alter table episode_edit_items add column if not exists sound_attempt_id uuid;
alter table episode_edit_items add column if not exists sound_asset_id uuid;

alter table episode_edit_items drop constraint if exists episode_edit_items_sound_pair;
alter table episode_edit_items
  add constraint episode_edit_items_sound_pair
    check ((sound_attempt_id is null) = (sound_asset_id is null));

-- the sound is of THIS item's Shot (and Project); NO ACTION, deferred, like the clip's key
alter table episode_edit_items drop constraint if exists episode_edit_items_sound_attempt_fk;
alter table episode_edit_items
  add constraint episode_edit_items_sound_attempt_fk
    foreign key (sound_attempt_id, shot_id, project_id)
      references generation_attempts (id, sound_shot_id, project_id) deferrable initially deferred;
alter table episode_edit_items drop constraint if exists episode_edit_items_sound_asset_fk;
alter table episode_edit_items
  add constraint episode_edit_items_sound_asset_fk
    foreign key (sound_asset_id, project_id) references assets (id, project_id) deferrable initially deferred;

create index if not exists episode_edit_items_sound_attempt_idx on episode_edit_items (sound_attempt_id);
create index if not exists episode_edit_items_sound_asset_idx on episode_edit_items (sound_asset_id);

create or replace function check_episode_edit_item_sound() returns trigger
language plpgsql as $$
declare
  att generation_attempts%rowtype;
  a   assets%rowtype;
begin
  if new.sound_attempt_id is null then
    return new;
  end if;
  select * into att from generation_attempts where id = new.sound_attempt_id and project_id = new.project_id;
  if not found or att.sound_shot_id is distinct from new.shot_id then
    raise exception 'the sound is not one made for this shot';
  end if;
  if att.status <> 'succeeded' then
    raise exception 'only a finished sound can be placed';
  end if;
  select * into a from assets where id = new.sound_asset_id and project_id = new.project_id;
  if not found or a.type <> 'audio' then
    raise exception 'the sound must be an audio file of this project';
  end if;
  if not exists (
    select 1 from generation_outputs o
     where o.attempt_id = att.id and o.asset_id = a.id and o.role in ('primary', 'variant')
  ) then
    raise exception 'the sound must be what that attempt made';
  end if;
  return new;
end;
$$;

drop trigger if exists episode_edit_items_sound_check on episode_edit_items;
create trigger episode_edit_items_sound_check
  before insert or update of sound_attempt_id, sound_asset_id, shot_id
  on episode_edit_items
  for each row execute function check_episode_edit_item_sound();
