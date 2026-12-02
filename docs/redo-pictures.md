# Redo pictures

On an Episode's Shots page, under "Pictures for every shot", the **Redo pictures** box lets the creator name the
Shots whose picture is wrong and say why, then draws them again for one confirmed price.

## What the creator does

1. Names the Shots: taps their pictures (grouped by scene) or types their codes ("5B, 13A, 13C").
2. For each Shot: ticks who in it does not look like themselves (only the people in that Shot are offered) and/or
   writes what else to change. A Shot with nothing said is not redone.
3. Leaves "Draw the people fresh from their reference pictures" on (the default) or turns it off.
4. Presses **Redo N pictures**: the price is worked out for exactly those Shots (`quoteRedo`), shown, and confirmed.
   As many start as the project has free slots; the rest wait in the open page and start as slots free up.

## What is sent

- The same path as a Shot page's picture (a one-model Production Frame candidate set: same gate, price and worker),
  with an **additional creator direction** (`src/domain/picture-redo.ts`): "<names> did not look like themselves in
  the last picture: draw each of them exactly as in their own reference pictures (the same face, age, hair, skin tone
  and build). The creator asks: <note>". At most 500 characters; it never replaces the protected identity, wardrobe
  and continuity lines.
- **Fresh from references** sets `providerOptions.prismImageOperation = "reference"`. OpenAI Image then opens its
  prompt with "Create a new image. The reference images show who or what must be reproduced faithfully…" instead of
  "Edit reference image 1; keep everything not described as changed." Every shot picture before this was made with
  the edit wording, with the first person's main reference photo as image 1. The reference wording is the one the
  Reference Studio, character and location pictures already use; the worker already understands it, so no worker
  change is needed. Other engines ignore the option. Whether it gives better likenesses is a reading to be judged on
  the pictures, not a proven fact.
- The candidate set's purpose is `EPISODE_REDO_PURPOSE`.

## What happens when it finishes

`autoUseShotPictures` (run when the Shots page or Get ready to film is read) makes a finished redo the Shot's picture
when:

- it is the Shot's newest try, nothing of the Shot is being made, and it can be used (made from the Shot as it stands);
- its set is a redo; and
- no picture was chosen for the Shot after the redo was asked for (the selection's `selectedAt` is older than the
  attempt). Choosing a picture by hand, including the old one back, is never overridden.

The picture it replaces is not deleted or changed: it stays one of the Shot's Production Frames (an earlier
version), to choose back on the Shot's page. A note does not mark a picture out of date (freshness compares the
Shot, not the direction).

No migration.
