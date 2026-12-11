#!/usr/bin/env node
'use strict';

// A `--load` deflake campaign yields to landing post-merge verify, gate and nightly work.
//
// A load campaign can starve the very work it is supposed to be measured beside: two concurrent
// `bash tools/deflake.sh <file> --load` campaigns each run `tools/host-load.js 20` --
// 20 `tools/cpu-burn.js` burners on a 20-core host -- while a landing post-merge verify tries to
// finish on the same host. tools/host-load.js already holds
// the host-wide `host-load` broker token, but NOTHING
// made a campaign yield to a running verify, commit gate or nightly. So the load starved exactly
// the work it was supposed to be measured beside.
//
// This module is the rule (harness code, not a knob): a load campaign (a) does not START while a
// landing verify claim/`tools/test-gate.sh`/`tools/nightly-gate.sh`/`tools/fast-precommit.js` is live
// on this host (`waitUntilClear`, wired by tools/host-load.js C1), and (b) YIELDS its burners while
// one is running, resuming when the host is clear (`createYieldController`, tools/host-load.js C2).
// The yield acts ONLY on host-load.js's own burner children -- this module never signals, pauses
// or kills any other process. Terminate-and-respawn is chosen over SIGSTOP on purpose: a
// SIGSTOPped burner whose parent is then SIGKILLed would stay stopped forever (its 1 Hz orphan
// check never runs), so `pauseBurners` SIGTERMs and `resumeBurners` respawns through the same
// spawn path.
//
// Every input is injectable (`readVerifierClaim` / `listProcesses` / `timers` / `now`), so the
// whole rule is unit-testable with fakes and fixtures -- tests/host-load-yield.test.js spawns no
// verify, gate, nightly, load campaign or burner.
//
// Platform seam: the process table is read through `packages/shared/platform/proc-info.js#listProcesses`
// (which owns the POSIX `ps` call), never a raw `ps` literal here -- `tools/platform-seam-lint.js`
// counts raw primitives outside the seam, and this tree must not add one. That seam is
// ASYNCHRONOUS (`execFile`), so `findBlockers`/`listProcesses` are async: a caller `await`s the
// blockers. The landing claim is read ONLY through the existing
// `packages/ctm/lib/landing/verifier-claim.js` reader, whose `root` argument is the landing
// directory `<git-common-dir>/landing` (`packages/ctm/lib/landing/state.js#landingDir`).

const verifierClaim = require('../packages/ctm/lib/landing/verifier-claim');
const landingState = require('../packages/ctm/lib/landing/state');
const procInfo = require('../packages/shared/platform/proc-info');
const { parentPidOf } = require('./test-broker-context');

const DEFAULT_YIELD_POLL_MS = 5000;
const DEFAULT_WAIT_POLL_MS = 10000;

// The four blocker kinds and the plain-language label `describeBlockers` renders for each.
const KIND_LABEL = Object.freeze({
  'landing-verify': 'landing post-merge verify',
  gate: 'gate',
  nightly: 'nightly',
  precommit: 'pre-commit check',
});

// One definition of "this process argv names that script", used by both the scan and its test. A
// token matches when it IS the relative path or ENDS WITH `/<relative path>`; an absolute
// `/home/x/bin/test-gate.sh` and a bare `tools/test-gate.sh` both match, `tools/test-gate.sh.bak`
// does not.
const SCRIPT_KINDS = Object.freeze([
  { suffix: 'tools/test-gate.sh', kind: 'gate' },
  { suffix: 'tools/nightly-gate.sh', kind: 'nightly' },
  { suffix: 'tools/fast-precommit.js', kind: 'precommit' },
]);

// The real timer globals. Kept as ONE object so `createYieldController` / `waitUntilClear` take an
// injected stand-in and a unit test drives the polls without waiting.
const REAL_TIMERS = { setInterval, setTimeout, clearInterval, clearTimeout };

function stderrLog(line) {
  process.stderr.write(`${line}\n`);
}

// ── landing-verify ──────────────────────────────────────────────────────────────────────────────
// `verifier-claim.js#claimPath(root)` is `<root>/verifier-claim.json`, and every caller passes the
// landing directory (`state.landingDir(cwd)` == `<git-common-dir>/landing`) as `root`.
// `foreignLive(root, pid)` answers the three states this module needs, in one call:
//   * a LIVE claim owned by another pid  -> the record (pid, tip, since);
//   * absent / this pid / a DEAD pid     -> null (stale claims must never wedge a campaign);
//   * a file that exists but will not parse -> `{ unreadable: true }` (OCCUPIED -- never "free").
function defaultReadVerifierClaim(cwd, selfPid) {
  return verifierClaim.foreignLive(landingState.landingDir(cwd), selfPid);
}

function blockerForClaim(claim) {
  if (!claim) return null;
  if (claim.unreadable) return { kind: 'landing-verify', pid: null, detail: 'verifier claim unreadable' };
  return {
    kind: 'landing-verify',
    pid: typeof claim.pid === 'number' ? claim.pid : null,
    detail: `tip=${claim.tip ?? 'null'} since=${claim.since ?? 'unknown'}`,
  };
}

// ── process table ───────────────────────────────────────────────────────────────────────────────
// ASYNC, read-only, through the platform seam (`packages/shared/platform/proc-info.js`) -- the one place
// this tree owns the POSIX `ps -axo pid=,ppid=,lstart=,command=` call. The caller treats a
// rejection as "no process-table blockers" and warns once (never crash the campaign). Each row is
// `{ pid, ppid, startTimeMs, exe, command }`.
function defaultListProcesses() {
  return procInfo.listProcesses();
}

// Only the PROGRAM a process runs counts: argv[0] itself, or argv[1] when argv[0] is an interpreter
// (`bash tools/test-gate.sh`, `node tools/fast-precommit.js`). A path anywhere else in the command line
// is an argument -- `grep -n x tools/test-gate.sh`, `less tools/nightly-gate.sh` -- and is not a gate.
// A name pattern for argv[0], never a shell this module spawns (it spawns nothing).
const INTERPRETER_NAME = /^(?:(?:ba|z|da)?sh|node(?:js)?)$/;

function scriptKindOf(token) {
  for (const { suffix, kind } of SCRIPT_KINDS) {
    if (token === suffix || token.endsWith(`/${suffix}`)) return { kind, token };
  }
  return null;
}

function kindForArgs(args) {
  const tokens = String(args || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const direct = scriptKindOf(tokens[0]);
  if (direct) return direct;
  const program = tokens[0].split('/').pop();
  if (tokens.length > 1 && INTERPRETER_NAME.test(program)) return scriptKindOf(tokens[1]);
  return null;
}

async function processBlockers({ listProcesses, selfPid, ancestorPids, log }) {
  let rows;
  try {
    rows = await listProcesses();
  } catch (error) {
    /* HANDLE: a broken process table yields no gate/nightly/pre-commit blockers and a one-line
       warning; the campaign is never crashed over a probe it does not own (see the header) */
    log(`[host-load] process table scan failed (${(error && error.message) || error}); ignoring gate/nightly/pre-commit`);
    return [];
  }
  const skip = new Set([selfPid, ...(ancestorPids || [])]);
  const blockers = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || skip.has(row.pid)) continue;
    const match = kindForArgs(row.command);
    if (match) blockers.push({ kind: match.kind, pid: row.pid, detail: match.token });
  }
  return blockers;
}

// Every reason NOT to start/keep running the load campaign right now, as `{ kind, pid, detail }`:
//   * `landing-verify` -- a live foreign landing verifier claim, or an unreadable one;
//   * `gate` / `nightly` / `precommit` -- a live process whose argv names the matching script,
//     excluding this process (`selfPid`) and its own ancestry (`ancestorPids`).
// ASYNC because the process-table seam is (see the header); a caller `await`s it.
async function findBlockers({
  cwd = process.cwd(),
  readVerifierClaim = defaultReadVerifierClaim,
  listProcesses = defaultListProcesses,
  selfPid = process.pid,
  ancestorPids = [],
  log = stderrLog,
} = {}) {
  const blockers = [];
  let claim = null;
  try {
    claim = readVerifierClaim(cwd, selfPid);
  } catch (error) {
    /* HANDLE: a claim we cannot read at all is reported as a blocker (conservative), never "free" */
    log(`[host-load] verifier claim unreadable (${(error && error.message) || error})`);
    claim = { unreadable: true };
  }
  const claimBlocker = blockerForClaim(claim);
  if (claimBlocker) blockers.push(claimBlocker);
  blockers.push(...await processBlockers({ listProcesses, selfPid, ancestorPids, log }));
  return blockers;
}

// One plain sentence naming every blocker, e.g.
//   `waiting on landing post-merge verify pid=123 tip=abcd1234 since=<ts>; gate pid=456 (tools/test-gate.sh)`
function describeBlockers(blockers) {
  return (Array.isArray(blockers) ? blockers : []).map((blocker) => {
    const label = KIND_LABEL[blocker.kind] || blocker.kind;
    if (blocker.pid === null || blocker.pid === undefined) return `${label} (${blocker.detail})`;
    if (blocker.kind === 'landing-verify') return `${label} pid=${blocker.pid} ${blocker.detail}`;
    return `${label} pid=${blocker.pid} (${blocker.detail})`;
  }).join('; ');
}

// ── yield controller (C2) ───────────────────────────────────────────────────────────────────────
// While the burners run, poll `findBlockers` every `pollMs`. On the FIRST blocked poll pause the
// burners and say so; on the first CLEAR poll after that, resume and say how long we yielded. A
// poll in flight never overlaps the next (`polling` guard), so a slow seam read cannot double-pause
// or double-resume. `yieldedMs` accumulates across every yield and includes an in-progress one.
function createYieldController({
  findBlockers,
  pauseBurners,
  resumeBurners,
  log = stderrLog,
  timers = REAL_TIMERS,
  pollMs = DEFAULT_YIELD_POLL_MS,
  now = Date.now,
} = {}) {
  let handle = null;
  let polling = false;
  let yielded = false;
  let yieldedSince = 0;
  let totalYieldedMs = 0;

  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      let blockers = [];
      try {
        blockers = (await findBlockers()) || [];
      } catch (error) {
        /* HANDLE: a scan failure must not stop the campaign or the poll; retry next tick */
        log(`[host-load] blocker scan failed (${(error && error.message) || error})`);
        blockers = [];
      }
      if (blockers.length > 0) {
        if (!yielded) {
          yielded = true;
          yieldedSince = now();
          pauseBurners();
          log(`[host-load] yielding: ${describeBlockers(blockers)}`);
        }
      } else if (yielded) {
        yielded = false;
        const span = now() - yieldedSince;
        totalYieldedMs += span;
        resumeBurners();
        log(`[host-load] resuming after ${Math.round(span / 1000)}s yielded`);
      }
    } finally {
      polling = false;
    }
  };

  return {
    tick,
    start() {
      if (handle !== null) return;
      /* deadline-exempt: the load campaign's own host-wide yield pace -- an independent poll, not an inner wait derived from a caller's budget */
      handle = timers.setInterval(tick, pollMs);
    },
    stop() {
      if (handle === null) return;
      timers.clearInterval(handle);
      handle = null;
    },
    get yielded() { return yielded; },
    get yieldedMs() { return yielded ? totalYieldedMs + (now() - yieldedSince) : totalYieldedMs; },
  };
}

// ── start refusal (C1) ──────────────────────────────────────────────────────────────────────────
// Resolve the moment a poll finds no blockers. While blocked, log `[host-load] not starting:
// <describe>` the FIRST time and again only when the description CHANGES (so a long wait is one
// line per distinct reason, not one per poll). `signal` (an AbortSignal) ends the wait early when
// host-load.js stops (parent loss / --deadline-ms) so the caller never hangs on a dead campaign.
function waitUntilClear({
  findBlockers,
  log = stderrLog,
  timers = REAL_TIMERS,
  pollMs = DEFAULT_WAIT_POLL_MS,
  signal,
} = {}) {
  return new Promise((resolve) => {
    let handle = null;
    let last = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', settle);
      resolve();
    };
    if (signal) {
      if (signal.aborted) { settle(); return; }
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', settle, { once: true });
    }
    const check = async () => {
      if (settled) return;
      let blockers = [];
      try {
        blockers = (await findBlockers()) || [];
      } catch (error) {
        /* HANDLE: a scan failure must not hang the start; the next poll tries again */
        log(`[host-load] blocker scan failed (${(error && error.message) || error})`);
        blockers = [];
      }
      if (settled) return;
      if (blockers.length === 0) { settle(); return; }
      const text = describeBlockers(blockers);
      if (text !== last) {
        log(`[host-load] not starting: ${text}`);
        last = text;
      }
      /* deadline-exempt: the load campaign's own host-wide start-gate pace -- an independent poll, not an inner wait derived from a caller's budget */
      handle = timers.setTimeout(check, pollMs);
    };
    check();
  });
}

// ── ancestry ────────────────────────────────────────────────────────────────────────────────────
// The chain of parent pids above `pid` (exclusive), stopping at init (<=1), a repeat, or a depth
// cap. The parent probe is `tools/test-broker-context.js#parentPidOf` -- the tree's ONE cross-platform
// ppid reader (the platform seam's /proc reader on Linux, a bounded `ps -o ppid=` otherwise), so
// this module spells no raw primitive. host-load.js passes the result so a campaign started BY a
// gate/nightly never blocks on its own ancestor; `pid` itself is not included (host-load.js skips
// itself via `selfPid`).
function ancestorPids(pid = process.pid, { getParentPid = parentPidOf } = {}) {
  const chain = [];
  let current = pid;
  for (let depth = 0; depth < 64; depth += 1) {
    let parent;
    try {
      parent = getParentPid(current);
    } catch (error) {
      /* HANDLE: a probe failure ends the walk; the caller skips the pids found so far */
      return chain;
    }
    if (!Number.isInteger(parent) || parent <= 1 || chain.includes(parent)) return chain;
    chain.push(parent);
    current = parent;
  }
  return chain;
}

module.exports = {
  findBlockers,
  describeBlockers,
  createYieldController,
  waitUntilClear,
  ancestorPids,
  defaultReadVerifierClaim,
  defaultListProcesses,
  KIND_LABEL,
  SCRIPT_KINDS,
  DEFAULT_YIELD_POLL_MS,
  DEFAULT_WAIT_POLL_MS,
};
