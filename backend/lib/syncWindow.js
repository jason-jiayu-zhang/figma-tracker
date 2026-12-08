const { shiftDay } = require("./streaks");

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Sync days roll over at 08:00 UTC: midnight PST / 1am PDT, so the app's default
// timezone has always finished its calendar day by the time the sync runs.
const ROLLOVER_MS = 8 * HOUR_MS;

// A file whose sync failed is retried, but not on every scheduler hit.
const RETRY_MS = 4 * HOUR_MS;

// How long a failing file holds its owner's widgets at the last day we have in full.
const HOLD_MS = 2 * DAY_MS;

// On a file row, `last_sync_check` is the last successful sync and `updated_at` the
// last attempt that finished, successful or not.
const ms = (v) => (v ? Date.parse(v) : 0);

/** Start (ms) of the sync day containing `t`. */
function periodStart(t = Date.now()) {
  return Math.floor((t - ROLLOVER_MS) / DAY_MS) * DAY_MS + ROLLOVER_MS;
}

/** Last calendar day (YYYY-MM-DD, in `fmt`'s timezone) that had fully ended by `cutoff`. */
function lastCompleteDay(fmt, cutoff) {
  return shiftDay(fmt.format(new Date(cutoff)), -1);
}

/** Not synced yet this sync day, and hasn't failed too recently. */
function isDue(file, now = Date.now()) {
  const period = periodStart(now);
  return (
    ms(file.last_sync_check) < period &&
    ms(file.updated_at) < Math.max(period, now - RETRY_MS)
  );
}

/** Attempts have kept failing for longer than HOLD_MS (access lost, token revoked).
 *  Measured between attempts, so a scheduler outage never makes a file look lost. */
function isLost(file) {
  return ms(file.updated_at) - ms(file.last_sync_check) > HOLD_MS;
}

/**
 * The instant up to which an owner's history is complete. It is the oldest of their
 * files, so a half-finished run or a failed file holds every widget at the last full
 * day instead of showing zeros. Lost files no longer hold it back; if all of them
 * are lost, days keep passing rather than freezing.
 */
function ownerCutoff(files, now = Date.now()) {
  const synced = files.filter((f) => !f.archived_at && f.last_sync_check);
  const live = synced.filter((f) => !isLost(f));
  if (live.length > 0) return periodStart(Math.min(...live.map((f) => ms(f.last_sync_check))));
  if (synced.length > 0) return periodStart(Math.max(...synced.map((f) => ms(f.updated_at))));
  return periodStart(now);
}

/** True when the file was already idle for a full day before its last sync. The day
 *  of margin covers Figma writing an autosave version after the edit it records. */
function isUntouched(file, lastModified) {
  if (!file.last_sync_check || !lastModified) return false;
  return Date.parse(lastModified) < Date.parse(file.last_sync_check) - DAY_MS;
}

module.exports = { periodStart, lastCompleteDay, isDue, isLost, ownerCutoff, isUntouched };
