-- 0079: run notifications for every batch, not only Film (docs/run-notifications.md, docs/film-waiting-list.md).
--
-- run_notifications.kind (0078) allowed only 'film'. Shot pictures and redone pictures now keep their waiting lists
-- on the server too and tell the creator when they are done; the other batches (voices, sound, music, backgrounds,
-- looks, places, cast) follow, so they are allowed here at once rather than one migration each.
--
-- Only the check changes: no row is rewritten (every existing row is 'film'), no grant or policy changes.

alter table run_notifications drop constraint if exists run_notifications_kind_check;
alter table run_notifications
  add constraint run_notifications_kind_check
  check (kind in ('film', 'pictures', 'redo', 'voices', 'sound', 'music', 'backgrounds', 'looks', 'places', 'cast'));
