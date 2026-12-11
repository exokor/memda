'use strict';

// Classifies a dead Memda child as either a plain crash or
// a "dependencies incomplete" failure (exit 76 / a fresh boot-failure.json /
// a "Cannot find module" line in its crash log), and — for the deps case —
// runs a single, marker-guarded `npm install` repair attempt per manifest
// hash. Kept as its own module (rather than inlined in memda-supervisor.js)
// so the classification/repair logic is independently unit-testable without
// driving the full supervisor state machine.

const fs = require('fs');
const path = require('path');
const { runNpmForNode: defaultRunNpmForNode } = require('./memda-native-health');

const CANNOT_FIND_MODULE_RE = /Cannot find module '([^']+)'/g;
const BOOT_FAILURE_FRESH_MS = 120000;
const CRASH_LOG_TAIL_BYTES = 8192;

async function closeEvidenceHandle(handle) {
  try {
    await handle.close();
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultCheckDeps() {
  // tools/deps-doctor.js lives at <repoRoot>/bin/deps-doctor.js; this file is
  // <repoRoot>/packages/ctm/lib/memda-deps-repair.js.
  try {
    const doctorPath = require('@memda/shared/repo-root').binScript('deps-doctor.js', __dirname);
    return require(doctorPath).checkDeps;
  } catch {
    // Shipped layouts may not carry tools/deps-doctor.js — callers that don't
    // inject their own checkDeps will get a safe "assume ok" no-op so a
    // missing doctor never blocks a repair verdict from completing.
    return () => ({ ok: true, missing: [], invalid: [], manifestHash: null });
  }
}

// Reads and JSON-parses <liveDataDir>/boot-failure.json (see
// packages/agent/lib/boot-preflight.js, which is the writer). Returns null on any
// missing/unreadable/malformed file — never throws.
async function readBootFailure(liveDataDir) {
  try {
    const raw = await fs.promises.readFile(path.join(liveDataDir, 'boot-failure.json'), 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// Reads the trailing CRASH_LOG_TAIL_BYTES of a crash log file. Returns ''
// on any missing/unreadable file — never throws.
async function readCrashLogTail(crashLogPath, maxBytes = CRASH_LOG_TAIL_BYTES) {
  let handle = null;
  try {
    handle = await fs.promises.open(crashLogPath, 'r');
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    // Evidence is advisory. A close failure cannot change classification.
    if (handle) await closeEvidenceHandle(handle);
  }
}

// classifyChildFailure({ exitCode, crashLogTail, bootFailure, now }) ->
//   { kind: 'deps_incomplete' | 'crash', missingModules: string[] }
//
// deps_incomplete iff any of:
//   - exitCode === 76 (the boot-preflight/deps-doctor exit code)
//   - bootFailure is present, cause === 'deps_incomplete', AND fresh (its
//     `at` timestamp is within the last BOOT_FAILURE_FRESH_MS)
//   - crashLogTail (last 8KB of the crash log) matches
//     /Cannot find module '([^']+)'/ — every distinct match is collected
//     into missingModules.
function classifyChildFailure({ exitCode, crashLogTail, bootFailure, now = Date.now() } = {}) {
  const missingModules = new Set();
  let kind = 'crash';

  if (exitCode === 76) kind = 'deps_incomplete';

  if (bootFailure && bootFailure.cause === 'deps_incomplete') {
    const at = bootFailure.at ? Date.parse(bootFailure.at) : NaN;
    const fresh = Number.isFinite(at) && Math.abs(now - at) <= BOOT_FAILURE_FRESH_MS;
    if (fresh) {
      kind = 'deps_incomplete';
      for (const m of bootFailure.missing || []) {
        if (m && m.name) missingModules.add(m.name);
      }
      for (const inv of bootFailure.invalid || []) {
        if (inv && inv.name) missingModules.add(inv.name);
      }
    }
  }

  if (crashLogTail) {
    const tail = String(crashLogTail).slice(-CRASH_LOG_TAIL_BYTES);
    CANNOT_FIND_MODULE_RE.lastIndex = 0;
    let m;
    while ((m = CANNOT_FIND_MODULE_RE.exec(tail)) !== null) {
      missingModules.add(m[1]);
      kind = 'deps_incomplete';
    }
  }

  return { kind, missingModules: Array.from(missingModules) };
}

// attemptDepsRepair({ memdaDir, nodeBin, manifestHash, liveDataDir, log,
//   runNpmForNode, checkDeps }) -> { attempted, ok, detail }
//
// One attempt per manifestHash, EVER: a marker file
// <liveDataDir>/deps-repair-<manifestHash>.json is written BEFORE the
// install runs (crash-safe — a mid-install crash still leaves the marker
// behind so a retry loop can't hot-loop `npm install`). If the marker
// already exists, returns { attempted: false } immediately without running
// npm again.
async function attemptDepsRepair({
  memdaDir,
  nodeBin,
  manifestHash,
  liveDataDir,
  log = console,
  runNpmForNode = defaultRunNpmForNode,
  checkDeps = resolveDefaultCheckDeps(),
  now = () => Date.now(),
  // Default EXACTLY matches the historical memda install args — callers
  // that don't pass this get byte-identical behavior. CTM's
  // own preflight (bin/ctm-deps-preflight.js) overrides this to omit
  // `--omit=dev`: every worktree symlinks to the live node_modules, and
  // pruning dev deps (playwright etc.) there would break every test run.
  npmArgs = ['install', '--omit=dev', '--loglevel=warn'],
} = {}) {
  // "no repair ever runs while the doctor verdict is ok." The crash
  // log accumulates across boots, so a STALE 'Cannot find module' line can
  // classify a plain crash as deps-shaped long after the tree was fixed.
  // Verify the tree FIRST: if it satisfies the manifest, this was not a
  // deps failure — no marker, no install, and the caller must route it to
  // ordinary crash backoff (detail 'tree_ok').
  try {
    const preVerdict = checkDeps(memdaDir);
    if (preVerdict && preVerdict.ok) {
      return { attempted: false, ok: true, detail: 'tree_ok' };
    }
  } catch (err) {
    // Doctor unavailable/threw: fall through — the marker discipline below
    // still bounds installs to one per manifest hash.
    log?.warn?.(`[deps-repair] dependency pre-check unavailable: ${err?.message || err}`);
  }

  const safeHash = manifestHash ? String(manifestHash).replace(/[^a-zA-Z0-9_-]/g, '_') : 'unknown';
  const markerPath = path.join(liveDataDir, `deps-repair-${safeHash}.json`);

  const marker = { at: new Date(now()).toISOString(), pid: process.pid, manifestHash, result: null };
  let markerHandle = null;
  try {
    await fs.promises.mkdir(liveDataDir, { recursive: true });
    markerHandle = await fs.promises.open(markerPath, 'wx');
    await markerHandle.writeFile(JSON.stringify(marker, null, 2));
    await markerHandle.sync();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { attempted: false, ok: false, detail: 'marker_exists' };
    }
    log?.error?.(`[deps-repair] failed to write marker ${markerPath}: ${err?.message || err}`);
    return { attempted: false, ok: false, detail: 'marker_write_failed' };
  } finally {
    if (markerHandle) {
      try {
        await markerHandle.close();
      } catch (err) {
        log?.error?.(`[deps-repair] failed to close marker ${markerPath}: ${err?.message || err}`);
      }
    }
  }

  let installResult = null;
  let installError = null;
  try {
    installResult = await runNpmForNode({
      cwd: memdaDir,
      nodePath: nodeBin,
      args: npmArgs,
      timeoutMs: 180000,
    });
    if (installResult && installResult.err) installError = installResult.err;
  } catch (err) {
    installError = err;
  }

  let verdict = null;
  let verdictError = null;
  try {
    verdict = checkDeps(memdaDir);
  } catch (err) {
    verdictError = err;
  }

  const ok = !!(verdict && verdict.ok);
  marker.result = {
    ok,
    installError: installError ? String(installError.message || installError) : null,
    installCommand: installResult ? installResult.command : null,
    verdict: verdict || null,
    verdictError: verdictError ? String(verdictError.message || verdictError) : null,
    at: new Date(now()).toISOString(),
  };
  try {
    await fs.promises.writeFile(markerPath, JSON.stringify(marker, null, 2));
  } catch (err) {
    // Best-effort: the marker already exists from the pre-install write
    // above (that's the crash-safety property this relies on), so a failure
    // to record the *result* is not fatal to the one-shot-per-hash contract.
    log?.error?.(`[deps-repair] failed to record marker result ${markerPath}: ${err?.message || err}`);
  }

  return { attempted: true, ok, detail: marker.result };
}

module.exports = {
  classifyChildFailure,
  attemptDepsRepair,
  readBootFailure,
  readCrashLogTail,
  BOOT_FAILURE_FRESH_MS,
  CRASH_LOG_TAIL_BYTES,
};
