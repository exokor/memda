'use strict';

// A4 (docs/contributing/split-files.md): preloaded into every test child (tools/lib-test-env.js, via
// NODE_OPTIONS --require). Test and test-helper modules (any module under a `tests*/` directory)
// get an `fs` whose utf8 readFileSync sees the PRE-SPLIT text of split files:
//   - an entry that has sections (server.js, db.js, lib/..., agent files,
//     closure/script-mode browser files: index.html, js/app/models-tab.js; css-mode stylesheets)  -> its virtual text V
//   - a section file the codemod generated                                  -> '' (its code is
//     already part of its entry's V, so tests that walk production files do not count it twice)
// Production modules keep the real fs. This is the generic resolution layer: a test that reads
// server.js / db.js / any other split entry, directly or through a local helper or a file walk,
// keeps asserting against the logical source without per-test edits as lanes split more files.
// Opt out for one read with `fs.readFileSync(p, { encoding: 'utf8', a4Physical: true })`-style
// code is not needed: tests that must see physical text use fs.promises or a Buffer read.

const path = require('node:path');
const realFs = require('node:fs');

if (!global.__a4TestFsInstalled) {
  global.__a4TestFsInstalled = true;
  let virtual = null;
  let resolving = false; // true while this layer's own reader reads the physical files (see below)
  const lazy = () => virtual || (virtual = require('./a4-virtual'));
  // The repository this layer ships in (tools/lib -> root here, tools/lib -> root in an export).
  const REPO_ROOT = path.resolve(__dirname, '..', '..');
  const TEST_DIR_RE = /(?:^|[\\/])(?:tests|tests-integration|tests-e2e)[\\/]/;
  // The `tests*/` segment has to be one INSIDE this repository: the same test on an absolute path
  // also matches a checkout whose own path contains `/tests/` (a worktree whose own absolute path
  // contains `/tests/` would make this layer's reader tools/lib/a4-virtual.js itself look like a
  // test module, so the reader's internal reads re-enter the patch and recurse until the stack
  // runs out, which the catch below swallows -- a tests/ caller then gets the raw entry text).
  // A caller outside the repository is still measured on its absolute path.
  const belowRoot = (file) => {
    const abs = file.startsWith('file://') ? file.slice('file://'.length) : file;
    return abs.startsWith(`${REPO_ROOT}${path.sep}`) ? abs.slice(REPO_ROOT.length + 1) : abs;
  };
  const isUtf8 = (opts) => {
    const enc = typeof opts === 'string' ? opts : opts && opts.encoding;
    return typeof enc === 'string' && /^utf-?8$/i.test(enc);
  };
  // The immediate caller of readFileSync (first frame outside this file) decides: only reads issued
  // from a test/test-helper module are virtualised; production code keeps raw text.
  const calledFromTest = () => {
    const stack = String(new Error().stack).split('\n').slice(1);
    for (const line of stack) {
      if (line.includes(__filename) || line.includes('node:internal')) continue;
      const m = /\(?((?:file:\/\/)?\/[^():]+|[A-Za-z]:[^():]+)(?::\d+){0,2}\)?\s*$/.exec(line);
      return !!m && TEST_DIR_RE.test(belowRoot(m[1]));
    }
    return false;
  };
  const original = realFs.readFileSync;
  // Patched in place (not a wrapper object) so tests that monkeypatch other fs functions keep working.
  realFs.readFileSync = function readFileSync(file, opts) {
    const raw = original.apply(this, arguments);
    if (typeof raw !== 'string' || !isUtf8(opts) || typeof file === 'number') return raw;
    // The reader below reconstructs from the physical files, so a read it issues must never be
    // virtualised again: re-entering here would recurse (readFileSync -> readVirtualSource ->
    // readFileSync ...) until the stack ran out.
    if (resolving) return raw;
    const section = raw.startsWith('// @a4-section ') || raw.startsWith('/* @a4-section ');
    if (!section && !raw.includes('@a4-link-begin') && !raw.includes('@a4-plain-begin') && !raw.includes('// @a4-moved ') && !raw.includes('/* @a4-moved ')) return raw;
    if (!calledFromTest()) return raw;
    if (section) return '';
    resolving = true;
    try { return lazy().readVirtualSource(path.resolve(String(file instanceof URL ? file.pathname : file))); } catch (error) {
      /* expected: a fixture file that merely mentions the markers is not a split entry -> raw text */
      void error;
      return raw;
    } finally {
      resolving = false;
    }
  };
}
