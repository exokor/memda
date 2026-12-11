'use strict';

const { before, beforeEach, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousDataDir = process.env.MEMDA_DATA_DIR;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-finalization-'));
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.env.MEMDA_DATA_DIR = testDir;

const brain = require('../brain');
const chatModule = require('../chat');
const { chatWithFallback } = require('../chat-fallback');
const providerAvailability = require('../llm/provider-availability').default;
const { installCtmPermissionBridgeStub } = require('../tests/helpers/ctm-permission-bridge-stub');

function clearModelRouting() {
  const db = brain.getDb();
  db.prepare('DELETE FROM model_defaults').run();
  db.prepare('DELETE FROM model_registry').run();
  db.prepare('DELETE FROM model_providers').run();
}

function registerFallbackModels() {
  brain.upsertModelProvider({
    id: 'deepseek-finalization-primary',
    name: 'DeepSeek Finalization Primary',
    type: 'deepseek',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelProvider({
    id: 'openai-finalization-fallback',
    name: 'OpenAI Finalization Fallback',
    type: 'openai',
    apiKeyEncrypted: 'test-key',
    enabled: true,
  });
  brain.upsertModelRegistryEntry({
    id: 'deepseek:finalization-primary',
    providerId: 'deepseek-finalization-primary',
    modelId: 'deepseek-v4-pro',
    displayName: 'DeepSeek Finalization Primary',
  });
  brain.upsertModelRegistryEntry({
    id: 'openai:finalization-fallback',
    providerId: 'openai-finalization-fallback',
    modelId: 'gpt-5.4-mini',
    displayName: 'OpenAI Finalization Fallback',
  });
}

// In this hermetic test, mail_send is in ALWAYS_ASK_TOOLS,
// so the first "forced-empty mail finalization" test below always consults the CTM
// permission bridge. See tests/helpers/ctm-permission-bridge-stub.js for the full
// rationale.
let restoreCtmPermissionBridgeStub;

before(() => {
  brain.initDb(path.join(testDir, 'brain.db'));
  brain.setOwner('name', 'Test User');
  restoreCtmPermissionBridgeStub = installCtmPermissionBridgeStub();
});

after(() => {
  restoreCtmPermissionBridgeStub();
});

beforeEach(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  clearModelRouting();
  registerFallbackModels();
});

after(() => {
  chatModule._setClient(null);
  providerAvailability.clear();
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  if (previousDataDir == null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousDataDir;
});

test('forced-empty mail finalization falls back without replaying the gateway', async () => {
  const sessionId = 'finalization-only-mail-fallback';
  const providerCalls = [];
  const gatewayExecutions = [];
  let primaryCalls = 0;

  const result = await chatWithFallback(chatModule.chat, 'yes, send the approved email', {
    session_id: sessionId,
    channel: 'ctm',
    allowedTools: ['mail_send'],
    model_candidates: [
      'deepseek:finalization-primary',
      'openai:finalization-fallback',
    ],
    externalActionApprovals: [{
      decision: 'allow',
      scope: 'current_turn_external_actions',
      domains: ['email'],
      source: 'ctm_user_current_turn_confirmation',
    }],
    externalActionSenders: {
      // The senders map replaces the executor seam — the sender is
      // handed `inputForExternalActionEnvelope(envelope)`, one argument.
      'mail.send': async (input) => {
        gatewayExecutions.push({ input });
        return {
          sent: true,
          verified: true,
          verification: { ok: true, source: 'test' },
          message_id: 'example-message-id',
        };
      },
    },
    providerFactory: (type) => ({
      type,
      async chat(params) {
        providerCalls.push({
          type,
          model: params.model,
          toolNames: (params.tools || []).map((tool) => tool.name),
        });
        if (type === 'openai') {
          assert.deepEqual(params.tools, [], 'fallback provider must receive no executable tools');
          return {
            content: 'Sent and verified from the existing tool evidence.',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { input: 3, output: 2 },
            model: params.model,
            provider: type,
          };
        }

        primaryCalls += 1;
        if (primaryCalls === 1) {
          return {
            content: '',
            toolCalls: [{
              id: 'mail-finalization-fallback',
              name: 'mail_send',
              input: {
                account: 'owner@example.com',
                to: 'recipient@example.com',
                subject: 'Approved test email',
                body: 'This is a test message.',
              },
            }],
            stopReason: 'tool_use',
            usage: { input: 5, output: 1 },
            model: params.model,
            provider: type,
          };
        }
        return {
          content: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { input: 3, output: 0 },
          model: params.model,
          provider: type,
        };
      },
    }),
  });

  assert.equal(result.reply, 'Sent and verified from the existing tool evidence.');
  assert.equal(gatewayExecutions.length, 1);
  assert.deepEqual(gatewayExecutions[0].input.to, ['recipient@example.com']);
  assert.equal(gatewayExecutions[0].input.subject, 'Approved test email');
  assert.equal(providerCalls.filter((call) => call.type === 'openai').length, 1);
  assert.ok(
    providerCalls.filter((call) => call.type === 'openai')
      .every((call) => call.toolNames.length === 0),
    'fallback calls must never expose executable tools'
  );

  const projection = brain.getConversationProjection(sessionId);
  assert.equal(projection.turns.length, 1);
  assert.equal(projection.turns[0].attempts.length, 2);
  assert.deepEqual(
    projection.turns[0].attempts.map((attempt) => attempt.status),
    ['failed', 'completed']
  );
  assert.equal(brain.listChatMessages({ session_id: sessionId })
    .filter((row) => row.role === 'user').length, 1);
  assert.equal(brain.listChatMessages({ session_id: sessionId })
    .filter((row) => row.role === 'assistant').length, 1);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].empty, true);
  assert.equal(result.attempts[1].finalizationOnly, true);
});

test('forced-empty plain reply uses the same no-tools finalization seam', async () => {
  const providerCalls = [];
  const result = await chatWithFallback(chatModule.chat, 'answer this directly', {
    session_id: 'finalization-only-plain-fallback',
    channel: 'ctm',
    allowedTools: [],
    model_candidates: [
      'deepseek:finalization-primary',
      'openai:finalization-fallback',
    ],
    providerFactory: (type) => ({
      type,
      async chat(params) {
        providerCalls.push({
          type,
          toolNames: (params.tools || []).map((tool) => tool.name),
        });
        return type === 'openai'
          ? {
            content: 'Recovered with a finalization-only answer.',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { input: 3, output: 2 },
            model: params.model,
            provider: type,
          }
          : {
            content: '',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { input: 3, output: 0 },
            model: params.model,
            provider: type,
          };
      },
    }),
  });

  assert.equal(result.reply, 'Recovered with a finalization-only answer.');
  assert.deepEqual(providerCalls.map((call) => call.type), ['deepseek', 'openai']);
  assert.deepEqual(providerCalls[1].toolNames, []);
  const projection = brain.getConversationProjection('finalization-only-plain-fallback');
  assert.equal(projection.turns.length, 1);
  assert.deepEqual(
    projection.turns[0].attempts.map((attempt) => attempt.status),
    ['failed', 'completed']
  );
});
