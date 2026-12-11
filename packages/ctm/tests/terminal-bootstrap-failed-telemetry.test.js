'use strict';

// Today NOTHING
// is recorded on either side when the terminal-bootstrap handshake fails. This pins the server
// (_sendTerminalBootstrapFailed records the six fields, even for an already-closed socket, and
// every reason literal handleTerminalBootstrap can pass it stays inside the known set) and the
// headless worker (an unknown terminal's set-visibility posts visibility-dropped instead of
// vanishing silently).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;

function sliceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `could not find ${name}`);
  // Skip past the parameter list (which may itself contain `{}` default values, e.g.
  // `meta = {}`) before looking for the function body's OPENING brace, or a naive
  // indexOf('{') would stop at the first default-param object literal instead.
  const paramsStart = source.indexOf('(', start);
  let parenDepth = 0;
  let paramsEnd = -1;
  for (let index = paramsStart; index < source.length; index += 1) {
    if (source[index] === '(') parenDepth += 1;
    if (source[index] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { paramsEnd = index; break; }
    }
  }
  assert.ok(paramsEnd >= 0, `could not find end of parameter list for ${name}`);
  const open = source.indexOf('{', paramsEnd);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function loadSendTerminalBootstrapFailed(overrides = {}) {
  const calls = { recorded: [], sent: [] };
  const context = {
    module: { exports: null },
    _replayRestoreWakeVerdict() {},
    recordSessionDiagnostic: (id, event, details) => calls.recorded.push({ id, event, details }),
    _wsSend: (ws, payload, meta) => { calls.sent.push({ ws, payload, meta }); return true; },
    _restoreInProgress: overrides.restoreInProgress === true,
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, '_sendTerminalBootstrapFailed')}\nmodule.exports = _sendTerminalBootstrapFailed;`,
    context,
  );
  return { send: context.module.exports, calls };
}

test('_sendTerminalBootstrapFailed records the six fields BEFORE the readyState check -- a closed socket still records', () => {
  const { send, calls } = loadSendTerminalBootstrapFailed({ restoreInProgress: true });
  const ws = { readyState: 3, clientId: 'abcdefghijklmnop', socketGeneration: 7 };
  const result = send(ws, 'sess-1', 'session-not-found', false, { phase: 'serializing' });

  assert.equal(result, false, 'a closed socket (readyState !== 1) never gets the wire message sent');
  assert.equal(calls.sent.length, 0, 'no wsSend for a closed socket');
  assert.equal(calls.recorded.length, 1, 'the diagnostic is recorded regardless');
  const [rec] = calls.recorded;
  assert.equal(rec.id, 'sess-1');
  assert.equal(rec.event, 'terminal-bootstrap-failed');
  // `details` is a plain-object literal built INSIDE the vm-sliced function, so it carries that
  // sandbox realm's Object.prototype -- spread it into a fresh outer-realm object before
  // deepEqual, or a structurally-identical value still fails as "not reference-equal".
  assert.deepEqual({ ...rec.details }, {
    reason: 'session-not-found',
    retryable: false,
    phase: 'serializing',
    restoreInProgress: true,
    clientId: 'abcdefghijkl', // .slice(0, 12)
    socketGeneration: 7,
  });
});

test('an open socket both records and sends, with meta.phase defaulted to empty string', () => {
  const { send, calls } = loadSendTerminalBootstrapFailed({ restoreInProgress: false });
  const ws = { readyState: 1, clientId: 'client-9', socketGeneration: 2 };
  const result = send(ws, 'sess-2', 'session-exited');

  assert.equal(result, true);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.recorded.length, 1);
  assert.deepEqual({ ...calls.recorded[0].details }, {
    reason: 'session-exited',
    retryable: true,
    phase: '',
    restoreInProgress: false,
    clientId: 'client-9',
    socketGeneration: 2,
  });
});

test('recordSessionDiagnostic is a no-op when id is falsy (no id to key the row on)', () => {
  const { send, calls } = loadSendTerminalBootstrapFailed();
  const result = send({ readyState: 1 }, '', 'session-not-found');
  assert.equal(result, false);
  assert.equal(calls.recorded.length, 0, 'nothing to record without a session id');
});

test('every reason literal handleTerminalBootstrap can pass to _sendTerminalBootstrapFailed is in the known set', () => {
  const body = sliceFunction(server, 'handleTerminalBootstrap');
  const callRe = /_sendTerminalBootstrapFailed\(ws, request\.id, ([^,)]+)/g;
  const literals = new Set();
  let match;
  while ((match = callRe.exec(body))) {
    for (const literalMatch of match[1].matchAll(/'([a-z-]+)'/g)) literals.add(literalMatch[1]);
  }
  assert.ok(literals.size > 0, 'sanity: the slice actually found reason literals');
  const allowed = new Set([
    'session-not-found', 'session-not-live', 'session-exited', 'restore-starting', 'restore-blocked',
  ]);
  for (const literal of literals) {
    assert.ok(allowed.has(literal), `unexpected reason literal in handleTerminalBootstrap: ${literal}`);
  }
  for (const expected of allowed) {
    assert.ok(literals.has(expected), `expected reason literal missing from handleTerminalBootstrap: ${expected}`);
  }
});

// The headless worker's real 'set-viewing' path: the delivery contract replaces the old
// 'set-visibility' event with 'set-viewing' -- the server posts the FULL per-session
// viewer set, keyed by clientId+socketGeneration, not a visible/hidden string.
test('set-viewing for an unknown terminal posts visibility-dropped; a known terminal does not', async () => {
  const svc = require('../lib/headless-term-service');
  const posted = [];
  const service = svc.bindHeadlessTerminalService({ postMessage: (msg) => posted.push(msg) });

  // Unknown terminal: nothing was ever `create`d for this id.
  await service.handleMessage({
    type: 'set-viewing', sessionId: 'unknown-sess', viewers: [{ clientId: 'c1', socketGeneration: 1 }],
  });
  assert.equal(posted.length, 1, 'exactly one message posted for the unknown-terminal case');
  assert.deepEqual(posted[0], {
    type: 'visibility-dropped', sessionId: 'unknown-sess', viewers: 1,
  });

  // Known terminal: create it first, then the same set-viewing must NOT post visibility-dropped.
  posted.length = 0;
  const id = `known-sess-${Date.now()}`;
  await service.handleMessage({ type: 'create', sessionId: id, cols: 20, rows: 5 });
  assert.equal(service.hasTerminal(id), true, 'sanity: the terminal is now known');
  await service.handleMessage({
    type: 'set-viewing', sessionId: id, viewers: [{ clientId: 'c1', socketGeneration: 1 }],
  });
  assert.equal(
    posted.some((msg) => msg.type === 'visibility-dropped'),
    false,
    'a known terminal must never be reported as dropped',
  );
});
