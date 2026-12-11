'use strict';

// agent.js used to be a top-level require wall — a missing dependency died
// with a bare, unhelpful stack trace BEFORE the crash handlers installed.
// This module runs FIRST, before that require wall, and turns "missing
// dependency" into a clean, structured exit(76) instead of a stack dump.
//
// It is deliberately node-core-only (fs/path) plus one local require
// (`../../tools/deps-doctor`) so it can run before anything else in the require
// wall has a chance to fail. It must never itself become a new crash
// source: every failure mode inside the doctor (missing file, throw) is
// caught and degrades to "skip the preflight, log one line, keep booting."
//
// Extracted out of agent.js (rather than inlined) so it can be exercised
// directly in tests with injectable exit/log, instead of spawning the real
// daemon process.

const fs = require('fs');
const path = require('path');
const os = require('os');

function defaultLiveDataDir(env) {
  const override = env.MEMDA_LIVE_DATA_DIR;
  if (override && String(override).trim()) return String(override);
  return path.join(os.homedir(), '.memda', 'live-data');
}

function writeJsonReport(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      void cleanupError;
    }
    throw error;
  }
}

// runBootPreflight({ pkgDir, env, exit, log }) -> void
//
// - pkgDir: directory whose package.json/node_modules to check (memda dir).
// - env: process.env-shaped object (injectable for tests).
// - exit: fn(code) — defaults to process.exit. Never called except on a
//   confirmed deps-incomplete verdict (code 76).
// - log: { log, warn, error } — defaults to console. Every message here is
//   a single line; no stack spam.
function runBootPreflight({ pkgDir, env = process.env, exit = process.exit, log = console } = {}) {
  if (String(env.MEMDA_DEPS_DOCTOR) === '0') {
    // Byte-identical to pre-preflight behavior — no doctor run, no
    // files written, no log lines.
    return;
  }

  const started = process.hrtime.bigint();
  // The repository's own bin directory (bin/ in tools, tools/ in the OSS export) by probe, never a
  // literal, and the probe is what finds the ROOT too: `pkgDir` is `<repo>/memda` here and
  // `<repo>/packages/agent` in the export, so a hand-counted `path.join(pkgDir, '..')` names a
  // directory that carries no bin dir in the export and the doctor was never found there.
  // resolveRepoRootByBinDir walks up to the directory that does. Required lazily and
  // caught: a layout without packages/shared/ or without a bin dir is the same "doctor not found" as a
  // missing file, never a crash.
  let doctorPath = null;
  try {
    const { binScript, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
    doctorPath = binScript('deps-doctor.js', pkgDir, { root: resolveRepoRootByBinDir(pkgDir) });
  } catch {
    doctorPath = null; // expected: no resolver or no bin dir in this layout -> skipped just below
  }

  if (!doctorPath || !fs.existsSync(doctorPath)) {
    // Shipped layouts may not carry tools/deps-doctor.js alongside packages/agent/ —
    // this is a verify layer, its absence must never block boot.
    log.log('[boot-preflight] deps-doctor not found, skipping');
    return;
  }

  let checkDeps;
  try {
    ({ checkDeps } = require(doctorPath));
  } catch (err) {
    log.warn(`[boot-preflight] deps-doctor failed to load, skipping: ${err && err.message}`);
    return;
  }

  let verdict;
  try {
    verdict = checkDeps(pkgDir);
  } catch (err) {
    // The doctor itself throwing must not be a new crash source.
    log.warn(`[boot-preflight] deps-doctor threw, skipping: ${err && err.message}`);
    return;
  }

  const liveDataDir = defaultLiveDataDir(env);
  const at = new Date().toISOString();

  if (verdict.ok) {
    try {
      writeJsonReport(path.join(liveDataDir, 'deps-doctor-memda.json'), {
        ...verdict,
        at,
        nodeVersion: process.version,
        abi: process.versions.modules,
      });
    } catch (err) {
      // Writing the success report is best-effort telemetry, not a gate.
      log.warn(`[boot-preflight] failed to write deps-doctor report: ${err && err.message}`);
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    log.log(`[boot-preflight] ok in ${elapsedMs.toFixed(2)}ms`);
    return;
  }

  const missingNames = verdict.missing.map((m) => m.name);
  const invalidNames = verdict.invalid.map((i) => i.name);
  try {
    writeJsonReport(path.join(liveDataDir, 'boot-failure.json'), {
      phase: 'verify',
      code: 76,
      cause: 'deps_incomplete',
      missing: verdict.missing,
      invalid: verdict.invalid,
      manifestHash: verdict.manifestHash,
      at,
      pid: process.pid,
    });
  } catch (err) {
    log.warn(`[boot-preflight] failed to write boot-failure report: ${err && err.message}`);
  }

  const parts = [];
  if (missingNames.length) parts.push(`missing: ${missingNames.join(', ')}`);
  if (invalidNames.length) parts.push(`invalid: ${invalidNames.join(', ')}`);
  log.error(`[boot-preflight] dependencies incomplete (${parts.join('; ')}) — exiting 76`);

  exit(76);
}

module.exports = { runBootPreflight, defaultLiveDataDir };
