-- 0075: music for each scene (docs/music.md). A scene's music (an instrumental underscore from a mood) is made on the
-- existing pipeline (attempt -> job -> worker -> provider -> ingest -> outputs, costs), like voices and sound, and laid
-- under the scene in the Episode Edit, below the lines and each shot's sound.
--
--   * generation_attempts.music_scene_id: an audio attempt that is music made FOR one scene. Its own subject: exactly
--     one subject per attempt (or the project's cover) still holds; every existing row keeps its own.
--   * scenes.music_attempt_id / music_silent: the scene's choice. Silent by default. A scene plays its own newest
--     finished music unless it names one (any finished music of the project: "same music as scene N"), or is silent.
--   * episode_edits.music: the music pinned under each scene in the edit, as a list of {sceneId, attemptId, assetId}
--     (immutable history like every other edit reference: newer music never rewrites an edit; "Use current" re-pins).
--     The trigger checks every entry: a scene of the edit's Episode, a finished music attempt of the project, an
--     audio output of that attempt.
--
-- Additive: no row is rewritten, no policy or grant changes (RLS is project-owner on project_id; the worker role reads
-- generation_attempts and never the subject, and has no grant on scenes or the edit tables). The app writes the new
-- columns only for music, so code that ships before this migration keeps working.

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'scenes_id_project_key') then
    alter table scenes add constraint scenes_id_project_key unique (id, project_id);
  end if;
end $$;

alter table generation_attempts add column if not exists music_scene_id uuid;

alter table generation_attempts drop constraint if exists generation_attempts_music_scene_fk;
alter table generation_attempts
  add constraint generation_attempts_music_scene_fk
    foreign key (music_scene_id, project_id) references scenes (id, project_id) on delete cascade;

alter table generation_attempts drop constraint if exists generation_attempts_one_subject;
alter table generation_attempts
  add constraint generation_attempts_one_subject
    check (
      (not project_cover
        and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id, music_scene_id) = 1)
      or (project_cover
        and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id, music_scene_id) = 0)
    );

-- 0074's rule, plus: a scene's music is audio
alter table generation_attempts drop constraint if exists generation_attempts_subject_media;
alter table generation_attempts
  add constraint generation_attempts_subject_media
    check (
      shot_id is not null
      or (modality = 'image' and dialogue_line_id is null and sound_shot_id is null and music_scene_id is null)
      or (modality = 'audio' and (character_id is not null or dialogue_line_id is not null
                                  or sound_shot_id is not null or music_scene_id is not null))
    );

create unique index if not exists attempts_music_number on generation_attempts (music_scene_id, attempt_number)
  where music_scene_id is not null;

-- the 0074 guard, plus music_scene_id (everything else is identical)
create or replace function guard_attempt_history() returns trigger
language plpgsql as $$
begin
  if new.project_id is distinct from old.project_id
     or new.shot_id is distinct from old.shot_id
     or new.character_id is distinct from old.character_id
     or new.location_id is distinct from old.location_id
     or new.dialogue_line_id is distinct from old.dialogue_line_id
     or new.sound_shot_id is distinct from old.sound_shot_id
     or new.music_scene_id is distinct from old.music_scene_id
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

-- ───────────────────────── a scene's choice ─────────────────────────

alter table scenes add column if not exists music_attempt_id uuid;
alter table scenes add column if not exists music_silent boolean not null default false;

-- any music of the SAME project; deleting that music (with its scene) clears the choice
alter table scenes drop constraint if exists scenes_music_attempt_fk;
alter table scenes
  add constraint scenes_music_attempt_fk
    foreign key (music_attempt_id) references generation_attempts (id) on delete set null;

create or replace function check_scene_music() returns trigger
language plpgsql as $$
declare
  att generation_attempts%rowtype;
begin
  if new.music_attempt_id is null then
    return new;
  end if;
  select * into att from generation_attempts where id = new.music_attempt_id;
  if not found or att.project_id is distinct from new.project_id or att.music_scene_id is null then
    raise exception 'a scene''s music must be music made in this project';
  end if;
  if att.status <> 'succeeded' then
    raise exception 'only finished music can be chosen';
  end if;
  return new;
end;
$$;

drop trigger if exists scenes_music_check on scenes;
create trigger scenes_music_check
  before insert or update of music_attempt_id, project_id
  on scenes
  for each row execute function check_scene_music();

-- ───────────────────────── the music under an edit ─────────────────────────

alter table episode_edits add column if not exists music jsonb not null default '[]'::jsonb;

alter table episode_edits drop constraint if exists episode_edits_music_shape;
alter table episode_edits
  add constraint episode_edits_music_shape check (jsonb_typeof(music) = 'array');

create or replace function check_episode_edit_music() returns trigger
language plpgsql as $$
declare
  entry jsonb;
  att   generation_attempts%rowtype;
  a     assets%rowtype;
  seen  text[] := '{}';
begin
  for entry in select * from jsonb_array_elements(new.music) loop
    if jsonb_typeof(entry -> 'sceneId') <> 'string' or jsonb_typeof(entry -> 'attemptId') <> 'string'
       or jsonb_typeof(entry -> 'assetId') <> 'string' then
      raise exception 'each music entry names a scene, an attempt and its audio file';
    end if;
    if (entry ->> 'sceneId') = any (seen) then
      raise exception 'a scene has at most one music';
    end if;
    seen := seen || (entry ->> 'sceneId');
    if not exists (
      select 1 from scenes s
       where s.id = (entry ->> 'sceneId')::uuid and s.project_id = new.project_id and s.episode_id = new.episode_id
    ) then
      raise exception 'the music must be under a scene of this episode';
    end if;
    select * into att from generation_attempts
     where id = (entry ->> 'attemptId')::uuid and project_id = new.project_id;
    if not found or att.music_scene_id is null or att.status <> 'succeeded' then
      raise exception 'only finished music of this project can be placed';
    end if;
    select * into a from assets where id = (entry ->> 'assetId')::uuid and project_id = new.project_id;
    if not found or a.type <> 'audio' or not exists (
      select 1 from generation_outputs o
       where o.attempt_id = att.id and o.asset_id = a.id and o.role in ('primary', 'variant')
    ) then
      raise exception 'the music must be the audio that attempt made';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists episode_edits_music_check on episode_edits;
create trigger episode_edits_music_check
  before insert or update of music, episode_id, project_id
  on episode_edits
  for each row execute function check_episode_edit_music();
