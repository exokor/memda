'use strict';
// The relay branch that carries a phone Memda message.
//
// Before this change the branch accepted only the three DEFAULT-chat aliases
// (`default|memda-default|memda-default-chat`); the phone mounted its own
// singleton chat, so that was the only thread it could reach. The phone now
// mounts the same Chat view as the desktop and can be sitting in ANY Memda
// thread, so the branch generalizes to Memda's thread-id shapes.
//
// server.js is a ~3MB monolith that boots the whole server if `require`d, so —
// like tests-integration/memda-submit-turn-open-bound.test.js — the functions
// are extracted from source and run in a vm sandbox, and the handler's branch
// structure is pinned by source inspection.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// Shard S1 moved handleRemoteApi (and its sendMemdaMessage handler) VERBATIM into
// lib/api/remote-sessions.js, prefixing every server.js binding with `_deps.`; stripping the prefix
// gives back the text the handler inspections below pin.
const handlerSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'remote-sessions.js')))
  .replace(/\b_deps\./g, '');

function extractFunction(src, signature, name) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `could not find ${name} in server.js`);
  const nextFnMatch = /\n(?:async )?function /g;
  nextFnMatch.lastIndex = start + signature.length;
  const next = nextFnMatch.exec(src);
  assert.ok(next, `could not find the end of ${name} in server.js`);
  return src.slice(start, next.index);
}

// A sandbox with just the relay helpers and a recording Memda client.
function createSandbox() {
  const requests = [];
  const upstream = { status: 200, json: { data: { reply: 'pong from memda' } } };
  const sandbox = {
    requests,
    memdaClient: {
      requestJson: async (endpoint, options) => {
        requests.push({ endpoint, options });
        return upstream;
      },
    },
  };
  sandbox.setUpstream = (next) => { Object.assign(upstream, next); };
  // From `_isDefaultMemdaChatSessionId` through `_isMemdaChatThreadId` (the
  // thread-id regex lives between them) plus the send helper.
  const helpers = source.slice(
    source.indexOf('function _isDefaultMemdaChatSessionId(sessionId) {'),
    source.indexOf('async function _sendRemoteMemdaThreadMessage'),
  );
  const send = extractFunction(source, 'async function _sendRemoteMemdaThreadMessage(threadId, text, body = {}) {', '_sendRemoteMemdaThreadMessage');
  vm.createContext(sandbox);
  vm.runInContext(`${helpers}\n${send}`, sandbox);
  return sandbox;
}

// ── The thread-id predicate ─────────────────────────────────────────────────

test('_isMemdaChatThreadId accepts the default aliases and every Memda thread shape', () => {
  const { _isMemdaChatThreadId: isThread } = createSandbox();
  const accepted = [
    'default', 'memda-default', 'memda-default-chat', 'DEFAULT',
    'chat-5e55ee6a-5e55-42c2-837f-4a3a08e2caf7',
    'review-pr-1234',
    'job-nightly-gate',
    'slack-T0123-C0456-1729000000.000100',
    '  chat-spaces  ',
  ];
  for (const id of accepted) assert.equal(isThread(id), true, `${id} must be relayed as a Memda thread`);
});

test('_isMemdaChatThreadId rejects anything that is not a Memda thread id', () => {
  const { _isMemdaChatThreadId: isThread } = createSandbox();
  const rejected = [
    '', null, undefined, '   ',
    'session-other', 'default-chat', 'chat', 'chat-', 'review', 'job',
    'chat-../../etc/passwd', 'memda-default-chat-x', 'Chat-abc/def',
    'chat abc', 'slack-', 'defaults',
  ];
  for (const id of rejected) assert.equal(isThread(id), false, `${JSON.stringify(id)} must NOT be relayed as a Memda thread`);
});

// ── The send itself ─────────────────────────────────────────────────────────

test('_sendRemoteMemdaThreadMessage posts the addressed thread and reports it back', async () => {
  const sandbox = createSandbox();
  const result = await sandbox._sendRemoteMemdaThreadMessage('chat-abc123', 'hello', {});

  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(result.session_id, 'chat-abc123', 'the caller learns which thread the reply belongs to');
  assert.equal(result.reply, 'pong from memda');

  assert.equal(sandbox.requests.length, 1);
  const { endpoint, options } = sandbox.requests[0];
  assert.equal(endpoint, '/api/memda/chat');
  assert.equal(options.method, 'POST');
  assert.equal(options.body.session_id, 'chat-abc123');
  assert.equal(options.body.message, 'hello');
  assert.equal(options.body.channel, 'ctm');
});

test('_sendRemoteMemdaThreadMessage normalizes the default aliases to the one default thread', async () => {
  for (const alias of ['default', 'memda-default', 'memda-default-chat']) {
    const sandbox = createSandbox();
    const result = await sandbox._sendRemoteMemdaThreadMessage(alias, 'hi', {});
    assert.equal(sandbox.requests[0].options.body.session_id, 'default', `${alias} is the default thread`);
    assert.equal(result.session_id, 'default');
  }
});

test('_sendRemoteMemdaThreadMessage forwards attachments and the model pin, and omits what was not sent', async () => {
  const sandbox = createSandbox();
  await sandbox._sendRemoteMemdaThreadMessage('job-1', 'hi', {
    attachments: [{ name: 'a.png' }],
    model_registry_id: 'reg-1',
    model_provider_id: 'prov-1',
  });
  const body = sandbox.requests[0].options.body;
  assert.deepEqual(body.attachments, [{ name: 'a.png' }]);
  assert.equal(body.model, undefined, 'no model named means no pin');
  assert.equal(body.provider, undefined);
  assert.equal(body.model_registry_id, 'reg-1', 'a chip pin is forwarded');
  assert.equal(body.model_provider_id, 'prov-1');
  assert.equal(body.modelPinned, false, 'no explicit model means the thread default, not a pin');
  assert.equal(body.allowProviderFallback, false, 'a caller that did not opt into fallback does not get it');

  const nonexplicit = createSandbox();
  await nonexplicit._sendRemoteMemdaThreadMessage('job-1', 'hi', {});
  assert.equal(nonexplicit.requests[0].options.body.attachments, undefined, 'an empty attachment list is not sent as []');
});

test('_sendRemoteMemdaThreadMessage refuses an empty message without calling Memda', async () => {
  const sandbox = createSandbox();
  const result = await sandbox._sendRemoteMemdaThreadMessage('chat-1', '   ', {});
  // (plain property checks: a vm-context object has a different prototype, so
  // deepEqual against a host literal would compare prototypes too)
  assert.equal(result.ok, false);
  assert.equal(result.error, 'message_required');
  assert.equal(sandbox.requests.length, 0, 'nothing is sent upstream for an empty message');
});

test('_sendRemoteMemdaThreadMessage surfaces an upstream failure with its status', async () => {
  const sandbox = createSandbox();
  sandbox.setUpstream({ status: 503, json: { error: 'memda_unavailable' } });
  const result = await sandbox._sendRemoteMemdaThreadMessage('review-9', 'hi', {});
  assert.equal(result.ok, false);
  assert.equal(result.error, 'memda_unavailable');
  assert.equal(result.status, 503);
});

// ── The handler branch (source inspection) ──────────────────────────────────

function handlerBranch() {
  const handlerStart = handlerSource.indexOf('sendMemdaMessage: async (sessionId, text, body = {}, message = {}) => {');
  assert.ok(handlerStart > 0, 'the sendMemdaMessage relay handler must exist');
  const start = handlerSource.indexOf('if (!session && _isMemdaChatThreadId(sessionId)) {', handlerStart);
  assert.ok(start > 0, 'the generalized branch must exist in the sendMemdaMessage handler');
  const end = handlerSource.indexOf('if (!session) {', start);
  assert.ok(end > start, 'the unknown-id fall-through must still follow the branch');
  return {
    handler: handlerSource.slice(handlerStart, end),
    branch: handlerSource.slice(start, end),
    fallThrough: handlerSource.slice(end, handlerSource.indexOf('if (session.type !==', end)),
  };
}

test('the relay branch is reached only when no CTM session owns the id', () => {
  const { branch } = handlerBranch();
  assert.ok(branch.startsWith('if (!session && _isMemdaChatThreadId(sessionId)) {'),
    'a live CTM session must win over a Memda thread of the same id');
  const branchStart = handlerSource.indexOf('if (!session && _isMemdaChatThreadId(sessionId)) {');
  const settle = handlerSource.indexOf('const session = sessions.get(sessionId);', branchStart - 4000);
  assert.ok(settle > 0 && settle < branchStart, 'the session lookup must happen before the branch');
  const between = handlerSource.slice(settle, branchStart);
  assert.ok(between.includes('const session = sessions.get(sessionId);'), 'the branch reads the CTM session map, not a global');
  assert.ok(!/sessionId\s*===\s*'default'/.test(branch), 'the branch must not special-case the default thread id');
});

test('the relay branch keeps every submission/runtime-input record it had', () => {
  const { handler, branch } = handlerBranch();
  assert.ok(handler.includes('_recordRuntimeInputAcceptedForSession(sessionId, sessions.get(sessionId), runtimeInput)'),
    'the runtime-input accept record still fires');
  assert.ok(branch.includes("runtimeInput,\n                result.ok ? 'delivered' : 'rejected',"),
    'the runtime-input result record still fires');
  assert.ok(branch.includes("result.ok ? 'memda_default_chat_delivered' : (result.error || 'memda_chat_failed')"),
    'the delivery reason code is unchanged');
  assert.ok(branch.includes("_storeRemoteSubmissionStatus(sessionId, message.id, result.ok ? 'durable_user_message_seen' : 'failed'"),
    'the submission status is still recorded');
  assert.ok(branch.includes('submission_id: message.id'), 'the caller still gets the submission id back');
  assert.ok(branch.includes('submission_status: result.ok ? \'durable_user_message_seen\' : \'failed\''));
  assert.ok(branch.includes('_sendRemoteMemdaThreadMessage(sessionId, text, body)'),
    'the branch calls the generalized helper — and only it');
});

test('an id that is neither a CTM session nor a Memda thread still returns session_not_found', () => {
  const { fallThrough } = handlerBranch();
  assert.ok(fallThrough.includes("error: 'session_not_found'"), 'unknown ids keep their existing answer');
  assert.ok(fallThrough.includes("_storeRemoteSubmissionStatus(sessionId, message.id, 'failed', { reason: 'session_not_found'"),
    'the failed submission record for an unknown id is unchanged');
  const sendStart = source.indexOf('async function _sendRemoteMemdaThreadMessage');
  assert.ok(sendStart > 0);
  assert.ok(!source.includes('_sendRemoteDefaultMemdaChatMessage'), 'the old default-only helper is gone');
});
