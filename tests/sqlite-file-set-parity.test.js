'use strict';

// Sibling-helper equality:
// removeSqliteFileSet() is one artifact with two copies — packages/ctm/lib/sqlite-file-set.js
// (what CTM's db.js requires) and packages/shared/sqlite-file-set.js (what packages/agent/brain.js requires). Two
// copies exist because a standalone Memda install has no CTM checkout (packages/agent/agent.js loads CTM
// libs only as optional), so a single shared module is not an option. The copies therefore have to
// be kept identical by test, exactly like other packages/shared/*.js files that memda requires directly
// (tools/lint-shared-copy-parity.js) — except this pair is packages/ctm/lib/ vs packages/shared/, not
// packages/shared/ vs a packages/agent/shared/ twin (the former packages/agent/shared/sqlite-file-set.js was moved to
// packages/shared/sqlite-file-set.js: it had no other copy, so there was nothing to
// de-duplicate there, only a rename).
//
// This pair is NOT registered in tools/lint-shared-copy-parity.js — that allowlist lives with its
// own rule and is not owned here — so the equality assertion is a plain test.
// Byte equality is what is asserted (a text diff alone would allow a rewrite that silently changes
// behaviour in one copy only), plus a behavioural smoke check of both copies.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_COPY = require.resolve('../packages/ctm/lib/sqlite-file-set');
const MEMDA_COPY = require.resolve('../packages/shared/sqlite-file-set');

test('sqlite-file-set.js: the CTM and Memda copies are byte-identical', () => {
  assert.ok(fs.existsSync(CTM_COPY), `missing ${path.relative(REPO_ROOT, CTM_COPY)}`);
  assert.ok(fs.existsSync(MEMDA_COPY), `missing ${path.relative(REPO_ROOT, MEMDA_COPY)}`);
  const ctm = fs.readFileSync(CTM_COPY);
  const memda = fs.readFileSync(MEMDA_COPY);
  assert.ok(
    ctm.equals(memda),
    'packages/ctm/lib/sqlite-file-set.js and packages/shared/sqlite-file-set.js have drifted — '
      + 'edit one, then copy it byte-for-byte over the other.',
  );
});

test('both copies export the same sidecar list and remove a whole file set', () => {
 // Literal specifiers on purpose: a computed require is invisible to
 // tools/test-impact-graph.js and would need a tests/dynamic-requires.json entry.
  const copies = [
    ['ctm', require('../packages/ctm/lib/sqlite-file-set')],
    ['memda', require('../packages/shared/sqlite-file-set')],
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-file-set-'));
  try {
    for (const [label, mod] of copies) {
      assert.deepEqual(mod.SQLITE_SIDECARS, ['', '-journal', '-wal', '-shm'], `${label}: sidecar list`);
      const base = path.join(dir, `${label}.db`);
      const existing = [`${base}`, `${base}-wal`, `${base}-shm`];
      for (const p of existing) fs.writeFileSync(p, 'x');
      assert.equal(fs.existsSync(`${base}-journal`), false, `${label}: -journal is intentionally absent`);
      assert.equal(mod.removeSqliteFileSet(base), 3, `${label}: removes base + the sidecars present`);
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        assert.equal(fs.existsSync(`${base}${suffix}`), false, `${label}: ${suffix || 'base'} must be gone`);
      }
      assert.equal(mod.removeSqliteFileSet(base), 0, `${label}: an already-clean path is a no-op`);
      assert.equal(mod.removeSqliteFileSet(''), 0, `${label}: an empty path removes nothing`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
