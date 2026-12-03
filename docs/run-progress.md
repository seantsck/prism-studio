# One progress bar for every batch

Every batch the creator starts on an episode shows one bar while it runs, like Film's: done (green), being made
(pulsing), waiting for a free slot (pale), failed (red), with the counts in words beneath it. It is in:

- **Redo pictures** (Shots page) — "Redoing N pictures"; "Stop the N waiting" drops those not started yet;
- **Voices** — "Recording N lines";
- **Effects for every shot** (Sound & music) — "Making N sounds"; "Stop the N waiting";
- **Background for each scene** — "Making N backgrounds";
- **Music for each scene** — "Composing N pieces";
- **Film** keeps its own bar (#222, with Stop since #228); **Pictures for every shot** keeps its bar of the whole episode.

The run is the items asked for, kept for the browser tab (`sessionStorage`), so a reload still shows it; "Hide" clears
it once everything is done or failed. An item asked for moments ago that the page has not yet seen being made counts
as being made, never as done (`tallyRun`, `src/components/images/run-progress.tsx`).
