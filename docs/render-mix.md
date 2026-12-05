# The mix

Before this, the episode render put every sound at a fixed level: effects ×0.35, backgrounds ×0.25, music ×0.2,
lines at full. Nothing lowered the music while someone spoke, and nothing evened out the loudness. Episode 1
measured −22 LUFS integrated with a loudness range of 12.5 LU and 15 jumps of more than 18 dB. Now
(`src/domain/edit/mix.ts`):

## Dialogue first, everything else ducks

The recorded lines (and a clip's own sound) are never changed. While a line plays:

| Sound | Steps down to | About |
| --- | --- | --- |
| Music | ×0.3 | −10 dB |
| Background | ×0.5 | −6 dB |
| Shot effects | ×0.7 | −3 dB |

The dip starts 200 ms before a line, holds through it, and recovers over 600 ms after it. Lines less than 800 ms
apart count as one stretch of speech, so the music doesn't bob up between them.

The dips are **worked out from the plan**, not by listening to the mix: the render knows exactly when every line
plays (`speechStretches`, `duckRamps`). So a dip is the same in every piece that carries part of it, and runs
smoothly across cuts. Each music, background or effect fragment carries its ramps (`AudioSource.duck`), and the
renderer applies them as one `volume=…:eval=frame` expression (`duckExpression`). The edit page's preview player
applies the same gain (`duckGainAt`), so what you hear while editing matches the render.

## One loudness for the episode

At assembly the joined sound is measured once (`loudnorm`, EBU R128, first pass). Then it is set in the encode to
**−16 LUFS integrated, −1.5 dBTP peak, 11 LU range**, linearly where possible (second pass), so every episode plays
at the same level. Silence is left as it is.

## The picture and the sound are cached apart

A piece's picture is cached under `cacheKey`, which no longer includes its sound, and its sound under `soundKey`
(audio profile + `MIX_VERSION` + its sounds). Changing only the sound (the mix, an effect, the music) renders only
the sound again; every picture is reused. A cache entry holds one file, in `render_segment_cache.video_path`: an
`.mp4` for a picture, a `.wav` for a sound. No migration.

**One-time cost:** picture keys changed (they no longer include the sound), so the first render after this change
renders every picture once more. After that, sound changes are quick.

## Tests

`src/render/__tests__/mix.test.ts` uses the real ffmpeg: music under a line drops by the duck depth and comes back
after it, and a quiet+loud episode comes out within 1.5 LU of −16 LUFS. `plan.test.ts` checks that a dip sits at the
same absolute times in every piece, that lines are never ducked, and that a sound-only change keeps every picture key.
The controller test checks the preview player ducks too.
