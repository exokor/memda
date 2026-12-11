'use strict';
// "the phone can send to a DeepSeek
// Harness (dsh) session".
//
// The phone path is lib/remote-relay-protocol.js `session.send_message` ->
// lib/api/remote-sessions.js `handleRemoteApi`'s `sendSessionMessage` handler. That door refused a
// LIVE ACP session with `session_not_live`, because its only liveness predicate was
// `_deps._isLiveTerminalSession`, which requires a `ptyProcess` a dsh session never has (`session
// ._acpProcess` instead). This door admits it and hands the prompt to the SAME lane the desktop drives
// (`dshPromptLane.wrapDeliver` -> `deliverAcp`), injected as `deliverAcpSubmission`.
//
// These tests lift the REAL handler out of the shipped module source and run it in a vm with the
// module's own `_deps` seam, so what is asserted is the bytes that ship, not a reimplementation.
//
// Coverage: admission, the deliverer's exact args, no terminal call, the deliverer's own
// result, PTY unchanged, non-live ACP unchanged, and emitHumanSubmit once per accepted phone
// message.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { maskStringsAndComments } = require('./helpers/source-slice');
const { isAcpSession } = require('../lib/session-transport');

const ROOT = path.join(__dirname, '..');
const MODULE_SOURCE = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'remote-sessions.js')));
const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const LANE_SOURCE = fs.readFileSync(path.join(ROOT, 'lib', 'acp', 'dsh-prompt-lane.js'), 'utf8');

// Every object below is built inside the vm sandbox, so its prototype is the sandbox realm's — a
// strict deepEqual would fail on the prototype alone. Compare the data, not the realm.
function plain(value) {
  return JSON.parse(JSON.stringify(value === undefined ? null : value));
}

// The handler is an object-property arrow (`sendSessionMessage: async (...) => {...}`), a shape
// tests/helpers/source-slice.js cannot address (its `arrow` kind needs `const name =`), so slice it
// here: balanced-paren walk to the parameter list's close, then a balanced-brace walk for the body.
function sliceHandler(source, name) {
  const masked = maskStringsAndComments(source);
  const at = masked.indexOf(`${name}: async (`);
  assert.ok(at >= 0, `${name} must still be an object-property async arrow`);
  let depth = 0;
  let index = masked.indexOf('(', at);
  for (; index < masked.length; index += 1) {
    if (masked[index] === '(') depth += 1;
    else if (masked[index] === ')') { depth -= 1; if (depth === 0) break; }
  }
  const bodyOpen = masked.indexOf('{', index);
  assert.ok(bodyOpen > index, `${name} must have a block body`);
  depth = 0;
  for (index = bodyOpen; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return source.slice(at, index + 1);
}

// A live dsh session: the ACP transport, a live child token, and NO ptyProcess — the exact shape
// that used to be refused.
function liveAcpSession(extra = {}) {
  return {
    id: 'sess-acp',
    type: 'dsh',
    transport: 'acp',
    agentType: 'dsh',
    status: 'running',
    _acpProcess: Object.freeze({ acpSessionId: 'acp-1' }),
    agentCapabilities: { input: { send: true, attachments: true } },
    ...extra,
  };
}

function ptySession(extra = {}) {
  return { id: 'sess-pty', type: 'claude', status: 'running', ptyProcess: { pid: 4242 }, ...extra };
}

function loadSendSessionMessage({ sessions, deps = {} }) {
  const calls = { deliverAcp: [], terminal: [], humanSubmit: [], records: [], diagnostics: [], provenance: [] };
  const context = {
    req: { ctmAuth: { deviceId: 'device-phone' } },
    isAcpSession,
    // The accepted-send path records phone-forward provenance (observation only, never awaited).
    _recordPhoneForwardProvenance: ({ sessionId }) => { calls.provenance.push(sessionId); },
    _sendRemoteTerminalSubmission: (req, sessionId, text, options) => {
      calls.terminal.push({ sessionId, text, options });
      return { ok: true, delivered: true, submission_id: options.messageId, submission_status: 'received' };
    },
    _deps: {
      sessions,
      isAcpSession,
      _isLiveTerminalSession: (session) => Boolean(session && session.ptyProcess
        && session.status !== 'exited' && session.status !== 'closed'),
      _createRemoteSubmissionRecord: async (sessionId, text, options) => {
        calls.records.push({ sessionId, text, options });
        return { message_id: options.messageId };
      },
      emitHumanSubmit: (sessionId) => { calls.humanSubmit.push(sessionId); },
      deliverAcpSubmission: async (args) => {
        calls.deliverAcp.push(args);
        return { ok: true, status: 'sent', signal: 'durable_row', source: args.source };
      },
      ...deps,
    },
  };
  vm.createContext(context);
  // `sendSessionMessage: async (...) => {...}` is a label + expression statement on its own, so take
  // the arrow itself (the slice starts at the property name) and bind it to the sandbox's `send`.
  const sliced = sliceHandler(MODULE_SOURCE, 'sendSessionMessage');
  const arrow = sliced.slice(sliced.indexOf('async'));
  vm.runInContext(`this.send = ${arrow};`, context);
  return { send: context.send, calls };
}

test('a live ACP session is delivered once through the injected dsh deliverer', async () => {
  const sessions = new Map([['sess-acp', liveAcpSession()]]);
  const { send, calls } = loadSendSessionMessage({ sessions });
  const attachments = [{ kind: 'image', filename: 'shot.png', mimeType: 'image/png' }];

  const result = await send('sess-acp', 'hello harness', { attachments }, { id: 'msg-1', device_id: 'device-phone', type: 'session.send_message' });

  assert.equal(calls.deliverAcp.length, 1, 'the dsh lane is called exactly once');
  assert.deepEqual(plain(calls.deliverAcp[0]), {
    sessionId: 'sess-acp',
    text: 'hello harness',
    parentReceiptId: 'msg-1', // the phone's own message id is the submission/receipt id
    source: 'mobile',
    attachments, // the phone's uploaded images ride the submission's attachments
  });
  assert.equal(calls.terminal.length, 0, '_sendRemoteTerminalSubmission is NOT called for an ACP session');
  assert.deepEqual(plain(result), { ok: true, status: 'sent', signal: 'durable_row', source: 'mobile' }, 'the result is the deliverer’s result');
  assert.equal(calls.records.length, 1, 'the receipt row exists before the lane writes a status to it');
  assert.deepEqual(plain(calls.records[0]), {
    sessionId: 'sess-acp',
    text: 'hello harness',
    options: { messageId: 'msg-1', deviceId: 'device-phone', messageType: 'session.send_message', source: 'mobile' },
  });
});

test('the deliverer’s result object is returned as-is (identity, not a rebuild)', async () => {
  const sessions = new Map([['sess-acp', liveAcpSession()]]);
  const own = { ok: false, status: 'failed', code: 'dsh_turn_in_flight', error: 'dsh_turn_in_flight', retryable: true, message: 'busy' };
  const { send } = loadSendSessionMessage({ sessions, deps: { deliverAcpSubmission: async () => own } });
  const result = await send('sess-acp', 'again', {}, { id: 'msg-2' });
  assert.equal(result, own, 'the lane’s own refusal verdict reaches the phone unchanged');
});

test('emitHumanSubmit fires once per accepted phone message on the ACP path, never on a refused one', async () => {
  const sessions = new Map([['sess-acp', liveAcpSession()]]);
  const accepted = loadSendSessionMessage({ sessions });
  await accepted.send('sess-acp', 'one', {}, { id: 'msg-a' });
  assert.deepEqual(accepted.calls.humanSubmit, ['sess-acp'], 'exactly one emitHumanSubmit for one accepted phone message');

  const refused = loadSendSessionMessage({ sessions, deps: { deliverAcpSubmission: async () => ({ ok: false, status: 'failed', code: 'dsh_not_running' }) } });
  await refused.send('sess-acp', 'two', {}, { id: 'msg-b' });
  assert.deepEqual(refused.calls.humanSubmit, [], 'a refused turn is not a human submit');
});

test('a PTY session still goes through _sendRemoteTerminalSubmission, byte-identically', async () => {
  const sessions = new Map([['sess-pty', ptySession()]]);
  const { send, calls } = loadSendSessionMessage({ sessions });
  const attachments = [{ kind: 'image', filename: 'shot.png' }];

  const result = await send('sess-pty', 'hello terminal', { attachments }, { id: 'msg-pty', device_id: 'device-phone', type: 'session.send_message' });

  assert.equal(calls.deliverAcp.length, 0, 'the dsh lane is never reached for a PTY session');
  assert.equal(calls.terminal.length, 1);
  assert.equal(calls.terminal[0].sessionId, 'sess-pty');
  assert.equal(calls.terminal[0].text, 'hello terminal');
  assert.deepEqual(plain(calls.terminal[0].options), {
    message: { id: 'msg-pty', device_id: 'device-phone', type: 'session.send_message' },
    messageId: 'msg-pty',
    deviceId: 'device-phone',
    messageType: 'session.send_message',
    body: { attachments },
  }, 'the PTY call is the original shape: the whole body, not a narrowed one');
  assert.deepEqual(plain(result), { ok: true, delivered: true, submission_id: 'msg-pty', submission_status: 'received' });
  assert.deepEqual(calls.humanSubmit, ['sess-pty']);
});

test('a non-live ACP session keeps today’s session_not_live answer', async () => {
  const exited = liveAcpSession({ id: 'sess-exited', _acpProcess: null, _exited: true, _lifecycleState: 'exited' });
  const sessions = new Map([['sess-exited', exited]]);
  const { send, calls } = loadSendSessionMessage({ sessions });
  const result = await send('sess-exited', 'anyone home?', {}, { id: 'msg-3' });
  assert.deepEqual(plain(result), { ok: false, error: 'session_not_live', message: 'This session is not accepting terminal input.' });
  assert.equal(calls.deliverAcp.length, 0, 'nothing is handed to the lane');
  assert.equal(calls.terminal.length, 0, 'and nothing to the terminal path either');
});

test('a deferred ACP placeholder keeps the activate-required answer', async () => {
  const deferred = { id: 'sess-asleep', type: 'dsh', transport: 'acp', status: 'parked', _restoreDeferred: true };
  const sessions = new Map([['sess-asleep', deferred]]);
  const { send, calls } = loadSendSessionMessage({ sessions });
  const result = await send('sess-asleep', 'wake up', {}, { id: 'msg-4' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'session_not_live');
  assert.equal(result.restore_deferred, true);
  assert.equal(result.activate_required, true);
  assert.equal(calls.deliverAcp.length, 0);
});

test('an unknown session and an empty message are refused before any lane work', async () => {
  const sessions = new Map([['sess-acp', liveAcpSession()]]);
  const { send, calls } = loadSendSessionMessage({ sessions });
  assert.deepEqual(plain(await send('nope', 'hi', {}, { id: 'x' })), { ok: false, error: 'session_not_found' });
  assert.deepEqual(plain(await send('sess-acp', '   ', {}, { id: 'x' })), { ok: false, error: 'message_required' });
  assert.equal(calls.deliverAcp.length, 0);
  assert.equal(calls.records.length, 0);
});

test('wiring: server.js injects the dsh lane deliverer and the isAcpSession predicate', () => {
  assert.match(SERVER_SOURCE, /deliverAcpSubmission: \(args\) => \{ const live = sessions\.get\(args\.sessionId\); return live \? dshPromptLane\.deliverAcp\(live, args\) : \{ ok: false, error: 'session_not_found' \}; \}/,
    'the injected deliverer is the module’s own dsh prompt lane, reached by sessionId');
  assert.match(SERVER_SOURCE, /, isAcpSession, deliverAcpSubmission:/,
    'isAcpSession (lib/session-transport.js) is injected as the ACP predicate');
  assert.match(MODULE_SOURCE, /if \(_deps\.isAcpSession\(session\) && session\._acpProcess && session\.status !== 'exited' && session\.status !== 'closed'\) \{/,
    'the door admits only a LIVE ACP child');
});

test('wiring: the lane writes its statuses through _storeRemoteSubmissionStatus under the same receipt id', () => {
  // The ACP branch creates the relay row under the phone’s message id and passes it as the receipt
  // id, and the lane’s storeStatus is _storeRemoteSubmissionStatus — so the phone’s
  // received/durable/failed updates land on its own row with no extra wiring.
  assert.match(SERVER_SOURCE, /storeStatus: \(sessionId, messageId, status, details\) => _storeRemoteSubmissionStatus\(sessionId, messageId, status, details\)/,
    'dshPromptLane.storeStatus is the remote submission status writer');
  assert.match(LANE_SOURCE, /const receiptId = String\(args\.submissionId \|\| args\.parentReceiptId \|\| ''\)/,
    'the lane’s receipt id is the submission id CTM hands it');
  assert.match(LANE_SOURCE, /function emitStatus\(sessionId, messageId, status, details\) \{\n    if \(!messageId\) return;/,
    'the lane emits no status without a receipt id (so the phone id must be passed, and it is)');
});
