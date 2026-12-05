# Lip sync

Episode 1 was filmed with Runway Gen-4.5. It takes no audio, so the clips' mouths never followed the recorded lines.
Seedance 2.5 (on Runway, already in Studio's catalog) moves mouths to **reference audio**. Its documentation
describes this as audio-driven generation and lip sync. The reference only guides the picture: it is not mixed into
the clip. The episode's sound stays the recorded takes, placed by the edit.

Studio already sent the chosen takes to Seedance 2.5, but one by one, with nothing saying *when* each plays in the
shot. Now:

- **`GenerationRequest.audioTimeline`** (optional; absent on older requests): when audio is sent, the request records
  where each take plays in the clip. It comes from the shot's timing (lead-in, takes, gaps: the same rule as the clip
  length) and is cut at the clip's length (`gate.ts`, `audioTimelineOf`).
- **The Runway adapter** lays those takes on **one track as long as the clip** (`dialogue-track.ts`: ffmpeg, 24 kHz
  mono WAV, silence between lines). It sends that one track inline as `referenceAudio`, so the mouths move when the
  words play in the edit. Engines that take no audio (Gen-4.5) are unchanged.

## Using it

On the Film page, choose **Seedance 2.5** for the shots with lines. It is about $0.30 a second at 720p, against
$0.12 for Gen-4.5 (Runway's price table). Seedance makes whole seconds from 4 to 30. Seedance always makes its own
soundtrack too; the edit keeps a clip's own sound muted unless it is turned on.

**Not yet proven:** how well it syncs on this series' anime style. The plan is one paid test shot (owner approved
about $3 for the tests) before an episode is filmed this way. If it doesn't sync well enough, the fallback is a
separate lip-sync pass (for example LatentSync, about $0.005 a second, which needs a fal.ai account).

Runs on the generation worker: a worker redeploy is needed.
