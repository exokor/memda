'use strict';
// @test-inputs: ../tools/test-file-count-lint.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const LINT_BIN = path.join(REPO_ROOT, 'tools', 'test-file-count-lint.js');

// Keep every scratch write OUT of the tree. Each case also
// removes its own root in `finally`; this after-hook is the safety net.
const scratchRoots = [];
function makeTempProject(fileCount) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'file-count-lint-'));
  scratchRoots.push(tmpRoot);
  const tierDir = path.join(tmpRoot, 'some-tier');
  fs.mkdirSync(tierDir, { recursive: true });
  for (let i = 0; i < fileCount; i += 1) {
    fs.writeFileSync(path.join(tierDir, `f${i}.test.js`), "'use strict';\n");
  }
  const lintDir = path.join(tmpRoot, 'lint');
  fs.mkdirSync(lintDir, { recursive: true });
  return { tmpRoot, tierDir, baselinePath: path.join(lintDir, 'test-file-count-baseline.json') };
}
test.after(() => {
  for (const dir of scratchRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function run(baselinePath, args) {
  return spawnSync(process.execPath, [LINT_BIN, '--config', baselinePath, ...args], { encoding: 'utf8' });
}

test('ceiling equal to current count passes', () => {
  const { tmpRoot, baselinePath } = makeTempProject(5);
  try {
    fs.writeFileSync(baselinePath, JSON.stringify({ ceilings: { 'some-tier': 5 }, glob: '*.test.js' }));
    const result = run(baselinePath, []);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('count exceeding ceiling fails', () => {
  const { tmpRoot, baselinePath } = makeTempProject(6);
  try {
    fs.writeFileSync(baselinePath, JSON.stringify({ ceilings: { 'some-tier': 5 }, glob: '*.test.js' }));
    const result = run(baselinePath, []);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /some-tier: 6 files > ceiling 5/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('--update-baseline lowers the ceiling but never raises it, preserving the rest of the ledger', () => {
  const { tmpRoot, tierDir, baselinePath } = makeTempProject(5);
  try {
    // A real ledger carries reason/opaque metadata beside ceilings+glob. The
    // sanctioned updater replaces the counts and must carry everything else
    // through -- byte-for-byte, in canonical form.
    const before = {
      ceilings: { 'some-tier': 10 },
      glob: '*.test.js',
      reason: 'lowered after the merge — ceiling 車 ✓',
      metadata: { includeUnicode: true, nested: { 'a/b': ['x', 'y'] } },
    };
    fs.writeFileSync(baselinePath, `${JSON.stringify(before, null, 2)}\n`);

    const lowered = run(baselinePath, ['--update-baseline']);
    assert.equal(lowered.status, 0, lowered.stderr);
    const afterLowerText = fs.readFileSync(baselinePath, 'utf8');
    assert.equal(JSON.parse(afterLowerText).ceilings['some-tier'], 5, 'the real update lowers 10 -> 5');
    assert.equal(
      afterLowerText,
      `${JSON.stringify({ ...before, ceilings: { 'some-tier': 5 } }, null, 2)}\n`,
      'the update preserves every other property and writes canonical JSON',
    );

    fs.writeFileSync(path.join(tierDir, 'new.test.js'), "'use strict';\n");
    const raiseAttempt = run(baselinePath, ['--update-baseline']);
    assert.notEqual(raiseAttempt.status, 0);
    assert.match(raiseAttempt.stderr, /would raise ceiling/);
    assert.equal(
      fs.readFileSync(baselinePath, 'utf8'),
      afterLowerText,
      'a refused raise preserves the entire before-raise byte sequence',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('--update-baseline lowers to count + headroom but never below ceiling', () => {
  // Headroom 3, 5 files, ceiling 10 -> 8; ceiling 7 stays 7 (already below
  // count + headroom, so min() keeps it).
  const atCeiling10 = makeTempProject(5);
  fs.writeFileSync(
    atCeiling10.baselinePath,
    JSON.stringify({ ceilings: { 'some-tier': 10 }, glob: '*.test.js', headroom: { 'some-tier': 3 } }),
  );
  const lowered = run(atCeiling10.baselinePath, ['--update-baseline']);
  assert.equal(lowered.status, 0, lowered.stderr);
  const afterLower = JSON.parse(fs.readFileSync(atCeiling10.baselinePath, 'utf8'));
  assert.equal(afterLower.ceilings['some-tier'], 8);

  const atCeiling7 = makeTempProject(5);
  fs.writeFileSync(
    atCeiling7.baselinePath,
    JSON.stringify({ ceilings: { 'some-tier': 7 }, glob: '*.test.js', headroom: { 'some-tier': 3 } }),
  );
  const kept = run(atCeiling7.baselinePath, ['--update-baseline']);
  assert.equal(kept.status, 0, kept.stderr);
  const afterKept = JSON.parse(fs.readFileSync(atCeiling7.baselinePath, 'utf8'));
  assert.equal(afterKept.ceilings['some-tier'], 7);
});

test('--update-baseline preserves glob, headroom and reason keys in order', () => {
  const { baselinePath } = makeTempProject(5);
  const before = {
    ceilings: { 'some-tier': 10 },
    glob: '*.test.js',
    headroom: { 'some-tier': 3 },
    'reason-2026-01-01-alpha': 'first reason',
    'reason-2026-02-02-beta': 'second reason',
  };
  fs.writeFileSync(baselinePath, JSON.stringify(before));
  const result = run(baselinePath, ['--update-baseline']);
  assert.equal(result.status, 0, result.stderr);
  const after = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.deepEqual(Object.keys(after), Object.keys(before));
  assert.equal(after.glob, '*.test.js');
  assert.deepEqual(after.headroom, { 'some-tier': 3 });
  assert.equal(after['reason-2026-01-01-alpha'], 'first reason');
  assert.equal(after['reason-2026-02-02-beta'], 'second reason');
});

test('count exceeding ceiling names the raise target count + headroom', () => {
  const { baselinePath } = makeTempProject(6);
  fs.writeFileSync(
    baselinePath,
    JSON.stringify({ ceilings: { 'some-tier': 5 }, glob: '*.test.js', headroom: { 'some-tier': 3 } }),
  );
  const result = run(baselinePath, []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /raise ceilings\.some-tier to 9 \(count 6 \+ headroom 3\)/);
});

test('slack above headroom prints a note and keeps exit 0', () => {
  const atNine = makeTempProject(5);
  fs.writeFileSync(
    atNine.baselinePath,
    JSON.stringify({ ceilings: { 'some-tier': 9 }, glob: '*.test.js', headroom: { 'some-tier': 3 } }),
  );
  const noted = run(atNine.baselinePath, []);
  assert.equal(noted.status, 0, noted.stderr);
  assert.match(noted.stdout, /note: some-tier ceiling 9 is 4 above count 5 \(headroom 3\)/);

  const atEight = makeTempProject(5);
  fs.writeFileSync(
    atEight.baselinePath,
    JSON.stringify({ ceilings: { 'some-tier': 8 }, glob: '*.test.js', headroom: { 'some-tier': 3 } }),
  );
  const notNoted = run(atEight.baselinePath, []);
  assert.equal(notNoted.status, 0, notNoted.stderr);
  assert.doesNotMatch(notNoted.stdout, /note:/);
});

test('a negative headroom is rejected', () => {
  const { baselinePath } = makeTempProject(5);
  fs.writeFileSync(
    baselinePath,
    JSON.stringify({ ceilings: { 'some-tier': 10 }, glob: '*.test.js', headroom: { 'some-tier': -1 } }),
  );
  const result = run(baselinePath, []);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /headroom/);
});
