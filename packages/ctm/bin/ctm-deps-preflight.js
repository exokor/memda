#!/usr/bin/env node
'use strict';

// the CTM package's own launch-time deps preflight/repair.
//
// tools/ctm-launch.sh already runs tools/deps-doctor.js against
// packages/ctm before exec'ing the server, but that only LOGS a
// non-clean verdict — the comment above it claimed "server-side deps repair
// owns the runtime response," which is true for memda (its supervisor +
// lib/memda-deps-repair.js) but FALSE for packages/ctm itself: the
// CTM server process dies at `require` time (e.g. MODULE_NOT_FOUND: parse5)
// before any in-process repair can ever run. That produces
// a launchd respawn spiral (KeepAlive relaunches into the identical broken
// require every ~5s, forever).
//
// This CLI closes that gap by reusing the SAME marker-guarded
// attemptDepsRepair primitive memda's supervisor uses (one `npm install`
// attempt per manifest hash, crash-safe marker written BEFORE the install
// so a mid-install crash can't hot-loop). This extends the original
// (log-only) preflight.
//
// Usage: node ctm-deps-preflight.js <pkgDir> --node <nodeBin> --marker-dir <dir> [--repair]

const path = require('path');
const crypto = require('crypto');
const { checkDeps: defaultCheckDeps } = require('../../../tools/deps-doctor');
const { attemptDepsRepair: defaultAttemptDepsRepair } = require('../lib/memda-deps-repair');

// NOTE: no `--omit=dev` here (unlike memda's default). Every packages/ctm
// worktree symlinks to the live node_modules, and pruning dev deps (playwright
// etc.) via --omit=dev during a repair would break every test run that relies
// on that shared tree.
const CTM_NPM_ARGS = ['install', '--no-audit', '--no-fund', '--loglevel=warn'];

// The repair marker lives in a per-user, NOT per-tree, directory
// ($HOME/.memda/logs) — every checkout and worktree on the machine shares it.
// A marker keyed on the manifest hash ALONE conflates "this exact node_modules
// tree was repaired" with "some tree with this package.json was repaired
// somewhere" — a repair that runs in one worktree marks every other worktree
// (and the live checkout) with the SAME manifest hash as already-handled, even
// though each has its own, independently-broken node_modules. Fold the resolved
// package directory into the key so each tree gets its own one-shot marker.
function markerKeyFor(pkgDir, manifestHash) {
  const pathDigest = crypto.createHash('sha256').update(path.resolve(pkgDir)).digest('hex').slice(0, 12);
  return `${manifestHash}-${pathDigest}`;
}

function parseArgs(argv) {
  const out = { pkgDir: null, nodeBin: process.execPath, markerDir: null, repair: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--node') {
      out.nodeBin = argv[++i];
    } else if (a === '--marker-dir') {
      out.markerDir = argv[++i];
    } else if (a === '--repair') {
      out.repair = true;
    } else if (out.pkgDir === null) {
      out.pkgDir = a;
    }
  }
  return out;
}

function printVerdictLines(verdict, log) {
  for (const m of verdict.missing) {
    log(`missing: ${m.name} (wanted ${m.wanted})`);
  }
  for (const inv of verdict.invalid) {
    log(`invalid: ${inv.name} (wanted ${inv.wanted}, found ${inv.found})`);
  }
  log(
    `${verdict.pkg}: ${verdict.ok ? 'OK' : 'FAIL'} — missing=${verdict.missing.length} ` +
      `invalid=${verdict.invalid.length} skipped=${verdict.skipped.length} ` +
      `(${verdict.elapsedMs.toFixed(2)}ms)`
  );
}

// runDepsPreflight({ pkgDir, nodeBin, markerDir, repair, checkDeps,
//   attemptDepsRepair, log, stdout }) -> { verdict, repair, exitCode }
//
// Injectable seams (checkDeps / attemptDepsRepair / log / stdout) so tests
// never spawn a real npm. `log` receives one-line STDERR-shaped repair
// status lines; `stdout` receives the human deps-doctor verdict lines.
async function runDepsPreflight({
  pkgDir,
  nodeBin = process.execPath,
  markerDir,
  repair = false,
  checkDeps = defaultCheckDeps,
  attemptDepsRepair = defaultAttemptDepsRepair,
  log = () => {},
  stdout = () => {},
} = {}) {
  const verdict = checkDeps(pkgDir);
  printVerdictLines(verdict, stdout);

  if (verdict.ok) {
    return { verdict, repair: null, exitCode: 0 };
  }

  if (!repair) {
    return { verdict, repair: null, exitCode: 76 };
  }

  const pkgName = verdict.pkg || path.basename(path.resolve(pkgDir));
  const resolvedPkgDir = path.resolve(pkgDir);
  const markerKey = markerKeyFor(pkgDir, verdict.manifestHash);
  let repairResult;
  try {
    repairResult = await attemptDepsRepair({
      memdaDir: pkgDir,
      nodeBin,
      manifestHash: markerKey,
      liveDataDir: markerDir,
      log: console,
      checkDeps,
      npmArgs: CTM_NPM_ARGS,
    });
  } catch (err) {
    log(`[ctm-deps-preflight] repair errored for ${pkgName} (${resolvedPkgDir}): ${err?.message || err}`);
    return { verdict, repair: null, exitCode: 76 };
  }

  if (!repairResult.attempted) {
    log(`[ctm-deps-preflight] repair skipped for ${pkgName} (${resolvedPkgDir}): ${repairResult.detail}`);
  } else {
    const detail = repairResult.ok
      ? (repairResult.detail && repairResult.detail.installCommand) || 'ok'
      : (repairResult.detail && repairResult.detail.installError) || 'install failed';
    log(
      `[ctm-deps-preflight] repair attempted for ${pkgName} (${resolvedPkgDir}, manifest ${markerKey}): ` +
        `ok=${repairResult.ok} ${detail}`
    );
  }

  const postVerdict = repairResult.ok ? checkDeps(pkgDir) : verdict;
  return { verdict: postVerdict, repair: repairResult, exitCode: postVerdict.ok ? 0 : 76 };
}

async function main() {
  const { pkgDir, nodeBin, markerDir, repair } = parseArgs(process.argv.slice(2));
  if (!pkgDir || !markerDir) {
    console.error('usage: ctm-deps-preflight.js <pkgDir> --node <nodeBin> --marker-dir <dir> [--repair]');
    process.exit(76);
    return;
  }
  try {
    const { exitCode } = await runDepsPreflight({
      pkgDir,
      nodeBin,
      markerDir,
      repair,
      log: (line) => console.error(line),
      stdout: (line) => console.log(line),
    });
    process.exit(exitCode);
  } catch (err) {
    console.error(`[ctm-deps-preflight] unexpected error: ${err?.message || err}`);
    process.exit(76);
  }
}

module.exports = { runDepsPreflight, markerKeyFor };

if (require.main === module) {
  main();
}
