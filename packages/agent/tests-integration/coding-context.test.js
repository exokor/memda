'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  getFileTree,
  readClaudeMd,
  getGitLog,
  findRelevantFiles,
  searchBrain,
  queryMcp,
  assembleContext,
  invalidateSnapshot,
} = require('../coding-context');

describe('coding-context', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-ctx-'));
    // Create a small project structure
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.mkdirSync(path.join(tmpDir, 'src', 'utils'));
    fs.mkdirSync(path.join(tmpDir, 'node_modules'));
    fs.mkdirSync(path.join(tmpDir, '.git'));
    fs.mkdirSync(path.join(tmpDir, 'dist'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'index.js'), 'console.log("hello");');
    fs.writeFileSync(path.join(tmpDir, 'src', 'utils', 'helper.js'), 'module.exports = {};');
    fs.writeFileSync(path.join(tmpDir, 'src', 'auth-service.js'), 'module.exports = { login() {} };');
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'foo.js'), 'ignored');
    fs.writeFileSync(path.join(tmpDir, '.git', 'config'), 'ignored');
    fs.writeFileSync(path.join(tmpDir, 'dist', 'bundle.js'), 'ignored');
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), '# Project Rules\nUse strict mode.');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({
      name: 'test-project',
      scripts: { test: 'jest', start: 'node src/index.js' },
    }));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('getFileTree', () => {
    it('includes source files with relative paths', async () => {
      const tree = await getFileTree(tmpDir);
      assert.ok(tree.includes('src/'), `tree should include src/ directory: ${tree}`);
      assert.ok(tree.includes('src/index.js'), `tree should include src/index.js: ${tree}`);
      assert.ok(tree.includes('src/utils/helper.js'), `tree should include nested file: ${tree}`);
    });

    it('excludes node_modules, .git, and dist', async () => {
      const tree = await getFileTree(tmpDir);
      assert.ok(!tree.includes('node_modules'), `tree should exclude node_modules: ${tree}`);
      assert.ok(!tree.includes('.git'), `tree should exclude .git: ${tree}`);
      assert.ok(!tree.includes('dist'), `tree should exclude dist: ${tree}`);
    });

    it('marks directories with trailing slash', async () => {
      const tree = await getFileTree(tmpDir);
      const lines = tree.split('\n').filter(Boolean);
      const srcLine = lines.find(l => l === 'src/');
      assert.ok(srcLine, `should have src/ with trailing slash: ${tree}`);
    });

    it('respects maxDepth', async () => {
      const tree = await getFileTree(tmpDir, 1);
      assert.ok(tree.includes('src/'), 'should include top-level dir');
      assert.ok(!tree.includes('src/utils/'), 'should not include deeper dirs at depth 1');
    });
  });

  describe('readClaudeMd', () => {
    it('reads existing CLAUDE.md', async () => {
      const content = await readClaudeMd(tmpDir);
      assert.ok(content.includes('# Project Rules'));
      assert.ok(content.includes('Use strict mode.'));
    });

    it('returns empty string when CLAUDE.md missing', async () => {
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-claude-'));
      try {
        const content = await readClaudeMd(emptyDir);
        assert.equal(content, '');
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });
  });

  describe('getGitLog', () => {
    it('returns empty string for non-git directory', async () => {
      const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'no-git-'));
      try {
        const log = await getGitLog(nonGit);
        assert.equal(log, '');
      } finally {
        fs.rmSync(nonGit, { recursive: true, force: true });
      }
    });

    it('returns git log for a real git repo', async () => {
      // Use the actual tools repo
      const log = await getGitLog(process.cwd(), 5);
      assert.ok(log.length > 0, 'should return some log output');
      const lines = log.trim().split('\n');
      assert.ok(lines.length <= 5, 'should respect count limit');
    });
  });

  describe('findRelevantFiles', () => {
    it('finds files matching keywords in request', async () => {
      const result = await findRelevantFiles(tmpDir, 'auth service login');
      assert.ok('src/auth-service.js' in result, `should find auth-service.js: ${Object.keys(result)}`);
      assert.ok(result['src/auth-service.js'].includes('login'));
    });

    it('returns empty map when no matches', async () => {
      const result = await findRelevantFiles(tmpDir, 'zzzznonexistent');
      assert.equal(Object.keys(result).length, 0);
    });

    it('respects maxFiles limit', async () => {
      const result = await findRelevantFiles(tmpDir, 'js helper index auth', 1);
      assert.ok(Object.keys(result).length <= 1);
    });
  });

  describe('searchBrain', () => {
    it('returns empty array when brain is null', async () => {
      const result = await searchBrain(null, 'test query');
      assert.deepEqual(result, []);
    });

    it('calls searchKnowledge with the request text and technical/preference/decision categories', async () => {
      const calls = [];
      const recalls = [];
      const fakeBrain = {
        searchKnowledge: async (opts) => { calls.push(opts); return [{ id: 'k1', subject: 'repo', predicate: 'uses', object: 'relevant', status: 'active' }]; },
      };
      const bw = require('../loops/brain-write');
      const realWrite = bw.brainWrite;
      bw.brainWrite = async (method, ids, meta) => { recalls.push({ method, ids, meta }); };
      let result;
      try { result = await searchBrain(fakeBrain, 'test query coding', 5); } finally { bw.brainWrite = realWrite; }
      assert.equal(result[0].id, 'k1');
      assert.deepEqual(calls, [{ query: 'test query coding', categories: ['technical', 'preference', 'decision'], limit: 5 }]);
      assert.deepEqual(recalls, [{ method: 'recordKnowledgeRecall', ids: ['k1'], meta: { surface: 'coding' } }]);
    });

    it('returns empty array when the brain has no searchKnowledge', async () => {
      assert.deepEqual(await searchBrain({ findKnowledge: () => [{ id: 1 }] }, 'test query'), []);
    });
  });

  describe('queryMcp', () => {
    it('returns empty array when mcpClient is null', async () => {
      const result = await queryMcp(null, 'test');
      assert.deepEqual(result, []);
    });

    it('calls search-type tools from mcpClient', async () => {
      const fakeMcp = {
        listTools: async () => [
          { name: 'search_docs', description: 'Search documentation' },
          { name: 'deploy_app', description: 'Deploy application' },
        ],
        callTool: async (name, args) => ({ results: ['found'] }),
      };
      const result = await queryMcp(fakeMcp, 'find docs');
      assert.ok(result.length > 0);
      assert.equal(result[0].tool, 'search_docs');
    });
  });

  describe('assembleContext', () => {
    it('gathers all context in parallel', async () => {
      const ctx = await assembleContext('auth login feature', tmpDir, {});
      assert.ok('fileTree' in ctx);
      assert.ok('claudeMd' in ctx);
      assert.ok('gitLog' in ctx);
      assert.ok('testCommand' in ctx);
      assert.ok('verificationLadder' in ctx);
      assert.ok('relevantFiles' in ctx);
      assert.ok('brainMemories' in ctx);
      assert.ok('mcpResults' in ctx);
      assert.ok(ctx.claudeMd.includes('Project Rules'));
      // Ladder-derived: tmpDir has no real git history, so
      // the ladder falls back to a bare package.json lookup at tmpDir
      // itself and infers a rung from its `test` script — no longer
      // the old root-only detectTestCommand's literal "npm test".
      assert.equal(ctx.testCommand, 'npm run --silent test');
      assert.equal(ctx.verificationLadder.resolvedFrom, 'inferred');
      assert.ok(Array.isArray(ctx.brainMemories));
      assert.ok(Array.isArray(ctx.mcpResults));
    });

    // The tools monorepo root has no root-level `test` script —
    // the old root-only detectTestCommand always returned null there, so the
    // model was told nothing about how to verify its work. The monorepo checkout
    // is READ-ONLY (never written to by
    // tests); this asserts against the worktree root instead, which has the
    // identical monorepo shape (root package.json with
    // no `test` script, packages/agent/ and packages/ctm/ each declaring their
    // own via CLAUDE.md).
    it('resolves a non-empty sub-package testCommand for the tools monorepo root', async () => {
      const repoRoot = path.resolve(__dirname, '..', '..', '..');
      // H-rule: coding-context.js caches the project snapshot per cwd for 5 min at
      // module scope. In a bundled gate run another test file may already have
      // snapshotted the repo root (with stubbed/absent git -> empty gitStatus and
      // recentlyChanged), which makes this assertion see null. Start from a fresh
      // snapshot so the test asserts the resolver, not a sibling's cache entry.
      invalidateSnapshot(repoRoot);
      const ctx = await assembleContext('fix a bug in memda', repoRoot, {});
      // Instrumented assertion: a null here has only failed inside the commit gate
      // (never in a standalone, nested-worktree or staged-snapshot replica), so the
      // message carries the resolver inputs instead of a bare null.
      const ladder = ctx.verificationLadder || {};
      const diag = JSON.stringify({
        resolvedFrom: ladder.resolvedFrom,
        rungs: Array.isArray(ladder.rungs) ? ladder.rungs.map((r) => `${r.rung}:${r.cwd}`) : null,
        packageRoots: ladder.packageRoots,
        gitStatusLines: typeof ctx.snapshot?.gitStatus === 'string' ? ctx.snapshot.gitStatus.split('\n').filter(Boolean).length : null,
        recentlyChanged: Array.isArray(ctx.snapshot?.recentlyChanged) ? ctx.snapshot.recentlyChanged.slice(0, 8) : null,
        cwd: process.cwd(),
        repoRoot,
      });
      assert.ok(ctx.testCommand, `expected a non-empty testCommand, got: ${JSON.stringify(ctx.testCommand)} -- ${diag}`);
      assert.notEqual(ctx.testCommand, null);
      // Must name a SUB-PACKAGE command, not a bare root-level "npm test"
      // (the root package.json has no test script at all).
      assert.match(ctx.testCommand, /packages\/(agent|ctm)/);
    });
  });
});
