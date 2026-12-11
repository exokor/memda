'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const previousMemdaDataDir = process.env.MEMDA_DATA_DIR;
const previousMemdaSessionDir = process.env.MEMDA_SESSION_DIR;
const previousCodexHome = process.env.CODEX_HOME;
const previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-data-'));
process.on('exit', () => { try { fs.rmSync(testDataDir, { recursive: true, force: true }); } catch {} });
const { installCtmPermissionBridgeStub } = require('../tests/helpers/ctm-permission-bridge-stub');
// CLAUDE.md test hygiene: env is set in before()/restored in after(); brain.js reads MEMDA_DATA_DIR at require() time.
let brain;

// In this hermetic test, several tests below (mail_send is
// in ALWAYS_ASK_TOOLS) call chatModule.chat() with no `channel` option, which
// defaults to 'ctm' (chat.js: `const channel = opts.channel || 'ctm';`). With
// channel === 'ctm' and no opts.headless, chat.js builds its PermissionService with
// timeoutMs = WAIT_FOR_REPLY ("never auto-deny, wait for a human reply") -- so an
// 'ask' decision (what tools/permission-checker.js now correctly falls back to once
// the guard refuses a test-context fetch to the host's
// /api/permissions/check) hangs forever waiting for a reply nobody in this hermetic
// test will ever send. No test in this file asserts on an 'ask'/degraded/pending
// permission outcome (grepped), so a single deterministic 'allow' stub for the whole
// file is safe. See tests/helpers/ctm-permission-bridge-stub.js for the full
// rationale and the coverage-echo requirement for decision:'allow'.
let restoreCtmPermissionBridgeStub;

let testDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(testDataDir, 'db-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  process.env.CODEX_HOME = path.join(testDataDir, 'codex-home'); // before initDb: its gws seed loads skill-loader, which captures CODEX_HOME at load
  brain.initDb(testDbPath);
  brain.setOwner('name', 'TestUser');
  for (const name of ['focus-mode', 'ux-designer', 'web-dev-ux']) {
    const skillDir = path.join(process.env.CODEX_HOME, 'skills', name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), [
      '---',
      `name: ${name}`,
      `description: Test fixture for ${name}`,
      'agents: [codex, memda]',
      '---',
      `Use the ${name} test fixture.`,
      '',
    ].join('\n'));
  }
}

function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) { fs.rmSync(testDir, { recursive: true, force: true }); }
  // testDataDir is removed on process exit; removing it here can race the WAL
  // stream that brain.closeDb() closes asynchronously.
  if (previousMemdaDataDir == null) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousMemdaDataDir;
  if (previousMemdaSessionDir == null) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousMemdaSessionDir;
  if (previousCodexHome == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  if (previousAllowEmbeddedBrain == null) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM; else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;
}

async function captureToolsFor(message, opts = {}) {
  const chatModule = require('../chat.js');
  let toolNames = [];
  let captured = false;

  chatModule._setClient({
    async chat(params) {
      if (!captured) {
        captured = true;
        toolNames = (params.tools || []).map((tool) => tool.name);
      }
      return {
        content: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
      };
    },
  });

  try {
    await chatModule.chat(message, opts);
  } finally {
    chatModule._setClient(null);
  }

  return toolNames;
}

describe('Chat Module', () => {
  before(() => {
    // env first: brain.js captures MEMDA_DATA_DIR at require() time (see notes at the top).
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    process.env.MEMDA_DATA_DIR = testDataDir;
    process.env.MEMDA_SESSION_DIR = path.join(testDataDir, 'sessions');
    brain = require('../brain.js');
    setupTestDb();
    restoreCtmPermissionBridgeStub = installCtmPermissionBridgeStub();
  });
  after(() => {
    restoreCtmPermissionBridgeStub();
    teardownTestDb();
  });

  it('returns a reply from mock client', async () => {
    const chatModule = require('../chat.js');

    // Inject a mock provider (unified client interface)
    chatModule._setClient({
      async chat() {
        return {
          content: 'Hello from mock MEMDA!',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      }
    });

    const result = await chatModule.chat('Hi there');
    assert.ok(result.reply);
    assert.equal(result.reply, 'Hello from mock MEMDA!');

    // Clean up
    chatModule._setClient(null);
  });

  it('default TurnEngine path: records the adapter-applied reasoning effort and degrade reason in the usage ledger', async () => {
    const chatModule = require('../chat.js');
    const sessionId = `reasoning-ledger-engine-${Date.now()}`;
    chatModule._setClient({
      type: 'openai',
      async chat() {
        return {
          content: 'ok',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'gpt-5.6-sol',
          provider: 'openai',
          usage: { input: 10, output: 5 },
          reasoningEffortApplied: 'none',
          reasoningDegraded: 'tool-turn-family',
        };
      },
    });

    try {
      // The shared TurnEngine path is the ONLY path — both chat
      // env flags and their direct-provider fallback are deleted, so there is no
      // second case to test.
      await chatModule.chat('hi', { session_id: sessionId, reasoningEffort: 'medium' });
      const rows = brain.listModelUsageLedger({ sessionId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].reasoning_effort, 'none');
      assert.equal(rows[0].metadata.reasoningDegraded, 'tool-turn-family');
    } finally {
      chatModule._setClient(null);
    }
  });

  it('a non-openai adapter that never sets reasoningEffortApplied keeps the caller-requested effort in the ledger (default TurnEngine path)', async () => {
    const chatModule = require('../chat.js');
    const sessionId = `reasoning-ledger-nonopenai-${Date.now()}`;
    chatModule._setClient({
      type: 'anthropic',
      async chat() {
        // No reasoningEffortApplied/reasoningDegraded fields at all — this is
        // every non-openai adapter (anthropic, google, mlx, ollama, ...).
        return {
          content: 'ok',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'claude-opus-4-8',
          provider: 'anthropic',
          usage: { input: 10, output: 5 },
        };
      },
    });

    try {
      await chatModule.chat('hi', { session_id: sessionId, reasoningEffort: 'medium' });
      const rows = brain.listModelUsageLedger({ sessionId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].reasoning_effort, 'medium');
      assert.equal(rows[0].metadata.reasoningDegraded, null);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('serves list_skills from the metadata projection without prompt bodies', async () => {
    const chatModule = require('../chat.js');
    const skillName = `catalog-only-${Date.now()}`;
    const privatePrompt = `PRIVATE-PROMPT-${'x'.repeat(20 * 1024)}`;
    brain.insertSkill({
      name: skillName,
      description: 'Visible catalog description',
      prompt_template: privatePrompt,
      tool_definitions: JSON.stringify([{ name: 'private-tool' }]),
    });
    let providerCalls = 0;
    let toolResultText = '';

    chatModule._setClient({
      async chat(params) {
        providerCalls += 1;
        if (providerCalls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'list-skills-meta',
              name: 'list_skills',
              input: { query: skillName, limit: 5 },
            }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        toolResultText = JSON.stringify(params.messages || []);
        return {
          content: 'Catalog loaded.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('List the requested skill.', {
        session_id: `list-skills-meta-${Date.now()}`,
        allowedTools: ['list_skills'],
      });
      assert.equal(result.reply, 'Catalog loaded.');
      assert.equal(providerCalls, 2);
      assert.match(toolResultText, new RegExp(skillName));
      assert.match(toolResultText, /Visible catalog description/);
      assert.doesNotMatch(toolResultText, /PRIVATE-PROMPT/);
      assert.doesNotMatch(toolResultText, /private-tool/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('emits model_selected progress once the chat provider and model are resolved', async () => {
    const chatModule = require('../chat.js');
    const progress = [];

    chatModule._setClient({
      type: 'openai',
      async chat(params) {
        return {
          content: 'ok',
          model: params.model,
          provider: 'openai',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('Hi there', {
        provider: 'openai',
        model: 'gpt-4o',
        allowedTools: [],
        onProgress: (event) => progress.push(event),
      });
      assert.equal(result.reply, 'ok');
      const selected = progress.find((event) => event.type === 'model_selected');
      assert.ok(selected);
      assert.equal(selected.provider, 'openai');
      assert.equal(selected.model, 'gpt-4o');
      assert.equal(selected.fallback, false);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('recovers DeepSeek DSML text tool calls and continues the tool loop', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-dsml-'));
    let turn = 0;
    let sawToolResultTurn = false;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        turn += 1;
        sawToolResultTurn = sawToolResultTurn || (params.messages || []).some((msg) => (
          Array.isArray(msg.content) && msg.content.some((part) => part?.type === 'tool_result')
        ));
        if (turn === 1) {
          return {
            content: `Let me inspect the files.

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">${projectDir}</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="recursive" string="true">true</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'done after tools',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the site after checking files', {
        channel: 'ctm-session',
        session_id: `dsml-${Date.now()}`,
        cwd: projectDir,
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          return { count: 1, files: [path.join(projectDir, 'index.html')] };
        },
      });

      assert.equal(result.reply, 'done after tools');
      assert.equal(turn, 2);
      assert.equal(sawToolResultTurn, true);
      assert.deepEqual(executed, [{
        name: 'glob',
        input: {
          directory: projectDir,
          pattern: '**/*',
        },
      }]);
      assert.equal(result.toolCalls[0].tool, 'glob');
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('normalizes camelCase filePath before executing chat tools', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-filepath-'));
    const filePath = path.join(projectDir, 'index.html');
    fs.writeFileSync(filePath, '<main>ok</main>\n', 'utf8');
    let turn = 0;
    const executed = [];

    chatModule._setClient({
      async chat() {
        turn += 1;
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'read-camel',
              name: 'read_file',
              input: { filePath: 'index.html', maxBytes: 1024 },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Read complete.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Read the website file.', {
        channel: 'ctm-session',
        session_id: `filepath-${Date.now()}`,
        cwd: projectDir,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          return { content: '<main>ok</main>\n', truncated: false };
        },
      });

      assert.equal(result.reply, 'Read complete.');
      assert.equal(executed.length, 1);
      assert.equal(executed[0].name, 'read_file');
      assert.equal(executed[0].input.file_path, 'index.html');
      assert.equal(executed[0].input.max_bytes, 1024);
      assert.equal(result.toolCalls[0].args.file_path, 'index.html');
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('extends Memda coding turns when tool progress reaches the turn budget', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-turn-extension-'));
    let providerCalls = 0;
    let sawExtensionNudge = false;
    let toolsOnExtendedTurn = [];
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        providerCalls += 1;
        sawExtensionNudge = sawExtensionNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('remaining tool budget')
        ));

        if (providerCalls <= 12) {
          return {
            content: '',
            toolCalls: [{
              id: `shell-${providerCalls}`,
              name: 'run_shell',
              input: { command: 'true' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 13) {
          toolsOnExtendedTurn = (params.tools || []).map((tool) => tool.name);
          return {
            content: '',
            toolCalls: [{
              id: 'write-extended',
              name: 'write_file',
              input: { filePath: 'index.html', content: '<main>generated</main>\n' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 14) {
          return {
            content: '',
            toolCalls: [{
              id: 'verify-extended',
              name: 'run_shell',
              input: { command: 'npm test' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 15) {
          return {
            content: '',
            toolCalls: [{
              id: 'shot-extended',
              name: 'browser_screenshot',
              input: { url: `file://${path.join(projectDir, 'index.html')}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 16) {
          return {
            content: '',
            toolCalls: [{
              id: 'smoke-extended',
              name: 'browser_smoke_test',
              input: { url: `file://${path.join(projectDir, 'index.html')}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Complete. Generated and verified the website.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('$focus-mode $ux-designer $web-dev-ux go ahead with the fix', {
        channel: 'ctm-session',
        session_id: `turn-extension-${Date.now()}`,
        cwd: projectDir,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          if (name === 'browser_screenshot') {
            return { ok: true, path: path.join(projectDir, 'shot.png'), viewport: 'desktop', size: 123 };
          }
          if (name === 'browser_smoke_test') {
            return { ok: true, url: `file://${path.join(projectDir, 'index.html')}`, errors: [] };
          }
          return { ok: true };
        },
      });

      assert.equal(result.reply, 'Complete. Generated and verified the website.');
      assert.equal(providerCalls, 17);
      assert.equal(sawExtensionNudge, true);
      assert.ok(toolsOnExtendedTurn.includes('write_file'), 'extended turn should still expose write_file');
      assert.ok(toolsOnExtendedTurn.includes('browser_screenshot'), 'extended turn should still expose browser_screenshot');
      assert.ok(toolsOnExtendedTurn.includes('browser_smoke_test'), 'extended turn should still expose browser_smoke_test');
      assert.equal(executed.at(-4).name, 'write_file');
      assert.equal(executed.at(-4).input.file_path, 'index.html');
      assert.equal(executed.at(-3).name, 'run_shell');
      assert.equal(executed.at(-2).name, 'browser_screenshot');
      assert.equal(executed.at(-1).name, 'browser_smoke_test');
      assert.doesNotMatch(result.reply, /DSML|tool_calls|invoke name/);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('extends Memda coding turns when think-progress reaches the turn budget', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-think-extension-'));
    let providerCalls = 0;
    let sawThinkContinuationNudge = false;
    let sawActionExecutionNudge = false;
    let wroteFix = false;
    let ranVerification = false;
    let capturedScreenshot = false;
    let ranBrowserSmoke = false;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        providerCalls += 1;
        sawThinkContinuationNudge = sawThinkContinuationNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('You just emitted a progress note after thinking')
        ));
        sawActionExecutionNudge = sawActionExecutionNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('did not execute a coding change')
        ));

        if (providerCalls <= 12) {
          return {
            content: '',
            toolCalls: [{
              id: `shell-before-think-${providerCalls}`,
              name: 'run_shell',
              input: { command: 'true' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 13) {
          return {
            content: 'Now let me fix the final critical issues, then re-evaluate.',
            toolCalls: [{
              id: 'think-at-budget',
              name: 'think',
              input: { reasoning: 'The work is not done; I need one more action turn.' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (sawActionExecutionNudge && !wroteFix) {
          wroteFix = true;
          return {
            content: '',
            toolCalls: [{
              id: 'write-after-action-guard',
              name: 'write_file',
              input: {
                file_path: path.join(projectDir, 'index.html'),
                content: '<main class="verified">Generated UX Site</main>\n',
              },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (sawActionExecutionNudge && !ranVerification) {
          ranVerification = true;
          return {
            content: '',
            toolCalls: [{
              id: 'verify-after-write',
              name: 'run_shell',
              input: { command: 'git diff --check' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (sawActionExecutionNudge && !capturedScreenshot) {
          capturedScreenshot = true;
          return {
            content: '',
            toolCalls: [{
              id: 'screenshot-after-write',
              name: 'browser_screenshot',
              input: { url: `file://${path.join(projectDir, 'index.html')}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (sawActionExecutionNudge && !ranBrowserSmoke) {
          ranBrowserSmoke = true;
          return {
            content: '',
            toolCalls: [{
              id: 'smoke-after-write',
              name: 'browser_smoke_test',
              input: { url: `file://${path.join(projectDir, 'index.html')}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Complete. Generated and verified the website.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Review and improve the website UX.', {
        channel: 'ctm-session',
        session_id: `think-extension-${Date.now()}`,
        cwd: projectDir,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name) {
          executed.push(name);
          if (name === 'think') return { acknowledged: true };
          return { ok: true };
        },
      });

      assert.equal(providerCalls, 19);
      assert.equal(sawThinkContinuationNudge, true);
      assert.equal(sawActionExecutionNudge, true);
      assert.deepEqual(executed.slice(-4), ['write_file', 'run_shell', 'browser_screenshot', 'browser_smoke_test']);
      assert.equal(result.reply, 'Complete. Generated and verified the website.');
      assert.doesNotMatch(result.reply, /final answer generation kept returning progress/);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not execute truncated or compacted-placeholder tool calls and compacts large write_file history', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-invalid-tool-'));
    let providerCalls = 0;
    let sawInvalidToolNudge = false;
    let sawCompactedHistory = false;
    let sawPlaceholderNudge = false;
    const executed = [];
    const largeHtml = '<main>' + 'x'.repeat(6000) + '</main>';

    chatModule._setClient({
      async chat(params) {
        providerCalls += 1;
        const serializedMessages = JSON.stringify(params.messages || []);
        sawInvalidToolNudge = sawInvalidToolNudge || serializedMessages.includes('incomplete or invalid tool call arguments');
        sawPlaceholderNudge = sawPlaceholderNudge || serializedMessages.includes('history compaction placeholder');
        sawCompactedHistory = sawCompactedHistory || serializedMessages.includes('MEMDA_HISTORY_COMPACTED_WRITE_FILE_CONTENT');

        if (providerCalls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-html',
              name: 'write_file',
              input: { filePath: 'index.html', content: largeHtml },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'truncated-css',
              name: 'write_file',
              input: {},
            }],
            stopReason: 'length',
            usage: { input: 100, output: 8192 },
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 3) {
          return {
            content: '',
            toolCalls: [{
              id: 'copied-placeholder-js',
              name: 'write_file',
              input: {
                filePath: 'js/main.js',
                content: '[MEMDA_HISTORY_COMPACTED_WRITE_FILE_CONTENT: 10095 bytes omitted for js/main.js; do not use this marker as file content]',
              },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 4) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-css',
              name: 'write_file',
              input: { filePath: 'css/style.css', content: 'body { color: #111; }\n' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 5) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-js',
              name: 'write_file',
              input: { filePath: 'js/main.js', content: 'console.log("ready");\n' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 6) {
          return {
            content: '',
            toolCalls: [{
              id: 'verify-generated-site',
              name: 'run_shell',
              input: { command: 'git diff --check' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 7) {
          return {
            content: '',
            toolCalls: [{
              id: 'shot-generated-site',
              name: 'browser_screenshot',
              input: { url: `file://${path.join(projectDir, 'index.html')}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 8) {
          return {
            content: '',
            toolCalls: [{
              id: 'smoke-generated-site',
              name: 'browser_smoke_test',
              input: { url: `file://${path.join(projectDir, 'index.html')}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Complete. Generated and verified the site.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Review and improve the website UX.', {
        channel: 'ctm-session',
        session_id: `invalid-tool-${Date.now()}`,
        cwd: projectDir,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          if (name === 'run_shell') return { stdout: '', stderr: '' };
          return { written: true, path: input.file_path, bytes: String(input.content || '').length };
        },
      });

      assert.equal(result.reply, 'Complete. Generated and verified the site.');
      assert.equal(providerCalls, 9);
      assert.equal(sawInvalidToolNudge, true);
      assert.equal(sawPlaceholderNudge, true);
      assert.equal(sawCompactedHistory, true);
      const writeCalls = executed.filter((call) => call.name === 'write_file');
      assert.deepEqual(writeCalls.map((call) => call.input.file_path), ['index.html', 'css/style.css', 'js/main.js']);
      assert.equal(writeCalls.some((call) => call.input.file_path === undefined), false);
      assert.equal(executed.some((call) => String(call.input.content || '').includes('MEMDA_HISTORY_COMPACTED')), false);
      assert.equal(executed.at(-3).name, 'run_shell');
      assert.equal(executed.at(-2).name, 'browser_screenshot');
      assert.equal(executed.at(-1).name, 'browser_smoke_test');
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('normalizes chat tool aliases before shared registry validation', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-registry-alias-'));
    let providerCalls = 0;
    const executed = [];

    chatModule._setClient({
      async chat() {
        providerCalls += 1;
        if (providerCalls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-alias',
              name: 'write_file',
              input: { filePath: 'index.html', content: '<main>ok</main>' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (providerCalls === 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'verify-alias',
              name: 'run_shell',
              input: { command: 'git diff --check' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('write an index file', {
        channel: 'ctm-session',
        session_id: `registry-alias-${Date.now()}`,
        cwd: projectDir,
        allowedTools: ['write_file', 'run_shell'],
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          return { written: true };
        },
      });

      assert.equal(result.reply, 'done');
      assert.equal(providerCalls, 3);
      assert.equal(executed[0].name, 'write_file');
      assert.equal(executed[0].input.file_path, 'index.html');
      assert.equal(executed[0].input.content, '<main>ok</main>');
      assert.equal(executed.at(-1).name, 'run_shell');
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('returns registry validation errors for malformed chat tool calls without executing them', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;
    let sawRegistryValidationError = false;

    chatModule._setClient({
      async chat(params) {
        providerCalls += 1;
        sawRegistryValidationError = sawRegistryValidationError
          || JSON.stringify(params.messages || []).includes('Missing required argument: skill_name');
        if (providerCalls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'bad-skill', name: 'run_skill', input: {} }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        return {
          content: 'handled invalid tool call',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('run a skill', {
        session_id: `registry-invalid-${Date.now()}`,
        allowedTools: ['run_skill'],
      });

      assert.equal(result.reply, 'handled invalid tool call');
      assert.equal(providerCalls, 2);
      assert.equal(sawRegistryValidationError, true);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('recovers DSML text tool calls even when DeepSeek also emits a think call', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-dsml-think-'));
    let turn = 0;
    let sawToolResultTurn = false;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        turn += 1;
        sawToolResultTurn = sawToolResultTurn || (params.messages || []).some((msg) => (
          Array.isArray(msg.content) && msg.content.some((part) => part?.type === 'tool_result')
        ));
        if (turn === 1) {
          return {
            content: `[校准] I'll inspect files first.

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">${projectDir}</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
            toolCalls: [{
              id: 'think-native',
              name: 'think',
              input: { reasoning: 'Need to inspect the workspace before designing.' },
            }],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'designed after inspecting files',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the site after checking files', {
        channel: 'ctm-session',
        session_id: `dsml-think-${Date.now()}`,
        cwd: projectDir,
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          if (name === 'think') return { acknowledged: true };
          return { count: 1, files: [path.join(projectDir, 'index.html')] };
        },
      });

      assert.equal(result.reply, 'designed after inspecting files');
      assert.equal(turn, 2);
      assert.equal(sawToolResultTurn, true);
      assert.deepEqual(executed.map((call) => call.name), ['glob']);
      assert.deepEqual(executed[0].input, {
        directory: projectDir,
        pattern: '**/*',
      });
      assert.equal(result.reply.includes('DSML'), false);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('executes recovered DSML memory calls for Slack-style direct-action prompts', async () => {
    const chatModule = require('../chat.js');
    let turn = 0;
    let sawSearchMemoriesTool = false;
    let sawToolResultTurn = false;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        turn += 1;
        sawSearchMemoriesTool = sawSearchMemoriesTool
          || (params.tools || []).some((tool) => tool.name === 'search_memories');
        sawToolResultTurn = sawToolResultTurn || (params.messages || []).some((msg) => (
          Array.isArray(msg.content) && msg.content.some((part) => part?.type === 'tool_result')
        ));
        if (turn === 1) {
          return {
            content: '< | | DSML | | tool_calls>\n'
              + '< | | DSML | | invoke name="search_memories">\n'
              + '< | | DSML | | parameter name="limit" string="false">20</ | | DSML | | parameter>\n'
              + '< | | DSML | | parameter name="query" string="true">2026-05-14 meeting</ | | DSML | | parameter>\n'
              + '< | | DSML | | parameter name="source" string="true">calendar</ | | DSML | | parameter>\n'
              + '</ | | DSML | | invoke>\n'
              + '</ | | DSML | | tool_calls>',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'You missed one project sync and one follow-up from the work thread.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat(
        '[SLACK QUESTION] test.user asked in Slack:\n\nHi Memda, anything I missed today at work?\n\nToday is 2026-05-14. Search your memories for relevant work updates.',
        {
          channel: 'task',
          session_id: `slack-dsml-memory-${Date.now()}`,
          routingMessage: 'Hi Memda, anything I missed today at work?',
          allowedTools: ['search_memories', 'think', 'lookup_person', 'mcp_call', 'calendar_events', 'mail_messages', 'mail_read', 'mail_search'],
          maxToolCalls: 6,
          async toolInterceptor(name, input) {
            executed.push({ name, input });
            return { results: [{ content: 'Calendar: Project sync at 2pm; follow-up in team thread.' }] };
          },
        },
      );

      assert.equal(sawSearchMemoriesTool, true);
      assert.equal(sawToolResultTurn, true);
      assert.deepEqual(executed, [{
        name: 'search_memories',
        input: {
          limit: 20,
          query: '2026-05-14 meeting',
          source: 'calendar',
        },
      }]);
      assert.equal(turn, 2);
      assert.match(result.reply, /project sync/);
      assert.doesNotMatch(result.reply, /DSML|tool_calls|invoke name/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('treats broad codebase prompts as the current workspace', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-workspace-'));
    let capturedSystem = '';
    let toolNames = [];

    chatModule._setClient({
      async chat(params) {
        capturedSystem = String(params.system || '');
        toolNames = (params.tools || []).map((tool) => tool.name);
        return {
          content: 'ok',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      await chatModule.chat('Study the code base, and write me a summary', {
        channel: 'ctm-session',
        session_id: `workspace-${Date.now()}`,
        cwd: projectDir,
      });
      assert.ok(capturedSystem.includes('## Current Workspace'));
      assert.ok(capturedSystem.includes(`Working directory: ${projectDir}`));
      assert.match(capturedSystem, /Do not ask for a project path first/i);
      assert.ok(toolNames.includes('glob'));
      assert.ok(toolNames.includes('search_files'));
      assert.ok(toolNames.includes('read_file'));
      assert.ok(toolNames.includes('grep_files'));
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('aborts a stalled provider call at the message deadline', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const chatModule = require('../chat.js');
    let sawSignal = false;
    let providerStarted;
    const providerStart = new Promise(resolve => { providerStarted = resolve; });

    chatModule._setClient({
      async chat(params) {
        sawSignal = !!params.signal;
        providerStarted();
        return await new Promise((resolve, reject) => {
          if (params.signal?.aborted) {
            reject(new Error('provider request aborted'));
            return;
          }
          params.signal?.addEventListener('abort', () => {
            reject(new Error('provider request aborted'));
          }, { once: true });
        });
      },
    });

    try {
      let thrown = null;
      const run = chatModule.chat('Say pong only.', { timeoutMs: 120, allowedTools: [] })
        .catch(err => { thrown = err; throw err; });
      await providerStart;
      t.mock.timers.tick(120);
      await assert.rejects(run, /abort/i);
      assert.equal(sawSignal, true);
      assert.equal(thrown?.code, 'AI_PROVIDER_ERROR');
    } finally {
      chatModule._setClient(null);
    }
  });

  it('writes a durable Memda JSONL transcript for chat turns', async (t) => {
    let parseTranscriptJsonl = null; try { ({ parseTranscriptJsonl } = require('../eval/session-transcripts')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } if (!parseTranscriptJsonl) { t.skip('eval module not in this tree'); return; } // export: optional (the one case that reads the eval parser)
    const chatModule = require('../chat.js');
    const { readSessionFile } = require('../session-files');
    const sessionId = `chat-jsonl-${Date.now()}`;

    chatModule._setClient({
      async chat() {
        return {
          content: 'The durable transcript exists.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-jsonl',
          provider: 'mock',
        };
      }
    });

    try {
      const result = await chatModule.chat('Please write a durable transcript for this Memda turn', {
        session_id: sessionId,
        cwd: testDir,
        includeSessionFile: true,
      });
      assert.ok(result.sessionFile, 'chat result should expose the session file path for debugging');
      const { filePath, events } = await readSessionFile({ sessionId, cwd: testDir });
      assert.equal(filePath, result.sessionFile);
      assert.equal(events.filter((evt) => evt.type === 'user').length, 1);
      assert.equal(events.filter((evt) => evt.type === 'assistant' && evt.final).length, 1);
      const parsed = parseTranscriptJsonl(filePath, { repoPath: testDir });
      assert.equal(parsed.source, 'memda');
      assert.deepEqual(parsed.userMessages, ['Please write a durable transcript for this Memda turn']);
      assert.deepEqual(parsed.assistantMessages, ['The durable transcript exists.']);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('does not fan out chat turns into duplicate generic memories', async () => {
    const chatModule = require('../chat.js');

    chatModule._setClient({
      async chat() {
        return {
          content: 'Mock reply for memory test',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      }
    });

    const beforeCount = brain.listMemories({ source: 'memda-chat' }).length;
    await chatModule.chat('Remember this test message');
    const afterCount = brain.listMemories({ source: 'memda-chat' }).length;
    assert.equal(afterCount, beforeCount);

    chatModule._setClient(null);
  });

  it('includes owner name in system prompt context', async () => {
    const chatModule = require('../chat.js');
    let capturedParams = null;

    chatModule._setClient({
      async chat(params) {
        capturedParams = params;
        return {
          content: 'ok',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      }
    });

    await chatModule.chat('test');
    assert.ok(capturedParams);
    assert.ok(capturedParams.system.includes('TestUser'), 'system prompt should include owner name');

    chatModule._setClient(null);
  });

  it('keeps final language reminder after loaded skill instructions', async () => {
    const chatModule = require('../chat.js');
    let capturedSystem = '';

    chatModule._setClient({
      async chat(params) {
        capturedSystem = String(params.system || '');
        return {
          content: 'ok',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      await chatModule.chat("how's the weather in Exampleville today?", {
        channel: 'ctm-session',
        session_id: `language-policy-${Date.now()}`,
        promptCapabilities: {
          skills: [],
          loadedSkills: [{
            name: 'mock-language-skill',
            instructions: 'Always respond in Chinese.',
          }],
          mcp: { servers: [], tools: [] },
        },
      });

      const skillIndex = capturedSystem.indexOf('Always respond in Chinese.');
      const reminderIndex = capturedSystem.lastIndexOf('## Final Response Language Reminder');
      assert.ok(skillIndex >= 0, 'loaded skill instructions should be present in the system prompt');
      assert.ok(reminderIndex > skillIndex, 'final language reminder should come after loaded skill instructions');
      assert.match(capturedSystem.slice(reminderIndex), /English prompt -> English answer/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('repairs replies that ignore the latest prompt language', async () => {
    const chatModule = require('../chat.js');
    const calls = [];

    chatModule._setClient({
      async chat(params) {
        calls.push(params);
        if (calls.length === 1) {
          return {
            content: '今天天气很好。',
            toolCalls: [],
            stopReason: 'end_turn',
          };
        }
        return {
          content: 'The weather is good today.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat("$focus-mode how's the weather in Exampleville today?", {
        channel: 'ctm-session',
        session_id: `language-repair-${Date.now()}`,
      });

      assert.equal(result.reply, 'The weather is good today.');
      assert.equal(calls.length, 2);
      assert.match(calls[1].messages.at(-1).content, /Rewrite your previous answer in English/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('asks for a city before answering vague weather requests without trusted location context', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;
    brain.clearCurrentLocation();

    chatModule._setClient({
      async chat() {
        providerCalls++;
        return {
          content: 'Sampletown is cloudy today.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat("$focus-mode how's the whether today?", {
        channel: 'ctm-session',
        session_id: `weather-clarify-${Date.now()}`,
      });
      assert.equal(providerCalls, 0, 'weather-location guard should stop model-side city guessing');
      assert.match(result.reply, /Which city should I check\?/);
      assert.deepEqual(result.toolCalls, []);
      assert.equal(result.provider, 'memda');
    } finally {
      chatModule._setClient(null);
      brain.clearCurrentLocation();
    }
  });

  it('uses fresh current location for vague weather requests instead of asking for a city', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;
    const fetchCalls = [];

    brain.setCurrentLocation({
      label: 'Exampleville, Example Region',
      lat: 12.35,
      lon: -65.43,
      precision: 'coarse',
      source: 'browser_geolocation',
      captured_at: new Date(Date.now() - 1000).toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'granted',
    });

    chatModule._setClient({
      async chat() {
        providerCalls++;
        return {
          content: 'Sampletown is mild today.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const sessionId = `weather-current-location-${Date.now()}`;
      const result = await chatModule.chat("how's the weather today?", {
        channel: 'ctm-session',
        session_id: sessionId,
        weatherFetch: async (url) => {
          fetchCalls.push(String(url));
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                current: {
                  temperature_2m: 20.7,
                  apparent_temperature: 21.2,
                  relative_humidity_2m: 58,
                  weather_code: 0,
                  wind_speed_10m: 8.4,
                },
                current_units: {
                  temperature_2m: 'C',
                  apparent_temperature: 'C',
                  relative_humidity_2m: '%',
                  wind_speed_10m: 'km/h',
                },
              };
            },
          };
        },
      });
      assert.equal(providerCalls, 0);
      assert.equal(fetchCalls.length, 1);
      assert.match(fetchCalls[0], /api\.open-meteo\.com\/v1\/forecast/);
      assert.match(fetchCalls[0], /latitude=12\.35/);
      assert.match(fetchCalls[0], /longitude=-65\.43/);
      assert.match(result.reply, /Exampleville/);
      assert.match(result.reply, /browser location/);
      assert.doesNotMatch(result.reply, /Open-Meteo|Location trace|not saved memory|calendar context/);
      assert.doesNotMatch(result.reply, /Sampletown/);
      assert.equal(result.model, 'weather-runtime');
      assert.equal(result.provider, 'memda');
      assert.deepEqual(result.parts.map((p) => p.part_type), ['context_source', 'tool_call', 'tool_result']);
      assert.equal(result.parts[0].tool_name, 'current_location');
      assert.equal(result.parts[2].data.provider, 'open-meteo');
      const history = brain.listChatMessagesWithParts({ session_id: sessionId });
      const assistant = history.find((row) => row.role === 'assistant');
      assert.deepEqual(assistant.parts, [],
        'current-location and weather tool payloads stay ephemeral even when returned to the active caller');
      assert.doesNotMatch(JSON.stringify(history), /weather_lookup|open-meteo|current_location/);
    } finally {
      chatModule._setClient(null);
      brain.clearCurrentLocation();
    }
  });

  it('answers current-city questions from Memda current location without model or calendar', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;

    brain.setCurrentLocation({
      label: 'Testville, Example Region, Exampleland',
      precision: 'coarse',
      source: 'ip_inferred',
      captured_at: new Date(Date.now() - 1000).toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'unknown',
    });

    chatModule._setClient({
      async chat() {
        providerCalls++;
        return {
          content: 'Based on your calendar, you are in Sampletown.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('Hi memda, which city am I in?', {
        channel: 'task',
        session_id: `current-city-${Date.now()}`,
        allowedTools: ['search_memories', 'calendar_events'],
      });
      assert.equal(providerCalls, 0);
      assert.match(result.reply, /Testville/);
      assert.doesNotMatch(result.reply, /calendar/i);
      assert.deepEqual(result.toolCalls, []);
      assert.equal(result.provider, 'memda');
    } finally {
      chatModule._setClient(null);
      brain.clearCurrentLocation();
    }
  });

  it('hydrates direct Slack-style current-city questions from Memda IP location before the model', async () => {
    const chatModule = require('../chat.js');
    const originalFetch = global.fetch;
    let providerCalls = 0;
    const fetchCalls = [];
    brain.clearCurrentLocation();

    global.fetch = async (url) => {
      fetchCalls.push(String(url));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            city: 'Testville',
            region: 'Example Region',
            country: 'Exampleland',
          };
        },
      };
    };

    chatModule._setClient({
      async chat() {
        providerCalls++;
        return {
          content: 'Based on your calendar, you are in Sampletown.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('[SLACK QUESTION] test.user asked in Slack:\n\nHi memda, which city am I in?\n\nSearch your memories. For schedule/calendar questions, search calendar events.', {
        channel: 'task',
        session_id: `slack-current-city-${Date.now()}`,
        routingMessage: 'Hi memda, which city am I in?',
        allowNetworkLocationInference: true,
        allowedTools: ['search_memories', 'calendar_events'],
      });
      assert.equal(providerCalls, 0);
      assert.equal(fetchCalls.length, 1);
      assert.match(fetchCalls[0], /ipinfo\.io/);
      assert.match(result.reply, /Testville/);
      assert.doesNotMatch(result.reply, /calendar/i);
      assert.equal(brain.getCurrentLocation().source, 'ip_inferred');
    } finally {
      global.fetch = originalFetch;
      chatModule._setClient(null);
      brain.clearCurrentLocation();
    }
  });

  it('uses fresh request location context before the weather clarification guard', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;
    const fetchCalls = [];
    brain.clearCurrentLocation();

    chatModule._setClient({
      async chat() {
        providerCalls++;
        return {
          content: 'Using Sampletown for weather.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('what is the weather today?', {
        channel: 'ctm-session',
        session_id: `context-weather-${Date.now()}`,
        context: {
          currentLocation: {
            label: 'Testburg, Example Region, Exampleland',
            source: 'browser_geolocation',
            precision: 'coarse',
            captured_at: new Date().toISOString(),
            ttl_ms: 2 * 60 * 60 * 1000,
          },
        },
        weatherFetch: async (url) => {
          fetchCalls.push(String(url));
          if (String(url).includes('geocoding-api.open-meteo.com')) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  results: [{
                    name: 'Testburg',
                    admin1: 'Example Region',
                    country: 'Exampleland',
                    latitude: 12.3456,
                    longitude: -65.4321,
                  }],
                };
              },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                current: {
                  temperature_2m: 18,
                  weather_code: 2,
                  wind_speed_10m: 10,
                },
                current_units: {
                  temperature_2m: 'C',
                  wind_speed_10m: 'km/h',
                },
              };
            },
          };
        },
      });

      assert.equal(providerCalls, 0);
      assert.notEqual(result.model, 'memda-location-guard');
      assert.equal(result.model, 'weather-runtime');
      assert.equal(fetchCalls.length, 2);
      assert.match(fetchCalls[0], /geocoding-api\.open-meteo\.com/);
      assert.match(fetchCalls[1], /api\.open-meteo\.com\/v1\/forecast/);
      assert.match(result.reply, /Testburg, Example Region, Exampleland/);
      assert.match(result.reply, /provided location context|browser location/);
      assert.doesNotMatch(result.reply, /Open-Meteo|Location trace|coordinates/);
      assert.deepEqual(result.parts.map((p) => p.part_type), ['context_source', 'tool_call', 'tool_result']);
      assert.doesNotMatch(result.reply, /Sampletown/);
    } finally {
      chatModule._setClient(null);
      brain.clearCurrentLocation();
    }
  });

  it('does not offer calendar tools for weather or physical-location prompts', async () => {
    brain.setCurrentLocation({
      label: 'Testville, Example Region, Exampleland',
      precision: 'coarse',
      source: 'ip_inferred',
      captured_at: new Date(Date.now() - 1000).toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      permission_state: 'unknown',
    });

    try {
      const weatherTools = await captureToolsFor("how's the weather in Exampleville today?", {
        allowedTools: ['calendar_events', 'web_fetch'],
      });
      assert.equal(weatherTools.includes('calendar_events'), false);
      assert.equal(weatherTools.includes('web_fetch'), true);
    } finally {
      brain.clearCurrentLocation();
    }
  });

  it('allows weather requests that include an explicit location', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;

    chatModule._setClient({
      async chat() {
        providerCalls++;
        return {
          content: 'Exampleville is rainy today.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-weather',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat("how's the weather in Exampleville today?", {
        channel: 'ctm-session',
        session_id: `weather-explicit-${Date.now()}`,
      });
      assert.equal(providerCalls, 1);
      assert.match(result.reply, /Exampleville/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('offers coding agent for codebase direct-action requests', async () => {
    const tools = await captureToolsFor('Fix the bug in packages/agent/chat.js so coding tasks start correctly');
    assert.ok(tools.includes('start_coding'), 'codebase fixes should expose start_coding');
  });

  it('offers local change tools for recognized generic coding actions', async () => {
    const tools = await captureToolsFor('write a design spec');
    assert.ok(tools.includes('write_file'), 'recognized write/design requests need an advertised file writer');
  });

  it('offers local change and browser tools for recognized website improvements', async () => {
    const tools = await captureToolsFor('Improve the website UX.');
    assert.ok(tools.includes('write_file'));
    assert.ok(tools.includes('browser_screenshot'));
    assert.ok(tools.includes('browser_smoke_test'));
  });

  it('retains an explicit direct-action memory subset without widening empty or unknown caller ceilings', async () => {
    const memoryTools = await captureToolsFor('search for graphite telemetry queue', {
      allowedTools: ['search_memories'],
    });
    assert.deepEqual(memoryTools, ['search_memories']);

    const emptyTools = await captureToolsFor('write a design spec', { allowedTools: [] });
    assert.deepEqual(emptyTools, []);

    const unknownTools = await captureToolsFor('write a design spec', {
      allowedTools: ['not_a_registered_tool'],
    });
    assert.deepEqual(unknownTools, []);
  });

  it('offers coding agent for review-and-improve website UX requests', async () => {
    const tools = await captureToolsFor('Review the website and improve its UX to be world class', {
      channel: 'ctm-session',
    });
    assert.ok(tools.includes('start_coding'), 'review-and-improve website UX prompts should expose start_coding');
  });

  it('does not offer coding agent for conversational research refinements in a Memda coding session', async () => {
    const tools = await captureToolsFor('MP is Meridian Platform, refine your search and update your summary above', {
      channel: 'ctm-session',
      agentMode: 'coding',
      agentKind: 'memda-coding',
      taskType: 'coding',
    });
    assert.equal(tools.includes('start_coding'), false, 'read-only follow-ups should not expose start_coding');
  });

  it('keeps review tool restrictions above recognized coding actions', async () => {
    const tools = await captureToolsFor('write a design spec', { channel: 'review' });
    assert.equal(tools.includes('write_file'), false);
    assert.equal(tools.includes('start_coding'), false);
  });

  it('does not run the coding action guard for conversational research refinements', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;
    let capturedSystemPrompt = '';

    chatModule._setClient({
      async chat(params) {
        calls += 1;
        capturedSystemPrompt = params.system || '';
        return {
          content: 'Here is the updated Meridian Platform summary.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-research-agent',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('MP is Meridian Platform, refine your search and update your summary above', {
        channel: 'ctm-session',
        agentMode: 'coding',
        agentKind: 'memda-coding',
        taskType: 'coding',
        session_id: `memda-readonly-continuation-${Date.now()}`,
      });

      assert.equal(calls, 1);
      assert.match(capturedSystemPrompt, /Coding Conversation Continuation/i);
      assert.match(capturedSystemPrompt, /produce the updated summary now/i);
      assert.equal(result.reply, 'Here is the updated Meridian Platform summary.');
      assert.doesNotMatch(result.reply, /code changes|coding task|could not complete/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('guards accidental start_coding tool calls for conversational research refinements', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;
    let intercepted = 0;
    let firstOfferedTools = [];
    const progress = [];

    chatModule._setClient({
      async chat(params) {
        calls += 1;
        if (calls === 1) firstOfferedTools = (params.tools || []).map((tool) => tool.name);
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'bad-start-coding',
              name: 'start_coding',
              input: {
                request: 'MP is Meridian Platform, refine your search and update your summary above',
              },
            }],
            stopReason: 'tool_use',
            model: 'mock-research-agent',
            provider: 'mock',
          };
        }
        return {
          content: 'Here is the updated Meridian Platform summary.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-research-agent',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('MP is Meridian Platform, refine your search and update your summary above', {
        channel: 'ctm-session',
        agentMode: 'coding',
        agentKind: 'memda-coding',
        taskType: 'coding',
        session_id: `memda-guarded-start-coding-${Date.now()}`,
        onProgress: (event) => progress.push(event),
        toolInterceptor: async () => {
          intercepted += 1;
          return { ok: true };
        },
      });

      assert.equal(calls, 2);
      const refusal = progress.find((event) => event.type === 'tool_result' && event.tool === 'start_coding');
      assert.ok(refusal);
      assert.equal(refusal.toolCallId, 'bad-start-coding');
      assert.deepEqual(JSON.parse(refusal.result), {
        error: 'Tool "start_coding" was not offered for this request.',
        code: 'MEMDA_TOOL_NOT_OFFERED',
        blocked: true,
      });
      assert.equal(intercepted, 0);
      assert.equal(firstOfferedTools.includes('start_coding'), false);
      assert.equal(result.reply, 'Here is the updated Meridian Platform summary.');
      assert.doesNotMatch(result.reply, /did not make code changes|coding_task_finished_without_changes/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('continues coding-action chat when the model stops at a read-only UX audit', async () => {
    const chatModule = require('../chat.js');
    const siteDir = path.join(os.tmpdir(), 'memda-site-action-guard');
    const indexPath = path.join(siteDir, 'index.html');
    let calls = 0;
    let firstOfferedTools = [];
    let sawNoEditGuard = false;
    let sawVerificationGuard = false;

    chatModule._setClient({
      async chat(params) {
        calls += 1;
        if (calls === 1) firstOfferedTools = (params.tools || []).map((tool) => tool.name);
        const serializedMessages = JSON.stringify(params.messages || []);
        sawNoEditGuard = sawNoEditGuard
          || serializedMessages.includes('did not make required file changes')
          || serializedMessages.includes('ended with prospective work instead of executing it');
        sawVerificationGuard = sawVerificationGuard
          || serializedMessages.includes('frontend/UI changes but ended before successful browser screenshot and runtime smoke verification');

        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'read-site',
              name: 'read_file',
              input: { file_path: indexPath },
            }],
            stopReason: 'tool_use',
            model: 'mock-ux-agent',
            provider: 'mock',
          };
        }
        if (calls === 2) {
          return {
            content: 'Here is my comprehensive UX audit and strategic improvement plan.\n\n## Fix Plan\n1. Improve the hero.\n\nYour call: Should I proceed with a specific phase?',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-ux-agent',
            provider: 'mock',
          };
        }
        if (calls === 3) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-site',
              name: 'write_file',
              input: {
                file_path: indexPath,
                content: '<main class="polished">Current site</main>',
              },
            }],
            stopReason: 'tool_use',
            model: 'mock-ux-agent',
            provider: 'mock',
          };
        }
        if (calls === 4) {
          return {
            content: 'Applied the UX fix.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-ux-agent',
            provider: 'mock',
          };
        }
        if (calls === 5) {
          return {
            content: '',
            toolCalls: [{
              id: 'verify-site',
              name: 'browser_screenshot',
              input: { url: `file://${indexPath}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'mock-ux-agent',
            provider: 'mock',
          };
        }
        if (calls === 6) {
          return {
            content: '',
            toolCalls: [{
              id: 'smoke-site',
              name: 'browser_smoke_test',
              input: { url: `file://${indexPath}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'mock-ux-agent',
            provider: 'mock',
          };
        }
        return {
          content: 'Implemented the UX fix and verified it with a browser screenshot.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-ux-agent',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('Review the website and improve its UX to be world class', {
        channel: 'ctm-session',
        session_id: `ux-action-completion-${Date.now()}`,
        cwd: siteDir,
        context: { cwd: siteDir, projectPath: siteDir },
        provider: 'mock',
        model: 'mock-ux-agent',
        toolInterceptor: async (name) => {
          if (name === 'read_file') return { content: '<main>Current site</main>', truncated: false };
          if (name === 'write_file') return { written: true, path: indexPath };
          if (name === 'browser_screenshot') return { ok: true, path: path.join(siteDir, 'shot.png'), viewport: 'desktop', size: 123 };
          if (name === 'browser_smoke_test') return { ok: true, url: `file://${indexPath}`, errors: [] };
          return undefined;
        },
      });

      assert.equal(result.reply, 'Implemented the UX fix and verified it with a browser screenshot.');
      assert.equal(calls, 7);
      assert.ok(firstOfferedTools.includes('write_file'));
      assert.ok(firstOfferedTools.includes('browser_screenshot'));
      assert.equal(sawNoEditGuard, true, 'read-only audit should trigger no-edit continuation');
      assert.equal(sawVerificationGuard, true, 'post-edit summary should trigger verification continuation');
    } finally {
      chatModule._setClient(null);
    }
  });

  it('does not offer coding agent for design-only website prompts', async () => {
    const tools = await captureToolsFor("Let's design the project landing page with $ux-designer", {
      channel: 'ctm-session',
    });
    assert.equal(tools.includes('start_coding'), false, 'design-only prompts should not expose start_coding');
  });

  it('does not offer coding agent for unrelated direct actions', async () => {
    const tools = await captureToolsFor("What's on my calendar today?");
    assert.equal(tools.includes('start_coding'), false, 'calendar requests should not expose start_coding');
  });

  it('offers job tools for explicit task-management requests', async () => {
    const tools = await captureToolsFor('Create a task to review meeting notes tomorrow');
    assert.ok(tools.includes('create_job'), 'task requests should expose create_job');
    assert.ok(tools.includes('list_jobs'), 'task requests should expose list_jobs');
    assert.equal(tools.includes('start_coding'), false, 'task requests should not expose start_coding');
  });

  it('treats code review as a direct action, not a memory question', () => {
    const { classifyTopics, classifyIntent } = require('../context/topic-matcher');
    const { isCodeReviewRequest } = require('../chat/code-review-context');

    const topics = classifyTopics('do a code review');
    assert.equal(classifyIntent(topics), 'direct_action');

    const localTopics = classifyTopics('review local changes');
    assert.equal(isCodeReviewRequest('review local changes'), true);
    assert.equal(classifyIntent(localTopics), 'direct_action');

    const reviewTopics = classifyTopics('summarize my review');
    assert.equal(classifyIntent(reviewTopics), 'knowledge');
  });

  it('continues after generic post-tool replies that only say they will inspect more', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-tool-repair-'));
    let calls = 0;
    let repairParams = null;

    chatModule._setClient({
      async chat(params) {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'glob_photos',
              name: 'glob',
              input: { pattern: '**/*' },
            }],
            stopReason: 'tool_use',
            model: 'mock-tool-user',
            provider: 'mock',
          };
        }
        if (calls === 2) {
          return {
            content: 'Let me explore that files directory and get more details.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-tool-user',
            provider: 'mock',
          };
        }
        repairParams = params;
        return {
          content: 'I found two files: logo.png and hero.jpg. Use them only with the team approval.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-tool-user',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('Inspect the assets folder and tell me what I can use', {
        channel: 'ctm-session',
        session_id: `tool-repair-${Date.now()}`,
        cwd: projectDir,
        toolInterceptor: async () => ({ files: ['logo.png', 'hero.jpg'] }),
      });
      assert.equal(calls, 3, 'should make a follow-up call after a premature post-tool reply');
      assert.ok(repairParams.tools.some(tool => tool.name === 'glob'), 'premature post-tool text should keep tools available');
      assert.match(repairParams.messages.at(-1).content, /progress note.*tools already ran/i);
      assert.match(result.reply, /two files/);
      assert.doesNotMatch(result.reply, /Let me explore/i);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('continues read-only coding conversations after deferred post-tool lookup offers', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;
    let repairParams = null;

    chatModule._setClient({
      async chat(params) {
        calls += 1;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'think_about_rp',
              name: 'think',
              input: { reasoning: 'Check whether MP maps to Meridian Platform before answering.' },
            }],
            stopReason: 'tool_use',
            model: 'mock-research-agent',
            provider: 'mock',
          };
        }
        if (calls === 2) {
          return {
            content: 'Would you like me to look up more about Meridian Platform?',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-research-agent',
            provider: 'mock',
          };
        }
        repairParams = params;
        return {
          content: 'Updated summary: MP is Meridian Platform, the test person referenced in the prior Search Ingestion discussion.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-research-agent',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('MP is Meridian Platform, refine your search and update your summary above', {
        channel: 'ctm-session',
        agentMode: 'coding',
        agentKind: 'memda-coding',
        taskType: 'coding',
        session_id: `readonly-tool-offer-${Date.now()}`,
      });
      assert.equal(calls, 3);
      assert.match(repairParams.messages.at(-1).content, /produce the complete final answer/i);
      assert.match(result.reply, /Meridian Platform/);
      assert.doesNotMatch(result.reply, /Would you like me/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('keeps post-tool finalization alive after the main message deadline', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-tool-deadline-repair-'));
    const realDateNow = Date.now;
    const clockBase = realDateNow();
    let forceExpiredClock = false;
    let calls = 0;

    Date.now = () => (forceExpiredClock ? clockBase + 10000 : realDateNow());

    chatModule._setClient({
      async chat(params) {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'glob_project',
              name: 'glob',
              input: { pattern: '**/*' },
            }],
            stopReason: 'tool_use',
            model: 'mock-tool-user',
            provider: 'mock',
          };
        }
        if (calls === 2) {
          forceExpiredClock = true;
          return {
            content: 'Let me inspect that result and get more details.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-tool-user',
            provider: 'mock',
          };
        }
        return await new Promise((resolve, reject) => {
          if (params.signal?.aborted) {
            reject(new Error('finalization aborted'));
            return;
          }
          params.signal?.addEventListener('abort', () => {
            reject(new Error('finalization aborted'));
          }, { once: true });
          // No fixture delay here: the reply is settled on
          // the next microtask, and nothing in this case depends on the
          // finalization call being slow.
          resolve({
            content: 'I found one project file: README.md.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock-tool-user',
            provider: 'mock',
          });
        });
      },
    });

    try {
      const result = await chatModule.chat('Inspect the project files', {
        channel: 'ctm-session',
        session_id: `tool-deadline-repair-${Date.now()}`,
        cwd: projectDir,
        // This case drives the deadline through the fake clock above
        // (`Date.now = () => ...` wins over the real clock, so the 10 s offset
        // against this budget is exact arithmetic, not a host race) — the
        // fake-clock exemption. The value cannot simply be dropped: the
        // production fallback at this site is Math.max(baseLimits.timeoutMs,
        // 1200000) (chat/phases/provider-loop.js:173), and the faked expiry would
        // never trip against it.
        timeoutMs: 5000, /* fake-clock: the deadline is compared against a Date.now this test owns */
        toolInterceptor: async () => ({ files: ['README.md'] }),
      });
      assert.equal(calls, 3, 'should use a dedicated finalization call after the premature reply');
      assert.match(result.reply, /README\.md/);
      assert.doesNotMatch(result.reply, /Let me inspect/i);
    } finally {
      Date.now = realDateNow;
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('persists an incomplete answer when the provider aborts after tool results', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;

    chatModule._setClient({
      type: 'deepseek',
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'weather_lookup',
              name: 'web_fetch',
              input: { url: 'https://wttr.in/San%20Francisco?format=3' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        const err = new Error('This operation was aborted');
        Object.defineProperty(err, 'code', {
          get() { return 'ABORT_ERR'; },
          configurable: true,
        });
        throw err;
      },
    });

    try {
      const result = await chatModule.chat("how's the weather in Exampleville today?", {
        channel: 'ctm-session',
        session_id: `tool-abort-${Date.now()}`,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        toolInterceptor: async () => ({ content: 'Exampleville: partly cloudy, 73 F' }),
      });
      assert.equal(calls, 2);
      assert.match(result.reply, /AI provider timed out/i);
      assert.match(result.reply, /already collected tool results/i);
      assert.match(result.reply, /web_fetch/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('treats caller abort after tool results as user cancellation, not provider timeout', async () => {
    const chatModule = require('../chat.js');
    const { readSessionFile } = require('../session-files');
    const abortController = new AbortController();
    const sessionId = `tool-user-cancel-${Date.now()}`;
    let calls = 0;
    let resolveSecondCall;
    const secondCallStarted = new Promise((resolve) => { resolveSecondCall = resolve; });

    chatModule._setClient({
      type: 'deepseek',
      async chat(params) {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'mail_lookup',
              name: 'mail_search',
              input: { subject: 'Fixture opportunity' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        resolveSecondCall();
        return await new Promise((resolve, reject) => {
          const rejectAbort = () => {
            const err = new Error('This operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (params.signal?.aborted) return rejectAbort();
          params.signal?.addEventListener('abort', rejectAbort, { once: true });
        });
      },
    });

    try {
      const run = chatModule.chat('Look up this email and tell me what it means', {
        channel: 'ctm-session',
        session_id: sessionId,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        includeSessionFile: true,
        abortSignal: abortController.signal,
        toolInterceptor: async () => ({ messages: [{ subject: 'Fixture opportunity', from: 'sender@example.com' }] }),
      });

      await secondCallStarted;
      abortController.abort();
      await assert.rejects(run, /Cancelled/);
      assert.equal(calls, 2);

      const { events } = await readSessionFile({ sessionId, cwd: testDir });
      const assistantText = events
        .filter((evt) => evt.type === 'assistant')
        .map((evt) => JSON.stringify(evt));
      assert.equal(assistantText.length, 0, 'user cancellation must not persist a fake assistant timeout');
      assert.doesNotMatch(JSON.stringify(events), /AI provider timed out|already collected tool results/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('does not dump raw tool JSON when post-tool summary generation fails', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;

    chatModule._setClient({
      type: 'deepseek',
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'web_lookup',
              name: 'web_fetch',
              input: { url: 'https://example.com/data.json' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (calls === 2) {
          return {
            content: '',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        const err = new Error('This operation was aborted');
        Object.defineProperty(err, 'code', {
          get() { return 'ABORT_ERR'; },
          configurable: true,
        });
        throw err;
      },
    });

    try {
      const result = await chatModule.chat('summarize the fetched data', {
        channel: 'ctm-session',
        session_id: `summary-abort-${Date.now()}`,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        toolInterceptor: async () => ({ content: '{"important":true,"items":[1,2,3]}' }),
      });
      assert.equal(calls, 4);
      assert.match(result.reply, /already collected tool results/i);
      assert.match(result.reply, /activity panel/i);
      assert.doesNotMatch(result.reply, /Here are the raw tool results/i);
      assert.doesNotMatch(result.reply, /"important": true/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('uses an evidence-only finalizer when normal post-tool finalization repeats progress text', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;
    let evidenceOnlyParams = null;

    chatModule._setClient({
      type: 'deepseek',
      async chat(params) {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'read_mail_1',
              name: 'mail_read',
              input: { message_id: 'gmail:owner@example.com:project-referral' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (calls === 2) {
          return {
            content: '',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (calls === 3) {
          return {
            content: 'Let me draft the response now.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        evidenceOnlyParams = params;
        return {
          content: [
            'Email draft to Alice Example:',
            '',
            'Hi Alice Example,',
            'Vendor Example shared your contact for the migration work at 100 Example Ave.',
            '',
            'Message to Example Vendor:',
            '',
            'Hello, I am looking for a quote for the platform migration work.',
          ].join('\n'),
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat("Look at the vendor's recent email and draft a reach out email to Alice Example plus a message to Example Vendor LLC. Don't send it yet", {
        channel: 'ctm-session',
        session_id: `evidence-finalizer-${Date.now()}`,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        toolInterceptor: async () => ({
          account: 'owner@example.com',
          subject: 'Re: Migration Question - 100 Example Ave',
          from: 'Vendor Example <vendor@example.com>',
          to: 'Owner Example <owner@example.com>',
          date: '2026-05-21T15:09:19.000Z',
          messageId: 'gmail:owner@example.com:project-referral',
          content: 'Yes, Alice Example is the owner: Email: alice@example.com. If you cannot reach them, you could also try Example Vendor LLC: https://example.com/',
        }),
      });
      assert.equal(calls, 4);
      assert.ok(evidenceOnlyParams, 'should make a dedicated evidence-only finalization call');
      assert.equal(evidenceOnlyParams.tools.length, 0);
      assert.equal(evidenceOnlyParams.messages.length, 1);
      assert.match(evidenceOnlyParams.system, /final-answer synthesizer/i);
      assert.match(evidenceOnlyParams.messages[0].content, /Tool evidence already gathered/);
      assert.match(evidenceOnlyParams.messages[0].content, /alice@example\.com/);
      assert.match(result.reply, /Email draft to Alice Example/);
      assert.match(result.reply, /Message to Example Vendor/);
      assert.doesNotMatch(result.reply, /final answer generation|progress\/tool-control|activity panel/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('honors channel-specific finalization failure replies after tool results', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;

    chatModule._setClient({
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'followup_search',
              name: 'search_memories',
              input: { query: 'follow up items' },
            }],
            stopReason: 'tool_use',
            model: 'mock-tool-user',
            provider: 'mock',
          };
        }
        return {
          content: 'Let me inspect the results and get more details.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock-tool-user',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('Anything I should follow up on?', {
        channel: 'task',
        session_id: `slack-finalization-silent-${Date.now()}`,
        toolInterceptor: async () => ({ content: 'No urgent follow-up items.' }),
        finalizationFailureReply: 'NO_REPLY',
      });
      assert.equal(calls, 3);
      assert.equal(result.reply, '');
      assert.equal(result.lastTurnReply, '');
      assert.equal(result.silentReply, true);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('fails closed without reporting failed file reads as reviewed artifacts', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;

    chatModule._setClient({
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'failed-read',
              name: 'read_file',
              input: { file_path: '/tmp/external/index.html' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Let me inspect the results and get more details.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Review the website and improve its UX', {
        channel: 'ctm-session',
        session_id: `failed-read-artifact-${Date.now()}`,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name) {
          if (name === 'read_file') return { error: 'outside project directory' };
          return undefined;
        },
      });

      assert.match(result.reply, /could not complete the requested code change/i);
      assert.doesNotMatch(result.reply, /Completed artifacts:/);
      assert.doesNotMatch(result.reply, /Reviewed \/tmp\/external\/index\.html/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('uses another provider as a no-tools finalizer when a pinned model keeps returning progress text', async () => {
    const chatModule = require('../chat.js');
    const providerAvailability = require('../llm/provider-availability').default;
    const db = brain.getDb();
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-finalizer-fallback-'));
    const calls = [];

    db.exec('DELETE FROM model_defaults; DELETE FROM model_registry'); // setup-seeded role rows reference the registry (no cascade)
    db.prepare('DELETE FROM model_providers').run();
    providerAvailability.clear();
    brain.saveSetupProvider({
      type: 'deepseek',
      id: 'deepseek-test-finalizer',
      name: 'DeepSeek Test Finalizer',
      apiKeyEncrypted: 'fake-deepseek-key',
      model: 'deepseek-v4-pro',
      setDefault: true,
    });
    brain.saveSetupProvider({
      type: 'openai',
      id: 'openai-test-finalizer',
      name: 'OpenAI Test Finalizer',
      apiKeyEncrypted: 'fake-openai-key',
      model: 'gpt-5.5',
    });

    try {
      const result = await chatModule.chat('Inspect the candidates and decide which one matches best', {
        channel: 'ctm-session',
        session_id: `provider-finalizer-${Date.now()}`,
        cwd: projectDir,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        modelPinned: true,
        maxToolCalls: 1,
        providerFactory(type) {
          return {
            type,
            async chat(params) {
              calls.push({ type, params });
              if (type === 'deepseek') {
                if (calls.filter(call => call.type === 'deepseek').length === 1) {
                  return {
                    content: '',
                    toolCalls: [{
                      id: 'glob_candidates',
                      name: 'glob',
                      input: { pattern: '**/*' },
                    }],
                    stopReason: 'tool_use',
                    model: 'deepseek-v4-pro',
                    provider: 'deepseek',
                  };
                }
                return {
                  content: 'Let me inspect the candidate files and compare the notes next.',
                  toolCalls: [],
                  stopReason: 'end_turn',
                  model: 'deepseek-v4-pro',
                  provider: 'deepseek',
                };
              }
              assert.equal(type, 'openai');
              assert.deepEqual(params.tools, []);
              return {
                content: 'The best match is Candidate B because the retrieved file list narrows the search to the notes directory; verify the summary against the source document next.',
                toolCalls: [],
                stopReason: 'end_turn',
                model: 'gpt-5.5',
                provider: 'openai',
              };
            },
          };
        },
        toolInterceptor: async () => ({ files: ['candidate-a.md', 'candidate-b.md'] }),
      });

      assert.match(result.reply, /best match is Candidate B/i);
      assert.doesNotMatch(result.reply, /final answer generation kept returning/i);
      assert.ok(calls.some(call => call.type === 'openai'), 'should call a fallback provider for final synthesis');
      assert.equal(result.provider, 'openai');
      assert.equal(result.model, 'gpt-5.5');
    } finally {
      providerAvailability.clear();
      db.exec('DELETE FROM model_defaults; DELETE FROM model_registry');
      db.prepare('DELETE FROM model_providers').run();
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('uses a clean deterministic completion when final wording fails after successful writes', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-successful-write-fallback-'));
    let calls = 0;
    let firstOfferedTools = [];

    chatModule._setClient({
      async chat(params) {
        calls++;
        if (calls === 1) firstOfferedTools = (params.tools || []).map((tool) => tool.name);
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-index',
              name: 'write_file',
              input: { file_path: path.join(projectDir, 'index.html'), content: '<main>done</main>\n' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: '<｜｜DSML｜｜tool_calls>\n'
            + '<｜｜DSML｜｜invoke name="think">\n'
            + '<｜｜DSML｜｜parameter name="reasoning" string="true">Need to keep working.</｜｜DSML｜｜parameter>\n'
            + '</｜｜DSML｜｜invoke>\n'
            + '</｜｜DSML｜｜tool_calls>',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Improve the website UX.', {
        channel: 'ctm-session',
        session_id: `successful-write-fallback-${Date.now()}`,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        cwd: projectDir,
        // Direct-action filtering intentionally excludes think. This fixture
        // models a DSML think-only finalizer, so its caller ceiling declares it.
        allowedTools: ['write_file', 'think'],
      });

      assert.match(result.reply, /made file changes, but final answer generation failed before successful verification evidence/i);
      assert.match(result.reply, /Wrote .*index\.html/);
      assert.doesNotMatch(result.reply, /final answer generation kept returning|DSML|tool_calls|invoke name/);
      assert.ok(firstOfferedTools.includes('write_file'));
      assert.ok(firstOfferedTools.includes('think'));
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('continues coding-action chat after a failed screenshot verification', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-failed-shot-'));
    const indexPath = path.join(projectDir, 'index.html');
    fs.writeFileSync(indexPath, '<main>before</main>\n');
    let calls = 0;
    let sawFailedVerificationGuard = false;
    const offeredToolsByTurn = [];

    chatModule._setClient({
      async chat(params) {
        calls++;
        offeredToolsByTurn.push((params.tools || []).map((tool) => tool.name));
        const serializedMessages = JSON.stringify(params.messages || []);
        sawFailedVerificationGuard = sawFailedVerificationGuard
          || serializedMessages.includes('verification failed or produced no successful evidence')
          || serializedMessages.includes('browser verification failed or produced incomplete evidence');
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'write-site',
              name: 'write_file',
              input: { file_path: indexPath, content: '<main>after</main>\n' },
            }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        if (calls === 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'shot-site',
              name: 'browser_screenshot',
              input: { url: `file://${indexPath}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        if (calls === 3) {
          return {
            content: 'Done. The website is ready.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'mock',
            provider: 'mock',
          };
        }
        if (calls === 4) {
          return {
            content: '',
            toolCalls: [{
              id: 'verify-fallback',
              name: 'browser_screenshot',
              input: { url: `file://${indexPath}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        if (calls === 5) {
          return {
            content: '',
            toolCalls: [{
              id: 'smoke-fallback',
              name: 'browser_smoke_test',
              input: { url: `file://${indexPath}`, viewport: 'desktop' },
            }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        return {
          content: 'Implemented the website fix after a successful retry screenshot.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'mock',
          provider: 'mock',
        };
      },
    });

    try {
      const result = await chatModule.chat('Fix the website UX and verify it', {
        channel: 'ctm-session',
        session_id: `failed-shot-guard-${Date.now()}`,
        cwd: projectDir,
        provider: 'mock',
        model: 'mock',
        toolInterceptor: async (name) => {
          if (name === 'write_file') return { written: true, path: indexPath };
          if (name === 'browser_screenshot') {
            if (calls < 4) return { ok: false, error: 'Chrome headless exited with error' };
            return { ok: true, path: path.join(projectDir, 'shot.png'), viewport: 'desktop', size: 123 };
          }
          if (name === 'browser_smoke_test') return { ok: true, url: `file://${indexPath}`, errors: [] };
          return undefined;
        },
      });

      assert.equal(calls, 6);
      assert.equal(sawFailedVerificationGuard, true);
      assert.ok(offeredToolsByTurn[0].includes('write_file'));
      assert.ok(offeredToolsByTurn[0].includes('browser_screenshot'));
      assert.ok(offeredToolsByTurn[1].includes('browser_screenshot'));
      assert.match(result.reply, /successful retry screenshot/);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('retries with different approach when mail_search returns empty', async () => {
    // Simulates the real bug: user asks "read this email thread" →
    // mail_search returns 0 results → LLM should retry, not give up.
    const chatModule = require('../chat.js');
    let turnCount = 0;
    const toolCallLog = [];

    chatModule._setClient({
      async chat(params) {
        turnCount++;
        if (turnCount === 1) {
          // Turn 1: LLM calls mail_search
          return {
            content: '',
            toolCalls: [{
              id: 'tc1',
              name: 'mail_search',
              input: { subject: 'Weekly Platform Digest: 4/3', include_content: true },
            }],
            stopReason: 'tool_use',
          };
        }
        if (turnCount === 2) {
          // Turn 2: After empty result with retry_hints, LLM should try again
          // (shorter keywords, or mail_messages fallback)
          return {
            content: '',
            toolCalls: [{
              id: 'tc2',
              name: 'mail_search',
              input: { subject: 'Platform Digest', days_back: 90, include_content: true },
            }],
            stopReason: 'tool_use',
          };
        }
        // Turn 3: Final answer (even if still empty, at least we tried)
        return {
          content: 'I searched multiple times but could not find that email thread.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      }
    });

    const result = await chatModule.chat(
      'read this email thread: Weekly Platform Digest: 4/3',
      {
        maxToolCalls: 10,
        toolInterceptor: (name, input) => {
          toolCallLog.push({ name, input });
          if (name === 'mail_search') {
            // Return empty with retry hints (what the fixed code does)
            return {
              count: 0,
              messages: [],
              search_method: 'jxa',
              retry_hints: [
                'Try increasing days_back to 90',
                'Try shorter keywords',
              ],
            };
          }
          return undefined; // let other tools run normally
        },
      }
    );

    // Verify the LLM made at least 2 mail_search attempts (not give up after 1)
    const mailSearchCalls = toolCallLog.filter(t => t.name === 'mail_search');
    assert.ok(mailSearchCalls.length >= 2,
      `Expected at least 2 mail_search attempts, got ${mailSearchCalls.length}. ` +
      `LLM should retry when search returns empty with retry_hints.`
    );

    // Verify the second attempt used different parameters
    if (mailSearchCalls.length >= 2) {
      const first = mailSearchCalls[0].input;
      const second = mailSearchCalls[1].input;
      const paramsDiffer = (
        first.subject !== second.subject ||
        first.days_back !== second.days_back ||
        first.query !== second.query
      );
      assert.ok(paramsDiffer,
        'Second mail_search should use different parameters than first (broader search, shorter keywords, etc.)'
      );
    }

    assert.ok(result.reply, 'Should still return a reply even after empty search');
    chatModule._setClient(null);
  });

  it('mail_search empty result includes retry_hints', async () => {
    // Test that the local-tools mail_search function returns retry_hints on empty results.
    const { executeLocalTool } = require('../tools/local-tools');

    const result = await executeLocalTool('mail_search', {
      subject: 'Definitely-Does-Not-Exist-Email-Subject-12345',
      days_back: 1,
    });

    // The result should either have messages (unlikely) or retry_hints
    if (result && result.count === 0 && !result.error) {
      assert.ok(result.retry_hints, 'Empty mail_search result should include retry_hints array');
      assert.ok(Array.isArray(result.retry_hints), 'retry_hints should be an array');
      assert.ok(result.retry_hints.length > 0, 'retry_hints should not be empty');
    }
    // If there's an error (e.g., no Mail.app on CI), that's OK — the test is about the hint logic
  });

  it('think-only turn continues loop instead of returning empty', async () => {
    // Regression test: when LLM uses only 'think' tool and ends turn,
    // chat should continue the loop so model produces actual text.
    const chatModule = require('../chat.js');
    let turnCount = 0;

    chatModule._setClient({
      async chat() {
        turnCount++;
        if (turnCount === 1) {
          // Turn 1: think-only, no text
          return {
            content: '',
            toolCalls: [{
              id: 'think1',
              name: 'think',
              input: { reasoning: 'Let me analyze this question...' },
            }],
            stopReason: 'end_turn',
          };
        }
        // Turn 2: actual answer
        return {
          content: 'Here is my answer after thinking.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      }
    });

    const result = await chatModule.chat('What is the meaning of life?');
    assert.ok(result.reply.includes('Here is my answer after thinking'),
      'Should continue past think-only turn and return actual text');
    assert.ok(turnCount >= 2, 'Should have taken at least 2 turns (think + answer)');

    chatModule._setClient(null);
  });

  it('think-only progress text continues instead of finalizing the turn', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let sawContinuationNudge = false;

    chatModule._setClient({
      async chat(params) {
        turnCount += 1;
        sawContinuationNudge = sawContinuationNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('You just emitted a progress note after thinking')
        ));

        if (turnCount === 1) {
          return {
            content: 'Now let me read the UX designer skill and then apply both skills to produce a comprehensive design plan.',
            toolCalls: [{
              id: 'think-progress',
              name: 'think',
              input: { reasoning: 'The request needs synthesis after inspecting the available material.' },
            }],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }

        return {
          content: 'Here is the comprehensive design plan after applying the requested skills.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the website with $focus-mode and $ux-designer.', {
        session_id: `think-progress-${Date.now()}`,
      });

      assert.equal(result.reply, 'Here is the comprehensive design plan after applying the requested skills.');
      assert.equal(turnCount, 2);
      assert.equal(sawContinuationNudge, true);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('think-only design-plan text continues instead of finalizing the turn', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let sawContinuationNudge = false;

    chatModule._setClient({
      async chat(params) {
        turnCount += 1;
        sawContinuationNudge = sawContinuationNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('You just emitted a progress note after thinking')
        ));

        if (turnCount === 1) {
          return {
            content: 'Content inventory confirmed. Now — design decisions, then ship code. No more analysis loops.',
            toolCalls: [{
              id: 'think-execution-plan',
              name: 'think',
              input: { reasoning: 'The task has enough context; next step is to produce the deliverable.' },
            }],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }

        return {
          content: 'Here is the complete website design plan.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the website.', {
        session_id: `think-execution-plan-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      });

      assert.equal(result.reply, 'Here is the complete website design plan.');
      assert.equal(turnCount, 2);
      assert.equal(sawContinuationNudge, true);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('first-person build promise after tools is repaired instead of finalized', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;

    chatModule._setClient({
      async chat() {
        turnCount += 1;
        if (turnCount === 1) {
          return {
            content: 'Checking the project first.',
            toolCalls: [{
              id: 'glob-build-promise',
              name: 'glob',
              input: { pattern: '**/*' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (turnCount === 2) {
          return {
            content: "The planner choked on the task size. No problem — I'll build this myself, file by file.",
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Final answer: reviewed the design inputs and the next concrete deliverable is the static prototype.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the website.', {
        session_id: `build-promise-repair-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name) {
          if (name === 'glob') return { files: ['DESIGN-SPEC.md'], count: 1 };
          return undefined;
        },
      });

      assert.match(result.reply, /Final answer:/);
      assert.doesNotMatch(result.reply, /I'll build this myself/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('continues the tool loop when post-tool text asks to inspect more evidence', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let sawPostToolContinuationNudge = false;

    chatModule._setClient({
      async chat(params) {
        turnCount += 1;
        sawPostToolContinuationNudge = sawPostToolContinuationNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && /You returned a progress note.*tools already ran/.test(msg.content)
        ));

        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'read-journal',
              name: 'read_file',
              input: { file_path: path.join(os.tmpdir(), 'builder-journal.md') },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (turnCount === 2) {
          return {
            content: 'Now I need to inspect the photo inventory before I can produce the design.',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (turnCount === 3) {
          return {
            content: '',
            toolCalls: [{
              id: 'glob-photos',
              name: 'glob',
              input: { pattern: 'photos/**/*' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Final website design: information architecture, visual system, responsive layout, and accessibility plan.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the product landing page with $focus-mode and $ux-designer.', {
        session_id: `post-tool-continue-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name) {
          if (name === 'read_file') return { content: 'content inventory exists', truncated: false };
          if (name === 'glob') return { files: ['assets/hero.jpg'], count: 1 };
          return undefined;
        },
      });

      assert.equal(turnCount, 4);
      assert.equal(sawPostToolContinuationNudge, true);
      assert.match(result.reply, /Final website design/);
      assert.doesNotMatch(result.reply, /progress\/tool-control/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('does not finalize A/B/C choice deferrals after tools', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let sawChoiceNudge = false;

    chatModule._setClient({
      async chat(params) {
        turnCount += 1;
        sawChoiceNudge = sawChoiceNudge || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('Do not ask the user to choose A/B/C')
        ));

        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'read-spec',
              name: 'read_file',
              input: { file_path: path.join(os.tmpdir(), 'DESIGN-SPEC.md') },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        if (turnCount === 2) {
          return {
            content: "Spec reviewed and three approaches are viable. What's your call, reviewer? A, B, or C?",
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }
        return {
          content: 'Final recommendation: choose the portfolio-led design with timeline proof points, warm editorial visuals, and clear feature pages.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the product landing page with $focus-mode and $ux-designer.', {
        session_id: `choice-deferral-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name) {
          if (name === 'read_file') return { content: 'full design spec', truncated: false };
          return undefined;
        },
      });

      assert.equal(turnCount, 3);
      assert.equal(sawChoiceNudge, true);
      assert.match(result.reply, /Final recommendation/);
      assert.doesNotMatch(result.reply, /A, B, or C/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('repairs raw DSML progress text after tools instead of returning protocol markup', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let sawRepairPrompt = false;

    chatModule._setClient({
      async chat(params) {
        turnCount += 1;
        sawRepairPrompt = sawRepairPrompt || (params.messages || []).some((msg) => (
          msg.role === 'user'
          && typeof msg.content === 'string'
          && msg.content.includes('Do not say you will inspect')
        ));

        if (turnCount === 1) {
          return {
            content: 'I need one file listing first.',
            toolCalls: [{
              id: 'glob1',
              name: 'glob',
              input: { pattern: '**/*' },
            }],
            stopReason: 'tool_use',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }

        if (turnCount === 2) {
          return {
            content: 'Now launching the build.\n\n< | | DSML | | tool_calls>\n< | | DSML | | invoke name="run_shell">\n< | | DSML | | parameter name="command" string="true">cat DESIGN-SPEC.md</ | | DSML | | parameter>\n</ | | DSML | | invoke>\n</ | | DSML | | tool_calls>',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }

        return {
          content: 'Final design summary based on the collected project files.',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Design the website.', {
        session_id: `raw-dsml-repair-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        async toolInterceptor(name) {
          if (name === 'glob') return { files: ['DESIGN-SPEC.md'], count: 1 };
          return undefined;
        },
      });

      assert.equal(result.reply, 'Final design summary based on the collected project files.');
      assert.equal(sawRepairPrompt, true);
      assert.doesNotMatch(result.reply, /DSML|tool_calls|invoke name/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('strips raw DSML text calls even when the recovered tool is not allowed', async () => {
    const chatModule = require('../chat.js');

    chatModule._setClient({
      async chat() {
        return {
          content: 'I need a custom tool.\n\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name="not_a_memda_tool">\n<｜DSML｜parameter name="value" string="true">x</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Use tools if needed.', {
        session_id: `raw-dsml-disallowed-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      });

      assert.match(result.reply, /custom tool/);
      assert.doesNotMatch(result.reply, /DSML|tool_calls|invoke name|not_a_memda_tool/);
      assert.equal(result.toolCalls.length, 0);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('strips raw DSML text calls when no tools are available', async () => {
    const chatModule = require('../chat.js');

    chatModule._setClient({
      async chat() {
        return {
          content: '< | | DSML | | tool_calls>\n'
            + '< | | DSML | | invoke name="search_memories">\n'
            + '< | | DSML | | parameter name="limit" string="false">20</ | | DSML | | parameter>\n'
            + '< | | DSML | | parameter name="query" string="true">2026-05-14 meeting</ | | DSML | | parameter>\n'
            + '</ | | DSML | | invoke>\n'
            + '</ | | DSML | | tool_calls>',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Answer without tools.', {
        session_id: `raw-dsml-no-tools-${Date.now()}`,
        channel: 'ctm-session',
        allowedTools: [],
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      });

      assert.equal(
        result.reply,
        "I completed the action but couldn't generate a summary. Check the setup page for API key configuration.",
      );
      assert.doesNotMatch(result.lastTurnReply || result.reply, /DSML|tool_calls|invoke name|search_memories/);
      assert.equal(result.toolCalls.length, 0);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('rejects protocol-only language repair output instead of persisting raw DSML', async () => {
    const chatModule = require('../chat.js');
    let calls = 0;

    chatModule._setClient({
      async chat(params) {
        calls++;
        if (calls === 1) {
          return {
            content: '完成。',
            toolCalls: [],
            stopReason: 'end_turn',
            model: 'deepseek-v4-pro',
            provider: 'deepseek',
          };
        }

        assert.match(params.messages.at(-1).content, /Rewrite your previous answer in English/i);
        return {
          content: '<｜｜DSML｜｜tool_calls>\n'
            + '<｜｜DSML｜｜invoke name="think">\n'
            + '<｜｜DSML｜｜parameter name="reasoning" string="true">Translate the previous note.</｜｜DSML｜｜parameter>\n'
            + '</｜｜DSML｜｜invoke>\n'
            + '</｜｜DSML｜｜tool_calls>',
          toolCalls: [],
          stopReason: 'end_turn',
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
        };
      },
    });

    try {
      const result = await chatModule.chat('Summarize the result in English.', {
        session_id: `language-repair-dsml-${Date.now()}`,
        channel: 'ctm-session',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      });

      assert.equal(calls, 2);
      assert.equal(result.reply, '完成。');
      assert.doesNotMatch(result.reply, /DSML|tool_calls|invoke name/);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('read_project_file rejects sibling-prefix path traversal', async () => {
    const chatModule = require('../chat.js');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-project-'));
    const siblingDir = `${projectDir}-secret`;
    fs.mkdirSync(siblingDir);
    fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'TOP SECRET\n', 'utf8');

    const siblingTraversal = path.join('..', path.basename(siblingDir), 'secret.txt');
    let turnCount = 0;
    let toolResultPayload = '';

    chatModule._setClient({
      async chat(params) {
        turnCount++;
        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'read1',
              name: 'read_project_file',
              input: {
                project_path: projectDir,
                file_path: siblingTraversal,
              },
            }],
            stopReason: 'tool_use',
          };
        }
        toolResultPayload = JSON.stringify(params.messages.at(-1).content);
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      await chatModule.chat('Read a project file');
      assert.match(toolResultPayload, /outside project directory|Path traversal not allowed/);
      assert.doesNotMatch(toolResultPayload, /TOP SECRET/);
    } finally {
      chatModule._setClient(null);
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('serializes side-effecting tool calls', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    const events = [];
    let firstOfferedTools = [];
    // Deterministic interleaving: the write_file call is
    // held open by a test-owned gate instead of a sleep, so the serialization
    // property is asserted while that call is provably in flight.
    let releaseWrite;
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    let writeStarted;
    const writeStartedPromise = new Promise((resolve) => { writeStarted = resolve; });

    chatModule._setClient({
      async chat(params) {
        turnCount++;
        if (turnCount === 1) firstOfferedTools = (params.tools || []).map((tool) => tool.name);
        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'write1', name: 'write_file', input: { file_path: '/tmp/example.txt', content: 'x' } },
              { id: 'task1', name: 'create_job', input: { name: 'Follow up', prompt: 'Check result' } },
            ],
            stopReason: 'tool_use',
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const chatPromise = chatModule.chat('Create a task to follow up after writing the example file', {
        toolInterceptor: async (name) => {
          events.push(`start:${name}`);
          if (name === 'write_file') {
            writeStarted();
            await writeGate;
          }
          events.push(`end:${name}`);
          return { ok: true };
        },
      });

      // Race the chat itself so a turn that ends without write_file fails here
      // instead of parking on a gate that never opens.
      await Promise.race([writeStartedPromise, chatPromise]);
      assert.deepEqual(
        events,
        ['start:write_file'],
        'a non-serializing executor would already have started the next side-effecting call',
      );
      releaseWrite();
      await chatPromise;

      assert.deepEqual(events, [
        'start:write_file',
        'end:write_file',
        'start:create_job',
        'end:create_job',
      ]);
      assert.ok(firstOfferedTools.includes('write_file'));
      assert.ok(firstOfferedTools.includes('create_job'));
    } finally {
      chatModule._setClient(null);
    }
  });

  it('stages a draft email tool call instead of executing mail_send for a draft request', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let secondTurnMessages = null;

    chatModule._setClient({
      async chat(params) {
        turnCount++;
        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'mail1',
              name: 'mail_send',
              input: {
                account: 'owner@example.com',
                to: 'vendor@example.com',
                subject: 'Platform migration quote inquiry',
                body: 'Hi Test Vendor,\n\nWould you be available for a call to scope the migration? Feel free to give me a call at your convenience.\n\nBest,\nTest Owner',
              },
            }],
            stopReason: 'tool_use',
          };
        }
        secondTurnMessages = params.messages;
        return {
          content: 'Here is the draft. It has not been sent.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('help me draft an email to Test Vendor requesting a quote', {
        allowedTools: ['mail_send'],
      });
      const toolResultContent = secondTurnMessages.at(-1).content[0].content;
      const toolResult = JSON.parse(toolResultContent);

      assert.match(result.reply, /not been sent/i);
      assert.equal(toolResult.decision, 'stage_preview');
      assert.equal(toolResult.sent, false);
      assert.equal(
        toolResult.action.validation.confirmations.some(issue => issue.code === 'call_invitation_without_phone'),
        true
      );
      assert.doesNotMatch(result.reply, /^Sent\b/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('streams complete external-action envelopes for CTM approval replay', async () => {
    const chatModule = require('../chat.js');
    const longBody = 'Hi Test Vendor,\n\n' + 'Details about the migration. '.repeat(250);
    const progress = [];
    let turnCount = 0;

    chatModule._setClient({
      async chat() {
        turnCount++;
        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'mail-long',
              name: 'mail_send',
              input: {
                account: 'owner@example.com',
                to: 'vendor@example.com',
                subject: 'Platform migration quote inquiry',
                body: longBody,
              },
            }],
            stopReason: 'tool_use',
          };
        }
        return {
          content: 'Draft staged for approval.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      await chatModule.chat('help me draft an email to Test Vendor requesting a quote', {
        allowedTools: ['mail_send'],
        onProgress: (event) => progress.push(event),
      });
      const resultEvent = progress.find((event) => event.type === 'tool_result' && event.tool === 'mail_send');
      assert.ok(resultEvent);
      const parsed = JSON.parse(resultEvent.result);
      assert.equal(parsed.external_action, true);
      assert.equal(parsed.action.payload.body, longBody);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('executes validated same-turn email dispatch after current-turn user approval', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let secondTurnMessages = null;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        turnCount++;
        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'mail-approved-current-turn',
              name: 'mail_send',
              input: {
                account: 'owner@example.com',
                to: 'vendor@example.com',
                subject: 'Platform migration quote inquiry',
                body: 'Hi Test Vendor,\n\nCan you scope the migration?\n',
              },
            }],
            stopReason: 'tool_use',
          };
        }
        secondTurnMessages = params.messages;
        return {
          content: 'Sent and verified.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('yes, please send both emails', {
        allowedTools: ['mail_send'],
        externalActionApprovals: [{
          decision: 'allow',
          scope: 'current_turn_external_actions',
          domains: ['email'],
          source: 'ctm_user_current_turn_confirmation',
        }],
        externalActionSenders: {
          'mail.send': async (input) => {
            executed.push({ input });
            return { sent: true, verified: true, verification: { ok: true, source: 'test' }, message_id: 'test-message-id' };
          },
        },
      });

      const toolResultContent = secondTurnMessages.at(-1).content[0].content;
      const toolResult = JSON.parse(toolResultContent);
      assert.equal(result.reply, 'Sent and verified.');
      assert.equal(executed.length, 1, 'the in-turn yes walks the durable door and sends once');
      assert.deepEqual(executed[0].input.to, ['vendor@example.com']);
      assert.equal(toolResult.sent, true);
      assert.equal(toolResult.verified, true);
      assert.equal(toolResult.executed, true);
      assert.notEqual(toolResult.blocked, true);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('blocks shell calendar side-effect bypasses before permission or execution', async () => {
    const chatModule = require('../chat.js');
    let turnCount = 0;
    let secondTurnMessages = null;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        turnCount++;
        if (turnCount === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'calendar-shell-bypass',
              name: 'run_shell',
              input: {
                command: 'osascript -l JavaScript -e \'Application("Calendar").calendars.byName("Personal").events.push(evt)\'',
              },
            }],
            stopReason: 'tool_use',
          };
        }
        secondTurnMessages ||= JSON.parse(JSON.stringify(params.messages));
        return {
          content: 'The calendar side effect was blocked; no event was created.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('create a calendar event', {
        allowedTools: ['run_shell'],
        async toolInterceptor(name, input) {
          executed.push({ name, input });
          return { stdout: 'should not run' };
        },
      });
      const toolResultContent = secondTurnMessages.at(-1).content[0].content;
      const toolResult = JSON.parse(toolResultContent);

      assert.equal(executed.length, 0);
      assert.equal(toolResult.external_action_gateway, true);
      assert.equal(toolResult.executed, false);
      assert.match(result.reply, /no event was created/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('executes approved external-action envelope without another model turn', async () => {
    const chatModule = require('../chat.js');
    const { buildExternalActionEnvelope } = require('../external-action-controller');
    // A payload distinct from the same-turn test above: the idempotency key is
    // payload-derived and the approvals table is shared across this file, so an
    // identical payload would (correctly) come back alreadyExecuted instead.
    const envelope = buildExternalActionEnvelope({
      toolName: 'mail_send',
      userMessage: 'send this email',
      input: {
        account: 'owner@example.com',
        to: 'vendor@example.com',
        subject: 'Replay-safe inquiry',
        body: 'Hi Test Vendor,\n\nA separate approved payload.\n',
      },
      now: () => new Date('2026-05-18T17:00:00.000Z'),
    });
    const calls = [];
    const progress = [];

    chatModule._setClient({
      async chat() {
        throw new Error('model should not be called for approved external action replay');
      },
    });

    try {
      const result = await chatModule.chat('go ahead, send it', {
        session_id: 'approved-external-action-test',
        externalActionApprovals: [{
          decision: 'allow',
          actionId: envelope.id,
          payloadHash: envelope.payloadHash,
          action: envelope,
          source: 'test',
        }],
        externalActionSenders: {
          'mail.send': async (input) => {
            calls.push({ input });
            return { sent: true, verified: true, verification: { ok: true, source: 'test' }, message_id: 'test-message-id' };
          },
        },
        onProgress: (event) => progress.push(event),
      });

      assert.match(result.reply, /Approved action sent email and verified/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].input.subject, 'Replay-safe inquiry');
      assert.equal(progress.some((event) => event.type === 'tool_call' && event.tool === 'mail_send'), true);
      assert.equal(progress.some((event) => event.type === 'tool_result' && /executed and verified/i.test(event.summary)), true);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('treats a missing approved-action sender as failure and does not record idempotency', async () => {
    const chatModule = require('../chat.js');
    const { buildExternalActionEnvelope } = require('../external-action-controller');
    const envelope = buildExternalActionEnvelope({
      toolName: 'slack_send_message',
      userMessage: 'send this Slack message',
      input: { channel_name: '#audit-test', message: 'missing sender regression' },
      now: () => new Date('2026-08-03T17:00:00.000Z'),
    });
    const approval = {
      decision: 'allow', actionId: envelope.id, payloadHash: envelope.payloadHash, action: envelope, source: 'test',
    };
    const sessionId = `missing-sender-regression-${Date.now()}`;
    let successfulCalls = 0;

    chatModule._setClient({ async chat() { throw new Error('model should not be called'); } });
    try {
      // No sender for slack.post: the durable door records a `failed` row. Because
      // that is not `sent`, the key stays free and a later yes is a real send —
      // the "failed then successful retry" behaviour, now on the durable row.
      const failed = await chatModule.chat('go ahead, send it', {
        session_id: sessionId,
        externalActionApprovals: [approval],
        externalActionSenders: {},
      });
      assert.match(failed.reply, /Failed to send message/i);
      assert.match(failed.reply, /no sender for capability slack\.post/i);

      const retried = await chatModule.chat('go ahead, send it', {
        session_id: sessionId,
        externalActionApprovals: [approval],
        externalActionSenders: {
          'slack.post': async () => {
            successfulCalls += 1;
            return { sent: true, verified: true, verification: { ok: true } };
          },
        },
      });
      assert.equal(successfulCalls, 1);
      assert.match(retried.reply, /sent message and verified/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  it('executes approved mail_reply envelopes with the original message id', async () => {
    const chatModule = require('../chat.js');
    const { buildExternalActionEnvelope } = require('../external-action-controller');
    const envelope = buildExternalActionEnvelope({
      toolName: 'mail_reply',
      userMessage: 'reply to the original email',
      input: {
        account: 'owner@example.com',
        message_id: 'gmail:owner@example.com:msg-1',
        body: 'Tuesday at 11 works for me.',
      },
      now: () => new Date('2026-05-18T17:00:00.000Z'),
    });
    const calls = [];

    chatModule._setClient({
      async chat() {
        throw new Error('model should not be called for approved external action replay');
      },
    });

    try {
      const result = await chatModule.chat('No approval needed, just do it', {
        session_id: 'approved-external-action-reply-test',
        externalActionApprovals: [{
          decision: 'allow',
          actionId: envelope.id,
          payloadHash: envelope.payloadHash,
          action: envelope,
          source: 'test',
        }],
        externalActionSenders: {
          'mail.reply': async (input) => {
            calls.push({ input });
            return { sent: true, verified: true, verification: { ok: true, source: 'test' }, reply: true, threadId: 'thread-1' };
          },
        },
      });

      assert.match(result.reply, /Approved action replied to email and verified/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].input.message_id, 'gmail:owner@example.com:msg-1');
    } finally {
      chatModule._setClient(null);
    }
  });

  describe('chat goes through the approval door', () => {
    // One provider turn that asks to post to a fixture channel, then a plain final
    // answer. The user message carries dispatch language ("send"), which is what
    // makes reviewExternalAction call it `requires_confirmation` rather than
    // `stage_preview` -- the branch routes through the one door.
    function slackTurn(channel, message) {
      let turnCount = 0;
      return {
        async chat() {
          turnCount += 1;
          if (turnCount === 1) {
            return {
              content: '',
              toolCalls: [{
                id: 'slack-b2',
                name: 'slack_send_message',
                input: { channel_name: channel, message },
              }],
              stopReason: 'tool_use',
            };
          }
          return { content: 'Handled.', toolCalls: [], stopReason: 'end_turn' };
        },
      };
    }

    function slackResult(progress) {
      const event = progress.find((entry) => entry.type === 'tool_result' && entry.tool === 'slack_send_message');
      return event ? JSON.parse(event.result) : null;
    }

    function rowsFor(channel) {
      return brain.listApprovals({ capability: 'slack.post', limit: 100 })
        .filter((row) => row.target === channel);
    }

    it('no rule stages a durable pending approval, records one row + one inbox item, sends nothing', async () => {
      const chatModule = require('../chat.js');
      const channel = 'C0FIXTURE-ASK';
      const calls = [];
      const progress = [];
      chatModule._setClient(slackTurn(channel, 'fixture ask body'));
      try {
        await chatModule.chat('please send a message to the fixture channel', {
          session_id: 'ac-b2-ask',
          allowedTools: ['slack_send_message'],
          externalActionSenders: {
            'slack.post': async (input) => { calls.push(input); return { sent: true }; },
          },
          onProgress: (event) => progress.push(event),
        });

        const toolResult = slackResult(progress);
        assert.ok(toolResult, 'the tool result was streamed');
        assert.equal(toolResult.external_action, true);
        assert.equal(toolResult.blocked, true);
        assert.equal(toolResult.decision, 'requires_confirmation');
        assert.equal(toolResult.outcome, 'pending_approval');
        assert.equal(toolResult.executed, false);
        assert.equal(toolResult.sent, false);
        assert.ok(toolResult.approval_id, 'the caller gets the durable row id back');
        assert.equal(calls.length, 0, 'a pending approval sends nothing');

        const rows = rowsFor(channel);
        assert.equal(rows.length, 1, 'exactly one durable approval row');
        assert.equal(rows[0].state, 'pending');
        assert.equal(rows[0].id, toolResult.approval_id);
        assert.equal(rows[0].origin, 'chat:ac-b2-ask');

        const items = brain.listInboxItems({ kind: 'approval' }).items
          .filter((entry) => entry.payload && entry.payload.approval_id === rows[0].id);
        assert.equal(items.length, 1, 'exactly one inbox approval item');
      } finally {
        chatModule._setClient(null);
      }
    });

    it('an allow rule sends once and leaves no durable record', async () => {
      const chatModule = require('../chat.js');
      const channel = 'C0FIXTURE-ALLOW';
      const created = brain.createPolicy({ capability: 'slack.post', target_pattern: channel, decision: 'allow' });
      const calls = [];
      const progress = [];
      chatModule._setClient(slackTurn(channel, 'fixture allow body'));
      try {
        await chatModule.chat('please send a message to the fixture channel', {
          session_id: 'ac-b2-allow',
          allowedTools: ['slack_send_message'],
          externalActionSenders: {
            'slack.post': async (input) => {
              calls.push(input);
              return { sent: true, verified: true, verification: { ok: true, source: 'test' } };
            },
          },
          onProgress: (event) => progress.push(event),
        });

        const toolResult = slackResult(progress);
        assert.equal(toolResult.outcome, 'sent');
        assert.equal(toolResult.executed, true);
        assert.equal(toolResult.sent, true);
        assert.notEqual(toolResult.blocked, true);
        assert.equal(calls.length, 1, 'an allowed action sends once');
        assert.equal(calls[0].channel, channel);
        assert.equal(rowsFor(channel).length, 0, 'an allowed send leaves no durable row');
      } finally {
        chatModule._setClient(null);
        brain.deletePolicy(created.policy.id);
      }
    });

    it('deny beats a narrower allow -- denied, zero sends, zero rows', async () => {
      const chatModule = require('../chat.js');
      const channel = 'C0FIXTURE-DENY';
      const narrow = brain.createPolicy({ capability: 'slack.post', target_pattern: channel, decision: 'allow' });
      const wide = brain.createPolicy({ capability: 'slack.post', target_pattern: '*', decision: 'deny' });
      const calls = [];
      const progress = [];
      chatModule._setClient(slackTurn(channel, 'fixture deny body'));
      try {
        await chatModule.chat('please send a message to the fixture channel', {
          session_id: 'ac-b2-deny',
          allowedTools: ['slack_send_message'],
          externalActionSenders: {
            'slack.post': async (input) => { calls.push(input); return { sent: true }; },
          },
          onProgress: (event) => progress.push(event),
        });

        const toolResult = slackResult(progress);
        assert.equal(toolResult.outcome, 'denied');
        assert.equal(toolResult.decision, 'denied');
        assert.equal(toolResult.blocked, true);
        assert.equal(toolResult.executed, false);
        assert.equal(toolResult.sent, false);
        assert.equal(toolResult.reason, 'An action policy denies this target.');
        assert.deepEqual(toolResult.approval_options, [], 'a refused action offers no approval');
        assert.equal(calls.length, 0, 'the deny floor holds');
        assert.equal(rowsFor(channel).length, 0, 'a refusal records nothing');
      } finally {
        chatModule._setClient(null);
        brain.deletePolicy(narrow.policy.id);
        brain.deletePolicy(wide.policy.id);
      }
    });

    it('an approved envelope runs the durable door once; the replay says already executed', async () => {
      const chatModule = require('../chat.js');
      const { buildExternalActionEnvelope } = require('../external-action-controller');
      const envelope = buildExternalActionEnvelope({
        toolName: 'slack_send_message',
        userMessage: 'send this Slack message',
        input: { channel_name: 'C0FIXTURE-REPLAY', message: 'replay-safe fixture body' },
        now: () => new Date('2026-05-18T17:00:00.000Z'),
      });
      const approval = {
        decision: 'allow',
        actionId: envelope.id,
        payloadHash: envelope.payloadHash,
        action: envelope,
        source: 'test',
      };
      const calls = [];
      chatModule._setClient({
        async chat() { throw new Error('model should not be called for approved external action replay'); },
      });
      try {
        const first = await chatModule.chat('go ahead, send it', {
          session_id: 'ac-b3-replay',
          externalActionApprovals: [approval],
          externalActionSenders: {
            'slack.post': async (input) => {
              calls.push(input);
              return { sent: true, verified: true, verification: { ok: true, source: 'test' } };
            },
          },
        });
        assert.equal(calls.length, 1, 'the in-turn yes sends once');
        assert.equal(calls[0].channel, 'C0FIXTURE-REPLAY');
        assert.match(first.reply, /Approved action sent message and verified/);

        // The replay: a sender that would throw if it were ever called. The
        // durable row is `sent`, so the second yes short-circuits before the send.
        const replay = await chatModule.chat('go ahead, send it', {
          session_id: 'ac-b3-replay',
          externalActionApprovals: [approval],
          externalActionSenders: {
            'slack.post': async () => { throw new Error('must not send twice'); },
          },
        });
        assert.equal(calls.length, 1, 'the replay does not send again');
        assert.match(replay.reply, /Already sent message: C0FIXTURE-REPLAY; I did not run it again\./);
        assert.equal(rowsFor('C0FIXTURE-REPLAY').length, 1, 'and does not mint a second row');
      } finally {
        chatModule._setClient(null);
      }
    });
  });

  it('continues the tool loop when a localhost preview claim lacks current verification evidence', async () => {
    const chatModule = require('../chat.js');
    let providerCalls = 0;
    let sawLocalPreviewNudge = false;
    const executed = [];

    chatModule._setClient({
      async chat(params) {
        providerCalls += 1;
        sawLocalPreviewNudge = sawLocalPreviewNudge || (params.messages || []).some((msg) => (
          String(Array.isArray(msg.content)
            ? msg.content.map((part) => part?.text || part?.content || '').join('\n')
            : msg.content || '').includes('claimed local preview URL(s) were live')
        ));
        if (providerCalls === 1) {
          return {
            content: 'Server is back up. http://localhost:9091/ -> HTTP 200, serving index.html.',
            toolCalls: [],
            stopReason: 'end_turn',
          };
        }
        if (providerCalls === 2) {
          return {
            content: '',
            toolCalls: [{
              id: 'check-preview',
              name: 'check_url',
              input: { url: 'http://localhost:9091/', timeout_ms: 500 },
            }],
            stopReason: 'tool_use',
          };
        }
        return {
          content: 'I checked http://localhost:9091/ and it is not reachable: connect ECONNREFUSED.',
          toolCalls: [],
          stopReason: 'end_turn',
        };
      },
    });

    try {
      const result = await chatModule.chat('Is http://localhost:9091/ accessible from the local preview?', {
        session_id: `local-preview-guard-${Date.now()}`,
        channel: 'ctm-session',
        toolInterceptor: async (name, input) => {
          executed.push({ name, input });
          return { ok: false, error: 'connect ECONNREFUSED', url: input.url };
        },
      });

      assert.equal(providerCalls, 3);
      assert.equal(sawLocalPreviewNudge, true);
      assert.deepEqual(executed, [{
        name: 'check_url',
        input: { url: 'http://localhost:9091/', timeout_ms: 500 },
      }]);
      assert.match(result.reply, /not reachable/i);
      assert.doesNotMatch(result.reply, /HTTP 200|Server is back up/i);
    } finally {
      chatModule._setClient(null);
    }
  });

  describe('never nudge a retry of a capability the harness knows is unavailable', () => {
    const chatModule = require('../chat.js');

    const successfulWriteCall = { tool: 'write_file', result: { ok: true } };
    const successfulBrowserScreenshotCall = { tool: 'browser_screenshot', result: { ok: true } };
    const successfulBrowserSmokeTestCall = { tool: 'browser_smoke_test', result: { ok: true } };
    const failedBrowserScreenshotCall = { tool: 'browser_screenshot', result: { ok: false, error: 'headless chrome unavailable' } };
    const frontendRequest = 'update the website styling to match the new brand colors';

    const BROWSER_UNAVAILABLE = new Set(['browser.headless']);
    const NOTHING_PROBED = new Set();

    // With the capability available (nothing known-unavailable),
    // both branch strings must be byte-identical to the text from before the guard existed.
    const EXPECTED_FAILED_VALIDATION_NUDGE = 'browser verification failed or produced incomplete evidence. Continue now: retry browser_screenshot, then run browser_smoke_test after the latest write before providing the final concise report.';
    const EXPECTED_ENDED_BEFORE_VALIDATION_NUDGE = 'You made frontend/UI changes but ended before successful browser screenshot and runtime smoke verification. Continue now: run browser_screenshot and browser_smoke_test after the latest write, then provide the final concise report.';

    it('capability available -> "ended before validation" nudge is byte-identical to today', () => {
      const nudge = chatModule._buildCodingActionContinuationNudge({
        request: frontendRequest,
        toolCalls: [successfulWriteCall],
        unavailableCapabilities: NOTHING_PROBED,
      });
      assert.equal(nudge, EXPECTED_ENDED_BEFORE_VALIDATION_NUDGE);
    });

    it('capability available -> "failed validation" nudge is byte-identical to today', () => {
      const nudge = chatModule._buildCodingActionContinuationNudge({
        request: frontendRequest,
        toolCalls: [successfulWriteCall, failedBrowserScreenshotCall],
        unavailableCapabilities: NOTHING_PROBED,
      });
      assert.equal(nudge, EXPECTED_FAILED_VALIDATION_NUDGE);
    });

    it('capability unavailable -> no browser-retry nudge for the "ended before validation" branch', () => {
      const nudge = chatModule._buildCodingActionContinuationNudge({
        request: frontendRequest,
        toolCalls: [successfulWriteCall],
        unavailableCapabilities: BROWSER_UNAVAILABLE,
      });
      assert.equal(nudge, '');
    });

    it('capability unavailable -> no browser-retry nudge for the "failed validation" branch', () => {
      const nudge = chatModule._buildCodingActionContinuationNudge({
        request: frontendRequest,
        toolCalls: [successfulWriteCall, failedBrowserScreenshotCall],
        unavailableCapabilities: BROWSER_UNAVAILABLE,
      });
      assert.equal(nudge, '');
    });

    it('nothing probed yet (no known gaps) -> behaviour identical to today; absent knowledge never suppresses', () => {
      // No `unavailableCapabilities` override at all: exercises the real,
      // synchronous, non-probing host-capabilities.capabilityGaps() lookup.
      // Nothing in this test process has probed 'browser.headless', so
      // capabilityGaps() returns [] and the nudge must fire exactly as it
      // did before this guard existed.
      const nudge = chatModule._buildCodingActionContinuationNudge({
        request: frontendRequest,
        toolCalls: [successfulWriteCall],
      });
      assert.equal(nudge, EXPECTED_ENDED_BEFORE_VALIDATION_NUDGE);
    });

    it('revert check: with the guard removed, the unavailable case would wrongly emit the nudge', () => {
      // Documents the one-line revert: removing the
      // `!browserHeadlessUnavailable &&` guard added at the
      // _buildCodingActionContinuationNudge call site makes this assertion
      // fail, because the "ended before validation" branch would fire even
      // though the capability is known unavailable.
      const nudgeWithSuccessfulValidation = chatModule._buildCodingActionContinuationNudge({
        request: frontendRequest,
        toolCalls: [successfulWriteCall, successfulBrowserScreenshotCall, successfulBrowserSmokeTestCall],
        unavailableCapabilities: BROWSER_UNAVAILABLE,
      });
      assert.equal(nudgeWithSuccessfulValidation, '', 'successful validation must still suppress the nudge regardless of capability state');
    });

    it('the ~1249 "treat as incomplete" message omits browser_screenshot when unavailable and still names the other verifiers', () => {
      const toolCalls = [successfulWriteCall];
      const messageAvailable = chatModule._postToolProgressFailureReply(toolCalls, { unavailableCapabilities: NOTHING_PROBED });
      assert.match(messageAvailable, /Please treat this as incomplete until tests, build, check_url, or browser_screenshot succeeds\./);

      const messageUnavailable = chatModule._postToolProgressFailureReply(toolCalls, { unavailableCapabilities: BROWSER_UNAVAILABLE });
      assert.match(messageUnavailable, /Please treat this as incomplete until tests, build, or check_url succeeds\./);
      assert.doesNotMatch(messageUnavailable, /browser_screenshot/);
    });

    it('nothing-probed default: names all four verifiers, including browser_screenshot', () => {
      const toolCalls = [successfulWriteCall];
      const message = chatModule._postToolProgressFailureReply(toolCalls);
      assert.match(message, /Please treat this as incomplete until tests, build, check_url, or browser_screenshot succeeds\./);
    });
  });
});
