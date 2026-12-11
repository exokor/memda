#!/usr/bin/env node
'use strict';

// The ONE owner of a `--load` campaign's burners, and the
// script that makes a load generator a broker client.
//
// `tools/deflake.sh <file> [n] --load` never starts a burner itself. It starts THIS script,
// which holds the host-wide `host-load` exclusive token (plus the one port-less CPU slot the
// lease declares) for the burners' whole life, and starts them only once that lease is
// granted. At most one campaign per host, because a second campaign waits in the broker's
// fair FIFO instead of stacking more burners than the host has cores (two overlapping campaigns
// were observed to oversubscribe the host).
//
// Every exit path releases. SIGTERM/SIGINT/SIGHUP, losing the parent (1 Hz ppid check,
// the same contract as tools/cpu-burn.js), and -- for a SIGKILL, which no handler can see -- the
// broker's dead-pid reaper plus the burners' own orphan check.
//
// The ONE sanctioned load generator. Run standalone it is
//   node tools/host-load.js <burners> [--deadline-ms N]
// and `--deadline-ms N` bounds the campaign's own lifetime to N ms: expiry ends it through the
// same `stop()` path a signal takes, so the host-wide `host-load` token is ALWAYS released
// (releaseLease) before exit. Without the flag the lifetime is bounded only by the parent, exactly
// as before.
//
// (a past incident where load starved a concurrent verify): the host-wide `host-load` token is
// NOT enough to keep a `--load` campaign from starving the work it loads beside. Two rules, both
// in tools/load-yield.js (a campaign never signals any process it did not spawn):
//   C1 start refusal -- before the broker is asked for the token, and once more right after it is
//      granted (a verify may have started during admission), the campaign waits until no landing
//      post-merge verify, commit gate, nightly or pre-commit check is live on this host.
//   C2 yield while running -- while the burners run, a poll every 5 s pauses them (SIGTERM, then
//      respawn on the same path -- never SIGSTOP; see tools/load-yield.js) for as long as one of
//      those is live, and the campaign reports the unloaded total on exit.
// The broker lease is KEPT across a yield (one campaign per host still holds), and the 1 Hz
// parent-loss watch / `--deadline-ms` bound still end a campaign stuck in either wait.
//
// usage: node tools/host-load.js <burners> [--deadline-ms N]
//   burners: a positive integer (deflake.sh passes one per core); anything else -> exit 2 with
//   usage on stderr. The core count is the caller's: this script never sizes itself from the host,
//   so it stays outside the gate-width allowlist (lint/gate-width.allow.json).
// Stdout carries EXACTLY one line, the readiness handshake tools/deflake.sh blocks on:
//   `[host-load] ready burners=<n> pid=<pid>\n`
// Exit codes: 0 stopped - 2 usage - 3 admission error - 1 any other error (lease released first).

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { HostSlotBroker, hostPortBlockDir, isAdmissionError, formatAdmissionFailure, ADMISSION_EXIT_CODE } = require('./test-slot-broker');
const { findBlockers, createYieldController, waitUntilClear, ancestorPids } = require('./load-yield');

const USAGE = 'usage: node tools/host-load.js <burners> [--deadline-ms N]   (burners: a positive integer)\n';
const PARENT_CHECK_MS = 1000;

// Pure: `process.argv.slice(2)` in, `{ error }` or the resolved plan out. Nothing is spawned,
// nothing is timed and nothing exits -- so a unit test drives the whole grammar in-process
// (tests/cpu-burn-priority.test.js). A duration flag value must be a plain positive integer
// literal, matching tools/bounded.js's own parser.
function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let burners = null;
  let deadlineMs = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--deadline-ms') {
      const raw = args[i + 1];
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return { error: '--deadline-ms must be a positive integer' };
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) return { error: '--deadline-ms must be a positive integer' };
      deadlineMs = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      return { error: `unknown flag ${arg}` };
    } else if (burners === null) {
      if (!/^\d+$/.test(arg)) return { error: 'burners must be a positive integer' };
      const value = Number(arg);
      if (!Number.isSafeInteger(value) || value < 1) return { error: 'burners must be a positive integer' };
      burners = value;
    } else {
      return { error: `unexpected argument ${arg}` };
    }
  }
  if (burners === null) return { error: 'burners is required' };
  return { burners, deadlineMs };
}

const BURNER_PATH = path.join(__dirname, 'cpu-burn.js');

let lease = null;
const children = new Set();
let stopping = false;
let timers = null;
let stopExitCode = 0;
// C1/C2 (tools/load-yield.js): the campaign's own block-admission waits, its yield poll, and the
// abort that ends a C1 wait the moment stop() runs (parent loss / --deadline-ms).
let yieldController = null;
let abortController = null;
let campaignAncestors = [];
// The number of burners a `--load` campaign wants LIVE. A yield empties `children` and this is
// what resumeBurners() respawns, so the campaign always returns to the size the operator asked for.
let burnerCount = 0;
let burnersPaused = false;

// Every current reason (a landing verify claim, a gate, nightly or pre-commit) the campaign should
// not run. `selfPid` and `campaignAncestors` keep the scan from treating this campaign -- or the
// gate/nightly that launched it -- as a blocker against itself.
function currentBlockers() {
  return findBlockers({ cwd: process.cwd(), selfPid: process.pid, ancestorPids: campaignAncestors });
}

function releaseLease() {
  if (!lease) return;
  const held = lease;
  lease = null;
  try {
    // A false return means the removal is retryable and the broker already registered the
    // pending release (test-slot-broker.js _vectorLease); retrying here would race that.
    held.release();
  } catch {
    /* expected: a failed release on the way out never changes the exit code */
  }
}

function finish(exitCode) {
  releaseLease();
  process.exit(exitCode);
}

// The real timer globals this script uses in production. Kept as ONE object so installTimers can
// take an injected stand-in and a unit test drives both timers without waiting or spawning.
const REAL_TIMERS = { setInterval, setTimeout, clearInterval, clearTimeout };

// The campaign's two background timers. Both end the campaign through `stop`:
//   - the 1 Hz parent-liveness poll (the same contract as tools/cpu-burn.js), and
//   - the optional `--deadline-ms N` bound, armed only when the operator supplied it.
function installTimers({
  deadlineMs = null,
  onStop,
  parentPpid,
  ppid = () => process.ppid,
  timers = REAL_TIMERS,
} = {}) {
  if (typeof onStop !== 'function') throw new Error('installTimers: onStop is required');
  const parentWatch = timers.setInterval(() => {
    if (ppid() !== parentPpid) onStop(0);
  }, PARENT_CHECK_MS);
  /* deadline-exempt: the operator's own --deadline-ms campaign bound -- this script is a load ROOT, not an inner wait derived from a caller's budget -- armed at startup and cleared on every stop() path */
  const deadlineWatch = deadlineMs === null ? null : timers.setTimeout(() => onStop(0), deadlineMs);
  return {
    parentWatch,
    deadlineWatch,
    clear() {
      timers.clearInterval(parentWatch);
      if (deadlineWatch !== null) timers.clearTimeout(deadlineWatch);
    },
  };
}

// stop(): SIGTERM each burner still alive, wait until every burner has exited, release the
// lease, exit. A burner's exit is tracked from the moment it is spawned (see runCampaign()), never
// subscribed to here: a group-wide Ctrl-C reaches the burners and this process together, and a
// burner whose 'exit' was already delivered before this handler ran must not be waited for again.
function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  stopExitCode = exitCode;
  if (timers) { timers.clear(); timers = null; }
  // C2: stop the yield poll before tearing the burners down, and end a C1 wait that is holding us
  // before admission, so `--deadline-ms` / parent loss bound the whole campaign (waits included).
  if (yieldController) yieldController.stop();
  if (abortController) abortController.abort();
  const yieldedMs = yieldController ? yieldController.yieldedMs : 0;
  if (yieldedMs > 0) process.stderr.write(`[host-load] yielded total ${Math.round(yieldedMs / 1000)}s\n`);
  // No burners and no lease yet (a stop during the C1 admission wait): exit cleanly.
  if (children.size === 0) { finish(exitCode); return; }
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* expected: a burner that already exited needs no signal */
    }
  }
}

function burnerGone(child) {
  if (!children.delete(child)) return;
  if (stopping && children.size === 0) finish(stopExitCode);
}

// The one spawn path, used at start AND by resumeBurners() after a yield. A child that never
// started (spawn EACCES/ENOENT) reports 'error' and no 'exit'; both feed burnerGone().
function spawnBurners(count) {
  for (let i = 0; i < count; i += 1) {
    const child = spawn(process.execPath, [BURNER_PATH], { stdio: 'ignore' });
    children.add(child);
    child.once('exit', () => burnerGone(child));
    child.once('error', () => burnerGone(child));
  }
}

// C2 pause/resume. Terminate-and-respawn (never SIGSTOP): a SIGSTOPped burner whose parent is then
// SIGKILLed stays stopped forever -- its 1 Hz orphan check never runs -- so pausing SIGTERMs. The
// set is CLEARED so a terminated burner's 'exit' is a no-op in burnerGone() (a yield is not the
// campaign ending) and resumeBurners() spawns a fresh batch through the same path.
function pauseBurners() {
  // A yield poll still in flight when stop() ran must not empty `children` under it: stop() waits
  // for exactly those burners to exit before it releases the lease.
  if (stopping || burnersPaused) return;
  burnersPaused = true;
  for (const child of [...children]) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* expected: a burner that already exited needs no signal */
    }
  }
  children.clear();
}

function resumeBurners() {
  if (stopping || !burnersPaused) return;
  burnersPaused = false;
  spawnBurners(burnerCount);
}

async function runCampaign({ burners }) {
  if (!fs.existsSync(BURNER_PATH)) throw new Error(`missing burner script ${BURNER_PATH}`);
  burnerCount = burners;
  campaignAncestors = ancestorPids(process.pid);
  abortController = new AbortController();
  // C1: do not even ask for the host-wide token while a verify/gate/nightly/pre-commit runs.
  await waitUntilClear({ findBlockers: currentBlockers, signal: abortController.signal });
  if (stopping) return;
  const broker = new HostSlotBroker({
    // `dir` stays the constructor default; the port-block registry is host-wide.
    portBlockDir: hostPortBlockDir(),
    owner: { pid: process.pid, ppid: process.ppid, worktree: process.cwd(), phase: 'deflake-load', burners },
  });
  try {
    lease = await broker.acquire({
      phase: 'deflake-load',
      exclusive: 'host-load',
      // ONE port-less slot for the whole campaign, never N -- burner CPU reaches the other
      // gates only through the existing idle sample, so their floor-1 progress survives.
      resource: { cpuSlots: 1, ports: false, memoryBytes: 64 * 1024 ** 2 },
    });
  } catch (error) {
    if (isAdmissionError(error)) {
      process.stderr.write(`${formatAdmissionFailure('host-load', error)}\n`);
      process.exit(ADMISSION_EXIT_CODE);
    }
    throw error;
  }
  if (stopping) return;
  // C1 (re-check): a verify may have started during admission. Poll once more -- still holding the
  // lease -- and wait again only if one is live now.
  await waitUntilClear({ findBlockers: currentBlockers, signal: abortController.signal });
  if (stopping) return;
  spawnBurners(burners);
  // C2: from here the burners yield to any verify/gate/nightly/pre-commit that starts.
  yieldController = createYieldController({
    findBlockers: currentBlockers,
    pauseBurners,
    resumeBurners,
  });
  yieldController.start();
  // The one and only stdout write: tools/deflake.sh reads exactly this line off a fifo, and no
  // repetition may start before it (no run without its load).
  process.stdout.write(`[host-load] ready burners=${burners} pid=${process.pid}\n`);
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n${USAGE}`);
    process.exit(2);
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(0));
  // Losing the parent ends the campaign exactly like a signal does -- installed before the
  // admission wait, so an orphaned host-load.js queued for the token exits instead of lingering.
  // The optional `--deadline-ms` bound is armed here too, so it is a wall-clock bound on the WHOLE
  // campaign (admission wait included).
  timers = installTimers({ deadlineMs: parsed.deadlineMs, onStop: stop, parentPpid: process.ppid });
  runCampaign(parsed).catch((error) => {
    process.stderr.write(`[host-load] ${(error && error.message) || error}\n`);
    releaseLease();
    process.exit(1);
  });
}

if (require.main === module) main();

module.exports = { parseArgs, installTimers, USAGE };
