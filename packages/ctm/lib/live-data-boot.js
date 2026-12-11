'use strict';

// A test run from an agent shell could `fs.rmSync` the live
// Memda brain, because nothing that deletes files could recognise live data.
//
// (packages/shared/live-data-guard.js + packages/shared/live-data-shield.cjs) built the recognition and
// the refusal. This module is the boot half: the PRIMARY CTM marks each of its
// live data dirs with `.memda-live-data` and installs the preload at a stable path
// (~/.memda/bin/live-data-shield/) so every agent shell can `--require` it.
//
// Only the primary writes anything (isPrimaryProcess): a dev instance
// (CTM_DEV_INSTANCE / DEV_CTM_PORT), a test server (CTM_TEST_CHILD_DATA_DIR /
// NODE_TEST_CONTEXT) and a linked-worktree checkout all return `{ primary: false }` with no
// writes at all -- else a branch's shield code could overwrite the installed copy.
//
// Never throws: an I/O failure is reported as a bounded diagnostic
// (`live-data-protection-failed`) and boot continues with whatever succeeded.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { LIVE_MARKER, writeLiveMarker, isPrimaryProcess, shieldHome } = require('@memda/shared/live-data-guard');

/** The primary checkout root (packages/ctm/lib -> repo root), the default probe dir. */
const DEFAULT_CHECKOUT_DIR = path.resolve(__dirname, '..', '..', '..');
/** The repo copy of the guard + preload (the source of truth the install copies from). */
const DEFAULT_SOURCE_DIR = path.resolve(__dirname, '..', '..', 'shared');
/** The file an agent shell `--require`s; its presence is what makes the installed copy usable. */
const SHIELD_ENTRY = 'live-data-shield.cjs';
/**
 * Every file the installed shield needs to run standalone, as { name, from }: `name` in the install
 * dir, `from` relative to `sourceDir` (the repo's packages/shared/ dir):
 *   * the preload itself and the guard it requires by absolute path (`./live-data-guard.js`);
 *   * the guard's own relative require (`./linked-worktree.js`, read from packages/shared/live-data-guard.js
 *     isPrimaryProcess);
 *   * the brand table the guard reads the current and legacy home names from (packages/shared/live-data-guard.js
 *     loadBrandTable probes `./brand.js` beside itself), which lives one level up, in packages/installer/lib --
 *     without it the standalone copy could not name the legacy home it has to keep protecting.
 * All four are copied side by side; a missing one would leave the installed copy unloadable or blind.
 */
const SHIELD_FILES = Object.freeze([
  { name: SHIELD_ENTRY, from: SHIELD_ENTRY },
  { name: 'live-data-guard.js', from: 'live-data-guard.js' },
  { name: 'linked-worktree.js', from: 'linked-worktree.js' },
  { name: 'brand.js', from: '../installer/lib/brand.js' },
]);

/**
 * `~/.memda/bin/live-data-shield` -- the stable install path (the `--require` target), under
 * shieldHome(): the real home for a real primary, the process's own HOME for a sandboxed primary
 * (a rehearsal must never install into the real home).
 */
function defaultBinDir(env = process.env) {
  return path.join(shieldHome({ env }), '.memda', 'bin', 'live-data-shield');
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch { /* expected: a missing/unreadable path is not a directory -- its marker is skipped */ }
  return false;
}

/** True iff `dir` holds a REGULAR file named LIVE_MARKER (matches packages/shared/live-data-guard.js). */
function markerExists(dir) {
  try {
    return fs.statSync(path.join(dir, LIVE_MARKER)).isFile();
  } catch { /* expected: no marker here, or not yet written -- reported as absent */ }
  return false;
}

function sha256(body) {
  return crypto.createHash('sha256').update(body).digest('hex');
}

/** True iff the installed file already has exactly `body` (sha256), so the copy can be skipped. */
function sameContent(target, body) {
  try {
    return sha256(fs.readFileSync(target)) === sha256(body);
  } catch { /* expected: no installed copy yet (or unreadable) -- treat as different and install */ }
  return false;
}

/**
 * Copy SHIELD_FILES from `sourceDir` into `binDir` when the content (sha256) differs -- atomic
 * tmp+rename per file, mode 0644, `mkdir -p` the dir. Modeled on lib/agent-hooks-shim.js:72-89
 * (ensureHookShim). Never throws: a failure is reported with the fixed code `shield_install_failed`
 * and the (deterministic) entry path is still returned.
 */
function installShield({ sourceDir, binDir, report }) {
  const entryPath = path.join(binDir, SHIELD_ENTRY);
  let changed = false;
  try {
    fs.mkdirSync(binDir, { recursive: true });
    // Resolved before the loop so the fs call sites stay exactly where the main-thread ledger
    // records them (lint/main-thread.config.json; bin/main-thread-lint.js).
    const staged = SHIELD_FILES.map((entry) => ({ name: entry.name, from: path.join(sourceDir, entry.from) }));
    for (const { name, from } of staged) {
      const to = path.join(binDir, name);
      const body = fs.readFileSync(from);
      if (sameContent(to, body)) continue;
      const temporaryPath = `${to}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.writeFileSync(temporaryPath, body, { mode: 0o644 });
        fs.renameSync(temporaryPath, to);
      } catch (error) {
        // RETHROW: clean up the orphaned tmp file, then surface the original error.
        try { fs.unlinkSync(temporaryPath); } catch { /* expected: the tmp file may already be gone */ }
        throw error;
      }
      fs.chmodSync(to, 0o644);
      changed = true;
    }
  } catch (error) {
    // REPORT: a shield-install failure is a bounded diagnostic (the marker state still shows on
    // the status surface); boot must not abort over it.
    report('live-data-protection-failed', {
      code: 'shield_install_failed',
      message: String((error && error.message) || error),
    });
  }
  return { path: entryPath, changed };
}

/**
 * Mark the live data dirs and install the shield -- the boot step.
 *
 * @param {{ ctmDataDir: string, memdaDataDir: string, instanceId?: string, binDir?: string,
 *           env?: object, checkoutDir?: string, sourceDir?: string, report?: (event, detail) => void }} opts
 *   binDir default: defaultBinDir(env) -- path.join(shieldHome({ env }), '.memda', 'bin', 'live-data-shield')
 *   sourceDir default: path.resolve(__dirname, '..', '..', 'shared') -- the repo's packages/shared/ dir, which
 *     also holds the guard + preload; SHIELD_FILES names the brand table from it (packages/installer/lib)
 *   checkoutDir default: path.resolve(__dirname, '..', '..')
 * @returns {{ primary: boolean, markers: { ctm: boolean, memda: boolean }, shield: { path: string|null, changed: boolean } }}
 */
function ensureLiveDataProtection(opts = {}) {
  const {
    ctmDataDir,
    memdaDataDir,
    instanceId = '',
    env = process.env,
    checkoutDir = DEFAULT_CHECKOUT_DIR,
    sourceDir = DEFAULT_SOURCE_DIR,
    report = () => {},
  } = opts;

  const result = { primary: false, markers: { ctm: false, memda: false }, shield: { path: null, changed: false } };

  let primary = false;
  try {
    primary = isPrimaryProcess({ env, checkoutDir });
  } catch (error) {
    // HANDLE: an unclassifiable process must not abort boot; marking nothing is the safe answer
    // (a missing marker is visible on /api/services/status, and the guard's default roots still
    // protect ~/.memda/{data,live-data}).
    primary = false;
  }
  result.primary = primary;
  if (!primary) return result;

  const binDir = opts.binDir || defaultBinDir(env);

  const marked = new Map(); // resolved dir -> key that marked it
  for (const [dir, role, key] of [[ctmDataDir, 'ctm-data', 'ctm'], [memdaDataDir, 'memda-data', 'memda']]) {
    // Skip a dir that does not exist: the primary marks an existing data dir, it never creates one
    // (writeLiveMarker itself would `mkdir -p`, so the existence check is what enforces this).
    if (!dir || !isDirectory(dir)) continue;
    // One install keeps CTM and Memda data in the SAME dir when MEMDA_DATA_DIR is unset: mark it
    // once (as ctm-data). A second write with the other role would flip the marker on every boot.
    const resolved = path.resolve(dir);
    if (marked.has(resolved)) { result.markers[key] = result.markers[marked.get(resolved)]; continue; }
    marked.set(resolved, key);
    try {
      writeLiveMarker(dir, { instanceId, role });
      result.markers[key] = markerExists(dir);
    } catch (error) {
      // REPORT: one dir's marker failure is a bounded diagnostic; the other dir and the shield
      // install still run, and the status surface shows the false it could not turn true.
      report('live-data-protection-failed', {
        code: 'marker_write_failed',
        dir,
        role,
        message: String((error && error.message) || error),
      });
    }
  }

  result.shield = installShield({ sourceDir, binDir, report });
  return result;
}

/**
 * Which data dirs currently carry the LIVE_MARKER (regular file present). The
 * `/api/services/status` `liveDataMarkers` block: a missing marker shows `false`, never fatal.
 *
 * @returns {{ ctm: boolean, memda: boolean }}
 */
function liveDataStatus({ ctmDataDir, memdaDataDir } = {}) {
  return {
    ctm: !!ctmDataDir && markerExists(ctmDataDir),
    memda: !!memdaDataDir && markerExists(memdaDataDir),
  };
}

module.exports = { ensureLiveDataProtection, liveDataStatus, defaultBinDir };
