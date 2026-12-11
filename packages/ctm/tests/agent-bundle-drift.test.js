'use strict';
// @test-inputs: ../lib/agent-bundle/drift.js ../server/parts/27-state-sync.js

// The PURE drift rules. No server, no fixture, no temp dir — lib/agent-bundle/drift.js is pure by
// construction, and the two argvs below are representative of the shipped shapes.

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  DRIFT_MAX_ATTEMPTS,
  treeHashFromArgv,
  treeHex,
  computeDrift,
  evaluateDriftRelaunch,
} = require('../lib/agent-bundle/drift');
const { evaluateManualPark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');

/** The tree hash an `--add-dir …/trees/<hex>/claude` argv names. */
const TREE_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OTHER_HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';

/** The deepseek probe: a bare claude, no `--add-dir` at all. */
const BARE_ARGV = ['claude', '--settings', '{"hooks":{}}', '--permission-mode', 'auto'];

/** The bundled probe: `--add-dir …/trees/<TREE_HEX>/claude --session-id …`. */
const BUNDLED_ARGV = [
  'claude',
  '--add-dir',
  `/Users/example/.memda/data/agent-bundles/trees/${TREE_HEX}/claude`,
  '--session-id',
  '00000000-0000-4000-8000-000000000000',
  '--settings',
  '{"hooks":{}}',
];

// ---------------------------------------------------------------- treeHashFromArgv

test('treeHashFromArgv reads the --add-dir tree and nothing else', () => {
  assert.equal(treeHashFromArgv(BARE_ARGV), null, 'a bare claude carries no bundle');
  assert.equal(treeHashFromArgv(BUNDLED_ARGV.join(' ')), TREE_HEX, 'the ps line form');
  assert.equal(treeHashFromArgv(BUNDLED_ARGV), TREE_HEX, 'the argv array form');
  assert.equal(
    treeHashFromArgv(`claude --cwd /srv/trees/${TREE_HEX}/claude --settings {}`),
    null,
    'a /trees/<hex>/claude path that is NOT the value of --add-dir is not a bundle',
  );
  assert.equal(treeHashFromArgv(''), null, 'empty line');
  assert.equal(treeHashFromArgv(null), null, 'no line');
  assert.equal(treeHashFromArgv(undefined), null, 'undefined line');
  assert.equal(
    treeHashFromArgv(`claude --add-dir /srv/trees/${TREE_HEX.toUpperCase()}/claude`),
    null,
    'uppercase hex is not the canonical hash',
  );
  assert.equal(
    treeHashFromArgv('claude --add-dir /srv/trees/bee0e489/claude'),
    null,
    'a short hash is not a tree',
  );
  // The lookahead: the token must END after `/claude` (a longer path is a different dir).
  assert.equal(
    treeHashFromArgv(`claude --add-dir /srv/trees/${TREE_HEX}/claude-extra`),
    null,
    'the trailing token boundary is enforced',
  );
  // A second --add-dir after the bundle token must not shadow it.
  assert.equal(
    treeHashFromArgv(`claude --add-dir /srv/trees/${TREE_HEX}/claude --add-dir /tmp/x`),
    TREE_HEX,
  );
});

// ---------------------------------------------------------------- treeHex

test('treeHex canonicalizes sha256:<hex> and rejects everything else', () => {
  assert.equal(treeHex(`sha256:${TREE_HEX}`), TREE_HEX);
  assert.equal(treeHex(TREE_HEX), TREE_HEX);
  assert.equal(treeHex(`  sha256:${TREE_HEX}  `), TREE_HEX, 'surrounding whitespace is trimmed');
  assert.equal(treeHex(null), null);
  assert.equal(treeHex(undefined), null);
  assert.equal(treeHex('unknown'), null, 'the unknown sentinel is not a tree');
  assert.equal(treeHex(''), null);
  assert.equal(treeHex(`sha256:${OTHER_HEX.toUpperCase()}`), null);
  assert.equal(treeHex('sha256:'), null);
  assert.equal(treeHex('sha512:abcdef'), null);
});

// ---------------------------------------------------------------- computeDrift

test('computeDrift is drift on a missing or different tree only', () => {
  assert.deepEqual(computeDrift({ applied: null, expected: TREE_HEX }), { drift: true, case: 'no-bundle' });
  assert.deepEqual(computeDrift({ applied: TREE_HEX, expected: OTHER_HEX }), { drift: true, case: 'stale' });
  assert.deepEqual(computeDrift({ applied: TREE_HEX, expected: TREE_HEX }), { drift: false, case: 'none' });
  assert.deepEqual(computeDrift({ applied: TREE_HEX, expected: null }), { drift: false, case: 'none' });
  assert.deepEqual(computeDrift({ applied: null, expected: null }), { drift: false, case: 'none' });
  assert.deepEqual(computeDrift({ applied: 'unknown', expected: TREE_HEX }), { drift: false, case: 'unknown-applied' });
  assert.deepEqual(computeDrift({ applied: 'unknown', expected: null }), { drift: false, case: 'none' });
  assert.deepEqual(computeDrift(), { drift: false, case: 'none' }, 'no arguments at all is not drift');
});

// ---------------------------------------------------------------- evaluateDriftRelaunch

const NOW = 1_700_000_000_000;
const HOST = { now: NOW, connectedClients: 1 };
const CONFIG = lifecycleConfigFromEnv({});
// CTM_DRIFT_DEFER_FOREGROUND=0 is today's decision. The tests below that
// assert the earlier behaviour on a session the user is LOOKING AT (the active tab / a just-focused
// tab) run with the flag off, which is exactly the contract: a stale flag reproduces today.
const TODAY = { ...CONFIG, driftDeferForeground: false };

function idleLive(overrides = {}) {
  return {
    id: 'sess-1',
    state: 'live',
    liveStatus: 'idle',
    composerDraft: 'empty',
    queueDepth: 0,
    resumable: true,
    parkable: true,
    createdAt: NOW - 3_600_000,
    lastMeaningfulActivityAt: NOW - 3_600_000,
    lastPtyOutputAt: 0,
    ...overrides,
  };
}

function gate(session) {
  return evaluateDriftRelaunch(session, HOST, CONFIG, { evaluateManualPark });
}

test('evaluateDriftRelaunch refuses each protection the gate must honour', () => {
  const refusals = [
    ['running', { liveStatus: 'running' }],
    ['waiting-input', { liveStatus: 'waiting_input' }],
    ['approval', { hasPendingApproval: true }],
    ['queue', { queueDepth: 1 }],
    ['queue-unknown', { queueDepth: -1 }],
    ['draft', { composerDraft: 'text' }],
    ['composer-unknown', { composerDraft: 'unknown' }],
    ['background-shell', { hasBackgroundShell: true }],
    ['restore', { isRestoring: true }],
    ['input-in-flight', { _remoteTerminalSubmissionInFlight: true }],
    ['transition', { _restoreDeferred: true }],
    ['transition', { _activationStartPromise: Promise.resolve(true) }],
    ['not-live', { state: 'parked' }],
    ['input', { hasPendingInput: true }],
  ];
  for (const [protection, overrides] of refusals) {
    const result = gate(idleLive(overrides));
    assert.equal(result.ok, false, `${protection}: must refuse`);
    assert.ok(result.protections.includes(protection), `${protection}: named the refusal (got ${JSON.stringify(result.protections)})`);
  }
});

test('with the flag off, an idle live session passes even as the active, MRU, pinned tab', () => {
  const result = evaluateDriftRelaunch(idleLive({ isActiveTab: true, isMru: true, pinned: true, _lifecyclePinned: true }), HOST, TODAY, { evaluateManualPark });
  assert.equal(result.ok, true, `an idle live session must relaunch (got ${JSON.stringify(result.protections)})`);
  assert.deepEqual(result.protections, []);
  assert.deepEqual(gate(idleLive()).protections, [], 'and the plain idle case has no protections');
});

test('the drift gate is stricter than manual park on an unreadable composer only', () => {
  const unknown = idleLive({ composerDraft: 'unknown' });
  assert.equal(evaluateManualPark({ ...unknown, pinned: false }, HOST, CONFIG).eligible, true, 'manual park treats unknown as no draft');
  assert.equal(gate(unknown).ok, false, 'nobody asked, so an unreadable composer protects');
  assert.deepEqual(gate(unknown).protections, ['composer-unknown']);
});

test('DRIFT_MAX_ATTEMPTS is the two-attempt budget', () => {
  assert.equal(DRIFT_MAX_ATTEMPTS, 2);
});

// ---------------------------------------------- unattended-relaunch-provider-turn-truth
// The unattended gate adds busy truth that evaluateManualPark switches off.

/** evaluateDriftRelaunch with a config override, so the park knobs are explicit (never read process.env here). */
function gateWithConfig(session, config, host = HOST) {
  return evaluateDriftRelaunch(session, host, config, { evaluateManualPark });
}

test('the incident replay refuses on the open provider turn and the fresh agent output', () => {
  // The display verdict was idle (a ready-composer sighting closed it), the provider turn
  // was still in flight, and the last agent output was recent. Before that change the gate returned ok:true
  // and parked the session mid-turn.
  const result = gateWithConfig({
    ...idleLive(),
    liveStatus: 'idle',
    providerTurnOpen: true,
    lastPtyOutputAt: NOW - 2_424,
    cpuPct: 1.7,
    state: 'live',
    composerDraft: 'empty',
    isActiveTab: true,
  }, CONFIG);
  assert.equal(result.ok, false, `the incident view must refuse (got ${JSON.stringify(result.protections)})`);
  assert.ok(result.protections.includes('provider-turn-open'), `provider-turn-open (got ${JSON.stringify(result.protections)})`);
  assert.ok(result.protections.includes('agent-output'), `agent-output (got ${JSON.stringify(result.protections)})`);
  assert.equal(result.protections.includes('cpu-active'), false, '1.7 % is below the 5 % floor');
});

test('the two legitimate idle relaunches still pass', () => {
  for (const lastPtyOutputAt of [NOW - 2_442_583, NOW - 27_530_095]) {
    const result = gateWithConfig({
      ...idleLive(),
      liveStatus: 'idle',
      providerTurnOpen: false,
      lastPtyOutputAt,
      cpuPct: 1.0,
      state: 'live',
      composerDraft: 'empty',
      isActiveTab: true,
    }, TODAY); // The flag off is today's decision — this view is deferred
    assert.equal(result.ok, true, `quiet ${NOW - lastPtyOutputAt} ms must relaunch (got ${JSON.stringify(result.protections)})`);
    assert.deepEqual(result.protections, []);
  }
});

test('cpu-active follows parkCpuActivePct and is disabled at 0', () => {
  const busy = gateWithConfig({ ...idleLive(), cpuPct: 5, providerTurnOpen: false }, { ...CONFIG, parkCpuActivePct: 5 });
  assert.equal(busy.ok, false);
  assert.ok(busy.protections.includes('cpu-active'), `cpu-active at 5 % (got ${JSON.stringify(busy.protections)})`);

  const off = gateWithConfig({ ...idleLive(), cpuPct: 5, providerTurnOpen: false }, { ...CONFIG, parkCpuActivePct: 0 });
  assert.equal(off.protections.includes('cpu-active'), false, '0 disables the check, as in evaluatePark');
  assert.equal(off.ok, true, `nothing else protects (got ${JSON.stringify(off.protections)})`);
});

test('an idle session that is the pinned active MRU tab still passes', () => {
  const result = gateWithConfig(idleLive({
    pinned: true, _lifecyclePinned: true, isActiveTab: true, isMru: true,
    providerTurnOpen: false, cpuPct: 0, lastPtyOutputAt: 0,
  }), TODAY); // Today's decision, i.e. the foreground deferral switched off
  assert.equal(result.ok, true, `an idle live session must relaunch (got ${JSON.stringify(result.protections)})`);
  assert.deepEqual(result.protections, []);
});

test('_sessionLifecycleView exposes providerTurnOpen from the ledger', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const view = extractFunctionSource(source, '_sessionLifecycleView', { sourcePath: SERVER_PATH }).text;
  assert.match(
    view,
    /providerTurnOpen: !!\(_statusLedgerFor\(session\)\?\.providerTurnView\?\.\(now\)\)/,
    'the view carries the boolean provider-turn signal next to hasBackgroundShell',
  );
});

test('meta: a real ledger refuses the incident turn and passes once it closes', () => {
  const T = 1_700_000_000_000;
  const ledger = new SessionStatusLedger({ sessionId: 's-drift', providerId: 'claude-code', now: T });
  ledger.record(EVIDENCE.AGENT_TURN_START, { at: T, source: 'hook-start' });
  ledger.record(EVIDENCE.AGENT_BUSY_LINE, { at: T + 6_000, source: 'pty' });
  ledger.record(EVIDENCE.AGENT_READY_COMPOSER, { at: T + 12_000, source: 'pv' });

  const buildView = (now, isActiveTab = true) => ({
    ...idleLive({ createdAt: T, lastMeaningfulActivityAt: T }),
    liveStatus: ledger.verdict(now).status,
    providerTurnOpen: !!ledger.providerTurnView(now),
    lastPtyOutputAt: ledger.lastAgentOutputAt,
    cpuPct: 1.7,
    state: 'live',
    composerDraft: 'empty',
    isActiveTab,
  });

  // 6.6 s after the last output the display verdict is idle, yet the provider turn is still open.
  const at18_6 = T + 18_600;
  assert.equal(ledger.verdict(at18_6).status, 'idle', 'the ready-composer sighting closed the DISPLAY turn');
  const refused = evaluateDriftRelaunch(buildView(at18_6), { now: at18_6 }, CONFIG, { evaluateManualPark });
  assert.equal(refused.ok, false, `the unattended gate must refuse (got ${JSON.stringify(refused.protections)})`);
  assert.ok(refused.protections.includes('provider-turn-open'), `provider-turn-open (got ${JSON.stringify(refused.protections)})`);

  // The user looks away (a legitimate relaunch), the provider closes its turn (Stop) and the
  // output is long quiet: the relaunch is legitimate — and it is deferred while the tab is foreground.
  ledger.record(EVIDENCE.AGENT_TURN_END, { at: T + 20_000, source: 'hook-stop' });
  const later = T + 20_000 + 61_000;
  assert.equal(ledger.providerTurnView(later), null, 'a closed turn is not open');
  const stillForeground = evaluateDriftRelaunch(buildView(later), { now: later }, CONFIG, { evaluateManualPark });
  assert.deepEqual(stillForeground.protections, ['active-tab'], 'the tab the user is on waits');
  const passed = evaluateDriftRelaunch(buildView(later, false), { now: later }, CONFIG, { evaluateManualPark });
  assert.equal(passed.ok, true, `after the close it relaunches (got ${JSON.stringify(passed.protections)})`);
  assert.deepEqual(passed.protections, []);
});
// ---------------------------------------------------------------- create-in-flight

/** The same gate as `gate()`, with the host overridden (the caller passes `createInFlight`). */
function gateWithHost(session, host) {
  return evaluateDriftRelaunch(session, host, CONFIG, { evaluateManualPark });
}

test('a relaunch is refused while a create is in flight on the box', () => {
  const result = gateWithHost(idleLive(), { ...HOST, createInFlight: true });
  assert.equal(result.ok, false, 'an in-flight create defers the relaunch');
  assert.ok(result.protections.includes('create-in-flight'), `named the refusal (got ${JSON.stringify(result.protections)})`);
});

test('create-in-flight is the ONLY protection an otherwise idle session earns', () => {
  assert.deepEqual(gateWithHost(idleLive(), { ...HOST, createInFlight: true }).protections, ['create-in-flight']);
});

test('createInFlight false or absent leaves the gate unchanged', () => {
  assert.equal(gateWithHost(idleLive(), { ...HOST, createInFlight: false }).ok, true, 'false is not in flight');
  assert.deepEqual(gateWithHost(idleLive(), { ...HOST, createInFlight: false }).protections, []);
  assert.equal(gateWithHost(idleLive(), HOST).ok, true, 'absent is not in flight');
  assert.deepEqual(gateWithHost(idleLive(), HOST).protections, []);
});

test('the create-in-flight refusal stacks with a real protection but never invents one', () => {
  const both = gateWithHost(idleLive({ composerDraft: 'text' }), { ...HOST, createInFlight: true });
  assert.equal(both.ok, false);
  assert.ok(both.protections.includes('create-in-flight') && both.protections.includes('draft'), `got ${JSON.stringify(both.protections)}`);
  // Only `true` refuses; a truthy non-true value (a lease object leaked through) leaves the gate alone.
  assert.equal(gateWithHost(idleLive(), { ...HOST, createInFlight: {} }).ok, true, 'only === true defers');
});

// No server-level harness drives `_runAgentBundleDriftPass` (the reconciler is single-flight
// module state, not an exported seam; tests/restore-loop-*.test.js only stub `_reconcileAgentBundleDrift`
// to a no-op). Do not build one here: the test pins the gate decision the pass reads, and
// server.js passes `createInFlight: !!activeCreateIntent()` into exactly that call.

// ---------------------------------------- The automatic
// drift relaunch never parks the tab the user is looking at. `session` here is the RAW lifecycle view
// (server/parts/26-record-lifecycle.js _sessionLifecycleView), read before evaluateManualPark zeroes
// isActiveTab/isMru — which is exactly why these two refusals live in the drift gate and not in
// the relaunch policy table.

test('an active tab defers the drift relaunch, pinned or not', () => {
  const pinned = gate(idleLive({ isActiveTab: true, pinned: true, _lifecyclePinned: true }));
  assert.equal(pinned.ok, false, `the active tab must defer (got ${JSON.stringify(pinned.protections)})`);
  assert.deepEqual(pinned.protections, ['active-tab'], 'pin semantics do not re-enable a foreground relaunch');
  assert.deepEqual(gate(idleLive({ isActiveTab: true })).protections, ['active-tab']);
  assert.equal(gate(idleLive({ isActiveTab: false })).ok, true, 'a tab the user is not on is untouched');
  assert.equal(gate(idleLive()).ok, true, 'and an unset isActiveTab is not a foreground tab');
});

test('focus inside capMruFloorMs defers; older focus does not', () => {
  const twoMinutes = gate(idleLive({ lastFocusedAt: NOW - 120_000 }));
  assert.equal(twoMinutes.ok, false, `2 min of focus must defer (got ${JSON.stringify(twoMinutes.protections)})`);
  assert.deepEqual(twoMinutes.protections, ['recent-focus']);
  const sixMinutes = gate(idleLive({ lastFocusedAt: NOW - 360_000 }));
  assert.equal(sixMinutes.ok, true, `6 min is outside the 5 min floor (got ${JSON.stringify(sixMinutes.protections)})`);
  assert.deepEqual(sixMinutes.protections, []);
  assert.equal(gate(idleLive({ lastFocusedAt: 0 })).ok, true, 'never focused is not recent focus');
  assert.deepEqual(gate(idleLive({ isActiveTab: true, lastFocusedAt: NOW - 1 })).protections, ['active-tab', 'recent-focus'],
    'the two stack, and a pinned active tab that was just focused defers on both');
  // The floor is config, not a constant: 6 min is inside a 10 min capMruFloorMs.
  const wideFloor = gateWithConfig(idleLive({ lastFocusedAt: NOW - 360_000 }), { ...CONFIG, capMruFloorMs: 600_000 });
  assert.deepEqual(wideFloor.protections, ['recent-focus']);
});

test('CTM_DRIFT_DEFER_FOREGROUND=0 reproduces today\'s decision', () => {
  for (const overrides of [{ isActiveTab: true }, { lastFocusedAt: NOW - 1_000 }, { isActiveTab: true, lastFocusedAt: NOW - 1_000, pinned: true, _lifecyclePinned: true }]) {
    const result = evaluateDriftRelaunch(idleLive(overrides), HOST, TODAY, { evaluateManualPark });
    assert.equal(result.ok, true, `flag off = today (got ${JSON.stringify(result.protections)})`);
    assert.deepEqual(result.protections, []);
  }
  // The other half: an ABSENT key is ON, so the gate is correct before the config
  // reader in lib/session-lifecycle.js grows the key — the safe-fallback contract.
  const absent = { ...CONFIG };
  delete absent.driftDeferForeground;
  assert.equal(absent.driftDeferForeground, undefined);
  assert.deepEqual(evaluateDriftRelaunch(idleLive({ isActiveTab: true }), HOST, absent, { evaluateManualPark }).protections, ['active-tab']);
});

test('a foreground deferral is not a relaunch attempt', () => {
  // This is the two-attempt budget. No harness drives the pass (see the note above), so pin
  // the contract in its own source: the only `S._driftAttempts.set(...)` sits AFTER the park attempt,
  // and the `!gate.ok` branch — where active-tab / recent-focus land — `continue`s before it.
  const source = extractFunctionSource(
    readLogicalSource(path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js')),
    '_runAgentBundleDriftPass',
    { sourcePath: path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js') },
  ).text;
  const gateRefusal = source.indexOf('if (!gate.ok)');
  const attemptWrite = source.indexOf('S._driftAttempts.set(');
  assert.ok(gateRefusal >= 0, 'the gate refusal branch must be present');
  assert.ok(attemptWrite > gateRefusal, 'the attempt budget is written only after the gate was passed');
  assert.equal((source.match(/S\._driftAttempts\.set\(/g) || []).length, 1, 'there is exactly one attempt write');
  const deferral = source.slice(gateRefusal, attemptWrite);
  assert.ok(deferral.includes('continue;'), 'a deferred relaunch leaves the loop before any attempt accounting');
  assert.equal(/S\._driftAttempts\.(set|delete)\(/.test(deferral), false, 'a deferral never touches the two-attempt budget');
  assert.equal(/S\._driftAttempts/.test(deferral), false, 'not even a read of it on the deferral path');
});
