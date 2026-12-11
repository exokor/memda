'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const originalDataDir = process.env.MEMDA_DATA_DIR;
const originalSessionDir = process.env.MEMDA_SESSION_DIR;
const originalEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const originalSandboxFirst = process.env.MEMDA_UNLISTED_SANDBOX_FIRST;
const originalFetch = global.fetch;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-grant-live-'));
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_SESSION_DIR = path.join(dataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.env.MEMDA_UNLISTED_SANDBOX_FIRST = '0';
// Keep the integration hermetic: the chat stack normally consults the live CTM
// approval kernel, but this test specifically exercises a manual approval and
// must not inherit whatever decision the developer's primary CTM makes.
global.fetch = async (url) => {
  if (String(url).includes('/api/permissions/check')) {
    return {
      ok: true,
      json: async () => ({ decision: 'ask', source: 'test-explicit-rule', class: 'destructive_ask' }),
    };
  }
  if (String(url).includes('/api/permissions/memda-register')) {
    return { ok: true, json: async () => ({ rowId: 1 }) };
  }
  if (String(url).includes('/api/permissions/memda-record')) {
    return { ok: true, json: async () => ({ ok: true }) };
  }
  throw new Error(`Unexpected network request in hermetic chat permission test: ${url}`);
};

const brain = require('../brain');
const chatModule = require('../chat');
const { PermissionService, clearPendingPermissions } = require('../coding/permission-service');
const { expectedPermissionIntent } = require('@memda/shared/permission-intent');
const { waitFor } = require('../../../tools/wait-for');

function allowOnce(service, request) {
  if (request.schemaVersion !== 2) return service.reply({ requestId: request.id, reply: 'allow_once' });
  return service.reply({
    requestId: request.id,
    schemaVersion: 2,
    resolutionId: `resolution-${request.id}`,
    expected: expectedPermissionIntent(request.intent),
    decision: 'allow',
    mode: 'once',
  });
}

test.after(() => {
  chatModule._setClient(null);
  clearPendingPermissions();
  try { brain.closeDb(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = originalDataDir;
  if (originalSessionDir === undefined) delete process.env.MEMDA_SESSION_DIR;
  else process.env.MEMDA_SESSION_DIR = originalSessionDir;
  if (originalEmbeddedBrain === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = originalEmbeddedBrain;
  if (originalSandboxFirst === undefined) delete process.env.MEMDA_UNLISTED_SANDBOX_FIRST;
  else process.env.MEMDA_UNLISTED_SANDBOX_FIRST = originalSandboxFirst;
  global.fetch = originalFetch;
});

test('real chat stack executes the exact command after user approval', async () => {
  const dbDir = fs.mkdtempSync(path.join(dataDir, 'db-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-grant-project-'));
  const target = path.join(cwd, 'approved-delete.txt');
  fs.writeFileSync(target, 'delete after approval\n');
  brain.initDb(path.join(dbDir, 'brain.db'));
  brain.setOwner('name', 'Test User');

  let calls = 0;
  const requests = [];
  chatModule._setClient({
    type: 'deepseek',
    async chat(request) {
      requests.push(request);
      calls += 1;
      if (calls === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'approved-delete', name: 'run_shell', input: { command: `rm -f ${JSON.stringify(target)}`, cwd } }],
          stopReason: 'tool_use',
          usage: { input: 20, output: 1 },
          model: 'deepseek-test',
          provider: 'deepseek',
        };
      }
      return {
        content: 'approved command completed',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 25, output: 2 },
        model: 'deepseek-test',
        provider: 'deepseek',
      };
    },
  });

  const sessionId = 'chat-grant-live';
  const resultPromise = chatModule.chat('delete the temporary fixture', {
    session_id: sessionId,
    channel: 'ctm',
    clientMessageId: 'chat-grant-live-user',
    cwd,
    provider: 'deepseek',
    model: 'deepseek-test',
    disableProviderFallback: true,
  });

  try {
    const permissions = new PermissionService();
    const pending = await waitFor(() => permissions.list({ sessionId })[0], {
      label: 'destructive command parks for approval',
    });
    assert.ok(pending, 'destructive command should park for approval');
    const resolution = allowOnce(permissions, pending);
    assert.equal(resolution?.ok ?? resolution, true);

    const result = await resultPromise;
    assert.equal(result.reply, 'approved command completed');
    assert.equal(fs.existsSync(target), false, `approved command should execute through the real registry: ${JSON.stringify(
      requests.at(-1)?.messages?.slice(-2),
    )}`);
    assert.ok(requests.length >= 2, 'provider should receive the tool result before finalizing');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
