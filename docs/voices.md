# Voices for every line (ElevenLabs)

Owner decision 2026-12-02: AI-generated voices for episode 1, made with ElevenLabs (OpenAI's speech models shut down
on 2027-01-06). This note is the design; the code follows it.

## What the creator sees

A box "Voices for every line" on an episode's Shots tab, beside "Pictures for every shot":

1. **A voice for each speaker.** Every character with a line in the episode is listed with a description of how they
   sound (prefilled from the character; editable). "Design voices" asks ElevenLabs for three samples of that
   description, read in the character's own lines. The creator plays them and presses "Use this voice" on one: that
   saves it in the ElevenLabs account and plays a sample in it. A speaker can be designed again at any time.
   **Use my own voice** instead copies the voice from a recording the creator uploads (one to two minutes of clear
   speech, MP3 or M4A up to 4 MB), only with their word that the voice is theirs or that they may use it
   (ElevenLabs Instant Voice Cloning, `POST /v1/voices/add`, part of the plan). The recording is kept in the project
   as `reference_audio` and is the voice's sample. A new description starts with how the person looks (their
   character sheet's age and gender), since that is what a voice engine needs most.
2. **Record every line.** One button: "Record N lines · price", one confirmation. Lines whose speaker has a voice and
   that have no chosen take are recorded, a few at a time, in the open page (the same queue as the pictures).
3. **Each recording becomes the line's chosen take** (a `generated_voice` take). "Record again" on a line makes a new
   take and chooses it. A voice does not mark a shot's picture out of date (#212). Shot lengths are not changed here:
   the episode's shots are in manual timing with no length yet, and switching them to timing from the voices changes
   the timing part a picture is checked against, so that belongs to the filming step.

## How it is built

- **Provider `elevenlabs`** (`src/generation/providers/elevenlabs/`), worker only. Key:
  `PRISM_STUDIO_PROVIDER_ELEVENLABS_API_KEY`. Synchronous, like Photoroom: `submit` makes the one billable call, the
  worker ingests under the same lease. Three operations, chosen by the request's purpose:
  - `voice_design`: `POST /v1/text-to-voice/design` (`eleven_ttv_v3`) with the description and a sample text made of
    the character's lines; three preview MP3 outputs, each carrying its `generated_voice_id` as an output fact.
  - `voice_keep`: `POST /v1/text-to-voice` with a chosen `generated_voice_id`, then one line of speech in the new
    voice (`eleven_v4`) as the output; the new `voice_id` is an output fact.
  - `line_voice`: `POST /v1/text-to-speech/{voice_id}` (`eleven_v4`), one MP3 per dialogue line.
  - `voice_clone`: `POST /v1/voices/add` (multipart) with the creator's recording; the recording is the output, with
    the new `voice_id` as an output fact.
  Key permissions: Text to Speech, Voices (read and write; write covers cloning) and Voice Generation.
  Priced at the published API rate per 1,000 characters (`ELEVENLABS_USD_PER_1K_CHARS`, overridable).
- **Attempt subjects.** `voice_design` and `voice_keep` belong to the Character; `line_voice` to the dialogue line
  (`generation_attempts.dialogue_line_id`, migration 0072). Voice attempts are `audio` and never appear in the image
  lists (`listSubjectImageAttempts` keeps images only); `listVoiceAttempts` reads them.
- **Output facts.** A provider output may carry `facts` (short strings), stored in the output's provenance and in the
  asset's `metadata.generation.facts`.
- **Voice profile.** The kept voice is the Character's `voice_profiles` row: `provider = 'elevenlabs'`,
  `providerVoiceId`, `description`.
- **Takes.** When the Shots tab is read, a succeeded `line_voice` attempt that has no take yet becomes a take
  (`generated_voice`, its audio asset, measured length) and the line's chosen take. Nothing else changes a choice.

## Settings to switch it on (owner)

- Workers project: `PRISM_STUDIO_PROVIDER_ELEVENLABS_API_KEY` (Sensitive); `elevenlabs` added to
  `PRISM_STUDIO_GENERATION_PROVIDERS`.
- Web project: `elevenlabs` added to `PRISM_STUDIO_GENERATION_PROVIDERS` and `PRISM_STUDIO_WORKER_BACKED_PROVIDERS`.
- Migration 0072 applied; then the workers project redeployed.
