'use strict';

// Server-side half of the
// verdict/adopt round-trip -- vm-slices the REAL `_sendAuthorityVerdictV2` and
// `_handleAuthorityVerdictAck` out of server.js (server.js can't be required directly, same
// idiom as tests/geometry-reconvergence.test.js and tests/terminal-geometry-claim-scheduler.test.js)
// and pins: the verdict message shape, verdictSerial monotonicity per session, and that an ack
// records exactly `lastVerdictAckSerial` + `lastVerdictAckAt` on the session's per-client record
// (The teardown-gating logic is named to consume these two exact field names).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extract(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in server.js`);
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    if (source[i] === ')' && --parenDepth === 0) { parenEnd = i; break; }
  }
  assert.ok(parenEnd > 0, `${name} parameters must terminate`);
  const brace = source.indexOf('{', parenEnd);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = brace; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function makeSandbox() {
  const sent = [];
  const sessions = new Map();
  const sandbox = {
    Math, Array, Object, Number, String, Date,
    // server.js's session-access-lint requires the shared accessor, not a raw
    // `sessions.get(...)` -- the real _handleAuthorityVerdictAck calls getSession(sid).
    getSession: (sid) => sessions.get(sid),
    _wsSend: (ws, payload, opts) => { sent.push({ ws, payload, opts }); return true; },
    module: {},
  };
  vm.createContext(sandbox);
  const src = [
    extract(serverSrc, '_sendAuthorityVerdictV2'),
    extract(serverSrc, '_handleAuthorityVerdictAck'),
    'module.exports = { _sendAuthorityVerdictV2, _handleAuthorityVerdictAck };',
  ].join('\n');
  vm.runInContext(src, sandbox);
  return { ...sandbox.module.exports, sent, sessions };
}

test('_sendAuthorityVerdictV2: ships type/id/verdictSerial/fields/authorityTruth, no new reads', () => {
  const { _sendAuthorityVerdictV2, sent } = makeSandbox();
  const ws = { readyState: 1 };
  const authorityTruth = {
    ownerGeneration: 4, leaseOwnerClientId: 'client-a', measurementId: 9,
    cols: 193, rows: 44, activationEpoch: 3, activationPhase: 'ready',
  };
  const ok = _sendAuthorityVerdictV2(ws, 'sess-1', ['ownerGeneration', 'measurementId'], authorityTruth, 5);
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.type, 'authority-verdict');
  assert.equal(sent[0].payload.id, 'sess-1');
  assert.equal(sent[0].payload.verdictSerial, 5);
  assert.deepEqual(sent[0].payload.fields, ['ownerGeneration', 'measurementId']);
  assert.equal(sent[0].payload.authorityTruth.ownerGeneration, 4);
  assert.equal(sent[0].payload.authorityTruth.leaseOwnerClientId, 'client-a');
  assert.equal(sent[0].opts.channel, 'authority-verdict');
  assert.equal(sent[0].opts.sessionId, 'sess-1');
});

test('_sendAuthorityVerdictV2: refuses a closed socket (no send, no throw)', () => {
  const { _sendAuthorityVerdictV2, sent } = makeSandbox();
  const ok = _sendAuthorityVerdictV2({ readyState: 3 }, 'sess-1', [], {}, 1);
  assert.equal(ok, false);
  assert.equal(sent.length, 0);
});

test('_sendAuthorityVerdictV2: negative/garbage verdictSerial floors to 0, never sent negative', () => {
  const { _sendAuthorityVerdictV2, sent } = makeSandbox();
  _sendAuthorityVerdictV2({ readyState: 1 }, 'sess-1', [], {}, -7);
  assert.equal(sent[0].payload.verdictSerial, 0);
  _sendAuthorityVerdictV2({ readyState: 1 }, 'sess-1', [], {}, 'not-a-number');
  assert.equal(sent[1].payload.verdictSerial, 0);
});

test('_handleAuthorityVerdictAck: records lastVerdictAckSerial + lastVerdictAckAt on the session per-client record', () => {
  const { _handleAuthorityVerdictAck, sessions } = makeSandbox();
  const session = {};
  sessions.set('sess-1', session);
  const before = Date.now();
  const ok = _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 5 });
  assert.equal(ok, true);
  // Note: the Map is minted inside the vm sandbox realm, so `instanceof Map` against the host
  // Map fails even though it IS a Map -- assert behaviorally (.get works) instead.
  assert.equal(typeof session._authorityVerdictAcks.get, 'function');
  const row = session._authorityVerdictAcks.get('client-a');
  assert.ok(row, 'expected a per-client ack record');
  assert.equal(row.lastVerdictAckSerial, 5);
  assert.ok(row.lastVerdictAckAt >= before);
});

test('_handleAuthorityVerdictAck: forward progression (3 -> 9) still works', () => {
  const { _handleAuthorityVerdictAck, sessions } = makeSandbox();
  const session = {};
  sessions.set('sess-1', session);
  const ok1 = _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 3 });
  const ok2 = _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 9 });
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(session._authorityVerdictAcks.get('client-a').lastVerdictAckSerial, 9);
});

// Review finding (a task review): the ack write had NO monotonicity guard -- a stale,
// duplicate, or reordered ack (a real possibility over a WebSocket, where an earlier-sent ack can
// arrive after a later one under retransmit/reordering) would silently REGRESS
// lastVerdictAckSerial, which the teardown-gating logic is built on top of. Fixed:
// _handleAuthorityVerdictAck now only writes when the incoming verdictSerial is STRICTLY GREATER
// than the stored value for that client; a rejected ack updates NEITHER field (a stale
// lastVerdictAckAt would let the teardown logic believe an ack round-trip happened more recently than it did).
test('_handleAuthorityVerdictAck: a lower serial after a higher one is a no-op -- both fields unchanged', () => {
  const { _handleAuthorityVerdictAck, sessions } = makeSandbox();
  const session = {};
  sessions.set('sess-1', session);
  _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 9 });
  const before = session._authorityVerdictAcks.get('client-a');
  const beforeSerial = before.lastVerdictAckSerial;
  const beforeAt = before.lastVerdictAckAt;
  const ok = _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 3 });
  const after = session._authorityVerdictAcks.get('client-a');
  assert.equal(ok, false, 'a regressed ack must be reported as rejected, not silently accepted');
  assert.equal(after.lastVerdictAckSerial, beforeSerial, 'lastVerdictAckSerial must not regress');
  assert.equal(after.lastVerdictAckAt, beforeAt, 'lastVerdictAckAt must not advance on a rejected ack');
});

test('_handleAuthorityVerdictAck: an equal (duplicate) serial is a no-op', () => {
  const { _handleAuthorityVerdictAck, sessions } = makeSandbox();
  const session = {};
  sessions.set('sess-1', session);
  _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 5 });
  const before = session._authorityVerdictAcks.get('client-a');
  const ok = _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 5 });
  const after = session._authorityVerdictAcks.get('client-a');
  assert.equal(ok, false, 'a duplicate ack must be reported as rejected');
  assert.equal(after.lastVerdictAckSerial, 5);
  assert.equal(after.lastVerdictAckAt, before.lastVerdictAckAt, 'a duplicate must not bump lastVerdictAckAt');
});

test('_handleAuthorityVerdictAck: two clients on the same session get independent records', () => {
  const { _handleAuthorityVerdictAck, sessions } = makeSandbox();
  const session = {};
  sessions.set('sess-1', session);
  _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'sess-1', verdictSerial: 4 });
  _handleAuthorityVerdictAck({ clientId: 'client-b' }, { id: 'sess-1', verdictSerial: 11 });
  assert.equal(session._authorityVerdictAcks.get('client-a').lastVerdictAckSerial, 4);
  assert.equal(session._authorityVerdictAcks.get('client-b').lastVerdictAckSerial, 11);
});

test('_handleAuthorityVerdictAck: unknown session is a no-op, never throws', () => {
  const { _handleAuthorityVerdictAck } = makeSandbox();
  const ok = _handleAuthorityVerdictAck({ clientId: 'client-a' }, { id: 'no-such-session', verdictSerial: 1 });
  assert.equal(ok, false);
});

// Monotonicity: the increment itself lives inline in `_recordTerminalAuthorityReport`
// (`session._authorityVerdictSerial = Math.max(0, Number(session._authorityVerdictSerial) || 0) + 1`)
// -- pin the same expression directly since that whole function is too deeply entangled
// (dev-fault injectors, activation registry, reconciler dispatch) to vm-slice cheaply for a unit
// test, matching this suite's existing precedent of pinning an inline expression's arithmetic
// directly when its host function is out of reach (see tests/geometry-divergence-recovery.test.js
// for the sibling clock's use of the same style).
test('verdictSerial increment expression is monotonic across repeated calls, including from a garbage prior value', () => {
  const next = (prev) => Math.max(0, Number(prev) || 0) + 1;
  let serial = undefined;
  serial = next(serial); assert.equal(serial, 1);
  serial = next(serial); assert.equal(serial, 2);
  serial = next(serial); assert.equal(serial, 3);
  assert.equal(next('not-a-number'), 1);
  assert.equal(next(-5), 1);
});
