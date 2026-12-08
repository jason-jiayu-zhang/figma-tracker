// Run `job(key)` on request, at most one at a time per key and never again within
// `cooldownMs` of its last run. Unlike createCoalescer, a request that arrives while
// running or cooling down isn't dropped: all of them share one later run.
// `delayMs` lets a burst of requests land in the same first run.
function createThrottle(job, { delayMs, cooldownMs, setTimer = setTimeout }) {
  const keys = new Map(); // key -> { again }

  async function run(key, state) {
    state.again = false;
    try {
      await job(key);
    } catch (err) {
      console.error("[throttle] Job failed:", err.message);
    }
    setTimer(() => (state.again ? run(key, state) : keys.delete(key)), cooldownMs);
  }

  return function request(key) {
    const state = keys.get(key);
    if (state) {
      state.again = true;
      return;
    }
    const fresh = { again: false };
    keys.set(key, fresh);
    setTimer(() => run(key, fresh), delayMs);
  };
}

module.exports = { createThrottle };
