'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveVerificationLadder } = require('../coding/verification-ladder');
const { InstructionService } = require('../coding/instruction-service');

// "Recorded commands are re-proven on use, and demoted on failure. A stale
// entry is never silently obeyed and never silently deleted."
//
// Measured defects these pin, all found by probing scenario 2 (a BROKEN
// instruction file) rather than scenario 3 (a good one):
//   * `npm run nonexistent-script` was promoted to the top rung and ranked FIRST, above
//     working inferred commands — a stale file displacing working inference.
//   * A declaration naming a directory that does not exist was dropped in
//     TOTAL silence, making a broken file byte-identical to no file at all.
// Staleness is decided STATICALLY (read the manifest); the command is never run.
const MANIFEST = JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } });

function withRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-broken-decl-'));
  const root = fs.realpathSync(dir);
  try {
    for (const [rel, contents] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), contents);
    }
    const warnings = [];
    const ladder = resolveVerificationLadder({
      root,
      changedFiles: ['src/a.js'],
      instructionService: new InstructionService({ projectRoot: root }),
      config: { logger: { warn: (m) => warnings.push(String(m)) } },
    });
    return fn({ ladder, warnings, root });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a declared script missing from package.json is demoted below working rungs and reported', () => {
  withRepo({
    'src/a.js': '//x',
    'package.json': MANIFEST,
    'AGENTS.md': '# G\n\n## Testing\n\n- run `npm run nonexistent-script`\n',
  }, ({ ladder, warnings }) => {
    assert.equal(ladder.resolvedFrom, 'inferred', 'a stale declaration must not be reported as a resolved declaration');
    const broken = ladder.rungs.find((r) => r.command.includes('nonexistent-script'));
    assert.ok(broken, 'the declaration is kept, never silently deleted');
    assert.ok(broken.stale, 'and is marked stale');
    assert.equal(ladder.rungs[0].rung, 'R1', 'a working command must outrank the stale one');
    assert.ok(warnings.some((w) => /stale/i.test(w) && /nonexistent-script/.test(w)), 'the demotion must be reported');
  });
});

test('a declared cwd that does not exist is reported, not silently dropped', () => {
  withRepo({
    'src/a.js': '//x',
    'package.json': MANIFEST,
    'AGENTS.md': '# G\n\n## Testing\n\n- run `cd ghost-pkg && npm test`\n',
  }, ({ ladder, warnings }) => {
    assert.equal(ladder.resolvedFrom, 'inferred');
    assert.ok(
      warnings.some((w) => /ghost-pkg|does not exist/.test(w)),
      'a broken declaration must not be indistinguishable from no declaration',
    );
  });
});

test('an unterminated verification block is reported and the file still yields commands', () => {
  withRepo({
    'src/a.js': '//x',
    'package.json': MANIFEST,
    // Opened, never closed.
    'AGENTS.md': '<!-- memda:verification v1 -->\n## Verification\n- **run** `npm test`\n',
  }, ({ ladder, warnings }) => {
    assert.ok(warnings.some((w) => /never closed/i.test(w)), 'the malformed block must be reported');
    assert.ok(ladder.rungs.length > 0, 'a malformed block must not cost the file its commands');
  });
});

test('a healthy repo stays silent — silence must mean "nothing to say"', () => {
  withRepo({
    'src/a.js': '//x',
    'package.json': MANIFEST,
    'AGENTS.md': '# G\n\n## Testing\n\n- run `npm test`\n',
  }, ({ ladder, warnings }) => {
    assert.equal(ladder.resolvedFrom, 'declared');
    assert.equal(ladder.rungs[0].rung, 'R0');
    assert.equal(ladder.rungs[0].stale, null);
    assert.deepEqual(warnings, [], 'no warning may fire for a healthy declaration');
  });
});

test('scenario 1 — a virgin repo resolves nothing and says nothing', () => {
  withRepo({ 'src/a.js': '//x' }, ({ ladder, warnings }) => {
    assert.equal(ladder.resolvedFrom, 'none');
    assert.deepEqual(ladder.rungs, []);
    assert.deepEqual(warnings, [], 'absence of a declaration is not a defect to warn about');
  });
});
