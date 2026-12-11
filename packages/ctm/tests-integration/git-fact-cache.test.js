'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const gitUtils = require('../git-utils');

// Build a throwaway git repo with one commit so HEAD/main resolve.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gitcache-'));
  const run = (args) => execFileSync('git', ['-C', dir, ...args], { env: sanitizedGitEnv(), stdio: 'pipe' });
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  return dir;
}

describe('git-fact cache', () => {
  let dir;
  before(() => { dir = makeRepo(); });
  after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  it('serves repeated calls from the per-cwd cache (same object within TTL)', async () => {
    gitUtils._invalidateGitFactCache();
    const a = await gitUtils.getDefaultReviewBase(dir);
    const b = await gitUtils.getDefaultReviewBase(dir);
    assert.equal(a, b, 'second call within TTL returns the identical cached object');
    assert.ok(a && typeof a.kind === 'string', 'shape preserved');
  });

  it('dedupes concurrent callers into one in-flight result', async () => {
    gitUtils._invalidateGitFactCache();
    const [x, y] = await Promise.all([
      gitUtils.getDefaultReviewBase(dir),
      gitUtils.getDefaultReviewBase(dir),
    ]);
    assert.equal(x, y, 'concurrent callers share one git invocation / result');
  });

  it('invalidation forces a fresh (but equivalent) result', async () => {
    const a = await gitUtils.getDefaultReviewBase(dir);
    gitUtils._invalidateGitFactCache();
    const c = await gitUtils.getDefaultReviewBase(dir);
    assert.notEqual(a, c, 'after invalidation a new object is produced');
    assert.deepEqual(c, a, 'the recomputed value matches');
  });

  it('caches resolveMainBranch and getDefaultDiffStat too', async () => {
    gitUtils._invalidateGitFactCache();
    const m1 = await gitUtils.resolveMainBranch(dir);
    const m2 = await gitUtils.resolveMainBranch(dir);
    assert.equal(m1, 'main');
    assert.equal(m1, m2);
    const d1 = await gitUtils.getDefaultDiffStat(dir);
    const d2 = await gitUtils.getDefaultDiffStat(dir);
    assert.equal(d1, d2, 'diff-stat served from cache within TTL');
    assert.ok(d1 && Array.isArray(d1.files), 'diff-stat shape preserved');
  });
});
