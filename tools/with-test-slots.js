#!/usr/bin/env node
'use strict';

// The ONE way a bare `node --test` phase on
// the gate's path claims its own width. No process on the gate's path chooses
// its own concurrency any more -- this wrapper claims up to k host slots from
// tools/test-slot-broker.js's HostSlotBroker, injects the granted count as
// `--test-concurrency=<granted>` (Node's own test runner flag) when the
// wrapped command is a bare `node --test ...` invocation, and just holds the
// slots for any other command (render phases use it that way).
//
//   node tools/with-test-slots.js [--max k] [--phase name]
//     [--exclusive browser|platform-service|package-network]
//     [--admission-ms <n>] [--slot-dir <dir>] -- <command> [args...]
//
// `--max` defaults to the number of `*.test.js` file arguments after `--test`
// (capped by the broker's own capacity) -- release-contracts' 8 files claims
// up to 8 slots, not the whole host; a non-node command (nothing to count)
// defaults to 1. `--max` always wins when given.
//
// --slot-dir is a test-only hermeticity hook (points the broker at a private
// tmp directory instead of the shared $TMPDIR/ctm-memda-test-slots) -- it does
// NOT choose a width, so it is not one of the forbidden env-flag-shaped
// concurrency knobs; it exists solely so tests/with-test-slots.test.js can
// spawn the real CLI without contending with a real host-wide gate run.
//
// --admission-ms sets THIS invocation's broker admission budget (the
// HostSlotBroker `admissionTimeoutMs`, 120 s by default) to the given positive
// safe integer, and nothing else. It exists for one caller: the probe door
// (packages/ctm/lib/lane-probe/sandbox.js), whose OWN deadline (its
// bounded.js `PROBE_DEADLINE_MS`) is shorter than the 120 s default -- so the
// deadline used to kill the wait first and the door recorded `exit 1, timed_out
// 1` with no probe output, a HOST fact recorded as evidence. A probe never
// queues: on a saturated host it must reach the broker's admission expiry well
// inside its own deadline and exit ADMISSION_EXIT_CODE (3) promptly, which the
// door already maps to `slot_busy` with no receipt. No flag = today's behaviour
// byte for byte; a bad value is a usage error (exit 2). Deliberately NOT an
// environment variable (no second flag-shaped knob).

const os = require('node:os');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// resolveExclusiveToken now
// has ONE definition, in the broker module beside the token grammar it must
// satisfy, so tools/test-resource-scheduler.js's `browser` leases and this
// wrapper's `--exclusive browser` land on the same per-worktree token. Still
// re-exported below (tests/with-test-slots.test.js is its named caller).
const { HostSlotBroker, hostPortBlockDir, resolveExclusiveToken, isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure, failurePrimaryExitCode } = require('./test-slot-broker');
// The ONE env->campaign reader now lives in the broker's own part (the broker falls back
// to it for an owner with no explicit campaign), so this wrapper and the broker can never disagree
// about what a deflake campaign's env means. Required from the part directly (like admission-log
// above), because the broker entry re-exports only its published surface.
const { campaignEnvFields } = require('./test-slot-broker/parts/01-project-observed');
const gateCoverage = require('./test-gate-coverage');
const { DESCRIPTOR_ENV, descriptorFromGrant, encodeDescriptor, decodeDescriptor, validateDescriptor, DelegatedSlotBroker } = require('./test-slot-delegation');
const { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV, resolveBrokerContext, contextEnv, gitLayout, readBackgroundYield, backgroundYieldError, familyOf } = require('./test-broker-context');
// The ONE switch is LAND_BROKER_PRIORITY, read at its single published site -- the
// check-in reuses it rather than inventing a second flag or a second default.
const { brokerPriorityEnabled } = require('./test-admission-policy');
const { runProjectTestFiles, resourceRequestFor } = require('./test-runner-adapter');
// The per-phase admission-wait record. A no-op outside a gate (the writer is
// inert unless $CTM_GATE_ADMISSION_LOG is set), so nothing here changes an ordinary invocation.
const admissionLog = require('./test-slot-broker/admission-log');
const testGroupsLib = require('./lib-test-groups');
// The live-data role guard key set (deletion-only), owned by the ONE shared child-env
// builder -- never re-spelled here (the two runners and this
// wrapper must agree on the same names).
const { LIVE_DATA_GUARD_ENV_KEYS } = require('./lib-test-env.js');
// The release-mode SEAM. A root phase run through this wrapper reaches the
// test-runner adapter in-process, and the adapter grades release mode from its `mode`
// argument alone (tools/test-runner-adapter/parts/02-read-delegated.js:383). The CTM and
// Memda runners derive that argument from CTM_TEST_RELEASE_MODE / MEMDA_TEST_RELEASE_MODE
// (packages/ctm/bin/run-test-suite.js:589); this wrapper read neither, so EVERY
// gate-bound root phase reached the adapter as 'development' and a release-mode resume was
// refused ("resume requires release mode"). Reuse the ONE predicate the gate already grades
// release with rather than spelling the pair again.
const { isReleaseRun } = require('./phase-quarantine');

// One browser render shard's resource vector. Measured on real pre-push runs:
// 4.92 cores across 2 shards (~2.5 each, rounded up to 3 slots) and RSS
// 2.9-3.2 GiB per shard. The exclusive browser lease and every extra shard
// admission in test-browser-selection.js claim this same vector.
const BROWSER_SHARD_CPU_SLOTS = 3;
const BROWSER_SHARD_MEMORY_BYTES = 3 * 1024 ** 3;
// Reuses tools/test-process-launcher.js's spawn-and-forward-signals building
// block rather than taking its own `require('node:child_process')` -- that
// file is already the repo's tracked process-role owner for this shape of
// work (release/ownership-registry.json's ctm-process-roles family); this
// file stays a plain slot-claiming wrapper with no process-role surface of
// its own.
const { ChildProcessRegistry, spawnDetachedWithSignalForwarding, PARENT_PROCESS_REGISTRY_ENV } = require('./test-process-launcher');

// Exactly '1' marks this run as a
// BACKGROUND broker tenant -- a warm run yields the host to every foreground
// request waiting (tools/test-admission-policy.js). Anything else, including
// unset, is foreground, and the owner object then carries no `background` key
// at all, so nothing changes at base.
function backgroundOwner(env) {
  return env.CTM_TEST_SLOT_BACKGROUND === '1' ? { background: true } : {};
}

// The check-in interval is the REAL bound on how long a background/nightly holder may
// outstay a refused renewal -- the broker's cap (30 min) can be honoured no faster than the
// holder LOOKS for its intent, and measurement showed the holder never looked at all. 15 s is chosen
// deliberately: it makes the worst-case verify wait `cap + interval` = 30 min + 15 s (0.8% over the
// cap), while a phase of the nightly's own length (~160 min measured) spends ~640 one-`open(2)` probes
// on it -- four a minute, unmeasurable against the render. Smaller only buys a fraction of a second;
// larger makes the interval, not the cap, the number a waiting verify actually feels.
const BACKGROUND_CHECK_INTERVAL_MS = 15_000;
// The bounded grace between the holder's SIGTERM to its OWN child and the SIGKILL backstop.
// SIGTERM is the gentlest thing that genuinely frees the host: tools/test-browser-release.js already traps
// it, stops before its NEXT BIN and exits by itself. A child that ignores it is SIGKILLed after this
// grace, then awaited once more -- still only the holder's OWN child, never another process.
const BACKGROUND_STOP_GRACE_MS = 30_000;

/** The holder's own background identity: the flag the nightly's launch env carries. */
function isBackgroundHolder(env) { return env.CTM_TEST_SLOT_BACKGROUND === '1'; }

// Resolve true when `child` exits (or closes) within `ms`, false when the timer fires first. Every
// listener and timer is removed on the way out, so a check-in neither leaks a handle nor keeps the
// process alive after the child is gone.
function waitForChildExit(child, ms, { setTimeoutImpl, clearTimeoutImpl }) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer = null;
    const onExit = () => { if (timer !== null) clearTimeoutImpl(timer); resolve(true); };
    child.once('exit', onExit);
    child.once('close', onExit);
    timer = setTimeoutImpl(() => {
      try { child.removeListener('exit', onExit); child.removeListener('close', onExit); } catch { /* a child object without removeListener is not ours to repair */ }
      resolve(false);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Stop the holder's OWN child -- and nothing else. SIGTERM its process group (the child is
 * spawned detached, so `-pid` names exactly its own subtree) and wait up to `graceMs`; a child that does
 * not stop is SIGKILLed and awaited once more, so the host is genuinely free before the lease is released.
 * Never signals any other process, never the broker's directory, never a nightly's artifact dirs.
 */
function stopOwnChild(child, {
  graceMs = BACKGROUND_STOP_GRACE_MS, signalProcess = (pid, sig) => process.kill(pid, sig),
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  const pid = Number(child && child.pid);
  if (!Number.isSafeInteger(pid) || pid <= 1) return Promise.resolve({ stopped: false, reason: 'no-child' });
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ stopped: true, reason: 'already-exited' });
  const signal = (sig) => {
    try { signalProcess(-pid, sig); return true; }
    catch { /* expected: the group may already be gone (ESRCH) or the platform has no negative-pid kill --
               fall back to the direct child, and a child that refuses even that is simply recorded unstopped */
      try { child.kill(sig); return true; } catch { /* expected: no way to signal this child at all */ return false; } }
  };
  signal('SIGTERM');
  return waitForChildExit(child, graceMs, { setTimeoutImpl, clearTimeoutImpl }).then((stopped) => {
    if (stopped) return { stopped: true, reason: 'sigterm' };
    signal('SIGKILL');
    return waitForChildExit(child, graceMs, { setTimeoutImpl, clearTimeoutImpl })
      .then((killed) => ({ stopped: killed, reason: killed ? 'sigkill' : 'unstopped' }));
  });
}

/**
 * The BACKGROUND holder's check-in, run for as long as its own child works.
 *
 * While the phase's child runs, poll the broker's OWN directory for a `yield-<tenantId>` intent (the
 * own reader -- never a second protocol, never a second file name). On a hit the holder stops its OWN
 * child (`stopChild`) and rejects with the coded admission outcome (`TEST_RESOURCE_ADMISSION_YIELDED`,
 * exit 3 -> the nightly records INCONCLUSIVE, never FAIL). Nothing is signalled to the broker, to the
 * verifier, or to any other process, and nothing outside the holder's own child is touched.
 *
 * `enabled` false returns the child's own promise untouched, so a foreground holder and a
 * `LAND_BROKER_PRIORITY=0` run are bit-for-bit unchanged.
 */
function runBackgroundCheckIn({
  dir, tenantId, phase = null, requestId = null,
  childResult, getChild = () => null, readIntent = readBackgroundYield, stopChild = stopOwnChild,
  intervalMs = BACKGROUND_CHECK_INTERVAL_MS, graceMs = BACKGROUND_STOP_GRACE_MS,
  enabled = true, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
} = {}) {
  if (!enabled) return childResult;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    // The coded yield outcome, claimed SYNCHRONOUSLY the instant a `yield-<tenantId>`
    // intent is observed -- BEFORE the stop chain's own await. A cooperative yield SIGTERMs the
    // holder's OWN child, so the child exits BECAUSE we stopped it: its own result resolves in the
    // SAME tick as the stop chain, and on the shipped code `childResult.then(resolve)` won that tick
    // -- a stopped render was reported as the child's own exit code 1 (a `rendering-non-soak` FAIL at
    // tools/nightly-gate.sh:418) instead of the coded admission outcome (exit 3 -> INCONCLUSIVE).
    let yieldInitiated = null;
    const settle = (fn, value) => { if (settled) return; settled = true; if (timer !== null) clearIntervalImpl(timer); fn(value); };
    // Once a yield has been initiated the coded admission outcome IS the phase's result, whatever the
    // child's own exit code turns out to be. With no yield the child's own result (or error)
    // passes through untouched, so a genuine nonzero exit is still reported as its real code.
    childResult.then(
      (result) => settle(yieldInitiated ? reject : resolve, yieldInitiated ?? result),
      (error) => settle(yieldInitiated ? reject : resolve, yieldInitiated ?? error),
    );
    const check = () => {
      if (settled) return;
      let intent = null;
      try { intent = readIntent(dir, tenantId, { consume: true, now: now() }); }
      catch { /* expected: an unreadable/racing broker dir is a check-in that found nothing -- the next tick
                 retries; the holder never crashes on a lost intent, it simply keeps its lease one more tick */ intent = null; }
      if (!intent) return;
      // The yield IS the outcome: the child's own code is irrelevant, so a stopped child never
      // becomes a FAIL -- it becomes the coded admission outcome, exactly once. Claiming it here (a
      // synchronous write, before the stop chain's first `await`) is what lets the stop chain and the
      // child's own exit race to the SAME coded outcome instead of the child's raw exit code.
      yieldInitiated = backgroundYieldError({ tenantId, phase, requestId, ageMs: intent.ageMs, capMs: intent.capMs });
      Promise.resolve()
        .then(() => stopChild(getChild(), { graceMs }))
        .then(() => settle(reject, yieldInitiated), () => settle(reject, yieldInitiated));
    };
    timer = setIntervalImpl(check, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Spawn the phase's child and, while it works, run the BACKGROUND holder's check-in
 * beside it. This is `main`'s ONE call site for the phase child, kept out of `main` so the check-in
 * wiring does not grow that (already baselined) function. The child links to the wrapper through the
 * broker descriptor; the raw controller variable is deliberately NOT forwarded, so hermetic test worlds
 * (temp slot dirs, deflake fixtures) cannot enrol as delegates of the live pre-push registry and then
 * delete its files, which made a green gate's closure UNKNOWN.
 * `checkIn` is the injectable seam bag (defaults: the shipped reader/stop/interval), so a test drives a
 * yield with no real process and no real broker directory.
 */
async function runPhaseWithCheckIn({
  command, fallbackEnv, brokerContext, reservation, registry, phase, broker, env, spawnDetached, checkIn = {},
}) {
  const {
    readYieldIntent = readBackgroundYield, stopChild = stopOwnChild,
    intervalMs = BACKGROUND_CHECK_INTERVAL_MS, graceMs = BACKGROUND_STOP_GRACE_MS,
  } = checkIn;
  const childEnv = { ...fallbackEnv, ...contextEnv(brokerContext), [DESCRIPTOR_ENV]: encodeDescriptor(reservation) };
  delete childEnv[PARENT_PROCESS_REGISTRY_ENV];
  // Capture the live child so the check-in can stop exactly IT -- never any other process.
  let liveChild = null;
  const childResult = spawnDetached(command[0], command.slice(1), {
    env: childEnv,
    registry, registryEntry: { id: `wrapper-child-${crypto.randomUUID()}`, executable: path.basename(command[0]), phase },
    onSpawn: (child) => { liveChild = child; },
  });
  return runBackgroundCheckIn({
    dir: broker.dir, tenantId: broker.tenantId, phase, childResult, getChild: () => liveChild,
    readIntent: readYieldIntent, stopChild, intervalMs, graceMs,
    enabled: isBackgroundHolder(env) && brokerPriorityEnabled(env),
  });
}

function parseArgs(argv) {
  // NOTE: unlike its siblings, `admissionMs` has NO default key here -- it is set ONLY when
  // `--admission-ms` was given, so an invocation without the flag returns exactly the object
  // shape it always has ("no flag = today's behaviour, byte for byte").
  const opts = { max: null, phase: null, exclusive: null, slotDir: null, noCache: false, plan: null, gateInvocation: null, resumeFrom: null, command: [] };
  const invalid = (arg) => {
    console.error(`[with-test-slots] invalid argument value: ${arg}`);
    process.exitCode = 2;
    return null;
  };
  let i = 0;
  for (; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') { i += 1; break; }
    let transportKey = null;
    let transportValue;
    if (arg === '--plan' || arg.startsWith('--plan=')) {
      transportKey = 'plan';
      if (arg === '--plan') { transportValue = argv[i + 1]; i += 1; }
      else transportValue = arg.slice('--plan='.length);
    } else if (arg === '--gate-invocation' || arg.startsWith('--gate-invocation=')) {
      transportKey = 'gateInvocation';
      if (arg === '--gate-invocation') { transportValue = argv[i + 1]; i += 1; }
      else transportValue = arg.slice('--gate-invocation='.length);
    } else if (arg === '--resume-from' || arg.startsWith('--resume-from=')) {
      // The prior gate phase's partial receipt to resume from, forwarded to
      // this project's runProjectTestFiles; only a gated release run reuses anything.
      transportKey = 'resumeFrom';
      if (arg === '--resume-from') { transportValue = argv[i + 1]; i += 1; }
      else transportValue = arg.slice('--resume-from='.length);
    }
    if (transportKey) {
      if (typeof transportValue !== 'string' || transportValue.trim().length === 0 || transportValue.startsWith('--')) return invalid(arg);
      if (opts[transportKey] !== null && opts[transportKey] !== transportValue) return invalid(arg);
      opts[transportKey] = transportValue;
      continue;
    }
    if (arg === '--max') { opts.max = Number(argv[i + 1]); i += 1; continue; }
    if (arg === '--phase') { opts.phase = argv[i + 1]; i += 1; continue; }
    if (arg === '--exclusive') { opts.exclusive = argv[i + 1]; i += 1; continue; }
    // This invocation's broker admission budget. A positive safe integer ONLY -- a missing
    // value, a non-integer, zero or a negative is a usage error (exit 2), never a silent default.
    if (arg === '--admission-ms') {
      const raw = argv[i + 1];
      i += 1;
      const value = Number(raw);
      if (typeof raw !== 'string' || raw.trim().length === 0 || !Number.isSafeInteger(value) || value <= 0) return invalid(arg);
      opts.admissionMs = value;
      continue;
    }
    if (arg === '--slot-dir') { opts.slotDir = argv[i + 1]; i += 1; continue; }
    // The deflake receipt campaign this invocation joins. ENV is the SHIPPING path --
    // tools/deflake.sh exports CTM_DEFLAKE_CAMPAIGN_ID/_DEADLINE_AT/_PID once for all N runs -- and
    // these flags are the equivalent explicit path a test or a probe uses. Like --admission-ms, no
    // flag and no env leave the object shape byte-for-byte as it was.
    if (arg === '--campaign') { const raw = argv[i + 1]; i += 1; if (typeof raw !== 'string' || raw.trim().length === 0 || raw.startsWith('--')) return invalid(arg); opts.campaign = raw; continue; }
    if (arg === '--campaign-deadline-at') { const raw = argv[i + 1]; i += 1; const value = Number(raw); if (typeof raw !== 'string' || raw.trim().length === 0 || !Number.isSafeInteger(value) || value <= 0) return invalid(arg); opts.campaignDeadlineAt = value; continue; }
    if (arg === '--campaign-owner-pid') { const raw = argv[i + 1]; i += 1; const value = Number(raw); if (typeof raw !== 'string' || raw.trim().length === 0 || !Number.isInteger(value) || value <= 0) return invalid(arg); opts.campaignOwnerPid = value; continue; }
    // The one opt-out for the green-result cache, forwarded to
    // the root project's runProjectTestFiles call below; default ON.
    if (arg === '--no-cache') { opts.noCache = true; continue; }
    console.error(`[with-test-slots] unknown argument: ${arg}`);
    process.exitCode = 2;
    return null;
  }
  opts.command = argv.slice(i);
  return opts;
}

// The broker-option fragment derived from the wrapper's OWN flags -- today just
// `--admission-ms`. It is a separate helper (not inlined into main) so the frozen `main` stays under
// its file-size budget. `--admission-ms` narrows THIS invocation's broker admission budget (the probe
// door's 20 s, so a saturated host expires inside the probe's own deadline and exits
// ADMISSION_EXIT_CODE, never a deadline kill); absent the flag this returns `{}` and the HostSlotBroker
// constructor's 120 s default (and its 15x hard ceiling) is untouched -- today's behaviour byte for byte.
function brokerOptionsFor(opts) {
  return Number.isSafeInteger(opts?.admissionMs) ? { admissionTimeoutMs: opts.admissionMs } : {};
}

// The `owner.campaign` fragment for a deflake receipt campaign, or `{}` for every
// other invocation (so the owner literal above is unchanged for probes, gates and plain runs). The
// campaign id is stable for the WHOLE campaign and `deadlineAt` is an ABSOLUTE epoch ms, so the
// broker's campaign ticket keeps one identity and one deadline across all N runs. The owner pid is
// the CAMPAIGN shell (tools/deflake.sh `$$`), not this per-run child: it is what keeps the ticket's
// queue row alive between runs. A malformed campaign (no id, no finite deadline) is ignored rather
// than half-applied -- an unbounded wait is the defect being fixed.
function campaignOwnerField(opts, env) {
  // The env half is the broker's OWN reader (moved there so the broker can fall back to it
  // for an owner with no explicit campaign); an explicit flag still wins FIELD BY FIELD, and a
  // malformed campaign is refused whole -- behaviour byte-identical to before the move.
  const fromEnv = campaignEnvFields(env);
  const id = typeof opts?.campaign === 'string' && opts.campaign ? opts.campaign : fromEnv.id;
  const deadlineAt = Number.isSafeInteger(opts?.campaignDeadlineAt) ? opts.campaignDeadlineAt : fromEnv.deadlineAt;
  if (typeof id !== 'string' || id.length === 0 || !Number.isFinite(deadlineAt)) return {};
  const rawPid = Number.isSafeInteger(opts?.campaignOwnerPid) ? opts.campaignOwnerPid : fromEnv.ownerPid;
  const ownerPid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  return { campaign: { id, deadlineAt, ownerPid } };
}

// The child environment a GATED run hands its descendants. The nested pool's
// acquire carries no `--phase` of its own, so the phase this wrapper was invoked with is published
// under admission-log's own key. Outside a gate (no CTM_GATE_ADMISSION_LOG) this is the caller's env
// object VERBATIM -- no copy, no new key -- so an ordinary invocation's child environment is
// byte-for-byte unchanged. A separate helper (like brokerOptionsFor above) so the frozen `main`
// stays under its own budget.
function admissionPhaseEnvFor(env, phase) {
  return admissionLog.resolveLogPath(env) === null
    ? env
    : { ...env, [admissionLog.ADMISSION_PHASE_ENV]: phase };
}

// The ONE client-side admission-wait record -- wall time from just before the
// branch that claims (or inherits) this phase's slots to the moment the grant resolves. A no-op
// outside a gate (recordAdmissionWait is inert without CTM_GATE_ADMISSION_LOG), and recorded for
// EVERY resolving acquire, so a phase that got its slots instantly reads a 0 ms row, not none.
function recordAcquireWait(phase, startedAt, env) {
  admissionLog.recordAdmissionWait({ phase, waitedMs: Date.now() - startedAt, env });
}


// A proof value may in fact BE a real promise (this synchronous boundary must never await one).
// Observing its rejection INTRINSICALLY keeps a rejected proof from surfacing as an unhandled
// rejection, while an arbitrary object's own `then` is never read here: `Promise.prototype.then.call`
// throws for any receiver that is not a genuine promise, and that throw is the expected outcome.
function observeRejectedBoundaryPromise(value) {
  try {
    Promise.prototype.then.call(value, undefined, () => {});
  } catch {
    /* expected: a non-promise receiver cannot be observed; the proof stays unverified regardless */
  }
}

// True iff `command` is `node ... --test ...` (a bare Node test-runner
// invocation) -- the shape whose concurrency this wrapper is allowed to
// inject a flag into. Any other command (npm, a shell, a render harness) just
// gets its slots held, nothing more.
function isNodeTestInvocation(command) {
  if (!command.length) return false;
  if (path.basename(command[0]) !== 'node') return false;
  return command.some((token) => token === '--test');
}

function hasTestConcurrencyArg(command) {
  return command.some((token) => token === '--test-concurrency' || token.startsWith('--test-concurrency='));
}

// The default width, when `--max` is
// not given, is how much work THIS command actually asked for -- the count of
// `*.test.js` file arguments after `--test` (glob already expanded by the
// caller's shell before this process ever sees argv) -- not the whole host's
// capacity. release-contracts names 8 files; it should claim up to 8 slots,
// not all 14. A non-node command (no `--test` files to count) defaults to 1 --
// it holds a slot for itself, nothing more, unless `--max` says otherwise.
function countTestFileArgs(command) {
  if (!isNodeTestInvocation(command)) return 0;
  const testIdx = command.indexOf('--test');
  return command.slice(testIdx + 1).filter((token) => token.endsWith('.test.js')).length;
}

// A reservation is weighted by the file's own lease, not by the
// file count. A lone `child-process` file leases 2 CPU slots (resourceRequestFor)
// for its nested runner; a width-1 reservation made that nested request fail
// ("requests 2 CPU slots but ancestor capacity is 1"). The weight comes from the
// adapter's own classifier, so there is no second source of truth.
function reservationLeaseFor(files, { projectRoot = process.cwd() } = {}) {
  const lease = { cpuSlots: 0, memoryBytes: 0 };
  if (files.length === 0) return lease;
  try {
    const rels = files.map((file) => path.relative(projectRoot, path.resolve(projectRoot, file)).split(path.sep).join('/'));
    const config = testGroupsLib.loadTestGroups('', projectRoot, { files: rels });
    for (const rel of rels) {
      const request = resourceRequestFor(rel, new Set(testGroupsLib.groupsForFile(config, rel)));
      lease.cpuSlots = Math.max(lease.cpuSlots, request.cpuSlots);
      lease.memoryBytes = Math.max(lease.memoryBytes, request.memoryBytes);
    }
  } catch { /* expected: an unclassifiable file keeps the file-count width */ }
  return lease;
}

function reservationWeightFor(files, options) {
  return reservationLeaseFor(files, options).cpuSlots;
}

// Width = an explicit --max, else max(file count, heaviest file weight), clamped
// to [1, capacity].
function reservationWidthFor(files, { projectRoot = process.cwd(), capacity, max } = {}) {
  const width = Number.isFinite(max) && max > 0
    ? max
    : Math.max(files.length, reservationWeightFor(files, { projectRoot }));
  return Math.max(1, Math.min(capacity, width));
}

// A MULTI-file reservation never ends below the heaviest file's own lease. `acquireUpTo` grows only
// while the host is idle, so on a saturated host it can stop at 1 slot; the heavy file's nested runner
// then asks for its full lease and fails ("requests 2 CPU slots but ancestor capacity is 1" -- the
// gate-native-counter fixture's create-memda e2e owner under a loaded host). An idle host keeps the
// opportunistic grant unchanged; a short grant is returned and replaced by ONE atomic weighted request
// of the lease, the same shape the lone-heavy-file branch uses. A null lease (an explicit --max) means
// no floor.
async function flooredReservation(broker, { max, phase, lease }) {
  const grant = await broker.acquireUpTo(max, { phase });
  const floor = Math.min(lease && lease.cpuSlots ? lease.cpuSlots : 0, broker.capacity);
  if (grant.granted >= floor) return grant;
  grant.release();
  const held = await broker.acquire({ phase, resource: { cpuSlots: floor, memoryBytes: (lease && lease.memoryBytes) || 0 } });
  return { granted: held.records.length, slots: [held], resource: held.resource, release: held.release };
}

function testFileArgs(command) {
  if (!isNodeTestInvocation(command)) return [];
  const testIdx = command.indexOf('--test');
  return command.slice(testIdx + 1).filter((token) => token.endsWith('.test.js'));
}

// Hermeticity of the DIRECT test child. The wrapper's
// fallback branch is the ONE launch path that never reaches
// tools/test-fixture.js#createTestFixture -> tools/lib-test-env.js#buildHermeticTestEnv (the explicit
// multi-file selection above does, and that builder DELETES these same keys). A CTM session shell
// exports CTM_PROCESS_ROLE=ctm-server, and packages/agent/brain.js refuses the open at REQUIRE time while
// it is set (packages/shared/sqlite-owner-guard.js, blockedEnv 'CTM_PROCESS_ROLE'), so a focused one-file
// run (`node ./with-test-slots.js -- node --test <file>`, AGENTS.md §Test hygiene) failed the
// WHOLE file before a single test ran. Only a `node --test` invocation is scrubbed: the other
// commands on that branch are the render/browser lanes and `npx playwright test`
// (tools/test-gate.sh:4040,4441,4456,4510, tools/nightly-gate.sh:365, tools/deflake.sh:299), which are
// not test-file runners, and nothing here may prove those children are role-free.
function stripLiveDataGuardEnv(env, command) {
  if (!isNodeTestInvocation(command)) return env;
  for (const key of LIVE_DATA_GUARD_ENV_KEYS) delete env[key];
  return env;
}

function injectTestConcurrency(command, granted) {
  const testIdx = command.indexOf('--test');
  if (testIdx === -1) return command;
  const next = command.slice();
  next.splice(testIdx + 1, 0, `--test-concurrency=${granted}`);
  return next;
}

// The adapter can safely split only the unambiguous form. It deliberately
// rejects every Node flag, globs, outside paths, and non-files: those commands
// retain the old one-child reservation and argv verbatim. A single file has no
// lease to reclaim.
function explicitRootTestFiles(command, cwd = process.cwd(), { allowSingle = false } = {}) {
  if (!isNodeTestInvocation(command) || command.length < (allowSingle ? 3 : 4) || command[1] !== '--test') return null;
  const files = command.slice(2);
  if (files.length < (allowSingle ? 1 : 2) || files.some((file) => file.startsWith('-') || !file.endsWith('.test.js'))) return null;
  const fs = require('node:fs');
  let root;
  let resolved;
  try {
    root = fs.realpathSync(cwd);
    resolved = files.map((file) => fs.realpathSync(path.resolve(root, file)));
    if (resolved.some((file) => { const rel = path.relative(root, file); return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); })) return null;
    if (resolved.some((file) => !fs.statSync(file).isFile())) return null;
  } catch { return null; }
  return resolved;
}

function rootConcurrencyFor(files, opts, descriptor, capacity) {
  const requested = Number.isFinite(opts.max) && opts.max > 0 ? opts.max : files.length;
  const inheritedCapacity = Array.isArray(descriptor?.root?.slots) ? descriptor.root.slots.length : null;
  return Math.max(1, Math.min(files.length, requested, inheritedCapacity || capacity));
}

async function runExplicitRootTests({ opts, files, phase, env, cwd = process.cwd(), runTests = runProjectTestFiles }) {
  // --slot-dir is an explicitly private test world, so it cannot inherit a
  // parent production context even when this wrapper itself runs inside one.
  const brokerEnv = { ...env };
  delete brokerEnv.NODE_TEST_CONTEXT;
  if (opts.slotDir) {
    delete brokerEnv[CONTEXT_ENV];
    delete brokerEnv[DIR_ENV];
    delete brokerEnv[PROTOCOL_ENV];
    delete brokerEnv[DESCRIPTOR_ENV];
  }
  const context = resolveBrokerContext({
    cwd,
    env: brokerEnv,
    owner: { pid: process.pid, ppid: process.ppid },
    ...(opts.slotDir ? { brokerDir: opts.slotDir } : {}),
  });
  // Receipt/output artifacts live outside the disposable run directory. The
  // adapter retains bounded clean output under .output and failure evidence
  // remains addressable from the printed receipt path.
  //
  // A GATED invocation keeps its artifacts INSIDE the
  // invocation directory the gate already owns (mode 0700, one dir per phase,
  // shared by every wrapper call of that phase). That root outlives the gate
  // process on purpose -- the phase's completed.json records this receipt path
  // and tools/test-gate-coverage.js lstat's it AFTER the phase -- so a tmpdir root
  // could never be removed and 1,161 of them leaked in one day. Standalone runs
  // (no --gate-invocation) keep the os.tmpdir() root, unchanged.
  let artifactRoot;
  if (opts.gateInvocation) {
    const artifactParent = path.join(path.resolve(opts.gateInvocation), 'artifacts');
    fs.mkdirSync(artifactParent, { recursive: true, mode: 0o700 });
    artifactRoot = fs.mkdtempSync(path.join(artifactParent, 'run-'));
  } else {
    artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'root-node-test-wrapper-artifacts-'));
  }
  // Every artifact root carries a producer stamp, in BOTH
  // branches, so a stale root left on the host can be attributed to the code
  // that created it -- and its ABSENCE attributes a root to pre-change code.
  // This is attribution, never evidence: result.json is untouched (its digest
  // is gate evidence) and a failed write is reported and ignored.
  try {
    fs.writeFileSync(path.join(artifactRoot, 'producer.json'), JSON.stringify({
      version: 1,
      producer: 'with-test-slots',
      receiptRootPolicy: 2,
      gateInvocation: Boolean(opts.gateInvocation),
      cwd: process.cwd(),
      pid: process.pid,
      createdAt: new Date().toISOString(),
    }));
  } catch (error) {
    console.error(`[with-test-slots] could not write producer.json: ${error?.message || error}`);
  }
  const runRoot = path.join(artifactRoot, 'run');
  fs.mkdirSync(runRoot, { recursive: true });
  try {
    const inherited = decodeDescriptor(brokerEnv[DESCRIPTOR_ENV]);
    const capacity = inherited?.root?.slots?.length || new HostSlotBroker({
      dir: context.brokerDir, owner: { pid: process.pid, ppid: process.ppid, worktree: cwd, phase },
    }).capacity;
    const max = rootConcurrencyFor(files, opts, inherited, capacity);
    const receipt = await runTests({
      project: 'root', projectRoot: cwd, repoRoot: gitLayout(cwd).worktree, files,
      // `resumeMode` is a RESUME-ONLY signal -- it is threaded to
      // test-resume-receipt.planResume and to nothing else. The adapter's GRADING stays on
      // `mode` (its default 'development'), because a gated root phase is not a release run
      // the way a CTM/Memda release runner is: flipping the grading mode here would turn a
      // quarantined row FAIL and an all-SKIPPED file FAIL, which this change must not do.
      // Without the resume signal every gated root phase reached planResume as 'development',
      // so it refused the prior receipt ("resume requires release mode") and the phase re-ran
      // its whole inventory just to reuse what it already had. Same signal the CTM/Memda
      // runners already grade with (tools/phase-quarantine.js isReleaseRun).
      resumeMode: isReleaseRun(brokerEnv) ? 'release' : undefined,
      concurrency: max, lane: phase, runRoot, attempts: 1,
      resultPath: path.join(artifactRoot, 'result.json'), timingsPath: path.join(artifactRoot, 'timings.json'),
      // Same reason as timingsPath above: the quarantine streak cache is runner scratch, so it must
      // not resolve to the adapter's in-tree default (`<projectRoot>/tests/.quarantine-streaks.json`,
      // the `_TEST_QUARANTINE_STREAKS_PATH` fallback in tools/test-runner-adapter/parts/02-read-delegated.js).
      // A gate phase running from inside the judged tree (create-memda-unit et al.) matched its first
      // quarantine entry and then dirtied that tree with the write, and tools/test-browser-release.js
      // refuses a non-clean source worktree. Keep it beside result.json/timings.json under artifactRoot --
      // UNLESS the caller named a persistent store: the landing gate exports ROOT_TEST_QUARANTINE_STREAKS_DIR
      // (lib/landing/gate.js) so root passes accumulate under <landing>/quarantine-streaks/root/ and a root
      // ledger row can auto-release. An unconditional scratch path here left every root streak at 0.
      ...(env.ROOT_TEST_QUARANTINE_STREAKS_PATH || env.ROOT_TEST_QUARANTINE_STREAKS_DIR
        ? {} : { streaksPath: path.join(artifactRoot, 'quarantine-streaks.json') }),
      baseEnv: { ...brokerEnv, ...contextEnv(context) }, quiet: false,
      brokerDir: context.brokerDir,
      // The adapter spreads this into its HostSlotBroker owner, so a
      // background run holds the flag on the same broker that queues its row.
      brokerOwner: { tenantId: context.tenantId, runId: context.runId, role: context.role ?? null, family: context.family ?? familyOf(env), ...backgroundOwner(env) },
      noCache: opts.noCache,
      ...(opts.plan !== null ? { planPath: opts.plan } : {}),
      ...(opts.gateInvocation !== null ? { gateInvocation: opts.gateInvocation } : {}),
      ...(opts.resumeFrom !== null ? { resumeFrom: opts.resumeFrom } : {}),
    });
    return receipt.exitCode;
  } finally {
    // Attempt scratch state is always disposable; receipts and child output are
    // under artifactRoot, where retainCleanOutput applies its bounded policy.
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
}

// child.exitCode for a signal-terminated process, per POSIX convention
// (128 + signal number); falls back to 1 when the signal name is unknown.
function exitCodeForSignal(signalName) {
  const signum = os.constants.signals[signalName];
  return Number.isInteger(signum) ? 128 + signum : 1;
}

// Port blocks come from hostPortBlockDir(), not from the broker dir: the broker dir follows
// the environment, and two gates with different dirs must still exclude each other's ports.
// `--slot-dir` is an explicitly private, hermetic world, so it keeps the co-located default.
async function main(argv = process.argv.slice(2), {
  spawnDetached = spawnDetachedWithSignalForwarding, env = process.env,
  // The ONLY new option, on this existing entry point. Unit callers inject the actual
  // DelegatedSlotBroker with the reviewed pure guard; the CLI and every default caller get the
  // real native backend, and no other path changes.
  createDelegatedBroker = (options) => new DelegatedSlotBroker(options),
  // ONE seam bag for the background check-in (reader, stop, interval), so a test drives
  // a yield with no real process and no real broker directory. Empty -> the shipped behaviour.
  checkIn = {},
} = {}) {
  const opts = parseArgs(argv);
  if (!opts) return;
  if (opts.gateInvocation !== null) opts.gateInvocation = path.resolve(process.cwd(), opts.gateInvocation);
  if (!opts.command.length) {
    console.error('[with-test-slots] usage: with-test-slots.js [--max k] [--phase name] [--exclusive token] [--admission-ms n] -- <command> [args...]');
    process.exitCode = 2;
    return;
  }

  const phase = opts.phase || 'with-test-slots';
  const explicitFiles = !opts.exclusive
    ? explicitRootTestFiles(opts.command, process.cwd(), { allowSingle: opts.gateInvocation !== null })
    : null;
  if (opts.gateInvocation !== null && !explicitFiles) {
    process.stderr.write('[with-test-slots] gate invocation requires an explicit root node --test file selection\n');
    process.exitCode = ADMISSION_EXIT_CODE;
    return;
  }
  if (explicitFiles) {
    try {
      process.exitCode = await runExplicitRootTests({ opts, files: explicitFiles, phase, env: admissionPhaseEnvFor(env, phase) });
    } catch (error) {
      if (opts.gateInvocation !== null && gateCoverage.isGateEvidenceError(error)) {
        process.stderr.write('[with-test-slots] gate invocation evidence is invalid\n');
        process.exitCode = ADMISSION_EXIT_CODE;
        return;
      }
      throw error;
    }
    return;
  }
  // Opaque and single-file commands remain indivisible, but still join the
  // registered root context so staged worktrees never split tenant identity.
  const fallbackEnv = stripLiveDataGuardEnv({ ...admissionPhaseEnvFor(env, phase) }, opts.command);
  delete fallbackEnv.NODE_TEST_CONTEXT;
  if (opts.slotDir) {
    delete fallbackEnv[CONTEXT_ENV];
    delete fallbackEnv[DIR_ENV];
    delete fallbackEnv[PROTOCOL_ENV];
    delete fallbackEnv[DESCRIPTOR_ENV];
  }
  const brokerContext = resolveBrokerContext({ cwd: process.cwd(), env: fallbackEnv,
    owner: { pid: process.pid, ppid: process.ppid }, ...(opts.slotDir ? { brokerDir: opts.slotDir } : {}) });
  const inheritedForRegistry = opts.slotDir ? null : decodeDescriptor(fallbackEnv[DESCRIPTOR_ENV]);
  const registry = new ChildProcessRegistry({ registryPath: path.join(brokerContext.brokerDir, 'process-registries', `wrapper-${process.pid}-${crypto.randomUUID()}.json`), parentRegistries: inheritedForRegistry ? validateDescriptor(inheritedForRegistry).processRegistries : [], controllerParent:fallbackEnv[PARENT_PROCESS_REGISTRY_ENV] });
  const testFiles = testFileArgs(opts.command);
  const broker = new HostSlotBroker({ dir: brokerContext.brokerDir, ...(opts.slotDir ? {} : { portBlockDir: hostPortBlockDir() }),
    ...brokerOptionsFor(opts),
    owner: { pid: process.pid, ppid: process.ppid, worktree: process.cwd(), phase, tenantId: brokerContext.tenantId, runId: brokerContext.runId, role: brokerContext.role ?? null, family: brokerContext.family ?? familyOf(env), processRegistry: registry.ownershipDescriptor(), ...backgroundOwner(env), ...campaignOwnerField(opts, env) } });
  const max = reservationWidthFor(testFiles, { projectRoot: process.cwd(), capacity: broker.capacity, max: opts.max });
  // A bare (non-nested) broker registers its plan -- the same
  // count this call already uses to size the pool (a lint-pool wrapper's
  // script count, or a root test-file count) -- so a small phase gets
  // small-tenant priority in the host-wide queue. Best-effort: a failure
  // here is a fairness hint lost, never a reason to fail the wrapped command.
  if (!inheritedForRegistry && typeof broker.registerTenantPlan === 'function') {
    try { broker.registerTenantPlan({ tenantId: broker.tenantId, remainingFiles: max }); }
    catch { /* expected: best-effort size-class hint */ }
  }

  // --slot-dir is the hermetic test hook: it creates an intentionally private
  // broker world, so it must never borrow an ambient real-host descriptor.
  const inherited = inheritedForRegistry;
  let grant;
  let childReservation;
  // The inherited delegated owner. It is retained the MOMENT the factory returns and drained
  // by the SAME try/finally that owns the borrow, so a refusing/opening borrow can never orphan it.
  let delegatedOwner = null;
  let ownerDrained = false;
  let released = false;
  let guardUncertain = false;
  // A LOGICAL cleanup proof that was observed but did not prove a positive release -- a raw
  // `false`, a throw, or any non-literal-`true` value. It is MONOTONIC and deliberately separate from
  // `guardUncertain` (the retry/close/live observation doubt) and from the eventual `released` flag: a
  // later same-handle retry that heals can never clear it, and a positive raw release still needs a
  // positively clean live proof.
  let cleanupObservedUnverified = false;
  let releaseGrant = null;
  // The wrapper's IN-PROCESS release attempt is tracked separately from the exit-capable public
  // handle: the handle stays repeatable (the exit backstop may retry it after a false), while the
  // wrapper itself attempts it exactly once -- normally, or as the exceptional-setup unwind.
  let releaseAttemptedInProcess = false;

  // --- strict, NON-THROWING proof observation. Each reader keeps the API CALL and every
  // property extraction inside ONE boundary, so a throwing getter, a malformed shape or an
  // unreadable value becomes ordinary local booleans instead of an escaping error: a proof counts
  // only when its shape AND its value are positively clean, and anything else records STICKY
  // uncertainty without ever preventing the next observation. Values are read once; no raw
  // metadata or error text is logged, and no guard is held across an await (there is none here).
  const readSummaryProof = (read) => {
    try {
      const value = read();
      if (!value || typeof value !== 'object') return { readable: false, clean: false };
      // A THENABLE is not a proof: `then` is read ONCE inside this boundary and is NEVER invoked,
      // awaited or assimilated. A genuine promise is additionally observed intrinsically so a rejected
      // proof cannot become an unhandled rejection, while an arbitrary own `then` is never called.
      const then = value.then;
      if (typeof then === 'function') {
        observeRejectedBoundaryPromise(value);
        return { readable: false, clean: false };
      }
      const ok = value.ok;
      const guardPending = value.guardPending;
      const pending = value.pending;
      if (typeof ok !== 'boolean' || typeof guardPending !== 'boolean' || !Array.isArray(pending)) {
        return { readable: false, clean: false };
      }
      return { readable: true, clean: ok === true && guardPending === false && pending.length === 0 };
    } catch {
      return { readable: false, clean: false };
    }
  };
  const readCloseProof = (read) => {
    try {
      const value = read();
      if (!value || typeof value !== 'object') return { readable: false, clean: false, ok: null, reason: null };
      const then = value.then;
      if (typeof then === 'function') {
        observeRejectedBoundaryPromise(value);
        return { readable: false, clean: false, ok: null, reason: null };
      }
      const ok = value.ok;
      const reason = value.reason;
      const recovery = value.recovery;
      // The NESTED recovery is a proof in its own right and can be a thenable too: its `then` is read
      // ONCE here, inside the same boundary, and a thenable nested proof is unknown -- never clean.
      if (recovery && typeof recovery === 'object') {
        const recoveryThen = recovery.then;
        if (typeof recoveryThen === 'function') {
          observeRejectedBoundaryPromise(recovery);
          return { readable: false, clean: false, ok: null, reason: null };
        }
      }
      const recoveryOk = recovery && typeof recovery === 'object' ? recovery.ok : undefined;
      const recoveryGuardPending = recovery && typeof recovery === 'object' ? recovery.guardPending : undefined;
      const recoveryPending = recovery && typeof recovery === 'object' ? recovery.pending : undefined;
      const recoveryReadable = typeof recoveryOk === 'boolean' && typeof recoveryGuardPending === 'boolean' && Array.isArray(recoveryPending);
      return {
        readable: typeof ok === 'boolean',
        ok: typeof ok === 'boolean' ? ok : null,
        reason: typeof reason === 'string' ? reason : null,
        clean: recoveryReadable && recoveryOk === true && recoveryGuardPending === false && recoveryPending.length === 0,
      };
    } catch {
      return { readable: false, clean: false, ok: null, reason: null };
    }
  };
  // Only a REAL delegated owner has a logical proof to read: the private/root/opportunistic paths
  // keep their original success/native/ordinary-cleanup mapping with no invented uncertainty.
  const observeSummaryProof = (read) => {
    if (!delegatedOwner) return;
    const proof = readSummaryProof(read);
    if (!proof.readable || !proof.clean) guardUncertain = true;
  };

  // ONE bounded, FIXED safe release/backstop diagnostic on the synchronous fd-2 path. It carries no
  // release/proof error, argv or path, and a refusing fd 2 can never replace the status decided
  // before it: the fallback status is set first, and this write can never throw.
  const writeReleaseDiagnostic = () => {
    try { fs.writeSync(2, '[with-test-slots] failed to release reservation; retrying at process exit\n'); }
    catch { /* the intended status was already set */ }
  };

  // ONE idempotent public release handle plus its exit backstop, installed the MOMENT a real grant
  // exists -- before any descriptor read, descriptor encoding, log or spawn -- so an exceptional
  // setup failure still unwinds through THIS handle. A refused release keeps the retry backstop.
  const installRelease = () => {
    if (releaseGrant) return releaseGrant;
    releaseGrant = () => {
      if (released) return true;
      let cleanupOk = false;
      try {
        const raw = grant.release();
        // ONLY a REAL delegated owner has a logical proof to read, and that proof counts
        // only as the LITERAL boolean `true` -- `undefined`, `null`, `0`, a string, an object or a
        // thenable are unknown, never a positive release. The private/root/opportunistic paths keep
        // their original `!== false` convention bit-for-bit.
        cleanupOk = delegatedOwner ? raw === true : raw !== false;
        if (delegatedOwner && !cleanupOk) cleanupObservedUnverified = true;
      } catch {
        cleanupOk = false;
        // A throw during the logical release is the SAME sticky doubt as a refuted one.
        if (delegatedOwner) cleanupObservedUnverified = true;
      }
      // A POSITIVE release still needs a positively clean live proof to count as positive. The
      // handle itself stays repeatable (the exit backstop may retry it after a false); `released`
      // is what makes a POSITIVE release idempotent.
      observeSummaryProof(() => delegatedOwner.snapshotRecovery());
      if (cleanupOk) { released = true; return true; }
      // Intended fallback status FIRST, then the bounded diagnostic: neither the refusal text nor a
      // throwing fd 2 may replace it.
      const current = process.exitCode;
      if (current === undefined || current === null || current === 0 || current === '0') process.exitCode = 1;
      writeReleaseDiagnostic();
      return false;
    };
    process.once('exit', releaseGrant);
    return releaseGrant;
  };

  // The ONE bounded in-process pass: the initial attempt of the public handle, plus ONE additional
  // attempt of the SAME handle -- and only when that first attempt really FAILED for a real delegated
  // owner. The flag is set BEFORE the first call, so a throwing release still counts as attempted; the
  // pass is reached from BOTH the child-joined boundary and the exceptional pre-child unwind (the
  // `finally`), and neither can produce a third attempt. The caller still sees the INITIAL result, so
  // the private/root/opportunistic legacy policy is bit-for-bit unchanged: without a delegated owner
  // there is no retry at all, and a refused release keeps its own generic outcome there.
  const attemptInProcessRelease = () => {
    releaseAttemptedInProcess = true;
    const first = releaseGrant();
    if (delegatedOwner && !first) releaseGrant();
    return first;
  };

  // Failed-only retry + ONE close, strictly observed, AFTER the native child settled (or when the
  // borrow never produced one) and BEFORE any outcome is selected. Only a POSITIVE close -- literal
  // `ok === true` with a nested clean recovery -- is accepted; the ordinary `active-loans` refusal is
  // NO LONGER an accepted closure proof, and every other outcome (pending failed claim,
  // malformed/unreadable/absent/thenable proof, throw, active-acquisition) is new suite-publication
  // uncertainty. Successful loans are never released here: that stays the public release handle's job.
  const finalizeDelegatedOwner = () => {
    if (!delegatedOwner || ownerDrained) return;
    ownerDrained = true;
    // All three observations run in this order even when an earlier one faults: retry, then the one
    // close, then the live proof. Each boundary is non-throwing, so nothing here can escape and
    // nothing here can stop the close or the live observation from happening.
    observeSummaryProof(() => delegatedOwner.retryFailedBorrows());
    const close = readCloseProof(() => delegatedOwner.close());
    const positiveClose = close.readable && close.ok === true && close.clean;
    // An untouched successful sibling loan must never be released (or releaseAll'd) to fabricate
    // closure, so a close that refuses for ANY reason -- `active-loans` included -- is not a proof.
    if (!positiveClose) guardUncertain = true;
    // Observed even when an earlier observation failed: the live proof has the last word, and
    // uncertainty recorded here is never healed away.
    observeSummaryProof(() => delegatedOwner.snapshotRecovery());
  };
  const admissionWaitStartedAt = Date.now();
  try {
    if (inherited) {
      // The inherited authority was already validated ABOVE (validateDescriptor, before this try):
      // an unusable inheritance refuses there and never degrades into a root/serial host claim.
      if (opts.exclusive && inherited.exclusive?.name !== resolveExclusiveToken(opts.exclusive)) throw new Error(`nested slot reservation does not inherit exclusive ${resolveExclusiveToken(opts.exclusive)}`);
      delegatedOwner = createDelegatedBroker({ descriptor: inherited, owner: { pid: process.pid, ppid: process.ppid }, env });
      // Opportunistic and SYNCHRONOUS, with the owner's own raw grant/descriptor/resource shapes:
      // the root/chain the owner builds are handed to the child unreshaped.
      grant = delegatedOwner.borrowUpTo({ max, exclusive: opts.exclusive ? resolveExclusiveToken(opts.exclusive) : null });
      installRelease();
      childReservation = grant.descriptor;
    } else if (opts.exclusive) {
      const exclusiveToken = resolveExclusiveToken(opts.exclusive);
      const resource = opts.exclusive === 'browser' ? { cpuSlots: Math.min(BROWSER_SHARD_CPU_SLOTS, broker.capacity), memoryBytes: BROWSER_SHARD_MEMORY_BYTES } : undefined;
      const held = await broker.acquire({ phase, exclusive: exclusiveToken, resource });
      grant = { granted: 1, slots: [held], resource: held.resource, release: held.release };
      installRelease();
      childReservation = descriptorFromGrant({ dir: broker.dir, grant, owner: held.records[0].record });
    } else if (!(Number.isFinite(opts.max) && opts.max > 0) && reservationWeightFor(testFiles) > testFiles.length) {
      // A lone heavy file: its own lease is wider than the file count, so the reservation is ONE
      // atomic weighted request (as the browser shard's is), never an opportunistic growth that a
      // contended or loaded host can leave at 1 slot under the nested lease the file will ask for.
      const lease = reservationLeaseFor(testFiles);
      const held = await broker.acquire({ phase, resource: { cpuSlots: Math.min(lease.cpuSlots, broker.capacity), memoryBytes: lease.memoryBytes } });
      grant = { granted: held.records.length, slots: [held], resource: held.resource, release: held.release };
      installRelease();
      childReservation = descriptorFromGrant({ dir: broker.dir, grant, owner: held.records[0].record });
    } else {
      grant = await flooredReservation(broker, { max, phase, lease: Number.isFinite(opts.max) && opts.max > 0 ? null : reservationLeaseFor(testFiles) });
      installRelease();
      childReservation = descriptorFromGrant({ dir: broker.dir, grant, owner: grant.slots[0].records[0].record });
    }
    recordAcquireWait(phase, admissionWaitStartedAt, env);
    process.stderr.write(`[with-test-slots] ${phase}: ${grant.granted}/${max} slots (capacity ${broker.capacity})\n`);

    let command = opts.command;
    if (isNodeTestInvocation(command) && !hasTestConcurrencyArg(command)) {
      command = injectTestConcurrency(command, grant.granted);
    }

    // Spawn the phase child and, for a BACKGROUND holder only, run the check-in
    // beside it (see runPhaseWithCheckIn); a foreground holder and a `LAND_BROKER_PRIORITY=0` run are
    // bit-for-bit unchanged.
    const result = await runPhaseWithCheckIn({
      command, fallbackEnv, brokerContext, reservation: childReservation, registry, phase, broker, env, spawnDetached, checkIn,
    });
    // The ONE bounded in-process pass (see the helper): the initial attempt plus -- only when that
    // first LOGICAL attempt did not prove a positive release -- ONE additional attempt of the SAME
    // public handle. It runs after the child joined (never while it is alive) and stays DISTINCT from
    // the wrapper's own exit backstop, which is the only thing that may retry a retained failure at
    // natural process exit. `cleanupOk` is that pass's INITIAL result, exactly as before.
    const cleanupOk = attemptInProcessRelease();
    // Finalization runs AFTER the child joined and BEFORE any outcome is selected, so a proof that
    // is lost during retry/close is observed while the status is still open.
    finalizeDelegatedOwner();
    if (result.error) {
      process.stderr.write(`[with-test-slots] failed to spawn: ${result.error.message}\n`);
      process.exitCode = 1;
    } else if (guardUncertain || cleanupObservedUnverified) {
      // ONLY an otherwise-successful run becomes the shared admission exit3. A positively
      // observed native outcome keeps this entry point's existing mapping, and the uncertainty was
      // OBSERVED, so a later healed retry can never demote it back to a success code.
      const native = result.signal ? exitCodeForSignal(result.signal) : (result.code === null || result.code === undefined ? 1 : result.code);
      process.exitCode = native === 0 ? ADMISSION_EXIT_CODE : native;
    } else {
      // Every proof was positively clean for a delegated owner (a non-`true` logical release would have
      // set the monotonic doubt above), so the native outcome is reported unchanged. The ROOT/physical
      // path keeps its legacy generic `1` for a raw cleanup failure -- that policy is unchanged.
      process.exitCode = cleanupOk ? (result.signal ? exitCodeForSignal(result.signal) : (result.code === null ? 1 : result.code)) : 1;
    }
  } finally {
    // The native child has already joined above (or the borrow never produced one). An exceptional
    // pre-child failure unwinds through the SAME bounded pass as the child-joined boundary -- the
    // INITIAL attempt plus the ONE extra attempt of the SAME public handle when that first attempt
    // failed -- and the owner is still finalized, without masking the exact primary error (including a
    // frozen or falsy one). This is the ONLY place the pass is reached on that path.
    // Unwind only if the wrapper never attempted the release in-process: a normal release (positive
    // OR refused, and the refused case already includes the bounded retry) counts as the attempt, and
    // the exit backstop above owns any later retry of the SAME public handle at natural exit.
    if (releaseGrant && !releaseAttemptedInProcess) { try { attemptInProcessRelease(); } catch { /* never masks the primary */ } }
    try { finalizeDelegatedOwner(); } catch { /* never masks the primary */ }
  }
}

// The wrapper's process-level failure projection. An admission or
// infrastructure primary keeps the broker's own fixed text and the INCONCLUSIVE
// exit ONLY while the aborted run recorded no FAIL row; a recorded FAIL row
// (carried on `error.receipt` by tools/test-process-launcher.js) leaves as the FAIL
// exit (1), never hidden behind the "no test failed" INCONCLUSIVE grading. One
// `write` seam so the mapping is asserted directly without touching real stderr.
function reportWrapperFailure(error, { write = (line) => console.error(line) } = {}) {
  const admission = isAdmissionError(error);
  write(admission ? formatAdmissionFailure('with-test-slots', error) : `[with-test-slots] fatal: ${error && error.stack || error}`);
  return admission ? failurePrimaryExitCode(error) : 1;
}

if (require.main === module) {
  // The broker is the one choke point every brokered `node --test` goes through
  // (agents included), so the CLI lowers its own OS priority here, before it spawns a single test
  // child -- every child inherits it and CTM's main thread wins the CPU on a loaded box. Only the
  // CLI: the exported `main` (unit callers) never renices a caller's process. Non-throwing, never
  // raises priority (tools/background-priority.js).
  require('./background-priority').lowerOwnPriority();
  main().catch((error) => {
    process.exitCode = reportWrapperFailure(error);
  });
}

module.exports = {
  BROWSER_SHARD_CPU_SLOTS, BROWSER_SHARD_MEMORY_BYTES, main, parseArgs, isNodeTestInvocation, hasTestConcurrencyArg, injectTestConcurrency, countTestFileArgs, reservationLeaseFor, reservationWeightFor, reservationWidthFor, flooredReservation, explicitRootTestFiles, rootConcurrencyFor, runExplicitRootTests, exitCodeForSignal, resolveExclusiveToken, reportWrapperFailure,
  // The check-in, its two deliberate constants, and the identity predicate -- exported so a test
  // asserts the interval, the bounded stop and the coded yield outcome directly.
  BACKGROUND_CHECK_INTERVAL_MS, BACKGROUND_STOP_GRACE_MS, isBackgroundHolder, runBackgroundCheckIn, stopOwnChild,
  // Exported so a test drives the campaign plumbing (flags/env -> owner.campaign) directly.
  campaignOwnerField,
};
