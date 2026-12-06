# Split long shots

A video engine animates a clip from its first picture and makes everything after it up as it goes, so a long clip
drifts: faces, outfits and the room wander further the longer it runs. Episode 1 of "Slam Dunk Dream" had 87 of 155
shots over 5 s and 33 at 8 s or more, most of them wide, static shots whose story packs several actions into one
clip. A long shot is better as a few short shots, each with its own picture.

## On the Film page: "Split long shots"

1. The panel lists each scene's long shots: longer than 5 s, and at least two of the engine's shortest clips, not
   locked, not a held picture ("no clip"), not a part already.
2. **Plan the cuts** (one scene, or all of them) asks Prism's story writer, with the price shown and confirmed first.
   The writer gets the scene's script (scene scope; the whole episode only when the scene can't be found in it) and,
   for each long shot: its length, framing, story beat, who is in it, its lines with their recorded lengths, and the
   shots before and after it. One request per batch of shots that fits the writer's 4,000-character instruction.
3. The writer is told the series' look: a drawn series cuts like anime (short shots, a new angle per beat,
   reactions, inserts), a live-action one like film coverage (master, over-the-shoulder, singles; a moment meant to
   play long may stay whole). The look comes from the cast's art style, else the Bible's visual style.
4. The writer is told the shortest clip of the engine the creator picks (the episode's filming engine by default;
   Gen-4.5 makes 2 s, Seedance 4 s): no part is planned shorter. The request records it, so the parts' lengths follow
   it when applied.
5. Each answer is **checked** against the shots as they are now (`src/domain/shot-split.ts`): 2 to 4 parts, each
   saying what it shows; every line in exactly one part, whole and in order; people only from the shot. Whoever
   speaks a line is put in the part that carries it. A shot whose answer fails the check is listed with why and left
   as it is; "Keep whole" is honoured.
6. The creator reads each plan, unticks any shot, and presses **Split N shots** (free).

## What splitting does

- The original shot becomes **part 1** (same id and code). Its pictures and clips stay as its history; they are out of
  date because what it shows changed, so the pictures page asks for a new picture.
- Parts 2.. are new shots right after it, coded `<code>-2`, `<code>-3`; later shots in the scene move down. Each part
  points to the one before it (`continuity.previousShotId`), and the shot after the original now points to the last
  part.
- Every part keeps the original's place, lighting, time, looks, props, references and constraints. A part changes only
  its story beat, framing (`composition.shotSize`; the old framing text is kept only where the size didn't change),
  who is in it, and its lines.
- **Voices are reused.** A recorded take belongs to its line, not to the shot, so each line plays in its new part.
  A part with lines is as long as its lines with a breath around them; the silent parts share the rest of the
  original's time (each between the engine's shortest clip and 5 s), so a split runs about as long as the shot did.
- Approvals are cleared (what each part shows is new). `generation.splitFrom = { shotId, part, of }` records where a
  part came from (generation JSON; no column, no migration).
- Nothing is deleted. The applied requests are put away; one with shots still unticked stays.

## Not done here

- The episode's saved edit is not changed: once the parts are filmed, add them on Edit & render (it lists shots not in
  the edit).
- A single line can't be cut: a part with one long line is as long as that line.
- Joining parts back into one shot.
