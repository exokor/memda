'use strict';

// Wraps a Memda supervisor so callers (a provider save) can wait for the config-change
// restart that the save triggered: restartQuiet() returns its chain, and whenRestartSettled()
// resolves (never rejects) once the latest chain settles or maxWaitMs elapses.
function withRestartSettled(supervisor) {
  const originalRestartQuiet = supervisor.restartQuiet;
  let inFlight = null;
  supervisor.restartQuiet = function restartQuiet(...args) {
    const chain = Promise.resolve(originalRestartQuiet.apply(this, args));
    inFlight = chain;
    const clear = () => { if (inFlight === chain) inFlight = null; };
    chain.then(clear, clear);
    return chain;
  };
  supervisor.whenRestartSettled = function whenRestartSettled(maxWaitMs = 45000) {
    const chain = inFlight;
    if (!chain) return Promise.resolve({ waited: false, timedOut: false });
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ waited: true, timedOut: true }), maxWaitMs);
      if (timer.unref) timer.unref();
      const done = () => { clearTimeout(timer); resolve({ waited: true, timedOut: false }); };
      chain.then(done, done);
    });
  };
  return supervisor;
}

module.exports = { withRestartSettled };
