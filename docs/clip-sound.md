# Sound from the clip

A shot's effects used to be written from its plan ("Sounds of the action: …") and made by ElevenLabs without anyone
seeing the clip. So a bounce or a door landed wherever the engine guessed. Now the Sound page offers two ways:

- **From each clip** (default when Runway is set up): Runway's video-to-audio (`POST /v1/video_to_audio`, model
  `mirelo_sfx_2_0`) watches the Shot's finished clip and makes its effects on the action. The words only steer the
  kind of sound. It asks for one variant, WAV, without speech (`preserveSpeech: false`, negative "speech, voices,
  dialogue, music"). **2 credits a second, rounded up: $0.02/s at cost** (Runway's price table, read 2026-12-05),
  about 10× the words engine.
- **From the words** (ElevenLabs, as before): cheaper; the timing is the engine's guess.

Either way the result is the Shot's sound, used exactly as before: under the lines and ducked by the mix
(docs/render-mix.md). A sound made the other way than the one chosen counts as not made yet, so switching the engine
offers those shots again.

## How

- `src/generation/providers/runway/clip-sound.ts`: the model, its validation (a shot's sound, with a clip, 1–60 s),
  its price, and the request body.
- The Runway adapter lists it beside its video and image models. It calls the endpoint through the SDK's generic
  `post` (the pinned SDK 4.22 has no typed resource for it), sends the clip by a short-lived storage link, and ingests
  the returned audio like any other output.
- `prepareSound` takes `fromClip: { assetId }`: the attempt names Runway's model, and the clip is its one input asset,
  so the worker may read it and nothing else. The Sound page sends `engine=clip|words`.

**Not proven yet:** a real Runway call. The owner approved one paid test. Needs a generation-worker redeploy (the
adapter runs on the worker).
