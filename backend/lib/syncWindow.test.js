const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { periodStart, lastCompleteDay, isDue, isLost, ownerCutoff, isUntouched } = require("./syncWindow");

const at = (iso) => Date.parse(iso);
const iso = (ms) => new Date(ms).toISOString();
const dayIn = (timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone });

describe("periodStart", () => {
  it("rolls over at 08:00 UTC", () => {
    assert.equal(iso(periodStart(at("2026-07-14T07:59:59Z"))), "2026-07-13T08:00:00.000Z");
    assert.equal(iso(periodStart(at("2026-07-14T08:00:00Z"))), "2026-07-14T08:00:00.000Z");
  });
});

describe("lastCompleteDay", () => {
  it("is yesterday in the default timezone, winter and summer", () => {
    assert.equal(lastCompleteDay(dayIn("America/Los_Angeles"), at("2026-01-14T08:00:00Z")), "2026-01-13");
    assert.equal(lastCompleteDay(dayIn("America/Los_Angeles"), at("2026-07-14T08:00:00Z")), "2026-07-13");
  });
  it("never includes a day still in progress at the cutoff", () => {
    const cutoff = at("2026-07-14T08:00:00Z");
    for (const tz of ["Pacific/Kiritimati", "Asia/Tokyo", "UTC", "America/New_York", "Pacific/Honolulu"]) {
      const day = lastCompleteDay(dayIn(tz), cutoff);
      assert.ok(day < dayIn(tz).format(new Date(cutoff)), `${tz}: ${day}`);
    }
  });
});

describe("isDue", () => {
  const now = at("2026-07-14T08:05:00Z");
  const file = (last_sync_check, updated_at) => ({ last_sync_check, updated_at });

  it("is due once per sync day", () => {
    assert.equal(isDue(file("2026-07-13T08:05:00Z", "2026-07-13T08:05:00Z"), now), true);
    assert.equal(isDue(file("2026-07-14T08:01:00Z", "2026-07-14T08:01:00Z"), now), false);
  });
  it("is due when never synced", () => {
    assert.equal(isDue(file(null, null), now), true);
  });
  it("is due right after rollover even if attempted minutes before it", () => {
    assert.equal(isDue(file("2026-07-14T07:55:00Z", "2026-07-14T07:55:00Z"), now), true);
  });
  it("retries a failed file only every few hours", () => {
    const failed = file("2026-07-10T08:05:00Z", "2026-07-14T08:05:00Z");
    assert.equal(isDue(failed, at("2026-07-14T09:05:00Z")), false);
    assert.equal(isDue(failed, at("2026-07-14T12:05:01Z")), true);
  });
});

describe("ownerCutoff", () => {
  const now = at("2026-07-14T09:00:00Z");
  const today = "2026-07-14T08:05:00Z";
  const yesterday = "2026-07-13T08:05:00Z";
  const file = (last_sync_check, updated_at = last_sync_check, rest = {}) => ({ last_sync_check, updated_at, ...rest });
  const cutoff = (...files) => iso(ownerCutoff(files, now)).slice(0, 10);

  it("reaches today's rollover once every file has synced", () => {
    assert.equal(cutoff(file(today), file(today)), "2026-07-14");
  });
  it("holds while a run is half finished", () => {
    assert.equal(cutoff(file(today), file(yesterday)), "2026-07-13");
  });
  it("holds for a file that just started failing", () => {
    assert.equal(cutoff(file(today), file(yesterday, today)), "2026-07-13");
  });
  it("stops holding for a file that has failed for over 2 days", () => {
    const lost = file("2026-07-11T08:05:00Z", today);
    assert.equal(isLost(lost), true);
    assert.equal(cutoff(file(today), lost), "2026-07-14");
  });
  it("keeps moving when every file is lost", () => {
    assert.equal(cutoff(file("2026-05-01T08:05:00Z", today)), "2026-07-14");
  });
  it("freezes, rather than adding empty days, when nothing has been attempted", () => {
    const stopped = file("2026-07-01T08:05:00Z");
    assert.equal(isLost(stopped), false);
    assert.equal(cutoff(stopped), "2026-07-01");
  });
  it("ignores archived and never-synced files", () => {
    assert.equal(cutoff(file(today), file(yesterday, yesterday, { archived_at: today }), file(null, today)), "2026-07-14");
    assert.equal(cutoff(), "2026-07-14");
  });
});

describe("isUntouched", () => {
  const synced = { last_sync_check: "2026-07-14T08:05:00Z" };
  it("is true only with a full idle day before the last sync", () => {
    assert.equal(isUntouched(synced, "2026-07-10T00:00:00Z"), true);
    assert.equal(isUntouched(synced, "2026-07-14T07:50:00Z"), false);
    assert.equal(isUntouched(synced, "2026-07-14T12:00:00Z"), false);
  });
  it("is false when either date is missing", () => {
    assert.equal(isUntouched({ last_sync_check: null }, "2026-07-10T00:00:00Z"), false);
    assert.equal(isUntouched(synced, undefined), false);
  });
});
