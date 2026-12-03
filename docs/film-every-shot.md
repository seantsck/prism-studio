# Clips for every shot

On the Film page (sidebar step 6 · Film → Clips; step 7 of Next step), **Clips for every shot** brings each Shot's picture to life as its clip, for one confirmed
price, the way "Pictures for every shot" made the pictures. Before this, a clip was made one Shot at a time on the
Shot's Animate page (Phase 5B-V1, `docs/phase-5b-v1-shot-video.md`); the box uses that same path for every Shot.

## What a clip is

- `animate_production_frame`: the Shot's chosen, current picture is the clip's exact first frame (never the
  storyboard, another picture or text-to-video).
- A one-model candidate set per Shot: the same gate, price, worker and freshness as a clip made on the Shot's page.
  The set's purpose is `EPISODE_CLIPS_PURPOSE`.
- A finished clip from this box becomes the Shot's clip (its approved animation attempt, recorded on the set), only
  when the Shot has no clip, nothing of it is being made, and the clip is still made from the Shot as it stands
  (`autoUseShotClips`, run when the Film, Shots or Next step page is read). A clip made by hand on a Shot's page is never chosen by the
  box, and a clip the creator chose is never replaced.
- Video engines do not move mouths to the recorded words (no lip sync).

## How long a clip is (`src/domain/clip-length.ts`)

1. A length the creator set on the Shot is kept when the engine can make it.
2. Otherwise the Shot is as long as its recorded lines (the Shot's own timing rule: lead-in, each line's take, the
   gaps between lines, the tail), rounded UP to a length the engine makes; whole seconds are preferred.
3. A Shot with no lines is 4 seconds (`SILENT_MS`); a Shot with lines is never shorter than 2 seconds
   (`MIN_SPOKEN_MS`: one short line still needs a moment around it).
4. When more is said than the engine's longest clip, the clip is that longest length and the confirmation says so.

Filming sets each Shot's own length (`targetDurationMs`, manual) to its clip's length. A Shot's length is NOT part of
its picture's freshness (timing is recorded with the picture but never makes it out of date), so the pictures stay
current; it does make clips made at another length out of date, as it should.

Engines (Runway): Gen-4 Turbo and Gen-4.5 any whole second 2–10 s; Seedance 4–30 s; Hailuo 5–15 s; Veo 3.1 only 4, 6
or 8 s.

## What the gate requires (and the box does about it)

A clip is a Shot's finished output, so the generation gate applies the Shot checklist that pictures were exempt from:

- **Every line recorded** (`performance.takes`): a Shot whose lines are not all recorded is left out and counted as
  "waiting for voices", with a link to the Voices page. A clip is also tied to its takes (its freshness includes them).
- **A length** (`story.duration`): set by the box as above.
- **Continuity approved**, and **performance approved** for a Shot with lines (`approval.*`): the box's first step,
  "Approve N shots for filming" (free), is the creator's sign-off on the Shots that are otherwise ready. It never
  approves a Shot that is waiting for voices or has no current picture.
- **Pre-spend checks** of a paid clip (a reference picture that is not stored; a request identical to a rejected take):
  listed with the price and confirmed with their own tick (`preSpend`), never assumed.

## Running it

Choose the engine (the one the Episode's clips were made with, else the cheapest paid one) and every scene or one
scene. "Film N shots" quotes exactly those Shots (`quoteClips`: length, source of the length, price, checks) and asks
once. As many start as the project has free slots; the rest wait in the open page and are sent again, each at the
price confirmed for it (the server refuses anything that now costs more). Shots with a clip are never filmed again by
the box; a failed one is filmed again on the next run.

Once Shots have clips, the box links to the Episode edit, whose first assembly uses each Shot's clip and lays its
chosen voice takes under it (`proposeEpisodeAssembly`).

No migration. No worker change.

## Progress

While shots are filmed, a bar shows the run: done, being filmed, queued at the engine, waiting their turn, failed (the
run is the shots asked for, kept for the browser tab; after a reload without it, the shots being made). Each shot being
filmed shows the time since it started against how long a clip usually takes with that engine in this project: the
median start-to-finish time of its last 20 finished clips (`typicalSeconds`). An engine with no finished clip here has
no estimate, and none is made up. On the live site, Runway Gen-4.5 took 78 to 231 s per 4-second clip (scene 1,
2026-12-03), apparently filming them one after another.
