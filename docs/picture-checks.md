# Picture checks before filming

A clip costs about four times a picture (episode 1: ~$0.70 a clip, ~$0.17 a picture). So a picture should be checked
before it is filmed. The creator asks for checks on the Shots page ("Check pictures before filming"), for one scene or
for the whole episode, at a shown price. An AI then looks at each Shot's **current** picture next to:

- the series style (the bible's visual style; a drawn cast adds "a drawn illustration, never a photograph");
- each person in the shot: their main reference picture (the canonical identity, else their first identity reference)
  and their outfit (the Look's wardrobe and hair);
- who is speaking in this moment;
- the place's main picture.

It answers narrow questions (strict JSON): is the style right, how many people are clearly visible, is it one picture
or a collage/panels, for each person: present, same person as the reference, right outfit, is the speaker visible,
are there written words, anything else clearly wrong. **Prism decides what is a problem** (`judgeCheck`), by fixed
rules: only a clear "no" counts ("unsure" never does), answers about someone not in the shot are ignored, and the
model is never asked for an overall verdict.

A check **advises only**. It never changes, approves or rejects a picture. Flagged pictures show "needs a look" in
Redo pictures, with what was found. "Add the N pictures the check flagged" puts them in the redo list, with the
problems as the note and the people who don't look like themselves ticked. The creator still confirms the redo's
price.

## Where it runs

- **Web (creator):** `src/server/picture-checks.ts`, `src/server/picture-check-actions.ts`. Asking for a check freezes
  everything it needs on the row (`picture_checks`): the picture, up to 8 reference images, the brief, and the most it
  can cost (`checkEstimateUsd`, a ceiling). The confirmed price is compared with the shown price (cost × 3).
- **Worker:** the generation worker (`src/generation/picture-checker.ts`) claims queued checks (3 at a time, every 3 s,
  180 s lease). It reads the images, shrinks them (picture ≤ 1024 px, references ≤ 768 px, JPEG), and sends them
  **once** to `gpt-6-luna` through the existing OpenAI Responses transport (`store: false`, no SDK retries). It writes
  the result and the cost from the reported usage. An unclear outcome (timeout, lost connection) is never sent
  again; the creator can check that picture again.
- **Memory/demo mode:** the checks run in-process against a free test checker that finds nothing.

## Switches (workers project)

| Variable | Meaning |
| --- | --- |
| `PRISM_STUDIO_PICTURE_CHECKS=on` | Off by default: every check then fails at once with "Picture checks are switched off on this server." |
| `PRISM_STUDIO_PICTURE_CHECK_MAX_USD` | Most one check may cost (default 0.02, at most 1). A check estimated above it is refused before anything is sent. |
| `PRISM_STUDIO_PROVIDER_OPENAI_CHECK_API_KEY` | The checks' own OpenAI key (Sensitive), read only by the generation worker. Not the Story worker's key: the generation worker never reads a Story credential (`phase5b-boundaries` test). Optional: when unset, the checks use the picture engine's key (`PRISM_STUDIO_PROVIDER_OPENAI_IMAGE_API_KEY`), which the generation worker already holds. |

"Check every new picture on its own" (`picture_check_settings.auto`, per project) asks for checks of new pictures
when the Shots page is opened after they are made, at most 60 per page read. The creator turns it on having seen the
price per picture.

## Price

`gpt-6-luna`: $0.10 / 1M input tokens, $0.50 / 1M output tokens (the repo's price table, checked 2026-10-13). A picture
with 3 references is roughly 5–8k input tokens. The ceiling is about $0.0014 a check, so about $0.20 for a 155-shot
episode at cost (shown ×3, rounded up to cents).

## Database (migration 0081)

`picture_checks` and `picture_check_settings`, owner-only (RLS). The worker role can read checks (Postgres checks an
updated row against the SELECT policy too). It can write the execution columns of a queued or running check only, and
read the assets a queued or running check names. Tested on a disposable database: `npm run db:picture-checks`.
