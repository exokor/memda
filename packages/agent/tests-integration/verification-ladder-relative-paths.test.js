'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveVerificationLadder } = require('../coding/verification-ladder');
const { InstructionService } = require('../coding/instruction-service');

// Production defect this pins: changedFiles arrive REPO-RELATIVE, and a
// relative path handed to instructionService.discoverForFile() resolves
// against process.cwd() — in production the Memda server's own directory,
// never the session's workspace. The top rung therefore resolved NOTHING live, and the
// harness told the user "no verification command was found for the changed
// files" while the model's own reply quoted the commands out of the very
// CLAUDE.md the ladder had failed to read.
//
// The test runs from a DELIBERATELY UNRELATED cwd, because that is the whole
// bug: it passes from a lucky cwd and fails from any other.
function withFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ladder-rel-'));
  const root = fs.realpathSync(dir);
  try {
    fs.mkdirSync(path.join(root, 'pkg-a'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'touched.js'), '// changed\n');
    // Root manifest deliberately has NO test script — the monorepo shape that
    // made the cwd-only hook detection report "no verifier".
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', scripts: { build: 'true' } }));
    fs.writeFileSync(path.join(root, 'pkg-a', 'package.json'), JSON.stringify({ name: 'pkg-a', scripts: { test: 'node --test' } }));
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), [
      '# Fixture', '', '## Testing', '',
      '- **A**: `cd pkg-a && npm test`', '',
    ].join('\n'));
    return fn(root);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a repo-relative changed file resolves R0 from an unrelated cwd', () => {
  withFixture((root) => {
    const original = process.cwd();
    // The essential part: stand somewhere with no relationship to `root`.
    process.chdir(os.tmpdir());
    try {
      const svc = new InstructionService({ projectRoot: root });
      const ladder = resolveVerificationLadder({
        root,
        changedFiles: ['src/touched.js'], // RELATIVE, as production supplies
        instructionService: svc,
      });
      const r0 = ladder.rungs.filter((r) => r.rung === 'R0');
      assert.equal(ladder.resolvedFrom, 'declared', 'declared beats inferred when CLAUDE.md declares a command');
      assert.ok(r0.length > 0, 'R0 must resolve from the relative path');
      assert.equal(r0[0].command, 'cd pkg-a && npm test');
      assert.match(r0[0].source, /CLAUDE\.md:\d+/);
    } finally {
      process.chdir(original);
    }
  });
});

test('relative and absolute changed files resolve identically', () => {
  withFixture((root) => {
    const original = process.cwd();
    process.chdir(os.tmpdir());
    try {
      const svc = new InstructionService({ projectRoot: root });
      const rel = resolveVerificationLadder({ root, changedFiles: ['src/touched.js'], instructionService: svc });
      const abs = resolveVerificationLadder({ root, changedFiles: [path.join(root, 'src/touched.js')], instructionService: svc });
      const cmds = (l) => l.rungs.map((r) => `${r.rung}:${r.command}`);
      assert.deepEqual(cmds(rel), cmds(abs), 'path form must not change what the ladder finds');
      assert.equal(rel.resolvedFrom, abs.resolvedFrom);
    } finally {
      process.chdir(original);
    }
  });
});
