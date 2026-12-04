# Run notifications

A long run (a Film run of ~190 shots takes hours, as Runway films one at a time; or a batch of pictures) tells the
creator when it is done: an email, and a push on every browser or phone they turned notifications on in. Nothing is needed on the page; it can be closed.

## What is said, and when

- **Done**: once every clip try of the run has finished. "Episode 1: filming: all done" or "…: done, 2 failed,
  1 stopped", with how many were filmed and the link to the Film page. A run the creator stopped entirely (nothing
  filmed, nothing failed) closes without a message.
- **Seems stuck**: when shots are left but nothing has started or finished for 45 minutes; again at most every 3 h.
- **Notifications are on**: once, to a device just signed up, so the creator sees at once that it works.

## How

- Film, Pictures for every shot and Redo pictures record their runs (`run_notifications`, migration 0078; 0079
  allows every batch kind, so the message names pictures, lines… as fits): its clip tries, the link, the creator's email address.
  A run already going when this shipped can be added with "Tell me when this run is done" on the Film page.
- The **generation worker** watches open runs every 30 s from its loop (`RunNotifier`), reading only the jobs'
  statuses. It claims a finished run first (`finished_at`), so two workers never both send, then marks it told
  (`notified_at`, with what was sent in `outcome`). A claim left half-done by a stopped worker is closed after 10 min.
- **Email**: Resend, `RESEND_API_KEY` on the workers project (Sensitive). Without a verified domain, Resend's shared
  sender (`onboarding@resend.dev`) delivers only to the Resend account's own address, which is the creator's.
  `RESEND_FROM` can name a sender on a verified domain later.
- **Push**: Web Push with VAPID keys. `VAPID_PRIVATE_KEY` (Sensitive), `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` on the
  workers project; `NEXT_PUBLIC_VAPID_PUBLIC_KEY` (the same public key) on the web project. The device's service
  worker is `public/prism-sw.js` (shows the message, opens its page when tapped; nothing cached). A device the push
  service says is gone (404/410) is removed. On an iPhone a site can take pushes only once added to the Home Screen.
- Without a key, that channel is simply off ("not configured" in the run's outcome). Nothing here can stop the
  worker: every failure is logged and kept on the run.

## Privileges (0078)

Both tables are owner-only for the app. The worker role may read them, change only a run's status columns
(`finished_at`, `notified_at`, `stalled_notified_at`, `outcome`, and only until it is told), mark a device welcomed,
and delete a gone device. Checked on a disposable database by `npm run db:run-notifications`.

## The episode video (0080)

"Make the episode video" (and Try again) records a run of kind `render` that points at the render
(`run_notifications.render_id`; its `attempt_ids` are empty). The notifier reads the render as one job: completed =
done ("<episode> video is ready"), failed or cancelled = "could not be made" (with Try again), and its heartbeat counts
as moving, so "nothing has moved for N minutes" means the render worker really stopped (or never picked it up). The
generation worker may read only a render's id, status and times (`grant select (id, status, created_at, started_at,
heartbeat_at, completed_at, failed_at)`); never its manifest, output or anything else, and it cannot change a render.
Before 0080 is applied, recording the run fails quietly: the video is still made, only the message is missing.
