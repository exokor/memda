'use strict';
// Split out of chat.test.js the tests that
// spawn a real child process (execFileSync('git', ...) to build a real dirty/clean
// working tree for the code-review-context path). These are the only chat.test.js
// tests that touch a subprocess; everything else in chat.test.js is pure in-process
// mock-client chat() calls. Kept in their own file with their own before/after
// (cloneDb, not chat.test.js's module-scope env mutation + bare initDb) so they
// don't depend on any module-level mutable state left in chat.test.js.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const brain = require('../brain.js');

const previousMemdaDataDir = process.env.MEMDA_DATA_DIR;
const previousMemdaSessionDir = process.env.MEMDA_SESSION_DIR;
const previousCodexHome = process.env.CODEX_HOME;
const previousEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;

let testDataDir;
let testDir;

function setupTestDb() {
  testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-spawn-data-'));
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_DATA_DIR = testDataDir;
  process.env.MEMDA_SESSION_DIR = path.join(testDataDir, 'sessions');
  process.env.CODEX_HOME = path.join(testDataDir, 'codex-home');
  testDir = fs.mkdtempSync(path.join(testDataDir, 'db-'));
  cloneDb(testDir, { brainModule: brain });
  brain.setOwner('name', 'TestUser');
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) { /* expected: db may already be closed */ }
  if (testDataDir && fs.existsSync(testDataDir)) {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
  if (previousMemdaDataDir == null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousMemdaDataDir;
  if (previousMemdaSessionDir == null) delete process.env.MEMDA_SESSION_DIR;
  else process.env.MEMDA_SESSION_DIR = previousMemdaSessionDir;
  if (previousCodexHome == null) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrain;
}

describe('Chat Module — code-review context (real git spawn)', () => {
  before(() => setupTestDb());
  after(() => teardownTestDb());

  it('injects dirty git diff context for Memda session code reviews', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-review-'));
    const filePath = path.join(projectDir, 'server.js');
    fs.writeFileSync(filePath, 'function ok(req) { return req.user.name; }\nmodule.exports = { ok };\n', 'utf8');
    require('child_process').execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    require('child_process').execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['add', 'server.js'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    fs.writeFileSync(filePath, 'function ok(req) { return req.user.profile.name; }\nmodule.exports = { ok };\n', 'utf8');

    let capturedSystem = '';
    chatModule._setClient({
      async chat(params) {
        capturedSystem = params.system;
        return {
          content: 'Finding: server.js can now throw if profile is missing.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-reviewer',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('review local changes', {
        channel: 'ctm-session',
        session_id: `review-${Date.now()}`,
        cwd: projectDir,
      });
      assert.match(capturedSystem, /Code Review Workspace Snapshot/);
      assert.match(capturedSystem, /Requested cwd:/);
      assert.match(capturedSystem, /Start with: Checked/);
      assert.match(capturedSystem, /server\.js/);
      assert.match(capturedSystem, /req\.user\.profile\.name/);
      assert.match(capturedSystem, /Do not say you will inspect/);
      assert.match(result.reply, /profile is missing/);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not preview sensitive untracked files in code-review context', async () => {
    const { buildCodeReviewContextBlock } = require('../chat/code-review-context');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-review-secret-'));
    try {
      require('child_process').execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
      require('child_process').execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: projectDir });
      require('child_process').execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: projectDir });
      fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = {};\n', 'utf8');
      require('child_process').execFileSync('git', ['add', 'app.js'], { env: sanitizedGitEnv(), cwd: projectDir });
      require('child_process').execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(projectDir, 'api-token.txt'), 'should-not-appear\n', 'utf8');
      fs.writeFileSync(path.join(projectDir, 'notes.txt'), 'safe preview text\n', 'utf8');

      const block = await buildCodeReviewContextBlock({ message: 'do a code review', cwd: projectDir });
      assert.match(block, /api-token\.txt \(untracked preview skipped: sensitive filename\)/);
      assert.doesNotMatch(block, /should-not-appear/);
      assert.match(block, /safe preview text/);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('forces a final review when the model only says it will inspect diffs', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-review-repair-'));
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = function app(user) { return user.name; };\n', 'utf8');
    require('child_process').execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    require('child_process').execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['add', 'app.js'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = function app(user) { return user.profile.name; };\n', 'utf8');

    let calls = 0;
    chatModule._setClient({
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: 'I can see uncommitted changes. Let me look at the diffs now.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-reviewer',
            provider: 'mock',
          };
        }
        return {
          content: 'Finding: app.js now dereferences user.profile without a guard, which can throw.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-reviewer',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('do a code review', {
        channel: 'ctm-session',
        session_id: `review-repair-${Date.now()}`,
        cwd: projectDir,
      });
      assert.equal(calls, 2, 'should make a follow-up call to force the actual review');
      assert.match(result.reply, /Finding: app\.js/);
      assert.doesNotMatch(result.reply, /Let me look/i);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('repairs clean-tree claims that contradict a dirty code-review snapshot', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-review-contradiction-'));
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = function app(user) { return user.name; };\n', 'utf8');
    require('child_process').execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    require('child_process').execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['add', 'app.js'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = function app(user) { return user.profile.name; };\n', 'utf8');

    let calls = 0;
    chatModule._setClient({
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: 'Confirmed: the working tree is clean and there are no local changes to review.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-reviewer',
            provider: 'mock',
          };
        }
        return {
          content: 'Finding: app.js now dereferences user.profile without a guard, which can throw.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-reviewer',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('review local changes', {
        channel: 'ctm-session',
        session_id: `review-contradiction-${Date.now()}`,
        cwd: projectDir,
      });
      assert.equal(calls, 2, 'dirty snapshot should force a repair call');
      assert.match(result.reply, /Finding: app\.js/);
      assert.doesNotMatch(result.reply, /working tree is clean/i);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('uses fast snapshot DeepSeek code reviews with max Memda coding thinking', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-review-fast-'));
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = function app(user) { return user.name; };\n', 'utf8');
    require('child_process').execFileSync('git', ['init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    require('child_process').execFileSync('git', ['config', 'user.email', 'test@example.com'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['config', 'user.name', 'Test User'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['add', 'app.js'], { env: sanitizedGitEnv(), cwd: projectDir });
    require('child_process').execFileSync('git', ['commit', '-m', 'init'], { env: sanitizedGitEnv(), cwd: projectDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'module.exports = function app(user) { return user.profile.name; };\n', 'utf8');

    let captured = null;
    chatModule._setClient({
      type: 'deepseek',
      async chat(params) {
        captured = params;
        return {
          content: 'Finding: app.js now dereferences user.profile without a guard.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('do a code review', {
        channel: 'ctm-session',
        session_id: `review-fast-${Date.now()}`,
        cwd: projectDir,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      });
      assert.equal(Array.isArray(captured.tools) ? captured.tools.length : -1, 0, 'snapshot-backed review should not expose tools on the fast path');
      assert.equal(captured.thinking, 'enabled');
      assert.equal(captured.reasoningEffort, 'max');
      assert.equal(result.latencyBreakdown.codeReviewMode, 'fast_snapshot');
      assert.match(result.reply, /Finding: app\.js/);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
