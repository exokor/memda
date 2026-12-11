'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  evaluateTurnStall,
  shouldAutoNudgeStalledTurn,
} = require('../lib/turn-stall-policy');
const {
  turnOutputQuietBackstopDecision,
  TURN_OUTPUT_QUIET_BACKSTOP_MS,
} = require('../lib/turn-output-quiet-backstop');

const WINDOW = TURN_OUTPUT_QUIET_BACKSTOP_MS;
const NOW = 2_000_000_000_000;
const base = {
  now: NOW,
  turnOpenAt: NOW - (WINDOW * 3),
  lastPtyAt: NOW - (WINDOW + 1),
  lastBusyAt: NOW - (WINDOW + 1),
  lastHookAt: NOW - (WINDOW + 1),
  lastTranscriptGrowthAt: NOW - (WINDOW + 1),
  thresholdMs: WINDOW,
  processAlive: true,
  stallVerdictEnabled: true,
};

const root = path.join(__dirname, '..');
const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const telemetrySource = fs.readFileSync(path.join(root, 'lib', 'telemetry-receiver.js'), 'utf8');
const clientSource = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');

function functionSlice(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  const paramsStart = source.indexOf('(', start);
  let parenDepth = 0;
  let paramsEnd = -1;
  for (let index = paramsStart; index < source.length; index += 1) {
    if (source[index] === '(') parenDepth += 1;
    else if (source[index] === ')' && --parenDepth === 0) {
      paramsEnd = index;
      break;
    }
  }
  assert.ok(paramsEnd >= 0, `unterminated parameter list for ${name}`);
  const open = source.indexOf('{', paramsEnd);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`unterminated function ${name}`);
}

test('fresh progress from every evidence source rearms the stall deadline', () => {
  for (const field of ['lastPtyAt', 'lastBusyAt', 'lastHookAt', 'lastTranscriptGrowthAt']) {
    const decision = evaluateTurnStall({ ...base, [field]: NOW - 30_000 });
    assert.equal(decision.action, 'rearm', field);
    assert.equal(decision.remainingMs, WINDOW - 30_000, field);
  }
});

test('a live process with an open turn and stale evidence becomes stalled', () => {
  const decision = evaluateTurnStall(base);
  assert.equal(decision.action, 'stall');
  assert.equal(decision.quietMs, WINDOW + 1);
  assert.deepEqual(decision.evidenceAges, {
    pty: WINDOW + 1,
    busy: WINDOW + 1,
    hook: WINDOW + 1,
    transcript: WINDOW + 1,
  });
});

test('the threshold boundary is inclusive and one millisecond before it rearms', () => {
  assert.equal(evaluateTurnStall({ ...base, lastHookAt: NOW - WINDOW }).action, 'stall');
  assert.equal(evaluateTurnStall({ ...base, lastHookAt: NOW - WINDOW + 1 }).action, 'rearm');
});

test('a missing process takes the close path instead of becoming stalled', () => {
  assert.equal(evaluateTurnStall({ ...base, processAlive: false }).action, 'close');
});

test('flag-off is bit-identical to the legacy fire/rearm decision', () => {
  let seed = 0x7f4a7c15;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 500; i++) {
    const age = Math.floor(random() * WINDOW * 2);
    const lastLivenessAt = random() < 0.05 ? 0 : NOW - age;
    const windowMs = 60_000 + Math.floor(random() * WINDOW);
    const legacy = turnOutputQuietBackstopDecision({
      enabled: true,
      hasLifecycle: true,
      isMemda: false,
      activeTurnOpen: true,
      waitingForInput: false,
      exited: false,
      intentionalKill: false,
      lastLivenessAt,
      now: NOW,
      windowMs,
    });
    const next = evaluateTurnStall({
      now: NOW,
      turnOpenAt: 0,
      lastPtyAt: lastLivenessAt,
      lastBusyAt: 0,
      lastHookAt: 0,
      lastTranscriptGrowthAt: 0,
      thresholdMs: windowMs,
      processAlive: true,
      stallVerdictEnabled: false,
    });
    assert.deepEqual(next, legacy.action === 'fire'
      ? {
          action: 'close',
          quietMs: lastLivenessAt > 0 ? NOW - lastLivenessAt : windowMs,
        }
      : legacy);
  }
});

test('auto-nudge requires 2x quiet, pending input, and an unused per-turn allowance', () => {
  const stalledAt = NOW - WINDOW;
  const input = {
    now: NOW,
    stalledAt,
    thresholdMs: WINDOW,
    hasPendingInput: true,
    alreadyNudged: false,
    enabled: true,
  };
  assert.equal(shouldAutoNudgeStalledTurn({ ...input, now: NOW - 1 }), false);
  assert.equal(shouldAutoNudgeStalledTurn(input), true);
  assert.equal(shouldAutoNudgeStalledTurn({ ...input, hasPendingInput: false }), false);
  assert.equal(shouldAutoNudgeStalledTurn({ ...input, alreadyNudged: true }), false);
  assert.equal(shouldAutoNudgeStalledTurn({ ...input, enabled: false }), false);
});

test('timer churn can surface once and auto-nudge at most once per turn', () => {
  let stalledAt = 0;
  let nudged = false;
  let stallEvents = 0;
  let injections = 0;
  for (let tick = 0; tick < 200; tick += 1) {
    const now = NOW + tick * 1000;
    const verdict = evaluateTurnStall({ ...base, now });
    if (verdict.action === 'stall' && !stalledAt) {
      stalledAt = now;
      stallEvents += 1;
    }
    if (shouldAutoNudgeStalledTurn({
      now,
      stalledAt,
      thresholdMs: 60_000,
      hasPendingInput: true,
      alreadyNudged: nudged,
      enabled: true,
    })) {
      nudged = true;
      injections += 1;
    }
  }
  assert.equal(stallEvents, 1);
  assert.equal(injections, 1);
});

test('server auto-nudge state permits exactly one ESC across repeated checks', () => {
  const injections = [];
  const diagnostics = [];
  const sandbox = {
    Date,
    TURN_OUTPUT_QUIET_BACKSTOP_MS: 60_000,
    STALL_AUTO_INTERRUPT: true,
    shouldAutoNudgeStalledTurn,
    _turnStallHasPendingInput: () => true,
    _injectSessionInterrupt: (session, source) => { injections.push({ session, source }); return { ok: true }; },
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    _queueAutosendDirtySessions: new Set(),
  };
  require('node:vm').runInNewContext(
    `${functionSlice(serverSource, '_maybeAutoNudgeStalledTurn')}\nthis.nudge = _maybeAutoNudgeStalledTurn;`,
    sandbox,
  );
  const session = { id: 'nudge-1', _turnStalledAt: NOW - 60_000 };
  for (let i = 0; i < 200; i += 1) sandbox.nudge(session, NOW + i);
  assert.equal(injections.length, 1);
  assert.equal(injections[0].source, 'auto-nudge');
  assert.equal(diagnostics.filter((entry) => entry.event === 'stall-auto-nudge').length, 1);
  assert.doesNotMatch(functionSlice(serverSource, '_turnStallHasPendingInput'), /_turnHeldInputClients/);
  assert.doesNotMatch(functionSlice(serverSource, '_turnStallHasPendingInput'), /_lifecycleDraftClients/);
  const draftCase = serverSource.slice(
    serverSource.indexOf("case 'lifecycle-draft':"),
    serverSource.indexOf("case 'wake-tui-painted':"),
  );
  assert.doesNotMatch(draftCase, /resumeHeld/);
});

test('server progress evidence stamps hooks and transcript growth without a second stat pass', () => {
  const permissionsSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'permissions.js'), 'utf8');
  const approvalRoute = permissionsSource.slice(
    permissionsSource.indexOf('function handleApprovalHook'),
    permissionsSource.indexOf('function handleRecord'),
  );
  assert.match(approvalRoute, /markServerSessionHookActivity\(session,/);
  assert.match(telemetrySource, /onHookActivityFn/);
  assert.match(functionSlice(telemetrySource, 'hookClaude'), /onHookActivityFn\?\.\(sess,/);

  const refresh = functionSlice(serverSource, '_refreshHeartbeatTokenFileInfo');
  assert.match(refresh, /_observeHeartbeatTranscriptGrowth/);
  const growth = functionSlice(serverSource, '_observeHeartbeatTranscriptGrowth');
  assert.match(growth, /transcript-growth/);
  assert.match(growth, /_lastTranscriptSize/);
  assert.equal((refresh.match(/_statFilesOffThread\(/g) || []).length, 1);
});

test('transcript growth stamps only an open turn and only on size increase', () => {
  const calls = [];
  const sandbox = {
    _recordStatusEvidence: () => null,
    _observeTranscriptGrowth: () => null,
    STATUS_EVIDENCE: {},
    _markServerSessionTurnEvidence: (session, observedAt, source) => calls.push({ session, observedAt, source }),
  };
  require('node:vm').runInNewContext(
    `${functionSlice(serverSource, '_observeHeartbeatTranscriptGrowth')}\nthis.observe = _observeHeartbeatTranscriptGrowth;`,
    sandbox,
  );
  const session = { id: 'growth-1', _activeTurnOpen: false, _lastTranscriptSize: 10 };
  assert.equal(sandbox.observe(session, 20, NOW), false);
  assert.equal(session._lastTranscriptGrowthAt, undefined);
  session._activeTurnOpen = true;
  assert.equal(sandbox.observe(session, 20, NOW + 1), false);
  assert.equal(sandbox.observe(session, 21, NOW + 2), true);
  assert.equal(session._lastTranscriptGrowthAt, NOW + 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].source, 'transcript-growth');
});

test('server stall path surfaces once, never kills, and projects the first-class verdict', () => {
  // The legacy evaluateTurnStall body of the backstop and the `stalled:output-quiet` spine branch are
  // deleted. The timer only wakes the ledger; the runtime's fireStallBackstop surfaces the stalled verdict once.
  const fire = functionSlice(serverSource, '_fireOrRearmTurnOutputQuietBackstop');
  assert.match(fire, /_fireLedgerStallBackstop\(session, now\)/);
  assert.doesNotMatch(fire, /evaluateTurnStall|\.kill\(|SIGTERM|SIGKILL/);
  const runtimeSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-status-runtime.js'), 'utf8');
  const stall = runtimeSource.slice(runtimeSource.indexOf('function fireStallBackstop'), runtimeSource.indexOf('function observeTranscriptBoundary'));
  assert.match(stall, /v\.status === 'stalled'/);
  assert.match(stall, /turn-stalled/);
  assert.match(stall, /_turnStalledAt/);
  assert.match(stall, /d\.maybeAutoNudge/);
  assert.doesNotMatch(stall, /\.kill\(|SIGTERM|SIGKILL/);
  assert.match(functionSlice(serverSource, '_mapLiveStatusToPhase'), /case 'stalled': return 'needs_you'/);
  assert.doesNotMatch(serverSource, /stalled:output-quiet|_turnStallProjection/);

  for (const name of ['_sessionPayload', '_heartbeatProjection']) {
    const projection = functionSlice(serverSource, name);
    assert.match(projection, /stalledQuietMs/);
    assert.match(projection, /stalledAt/);
    assert.match(projection, /activeTurnOpen = !!stallProjection/);
  }
});

test('one interrupt primitive owns local, HTTP, and remote cancellation', () => {
  const interrupt = functionSlice(serverSource, '_injectSessionInterrupt');
  assert.match(interrupt, /data: '\\x1b'/);
  assert.doesNotMatch(interrupt, /\.kill\(|SIGTERM|SIGKILL/);
  // 'interrupt-session' moved out of server.js's switch
  // into lib/ws/input.js (handleInterruptSession) -- verbatim, `ws` -> `ctx.ws`.
  const inputSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'input.js'), 'utf8');
  assert.match(inputSource, /function handleInterruptSession/);
  assert.match(inputSource, /_deps\._injectSessionInterrupt\(session, 'ui'\)/);
  // The HTTP interrupt route moved verbatim into
  // lib/api/sessions.js (registered via registerApiRoutes); the injection
  // primitive itself stays in server.js and is threaded in as a dep.
  const sessionsApiSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'api', 'sessions.js')));
  assert.match(sessionsApiSource, /sessions\/([^)]*)interrupt/);
  assert.match(sessionsApiSource, /_deps\._injectSessionInterrupt\(_deps\.getSession\(sessionId\), 'api'\)/);
  // The remote interrupt call moved with handleRemoteApi into lib/api/remote-sessions.js.
  const remoteSessionsSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'api', 'remote-sessions.js')));
  assert.match(remoteSessionsSource, /_deps\._injectSessionInterrupt\(session, 'remote'/);
  assert.equal((serverSource.match(/data: '\\x1b'/g) || []).length, 1);
});

test('client exposes explicit stalled recovery without a hidden flush path', () => {
  const coldKeyGate = clientSource.slice(
    clientSource.indexOf('const isColdEscape'),
    clientSource.indexOf("if (_terminalSkillHandleKeyEvent", clientSource.indexOf('const isColdEscape')),
  );
  // The gate asks the ONE renderer (server stalled verdict), not a copied _serverPhaseReason.
  assert.match(coldKeyGate, /getSessionStatus\(keySession\)\.stalled/);
  assert.match(coldKeyGate, /_interruptStalledSession/);
  assert.match(functionSlice(clientSource, '_showTabContextMenu'), /Interrupt \(send Esc\)/);
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'js', 'session-phase.js'), 'utf8'), /'Stalled'/);
  assert.equal((functionSlice(clientSource, '_interruptStalledSession').match(/_flushPendingResumeInput/g) || []).length, 0,
    'interrupt actions must never trigger delayed prompt delivery');
  assert.doesNotMatch(clientSource, /_pendingResumeInput|_flushPendingResumeInput/);
});

// ---- The heartbeat row carries the ledger fields, legacy fields
// keep their names and values, and verdictAt is monotonic without defeating change-only delivery.
{


  function verdict(over = {}) {
    return {
      status: 'running', reason: 'turn:hook-start', since: 900, verdictAt: 1000, leaseUntil: 0,
      turn: { open: true, authoritative: true, source: 'hook-start', startedAt: 900, interrupting: false },
      lastAgentOutputAt: 950, lastAgentEvidenceAt: 960, lastCpuActiveAt: 0, lastViewerOutputAt: 0, lastUserInputAt: 0,
      evidenceAges: { agentOutput: 50, agentEvidence: 40, cpu: null, viewerOutput: null, userInput: null },
      ...over,
    };
  }

  function load(spine) {
    const memo = new Map();
    const ctx = {
      JSON,
      _statusLedgerTick: () => {},
      _standupLiveStatusWithReasonForSession: spine,
      _isServerWaitingForInput: () => false,
      _serverObservedTimeMs: (v) => v || 0,
      _sessionHasOpenTurn: () => false,
      _activeTurnObservedMs: (v) => v || 0,
      _isRestoreInterruptedSession: () => false,
      waitProjection: require('../lib/session-wait-projection').waitProjection,
      _approvalAttentionFrame: () => ({ seq: 0, state: null }),
      _sessionPhaseProjection: () => null,
      _heartbeatAgentType: () => 'claude',
      _heartbeatTokenSummaryMemoized: () => null,
      _heartbeatProjectionMemo: memo,
    };
    require('node:vm').runInNewContext(`${functionSlice(serverSource, '_heartbeatProjection')}\nthis.project = _heartbeatProjection;`, ctx);
    return { project: ctx.project, memo };
  }

  const session = { id: 's1', lastPtyActivity: 500, lastActivity: 600, createdAt: 100, _activeTurnSource: 'hook-start', _activeTurnStartedAt: 900 };

  test('ledger row carries verdictAt, leaseUntil, lastAgentOutputAt, evidenceAges, turnSource', () => {
    const v = verdict({ leaseUntil: 0 });
    const { project } = load(() => ({ status: 'running', reason: v.reason, verdict: v }));
    const row = project(session, 1000, new Map());
    assert.equal(row.verdictAt, 1000);
    assert.equal(row.leaseUntil, 0);
    assert.equal(row.lastAgentOutputAt, 950);
    assert.deepEqual(row.evidenceAges, v.evidenceAges);
    assert.equal(row.turnSource, 'hook-start');
    assert.equal(row.activeTurnOpen, true);
  });

  test('legacy fields keep their names and values', () => {
    const v = verdict();
    const { project } = load(() => ({ status: 'running', reason: v.reason, verdict: v }));
    const row = project(session, 1000, new Map());
    assert.equal(row.state, 'active');
    assert.equal(row.status, 'running');
    assert.equal(row.statusReason, 'turn:hook-start');
    assert.equal(row.status_reason, 'turn:hook-start');
    assert.equal(row.active_turn_open, true);
    assert.equal(row.activeTurnStartedAt, 900);
    assert.equal(row.active_turn_started_at, 900);
    assert.equal(row.activeTurnSource, 'hook-start');
    assert.equal(row.active_turn_source, 'hook-start');
    assert.equal(row.stalled, false);
    assert.equal(row.waitingForInput, false);
    assert.equal(row.statusTimestamp, 1000);
    assert.equal(row.ts, 500);
  });

  test('a probable-running row exposes its lease', () => {
    const v = verdict({ reason: 'probable:submit', leaseUntil: 6000, turn: { open: true, authoritative: false, source: 'submit', startedAt: 1000, interrupting: false } });
    const { project } = load(() => ({ status: 'running', reason: v.reason, verdict: v }));
    const row = project(session, 1000, new Map());
    assert.equal(row.leaseUntil, 6000);
    assert.equal(row.turnSource, 'submit');
  });

  test('a stalled verdict projects stalled/stalledAt/stalledQuietMs and keeps the turn open', () => {
    const v = verdict({ status: 'stalled', reason: 'stalled:no-agent-evidence', since: 5000, evidenceAges: { agentOutput: 700000, agentEvidence: 650000, cpu: null, viewerOutput: null, userInput: null } });
    const { project } = load(() => ({ status: 'stalled', reason: v.reason, verdict: v }));
    const row = project(session, 1000, new Map());
    assert.equal(row.stalled, true);
    assert.equal(row.stalledAt, 5000);
    assert.equal(row.stalledQuietMs, 650000);
    assert.equal(row.activeTurnOpen, true);
  });

  test('verdictAt is monotonic and an unchanged verdict is still deduped (verdictAt/evidenceAges are not in the signature)', () => {
    let now = 1000;
    const { project, memo } = load(() => ({ status: 'idle', reason: 'idle:hook-stop', verdict: verdict({ status: 'idle', reason: 'idle:hook-stop', turn: null, verdictAt: now, evidenceAges: { agentOutput: now, agentEvidence: now, cpu: null, viewerOutput: null, userInput: null } }) }));
    const staged1 = new Map();
    const first = project(session, now, staged1);
    assert.ok(first, 'first sighting is delivered');
    memo.set(session.id, staged1.get(session.id));
    now = 4000;
    const staged2 = new Map();
    const second = project(session, now, staged2);
    assert.equal(second, null, 'same verdict, later verdictAt/evidenceAges -> no new row');
    assert.ok(staged2.get(session.id).payload.verdictAt > first.verdictAt, 'the staged payload (keepalive source) carries the newer verdictAt');
    assert.equal(staged2.get(session.id).payload.statusTimestamp, 4000);
  });

  test('without a ledger verdict (flag off / resuming shim) the new fields are absent', () => {
    const { project } = load(() => ({ status: 'idle', reason: 'idle:live-terminal' }));
    const row = project(session, 1000, new Map());
    assert.equal('verdictAt' in row, false);
    assert.equal('evidenceAges' in row, false);
    assert.equal(JSON.parse(JSON.stringify(row)).leaseUntil, undefined);
  });
}

// ---- Delivery fix: list row carries the ledger fields; every heartbeat frame carries serverNow ----
{
  const rt = require('../lib/session-status-runtime');
  test('list row fields: statusReason, verdictAt, leaseUntil, lastAgentOutputAt, turnSource', () => {
    const v = { verdictAt: 5000, leaseUntil: 9000, lastAgentOutputAt: 4000, turn: { source: 'submit' }, evidenceAges: { agentOutput: 1000 } };
    assert.deepEqual(rt.rowFields(v, 'probable:submit'), {
      statusReason: 'probable:submit', status_reason: 'probable:submit', verdictAt: 5000, leaseUntil: 9000,
      lastAgentOutputAt: 4000, turnSource: 'submit', evidenceAges: { agentOutput: 1000 },
    });
    assert.deepEqual(rt.rowFields(null, 'idle:live-terminal'), { statusReason: 'idle:live-terminal', status_reason: 'idle:live-terminal' });
    assert.match(functionSlice(serverSource, '_sessionPayload'), /\.\.\.statusRuntime\.rowFields\(ledgerVerdict, liveResult && liveResult\.reason\)/);
  });

  test('the heartbeat ticks time-driven verdicts before taking the dirty batch; the worker stamps serverNow on both frame kinds', () => {
    const run = functionSlice(serverSource, '_runLiveStatusHeartbeat');
    assert.ok(run.indexOf('timeDrivenTick(sessions.values(), now)') > 0);
    assert.ok(run.indexOf('timeDrivenTick') < run.indexOf('takeBatch'));
    const worker = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'workers', 'read-pool-worker.js')));
    const op = worker.slice(worker.indexOf("case 'serializeHeartbeatDelta'"), worker.indexOf("case 'loadBroadcastPayloadRows'"));
    assert.equal((op.match(/serverNow: Number\(payload\.now\) \|\| 0/g) || []).length, 2);
  });
}
