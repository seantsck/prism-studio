/**
 * The Film waiting list (docs/film-waiting-list.md): when a job that waits for a free slot is due. Never, until the
 * worker releases it (then it is due at once). Far away rather than infinite: every reader parses it as a date.
 */
export const WAITING_RUN_AT = "9999-12-31T00:00:00.000Z";

/** an engine that turned this many of a project's requests away in a row starts nothing more for a while */
export const REFUSED_PAUSE = 3;
