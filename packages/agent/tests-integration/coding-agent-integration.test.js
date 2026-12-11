'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cloneWorld } = require('../tests/helpers/coding-world');

// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). coding-orchestrator transitively loads
// loops/brain-write -> brain.js, which asserts MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM
// at require() time under a CTM_PROCESS_ROLE session, so the env write and the
// module requires both happen inside before() (bound to these module-scope lets).
let assembleContext;
let buildPlanningPrompt;
let parsePlan;
let writeCheckpoint;
let readCheckpoint;
let formatReport;
let runHeadless;
let previousAllowEmbeddedBrain;

describe('coding-agent integration', () => {
  let tmpDir;
  let originalPath;
  let worldCleanup;

  const MOCK_CLAUDE_SCRIPT = `#!/bin/bash
prompt="$(cat)"
if echo "$prompt" | grep -q "senior engineer"; then
  cat << 'PLAN'
{"result":"{\\"subtasks\\":[{\\"id\\":\\"1\\",\\"title\\":\\"Add hello endpoint\\",\\"prompt\\":\\"Add a /hello endpoint to server.js that returns Hello World\\",\\"depends_on\\":[],\\"verify\\":{\\"test\\":false,\\"review\\":false},\\"files_hint\\":[\\"server.js\\"]}],\\"branch_name\\":\\"feat/hello\\",\\"estimated_scope\\":\\"small\\"}","is_error":false}
PLAN
else
  echo '// Added by coding agent' >> "$PWD/server.js"
  echo '{"result":"done","is_error":false}'
fi
`;

  const SERVER_JS = `const http = require('http');
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('ok');
});
server.listen(0);
`;

  const PACKAGE_JSON = JSON.stringify({
    name: 'test-project',
    version: '1.0.0',
    scripts: { test: 'echo "tests passed"' },
  }, null, 2);

  const CLAUDE_MD = '# Test\nUse node:test';

  before(() => {
    previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    ({ assembleContext } = require('../coding-context'));
    ({
      buildPlanningPrompt,
      parsePlan,
      writeCheckpoint,
      readCheckpoint,
      formatReport,
      runHeadless,
    } = require('../coding-orchestrator'));

    // Create world (git repo) with project files via the shared fixture
    const world = cloneWorld({
      files: {
        'CLAUDE.md': CLAUDE_MD,
        'server.js': SERVER_JS,
        'package.json': PACKAGE_JSON,
      },
    });
    tmpDir = world.dir;
    worldCleanup = world.cleanup;

    // Create mock claude binary
    const mockClaudePath = path.join(tmpDir, 'claude');
    fs.writeFileSync(mockClaudePath, MOCK_CLAUDE_SCRIPT);
    fs.chmodSync(mockClaudePath, 0o755);

    // Save original PATH
    originalPath = process.env.PATH;
  });

  after(() => {
    // Restore PATH
    process.env.PATH = originalPath;

    if (previousAllowEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;

    // Remove temp directory
    worldCleanup();
  });

  describe('assembleContext', () => {
    it('gathers file tree, CLAUDE.md, and relevant files from temp dir', async () => {
      const ctx = await assembleContext('server http', tmpDir);

      // File tree should contain our files
      assert.ok(ctx.fileTree.includes('server.js'), 'file tree should include server.js');
      assert.ok(ctx.fileTree.includes('package.json'), 'file tree should include package.json');
      assert.ok(ctx.fileTree.includes('CLAUDE.md'), 'file tree should include CLAUDE.md');

      // CLAUDE.md content
      assert.equal(ctx.claudeMd, CLAUDE_MD);

      // Git log should have our init commit
      assert.ok(ctx.gitLog.includes('init'), 'git log should include init commit');

      // Test command resolved via the verification ladder:
      // nothing is declared in CLAUDE.md, so it infers from package.json's
      // `test` script — `npm run --silent test`, not the old bare "npm test".
      assert.equal(ctx.testCommand, 'npm run --silent test');

      // Relevant files should match keyword "server"
      assert.ok('server.js' in ctx.relevantFiles, 'relevant files should include server.js');
    });
  });

  describe('buildPlanningPrompt', () => {
    it('includes request, context sections, and JSON instruction', async () => {
      const ctx = await assembleContext('add hello endpoint', tmpDir);
      const prompt = buildPlanningPrompt('add hello endpoint', ctx);

      assert.ok(prompt.includes('senior software engineer'), 'should mention senior engineer role');
      assert.ok(prompt.includes('add hello endpoint'), 'should include the request');
      assert.ok(prompt.includes('# Test'), 'should include CLAUDE.md content');
      assert.ok(prompt.includes('server.js'), 'should include file tree');
      assert.ok(prompt.includes('"subtasks"'), 'should include JSON schema instruction');
      assert.ok(prompt.includes('branch_name'), 'should include branch_name in schema');
    });
  });

  describe('parsePlan', () => {
    it('parses valid plan JSON from text', () => {
      const text = '{"subtasks":[{"id":"1","title":"Do thing","prompt":"Do the thing","depends_on":[],"verify":{"test":false,"review":false},"files_hint":["foo.js"]}],"branch_name":"feat/thing","estimated_scope":"small"}';
      const plan = parsePlan(text);

      assert.ok(Array.isArray(plan.subtasks));
      assert.equal(plan.subtasks.length, 1);
      assert.equal(plan.subtasks[0].title, 'Do thing');
      assert.equal(plan.branch_name, 'feat/thing');
      assert.equal(plan.estimated_scope, 'small');
    });

    it('parses plan from fenced code block', () => {
      const text = 'Here is the plan:\n```json\n{"subtasks":[{"title":"Step 1","prompt":"Do step 1"}],"branch_name":"feat/steps","estimated_scope":"small"}\n```';
      const plan = parsePlan(text);

      assert.equal(plan.subtasks.length, 1);
      assert.equal(plan.branch_name, 'feat/steps');
    });

    it('throws on empty output', () => {
      assert.throws(() => parsePlan(''), /empty output/);
    });

    it('throws on output with no valid subtasks', () => {
      assert.throws(() => parsePlan('no json here'), /no valid JSON/);
    });
  });

  describe('writeCheckpoint / readCheckpoint', () => {
    it('round-trips state correctly', async () => {
      const state = {
        plan: { subtasks: [{ title: 'A' }], branch_name: 'feat/test' },
        completed: 1,
        session_ids: ['abc-123'],
        budget_used: 0.5,
        cumulative_context: 'Step 1 done',
      };
      const filePath = path.join(tmpDir, 'checkpoint-test.json');

      await writeCheckpoint(filePath, state);
      const loaded = await readCheckpoint(filePath);

      assert.deepStrictEqual(loaded, state);

      // Cleanup
      fs.unlinkSync(filePath);
    });
  });

  describe('formatReport', () => {
    it('formats a successful report with all fields', () => {
      const report = {
        success: true,
        branch: 'feat/hello',
        commit: 'abc1234',
        concerns: ['Minor style issue'],
        summary: 'Added hello endpoint',
      };
      const formatted = formatReport(report);

      assert.ok(formatted.includes('Status: SUCCESS'));
      assert.ok(formatted.includes('Branch: feat/hello'));
      assert.ok(formatted.includes('Commit: abc1234'));
      assert.ok(formatted.includes('Minor style issue'));
      assert.ok(formatted.includes('Summary: Added hello endpoint'));
    });

    it('formats a failed report with error', () => {
      const report = {
        success: false,
        error: 'Budget exceeded',
      };
      const formatted = formatReport(report);

      assert.ok(formatted.includes('Status: FAILED'));
      assert.ok(formatted.includes('Error: Budget exceeded'));
    });
  });

  describe('runHeadless with mock claude', () => {
    it('runs mock claude and returns success with output', async () => {
      // Prepend tmpDir to PATH so mock claude is found first
      process.env.PATH = tmpDir + ':' + originalPath;

      try {
        const result = await runHeadless('implement the feature', { cwd: tmpDir });

        assert.equal(result.success, true, `expected success but got exitCode=${result.exitCode}, stderr=${result.stderr}`);
        assert.equal(result.output, 'done');
        assert.ok(result.outputRaw.includes('"result":"done"'), 'raw output should contain result JSON');
        assert.ok(result.sessionId, 'should have a sessionId');
        assert.equal(result.exitCode, 0);

        // Verify the mock actually wrote to server.js
        const serverContent = fs.readFileSync(path.join(tmpDir, 'server.js'), 'utf8');
        assert.ok(serverContent.includes('// Added by coding agent'), 'mock should have appended comment to server.js');
      } finally {
        // Restore PATH
        process.env.PATH = originalPath;
      }
    });

    it('runs mock claude planning mode when prompt contains "senior engineer"', async () => {
      process.env.PATH = tmpDir + ':' + originalPath;

      try {
        const result = await runHeadless('You are a senior engineer planning a task', { cwd: tmpDir });

        assert.equal(result.success, true, `expected success but got exitCode=${result.exitCode}, stderr=${result.stderr}`);
        assert.ok(result.output.includes('"subtasks"'), 'output should contain plan JSON with subtasks');
        assert.ok(result.output.includes('feat/hello'), 'output should contain branch name');
        assert.ok(result.outputRaw.includes('"result"'), 'raw output should be the Claude JSON wrapper');

        // Verify the plan can be parsed
        const plan = parsePlan(result.output);
        assert.equal(plan.subtasks.length, 1);
        assert.equal(plan.subtasks[0].title, 'Add hello endpoint');
      } finally {
        process.env.PATH = originalPath;
      }
    });
  });
});
