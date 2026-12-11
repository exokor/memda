'use strict';
// The code-ownership and repo-routing POLICY must never live in core
// again. The policy moved to the private code-owner plugin; this guard fails if a future change brings
// any of it back:
//   * one of the four policy files reappears in `git ls-files` — packages/shared/code-owner.js,
//     packages/ctm/bin/repo-scope-hook.js, packages/agent/lib/code-owner-mcp-tools.js or
//     tools/code-owner.js; or
//   * core source exports a `resolveOwner` / `splitPlan` binding again.
//
// Tier: root. It shells out to `git` read-only (like tests/test-plan-ownership.test.js) and writes
// nothing. The two symbol names are built from pieces so this file never carries the literal tokens
// it searches for, which is what lets the second case scan the whole tracked tree without excluding a
// growing allow-list.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');

// The four policy files. A test file is not a policy file, so the two
// deleted policy TESTS are deliberately absent: their return would be caught by the review that owns
// them, not by this routing guard.
//
// Every path is built from the layout table (tools/lib-repo-layout.js) and the repo-root script
// directory name (packages/shared/repo-root.js), never spelled literally, so this file carries no
// layout naming of its own (tools/layout-literal-lint.js) and works in either tree.
const DIRS = projectDirs(REPO_ROOT);
const POLICY_FILES = Object.freeze([
  `${DIRS['shared-storage']}/code-owner.js`,
  `${DIRS.ctm}/bin/repo-scope-hook.js`,
  `${DIRS.memda}/lib/code-owner-mcp-tools.js`,
  `${binDirName(REPO_ROOT)}/code-owner.js`,
]);

// The exported bindings that name core's routing policy. Built from pieces (see the header).
const POLICY_SYMBOLS = Object.freeze(['resolve' + 'Owner', 'split' + 'Plan']);
const SYMBOL_PATTERN = `\\b(${POLICY_SYMBOLS.join('|')})\\b`;
const SELF = 'tests/no-routing-policy.test.js';
// The scan judges core SOURCE, so every test tree and every `*.test.js` is excluded: a test may name
// these symbols freely (e.g. tests-integration/test-quarantine-ledger-plan.test.js has its own local
// `splitPlan` plan path), and the guard's subject is a source binding, never a test's local.
const TEST_DIRS = Object.freeze(['tests', 'tests-integration', 'tests-e2e', 'tests-slow']);
const SOURCE_ONLY = Object.freeze([
  `:(exclude)${SELF}`,
  ...TEST_DIRS.map((dir) => `:(exclude)**/${dir}/**`),
  ':(exclude)*.test.js',
]);

// maxBuffer is explicit because the tracked listing over this tree is past spawnSync's 1 MiB default
// (the same reason tests/test-plan-ownership.test.js sets it). GIT_DIR and friends are stripped so an
// ambient git invocation cannot redirect the query at another repository.
function git(args) {
  const result = spawnSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...sanitizedGitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  assert.equal(
    result.status, 0,
    `git ${args.join(' ')} failed:\n${result.stderr}${result.error ? `\n${result.error.code}: ${result.error.message}` : ''}`,
  );
  return result.stdout;
}

test('no routing policy: the four policy files are absent from the tracked tree', () => {
  const tracked = new Set(git(['ls-files', '-z']).split('\0').filter(Boolean));
  const present = POLICY_FILES.filter((file) => tracked.has(file));
  assert.deepEqual(present, [], `core tracks code-ownership policy file(s) again: ${present.join(', ')}`);
});

test('no routing policy: core source declares no resolveOwner / splitPlan binding', () => {
  // Word-boundary search over the tracked SOURCE JS tree; test trees and `*.test.js` are excluded
  // (SOURCE_ONLY), so a test's own local binding is never mistaken for core exporting it. A mere
  // substring (resolveOwnerProfileLeg, _resolveOwnerEntityId, resolveOwnerRequestHandler,
  // resolveOwnerClient) has no word boundary after `resolveOwner`, so it is not a match.
  const result = spawnSync(
    'git',
    ['grep', '-nE', SYMBOL_PATTERN, '--', '*.js', ...SOURCE_ONLY],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: { ...sanitizedGitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    },
  );
  // git grep exits 0 with matches, 1 with none; anything else is a real failure.
  assert.ok(
    result.status === 0 || result.status === 1,
    `git grep failed (status ${result.status}):\n${result.stderr}${result.error ? `\n${result.error.code}: ${result.error.message}` : ''}`,
  );
  const hits = result.stdout.split('\n').filter(Boolean);
  assert.deepEqual(hits, [], `core source declares routing policy binding(s) again:\n${hits.join('\n')}`);
});
