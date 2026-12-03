# Shot lengths from the story

On **6 · Film**, above "Clips for every shot", the box **Shot lengths from the story** sets how long each shot is before
it is filmed. Before this, every shot without lines was 4 s and every shot with lines was exactly as long as its lines,
whatever happened in it.

## How a length is worked out (free, no model call)

From what each shot's plan already says (`src/domain/story-length.ts`):

- **A shot with lines**: its lines as recorded (estimated when not recorded yet), plus 0.5 s before and after them.
- **A shot without lines**: the longer of
  - what its framing needs to be read: a very wide view 6 s, a wide or full view 5 s, a medium view 4 s, a close-up
    3 s, a detail or insert 2.5 s; and
  - what happens in it: about 2 s for each action in its story beat (separate clauses: "catches the pass, takes one
    step, and lays the ball in" is three);
  - plus 1 s when the shot establishes a place ("Establish…", "Set…", "Introduce…", "Open…"), and 1 s when the camera
    moves.
- Whole seconds, 2 to 10 s, then rounded up to a length the episode's video engine makes. A shot whose story needs more
  than 10 s is held at 10 s and named on the page: it is better split into two shots than cut short.

## What the box shows and does

- The episode's running time now and with the story's lengths (filmed shots as filmed), and the shots still to film:
  their seconds and the engine's price both ways (the price shown is ×3, like every other price).
- **Use the story's lengths for N shots**: sets every shot not filmed yet (`shots.target_duration_ms`); a filmed shot
  is never changed. **Back to automatic**: clears them again. **See each shot**: each shot's story length and why, and
  a length to pick by hand (or automatic).
- Filming then makes each clip that long. A set length is now rounded UP to a length the engine makes (it used to be
  ignored when the engine could not make it exactly), so what a shot was set to hold is never cut.

## Read on the hosted episode 1 (2026-12-03)

At today's lengths the 151 shots still to film come to 664 s; at the story's lengths 898 s ($79.68 → $107.76 at
Runway Gen-4.5's cost), and the episode runs 15:14 instead of 11:20. Six shots ask for more than 10 s (13A, 16A, 16C,
16D, 17E, 21D).

## Not included

- No model reads the shots for this: it is a rule over the plan's own words. A model pass could refine it later.
- Splitting a shot in two is still done by hand on the Shots page.
