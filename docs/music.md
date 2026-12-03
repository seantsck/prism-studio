# Music for each scene

On **7 · Sound & music**, below the shots' sounds, every scene of the episode can have music. A scene is **silent
until music is chosen for it**: compose its own, share another scene's, or leave it silent. The episode edit, its
player and its final render lay it under the scene, below the lines and the shots' sounds.

## What is made

- **The words**: "Instrumental anime underscore for this scene: <summary>. The mood moves from <entering> to
  <leaving>. Subtle and low, made to sit under dialogue. No vocals." The creator edits them per scene.
- **Always instrumental** (`force_instrumental: true`), so it never sings over the lines.
- **The length**: the scene's length: each shot's clip when filmed, else its set length, else 4 s; rounded up to a
  whole second, 3 s to 5 min (ElevenLabs allows 10 min; 5 keeps one call inside the worker's time). A scene not yet
  fully filmed is said to possibly change length.
- **The engine**: ElevenLabs music (`POST /v1/music`), through the same ElevenLabs model and key as voices and sound.
  The key needs the **Music** permission. Priced at **$0.15 per minute** (ElevenLabs' API price list, read 2026-12-03;
  `PRISM_STUDIO_ELEVENLABS_MUSIC_USD_PER_MIN` overrides), shown ×3 like every other price, confirmed before it is made
  (in the page when the browser's dialogs are off).
- **A scene's choice** (free): None; Its own (its newest finished music; composing music for a scene makes it play its
  own); Same as scene N (any finished music of the project). Stored on the scene (`music_attempt_id`, `music_silent`).

## Where it lives (migration 0075)

- `generation_attempts.music_scene_id`: music is an audio attempt whose subject is the scene it was made for (its own
  subject; never a voice, a sound or a shot attempt).
- `scenes.music_attempt_id` / `music_silent`: the choice (trigger: a finished music attempt of the same project).
- `episode_edits.music`: the music pinned under each scene of the edit, `[{sceneId, attemptId, assetId}]`, at most one
  per scene (trigger: a scene of the edit's episode, a finished music attempt of the project, its audio output).
  Immutable history: newer music never rewrites an edit.

## In the edit (Edit & render)

- A new edit starts with each scene's current music. "Put each scene's music under it" pins the current choices (one
  revision; also takes music away from scenes set to None); "Use current Shot Clips and frames" does it too.
- The music plays from the start of each **run** of the scene's items (an intercut scene starts its music again in
  each run), cut at the run's end with a fade-out over the last second (half the run when shorter). A piece shorter
  than its run simply ends.
- Volume 0.2 (about −14 dB), below the shots' sounds (0.35) and the lines. Saved revisions keep it; an edit with no
  music fingerprints exactly as before. The manifest lists it (`audio.music`, only when present); the render mixes it
  with the fade computed per piece, so a run split across pieces fades smoothly.

## Not included

- No crossfades between scenes, no ducking under each line (the level is fixed below the lines), no loops.
