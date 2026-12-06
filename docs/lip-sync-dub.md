# Lip sync on the clip (dubbing)

Two ways to get mouths that match the recorded lines:

- **While filming** (docs/lip-sync.md): Seedance 2.5 on Runway takes the shot's lines as a reference track and draws
  the mouths with the rest of the clip. It means filming the clip again.
- **After filming** (this): keep a clip you like and have **Sync Labs** redraw only its mouths to the lines. Any engine's
  clip can be fixed, and only shots with lines cost anything.

## On the Film page: "Lip sync on finished clips"

- It lists the filmed shots with lines whose clip is current (fresh) and was filmed with recorded takes. Each shows
  its clip length, its lines and its price (Sync Labs is paid per second of clip, rounded up).
- Tick shots, press **Fix the mouths**, and confirm the total. Each fix is a new clip attempt of the shot on the existing
  queue (beyond the free slots it waits on the server).
- When a fix finishes it becomes the shot's clip (`autoUseShotClips`), as long as the clip it was made from is still
  the shot's clip. The old clip stays in the shot's history.
- The box warns plainly: Sync Labs is made for human-like faces. Drawn faces, several people talking in one frame,
  small faces and profiles may come out badly, so try one shot first.

## How it works

- `src/generation/providers/sync/`: the adapter (`SyncLabsProvider`, model `lipsync-2`, modality `lip_sync`), its
  config (price, option keys) and the HTTP transport (the only code holding the key).
- Submit:
  1. The worker builds the shot's lines as one track as long as the clip, each take at its place. This uses the
     same `ffmpegDialogueTrack` as Seedance lip sync, from the timing frozen in the clip's package.
  2. It uploads the track through Sync Labs' presigned upload.
  3. It sends the clip by a short-lived private storage link (or uploads it when no link can be issued).
  4. It creates the generation with `sync_mode: cut_off` (the clip keeps its length), `temperature: 0.5` and
     active-speaker detection, under the attempt's idempotency key.
- Poll `GET /v2/generate/{id}` (PENDING / PROCESSING / COMPLETED / FAILED / REJECTED / NO_OP). The output URL goes
  through the SSRF-safe downloader. The allowed hosts include `*.sync.so` and common storage CDNs; a refused host is
  named in the error.
- `src/generation/lipsync-submission.ts`: the attempt is the clip's attempt with the engine, modality, dialogue track
  and options changed. It carries the clip's frozen package and fingerprint, so it is out of date exactly when the clip
  is. `providerOptions.prismLipSyncOfAttemptId` names the clip it was made from. Its input assets are the clip and the
  takes (the worker may read only those).
- The clip-first-frame rule (`animationRequestViolations`) lets a `lip_sync` request through only when it names its
  source clip. The start frame must still be the frozen Production Frame.

## Turning it on (owner)

1. Make a Sync Labs account and API key (sync.so).
2. Workers project: `PRISM_STUDIO_PROVIDER_SYNC_API_KEY` (Sensitive) and add `sync` to
   `PRISM_STUDIO_GENERATION_PROVIDERS`.
3. Web project: add `sync` to `PRISM_STUDIO_GENERATION_PROVIDERS` and `PRISM_STUDIO_WORKER_BACKED_PROVIDERS`.
4. Redeploy the worker and the web.

Optional: `PRISM_STUDIO_SYNC_USD_PER_SECOND` (default $0.05, the top of Sync Labs' lipsync-2 range).

## Tested / not tested

- Tested:
  - Unit tests: adapter with a fake Sync Labs, HTTP transport with a fake network, timeline, and the rule exception.
  - Disposable Postgres (`npm run db:lipsync`, 9/9): the database accepts the dub; the worker may read only the clip
    and the line; approving the dub supersedes the clip.
  - A local run: the box lists filmed shots with prices; pressing Fix queues the try. Without a key the worker fails
    it with "key not set".
- Not tested: a real Sync Labs call. The upload response shape and the output host are from their docs, not yet seen
  live.
