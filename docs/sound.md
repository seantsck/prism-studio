# Sound: a background for each scene, effects for every shot

After Film, **7 · Sound & music** makes sound in two layers so nothing jumps at a cut (#225):

- **A background for each scene**: the room, crowd or weather, made ONCE per scene as a smoothly looping piece and
  repeated under every shot of the scene without a break.
- **Effects for every shot**: what happens in the shot (footsteps, the ball, a door), exactly as long as its clip,
  with no background of its own.

The episode edit, its player and its final render lay both under the clips, below the recorded lines.

## A background for each scene (migration 0076)

- **The words**: the ambience notes of the scene's shots (in order, each once, at most three), else "Natural
  background sound of <place>, <time of day>"; always "A steady, continuous background that loops smoothly. No speech,
  no voices, no music, no sudden sounds." Edited per scene before making it.
- **The length**: the scene's length, at most 30 s (one request; at least 3 s). ElevenLabs is asked for a loop
  (`loop: true`, documented on `POST /v1/sound-generation`), so a longer scene repeats it end to end without a seam.
  Same engine, key permission (**Sound Effects**) and price as a shot's sound ($0.12 per minute, ×3 shown): a 30 s
  background is about $0.06 at cost.
- **A scene plays its newest finished background.** "Make again" makes another; nothing is deleted.
- **Where it lives**: `generation_attempts.ambience_scene_id` (its own subject, like music's `music_scene_id`);
  `episode_edits.ambience`, `[{sceneId, attemptId, assetId, durationMs}]`, at most one per scene, checked by a trigger
  like `episode_edits.music` (a scene of the edit's episode, a finished background of the project, its audio output).
  `durationMs` is the piece's length, so the edit knows how to repeat it.
- **In the edit**: a new edit starts with each scene's background; "Put each scene's background under it" pins the
  current ones (one revision), and "Use current Shot Clips and frames" does it too. Under each run of a scene's items
  the piece is laid end to end (copies of the same file), the last copy cut at the run's end with a 0.4 s fade-out.
  Volume 0.25 (about −12 dB). The manifest lists each copy (`audio.background`, only when present); the render mixes
  them like music. The player plays the copies one after another (a browser may leave a tiny gap between copies; the
  render does not).

## Effects for every shot

## What is made

- **The words**: the shot's own effects notes (`audio.foley`); else "Sounds of the action: <first beat>" (else
  "Small natural sounds of movement."). Always "Only these sounds: no background ambience, no speech, no voices, no
  music": the background is the scene's, the lines are the recorded takes, and music is the episode's own. The
  creator edits the words per shot before making it. (Before #225 the words also asked for the place's ambience; a
  sound made then still has it, and "Make again" replaces it.)
- **The length**: the shot's clip length, to a tenth of a second, 0.5–30 s (ElevenLabs' limits). A shot with no clip
  waits; a clip longer than 30 s gets a 30 s sound, said on the page.
- **The engine**: ElevenLabs sound effects (`POST /v1/sound-generation`, `prompt_influence` 0.5), through the same
  ElevenLabs model and key as voices. The key needs the **Sound Effects** permission. Priced at **$0.12 per minute of
  sound** (ElevenLabs' API price list, read 2026-12-03; `PRISM_STUDIO_ELEVENLABS_SOUND_USD_PER_MIN` overrides), about
  $0.008 for a 4-second shot, shown ×3 like every other price.
- **One price, one confirmation** for the shots asked for; each sound is an attempt on the existing queue; what does
  not fit the project's slots waits in the page and is sent again at the price confirmed.
- **A shot's sound is its newest finished one.** "Make again" (new words, or a changed clip length) makes another; the
  newer one replaces it. Nothing is deleted.

## Where it lives (migration 0074)

- `generation_attempts.sound_shot_id`: a sound is an audio attempt whose subject is the shot's SOUND, never
  `shot_id`. A shot attempt is a picture or the shot's single approved output (its clip): a sound never takes that
  approval and never appears among the shot's pictures or clips. Exactly one subject per attempt still holds.
- `episode_edit_items.sound_attempt_id` / `sound_asset_id`: the exact sound under an item, from the item's start, cut
  at its end. Both or neither; the trigger checks it is a finished sound of the item's own shot and that the file is an
  audio output of that attempt. Like every other edit reference it is immutable history: a newer sound never rewrites
  an edit.

## In the edit (Edit & render)

- A new edit starts with each shot's current sound under it.
- "Put each shot's sound under its clip (N)" pins the current sounds (one revision); "Use current Shot Clips and
  frames" does it too. "Remove the sound from this item" is explicit silence for one item (the sound is kept).
- Saved revisions keep the sounds; an edit with no sound fingerprints exactly as before sound existed.
- The player plays a sound at volume 0.35 (about −9 dB) and shows no caption for it; the manifest lists it
  (`audio.sound`, only when present); the final render mixes it at the same 0.35, summed with the lines and the clip
  audio, then the −1 dBFS limiter.

## Not included

- Music is its own layer (docs/music.md).
- A sound is made for the whole shot; no per-moment effects (a door slam at 1.2 s) beyond what the words ask for.
- Before migration 0074 is applied, the Sound page says it needs the database update, and every other page works
  as before (an edit simply has no sound).
