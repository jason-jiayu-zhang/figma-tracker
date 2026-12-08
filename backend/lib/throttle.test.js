const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { createThrottle } = require("./throttle");

function setup(job = () => {}) {
  const timers = [];
  const runs = [];
  const request = createThrottle(
    (key) => {
      runs.push(key);
      return job(key);
    },
    { delayMs: 1, cooldownMs: 60000, setTimer: (fn, delay) => timers.push({ fn, delay }) },
  );
  const fire = async () => {
    const t = timers.shift();
    t.fn();
    await new Promise((r) => setImmediate(r));
    return t.delay;
  };
  return { request, runs, timers, fire };
}

describe("createThrottle", () => {
  it("folds a burst into one run", async () => {
    const { request, runs, timers, fire } = setup();
    for (let i = 0; i < 20; i++) request("a");
    assert.equal(timers.length, 1);
    assert.equal(await fire(), 1);
    assert.deepEqual(runs, ["a"]);
  });

  it("defers requests made during the cooldown to one later run", async () => {
    const { request, runs, timers, fire } = setup();
    request("a");
    await fire();
    for (let i = 0; i < 50; i++) request("a");
    assert.deepEqual(runs, ["a"]);
    assert.equal(timers.length, 1);
    assert.equal(await fire(), 60000);
    assert.deepEqual(runs, ["a", "a"]);
  });

  it("keeps keys independent and forgets idle ones", async () => {
    const { request, runs, timers, fire } = setup();
    request("a");
    request("b");
    await fire();
    await fire();
    assert.deepEqual(runs, ["a", "b"]);
    await fire();
    await fire();
    assert.equal(timers.length, 0);
    request("a");
    assert.equal(await fire(), 1);
  });

  it("still cools down and recovers after a failed job", async () => {
    const error = console.error;
    console.error = () => {};
    const { request, runs, fire } = setup(() => Promise.reject(new Error("boom")));
    request("a");
    await fire();
    request("a");
    assert.equal(await fire(), 60000);
    console.error = error;
    assert.deepEqual(runs, ["a", "a"]);
  });
});
