const { shiftDay } = require("./streaks");

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Sync days roll over at 08:00 UTC: midnight PST / 1am PDT, so the app's default
// timezone has always finished its calendar day by the time the sync runs.
const ROLLOVER_MS = 8 * HOUR_MS;

// A file whose sync failed is retried, but not on every scheduler hit.
const RETRY_MS = 4 * HOUR_MS;

/** Start (ms) of the sync day containing `t`. */
function periodStart(t = Date.now()) {
  return Math.floor((t - ROLLOVER_MS) / DAY_MS) * DAY_MS + ROLLOVER_MS;
}

/** Last calendar day (YYYY-MM-DD, in `fmt`'s timezone) that had fully ended by `cutoff`. */
function lastCompleteDay(fmt, cutoff) {
  return shiftDay(fmt.format(new Date(cutoff)), -1);
}

/** Not synced yet this sync day, and not attempted too recently.
 *  `updated_at` is stamped before each attempt; `last_sync_check` only on success. */
function isDue(file, now = Date.now()) {
  const ms = (v) => (v ? Date.parse(v) : 0);
  const period = periodStart(now);
  return (
    ms(file.last_sync_check) < period &&
    ms(file.updated_at) < Math.max(period, now - RETRY_MS)
  );
}

/** True when the file was already idle for a full day before its last sync. The day
 *  of margin covers Figma writing an autosave version after the edit it records. */
function isUntouched(file, lastModified) {
  if (!file.last_sync_check || !lastModified) return false;
  return Date.parse(lastModified) < Date.parse(file.last_sync_check) - DAY_MS;
}

module.exports = { periodStart, lastCompleteDay, isDue, isUntouched };
