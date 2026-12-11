'use strict';

// The "clean-worktree" check: the
// checked-in packages/ctm/docs/INDEX.html must be exactly what
// tools/generate-doc-index.js produces right now. Stale = someone edited a doc's
// status without regenerating the index (or vice versa).

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const docsDir = path.join(repoRoot, 'packages', 'ctm', 'docs');

// The open-source tree carries no design-doc tree; there is no index to keep fresh there.
test('docs/INDEX.html is byte-identical to a fresh regeneration', { skip: !require('node:fs').existsSync(docsDir) && 'docs tree not present' }, () => {
  const generator = path.join(repoRoot, 'tools', 'generate-doc-index.js');
  try {
    execFileSync(process.execPath, [generator, '--docs-dir', docsDir, '--check'], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    assert.fail(`docs/INDEX.html is stale: ${(error.stdout || '') + (error.stderr || '')}`);
  }
});
