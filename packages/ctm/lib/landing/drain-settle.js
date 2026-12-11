'use strict';
// The two decisions the drain loop had to start making, kept out of `bin/land.js` — which is
// frozen at its 2069-line ceiling (`lint/file-size-freeze.json`) — and given a home with the state
// they need. `bin/land.js` therefore gains calls, never blocks.
//
// A runner must execute the landing code MAIN advertises (`lib/landing/runner-code.js`). The
// guard exists — `shouldHandOff` — but its only evidence was a process-local variable, so a runner
// that served pre-cap code for a day left nothing behind to explain it (one job taken seven
// times, its start counter still reading 1, because six of the seven takes ran code that does not
// write `starts` at all). So every take is now STAMPED: `runnerCodeRev` is the revision this process
// loaded, written on the job record and on the take's metrics row by `queue-batches.js` from the
// fields returned here, and that row also carries `runnerCodeStale` — true when this runner's
// revision is no longer the one main advertises. A runner that has been behind for longer than
// `LAND_STALE_CODE_ALERT_S` (default 900 s) records exactly ONE `runner_code_stale` alarm row naming
// both revisions and stops taking.
//
// Recording the revision was
// not enough: a job taken by a runner whose code main had already replaced recorded WHICH revision ran
// it but not that the revision was stale, so a terminal red carried no trace of the stale runner that
// produced it. Every take now carries the
// staleness AND main's own revision with it — `mainCodeRev` beside `runnerCodeRev` — on the job record
// and on the take's metrics row, so the revision DELTA is IN the data and a reader prints it without
// re-deriving it. The job record keeps both for the whole life of the job, so its terminal write (a red
// included) still names the stale runner that produced it.
//
// The drain loop's `finally` awaits the runner's own verifier before it gives the lease up.
// That is the contract and it does not change (the lease is held until the verifier settles,
// no gate child is orphaned, `refs/landing/validated/<target>` is the tip this runner admitted). It is
// also why a runner that had ALREADY decided to stop — a `--once` pass, the `shouldHandOff`
// hand-off — froze admissions for the length of a verify gate: the loop
// was over, the process stayed alive, the lease stayed held, and every job submitted in that window
// waited for it. With `LAND_VERIFIER_NONBLOCKING` (default ON in source, `!== '0'`) the `--once` stop
// is DEFERRED for as long as this runner's own verifier is in flight: the loop keeps cycling and keeps
// admitting jobs as they arrive, and it stops the moment that verifier settles. With the flag OFF
// `defer` is false on every path, so the loop's stop decisions are today's, byte for byte.
//
// The `shouldHandOff` hand-off is NEVER deferred. That is a correctness rule
// — a runner must execute the landing code main advertises — and the change it is handing off FOR may
// be the queue fix itself, so a runner whose revision main has moved away from stops taking
// immediately, exactly as it always did, and its successor picks up the next job on the new code. The
// staleness alarm stays as the record of a runner that stopped serving stale code long after main
// moved (it is written once, `LAND_STALE_CODE_ALERT_S` after the difference was first seen, and it now
// describes a runner stuck in the exit settle rather than one that was allowed to keep taking).
//
// The revision comparison itself is NOT re-implemented here: `shouldHandOff` (runner-code.js) is the
// one rule — both revisions known and different — and a null ("cannot tell") never stops a runner.
//
// Everything below is per-PROCESS state, like the guard it grew out of: one runner, one observer.

const { boolFlag, intFlag } = require('../env-flags');
const { shouldHandOff } = require('./runner-code');

// How long a runner may serve jobs on landing code that is not main's before it alarms and stops.
const DEFAULT_STALE_ALERT_S = 900;
const STALE_ALARM_EVENT = 'runner_code_stale';
// The one sentence a hand-off has always printed, kept verbatim so a reader (and a log search) sees
// no difference between the immediate hand-off and the deferred one.
const HANDOFF_LINE = 'landing code on main changed; handing off to a runner on the new code';
const UNKNOWN = 'unknown';

// The bound. A non-finite or negative value reads as the source default rather than as "alarm at
// once" or "never": the flag is read the way `lib/landing/queue.js` reads its own (`intFlag`).
function staleAlertSeconds() {
  const value = intFlag('LAND_STALE_CODE_ALERT_S', DEFAULT_STALE_ALERT_S);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_STALE_ALERT_S;
}

// On in source (`!== '0'`), read per call, so `LAND_VERIFIER_NONBLOCKING=0` restores the
// blocking drain loop for the rest of the process's life.
function verifierNonBlocking() {
  return boolFlag('LAND_VERIFIER_NONBLOCKING', true);
}

// The take fields, in one place so the record and the metrics row cannot drift apart.
//
// `mainCodeRev` rides with them: the revision main advertised at this observation, i.e.
// the one this runner was BEHIND. The pair (`runnerCodeRev`, `mainCodeRev`) is the revision delta —
// carried, never re-derived by the reader — and `null` on either side is "cannot tell", exactly as
// `runnerCodeRev` has always meant it. Additive: a caller that knows no main revision records `null`.
function takeFields(startRev, stale, verifierWaitMs, mainRev = null) {
  return { runnerCodeRev: startRev, runnerCodeStale: Boolean(stale), mainCodeRev: mainRev, verifierWaitMs };
}

// One observer per drain run.
//
//   observe(currentRev) -> {
//     fields,  // `runnerCodeRev` / `runnerCodeStale` / `mainCodeRev` / `verifierWaitMs` — spread into the take
//     stop,    // the loop must stop taking (main's landing code moved)
//     alarm,   // ... and this observation is the one that crossed LAND_STALE_CODE_ALERT_S
//     defer,   // ... but the loop may defer it: a verifier of ours is in flight
//     line,    // the progress sentence for the stop (the hand-off line, unchanged)
//   }
//
// `verifierInFlight` is `merge-first.js`'s reading of the ONE verifier run this process may have in
// flight (injected, so this module keeps no require edge to the verifier and a unit test can drive it);
// `appendMetric`/`root` are the alarm row's writer, injected for the same reason.
//
// `successorRejected()` is the hand-off's own precondition, kept HERE (next to the stop
// decision it guards) and answered by `lib/landing/successor-health.js` (which owns the probe, the
// watch, the re-claim and the code red; this module still owns no lease, no spawn and no verifier —
// see its pinned contract in tests/landing-verifier-nonblocking.test.js). `ctx` is the landing context
// the probe runs against; the observer remembers the LAST revision it observed, so the caller never
// has to re-derive what it already asked for.
function createDrainSettle({
  startRev = null,
  ctx = null,
  root = null,
  progress = () => {},
  appendMetric = null,
  verifierInFlight = () => null,
  now = Date.now,
  nowIso = () => new Date(now()).toISOString(),
  successor = null, // injected in a unit test; production uses `successor-health.successorGate(ctx)`
} = {}) {
  let staleSince = null; // when this runner's revision was FIRST seen to be behind main
  let alarmed = false; // the alarm row is written once per process, never once per iteration
  let verifierSince = null; // when the verifier this process is waiting on was first seen in flight
  let logged = null; // the (runner, main) pair the log line last named (the TRANSITION, not every pass)
  let lastRev = null; // the revision the LAST observation compared against (the probe's input)
  let lastStop = false; // ... and its stop decision, so `successorRejected` is a no-op off that path
  let gateRef = null; // the per-root gate, resolved lazily so this module keeps no load-time edge

  // The one place this module reaches the successor gate. `successor` is the unit-test seam; production
  // resolves the same per-root gate the caller's own `successorRejected()` uses, so the synchronous read
  // below and the probe agree by construction. Null (no ctx and no seam) reads as "no rejection".
  function successorGate() {
    if (successor) return successor;
    if (!gateRef && ctx) gateRef = require('./successor-health').successorGate(ctx, { now, progress, staleAlertSeconds });
    return gateRef;
  }

  // Fix 1: does the gate hold a LIVE rejection for exactly this revision? The stop decision is
  // synchronous, so this is the synchronous half of the same memory `successorRejected()` probes with.
  function successorRejectionHolds(currentRev) {
    const held = successorGate();
    return Boolean(held && typeof held.rejectionHolds === 'function' && held.rejectionHolds(currentRev, now()));
  }

  // How long THIS runner has been waiting on its own verifier right now — the wait that used to
  // be visible only inside the drain loop. 0 when no verifier is in flight, and the clock restarts
  // with the next run.
  function verifierWaitMs() {
    if (!verifierInFlight()) {
      verifierSince = null;
      return 0;
    }
    if (verifierSince === null) verifierSince = now();
    return Math.max(0, now() - verifierSince);
  }

  // One loop iteration's decision. Callers reach this once per iteration, whatever the iteration ends
  // up doing (taking a job, or waiting for one) — the measurement this exists for: the revision main
  // advertises is in the runner's own log next to the one it loaded. The line is written when the pair
  // CHANGES (and once at the start), never once per iteration: the question is "did this runner
  // ever see main move", and a 30 s heartbeat would bury the answer in noise.
  function observe(currentRev = null) {
    const pair = `${startRev === null ? UNKNOWN : startRev} ${currentRev === null ? UNKNOWN : currentRev}`;
    if (pair !== logged) {
      logged = pair;
      progress(`landing code revision: runner ${startRev === null ? UNKNOWN : startRev} main ${currentRev === null ? UNKNOWN : currentRev}`);
    }
    const stale = shouldHandOff(startRev, currentRev);
    const waited = verifierWaitMs();
    const fields = takeFields(startRev, stale, waited, currentRev);
    lastRev = currentRev;
    if (!stale) {
      staleSince = null;
      lastStop = false;
      // A deferral belongs to the `--once` stop ONLY (bin/land.js). A runner whose code
      // main has moved away from is never deferred: the change it is handing off for may be the queue
      // fix itself, so it stops here and the successor takes the next job on the new code.
      return { fields, stop: false, alarm: false, defer: verifierNonBlocking() && Boolean(verifierInFlight()), line: null };
    }
    if (staleSince === null) staleSince = now();
    let alarm = false;
    if (!alarmed && now() - staleSince > staleAlertSeconds() * 1000) {
      alarmed = true;
      alarm = true;
      if (typeof appendMetric === 'function' && root) {
        appendMetric(root, {
          event: STALE_ALARM_EVENT,
          jobId: null,
          runnerCodeRev: startRev,
          mainCodeRev: currentRev,
          staleSeconds: Math.round((now() - staleSince) / 1000),
          at: nowIso(),
        });
      }
    }
    // Fix 1. A runner whose successor for THIS revision is a known, not-yet-retryable failure must
    // not stop again on the same observation: the rejection already sent it back into `drain()`, and its
    // new pass advertises main's own revision as `startRev`, so a stop here would break out before drawing
    // a job, reach the finally, read the same remembered rejection (no probe — same revision, inside the
    // window) and re-enter — a loop that takes no job at all. `runnerCodeStale` still says TRUE in the
    // take fields and the ONE stale alarm above is still written: the runner IS stale, it just keeps
    // serving on its own code. When the window expires the stop comes back, the finally re-probes once,
    // and one further re-entry follows — one probe and one re-entry per window, never a spin.
    const rejected = successorRejectionHolds(currentRev);
    lastStop = !rejected;
    return { fields, stop: lastStop, alarm, defer: false, line: lastStop ? HANDOFF_LINE : null };
  }

  // Is the successor this runner is about to hand off to unable to serve? TRUE means the
  // hand-off must NOT happen: the runner keeps the lease, keeps taking jobs, and the reason is already
  // on the fix-request ledger and in the log. False for every caller that is not on a stop path (the
  // probe costs a child process, so it is never paid for a loop that is not handing off) and false
  // whenever the probe is switched off. The probe itself, its one-code-red discipline and its
  // re-probe cadence live in lib/landing/successor-health.js; `deps.successor`/`ctx` are the test
  // seam. Requires are lazy: this module must not gain a load-time edge to the probe (or to the lease
  // and queue it reaches through), and the probe module's own require of this one stays lazy too.
  async function successorRejected() {
    if (!lastStop) return false;
    const gate = successorGate();
    return Boolean(gate && await gate.rejected(lastRev));
  }

  return { observe, verifierWaitMs, staleAlertSeconds, verifierNonBlocking, successorRejected };
}

module.exports = {
  createDrainSettle,
  staleAlertSeconds,
  verifierNonBlocking,
  takeFields,
  DEFAULT_STALE_ALERT_S,
  STALE_ALARM_EVENT,
  HANDOFF_LINE,
};
