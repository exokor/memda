'use strict';

// ONE lifecycle owner.
//
// Every public operation that kills and/or spawns a Memda daemon — bootStart, apiRestart,
// restartQuiet, apiStart, apiStop — runs through one FIFO here, so two DIFFERENT operations can
// never interleave their kill/spawn sequences. Without it, a
// fleet-apply apiRestart could spawn a child while bootStart was still awaiting its adoption verdict,
// and each caller would then kill, or lose track of, the other's child (code-98 respawns while one
// daemon held the port).
//
// Same-operation calls MERGE into the job already in flight, one queue turn between them (the
// systemd job model: "start/stop/restart jobs merge or serialize, never run
// concurrently on one unit"). Merging is not an optimisation — it is the existing contract:
// apiRestart() coalesces a double-click through its own `restartInFlight` single-flight and answers
// BOTH callers with the same status/body (tests-integration/memda-supervisor-gateway-ready.test.js
// "two concurrent calls kill/spawn once and both answer with the same status and body"). Deferring
// the second call to its own turn would clear that single-flight first and restart Memda twice, so
// a merged call runs inside the in-flight job's window (concurrently with it, and therefore still
// after every operation queued before that job, and before every operation queued after it).
//
// Applied at the factory boundary (module.exports of lib/memda-supervisor.js), beside
// withRestartSettled: lib/memda-supervisor.js is frozen at its file-size ratchet, and the module's
// internal paths (the backoff timer, the MCP recovery kill) are made safe by the supervisor's own
// deliberate-exit marking instead. Order matters at that boundary — this wrapper must be applied
// INNERMOST, so withRestartSettled() still captures the queued restartQuiet chain and
// whenRestartSettled() waits for the real restart rather than for an empty queue.
//
// No timers, no I/O: a call made while another operation is in flight waits for it on the same
// promise chain.

const SERIALIZED_OPERATIONS = ['bootStart', 'apiRestart', 'restartQuiet', 'apiStart', 'apiStop'];

function withLifecycleQueue(supervisor, operations = SERIALIZED_OPERATIONS) {
  // `tail` settles when every job started so far has settled; `jobs` holds the one job per
  // operation name that is currently in flight (name -> { start, settled }).
  let tail = Promise.resolve();
  const jobs = new Map();

  for (const name of operations) {
    const original = supervisor[name];
    if (typeof original !== 'function') continue;
    supervisor[name] = function queuedLifecycleOperation(...args) {
      const inFlight = jobs.get(name);
      if (inFlight) {
        // Joined: enter the running job's window (its `start` already resolved) instead of taking a
        // later queue turn, so whoever merges still lets the operation's own single-flight coalesce.
        return inFlight.start.then(() => original.apply(this, args));
      }
      const start = tail;
      const run = start.then(() => original.apply(this, args));
      // The queue advances on this JOB's settlement, and a rejection must never poison it for the
      // next caller: `run` still rejects to its own caller, while `tail` absorbs it.
      const settled = run.then(() => undefined, () => undefined);
      tail = settled;
      const entry = { start, settled };
      jobs.set(name, entry);
      void settled.then(() => { if (jobs.get(name) === entry) jobs.delete(name); });
      return run;
    };
  }
  return supervisor;
}

module.exports = { withLifecycleQueue, SERIALIZED_OPERATIONS };
