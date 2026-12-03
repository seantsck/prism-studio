-- 0076: one background for each scene, and one music style for each episode (docs/sound.md, docs/music.md).
--
--   * generation_attempts.ambience_scene_id: an audio attempt that is a scene's BACKGROUND (its room tone, crowd,
--     weather), made once as a smoothly looping sound and laid under the whole scene in the Episode Edit, so the
--     background no longer changes at every cut. Its own subject: exactly one subject per attempt (or the project's
--     cover) still holds. A scene plays its own newest finished background.
--   * episode_edits.ambience: the background pinned under each scene in the edit, as a list of
--     {sceneId, attemptId, assetId}, checked like episode_edits.music (0075).
--   * episodes.music_style: one line of style (instruments, feel) added to every piece of music composed for the
--     episode, so pieces made separately sound like one score. Empty by default.
--
-- Additive: no row is rewritten, no policy or grant changes (RLS is project-owner on project_id; the worker role reads
-- generation_attempts and never the subject, and has no grant on scenes, episodes or the edit tables). The app writes
-- the new columns only for backgrounds and the style, so code that ships before this migration keeps working.

alter table generation_attempts add column if not exists ambience_scene_id uuid;

alter table generation_attempts drop constraint if exists generation_attempts_ambience_scene_fk;
alter table generation_attempts
  add constraint generation_attempts_ambience_scene_fk
    foreign key (ambience_scene_id, project_id) references scenes (id, project_id) on delete cascade;

alter table generation_attempts drop constraint if exists generation_attempts_one_subject;
alter table generation_attempts
  add constraint generation_attempts_one_subject
    check (
      (not project_cover
        and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id, music_scene_id, ambience_scene_id) = 1)
      or (project_cover
        and num_nonnulls(shot_id, character_id, location_id, dialogue_line_id, sound_shot_id, music_scene_id, ambience_scene_id) = 0)
    );

-- 0075's rule, plus: a scene's background is audio
alter table generation_attempts drop constraint if exists generation_attempts_subject_media;
alter table generation_attempts
  add constraint generation_attempts_subject_media
    check (
      shot_id is not null
      or (modality = 'image' and dialogue_line_id is null and sound_shot_id is null and music_scene_id is null
          and ambience_scene_id is null)
      or (modality = 'audio' and (character_id is not null or dialogue_line_id is not null
                                  or sound_shot_id is not null or music_scene_id is not null
                                  or ambience_scene_id is not null))
    );

create unique index if not exists attempts_ambience_number on generation_attempts (ambience_scene_id, attempt_number)
  where ambience_scene_id is not null;

-- the 0075 guard, plus ambience_scene_id (everything else is identical)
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
     or new.ambience_scene_id is distinct from old.ambience_scene_id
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

-- ───────────────────────── the episode's music style ─────────────────────────

alter table episodes add column if not exists music_style text not null default '';

alter table episodes drop constraint if exists episodes_music_style_length;
alter table episodes add constraint episodes_music_style_length check (char_length(music_style) <= 300);

-- ───────────────────────── the background under an edit ─────────────────────────

alter table episode_edits add column if not exists ambience jsonb not null default '[]'::jsonb;

alter table episode_edits drop constraint if exists episode_edits_ambience_shape;
alter table episode_edits
  add constraint episode_edits_ambience_shape check (jsonb_typeof(ambience) = 'array');

create or replace function check_episode_edit_ambience() returns trigger
language plpgsql as $$
declare
  entry jsonb;
  att   generation_attempts%rowtype;
  a     assets%rowtype;
  seen  text[] := '{}';
begin
  for entry in select * from jsonb_array_elements(new.ambience) loop
    if jsonb_typeof(entry -> 'sceneId') <> 'string' or jsonb_typeof(entry -> 'attemptId') <> 'string'
       or jsonb_typeof(entry -> 'assetId') <> 'string' then
      raise exception 'each background entry names a scene, an attempt and its audio file';
    end if;
    if (entry ->> 'sceneId') = any (seen) then
      raise exception 'a scene has at most one background';
    end if;
    seen := seen || (entry ->> 'sceneId');
    if not exists (
      select 1 from scenes s
       where s.id = (entry ->> 'sceneId')::uuid and s.project_id = new.project_id and s.episode_id = new.episode_id
    ) then
      raise exception 'the background must be under a scene of this episode';
    end if;
    select * into att from generation_attempts
     where id = (entry ->> 'attemptId')::uuid and project_id = new.project_id;
    if not found or att.ambience_scene_id is null or att.status <> 'succeeded' then
      raise exception 'only a finished background of this project can be placed';
    end if;
    select * into a from assets where id = (entry ->> 'assetId')::uuid and project_id = new.project_id;
    if not found or a.type <> 'audio' or not exists (
      select 1 from generation_outputs o
       where o.attempt_id = att.id and o.asset_id = a.id and o.role in ('primary', 'variant')
    ) then
      raise exception 'the background must be the audio that attempt made';
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists episode_edits_ambience_check on episode_edits;
create trigger episode_edits_ambience_check
  before insert or update of ambience, episode_id, project_id
  on episode_edits
  for each row execute function check_episode_edit_ambience();
