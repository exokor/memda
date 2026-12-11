'use strict';

// brain.js and
// lib/brain-host-identity.js used to hard-require
// '../ctm/lib/host-identity', so Memda's data layer could not load
// without a checked-out CTM repo on disk. host-identity.js moved to
// packages/shared/host-identity.js (the established home for cross-project modules; see
// packages/shared/model-pricing.js, packages/shared/storage/*); packages/ctm/lib/host-identity.js
// is now a one-line re-export so existing CTM callers (db.js, server.js, and the two
// CTM test files) keep working unchanged.
//
// This test proves the negative: build a directory that contains ONLY a symlinked
// agent module and its shared dependency (no CTM anywhere), then require brain.js from
// inside it and assert the module graph resolves. `--preserve-symlinks` is required so
// Node keeps the symlinked directory in the resolved module path instead of following
// it back to the real repo via realpath (which would silently let a leftover CTM
// require succeed against the REAL repo and mask a regression).
//
// Portability: this file is exported byte-for-byte (via the export path-rewrite
// transform) from tools (packages/agent/, packages/shared/, bin/ at the repo root) into the memda-oss
// destination (packages/agent/, packages/shared/, packages/ctm/, tools/ — separate npm
// workspace packages linked through node_modules/@memda/*). Everything below is probed
// from disk relative to this file's own location, never a hard-coded tools name, so the
// exported text keeps working unmodified in the destination. The agent dir is always
// this file's grandparent (<agentDir>/tests-integration/<this file>); its siblings
// (shared, ctm) are found by a marker file each one is known to carry; the root
// bin/tools dir is found the same way, trying first the agent dir's container and then
// one level further up (the destination nests packages/* one level deeper than tools
// nests memda/shared/bin under the repo root).
//
// Under --preserve-symlinks, a module reached via node_modules/@memda/<pkg>/... keeps
// that apparent path (one segment deeper than the real packages/<pkg>/... location), so
// shared's relative require of the root bin dir — computed at the real, shallower depth
// — resolves one directory too deep when reached through that node_modules hop. Linking
// the root bin dir a second time at node_modules/<bin dir name> (two levels up from
// node_modules/@memda/shared) fixes that without changing shared's own source.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { execPath } = require('node:process');

function linkDir(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, 'dir');
}

// agentDirAbs is always this file's grandparent: <agentDir>/tests-integration/<file>.
const agentDirAbs = path.resolve(__dirname, '..');
const agentDirName = path.basename(agentDirAbs);
const containingDirAbs = path.dirname(agentDirAbs); // repoRoot (tools) or packages/ (destination)

// Find a sibling of agentDir (within containingDir) that carries a known marker file,
// without hard-coding the sibling's own directory name.
function findSiblingWithMarker(markerRelPath) {
  for (const entry of fs.readdirSync(containingDirAbs, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === agentDirName) continue;
    const dir = path.join(containingDirAbs, entry.name);
    if (fs.existsSync(path.join(dir, markerRelPath))) return dir;
  }
  return null;
}

const sharedDirAbs = findSiblingWithMarker('brand-family.js');
const ctmDirAbs = findSiblingWithMarker(path.join('lib', 'host-identity.js'));

// Find the root bin/tools dir: a directory, at containingDir or one level further up,
// that carries lib-env-flags-core.js at its top level. Tools nests memda/shared/bin
// directly under the repo root (containingDir IS the repo root); the destination nests
// packages/agent one level deeper (containingDir is packages/, so the real repo root —
// and tools/ — is one level further up).
function findRootBinDir() {
  for (const base of [containingDirAbs, path.dirname(containingDirAbs)]) {
    let entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(base, entry.name);
      if (fs.existsSync(path.join(dir, 'lib-env-flags-core.js'))) return dir;
    }
  }
  return null;
}

const rootBinDirAbs = findRootBinDir();

if (!agentDirAbs || !sharedDirAbs || !ctmDirAbs || !rootBinDirAbs) {
  throw new Error(
    'no-ctm-require: could not detect the agent/shared/ctm/bin layout on disk ' +
      `(agent=${agentDirAbs} shared=${sharedDirAbs} ctm=${ctmDirAbs} bin=${rootBinDirAbs})`,
  );
}

// The real repo root is the root bin dir's own parent, in both layouts.
const realRepoRoot = path.dirname(rootBinDirAbs);
const agentRelFromRoot = path.relative(realRepoRoot, agentDirAbs);
const sharedRelFromRoot = path.relative(realRepoRoot, sharedDirAbs);
const ctmRelFromRoot = path.relative(realRepoRoot, ctmDirAbs);
const rootBinRelFromRoot = path.relative(realRepoRoot, rootBinDirAbs);

// Destination-only: npm workspaces link packages/* under node_modules/@memda/*. Absent
// in tools (confirmed: no node_modules/@memda there), present in the destination.
const memdaScopeDir = path.join(realRepoRoot, 'node_modules', '@memda');
const hasWorkspaceLinks = fs.existsSync(memdaScopeDir);

// Reverse-lookup ctm's own @memda/<name> entry (by realpath, never by a hard-coded
// name) so both the construction below and the static-source guard can refer to it.
let ctmPackageEntry = null;
if (hasWorkspaceLinks) {
  const ctmReal = fs.realpathSync(ctmDirAbs);
  for (const entry of fs.readdirSync(memdaScopeDir)) {
    try {
      if (fs.realpathSync(path.join(memdaScopeDir, entry)) === ctmReal) {
        ctmPackageEntry = entry;
        break;
      }
    } catch {
      // broken link; not a candidate
    }
  }
}

describe('brain.js loads with no CTM on disk', () => {
  it('resolves the full require graph via a symlinked agent + shared only', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-ctm-'));
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-no-ctm-data-'));
    try {
      linkDir(agentDirAbs, path.join(tmpRoot, agentRelFromRoot));
      linkDir(sharedDirAbs, path.join(tmpRoot, sharedRelFromRoot));
      // lib/env-flags.js (routed to by lib/ctm-endpoint.js) re-exports the
      // repo-root tools/lib-env-flags-core.js — root-level shared infra, NOT CTM. Link it
      // at the real top-level depth for agent/shared's own direct relative requires.
      linkDir(rootBinDirAbs, path.join(tmpRoot, rootBinRelFromRoot));

      // Borrow the real root node_modules entry by entry, in BOTH layouts: packages/shared/ resolves
      // its third-party deps (pg, ...) from the repo root, and since brain.js requires the
      // single root packages/shared/ copy the tools layout needs them too. Skipped:
      // @memda (handled below), the root bin dir name (linked below), and any entry whose
      // realpath lands inside the ctm dir, so no CTM file is reachable through it.
      const tmpModules = path.join(tmpRoot, 'node_modules');
      const realModules = path.join(realRepoRoot, 'node_modules');
      const ctmRealDir = fs.realpathSync(ctmDirAbs);
      fs.mkdirSync(tmpModules, { recursive: true });
      for (const name of fs.existsSync(realModules) ? fs.readdirSync(realModules) : []) {
        if (name === '@memda' || name === rootBinRelFromRoot) continue;
        const entryPath = path.join(realModules, name);
        if (!fs.existsSync(entryPath)) continue; // broken link; nothing to borrow
        const real = fs.realpathSync(entryPath);
        if (real === ctmRealDir || real.startsWith(ctmRealDir + path.sep)) continue;
        fs.symlinkSync(path.join(realModules, name), path.join(tmpModules, name));
      }
      if (hasWorkspaceLinks) {
        // Inside node_modules/@memda/, create every real workspace-link entry EXCEPT
        // ctm (by realpath, never by name — linking it would let a leftover
        // require of a @memda/<ctm>/... path succeed and mask the regression this test
        // exists to catch; the export specifier check reads a quoted require of a
        // placeholder package as a real one, so never quote one here), pointing at the
        // TMP root's own package dirs so the isolated root never reaches back out to the
        // real repo.
        fs.mkdirSync(path.join(tmpModules, '@memda'), { recursive: true });
        const agentReal = fs.realpathSync(agentDirAbs);
        const sharedReal = fs.realpathSync(sharedDirAbs);
        const ctmReal = fs.realpathSync(ctmDirAbs);
        for (const entry of fs.readdirSync(memdaScopeDir)) {
          let real;
          try {
            real = fs.realpathSync(path.join(memdaScopeDir, entry));
          } catch {
            continue; // broken link; nothing to borrow
          }
          if (real === ctmReal) continue; // never link ctm — see comment above
          let tmpTarget = null;
          if (real === agentReal) tmpTarget = path.join(tmpRoot, agentRelFromRoot);
          else if (real === sharedReal) tmpTarget = path.join(tmpRoot, sharedRelFromRoot);
          else continue; // some other workspace package; not needed for this probe
          fs.symlinkSync(tmpTarget, path.join(tmpModules, '@memda', entry), 'dir');
        }
        // THE FIX: a module reached via node_modules/@memda/<pkg>/... is one path
        // segment deeper than the real packages/<pkg>/... location, and
        // --preserve-symlinks never collapses that offset. shared's relative require of
        // the root bin dir (computed at the real, shallower depth) resolves one
        // directory too deep unless the root bin dir is ALSO linked here, two levels up
        // from node_modules/@memda/<shared>.
        fs.symlinkSync(rootBinDirAbs, path.join(tmpModules, rootBinRelFromRoot), 'dir');
      }

      assert.equal(
        fs.existsSync(path.join(tmpRoot, ctmRelFromRoot)),
        false,
        `sanity: ${ctmRelFromRoot} must not exist in the isolated tmp root`,
      );
      if (hasWorkspaceLinks && ctmPackageEntry) {
        // A filesystem check, not a computed require.resolve (dynamic-require-lint): the isolated
        // root's only node_modules is tmpRoot's own, so no @memda/<ctm> entry there means none resolves.
        assert.equal(
          fs.existsSync(path.join(tmpRoot, 'node_modules', '@memda', ctmPackageEntry)),
          false,
          `sanity: @memda/${ctmPackageEntry} must not exist in the isolated tmp root's node_modules`,
        );
      }

      const brainPath = path.join(tmpRoot, agentRelFromRoot, 'brain.js');
      const probe = `
        process.env.MEMDA_DATA_DIR = ${JSON.stringify(tmpData)};
        try {
          require(${JSON.stringify(brainPath)});
          process.stdout.write('LOAD_OK');
        } catch (e) {
          process.stdout.write('LOAD_FAIL:' + (e && e.message));
          process.exit(1);
        }
      `;
      const result = spawnSync(execPath, ['--preserve-symlinks', '-e', probe], {
        cwd: tmpRoot,
        encoding: 'utf8',
        env: { ...process.env, MEMDA_DATA_DIR: tmpData },
      });

      assert.equal(
        result.status,
        0,
        `brain.js failed to load in isolation: ${result.stdout}\n${result.stderr}`,
      );
      assert.match(result.stdout, /LOAD_OK/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });

  it('host-identity resolution alone needs no CTM require', () => {
    const brainSrc = fs.readFileSync(path.join(agentDirAbs, 'brain.js'), 'utf8');
    const hostIdentitySrc = fs.readFileSync(path.join(agentDirAbs, 'lib', 'brain-host-identity.js'), 'utf8');

    // Match each require() call's literal argument and check whether it points at CTM —
    // either as a path segment equal to the CTM dir's own basename (relative-require
    // form: tools '../ctm...', destination '../../ctm...')
    // or, when the destination's workspace links apply, the bare package-specifier form
    // ('@memda/<ctm>') the export transform produces for cross-package requires. Both
    // needles are derived from disk, not hard-coded, so the guard stays meaningful in
    // both layouts.
    const ctmBaseName = path.basename(ctmDirAbs);
    const ctmPackageSpecifier = ctmPackageEntry ? `@memda/${ctmPackageEntry}` : null;

    function ctmRequiresIn(src) {
      const hits = [];
      for (const m of src.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
        const argPath = m[1];
        const segments = argPath.split('/');
        const isCtm =
          segments.includes(ctmBaseName) ||
          (ctmPackageSpecifier && (argPath === ctmPackageSpecifier || argPath.startsWith(`${ctmPackageSpecifier}/`)));
        if (isCtm) hits.push(m[0]);
      }
      return hits;
    }

    for (const [name, src] of [['brain.js', brainSrc], ['lib/brain-host-identity.js', hostIdentitySrc]]) {
      assert.deepEqual(ctmRequiresIn(src), [], `${name} must not require() anything under CTM`);
    }
  });
});
