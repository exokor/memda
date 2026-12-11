'use strict';

// The budget tool spawns a child `node --test`, so this lives in the
// integration tier. measureTestPaths is driven in-process (no CLI shell-out) so the slot
// bookkeeping is observable directly.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { measureTestPaths, DEFAULT_ROOT } = require('../tools/test-path-budget');

// A throwaway "project" (its own package.json so the child's project root is unambiguous)
// holding one generated test file.
function mkScratchTest(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-budget-src-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "path-budget-scratch", "private": true }\n');
  const file = path.join(dir, 'generated.test.js');
  fs.writeFileSync(file, source);
  return { dir, file };
}

const PASSING_TEST = `'use strict';
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
test('creates 50 files under os.tmpdir()', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-'));
  for (let i = 0; i < 50; i += 1) fs.writeFileSync(path.join(dir, 'f' + i), 'x');
});
`;

// The meter cannot count on a host whose FSEvents stream is lagging; it says so itself with
// exit 3 when its canary write is not delivered (observed: "canary not delivered within
// 2000 ms"). That is
// the meter's documented degraded verdict, not a counting or exit-mapping result, so the cases
// that call it cannot be judged on that run. Every call goes through this check, not only the first.
function skippedAsDegraded(t, result) {
  if (result.code !== 3) return false;
  assert.equal(result.verdict, 'degraded', JSON.stringify(result));
  t.skip(`host FSEvents degraded during this run: ${result.reason}`);
  return true;
}

const FAILING_TEST = `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
test('fails on purpose', () => { assert.equal(1, 2); });
`;

test('measureTestPaths counts >= 50 unique paths and maps the budget to exit 0/1', async (t) => {
  const scratch = mkScratchTest(PASSING_TEST);
  try {
    const ok = await measureTestPaths({ testFile: scratch.file, budget: 100 });
    if (skippedAsDegraded(t, ok)) return;
    assert.equal(ok.verdict, 'ok', JSON.stringify(ok));
    assert.equal(ok.code, 0);
    assert.ok(ok.uniquePaths >= 50, `uniquePaths=${ok.uniquePaths}`);
    assert.ok(ok.events >= 50, `events=${ok.events}`);

    const over = await measureTestPaths({ testFile: scratch.file, budget: 10 });
    if (skippedAsDegraded(t, over)) return;
    assert.equal(over.verdict, 'over-budget', JSON.stringify(over));
    assert.equal(over.code, 1);
    assert.ok(over.uniquePaths >= 50, `uniquePaths=${over.uniquePaths}`);
  } finally {
    fs.rmSync(scratch.dir, { recursive: true, force: true });
  }
});

test('measureTestPaths returns exit 2 when the test itself fails', async (t) => {
  const scratch = mkScratchTest(FAILING_TEST);
  try {
    const result = await measureTestPaths({ testFile: scratch.file, budget: 100 });
    if (skippedAsDegraded(t, result)) return;
    assert.equal(result.verdict, 'failed', JSON.stringify(result));
    assert.equal(result.code, 2);
  } finally {
    fs.rmSync(scratch.dir, { recursive: true, force: true });
  }
});

test('concurrent measureTestPaths calls take different slots and release both locks', async () => {
  const a = mkScratchTest(PASSING_TEST);
  const b = mkScratchTest(PASSING_TEST);
  try {
    const [ra, rb] = await Promise.all([
      measureTestPaths({ testFile: a.file, budget: 1000 }),
      measureTestPaths({ testFile: b.file, budget: 1000 }),
    ]);
    assert.notEqual(ra.slot, rb.slot, `both runs took slot ${ra.slot}`);
    assert.equal(fs.existsSync(path.join(DEFAULT_ROOT, `slot-${ra.slot}.lock`)), false, 'slot a lock must be released');
    assert.equal(fs.existsSync(path.join(DEFAULT_ROOT, `slot-${rb.slot}.lock`)), false, 'slot b lock must be released');
  } finally {
    fs.rmSync(a.dir, { recursive: true, force: true });
    fs.rmSync(b.dir, { recursive: true, force: true });
  }
});
