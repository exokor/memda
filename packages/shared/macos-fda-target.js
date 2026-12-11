'use strict';

// macOS Full Disk Access (FDA) target identity — WHICH process identity the grant must name.
//
// macOS keys a TCC/FDA grant to the RESPONSIBLE process: for a launchd job that is the exec
// launchd started, and its children inherit the grant. Neither CTM nor Memda runs out of an
// app bundle on every host (the measured box runs both as
// `~/.memda/notarized-node/bin/node`), so a hint that always names
// `~/.memda/bundles/Coding Task Manager.app` points the user at a path that does not exist —
// and a Homebrew `node` the user grants instead (System Settings lists it as "node" too) has a
// different, versioned Cellar identity that never matches the running binary.
//
// So every FDA hint/reveal is computed from the RUNNING exec path. Pure + DI so the mapping is
// unit-testable without a real macOS.
//

const fs = require('fs');
const path = require('path');

// `<X>.app/Contents/MacOS/<name>` — an app bundle's exec. Anything else is a plain binary.
const APP_EXEC_RE = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/;

/**
 * Map a running exec path to the identity an FDA grant must name.
 *
 * @param {string} execPath the running executable (process.execPath, or the Memda daemon exec)
 * @param {{ realpathSync?: (p: string) => string, existsSync?: (p: string) => boolean }} [deps]
 * @returns {{ kind: 'app'|'binary', path: string, displayName: string, exists: boolean }|null}
 *   null when execPath is empty / not a string. An app exec maps to its `.app` directory; any
 *   other exec maps to its realpath (the UNRESOLVED path when realpath throws). `exists` follows
 *   existsSync on the resolved path (a throw reads as false).
 */
function fdaTargetForExec(execPath, { realpathSync = fs.realpathSync, existsSync = fs.existsSync } = {}) {
  if (typeof execPath !== 'string' || execPath === '') return null;
  const appMatch = APP_EXEC_RE.exec(execPath);
  let kind;
  let targetPath;
  let displayName;
  if (appMatch) {
    kind = 'app';
    targetPath = appMatch[1];
    displayName = path.basename(targetPath, '.app');
  } else {
    kind = 'binary';
    targetPath = execPath;
    try { targetPath = realpathSync(targetPath); }
    catch { /* expected: broken symlink / unreadable parent — the unresolved exec path is still the identity to name */ }
    displayName = path.basename(targetPath);
  }
  let exists = false;
  try { exists = !!existsSync(targetPath); }
  catch { exists = false; /* expected: an unreadable parent is not "exists" — never reveal what we cannot confirm */ }
  return { kind, path: targetPath, displayName, exists };
}

/**
 * The stale FDA grants a home migration left behind on the OLD path.
 *
 * macOS keys a bare executable's TCC/FDA grant to its PATH (see the header above), so when the
 * runtime moves from the old install home (`~/.ctm`) to the new one (`~/.memda`) the SAME relative
 * path under the old home is a DIFFERENT program to macOS — the grant the owner already made stops
 * applying, and System Settings shows two identically-labelled "node" rows with no paths. Given the
 * live targets, the current `home`, and the migration stamp's `from` (`migratedFrom`), this returns
 * each live target's counterpart under the OLD home — but only when that old file still exists, so we
 * never name a path the user cannot find.
 *
 * Pure + injectable (`existsSync`), so the mapping is unit-testable without a real macOS or a real
 * migration. Never consults the network, the TCC database, or launchd.
 *
 * @param {{ targets?: Array<{ path?: string }>, home?: string, migratedFrom?: string,
 *           existsSync?: (p: string) => boolean }} [deps]
 * @returns {Array<{ path: string, reason: 'migrated-home', target: string }>} De-duplicated by
 *   `path`; `[]` when `home`/`migratedFrom` are missing, an old file is gone, or the candidate equals
 *   the live path. `target` is the live target path the stale path was derived from.
 */
function fdaStaleGrantPaths({ targets, home, migratedFrom, existsSync = fs.existsSync } = {}) {
  const out = [];
  if (typeof home !== 'string' || home === '') return out;
  if (typeof migratedFrom !== 'string' || migratedFrom === '') return out;
  const prefix = home + '/';
  const seen = new Set();
  for (const target of (Array.isArray(targets) ? targets : [])) {
    const targetPath = target && target.path;
    if (typeof targetPath !== 'string' || !targetPath.startsWith(prefix)) continue;
    // `<migratedFrom>/<rest>` — the same relative path under the old home.
    const candidate = migratedFrom + targetPath.slice(home.length);
    if (candidate === targetPath || seen.has(candidate)) continue;
    let exists = false;
    try { exists = !!existsSync(candidate); }
    catch { exists = false; /* expected: an unreadable old home is not "exists" — never name a path we cannot confirm */ }
    if (!exists) continue;
    seen.add(candidate);
    out.push({ path: candidate, reason: 'migrated-home', target: targetPath });
  }
  return out;
}

module.exports = { fdaTargetForExec, fdaStaleGrantPaths };
