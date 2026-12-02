-- 0073: a voice for an extra (docs/voices.md). A part named for what someone is ("Student", "Teammate") is spoken by
-- different people in different scenes, so such a part has one voice PER SCENE: voice_profiles.scene_id says which
-- scene's speaker a voice is. A voice with no scene is the Character's own, as before.
--
-- voice_profiles.source_attempt_id: the newest voice attempt of that speaker this voice already accounts for (the
-- attempt that made it, or the one in place when the creator gave the speaker another speaker's voice), so a page read
-- never puts back a voice the creator changed. No foreign key: it is a marker, and the attempt may be deleted.
--
-- Additive: two nullable columns, no row rewritten, no policy or grant change (RLS on voice_profiles is project-owner on
-- project_id, unchanged). Apply it BEFORE the code that uses it is deployed: that code writes source_attempt_id on
-- every voice it puts to use.

alter table voice_profiles add column if not exists scene_id uuid references scenes (id) on delete cascade;

alter table voice_profiles add column if not exists source_attempt_id uuid;

create index if not exists voice_profiles_scene_idx on voice_profiles (scene_id) where scene_id is not null;
