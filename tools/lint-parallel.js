#!/usr/bin/env node
'use strict';

// `npm run lint` in both projects was a single
// 41/19-script `&&` chain -- each script spawned and awaited serially before the next
// started, so one slow lint blocked every lint behind it, and the whole chain blocked
// lint-then-test.js's concurrent test phase (165s serial in CTM). This runs every
// script in the chain across a small worker pool: one script's
// failure never skips another, and output must be reported deterministically in
// CONFIG ORDER, not interleaved by whichever process happens to flush first.
//
// node tools/lint-parallel.js --config <project>/lint/lint-chain.json [--workers N] [--verbose] [--phase name]
//        [--base <rev>] [--only <cmd>]... [--json <path>]
// N defaults to LINT_PARALLEL_WORKERS if set, else the size of ONE host grant of up to
// min(8, script count) port-less slots from the host-wide slot broker (tools/test-slot-broker.js),
// taken once per run -- see the lint-flow note on runPool/main.
// `--only` (repeatable) runs just the named entries, in config order, and `--json` ALSO writes the
// per-entry results to <path>; both exist for tools/lint-changed.js and change nothing
// when absent.

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { HostSlotBroker, hostPortBlockDir, isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure } = require('./test-slot-broker');
const { DESCRIPTOR_ENV, descriptorFromGrant, encodeDescriptor, decodeDescriptor, validateDescriptor, DelegatedSlotBroker } = require('./test-slot-delegation');
const { contextEnv, resolveBrokerContext } = require('./test-broker-context');
const { ChildProcessRegistry } = require('./test-process-launcher');
// The content-keyed result store. Every store rule lives in that module; this file
// only grows by its call sites -- one lookup per entry (before any broker capacity is taken), one
// write per eligible miss, and one extra summary line.
const store = require('./lint-result-store.js');
// The differential verdict compares whole violation lines with the SAME function the
// landing queue and the commit gate's base-red tolerance compare with, so "the same violation" means
// one thing everywhere, and reuses gate-base-red's base-tree materializer so the base lint runs in
// exactly the checkout that tool would have produced. Both are literal relative specifiers: a joined
// repo-root path would name a directory the OSS export does not have (tools/repo-root-join-lint.js).
const failureIdentity = require('../packages/ctm/lib/landing/failure-identity.js');
const { makeTreeMaterializer } = require('./gate-base-red.js');
const { sanitizedGitEnv } = require('./git-test-env.js');
// The phase/lint quarantine contract. The gate names this run's phase via CTM_GATE_PHASE
// (set in tools/test-gate.sh's ctm-lint/memda-lint phase command), and a failing lint whose cmd matches
// a `{file:"phase:<phase>", test:<cmd>}` entry in the ROOT ledger is reported QUARANTINED, not FAIL.
// `--phase` stays the BROKER phase label (a different thing); the gate phase is the env seam.
const quarantineLib = require('./quarantine-lib.js');
const phaseQuarantine = require('./phase-quarantine.js');

// `__dirname` is tools/, so `..` is the repository root -- the same base tools/exemption-expiry-lint.js
// resolves the ROOT ledger from (tests/quarantine.json), never cwd.
const SCRIPT_ROOT = __dirname;
const REPO_ROOT = path.resolve(SCRIPT_ROOT, '..');

// Fixed, test-pinned admission code for the new guard-uncertainty path. A plain Error carrying only
// this code (no cause, no details) is the whole public shape.
const GUARD_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';

// The two fixed caller-specific codes. The native-incomplete Error is an
// ORDINARY Error (CLI1, never an admission failure); the logical release-cleanup Error is this caller's
// typed admission failure (CLI3). Neither carries a raw secondary cleanup value.
const NATIVE_FAILURE_INCOMPLETE_CODE = 'TEST_LINT_NATIVE_FAILURE_INCOMPLETE';
const LOGICAL_RELEASE_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';

// Module-private native provenance, keyed by the result object `runScript` produced. A WeakMap keeps
// the public result schema exactly as it was (`argv,status,stdout,stderr,ms`, plus the exit `signal`
// the result store reads): no provenance field is ever exposed, and a plain injected result
// carries no entry at all -- which reads as UNKNOWN.
const NATIVE_PROVENANCE = new WeakMap();

function guardCleanupError() {
  const error = new Error('lint-parallel: the logical reservation guard could not prove its rollback');
  error.code = GUARD_CLEANUP_CODE;
  return error;
}

function nativeFailureIncompleteError() {
  const error = new Error('lint-parallel: native command failed; sibling results incomplete during cleanup');
  error.code = NATIVE_FAILURE_INCOMPLETE_CODE;
  return error;
}

function logicalReleaseCleanupError() {
  const error = new Error('lint-parallel: logical reservation cleanup is unverified');
  error.code = LOGICAL_RELEASE_CLEANUP_CODE;
  return error;
}

// A RELIABLE native failure is a nonzero status, a signal death or a child error that was latched at
// the terminal event BEFORE any cancellation. An injected result has no latched provenance and is
// therefore never proof, so a cancelled status1 can not be mistaken for an independent failure.
function hasProvenNativeFailure(result) {
  if (!result || typeof result !== 'object') return false;
  const record = NATIVE_PROVENANCE.get(result);
  return Boolean(record && record.beforeCancellation === true);
}

// The standard cancellation error a queued acquisition receives when THIS pool's own abort reaches it.
// Only that positively identified shape may be suppressed as an acquisition consequence; any other
// value -- including any script-stage failure -- keeps its existing primary identity.
function isStandardAbortError(error) {
  if (!error || typeof error !== 'object') return false;
  // The property READS stay inside this one boundary: a hostile or unreadable `name`/`code` getter must
  // never escape this predicate and replace a genuine acquisition rejection. Anything this
  // classification cannot positively read is NOT provably this pool's own standard abort, so it returns
  // false and the genuine primary survives by its exact identity.
  try {
    return error.name === 'AbortError' || error.code === 'ABORT_ERR';
  } catch {
    return false;
  }
}

// --- strict, NON-THROWING proof observation (small private readers, no public API) --------------
// Each reader keeps the API call AND every property extraction inside ONE boundary, so a throwing
// getter, a malformed shape or an unreadable value becomes ordinary local booleans instead of an
// escaping error. A proof counts only when its shape AND value are positively clean; anything else
// records STICKY uncertainty and never prevents the next observation.
function readSummaryProof(read) {
  try {
    const value = read();
    if (!value || typeof value !== 'object') return { readable: false, clean: false };
    const { ok, guardPending, pending } = value;
    if (typeof ok !== 'boolean' || typeof guardPending !== 'boolean' || !Array.isArray(pending)) {
      return { readable: false, clean: false };
    }
    return { readable: true, clean: ok === true && guardPending === false && pending.length === 0 };
  } catch {
    return { readable: false, clean: false };
  }
}

function readCloseProof(read) {
  try {
    const value = read();
    if (!value || typeof value !== 'object') return { readable: false, clean: false, ok: null, reason: null };
    const { ok, reason, recovery } = value;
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
}

function parseArgs(argv) {
  const opts = {
    config: null, workers: null, verbose: false, phase: null, base: null, only: [], json: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') opts.config = argv[++i];
    else if (arg === '--workers') opts.workers = Number(argv[++i]);
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--phase') opts.phase = argv[++i];
    // The differential base. Absent (or LINT_DIFFERENTIAL=0) is today's absolute verdict.
    else if (arg === '--base') opts.base = argv[++i];
    // The two flags tools/lint-changed.js drives this runner with. `--only` is
    // REPEATABLE and names an entry by `argv.join(' ')`; `--json` names the file the per-entry
    // results are ALSO written to. Without either, this run is the run it was before.
    else if (arg === '--only') opts.only.push(argv[++i]);
    else if (arg === '--json') opts.json = argv[++i];
  }
  return opts;
}

const USAGE = '[lint-parallel] usage: lint-parallel.js --config <path> [--workers N] [--verbose] [--phase name] [--base <rev>] [--only <cmd>]... [--json <path>]';

/**
 * `--only <cmd>` narrows the chain to the named entries, IN CONFIG ORDER. A requested
 * command that names no entry of this chain is a usage error, not an empty run: the caller asked for
 * something this chain cannot run, and exiting 0 would silently report "clean" for lint work that
 * never happened. Pure: returns the filtered scripts plus the unmatched requests (in the order they
 * were asked for) so the caller can name them.
 *
 * @param {string[][]} scripts  the chain's entries, in config order
 * @param {string[]}   only     the requested `argv.join(' ')` keys
 * @returns {{scripts: string[][]|null, unknown: string[]}}
 */
function selectEntries(scripts, only) {
  const requested = (Array.isArray(only) ? only : []).map((cmd) => (typeof cmd === 'string' ? cmd : ''));
  if (!requested.length) return { scripts, unknown: [] };
  const known = new Set(scripts.map((argv) => argv.join(' ')));
  const wanted = new Set(requested);
  const unknown = requested.filter((cmd) => !known.has(cmd));
  if (unknown.length) return { scripts: null, unknown };
  return { scripts: scripts.filter((argv) => wanted.has(argv.join(' '))), unknown: [] };
}

/**
 * The per-entry JSON report `tools/lint-changed.js` reads. One row per entry, in config
 * order, with the entry's own verdict (`PASS`/`FAIL`/`PRE-EXISTING`), the violation lines the
 * differential KEPT (`verdict.introduced`; without `--base` -- or for an entry the differential
 * could not compare, which keeps its FAIL -- the entry's own `violationLines`), how many of its
 * lines the base prints too, and the entry's own `remedy`/`doc`. Pure. `format` is the config's own
 * `violationFormat`, read the same way the differential reads it, so an uncompared FAIL's own lines
 * come out in the shape the config declared.
 */
function jsonRows({ results, entries, verdicts, format }) {
  return results.map((result, index) => {
    const cmd = result.argv.join(' ');
    const meta = entries[cmd] || {};
    const verdict = verdicts ? verdicts.get(index) : null;
    const failed = result.status !== 0;
    return {
      cmd,
      status: result.status,
      verdict: !failed ? 'PASS' : (verdict && verdict.preExisting ? 'PRE-EXISTING' : 'FAIL'),
      cached: Boolean(result.cached),
      introduced: verdict ? verdict.introduced : (failed ? violationLinesOf(result, format) : []),
      preExisting: verdict ? verdict.alsoOnBase : 0,
      fix: typeof meta.remedy === 'string' ? meta.remedy : null,
      doc: typeof meta.doc === 'string' ? meta.doc : null,
      ms: typeof result.ms === 'number' ? result.ms : 0,
    };
  });
}

/** Write the JSON report atomically: a temp file in the target directory plus ONE rename. */
function writeJsonReport(file, rows) {
  const target = path.resolve(file);
  const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(rows, null, 2)}\n`);
  fs.renameSync(tmp, target);
}

function loadScripts(configPath) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.scripts) || !parsed.scripts.length) {
    throw new Error(`lint-parallel: ${configPath} declares no scripts`);
  }
  for (const entry of parsed.scripts) {
    if (!Array.isArray(entry) || !entry.length) {
      throw new Error(`lint-parallel: ${configPath} has a malformed script entry: ${JSON.stringify(entry)}`);
    }
  }
  return parsed.scripts;
}

// The per-entry metadata sidecar. `entries` maps `argv.join(' ')` --
// the exact string this runner prints after `PASS `/`FAIL ` -- to `{ remedy, doc? }` (a later change adds
// `inputs`/`editTime`). A chain with no `entries` key is an ordinary chain and behaves exactly as
// before; a reader that cannot find a row prints nothing extra rather than inventing one.
function loadEntries(configPath) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  const entries = parsed.entries;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
  return entries;
}

// The config-level violation-format switch. Absent, or ANY value other than the literal `'path-line'`,
// keeps today's reader (`failureIdentity.violationLines`, the indented `  - <violation>` row). The
// literal `'path-line'` reads BOTH sides of the differential through
// `failureIdentity.pathLineViolationLines` instead, for a config whose lint prints findings at column 0
// (`<path>:<line>: <message>` — tools/lint-model-facts.js and friends), which `violationLines` cannot see
// at all. Read AFTER `loadScripts`, from the same file, so a malformed config has already thrown.
function loadViolationFormat(configPath) {
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return typeof parsed.violationFormat === 'string' ? parsed.violationFormat : null;
}

// For contract tests that used to regex a project's `scripts.lint` `&&` chain: when the
// script delegates to this runner, expand it back into the equivalent `a && b && c`
// string (config order) so "lint X is wired" assertions keep reading the real chain.
function flattenLintScript(lintScript, projectDir) {
  const m = /lint-parallel\.js\s+--config\s+(\S+)/.exec(lintScript || '');
  if (!m) return lintScript || '';
  return loadScripts(path.resolve(projectDir, m[1])).map((argv) => argv.join(' ')).join(' && ');
}

// Each script is spawned with its own buffered stdout/stderr -- never inherited --
// so config-order printing below is deterministic regardless of which script
// actually finishes first.
function runScript(argv, cwd, { env = process.env, signal, registry, registryEntry } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    registry?.register(registryEntry);
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      // Synchronous PRE-spawn refusal: no child exists, so the exact value is the rejection.
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let primary = null;
    let hasPrimary = false;
    let childError = null;
    let nativeBeforeCancellation = false;
    let exitBySignal = null;
    let settled = false;
    const retain = (value) => { if (!hasPrimary) { hasPrimary = true; primary = value; } };
    const abort = () => {
      try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); } catch { /* close still owns resolution */ }
    };
    // Terminal handling is installed the moment the real child exists -- BEFORE any fallible setup --
    // so a post-spawn markSpawned refusal can neither strand the join nor settle the promise early.
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      childError ||= error;
      stderr += `\n${error.stack || error.message}\n`;
      // Latched at the ACTUAL event: an asynchronous spawn error is a native failure, and only a
      // cancellation that had ALREADY happened makes it non-independent.
      if (!signal?.aborted) nativeBeforeCancellation = true;
    });
    child.on('exit', (code, exitSignal) => {
      exitBySignal = exitSignal;
      if ((code !== 0 && code !== null) || exitSignal != null) {
        if (!signal?.aborted) nativeBeforeCancellation = true;
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      // `close` follows stdio closure, so output-owning descendants cannot keep a lease alive after
      // their parent has merely emitted `exit`.
      const result = {
        argv,
        status: childError ? 1 : (code === null ? 1 : code),
        stdout,
        stderr,
        ms: Date.now() - startedAt,
        // The exit signal (or null): a killed process is NOT a verdict about the tree, so the
        // result store refuses to cache one (`lint-result-store.isStorable`). Reported, never hidden.
        signal: exitBySignal,
      };
      NATIVE_PROVENANCE.set(result, { beforeCancellation: nativeBeforeCancellation });
      // registry.finish runs at the REAL close: its own throw becomes this promise's outcome instead
      // of escaping the callback, and it never replaces an earlier retained primary.
      try { registry?.finish(registryEntry.id, { code: result.status }); }
      catch (error) { retain(error); }
      if (hasPrimary) reject(primary);
      else resolve(result);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      registry?.markSpawned(registryEntry.id, child.pid, { pgid: process.platform !== 'win32' ? child.pid : null, detached: process.platform !== 'win32' });
    } catch (error) {
      // Post-spawn setup refusal: the exact primary is retained and the EXISTING cancellation policy
      // runs, but settlement still waits for the real close of the child that exists.
      retain(error);
      abort();
    }
  });
}

// Fixed-size worker pool: `workers` scripts run at a time; a slot is refilled by
// the next queued script the moment it exits -- no run waits for a whole batch, so
// a long-tail script doesn't stall short scripts queued behind it: nothing is
// ever skipped because another script failed.
//
// `retainLease`: the ROOT/injected-broker path takes ONE
// host grant for the whole run, so each worker calls `acquireLease` exactly once --
// before claiming its FIRST script -- and keeps that slot while unclaimed lint work
// remains. The slot is returned the moment its worker finds no unclaimed script left
// (`i >= scripts.length`) or the pool aborts, through the SAME release/observation
// code the default path uses. A long-tail script therefore still never pins finished
// siblings' capacity (the property the fair-admission design wanted),
// and no worker re-enters the host fair queue once per script. With `retainLease`
// false (the default) each script is loaned and returned individually, unchanged.
async function runPool(scripts, cwd, workers, {
  env = process.env,
  runScriptImpl = runScript,
  acquireLease = null,
  registry = null,
  broker = null,
  delegatedOwner = null,
  retainLease = false,
  // The DYNAMIC-WIDTH seam. `growTo` is the width this run asked the host for and
  // `acquireGrowth` takes ONE more slot through the normal WAITING host acquire; both are supplied
  // only for a LANDING run whose first grant came up short (see main()), so a session run keeps
  // today's fixed pool byte for byte. Each slot that arrives while unclaimed scripts remain starts
  // ONE more worker; a slot that arrives after all work is claimed is released at once.
  growTo = null,
  acquireGrowth = null,
} = {}) {
  // Both allocation and the abort controller are declared HERE, before the private closures, but they
  // are ASSIGNED inside the protected lifetime try below -- before any worker is dispatched -- so a
  // failure during pool setup is still owned by the same finalization path.
  let results;
  let abortController;
  // The growth loop's OWN cancellation signal -- a landing run's outstanding request for
  // one more slot. It is created only for a growing run (null for every session pool) and aborted
  // either by the pool's own abort or by the moment every script is claimed.
  let growthAbortController = null;
  // Every fact this pool needs to choose its outcome is tracked SEPARATELY and with an EXPLICIT flag,
  // so a frozen/falsy thrown value, a thrown release, a literal-false release and newly observed
  // guard uncertainty can never collapse into one another.
  let operationPrimary = null;
  let hasOperationPrimary = false;
  let releaseThrown = null;
  let hasReleaseThrown = false;
  let releaseRefused = false;
  let nativeProven = false;
  // The ACTUAL delegated owner's unresolved cleanup facts stay LOCAL to this pool run.
  //   retainedHandles           the same public handles whose release was not proven, retried ONCE
  //                             after every worker settled;
  //   cleanupObservedUnverified STICKY: the first refused/thrown/non-literal-true release keeps this
  //                             pool unqualified even if the bounded retry later heals;
  //   resultIndices             EXPLICIT result availability, never read out of a sparse array's holes.
  const retainedHandles = new Set();
  let cleanupObservedUnverified = false;
  const resultIndices = new Set();
  // Sticky: once the guard could not prove its rollback, a later healed observation never demotes it.
  let guardUncertain = false;
  let next = 0;
  const retain = (value) => { if (!hasOperationPrimary) { hasOperationPrimary = true; operationPrimary = value; } };
  // Only a REAL delegated owner carries a logical proof obligation; the root/injected-broker paths
  // keep their original success/native/ordinary-cleanup mapping with no invented uncertainty.
  const observeSummaryProof = (read) => {
    if (!delegatedOwner) return;
    const proof = readSummaryProof(read);
    if (!proof.readable || !proof.clean) guardUncertain = true;
  };
  // Strict LIVE observation immediately after EVERY same-handle release attempt -- positive, literal
  // false or thrown -- and BEFORE this worker initiates any cancellation. A new unverified proof is
  // recorded here and is STICKY: the final retry/close healing never erases it.
  const observeReleaseProof = () => {
    if (!delegatedOwner) return;
    observeSummaryProof(() => delegatedOwner.snapshotRecovery());
  };
  // Failed-only retry + ONE close, strictly observed, AFTER every worker settled and BEFORE any
  // outcome is selected. All three observations run in this order even when an earlier one faults.
  // Successful loans are never released here -- that stays each worker's own release handle.
  let ownerFinalized = false;
  const finalizeDelegatedOwner = () => {
    if (!delegatedOwner || ownerFinalized) return;
    ownerFinalized = true;
    // Bounded-retry order: ONE retry of each retained failed handle, on the SAME public
    // handle, AFTER every worker settled -- then the existing failed-borrow retry, ONE STRICT successful
    // close and the live recovery read. Every observation runs even when an earlier one faults, and the
    // raw release value never escapes this boundary.
    const retried = new Set();
    for (const held of retainedHandles) {
      if (retried.has(held)) continue;
      retried.add(held);
      try {
        if (held.release() === true) { observeReleaseProof(); continue; }
      } catch { /* the exact thrown value stays private; the sticky fact below already stands */ }
      cleanupObservedUnverified = true;
      observeReleaseProof();
    }
    observeSummaryProof(() => delegatedOwner.retryFailedBorrows());
    const close = readCloseProof(() => delegatedOwner.close());
    const positiveClose = close.readable && close.ok === true && close.clean;
    // Closure must be POSITIVELY successful. A clean `active-loans` refusal is no longer accepted as
    // proof, and a retained successful loan is never implicitly released here.
    if (!positiveClose) guardUncertain = true;
    observeSummaryProof(() => delegatedOwner.snapshotRecovery());
  };
  // The ONE release/observation policy, shared by the default per-script path and the retained
  // whole-run grant path (`retainLease`). The release is observed in its OWN boundary: a thrown value
  // can never escape a worker and fail-fast the whole pool while a held sibling is still running. A
  // refused or throwing release still runs the pool's EXISTING cancellation policy, which is what
  // drains a still-running sibling instead of waiting for it.
  // For an ACTUAL delegated owner only, the LITERAL true is the sole positive raw logical release
  // proof -- false, a throw and undefined all leave the SAME handle retained for the one bounded
  // post-join retry, and the observation is STICKY. The root/injected physical path keeps its existing
  // non-false convention and its existing ordinary cleanup behaviour.
  const releaseLease = (lease) => {
    const strictLogicalProof = Boolean(delegatedOwner);
    let positiveRelease = false;
    // This pool's OWN authority over the SAME public handle is registered BEFORE its first
    // fallible raw release call, so a throwing or refusing call can never leave an unowned loan;
    // the entry is removed ONLY on a positive literal true.
    if (strictLogicalProof) retainedHandles.add(lease);
    try {
      const value = lease.release();
      positiveRelease = strictLogicalProof ? value === true : value !== false;
      if (!positiveRelease) releaseRefused = true;
    } catch (error) {
      if (!hasReleaseThrown) { hasReleaseThrown = true; releaseThrown = error; }
    }
    if (strictLogicalProof && positiveRelease) retainedHandles.delete(lease);
    else if (strictLogicalProof) cleanupObservedUnverified = true;
    // Observed AFTER the same-handle attempt (whatever it did) and BEFORE the cancellation below.
    observeReleaseProof();
    if (releaseRefused || hasReleaseThrown) abortController.abort();
  };
  // Best-effort; never fails the pool over a fairness hint. The property LOOKUP itself is
  // inside this boundary, so a hostile getter cannot escape the worker. Called once per script this
  // worker actually claimed.
  const completeWorkUnitHint = () => {
    try {
      if (broker && typeof broker.completeWorkUnit === 'function') {
        broker.completeWorkUnit({ tenantId: broker.tenantId, count: 1 });
      }
    } catch { /* expected: best-effort size-class hint */ }
  };
  async function workerFor(preLease = null) {
    // `retainLease`: this run's host capacity was granted ONCE, so this worker takes its ONE
    // slot BEFORE claiming its first script and keeps it while unclaimed lint work remains. The slot
    // is returned through `releaseLease` the moment this worker finds no unclaimed script left (the
    // `i >= scripts.length` return below) or the pool aborts -- the outer `finally` -- so a long-tail
    // script still never pins finished siblings' capacity. With `retainLease` false each script is
    // loaned and returned individually inside the loop, unchanged.
    // `preLease` is a slot the GROWTH loop already waited for and handed over; such a
    // worker acquires nothing itself and owns that handed-over lease exactly like its own.
    let retained = preLease || null;
    if (!retained && retainLease && acquireLease) {
      try {
        retained = await acquireLease({ signal: abortController.signal });
      } catch (error) {
        // Same policy as an in-loop acquisition failure: only this pool's own positively identified
        // abort reaching a queued borrow is suppressed; every other value is the exact primary.
        const ownCancelledAcquisition = abortController.signal.aborted === true
          && isStandardAbortError(error);
        if (!ownCancelledAcquisition) {
          retain(error);
          if (!abortController.signal.aborted) abortController.abort();
        }
        return;
      }
    }
    try {
      for (;;) {
        if (abortController.signal.aborted) return;
        const i = next;
        next += 1;
        // The last worker to find no unclaimed script cancels any OUTSTANDING growth
        // request, so a landing pool whose work finished while a slot was still being waited for ends
        // at once instead of waiting out the broker's admission budget for a slot nobody needs.
        if (i >= scripts.length) { growthAbortController?.abort(); return; }
        // On the retained path the worker's ONE run slot is the lease every script it runs carries;
        // on the default path `lease` is this iteration's own loan.
        let lease = retainLease ? retained : null;
        let stage = 'acquire';
        try {
          if (!retainLease) {
            lease = acquireLease ? await acquireLease({ signal: abortController.signal }) : null;
          }
          stage = 'script';
          const scriptEnv = lease?.descriptor
            ? { ...env, [DESCRIPTOR_ENV]: encodeDescriptor(lease.descriptor) }
            : env;
          const result = await runScriptImpl(scripts[i], cwd, { env: scriptEnv, signal: abortController.signal, registry, registryEntry: { id: `lint-${i}-${crypto.randomUUID()}`, executable: path.basename(scripts[i][0]), scriptIndex: i } });
          results[i] = result;
          resultIndices.add(i);
          // An independently observed native failure keeps its identity: a later guard-induced
          // cancellation of a SIBLING can never retroactively make it non-independent.
          if (hasProvenNativeFailure(result)) nativeProven = true;
        } catch (error) {
          // ONLY a positively identified OWN-cancelled acquisition is suppressed: this pool's own abort
          // reaching a queued borrow is a consequence of a failure already selected, never an
          // independent operation primary. Every other value -- and every script-stage failure -- is
          // retained exactly as before.
          const ownCancelledAcquisition = stage === 'acquire'
            && abortController.signal.aborted === true
            && isStandardAbortError(error);
          if (!ownCancelledAcquisition) {
            retain(error);
            if (!abortController.signal.aborted) abortController.abort();
          }
        } finally {
          // Only the default path returns its loan here; the retained run slot is returned once, by
          // this worker's outer `finally`, when it finds no unclaimed script left.
          if (!retainLease && lease) releaseLease(lease);
          completeWorkUnitHint();
        }
      }
    } finally {
      if (retained) releaseLease(retained);
    }
  }
  // The WHOLE body owns finalization, including results allocation and worker setup, and no worker can
  // reject the join -- so every sibling settles before the outcome is selected.
  try {
    results = new Array(scripts.length);
    abortController = new AbortController();
    const poolSize = Math.max(1, Math.min(workers, scripts.length));
    // EVERY created worker promise is retained and joined even if one rejects unexpectedly: the
    // rejection is retained as a possible primary and cancels promptly, but finalization still waits
    // for every sibling, so the owner is never closed over live work.
    const spawnWorker = (preLease = null) => workerFor(preLease).catch((error) => {
      retain(error);
      abortController.abort();
    });
    const workerPromises = Array.from({ length: poolSize }, () => spawnWorker());
    // One outstanding WAITING host request at a time, for the slots the first grant did
    // not cover. It stops as soon as the width is reached, the pool aborts, or every script has been
    // claimed; the workers it starts are joined by THIS promise, so the owner is still never
    // finalized over live work.
    if (growTo && acquireGrowth && growTo > poolSize && scripts.length > poolSize) {
      growthAbortController = new AbortController();
      // ONE cancellation path for both reasons a growth request must be dropped: the pool itself
      // aborted (a failure), or every script was claimed (the worker's own abort above).
      abortController.signal.addEventListener('abort', () => growthAbortController.abort(), { once: true });
      workerPromises.push((async () => {
        const spawned = [];
        let started = poolSize;
        try {
          while (started < Math.min(growTo, scripts.length) && !abortController.signal.aborted) {
            if (next >= scripts.length) return; // every script is claimed: nothing left to widen for
            let lease;
            try {
              lease = await acquireGrowth({ signal: growthAbortController.signal });
            } catch (error) {
              // A request this pool CANCELLED itself (its own abort, or the moment the last script was
              // claimed) is not a failure: the broker rejects a cancelled wait with the standard
              // AbortError.
              if (growthAbortController.signal.aborted === true && isStandardAbortError(error)) return;
              // GROWTH IS OPTIONAL. A refused or timed-out growth acquire
              // -- the broker's own admission timeout / hard ceiling on a saturated host, a physical
              // refusal, anything else -- only STOPS THE WIDENING. It is never retained as a primary
              // and never aborts the pool: the run keeps the workers it has, runs every script to
              // completion and reports ITS verdict. (Before this, a slow growth slot failed the whole
              // admission lint.)
              return;
            }
            // A slot that lands after the work is all claimed -- or after an abort -- is released
            // AT ONCE; it is never held for a worker that would find nothing.
            if (abortController.signal.aborted || next >= scripts.length) { releaseLease(lease); return; }
            started += 1;
            spawned.push(spawnWorker(lease));
          }
        } finally {
          await Promise.all(spawned);
        }
      })());
    }
    await Promise.all(workerPromises);
  } catch (error) {
    retain(error);
  } finally {
    try { finalizeDelegatedOwner(); } catch { /* never masks the primary */ }
  }
  // Caller outcome table, in order:
  // 1. a genuine operation/acquisition/script/start primary is preserved EXACTLY (frozen/falsy included);
  // 2. a positively independent native failure with EVERY requested result available keeps the unchanged
  //    complete native array, whatever the secondary cleanup did;
  // 3. a positively independent native failure with a missing owned-cancelled result is the fixed
  //    ordinary native-incomplete Error (never a sparse array, never admission 3);
  // 4. no native failure but an ever-unverified logical cleanup is this caller's fixed typed admission
  //    failure, even after the bounded retry healed the handle;
  // 5. guard-only uncertainty keeps its existing guard-specific code.
  if (hasOperationPrimary) throw operationPrimary;
  // The new native-complete/native-incomplete precedence belongs to an ACTUAL delegated owner ONLY.
  // A ROOT/injected physical lease keeps its own legacy ordinary cleanup outcome below, unchanged.
  if (delegatedOwner && nativeProven) {
    let complete = true;
    for (let index = 0; index < scripts.length; index += 1) {
      if (!resultIndices.has(index)) { complete = false; break; }
    }
    if (complete) return results;
    throw nativeFailureIncompleteError();
  }
  if (cleanupObservedUnverified) throw logicalReleaseCleanupError();
  if (guardUncertain) throw guardCleanupError();
  if (hasReleaseThrown) throw releaseThrown;
  if (releaseRefused) throw new Error('lint-parallel: failed to release script reservation');
  return results;
}

// The store lives at `<git-common-dir>/lint-results`, SHARED by every worktree of a
// clone, and its key is content over TRACKED files only (`store.entryKey`). Two worktrees at the same
// tracked content -- the normal shape of `git worktree add` branches off one main -- therefore share one
// key even when only ONE of them has its dependencies installed. A lint that crashed on a missing package
// (`acorn/acorn-walk is not installed in <this tree>`, which `store.isEnvCrash` does not match because it
// is not a MODULE_NOT_FOUND) can be stored as a FAIL under that shared key and replayed in the healthy
// worktree, where it passes. A PASS is content-based and
// install-independent, so it is served as before; a FAIL is served only under the SAME worktree that
// wrote it (the `worktree` field `storeMisses` records). A FAIL with no `worktree` field -- written
// before this rule, or by a tool that does not set it -- is a MISS, the safe direction (re-run), and
// exactly what clears an already-poisoned record.
function reuseRecord(record, worktreeId) {
  if (record.status === 0) return true;
  return typeof record.worktree === 'string' && record.worktree === worktreeId;
}

// ONE content-keyed lookup per entry, BEFORE any broker capacity is taken -- a script
// served from the store never enters the host fair queue, which is the whole point of the store:
// 82 broker admissions per run were nothing but queue wait. One `treeSnapshot` serves the whole run:
// `git ls-files -s -z` plus `git status --porcelain=v1 -z --untracked-files=all`. Outside a git work
// tree there is no snapshot, so there is no key and every script runs as today.
// `hits` is keyed by config index; `misses` keeps config order (the pool and the store both need it).
function lookupEntries({ scripts, entries, cwd, snapshot, storeRoot, worktreeId = null }) {
  const hits = new Map();
  const misses = [];
  for (let index = 0; index < scripts.length; index += 1) {
    const argv = scripts[index];
    const meta = entries[argv.join(' ')];
    const key = snapshot && storeRoot
      ? store.entryKey({ argv, cwd, repoRoot: snapshot.root, inputs: meta && meta.inputs, snapshot })
      : null;
    const record = key ? store.readRecord(storeRoot, key) : null;
    if (record && reuseRecord(record, worktreeId)) {
      // A hit is a completed run about this exact tree: the recorded status and ms, and (for a FAIL)
      // the transcript the run printed, so the row and its block read exactly as a live run's did.
      hits.set(index, { argv, status: record.status, stdout: record.stdout, stderr: record.stderr, ms: record.ms, cached: true, key });
    } else {
      // A FAIL another worktree wrote is measured again here rather than replayed; say so, so a
      // run that suddenly re-runs an entry is explained rather than mysterious.
      if (record) {
        console.log(`[lint-parallel] not reusing a FAIL cached by another worktree (${record.worktree || 'unrecorded'}) for ${argv.join(' ')}`);
      }
      misses.push({ index, argv, key });
    }
  }
  return { hits, misses };
}

// The pool claims its scripts in the order it is
// handed them (`runPool`'s own `next` cursor), and that order was config order -- so the longest entry
// of the CTM chain was dispatched LAST, and a greedy 8-worker simulation of the same chain measures a
// much shorter makespan when the same work runs longest-first. `durations` is the store's `<store>/durations.json`
// (`{ "<argv joined by ' '>": { ms, at } }`, see tools/lint-result-store.js).
//
// The rule, exactly: entries WITH history go first, longest first; an entry with no history keeps its
// config position relative to the other no-history entries and runs after every entry that has one;
// equal times keep config order. The result is a permutation of the MISSES' indices -- `misses`
// itself stays in config order, so every row, result index, verdict and exit code is unmoved. Pure.
function dispatchOrder(misses, durations) {
  const measured = misses.map((miss) => {
    const record = durations ? durations[miss.argv.join(' ')] : null;
    return record && typeof record.ms === 'number' && Number.isFinite(record.ms) ? record.ms : null;
  });
  const order = misses.map((_, index) => index);
  order.sort((left, right) => {
    const a = measured[left];
    const b = measured[right];
    if (a !== null && b !== null) return (b - a) || (left - right);
    if (a !== null) return -1;
    if (b !== null) return 1;
    return left - right;
  });
  return order;
}

// The START-order history, resolved from the store DIRECTORY and independent of whether the
// result cache is on -- which entry is slow is not a verdict about the tree, so a run with
// `LINT_RESULT_CACHE=0` still reads the index before dispatch and merges its live times back in.
// Kept out of `main` so its own function-size budget is spent on the run, not on the hint.
function readStartOrder(cwd) {
  const dir = store.storeDir(cwd);
  return { dir, durations: dir ? store.readDurations(dir) : {} };
}

// Only the DISPATCH order changes -- `runMisses` is handed the misses' argvs longest-first, and
// each result is written back to the config position it came from, so `misses` (and therefore
// `results`) stays in config order for every reader. Then this run's LIVE wall times are merged into
// the index: only misses reach here, so a result served from the store never rewrites the history it
// did not measure. Written whenever the store directory resolves, atomically, and never fatally.
async function runInStartOrder(misses, startOrder, runMisses) {
  const order = dispatchOrder(misses, startOrder.durations);
  const runResults = await runMisses(order.map((position) => misses[position].argv));
  for (let offset = 0; offset < order.length; offset += 1) misses[order[offset]].result = runResults[offset];
  if (!startOrder.dir) return;
  const live = misses.filter((miss) => miss.result).map((miss) => ({ argv: miss.argv, ms: miss.result.ms }));
  store.writeDurations(startOrder.dir, store.mergeDurations(startOrder.durations, live));
}

// The abuse case: a result is stored only when the tree it was keyed on is STILL the tree
// the script just ran against. The post-run snapshot is taken once for the whole pool and each miss's
// key is recomputed against it; a key that moved means the entry's inputs changed while it ran, so
// the run may not have read the bytes its pre-run key described and nothing is stored for it. The
// run's own result is reported either way -- only the CACHE entry is refused.
function storeMisses({ misses, entries, cwd, storeRoot, worktreeId = null }) {
  if (!storeRoot || !misses.length) return;
  const post = store.treeSnapshot(cwd);
  if (!post) return;
  for (const miss of misses) {
    if (!miss.key || !miss.result || !store.isStorable(miss.result)) continue;
    const meta = entries[miss.argv.join(' ')];
    const postKey = store.entryKey({ argv: miss.argv, cwd, repoRoot: post.root, inputs: meta && meta.inputs, snapshot: post });
    if (postKey !== miss.key) continue;
    store.writeRecord(storeRoot, miss.key, {
      argv: miss.argv,
      status: miss.result.status,
      ms: typeof miss.result.ms === 'number' ? miss.result.ms : 0,
      stdout: miss.result.stdout || '',
      stderr: miss.result.stderr || '',
      at: new Date().toISOString(),
      // The worktree that MEASURED this entry, so a later worktree of the same
      // clone does not replay its FAIL (`reuseRecord`). `worktreeId` is the head tree's toplevel; the
      // differential's base runs pass null, and JSON.stringify then omits the field.
      worktree: worktreeId,
    });
  }
}

// --- The opportunistic prune ------------------------------------
//
// The store that serves this run also keeps itself bounded, so no session has to remember to run the
// CLI. It happens at most once per hour per store, through a marker file `<store>/.last-prune` that
// holds the last prune's timestamp: the marker is CLAIMED (written) before the walk, so two runs that
// start together cannot both prune, and a run that finds a fresh marker does nothing at all.
const PRUNE_MARKER = '.last-prune';
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
// A store this large is not something a lint run walks synchronously: skip it and say so, loudly
// enough that an operator can run the CLI by hand.
const PRUNE_MAX_ENTRIES = 200000;

/** The marker's timestamp, or NaN when there is no readable marker. Pure. */
function readPruneMarker(marker) {
  try {
    return Number(fs.readFileSync(marker, 'utf8').trim());
  } catch {
    /* expected: the first run of an hour has no marker (or an unreadable one) and prunes */
    return NaN;
  }
}

/**
 * Prune `dir` if this store has not been pruned inside the last hour. The marker is the whole
 * concurrency story: it is written before the walk, so a second run in the same window sees it and
 * returns. Throws only what the marker write itself throws -- the caller reports that one line and
 * keeps the run's own exit code.
 *
 * `maxEntries` is a parameter so the bound itself is testable without 200,000 files on disk.
 */
function opportunisticPrune(dir, now = Date.now(), maxEntries = PRUNE_MAX_ENTRIES) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* expected: a run that stored nothing has no store directory, so there is nothing to prune */
    return;
  }
  if (names.length > maxEntries) {
    console.error(`[lint-parallel] result store prune skipped: ${names.length} entries in ${dir} (over ${maxEntries})`);
    return;
  }
  const marker = path.join(dir, PRUNE_MARKER);
  const last = readPruneMarker(marker);
  if (Number.isFinite(last) && now - last < PRUNE_INTERVAL_MS) return;
  fs.writeFileSync(marker, `${now}\n`);
  store.pruneStore(dir, { now });
}

// The one call site in `main`, kept here so `main`'s own function-size budget (tools/
// file-size-lint.js's export view) is spent on the run, not on store housekeeping. A prune failure
// prints ONE stderr line and never changes lint-parallel's exit code -- the store is an optimization,
// and an optimization that cannot clean up after itself is not a lint verdict.
function pruneStoreAfterRun(storeRoot) {
  if (!storeRoot) return;
  try {
    opportunisticPrune(storeRoot);
  } catch (error) {
    /* REPORT: the store's own housekeeping never decides this run */
    console.error(`[lint-parallel] result store prune failed: ${error && error.message}`);
  }
}

// --- The differential verdict ------------------------------------------------------------------
//
// The differential verdict. A whole-gate lint phase fails on findings the commit never touched, so a
// lint-red main blocks every hooked commit; the post-gate base-red tolerance runs only after every test
// has, and cannot unblock them. With
// `--base <rev>` each FAILING entry is compared line for line against the same entry run on `<rev>`:
// the lines the head run INTRODUCED (head minus base) are the only ones reported, and an entry whose
// every violation line is also red on the base is reported as PRE-EXISTING instead of failing.
//
// The comparison is `failureIdentity.violationLines`, the function gate-base-red.js and the landing
// queue's own classification already use, and the base side is served from the content-keyed result
// store before anything is spawned, so a base lint another session already ran is free.
//
// Fail closed, exactly like gate-base-red: a head run that timed out, was killed by a signal, failed
// to spawn or exited non-zero with NO violation line keeps its FAIL. A crash is never pre-existing.

// Is this run's own outcome proof about the TREE at all? The refusals mirror `store.isStorable` (a
// timed-out, signalled, unspawnable or status-less run is never stored) and gate-base-red's
// inconclusive handling (`lintToleratedOnBase` refuses on `error`/`signal`) -- one rule, read the same
// way on both sides, so a cached result can never disagree with a live one about what a crash is.
function headRunCrashed(result) {
  if (!result || typeof result !== 'object') return true;
  if (result.signal || result.error || result.timedOut || result.killed || result.spawnFailed) return true;
  return typeof result.status !== 'number' || !Number.isInteger(result.status);
}

// The violation rows ONE run's own bytes carry, read through the canonical parser. stdout and stderr
// are read in the order the runner prints them (the entry's transcript, then the runner's own error
// text), exactly as `storeMisses` stored them. `format` is the config's own `violationFormat`: the
// literal `'path-line'` selects the column-0 reader (`failureIdentity.pathLineViolationLines`), and
// every other value (including `null`/absent) keeps today's `failureIdentity.violationLines`. The stored
// bytes are parsed HERE, at read time, so a result served from the content-keyed store is read with the
// SAME reader as a live one -- the store keys on the entry's argv/cwd/inputs/snapshot, never on this
// switch.
function violationLinesOf(result, format) {
  if (!result || typeof result !== 'object') return [];
  const text = `${result.stdout || ''}${result.stderr || ''}`;
  return format === 'path-line'
    ? failureIdentity.pathLineViolationLines(text)
    : failureIdentity.violationLines(text);
}

/** `git rev-parse --verify <rev>^{commit}` as a sha, or null when `<rev>` is not a commit here. */
function resolveCommitSha(dir, rev) {
  const res = spawnSync('git', ['-C', dir, 'rev-parse', '--verify', `${rev}^{commit}`], { encoding: 'utf8', env: sanitizedGitEnv() });
  if (res.error || res.status !== 0) return null;
  const sha = String(res.stdout || '').trim();
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

// The differential's base runs take ONE host grant of their own from the SAME broker the
// head phase took its grant from, and dispatch through the SAME pool with the SAME per-slot lease
// shape -- a base run is a pooled run, never a serialized one, and never a second broker. Slots the
// pool never dispatched are returned here; the slots it did dispatch are released by their own
// workers. An empty list takes NO capacity at all (a warm base is free by construction).
async function runBasePhase({ scripts, cwd, workerCap, phase, env, registry, broker, runScriptImpl }) {
  if (!scripts.length || !broker) return [];
  const grant = await broker.acquireUpTo(Math.min(workerCap, scripts.length), { phase, resource: { ports: false } });
  let cursor = 0;
  const acquireLease = async () => {
    const slot = grant.slots[cursor];
    if (!slot) throw new Error('lint-parallel: base grant exhausted');
    cursor += 1;
    return {
      descriptor: descriptorFromGrant({ dir: broker.dir, grant: { slots: [slot], resource: slot.resource, exclusive: slot.exclusive }, owner: slot.records[0].record }),
      release: slot.release,
    };
  };
  try {
    return await runPool(scripts, cwd, Math.max(1, Math.min(workerCap, scripts.length)), {
      env, runScriptImpl, acquireLease, registry, broker, retainLease: true,
    });
  } finally {
    for (let index = cursor; index < grant.slots.length; index += 1) {
      try { grant.slots[index].release(); } catch { /* never masks the primary */ }
    }
  }
}

/**
 * The differential verdict for one run: which failing entries the base already reds and, for the
 * rest, exactly the lines the head run introduced. Returns `null` when the differential cannot run at
 * all -- an unresolvable base, an unmaterializable tree, an inherited descriptor whose owner is
 * already closed, or a base phase that failed. The caller then reports the absolute verdict, which is
 * FAIL for every failing entry: an unusable differential is never a PASS.
 *
 * @param {object} o
 * @param {string}   o.base       the `--base` revision as given
 * @param {Array}    o.results    the head results, in CONFIG ORDER (cached hits included)
 * @param {object}   o.entries    the chain's per-entry metadata (`loadEntries`)
 * @param {string}   o.cwd        the head run's project directory
 * @param {string}   o.storeRoot  the result store directory, or null
 * @param {number}   o.workerCap  the run's worker cap
 * @param {string}   [o.format]   the config's `violationFormat` (`'path-line'` reads column-0 findings)
 * @param {Function} [o.runScriptImpl]
 * @returns {Promise<{verdicts: Map<number, object>, preExisting: number, rev12: string}|null>}
 */
async function applyDifferential({ base, results, entries, cwd, storeRoot, workerCap, phase, env, registry, broker, runScriptImpl, format }) {
  const own = 'lint-parallel: differential';
  const repoRoot = store.repoTopLevel(cwd);
  if (!repoRoot) {
    console.error(`[${own}] ${cwd} is not inside a git work tree: the FAIL rows below keep their absolute verdict`);
    return null;
  }
  const sha = resolveCommitSha(repoRoot, base);
  if (!sha) {
    console.error(`[${own}] cannot resolve --base ${base}: the FAIL rows below keep their absolute verdict`);
    return null;
  }
  const rev12 = sha.slice(0, 12);
  const comparable = new Map();
  const ids = [];
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (!result || result.status === 0) continue;
    ids.push(index);
    const lines = violationLinesOf(result, format);
    // Fail closed: a run that crashed, was killed or printed no violation line keeps its FAIL --
    // there is nothing to subtract, and an empty violation set is never "a subset of the base's".
    if (headRunCrashed(result)) console.error(`[${own}] ${result.argv.join(' ')}: the head run crashed or was killed; FAIL stays`);
    else if (!lines.length) console.error(`[${own}] ${result.argv.join(' ')}: the head run printed no violation line; FAIL stays`);
    else comparable.set(index, lines);
  }
  if (!ids.length) return { verdicts: new Map(), preExisting: 0, rev12 };
  if (!comparable.size) return { verdicts: new Map(), preExisting: 0, rev12 };
  if (!broker) {
    console.error(`[${own}] this run borrows its capacity from an ancestor reservation, which is closed once the head pool finishes; the FAIL rows below keep their absolute verdict`);
    return null;
  }
  const materializer = makeTreeMaterializer(repoRoot);
  try {
    const tree = await materializer.ensure(sha);
    if (!tree) {
      console.error(`[${own}] cannot materialize base ${rev12}: ${materializer.failure() || 'git worktree add failed'}`);
      return null;
    }
    const snapshot = store.treeSnapshotForRev(tree, sha);
    if (!snapshot) {
      console.error(`[${own}] cannot read the tree of base ${rev12}`);
      return null;
    }
    // The base entry runs in the SAME project directory (relative to the tree root) that the head run
    // used, so its argv, its cwd and its key all describe the same entry of the same project. Both
    // sides are canonicalized first: `git rev-parse --show-toplevel` resolves symlinks, and a cwd
    // spelled through one would otherwise look like a directory outside the tree.
    const baseCwd = path.join(tree, path.relative(repoRoot, fs.realpathSync(cwd)));
    const baseStoreRoot = store.cacheEnabled() ? store.storeDir(tree) : null;
    const found = new Map();
    const misses = [];
    for (const index of comparable.keys()) {
      const argv = results[index].argv;
      const meta = entries[argv.join(' ')];
      const key = snapshot && baseStoreRoot
        ? store.entryKey({ argv, cwd: baseCwd, repoRoot: snapshot.root, inputs: meta && meta.inputs, snapshot })
        : null;
      const record = key ? store.readRecord(baseStoreRoot, key) : null;
      if (record) {
        found.set(index, { argv, status: record.status, stdout: record.stdout, stderr: record.stderr });
        continue;
      }
      misses.push({ index, argv, key });
    }
    if (misses.length) {
      const runResults = await runBasePhase({
        scripts: misses.map((miss) => miss.argv), cwd: baseCwd, workerCap, phase, env, registry, broker, runScriptImpl,
      });
      for (let offset = 0; offset < misses.length; offset += 1) {
        misses[offset].result = runResults[offset];
        found.set(misses[offset].index, runResults[offset]);
      }
      // Store under the BASE tree's key, through the same rule the head phase stores under (a run
      // whose own inputs moved while it ran is reported but not stored).
      storeMisses({ misses, entries, cwd: baseCwd, storeRoot: baseStoreRoot });
    }
    const verdicts = new Map();
    let preExisting = 0;
    for (const [index, headLines] of comparable) {
      const baseResult = found.get(index);
      const baseLines = new Set(violationLinesOf(baseResult, format));
      const introduced = [];
      let alsoOnBase = 0;
      for (const line of headLines) {
        if (baseLines.has(line)) { alsoOnBase += 1; continue; }
        if (!introduced.includes(line)) introduced.push(line);
      }
      if (!introduced.length) {
        preExisting += 1;
        verdicts.set(index, { preExisting: true, introduced: [], alsoOnBase: headLines.length });
        continue;
      }
      verdicts.set(index, { preExisting: false, introduced, alsoOnBase });
    }
    return { verdicts, preExisting, rev12 };
  } finally {
    materializer.cleanup();
  }
}

// A FAIL whose whole transcript is a module-load
// crash printed the entry's remedy under it, so the log read `MODULE_NOT_FOUND` and then told the
// operator to move a literal in a file that was never loaded. DETECTION is `store.isEnvCrash`
// (lint-result-store.js:439 ENV_CRASH -- the one spelling of "this is the host's install, not the
// tree"); these two captures only NAME what could not be found.
const CANNOT_FIND_MODULE = /Cannot find (?:module|package) '([^']+)'/;
const NOT_INSTALLED_PACKAGE = /(\S+) is not installed in \S*node_modules/;

// The specifier (or package) a crashed run could not load, or null when `store.isEnvCrash` said the
// transcript is not an env crash at all. Pure.
function envCrashSpecifier(result) {
  if (!store.isEnvCrash(result)) return null;
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  const missing = CANNOT_FIND_MODULE.exec(text);
  if (missing) return missing[1];
  const notInstalled = NOT_INSTALLED_PACKAGE.exec(text);
  return notInstalled ? notInstalled[1] : 'unknown module';
}

// The directory the chain runs in, relative to the repo root, which is the
// directory an operator has to install the deps in. Above the repo top level (or outside a git work
// tree) there is no relative name, so the directory's own name is the most a reader can act on.
function projectDirName(cwd) {
  const root = store.repoTopLevel(cwd);
  const rel = root ? path.relative(root, cwd) : null;
  if (rel === null || rel.startsWith('..')) return path.basename(cwd);
  return rel || '.';
}

// The per-entry rows, in CONFIG ORDER (a stored result and a live one interleave
// exactly as `results` does), and the counts the summary line reports. `verdicts` is the differential's
// map -- absent without --base, which is today's run -- and a PRE-EXISTING entry prints
// its own row instead of a FAIL row, prints none of its own lines (they are the base's, not this
// run's) and does not count as failed. An entry the differential could not compare keeps the pre-differential
// block: its row, its own transcript, its remedy lines, and its FAIL.
//
// A FAIL whose transcript is an env crash (`envCrashSpecifier`) has no remedy worth printing and
// names the missing install instead.
function reportRows({ results, entries, verdicts, rev12, verbose, cwd = process.cwd(), quarantine = null }) {
  let failed = 0;
  let preExisting = 0;
  let quarantinedPhase = 0;
  let slowest = results[0];
  let projectDir = null;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    const cmd = result.argv.join(' ');
    const verdict = verdicts ? verdicts.get(index) : null;
    const cleared = Boolean(verdict && verdict.preExisting);
    // A FAIL whose cmd matches a `phase:<phase>` entry (the whole-phase `(phase)` sentinel
    // or this exact command) is quarantined -- reported, never counted as failed. A differential
    // clearance (PRE-EXISTING) wins over a quarantine entry: both are non-FAILs, and the diff line is
    // the more informative one. `quarantine.phase` is the gate phase, `quarantine.index` its ledger.
    const quarantineEntry = !cleared && result.status !== 0 && quarantine
      ? quarantineLib.findPhaseQuarantine(quarantine.index, quarantine.phase, cmd)
      : null;
    if (cleared) {
      preExisting += 1;
      console.log(`[lint-parallel] PRE-EXISTING ${cmd} (${verdict.alsoOnBase} line(s) also red on base ${rev12})`);
    } else if (quarantineEntry) {
      quarantinedPhase += 1;
      quarantine.excused = quarantinedPhase;
      console.log(`[lint-parallel] QUARANTINED ${cmd} (${result.ms}ms)`);
      // The entry's own provenance, INDENTED so no gate log parser reads it as a verdict row (same
      // rule as the `cached:` marker below). It names the ledger key and the recorded evidence.
      console.log(`  [quarantine] ${quarantineEntry.file} :: ${quarantineEntry.test} (${quarantineEntry.evidence})`);
    } else {
      console.log(`[lint-parallel] ${result.status === 0 ? 'PASS' : 'FAIL'} ${cmd} (${result.ms}ms)`);
    }
    // A stored result prints its own line under the row it stands for -- the `cached:` marker
    // is INDENTED, so it is neither a verdict row nor the end of this script's block for the gate's
    // log parsers (lib/landing/train.js:853 LINT_ROW, :859 LINT_BLOCK_END; triage.js:668).
    if (result.cached) console.log(`  cached: ${String(result.key).slice(0, 12)}`);
    if (cleared) {
      // This entry introduced nothing: the row above IS its whole block.
    } else if (quarantineEntry) {
      // The failure is excused, so its output is kept only with --verbose (exactly like a PASS row) --
      // the QUARANTINED row and its evidence line above are the whole record otherwise. It never
      // increments `failed`, so the chain's exit code is 0 when nothing else is red.
      if (verbose && result.stdout) console.log(result.stdout);
      if (verbose && result.stderr) console.error(result.stderr);
    } else if (result.status !== 0) {
      failed += 1;
      if (verdict) {
        // Only the lines THIS run introduced, each on its own line, then how many of the
        // run's own lines were left out because the base prints them too. Both are INDENTED, so no
        // gate log parser reads either as a verdict row (train.js:853, triage.js:668).
        for (const line of verdict.introduced) console.log(`  - ${line}`);
        if (verdict.alsoOnBase > 0) console.log(`  (${verdict.alsoOnBase} pre-existing line(s) on base ${rev12} not shown)`);
      } else {
        if (result.stdout) console.log(result.stdout);
        if (result.stderr) console.error(result.stderr);
      }
      // The remedy lands INSIDE this script's output block, on stdout. The gate log
      // parsers are anchored at column 0 (lib/landing/train.js:853 LINT_ROW, :859 LINT_BLOCK_END;
      // triage.js:668 LINT_PASS_ROW), so the indented line is neither a verdict row nor the end of the
      // block, and train.js's detail collector only takes bulleted violation lines -- neither parser
      // sees it at all. A PASS row and an entry-less chain print nothing new.
      //
      // A script that never loaded has no remedy to print -- `deps missing in …` names what the
      // worktree's install is missing INSTEAD, on the same indented line shape. The row above and the
      // failed count are unchanged: the gate still fails, it just names the right cause.
      if (projectDir === null) projectDir = projectDirName(cwd);
      const missing = envCrashSpecifier(result);
      if (missing) {
        console.log(`  deps missing in ${projectDir}: ${missing}`);
      } else {
        const meta = entries[cmd];
        if (meta && typeof meta.remedy === 'string' && meta.remedy) console.log(`  fix: ${meta.remedy}`);
        if (meta && typeof meta.doc === 'string' && meta.doc) console.log(`  doc: ${meta.doc}`);
      }
    } else if (verbose) {
      if (result.stdout) console.log(result.stdout);
      if (result.stderr) console.error(result.stderr);
    }
    if (result.ms > slowest.ms) slowest = result;
  }
  reportPhaseQuarantine(quarantine);
  return { failed, preExisting, quarantinedPhase, slowest };
}

// The gate phase this run belongs to (CTM_GATE_PHASE, set in tools/test-gate.sh's
// ctm-lint/memda-lint phase command) and its root quarantine ledger. Loaded ONCE, only when the gate
// named a phase, and only for a lint phase name -- a run with no phase (a bare `npm run lint`, or a
// test process) reads no ledger and behaves exactly as before. `quarantine.index` is the exact lookup
// map; a release run gets `null`, so RELEASE mode refuses phase quarantine.
function loadPhaseQuarantine(gatePhase = process.env.CTM_GATE_PHASE || null) {
  if (!gatePhase || !phaseQuarantine.isLintPhaseName(gatePhase) || phaseQuarantine.isReleaseRun()) return null;
  const ledgerPath = phaseQuarantine.rootLedgerPath(REPO_ROOT);
  let quarantineData = { entries: [] };
  try {
    quarantineData = quarantineLib.loadQuarantine(ledgerPath);
  } catch (error) {
    // REPORT: a root ledger this run cannot read is loud on stderr and excuses nothing.
    console.error(`[lint-parallel] phase quarantine ledger unreadable (${ledgerPath}): ${error && error.message ? error.message : error}`);
  }
  // Expired phase entries never excuse: quarantine-lib only returns UNEXPIRED entries in
  // `entries`, and the lapsed ones are printed here so the exemption's lapse stays visible.
  const expired = (quarantineData.expired || []).filter((entry) => quarantineLib.isPhaseFile(entry.file) && quarantineLib.phaseNameFromFile(entry.file) === gatePhase);
  for (const line of quarantineLib.expiredLines({ expired })) console.log(line);
  return { phase: gatePhase, index: quarantineLib.buildQuarantineIndex(quarantineData.entries || []) };
}

// One extra line -- only when a phase entry excused a red -- printed at the end of the row
// report, just before the unchanged summary line (whose bytes, and every existing reader of it, stay
// untouched).
function reportPhaseQuarantine(quarantine) {
  if (quarantine && quarantine.excused > 0) console.log(`[lint-parallel] ${quarantine.excused} quarantined by phase ${quarantine.phase}`);
}

// When neither --workers nor
// LINT_PARALLEL_WORKERS picks the width, this pool's size is now a grant from
// the host-wide slot broker (tools/test-slot-broker.js) instead of this file's
// own `min(8, availableParallelism - 2)` guess. Under lint-then-test.js the
// env var is always set first, so this broker path is never reached there --
// no double-counting. `createBroker` is injectable so a test can point the
// broker at a private tmp dir/small capacity instead of the shared default.
// The width a LANDING run still wants after its first grant -- the grant itself came up
// short, so the pool keeps asking for the difference (see runPool's growth loop). Null for a session
// run (no role) and for a landing run that already holds everything it asked for; pure, so `main`
// reads the rule in one line instead of carrying it inline.
function growthTargetFor({ role, granted, wanted }) {
  return role && granted < wanted ? wanted : null;
}

// The acquisition seam a LANDING run's growth loop calls for ONE more host slot. It is
// the ordinary WAITING acquire (not `acquireUpTo`'s opportunistic growth), so the request queues
// fairly behind its peers, and it is cancelled through the signal the pool owns -- the broker then
// drops the row and any claim it made. Module-level rather than a closure inside `main` so `main`
// keeps its own function-size budget.
function growthLeaseAcquirer({ broker, phase }) {
  return async ({ signal } = {}) => {
    const extra = await broker.acquire({ phase, resource: { ports: false }, signal });
    return {
      descriptor: descriptorFromGrant({
        dir: broker.dir,
        grant: { slots: [extra], resource: extra.resource, exclusive: extra.exclusive },
        owner: extra.records[0].record,
      }),
      release: extra.release,
    };
  };
}

async function main(argv = process.argv.slice(2), {
  createBroker,
  // The approved default ACTUAL owner factory. An injected broker stays the hermetic test hook
  // for the root path; every default caller gets the real DelegatedSlotBroker.
  createDelegatedBroker = (options) => new DelegatedSlotBroker(options),
  // The spawn seam both phases share, so a test can observe (or stand in for) every pooled run
  // -- head entries and the differential's base entries alike -- without touching the broker.
  runScriptImpl = runScript,
} = {}) {
  const opts = parseArgs(argv);
  if (!opts.config) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const cwd = process.cwd();
  const configPath = path.resolve(cwd, opts.config);
  // `--only` narrows the chain to the named entries, in config order; an unmatched name
  // is a usage error, never a silently-clean empty run.
  const selected = selectEntries(loadScripts(configPath), opts.only);
  if (!selected.scripts) {
    console.error(`[lint-parallel] --only names no entry of this chain: ${selected.unknown.join(', ')}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  const scripts = selected.scripts;
  const entries = loadEntries(configPath);
  const envWorkers = Number(process.env.LINT_PARALLEL_WORKERS);
  const phase = opts.phase || 'lint';
  const snapshot = store.cacheEnabled() ? store.treeSnapshot(cwd) : null;
  const storeRoot = snapshot ? store.storeDir(snapshot.root) : null;
  const startOrder = readStartOrder(cwd); // start-order history, cache-independent (see readStartOrder)
  const { hits, misses } = lookupEntries({ scripts, entries, cwd, snapshot, storeRoot, worktreeId: snapshot ? snapshot.root : null });

  // --workers and LINT_PARALLEL_WORKERS are caps, never authority to use
  // unreserved CPU. A nested pool borrows from its ancestor descriptor; otherwise
  // this process obtains a physical host grant. Explicit test brokers intentionally
  // bypass ambient descriptors so fixture callers cannot borrow host reservations.
  const workerCap = opts.workers && opts.workers > 0
    ? opts.workers
    : Number.isInteger(envWorkers) && envWorkers > 0
      ? envWorkers
      : 8;
  let broker = null;
  let registry;
  const owner = { pid: process.pid, ppid: process.ppid };
  const inherited = createBroker ? null : decodeDescriptor(process.env[DESCRIPTOR_ENV]);
  // A real root registers its stable context before constructing the broker so
  // the broker directory and tenant/run identity agree. The injected broker is
  // a hermetic test world and supplies its own directory.
  let brokerContext;
  if (createBroker) {
    broker = createBroker(phase);
    brokerContext = resolveBrokerContext({ cwd, owner, brokerDir: broker.dir });
  } else {
    brokerContext = resolveBrokerContext({ cwd, env: process.env, owner, brokerDir: inherited?.dir });
  }
  registry = new ChildProcessRegistry({ registryPath: path.join(brokerContext.brokerDir, 'process-registries', `lint-${process.pid}-${crypto.randomUUID()}.json`), parentRegistries: inherited ? validateDescriptor(inherited).processRegistries : [] });
  if (!createBroker && !inherited) {
      broker = new HostSlotBroker({
        dir: brokerContext.brokerDir,
        // The broker dir follows this process's environment; a port block must not.
        portBlockDir: hostPortBlockDir(),
        owner: { ...owner, worktree: cwd, phase, tenantId: brokerContext.tenantId, runId: brokerContext.runId, role: brokerContext.role ?? null, processRegistry: registry.ownershipDescriptor() },
      });
  }
  // A nested pool's width is a bounded local dispatch width over its ancestor partition. The ROOT
  // path now takes its host capacity ONCE per run instead (see the grant in the protected body
  // below), so its width is the grant size, never a per-script re-entry into the host fair queue.
  const inheritedCapacity = inherited ? validateDescriptor(inherited).available.length : null;
  const inheritedWorkers = Math.max(1, Math.min(workerCap, inheritedCapacity));
  const childBaseEnv = { ...process.env, ...contextEnv(brokerContext) };
  // The ONE persistent delegated owner for this whole pool. It is created only AFTER the
  // inheritance was validated above (an unusable inheritance refuses there and can never degrade
  // into a root claim), is retained before any further fallible setup, and is then handed to runPool,
  // which owns its failed-only retry / ONE close.
  let delegatedOwner = null;
  let handedOff = false;
  // The ROOT/injected-broker path takes ONE host grant for the whole run
  // (`acquireUpTo` below) and `acquireLease` then hands out that grant's pre-granted slots IN ORDER --
  // slot k for the k-th call -- with exactly the per-slot wrapping the old per-script acquire used. No
  // script re-enters the host fair queue, so the run no longer waits once per script behind other
  // tenants. The INHERITED path is unchanged: it keeps per-script logical loans from its ancestor
  // owner (a bounded local pool can have more queued scripts than its ancestor partition).
  let grant = null;
  let grantCursor = 0;
  let growTo = null; // see growthTargetFor -- null for every session run
  const acquireLease = async ({ signal } = {}) => {
    if (delegatedOwner) {
      // A bounded local worker pool can have more queued scripts than its
      // ancestor partition. Wait for ONE logical CPU slot through the SAME owner;
      // never reacquire host capacity and never fail merely because a sibling
      // still owns its slot. Wait/cancellation/resource policy is the owner's.
      return delegatedOwner.acquire({ resource: { cpuSlots: 1 }, signal });
    }
    // The run's host capacity is pre-granted (the ONE `acquireUpTo` below), so this hands out
    // that grant's slots IN ORDER -- slot k for the k-th call -- each wrapped exactly as the old
    // per-script acquire wrapped its own slot. No script re-enters the host fair queue, so a run with
    // a full grant can never queue behind the capacity it already holds.
    const slot = grant?.slots?.[grantCursor];
    if (!slot) throw new Error('lint-parallel: grant exhausted');
    grantCursor += 1;
    return {
      descriptor: descriptorFromGrant({
        dir: broker.dir,
        grant: { slots: [slot], resource: slot.resource, exclusive: slot.exclusive },
        owner: slot.records[0].record,
      }),
      release: slot.release,
    };
  };
  // Returns the granted slots this run never dispatched (indices >= grantCursor). Every slot BELOW
  // the cursor was handed to a worker by `acquireLease` and is released by that worker itself, so no
  // slot is ever released twice. Called ONCE, from main's `finally`, for a completed run as well as a
  // setup error before runPool -- a worker that finds nothing to claim never calls `acquireLease`, so
  // its slot is still here to return.
  const releaseGrantFrom = (from) => {
    if (!grant) return;
    for (let index = from; index < grant.slots.length; index += 1) {
      try { grant.slots[index].release(); } catch { /* never masks the primary */ }
    }
  };

  // A lint script is pure/filesystem work, never a
  // port user -- registering the plan (remaining = the entries this run must still
  // execute) lets this pool's queue rows get small-tenant priority, and the run's
  // ONE grant is port-less (see acquireLease above) so the pool can grow past
  // MAX_PORT_SLOTS on an idle host.
  // Best-effort: a failure here is a fairness hint lost, never a lint failure.
  // A run with nothing left to execute registers no plan: it takes no capacity.
  if (misses.length && broker && typeof broker.registerTenantPlan === 'function') {
    try { broker.registerTenantPlan({ tenantId: broker.tenantId, remainingFiles: misses.length }); }
    catch { /* expected: best-effort size-class hint */ }
  }
  let results;
  const startedAt = Date.now();
  let wallMs;
  // Only the MISSES are dispatched. When every entry was served from the store this
  // whole block is skipped, so the run reaches no `acquireUpTo` and no `HostSlotBroker` acquire --
  // and prints no "using N workers", which is a statement about work that actually runs.
  if (misses.length) {
    try {
      let workers;
      if (inherited) {
        delegatedOwner = createDelegatedBroker({ descriptor: inherited, owner: { pid: process.pid, ppid: process.ppid } });
        workers = inheritedWorkers;
      } else {
        // ONE host grant per run. `acquireUpTo` waits in the fair queue exactly once (for the
        // first slot) and grows only through immediate, non-waiting admission attempts; the request is
        // capped by the entries still to run, so a short config never reserves unused capacity and a
        // store hit never reserves any.
        // Lint work is pure/filesystem, never a port user -- `ports: false` lets this pool
        // grow past MAX_PORT_SLOTS while the host is idle.
        const wanted = Math.min(workerCap, misses.length);
        grant = await broker.acquireUpTo(wanted, { phase, resource: { ports: false } });
        workers = grant.granted;
        // LANDING work whose grant came up short keeps asking for the difference.
        growTo = growthTargetFor({ role: brokerContext.role, granted: workers, wanted });
      }
      console.log(`[lint-parallel] using ${workers} workers${growTo ? ` (landing ${brokerContext.role}: growing to ${growTo} as slots free)` : ''}`);
      // The ONE local handoff flag is set immediately before the actual async runPool: from here on
      // runPool owns finalization (and the release of every slot it dispatched), so main must never
      // close this owner or release those slots again.
      handedOff = true;
      await runInStartOrder(misses, startOrder, (argvs) => runPool(argvs, cwd, workers, { env: childBaseEnv, runScriptImpl, acquireLease, registry, broker, delegatedOwner, retainLease: !inherited, growTo, acquireGrowth: growTo ? growthLeaseAcquirer({ broker, phase }) : null }));
    } finally {
      // Every granted slot this run never dispatched (a worker that found nothing to claim never called
      // `acquireLease`, so the cursor stopped short of the grant, and a setup error before runPool
      // leaves every slot unclaimed) is returned here -- ONE release site, so no slot is returned twice.
      // The slots below the cursor belong to runPool's workers, which returned each of them in their own
      // `finally`.
      releaseGrantFrom(grantCursor);
      // Only a run that never reached the handoff is finalized here. Every call is non-throwing and
      // idempotent, so an exceptional setup failure is unwound through the SAME owner without masking
      // the exact primary (including a frozen or falsy one).
      if (!handedOff && delegatedOwner) {
        try { delegatedOwner.retryFailedBorrows(); } catch { /* never masks the primary */ }
        try { delegatedOwner.close(); } catch { /* never masks the primary */ }
        try { delegatedOwner.snapshotRecovery(); } catch { /* never masks the primary */ }
      }
    }
  }
  wallMs = Date.now() - startedAt;

  // Store each eligible miss -- a run that timed out, was killed by a signal, failed to spawn,
  // printed more than the store's cap, or saw its own inputs change while it ran is not stored
  // (`store.isStorable` owns the first four, `storeMisses` the post-run key re-check). Best-effort: a
  // store that cannot be written loses a future hit, never this run's verdict.
  storeMisses({ misses, entries, cwd, storeRoot, worktreeId: snapshot ? snapshot.root : null });

  // Config order, hits included. `misses` is in config order, so one cursor interleaves the two.
  results = new Array(scripts.length);
  let missCursor = 0;
  for (let index = 0; index < scripts.length; index += 1) {
    results[index] = hits.has(index) ? hits.get(index) : misses[missCursor++].result;
  }

  // The differential verdict, applied AFTER the head run -- cached or not -- and only when
  // the caller named a base and the operator has not switched it off (`LINT_DIFFERENTIAL=0` restores
  // today's output byte for byte, exactly like no `--base` at all).
  const differential = opts.base && process.env.LINT_DIFFERENTIAL !== '0'
    ? await applyDifferential({ base: opts.base, results, entries, cwd, storeRoot, workerCap, phase, env: childBaseEnv, registry, broker, runScriptImpl, format: loadViolationFormat(configPath) })
    : null;
  const { failed, preExisting, slowest } = reportRows({
    results, entries, verdicts: differential && differential.verdicts, rev12: differential && differential.rev12, verbose: opts.verbose, cwd, quarantine: loadPhaseQuarantine(),
  });

  console.log(`[lint-parallel] ${results.length} scripts, ${failed} failed, wall ${wallMs}ms, slowest: ${slowest.argv.join(' ')} (${slowest.ms}ms)`);
  // The differential's own outcome, one line after the unchanged summary. K is the head FAILs
  // the base already reds (reported as PRE-EXISTING above) and J is every remaining FAIL -- including
  // one the differential could not compare, because an unusable comparison is not a clearance. The two
  // add up to the head FAIL count, and `failed` alone decides exit 1, exactly as before.
  if (differential) console.log(`[lint-parallel] differential vs ${differential.rev12}: ${preExisting} pre-existing, ${failed} introduced`);
  // One extra line AFTER the unchanged summary, so every existing reader of the summary line
  // keeps working and the store's own hit rate is visible in the gate log. No snapshot, no store,
  // no line -- outside a git work tree this run is exactly the run it was before the store existed.
  if (storeRoot) console.log(`[lint-parallel] result store: ${hits.size} of ${scripts.length} served from ${storeRoot}`);
  // The per-entry JSON report tools/lint-changed.js reads, written AFTER the verdict is
  // final (the differential included) and written from the SAME rows that were just printed, so the
  // machine-readable report can never disagree with the human one. A run without `--json` writes
  // nothing and is byte-for-byte the run it was.
  if (opts.json) writeJsonReport(opts.json, jsonRows({ results, entries, verdicts: differential && differential.verdicts, format: loadViolationFormat(configPath) }));
  // Retention, after every result printed -- and never able to change the run's exit code.
  pruneStoreAfterRun(storeRoot);
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) {
  // A directly-run lint tree lowers its own OS priority before it pools a single
  // script, so every lint child inherits it and CTM's main thread wins the CPU on a loaded box.
  // Non-throwing, never raises priority (tools/background-priority.js).
  require('./background-priority').lowerOwnPriority();
  main().catch((error) => {
    const admission = isAdmissionError(error);
    console.error(admission ? formatAdmissionFailure('lint-parallel', error) : (error && error.stack || error));
    process.exitCode = admission ? ADMISSION_EXIT_CODE : 1;
  });
}

module.exports = { main, parseArgs, loadScripts, loadEntries, loadViolationFormat, flattenLintScript, runScript, runPool, dispatchOrder, applyDifferential, runBasePhase, reportRows, headRunCrashed, violationLinesOf, selectEntries, jsonRows, writeJsonReport, opportunisticPrune, reuseRecord };
