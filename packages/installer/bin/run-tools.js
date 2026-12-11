#!/usr/bin/env node
'use strict';

// The installer's one entry point for the repository's tool scripts.
//
// The installer ships in two layouts, and its npm scripts used to spell the tool path by depth
// (`node ../../tools/lint-parallel.js …`). That depth is right in exactly one of them:
//
//   * the tools checkout — `<repo>/installer/`, tool scripts in `<repo>/bin/`;
//   * the OSS export     — `<repo>/packages/installer/`, tool scripts in `<repo>/tools/`.
//
// From `<repo>/installer`, `../../tools` is `<repo-parent>/tools`, which exists in neither layout, so
// `cd installer && npm run lint|test` failed with `Cannot find module …/tools/lint-parallel.js`
// everywhere. This runner finds the root by MARKER and then the tools dir by PROBE instead, so the
// same script line works in both layouts:
//
//   node bin/run-tools.js <tool script> [args…]
//
// The tool runs with the installer directory as cwd (the tools resolve their own config relative to
// it, which is how `--config lint/…` keeps meaning the installer's lint config), receives the
// remaining arguments verbatim, and its exit status becomes this process's exit status.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const INSTALLER_DIR = path.resolve(__dirname, '..');
// The probe: a tool script only this repo's tools dir carries.
const PROBE_SCRIPT = 'bounded.js';
const TOOLS_DIR_CANDIDATES = ['bin', 'tools'];
// The root manifest's runtime-marker property: this tree's own key, plus the key the export's
// text rename produces (packages/shared/repo-root.js documents the rename; tests/repo-root.test.js pins it).
const MARKER_KEYS = ['memdaRuntime', 'memdaRuntime'];

const USAGE = [
  'usage: node bin/run-tools.js <tool script> [args…]',
  '  e.g. node bin/run-tools.js lint-parallel.js --config lint/lint-chain.json',
  '',
].join('\n');

// `packages/shared/repo-root.js` is the tree's one root resolver (marker walk, memoized) and sits one level
// above the installer in BOTH layouts, so it is preferred when it is present. It is optional: the
// simulated layouts in packages/installer/tests/package-scripts-layout.test.js ship only the runner, and a
// tree that lost packages/shared/ must still resolve its root — resolveRepoRoot below is then the fallback.
let sharedResolveRepoRoot = null;
try { ({ resolveRepoRoot: sharedResolveRepoRoot } = require('../../shared/repo-root.js')); } // export: optional (the inline marker walk below covers a tree that does not ship packages/shared/)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }

// True when `dir/package.json` parses to an object carrying a runtime-marker property of its own.
// A missing, unreadable or unparseable manifest is "keep walking", never an error.
function carriesMarker(dir) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return false; // expected: no package.json here, unreadable, or invalid JSON — keep walking up
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return MARKER_KEYS.some((key) => {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) return false;
    const marker = parsed[key];
    return marker !== null && typeof marker === 'object' && !Array.isArray(marker);
  });
}

// Walk up from `fromDir`; the first directory whose package.json carries the marker is the root.
function inlineResolveRepoRoot(fromDir) {
  let dir = path.resolve(fromDir);
  for (;;) {
    if (carriesMarker(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no repository root above ${path.resolve(fromDir)}: no package.json carrying ${MARKER_KEYS.join(' or ')}`);
    dir = parent;
  }
}

function resolveRepoRoot(fromDir) {
  if (sharedResolveRepoRoot) {
    try {
      return sharedResolveRepoRoot(fromDir);
    } catch {
      // expected: the shared module reads this tree's key only, and a tree may carry the renamed one
      // (or no marker at all) — the inline walk decides, and reports its own error when it cannot.
    }
  }
  return inlineResolveRepoRoot(fromDir);
}

// The directory holding the tree's tool scripts: the first candidate under `root` that carries the
// probe script. Neither layout present is a hard error naming every candidate tried.
function resolveToolsDir(root) {
  const tried = TOOLS_DIR_CANDIDATES.map((candidate) => path.join(root, candidate));
  for (const dir of tried) {
    try {
      if (fs.statSync(path.join(dir, PROBE_SCRIPT)).isFile()) return dir;
    } catch {
      continue; // expected: this candidate is absent in this layout — try the next one
    }
  }
  throw new Error(`cannot find the tools directory under ${root}: no ${PROBE_SCRIPT} in ${tried.join(', ')}`);
}

function main(argv) {
  const [script, ...args] = argv;
  if (!script || script.startsWith('-')) {
    process.stderr.write(USAGE);
    return script === '--help' || script === '-h' ? 0 : 1;
  }

  let root;
  let toolsDir;
  try {
    root = resolveRepoRoot(__dirname);
    toolsDir = resolveToolsDir(root);
  } catch (error) {
    process.stderr.write(`[run-tools] ${error.message}\n`);
    return 1;
  }

  const target = path.join(toolsDir, script);
  let isFile = false;
  try {
    isFile = fs.statSync(target).isFile();
  } catch {
    isFile = false; // expected: reported as a missing tool script just below
  }
  if (!isFile) {
    process.stderr.write(`[run-tools] no such tool script: ${script} (looked in ${toolsDir})\n`);
    return 1;
  }

  const result = spawnSync(process.execPath, [target, ...args], { cwd: INSTALLER_DIR, stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`[run-tools] could not run ${target}: ${result.error.message}\n`);
    return 1;
  }
  if (result.signal) {
    process.stderr.write(`[run-tools] ${script} was terminated by ${result.signal}\n`);
    return 1;
  }
  return result.status === null ? 1 : result.status;
}

process.exitCode = main(process.argv.slice(2));
