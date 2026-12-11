// @test-inputs: ../public/js/core/session-selectors.js
'use strict';

// The parked card for a hub-visible box session may claim
// "not reachable" ONLY when the hub's own fact about that box is `unreachable`.
//
// The hub serves the `remote-mirror` rows for a registered box while its health is still `unknown`
// (reconnecting) or `restarting` too — lib/remote-machine-catalog.js stamps `machineHealth` on the
// live rows (:934) and on the at-rest mirror / last-good rows (:959, :823). With the old
// unconditional copy the card told the user the box was down while it was merely reconnecting, on
// text that invited a needless restart of a healthy box.
//
// Loaded for real: `public/js/core/session-selectors.js` in full, into a vm context (the browser
// global script it is), exactly as tests/lifecycle-parked-failure-card.test.js loads it. The only
// stubs are the projection SINK `_presentationStore` and the two globals the real
// `_projectSessionLifecycle` reads (`_resumeClientSessionId`); every assertion reads back what the
// module itself projected.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const SESSION_SELECTORS = fs.readFileSync(path.join(root, 'public', 'js', 'core', 'session-selectors.js'), 'utf8');

// Today's two copies, spelled out (never compared against the module's own text).
const unreachableCopy = (name) => `Runs on ${name}, which is not reachable right now. This is its last known state; it updates when that machine is back.`;
const reconnectingCopy = (name) => `Runs on ${name}. Reconnecting to it now — this updates by itself when the connection is back.`;

function loadModule() {
  const projections = [];
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.console = console;
  sandbox._resumeClientSessionId = () => 's1';
  // The projection sink `_projectSessionLifecycle` writes into.
  sandbox._presentationStore = {
    updateSessionPresentation(id, patch) { projections.push({ id, ...patch }); },
    getSessionState() { return null; },
    setActiveSession() {},
    removeSession() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(SESSION_SELECTORS, sandbox, { filename: 'session-selectors.js' });
  return { sandbox, projections };
}

// One parked projection for `meta`, returning the lifecycle entry the module wrote.
function parkedEntry(meta, options) {
  const h = loadModule();
  h.sandbox._projectSessionParked({ _id: 's1', id: 's1', meta }, options);
  assert.equal(h.projections.length, 1, 'the parked projection wrote exactly one lifecycle entry');
  const entry = h.projections[0];
  assert.equal(entry.lifecycle, 'parked');
  assert.equal(entry.detail.title, 'Session parked', 'the title stays "Session parked"');
  return entry.detail;
}

const MIRROR = (extra) => ({ parkReason: 'remote-mirror', machineName: 'Lab Box', ...extra });

// ---------------------------------------------------------------------------------------------
// `unreachable` is today's copy, byte for byte
// ---------------------------------------------------------------------------------------------

describe('machineHealth "unreachable" keeps the not-reachable copy', () => {
  test('the hub said the box is unreachable', () => {
    const detail = parkedEntry(MIRROR({ machineHealth: 'unreachable' }));
    assert.equal(detail.detail, unreachableCopy('Lab Box'));
    assert.equal(detail.blocked, false);
    assert.equal(detail.failed, undefined, 'nothing failed here: the Resume button is unchanged');
  });

  test('the machine label falls back exactly as before (machine_name, then "another machine")', () => {
    assert.equal(
      parkedEntry({ parkReason: 'remote-mirror', machine_name: 'Box Alpha', machineHealth: 'unreachable' }).detail,
      unreachableCopy('Box Alpha'));
    assert.equal(
      parkedEntry({ parkReason: 'remote-mirror', machineHealth: 'unreachable' }).detail,
      unreachableCopy('another machine'),
      'no name on the wire: a neutral label, never a hostname');
  });
});

// ---------------------------------------------------------------------------------------------
// Any other health says the connection is coming back
// ---------------------------------------------------------------------------------------------

describe('every other machineHealth says reconnecting', () => {
  for (const health of ['unknown', 'restarting', 'reachable', '']) {
    test(`machineHealth ${JSON.stringify(health)} -> the reconnecting copy`, () => {
      const detail = parkedEntry(MIRROR({ machineHealth: health }));
      assert.equal(detail.detail, reconnectingCopy('Lab Box'));
      assert.doesNotMatch(detail.detail, /not reachable/, 'never invite a restart of a healthy box');
      assert.equal(detail.blocked, false);
      assert.equal(detail.failed, undefined);
    });
  }

  test('no machineHealth field at all -> the reconnecting copy', () => {
    assert.equal(parkedEntry(MIRROR()).detail, reconnectingCopy('Lab Box'));
  });

  test('a machineHealth that is not a string -> the reconnecting copy', () => {
    assert.equal(parkedEntry(MIRROR({ machineHealth: null })).detail, reconnectingCopy('Lab Box'));
    assert.equal(parkedEntry(MIRROR({ machineHealth: 0 })).detail, reconnectingCopy('Lab Box'));
  });

  test('the reconnecting copy uses the same machine label fallback', () => {
    assert.equal(
      parkedEntry({ parkReason: 'remote-mirror', machine_name: 'Box Alpha', machineHealth: 'unknown' }).detail,
      reconnectingCopy('Box Alpha'));
    assert.equal(
      parkedEntry({ park_reason: 'remote-mirror', machineHealth: 'restarting' }).detail,
      reconnectingCopy('another machine'));
  });

  test('options.reason reaches the same arm as meta.parkReason', () => {
    // runtime-01.js `_releaseLifecycleWakeRequest` re-projects a parked session through `options`
    // only; a mirror row keeps its copy on that path too.
    assert.equal(
      parkedEntry({ machineName: 'Lab Box', machineHealth: 'unknown' }, { reason: 'remote-mirror' }).detail,
      reconnectingCopy('Lab Box'));
    assert.equal(
      parkedEntry({ machineName: 'Lab Box', machineHealth: 'unreachable' }, { reason: 'remote-mirror' }).detail,
      unreachableCopy('Lab Box'));
  });
});

// ---------------------------------------------------------------------------------------------
// Every other parked branch is untouched
// ---------------------------------------------------------------------------------------------

describe('the other parked branches are unchanged', () => {
  test('idle', () => {
    assert.equal(
      parkedEntry({ parkReason: 'idle' }, { idleMin: 5 }).detail,
      'Paused after 5 minutes of inactivity. Your conversation and working directory are preserved.');
    assert.equal(
      parkedEntry({ parkReason: 'freeze-expired' }, {}).detail,
      'Paused after inactivity. Your conversation and working directory are preserved.');
  });

  test('cap', () => {
    assert.equal(
      parkedEntry({ parkReason: 'cap' }).detail,
      'Paused to keep the live-session limit available. Your conversation and working directory are preserved.');
  });

  test('memory pressure (the default arm)', () => {
    assert.equal(
      parkedEntry({ parkReason: 'memory' }).detail,
      'Paused to relieve system memory pressure. Your conversation and working directory are preserved.');
  });

  test('a refused Resume that carries a reason', () => {
    const detail = parkedEntry({ parkReason: 'remote-mirror', machineName: 'Lab Box', machineHealth: 'unreachable' },
      { failed: true, failureDetail: 'Could not prepare the session launch.' });
    assert.equal(detail.detail, 'Resume failed — Could not prepare the session launch. Try again, or check the machine.');
    assert.equal(detail.failed, true);
  });

  test('the live-session-cap refusal keeps its numbers', () => {
    const detail = parkedEntry({}, {
      blocked: true, liveCount: 59, maxLiveSessions: 50, blockers: [{ reason: 'running', count: 2 }],
    });
    assert.equal(detail.detail, 'CTM is at its live-session limit (59/50). 2 working. Park another session, then resume this one.');
    assert.equal(detail.blocked, true);
  });
});
