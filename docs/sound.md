# Sound for every shot

After Film, **7 · Sound** gives each filmed shot its own ambience and sound effects, exactly as long as its clip. The
episode edit, its player and its final render lay them under the clips, below the recorded lines.

## What is made

- **The words**: the shot's own sound notes (`audio.ambience`, `audio.foley`); else "Natural ambient sound of <place>,
  <time of day>" and "Sounds of the action: <first beat>". Always "No speech, no voices, no music": the lines are the
  recorded takes, and music is the episode's own. The creator edits the words per shot before making it.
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

- No music bed yet (next).
- A sound is made for the whole shot; no per-moment effects (a door slam at 1.2 s) beyond what the words ask for.
- Before migration 0074 is applied, the Sound page says it needs the database update, and every other page works
  as before (an edit simply has no sound).
