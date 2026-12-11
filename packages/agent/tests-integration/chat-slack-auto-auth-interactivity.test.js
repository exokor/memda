'use strict';

// chat.js's slack_search/slack_read_channel/
// slack_send_message auto-auth path used to open a browser (slackMcp.authenticate())
// unconditionally whenever Slack wasn't authenticated -- with no interactivity check.
// A headless run has no human to complete that browser consent, so it would just
// stall. This proves: (a) the interactive path (channel:'ctm', not headless) still
// calls authenticate() exactly as before; (b) a non-interactive/headless
// context returns an instructive is_error immediately, WITHOUT ever opening a browser.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const previousMemdaDataDir = process.env.MEMDA_DATA_DIR;
const previousMemdaSessionDir = process.env.MEMDA_SESSION_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-slack-auto-auth-'));
process.env.MEMDA_DATA_DIR = testDataDir;
process.env.MEMDA_SESSION_DIR = path.join(testDataDir, 'sessions');
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
process.on('exit', () => {
  try { fs.rmSync(testDataDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup on exit */ }
});

const brain = require('../brain.js');
const chatModule = require('../chat.js');
const slackMcp = require('../tools/slack-mcp');

let dbDir;
let origIsAuthenticated;
let origAuthenticate;
let origCallSlackMcp;

async function captureFirstRequestTools(message, opts = {}) {
  let offeredTools = [];
  let captured = false;
  chatModule._setClient({
    type: 'mock',
    async chat(params) {
      if (!captured) {
        captured = true;
        offeredTools = (params.tools || []).map((tool) => tool.name);
      }
      return { content: 'done', toolCalls: [], stopReason: 'end_turn', model: 'mock', provider: 'mock' };
    },
  });
  try {
    await chatModule.chat(message, {
      session_id: `slack-offer-${Date.now()}`,
      channel: 'memda',
      provider: 'mock',
      model: 'mock',
      disableProviderFallback: true,
      ...opts,
    });
  } finally {
    chatModule._setClient(null);
  }
  return offeredTools;
}

describe('chat.js Slack auto-auth respects interactivity', () => {
  before(() => {
    dbDir = fs.mkdtempSync(path.join(testDataDir, 'db-'));
    brain.initDb(path.join(dbDir, 'brain.db'));
    brain.setOwner('name', 'Test User');
    origIsAuthenticated = slackMcp.isAuthenticated;
    origAuthenticate = slackMcp.authenticate;
    origCallSlackMcp = slackMcp.callSlackMcp;
    slackMcp.isAuthenticated = async () => false;
  });

  after(() => {
    slackMcp.isAuthenticated = origIsAuthenticated;
    slackMcp.authenticate = origAuthenticate;
    slackMcp.callSlackMcp = origCallSlackMcp;
    chatModule._setClient(null);
    try { brain.closeDb(); } catch { /* expected: best-effort teardown */ }
    try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
    if (previousMemdaDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = previousMemdaDataDir;
    if (previousMemdaSessionDir === undefined) delete process.env.MEMDA_SESSION_DIR; else process.env.MEMDA_SESSION_DIR = previousMemdaSessionDir;
    if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  });

  it('headless (non-interactive) context: does NOT call authenticate(); returns an instructive is_error', async () => {
    let authCalls = 0;
    slackMcp.authenticate = async () => { authCalls += 1; return { access_token: 'xoxp-' + 'should-not-be-reached' }; };
    slackMcp.callSlackMcp = async () => { throw new Error('must not reach Slack API without auth'); };

    let providerCalls = 0;
    let offeredTools = [];
    chatModule._setClient({
      type: 'mock',
      async chat(params) {
        providerCalls += 1;
        if (providerCalls === 1) offeredTools = (params.tools || []).map((tool) => tool.name);
        if (providerCalls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'slack-search-headless-1', name: 'slack_search', input: { query: 'deploy status' } }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        return { content: 'done', toolCalls: [], stopReason: 'end_turn', model: 'mock', provider: 'mock' };
      },
    });

    const progress = [];
    await chatModule.chat('search slack for deploy status', {
      session_id: `slack-auto-auth-headless-${Date.now()}`,
      channel: 'memda',
      headless: true,
      provider: 'mock',
      model: 'mock',
      disableProviderFallback: true,
      onProgress: (event) => progress.push(event),
    });

    assert.ok(offeredTools.includes('slack_search'), 'an explicitly Slack-tagged direct action must offer Slack search');
    assert.equal(authCalls, 0, 'a headless run must never open a browser for Slack auth');
    const toolResult = progress.find((event) => event.type === 'tool_result' && event.tool === 'slack_search');
    assert.ok(toolResult, 'expected a slack_search tool_result progress event');
    assert.match(toolResult.result || '', /requires interactive authentication/);
    assert.match(toolResult.result || '', /slack_connect/);
  });

  it('interactive (CTM, not headless) context: still calls authenticate() exactly as before', async () => {
    let authCalls = 0;
    slackMcp.authenticate = async () => { authCalls += 1; return { access_token: 'xoxp-interactive' }; };
    slackMcp.callSlackMcp = async () => ({ content: [{ type: 'text', text: 'message_ts: 1782008270.000100' }] });

    let providerCalls = 0;
    let offeredTools = [];
    chatModule._setClient({
      type: 'mock',
      async chat(params) {
        providerCalls += 1;
        if (providerCalls === 1) offeredTools = (params.tools || []).map((tool) => tool.name);
        if (providerCalls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'slack-search-interactive-1', name: 'slack_search', input: { query: 'deploy status' } }],
            stopReason: 'tool_use',
            model: 'mock',
            provider: 'mock',
          };
        }
        return { content: 'done', toolCalls: [], stopReason: 'end_turn', model: 'mock', provider: 'mock' };
      },
    });

    const progress = [];
    await chatModule.chat('search slack for deploy status', {
      session_id: `slack-auto-auth-interactive-${Date.now()}`,
      channel: 'ctm',
      headless: false,
      provider: 'mock',
      model: 'mock',
      disableProviderFallback: true,
      onProgress: (event) => progress.push(event),
    });

    assert.ok(offeredTools.includes('slack_search'), 'an explicitly Slack-tagged direct action must offer Slack search');
    assert.equal(authCalls, 1, 'the interactive path must still trigger auto-auth exactly as before');
    const toolResult = progress.find((event) => event.type === 'tool_result' && event.tool === 'slack_search');
    assert.ok(toolResult, 'expected a slack_search tool_result progress event');
    assert.doesNotMatch(toolResult.result || '', /requires interactive authentication/, 'the interactive path must succeed, not surface an instructive auth error');
  });

  it('offers Slack read tools but not Slack writes or pulls for a Slack-tagged direct action', async () => {
    const offeredTools = await captureFirstRequestTools('search slack for deploy status');
    assert.ok(offeredTools.includes('slack_search'));
    assert.ok(offeredTools.includes('slack_read_channel'));
    assert.equal(offeredTools.includes('slack_send_message'), false);
    assert.equal(offeredTools.includes('pull_slack'), false);
  });
});
