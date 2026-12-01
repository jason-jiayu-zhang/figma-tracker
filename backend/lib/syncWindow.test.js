const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { periodStart, lastCompleteDay, isDue, isUntouched } = require("./syncWindow");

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
