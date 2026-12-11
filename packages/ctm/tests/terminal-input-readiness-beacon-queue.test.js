'use strict';

// A readiness-flip
// beacon (client-terminal-input-readiness-changed) observed while the socket is not usable must
// be queued (one slot, latest wins) instead of dropped, and flushed with its ORIGINAL `at` once
// the socket becomes usable again at hello-accepted.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtime13 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-13-b.js'), 'utf8');

const syncSource = extractFunctionSource(runtime13, '_syncTerminalInputOwnership', { kind: 'function' }).text;
const flushSource = extractFunctionSource(runtime13, '_flushTerminalReadinessBeaconQueue', { kind: 'function' }).text;

function makeHarness(ownership) {
  const outbound = [];
  const context = {
    Number, String, Date,
    state: { _socketGeneration: 3, ws: { readyState: 3 }, sessions: new Map() },
    send(message) { outbound.push(message); return true; },
    _terminalInputOwnershipForSession: () => ownership,
    _ensureReadinessHonestyMonitor: () => {},
    _reportTerminalAuthority: () => {},
    _observeResumeInputEdges: undefined,
  };
  vm.createContext(context);
  vm.runInContext(`${syncSource}\n${flushSource}`, context);
  const session = { _id: 's1', term: { options: {} } };
  context.state.sessions.set(session._id, session);
  return { context, outbound, session };
}

test('a readiness flip while the socket is not open is queued, not sent', () => {
  const { context, outbound, session } = makeHarness({ rawTerminalInputEnabled: false, blockerCode: 'activation-pending' });
  // establish prior=disabled (no send on first sync since ownership is unchanged: undefined -> false)
  context._syncTerminalInputOwnership(session);
  assert.equal(outbound.length, 0);

  // now flip false -> true while the socket is still not open (readyState 3)
  context._terminalInputOwnershipForSession = () => ({ rawTerminalInputEnabled: true, blockerCode: '' });
  context._syncTerminalInputOwnership(session);

  assert.equal(outbound.length, 0, 'nothing must be sent while the socket is unusable');
  const pending = session._terminalReadinessBeaconPending;
  assert.ok(pending, 'the flip must be queued');
  assert.equal(pending.previousReady, false);
  assert.equal(pending.newReady, true);
  assert.ok(Number.isFinite(pending.at));
});

test('the queued beacon is sent once with its original `at` when the flush hook runs, then the slot is cleared', () => {
  const { context, outbound, session } = makeHarness({ rawTerminalInputEnabled: false, blockerCode: 'activation-pending' });
  context._syncTerminalInputOwnership(session);
  context._terminalInputOwnershipForSession = () => ({ rawTerminalInputEnabled: true, blockerCode: '' });
  context._syncTerminalInputOwnership(session);
  const queuedAt = session._terminalReadinessBeaconPending.at;

  // socket becomes usable; the hello-accepted flush hook runs
  context.state.ws.readyState = 1;
  context._flushTerminalReadinessBeaconQueue();

  assert.equal(outbound.length, 1, 'the beacon must be sent exactly once');
  const [message] = outbound;
  assert.equal(message.type, 'client-diag');
  assert.equal(message.id, 's1');
  assert.equal(message.event, 'terminal-input-readiness-changed');
  assert.equal(message.details.at, queuedAt, 'the flushed beacon must carry its ORIGINAL at');
  assert.equal(message.details.previousReady, false);
  assert.equal(message.details.newReady, true);
  assert.equal(session._terminalReadinessBeaconPending, null, 'the slot must be cleared after flush');

  // flushing again with nothing queued sends nothing more
  context._flushTerminalReadinessBeaconQueue();
  assert.equal(outbound.length, 1);
});

test('a later flip before the flush overwrites the queued slot (latest wins, one slot)', () => {
  const { context, outbound, session } = makeHarness({ rawTerminalInputEnabled: false, blockerCode: 'activation-pending' });
  context._syncTerminalInputOwnership(session);
  context._terminalInputOwnershipForSession = () => ({ rawTerminalInputEnabled: true, blockerCode: '' });
  context._syncTerminalInputOwnership(session);
  const firstAt = session._terminalReadinessBeaconPending.at;

  // flips back to false, still offline
  context._terminalInputOwnershipForSession = () => ({ rawTerminalInputEnabled: false, blockerCode: 'activation-pending' });
  context._syncTerminalInputOwnership(session);

  assert.equal(outbound.length, 0);
  const pending = session._terminalReadinessBeaconPending;
  assert.equal(pending.previousReady, true);
  assert.equal(pending.newReady, false);
  assert.ok(pending.at >= firstAt, 'the slot must hold the LATEST flip');
});
