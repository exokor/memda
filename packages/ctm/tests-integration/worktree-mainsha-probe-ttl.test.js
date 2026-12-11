'use strict';

// `_cheapMainSha` (one `git rev-parse` spawn) must not run on every `_cachedRichWorktrees`
// call — including 30s-TTL cache HITS. `_cheapMainShaTtl` TTL-gates that probe (default 5000ms,
// env CTM_MAIN_SHA_PROBE_TTL_MS), and the dedicated `listRichWorktrees` op piggybacks a mainSha
// probe onto its existing git fan-out so a fresh compute costs zero EXTRA main-thread spawns.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extractBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('two _cheapMainShaTtl calls within the TTL window spawn git at most once', async () => {
  const block = extractBlock(
    serverSource,
    'function _cheapMainSha(root) {',
    'let _richWorktreesLastMainSha',
  );
  let calls = 0;
  const sandbox = {
    process: { env: {} },
    Number,
    Date,
    Map,
    Promise,
    _runWorktreeWorkerOp: async (op, payload) => {
      calls += 1;
      assert.equal(op, 'mainSha');
      assert.equal(payload.cwd, '/repo');
      return { mainSha: 'deadbeef' };
    },
  };
  vm.runInNewContext(`${block}\nthis.cheapMainShaTtl = _cheapMainShaTtl;`, sandbox);

  const first = await sandbox.cheapMainShaTtl('/repo');
  const second = await sandbox.cheapMainShaTtl('/repo');

  assert.equal(first, 'deadbeef');
  assert.equal(second, 'deadbeef');
  assert.equal(calls, 1, 'second cache-hit-window call must not re-spawn git');
});

test('distinct roots each get their own probe (not globally shared)', async () => {
  const block = extractBlock(
    serverSource,
    'function _cheapMainSha(root) {',
    'let _richWorktreesLastMainSha',
  );
  const probed = [];
  const sandbox = {
    process: { env: {} },
    Number,
    Date,
    Map,
    Promise,
    _runWorktreeWorkerOp: async (op, payload) => {
      assert.equal(op, 'mainSha');
      probed.push(payload.cwd);
      return { mainSha: `sha-for-${payload.cwd}` };
    },
  };
  vm.runInNewContext(`${block}\nthis.cheapMainShaTtl = _cheapMainShaTtl;`, sandbox);

  await sandbox.cheapMainShaTtl('/repo-a');
  await sandbox.cheapMainShaTtl('/repo-b');
  await sandbox.cheapMainShaTtl('/repo-a'); // still within TTL -> cached, no new spawn

  assert.equal(probed.length, 2, 'one worker probe per distinct root, not per call');
});

test('the dedicated listRichWorktrees op returns mainSha piggybacked on the same fan-out', async () => {
  const { createWorktreeWorkerClient } = require('../lib/worktree-worker-client');
  const gitDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ctm-mainsha-probe-'));
  const run = (args) => execFileSync('git', ['-C', gitDir, ...args], { env: sanitizedGitEnv(), stdio: 'pipe' });
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.email', 't@t']);
  run(['config', 'user.name', 't']);
  fs.writeFileSync(nodePath.join(gitDir, 'f.txt'), 'hi');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  const expectedSha = execFileSync('git', ['-C', gitDir, 'rev-parse', 'main'], { env: sanitizedGitEnv(), encoding: 'utf8' }).trim();

  // No requestTimeoutMs override. The client's production default (60 s,
  // lib/worktree-worker-client.js:9) is the only budget here; a happy-path call must never
  // shrink it, and the pool's own request settles long before either number matters.
  const pool = createWorktreeWorkerClient();
  try {
    const res = await pool.request('listRichWorktrees', { cwd: gitDir, opts: { mainBranch: 'main' } });
    assert.ok(Array.isArray(res.worktrees), 'worktrees array present');
    assert.equal(res.mainSha, expectedSha, 'mainSha matches a direct rev-parse of the same repo');
  } finally {
    await pool.close();
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
});
