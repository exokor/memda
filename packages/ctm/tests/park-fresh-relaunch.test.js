'use strict';
// @test-inputs: ../lib/session-lifecycle.js ../lib/ws/lifecycle.js ../lib/lead-model-switch/ ../lib/lead-model-switch-runtime.js ../lib/opencode-launch-model.js ../server/parts/27-state-sync.js
// A never-prompted Claude/Codex
// lead relaunches fresh instead of failing a resume. This file covers:
//   (a) the pure rules of lib/park-fresh-relaunch.js, table-driven;
//   (b) actual extracted park preparation/refusal/restore-selection branches, with controlled
//       dependencies and no provider process or source IO.
// Same style as tests/restore-prepare-retry.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');
const walk = require('acorn-walk');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { evaluatePark, evaluateManualPark } = require('../lib/session-lifecycle');
const { resumeTranscriptPaths } = require('../lib/resume-transcript-stat');
const { drainDeferredInputs, enqueueDeferredInput } = require('../lib/deferred-input-generation');
const { freshRelaunchArgs, parkFindsNothingToResume, planFreshRelaunch } = require('../lib/park-fresh-relaunch');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// parkSession + its five private helpers moved VERBATIM out of server.js into
// lib/session-park.js, where they read server.js bindings as `_deps.<name>`; append the module
// with that seam prefix stripped so the extractFunctionSource anchors below still resolve against
// the moved bodies. Every assertion is unchanged.
const SERVER_SOURCE = readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");
const serverFunction = (name) => extractFunctionSource(SERVER_SOURCE, name, { sourcePath: SERVER_PATH }).text;
class LifecycleTestDate extends Date { static now() { return 3_600_000; } }

function preparedTranscript({ size = 17, missing = false } = {}) {
  const filePath = '/fixture/park-tab.jsonl';
  const candidates = [filePath];
  return { candidates, codexRolloutPath: '',
    rows: new Map([[filePath, { path: filePath, state: missing ? 'missing' : 'plain', exists: !missing,
      size: missing ? 0 : size, mtimeMs: 1000, birthtimeMs: 1 }]]),
    transcript: { filePath, candidates, size: missing ? 0 : size, mtimeMs: 1000, modifiedAt: '', missing, unknown: false } };
}

function preparedEmptyFreshTranscript() {
  return { rows: new Map(), candidates: [], codexRolloutPath: '',
    transcript: { filePath: '', size: 0, mtimeMs: 0, modifiedAt: '', missing: true, unknown: false, candidates: [] } };
}

// Execute the actual park function only through its preparation/early-refusal paths. No
// process signals, timers, server initialization or copied park implementation are involved.
function parkHarness({ prepared = preparedTranscript(), prepare, ladder, snapshot,
  agentType = 'claude', resumeId = 'resume-id' } = {}) {
  const calls = { metadata: [], physical: [], snapshots: [], signals: [], drops: [], writes: [], diagnostics: [] };
  const live = { id: 'park-tab', cmd: agentType, cwd: '/project', _providerId: agentType,
    _claudeSessionId: agentType === 'claude' ? resumeId : '',
    _providerResumeId: agentType === 'codex' ? resumeId : '', _launchPlanGeneration: 3, ptyProcess: { pid: 42 }, _lifecycleState: 'live',
    clients: [], createdAt: 1, fileSize: 9, lastMeaningfulActivityAt: 1, lastPtyActivity: 0 };
  const sessions = new Map([[live.id, live]]);
  const context = {
    Date: LifecycleTestDate, Promise, Set, Map, resumeTranscriptPaths, console: { log() {}, warn() {}, error() {} }, sessions,
    getSession: (id) => sessions.get(id),
    _lifecycleConfig: { parkJournal: false, idleParkAfterMs: 0, parkPreSignalGraceMs: 0, busyTruth: false, idleFloor: false },
    _lifecyclePressure: { level: 'normal' },
    _lifecycleJournalHost: () => ({}), _lifecycleJournalGate: () => ({}), createParkAttemptRecorder: () => () => false,
    sessionPolicy: () => ({ parkable: true }), _connectedLifecycleClientCount: () => 1,
    _sessionLifecycleView: (s) => ({ id: s.id, state: s._lifecycleState, resumable: true, liveStatus: 'idle',
      queueDepth: 0, createdAt: 1, lastMeaningfulActivityAt: 1, lastPtyOutputAt: 0, pinned: !!s._lifecyclePinned }),
    evaluatePark, evaluateManualPark,
    // The REAL park body now reads the agent's
    // composer row before each decision. The harness mirror shows an empty Claude composer row
    // (`❯ ` parses to composerDraftVerdict -> empty), so no draft protection is added.
    readComposerDraft: require('../lib/park-composer-draft').readComposerDraft,
    _getHeadlessRows: async () => [{ text: '❯ ', wrapped: false, dim: false }],
    detectAgentType: (cmd) => cmd === 'codex' ? 'codex' : 'claude', canResumeAgent: () => true,
    getResumeSpec: () => resumeId ? { cmd: agentType, args: ['--resume', resumeId] } : null,
    _heartbeatTokenPath: () => prepared.candidates[0],
    dbModule: { getStartupTask: () => ({ cmd: agentType, args: [] }), getDbPath: () => 'fixture.db' },
    SESSION_TRANSCRIPT_TRASH_ROOT: '/fixture/trash',
    recordSessionDiagnostic: (...args) => calls.diagnostics.push(args),
    _mainTranscriptReads: { statPaths: async (paths) => new Map(paths.map((p) => [p,
      prepared.rows.get(p) || { path: p, state: 'missing', exists: false, size: 0, mtimeMs: 0, birthtimeMs: 0 }])) },
    _codexRolloutInfo: () => { assert.fail('lifecycle planning must not synchronously discover Codex rollouts'); },
    _lifecycleProcessGroupId: () => 42,
    // The SAME canonical model runtime the real server injects. It is inert for every case
    // that OMITS the source-generation precondition (legacy park behaviour) and is the only owner
    // authority for a case that supplies one.
    _codingSessionModelRuntime: require('../lib/coding-session-model-runtime').createCodingSessionModelRuntime({
      getSession: (id) => sessions.get(id), requestOwner: async () => ({ revision: 0, intent: null }),
    }),
    // The ONE pure canonical park precondition the real park body calls.
    matchesSessionModelParkPrecondition: require('../lib/session-model-action-preconditions').matchesSessionModelParkPrecondition,
    _snapshotSessionScrollbackToFile: async (id) => { calls.snapshots.push(id); return snapshot ? snapshot(id) : false; },
    _readScrollbackSnapshotForRestoreAsync: async () => ({}),
    _signalLifecycleProcessGroup: (...args) => { calls.signals.push(args); assert.fail('early-refusal harness must never signal'); },
    _writeLifecyclePty: (...args) => calls.writes.push(args), _promoteDeferredRuntimeInputs() {}, drainDeferredInputs,
    _recordRuntimeInputOutcome: (s, entry, outcome, reason) => calls.drops.push({ id: entry.clientMessageId, outcome, reason }),
    promptSubmissionContract: { buildInputDroppedPayload: (entry, reason) => ({ ...entry, reason }) },
    broadcastToSession() {}, broadcastSessionList() {},
    clearTimeout() {}, setTimeout: () => { assert.fail('early-refusal harness must not wait on lifecycle timers'); },
    require: (name) => {
      if (name === './lib/park-fresh-relaunch') return { planFreshRelaunch };
      if (name === './lib/resume-from-store-client') return { resolveResumeRungOffThread: ladder || (async () => ({ rung: 'fresh' })) };
      if (name === './lib/deferred-restore-attempt') return require('../lib/deferred-restore-attempt');
      throw new Error(`unexpected lifecycle dependency: ${name}`);
    },
  };
  context._prepareLifecycleTranscript = async (s) => {
    calls.metadata.push({ parking: !!s._parking, state: s._lifecycleState, pty: s.ptyProcess });
    assert.equal(!!s._parking, false, 'no worker preparation is allowed after input lock');
    return prepare ? prepare(s) : prepared;
  };
  context._verifyLifecycleTranscriptPhysical = async (input) => { calls.physical.push(input); return input.transcript; };
  vm.createContext(context);
  // parkDecision now stamps the journal
  // view through lib/session-park.js's decisionJournalView, so the harness must carry that one pure
  // helper alongside the park bodies it already evaluates.
  const source = [serverFunction('_lifecycleResumeTarget'), serverFunction('_lifecycleTranscriptStat'), serverFunction('_waitForLifecycleExit'),
    serverFunction('_dropDeferredRuntimeInputs'), serverFunction('decisionJournalView'),
    serverFunction('parkSession'), 'this.park = parkSession;'].join('\n');
  vm.runInContext(source, context, { filename: 'server.js#parkSession-early-refusal' });
  return { context, session: live, sessions, calls, run: () => context.park(live.id, { manual: true }) };
}

function restoreSpecFromActualPark({ freshSpec, resumeSpec, transcriptAfter }) {
  const source = serverFunction('parkSession');
  const ast = acorn.parse(source, { ecmaVersion: 'latest' });
  let initializer;
  walk.simple(ast, { VariableDeclarator(node) {
    if (node.id.type === 'Identifier' && node.id.name === 'restoreSpec') initializer = source.slice(node.init.start, node.init.end);
  } });
  assert.ok(initializer, 'actual park restoreSpec initializer must remain observable');
  return vm.runInNewContext(initializer, { freshSpec, resumeSpec, transcriptAfter });
}

// ---------------------------------------------------------------- freshRelaunchArgs

test('freshRelaunchArgs table', () => {
  const sessionId = 'tab-1';
  const cases = [
    // [label, input, expected]
    ['Claude empty stored args, resumeId == sessionId -> []',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: [] }, sessionCmd: 'claude', sessionId, resumeId: sessionId },
      { cmd: 'claude', args: [] }],
    ['Claude resumeId != sessionId appends --session-id',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: [] }, sessionCmd: 'claude', sessionId, resumeId: 'resume-x' },
      { cmd: 'claude', args: ['--session-id', 'resume-x'] }],
    ['Claude args already carrying --session-id are kept',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: ['--session-id', 'x'] }, sessionCmd: 'claude', sessionId, resumeId: 'resume-x' },
      { cmd: 'claude', args: ['--session-id', 'x'] }],
    ['Claude --resume -> null',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: ['--resume', 'x'] }, sessionCmd: 'claude', sessionId, resumeId: 'r' },
      null],
    ['Claude -r -> null',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: ['-r', 'x'] }, sessionCmd: 'claude', sessionId, resumeId: 'r' },
      null],
    ['Claude --continue -> null',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: ['--continue'] }, sessionCmd: 'claude', sessionId, resumeId: 'r' },
      null],
    ['Claude -c -> null',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: ['-c'] }, sessionCmd: 'claude', sessionId, resumeId: 'r' },
      null],
    ['Codex resume subcommand -> null',
      { agentType: 'codex', storedTask: { cmd: 'codex', args: ['resume', 'x'] }, sessionCmd: 'codex', sessionId, resumeId: 'r' },
      null],
    ['Codex plain args -> same args',
      { agentType: 'codex', storedTask: { cmd: 'codex', args: ['-m', 'gpt-5.6-terra'] }, sessionCmd: 'codex', sessionId, resumeId: 'r' },
      { cmd: 'codex', args: ['-m', 'gpt-5.6-terra'] }],
    ['no stored task -> null',
      { agentType: 'claude', storedTask: null, sessionCmd: 'claude', sessionId, resumeId: 'r' },
      null],
    ['stored task args is not an array -> null',
      { agentType: 'claude', storedTask: { cmd: 'claude', args: null }, sessionCmd: 'claude', sessionId, resumeId: 'r' },
      null],
    ['cmd falls back to sessionCmd when storedTask.cmd is empty',
      { agentType: 'codex', storedTask: { cmd: '', args: ['-m', 'gpt'] }, sessionCmd: 'codex', sessionId, resumeId: 'r' },
      { cmd: 'codex', args: ['-m', 'gpt'] }],
  ];
  for (const [label, input, expected] of cases) {
    assert.deepEqual(freshRelaunchArgs(input), expected, label);
  }
});

test('freshRelaunchArgs never mutates the input array', () => {
  const stored = { cmd: 'claude', args: [] };
  const copy = stored.args.slice();
  const out = freshRelaunchArgs({ agentType: 'claude', storedTask: stored, sessionCmd: 'claude', sessionId: 'tab-1', resumeId: 'resume-x' });
  assert.deepEqual(stored.args, copy, 'storedTask.args is left untouched');
  assert.notEqual(out.args, stored.args, 'the returned args is a copy');
  assert.deepEqual(out.args, ['--session-id', 'resume-x']);
});

// ---------------------------------------------------------------- parkFindsNothingToResume

test('parkFindsNothingToResume rung table', async () => {
  const cases = [
    ['claude fresh -> true', 'claude', '/p/x.jsonl', 'fresh', true],
    ['claude native -> false', 'claude', '/p/x.jsonl', 'native', false],
    ['claude store -> false', 'claude', '/p/x.jsonl', 'store', false],
    ['claude trash -> false', 'claude', '/p/x.jsonl', 'trash', false],
    ['claude restore -> false', 'claude', '/p/x.jsonl', 'restore', false],
    ['codex fresh -> true', 'codex', '', 'fresh', true],
    ['gemini fresh -> false', 'gemini', '/p/x.jsonl', 'fresh', false],
  ];
  for (const [label, agentType, jsonlPath, rung, expected] of cases) {
    let called = 0;
    const got = await parkFindsNothingToResume({
      agentType, ctmSessionId: 's1', jsonlPath,
      resolveRung: async () => { called++; return { rung }; },
    });
    assert.equal(got, expected, label);
  }
});

test('Claude with an empty path is false and the ladder is never called', async () => {
  let called = 0;
  const got = await parkFindsNothingToResume({
    agentType: 'claude', ctmSessionId: 's1', jsonlPath: '',
    resolveRung: async () => { called++; return { rung: 'fresh' }; },
  });
  assert.equal(got, false);
  assert.equal(called, 0);
});

test('Codex with an empty path still asks the ladder with jsonlPath ""', async () => {
  let seen = null;
  const got = await parkFindsNothingToResume({
    agentType: 'codex', ctmSessionId: 's1', jsonlPath: '',
    resolveRung: async (input) => { seen = input; return { rung: 'fresh' }; },
  });
  assert.equal(got, true);
  assert.equal(seen.jsonlPath, '');
  assert.equal(seen.provider, 'codex');
});

// ---------------------------------------------------------------- planFreshRelaunch

test('a throwing ladder yields null and one park-fresh-check-failed diagnostic', async () => {
  const diags = [];
  const out = await planFreshRelaunch({
    session: { id: 's1', cmd: 'claude' },
    agentType: 'claude', resumeId: 'r',
    transcript: { filePath: '/p/x.jsonl' },
    storedTask: { cmd: 'claude', args: [] },
    resolveRung: async () => { throw new Error('pool inactive'); },
    diagnostic: (id, kind, detail) => diags.push({ id, kind, detail }),
  });
  assert.equal(out, null);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].id, 's1');
  assert.equal(diags[0].kind, 'park-fresh-check-failed');
  assert.match(diags[0].detail.message, /pool inactive/);
});

test('a Claude transcript with missing filePath falls back to candidates[0]', async () => {
  let seen = null;
  const out = await planFreshRelaunch({
    session: { id: 's1', cmd: 'claude' },
    agentType: 'claude', resumeId: 's1',
    transcript: { missing: true, filePath: '', candidates: ['/p/x.jsonl'] },
    storedTask: { cmd: 'claude', args: [] },
    resolveRung: async (input) => { seen = input; return { rung: 'fresh' }; },
    diagnostic: () => {},
  });
  assert.equal(seen.jsonlPath, '/p/x.jsonl');
  assert.deepEqual(out, { cmd: 'claude', args: [] });
});

test('a rung other than fresh yields null', async () => {
  const out = await planFreshRelaunch({
    session: { id: 's1', cmd: 'claude' },
    agentType: 'claude', resumeId: 'r',
    transcript: { filePath: '/p/x.jsonl' },
    storedTask: { cmd: 'claude', args: [] },
    resolveRung: async () => ({ rung: 'native' }),
    diagnostic: () => {},
  });
  assert.equal(out, null);
});

test('a Claude empty transcript path short-circuits, ladder not called', async () => {
  let called = 0;
  const out = await planFreshRelaunch({
    session: { id: 's1', cmd: 'claude' },
    agentType: 'claude', resumeId: 'r',
    transcript: { missing: true, filePath: '', candidates: [] },
    storedTask: { cmd: 'claude', args: [] },
    resolveRung: async () => { called++; return { rung: 'fresh' }; },
    diagnostic: () => {},
  });
  assert.equal(out, null);
  assert.equal(called, 0);
});

test('actual park consults the existing fresh ladder before refusing a non-resumable session', async () => {
  let ladderCalls = 0;
  const h = parkHarness({ prepared: preparedTranscript({ missing: true }), ladder: async () => { ladderCalls += 1; return { rung: 'fresh' }; } });
  h.context.getResumeSpec = () => null;
  const result = await h.run();
  assert.equal(ladderCalls, 1);
  assert.equal(result.code, 'snapshot_unavailable', 'authorized fresh preparation reaches the existing snapshot refusal, not session_not_resumable');
  assert.deepEqual(h.calls.signals, []);
});

test('actual Codex park accepts a qualified empty candidate set as missing history', async () => {
  const h = parkHarness({ prepared: preparedEmptyFreshTranscript(), agentType: 'codex', resumeId: '' });
  const result = await h.run();
  assert.equal(result.code, 'snapshot_unavailable', 'the actual park advances past transcript checks into snapshot preparation');
  assert.deepEqual(h.calls.metadata.map((row) => row.parking), [false]);
  assert.deepEqual(h.calls.snapshots, ['park-tab']);
  assert.deepEqual(h.calls.signals, [], 'snapshot refusal still happens before TERM');
});

test('actual park held worker preparation leaves input lock, lifecycle state and PTY unchanged', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const prepared = preparedTranscript();
  const h = parkHarness({ prepare: () => { entered.resolve(); return release.promise; } });
  const originalPty = h.session.ptyProcess;
  const settled = h.run().then((result) => ({ result }), (error) => ({ error }));
  try {
    await entered.promise;
    assert.equal(!!h.session._parking, false);
    assert.equal(h.session._lifecycleState, 'live');
    assert.equal(h.session.ptyProcess, originalPty);
    assert.deepEqual(h.calls.signals, []);
    assert.deepEqual(h.calls.snapshots, []);
  } finally { release.resolve(prepared); }
  const outcome = await settled;
  if (outcome.error) throw outcome.error;
  assert.equal(outcome.result.code, 'snapshot_unavailable');
  assert.equal(h.calls.metadata.length, 1, 'no repeated worker request behind parking lock');
  assert.equal(!!h.session._parking, false);
});

test('actual park refuses changed lifetimes and newly protected sessions after held preparation', async (t) => {
  const mutations = [
    ['replacement', (h) => h.sessions.set(h.session.id, { ...h.session, ptyProcess: { pid: 99 } })],
    ['generation', (h) => { h.session._launchPlanGeneration += 1; }],
    ['provider', (h) => { h.session._providerId = 'codex'; }],
    ['agent', (h) => { h.session._claudeSessionId = 'different-agent'; }],
    ['resume', (h) => { h.session._providerResumeId = 'different-resume'; }],
    ['PTY', (h) => { h.session.ptyProcess = { pid: 99 }; }],
    ['cwd', (h) => { h.session.cwd = '/different'; }],
    ['command', (h) => { h.session.cmd = 'codex'; }],
    ['user protection', (h) => { h.session._lifecyclePinned = true; }],
    ['newer parking owner', (h) => { h.session._parking = true; h.session._parkingPromise = 'newer-owner'; h.session._lifecycleState = 'parking'; }],
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, async () => {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const h = parkHarness({ prepare: () => { entered.resolve(); return release.promise; } });
      const settled = h.run().then((result) => ({ result }), (error) => ({ error }));
      await entered.promise;
      mutate(h);
      release.resolve(preparedTranscript());
      const outcome = await settled;
      if (outcome.error) throw outcome.error;
      assert.equal(outcome.result.ok, false);
      assert.equal(outcome.result.statusCode, 409);
      assert.deepEqual(h.calls.snapshots, [], 'stale preparation must not enter snapshot/parking transaction');
      assert.deepEqual(h.calls.signals, []);
      if (name === 'newer parking owner') {
        assert.equal(h.session._parking, true);
        assert.equal(h.session._parkingPromise, 'newer-owner');
        assert.equal(h.session._lifecycleState, 'parking');
      }
    });
  }
});

test('actual park re-fences lifetime after the fresh-ladder await', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = parkHarness({ prepared: preparedTranscript({ missing: true }), ladder: () => { entered.resolve(); return release.promise; } });
  const settled = h.run().then((result) => ({ result }), (error) => ({ error }));
  await entered.promise;
  h.session._launchPlanGeneration += 1;
  release.resolve({ rung: 'fresh' });
  const outcome = await settled;
  if (outcome.error) throw outcome.error;
  assert.equal(outcome.result.statusCode, 409);
  assert.deepEqual(h.calls.snapshots, []);
  assert.deepEqual(h.calls.signals, []);
});

test('actual park worker unavailability refuses 503 before lock or signals', async () => {
  const h = parkHarness({ prepare: async () => { throw Object.assign(new Error('metadata unavailable'), { statusCode: 503 }); } });
  const result = await h.run();
  assert.equal(result.code, 'transcript_preparation_unavailable');
  assert.equal(result.statusCode, 503);
  assert.equal(!!h.session._parking, false);
  assert.equal(h.session._lifecycleState, 'live');
  assert.deepEqual(h.calls.signals, []);
  assert.deepEqual(h.calls.snapshots, []);
});

test('actual park re-fences lifetime after held physical verification while input remains unlocked', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const prepared = preparedTranscript();
  const h = parkHarness({ prepared });
  h.context._verifyLifecycleTranscriptPhysical = () => { entered.resolve(); return release.promise; };
  const settled = h.run().then((result) => ({ result }), (error) => ({ error }));
  try {
    const phase = await Promise.race([entered.promise.then(() => 'physical'), settled.then(() => 'finished')]);
    assert.equal(phase, 'physical', 'actual park must reach pre-lock physical verification');
    assert.equal(!!h.session._parking, false);
    assert.equal(h.session._lifecycleState, 'live');
    h.session._launchPlanGeneration += 1;
  } finally { release.resolve(prepared.transcript); }
  const outcome = await settled;
  if (outcome.error) throw outcome.error;
  assert.equal(outcome.result.statusCode, 409);
  assert.deepEqual(h.calls.snapshots, []);
  assert.deepEqual(h.calls.signals, []);
});

// The giant-rollout DIVERSION into the deleted SIGSTOP "frozen" state is gone. A
// >= 500 MB idle park now walks the one ladder every other park walks, straight to SIGTERM.
//
// The harness deliberately does NOT provide `_freezeLifecycleSession` / `shouldFreezeParkGiant`:
// the extracted parkSession only reaches the assertions below if it never calls them (an unknown
// identifier in the vm would reject with a ReferenceError instead of a recorded SIGTERM).
test('a >= 500 MB idle park reaches the SIGTERM kill ladder with zero freeze calls', async () => {
  const h = parkHarness({ prepared: preparedTranscript({ size: 600 * 1024 * 1024 }), snapshot: async () => true });
  // Stop the transaction AT the ladder's entry point: everything past the TERM is host-process
  // teardown (exit wait, SIGKILL escalation, placeholder creation, orphan audit) that this
  // harness does not model.
  const reachedTerm = new Error('reached-term-ladder');
  h.context._signalLifecycleProcessGroup = (session, signal, pgid) => {
    h.calls.signals.push({ signal, pgid });
    throw reachedTerm;
  };
  const outcome = await h.run().then(() => null, (error) => error);
  assert.equal(outcome, reachedTerm, 'a 600 MB idle park must reach the TERM signal');
  assert.deepEqual(h.calls.signals, [{ signal: 'SIGTERM', pgid: 42 }], 'exactly one signal: SIGTERM');
  assert.equal(h.calls.metadata.length, 1, 'the prepared rollout size is reused, never re-requested');
  assert.equal(h.session._lifecycleState, 'parking', 'the park is in its ordinary transaction, never a frozen state');
  assert.equal(h.session._freezePgid, undefined, 'no process-group freeze is armed');
  assert.deepEqual(
    h.calls.diagnostics.filter(([, kind]) => String(kind).startsWith('giant-rollout-freeze')),
    [],
    'no giant-rollout freeze / freeze-fallback diagnostic is recorded',
  );
});

test('actual park accepts a PRESENT canonical generation 0 against a larger physical counter', async () => {
  const h = parkHarness({ snapshot: async () => false });
  h.session._modelProcessGeneration = 0;
  h.session._launchPlanGeneration = 12;
  const result = await h.context.park(h.session.id, { manual: true, sourceGeneration: 0,
    sourceProviderThreadId: 'resume-id' });
  assert.equal(result.code, 'snapshot_unavailable', JSON.stringify(result));
  assert.deepEqual(h.calls.snapshots, ['park-tab']);
  assert.deepEqual(h.calls.signals, [], 'a valid zero precondition never signals');
});

test('actual park keeps legacy behaviour when the source-generation precondition is OMITTED', async () => {
  const h = parkHarness({ snapshot: async () => false });
  h.session._launchPlanGeneration = 12;
  const result = await h.context.park(h.session.id, { manual: true });
  assert.equal(result.code, 'snapshot_unavailable', JSON.stringify(result));
  assert.deepEqual(h.calls.signals, []);
});

test('actual park re-fences the canonical owner after the held snapshot while the physical counter stays fixed', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const h = parkHarness({ snapshot: () => { entered.resolve(); return release.promise; } });
  h.session._modelProcessGeneration = 0;
  h.session._launchPlanGeneration = 12;
  const running = h.context.park(h.session.id, { manual: true, sourceGeneration: 0,
    sourceProviderThreadId: 'resume-id' });
  let result;
  try {
    // Surface an EARLY refusal/rejection immediately instead of waiting forever for a snapshot
    // boundary the guard never reaches.
    const first = await Promise.race([
      running.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
      entered.promise.then(() => ({ entered: true })),
    ]);
    assert.equal(first.entered, true,
      `the guard must reach the held snapshot boundary, not refuse earlier: ${JSON.stringify(first)}`);
    assert.equal(h.session._parking, true);
    // ONLY the canonical model generation moves; the object, PTY, provider thread and the generic
    // physical counter all stay exactly as captured.
    h.session._modelProcessGeneration = 1;
    release.resolve(true);
    result = await running;
  } finally { release.resolve(true); }
  assert.equal(result.code, 'park_owner_changed', JSON.stringify(result));
  assert.equal(result.statusCode, 409);
  assert.deepEqual(h.calls.signals, [], 'the replacement lifetime is never signalled');
  assert.deepEqual(h.calls.writes, []);
  assert.equal(h.session._launchPlanGeneration, 12);
  assert.equal(h.session.ptyProcess.pid, 42);
  assert.equal(h.session._parking, false);
});

test('actual park refuses a PRESENT source thread that disagrees with the canonical owner', async () => {
  const h = parkHarness({ snapshot: async () => false });
  h.session._modelProcessGeneration = 0;
  h.session._launchPlanGeneration = 12;
  const result = await h.context.park(h.session.id, { manual: true, sourceGeneration: 0,
    sourceProviderThreadId: 'another-thread' });
  assert.equal(result.code, 'park_owner_changed', JSON.stringify(result));
  assert.deepEqual(h.calls.snapshots, [], 'the guard refuses before any preparation');
  assert.deepEqual(h.calls.signals, []);
});

test('actual park refuses a PRESENT malformed source generation instead of defaulting it to legacy', async () => {
  for (const sourceGeneration of ['0', -1, 1.5, null, undefined, {}]) {
    const h = parkHarness({ snapshot: async () => false });
    h.session._modelProcessGeneration = 0;
    h.session._launchPlanGeneration = 12;
    const result = await h.context.park(h.session.id, { manual: true, sourceGeneration,
      sourceProviderThreadId: 'resume-id' });
    assert.equal(result.code, 'park_owner_changed', JSON.stringify({ sourceGeneration, result }));
    assert.deepEqual(h.calls.snapshots, [], String(sourceGeneration));
    assert.deepEqual(h.calls.signals, []);
  }
});

test('actual park refuses a canonical owner whose generation is missing even when a generic counter matches', async () => {
  const h = parkHarness({ snapshot: async () => false });
  delete h.session._modelProcessGeneration;
  h.session._launchPlanGeneration = 12;
  const result = await h.context.park(h.session.id, { manual: true, sourceGeneration: 12,
    sourceProviderThreadId: 'resume-id' });
  assert.equal(result.code, 'park_owner_changed', JSON.stringify(result));
  assert.deepEqual(h.calls.snapshots, []);
});

test('actual park restore selection prefers appeared history or unknown verification over an earlier fresh plan', () => {
  const freshSpec = { cmd: 'claude', args: [] };
  const resumeSpec = { cmd: 'claude', args: ['--resume', 'resume-id'] };
  assert.equal(restoreSpecFromActualPark({ freshSpec, resumeSpec, transcriptAfter: { missing: false, unknown: false } }), resumeSpec);
  assert.equal(restoreSpecFromActualPark({ freshSpec, resumeSpec, transcriptAfter: { missing: true, unknown: false } }), freshSpec);
  assert.equal(restoreSpecFromActualPark({ freshSpec, resumeSpec, transcriptAfter: { missing: true, unknown: true } }), resumeSpec);
});

test('actual park aborts a snapshot-held stale PTY/generation without signalling or replaying into the replacement', async () => {
  let release;
  let entered;
  const held = new Promise((resolve) => { release = resolve; });
  const barrier = new Promise((resolve) => { entered = resolve; });
  const h = parkHarness({ snapshot: () => { entered(); return held; } });
  const running = h.run();
  await barrier;
  assert.equal(h.session._parking, true);
  h.session._parkingInputQueue.push({ generation: h.session._parkingInputGeneration,
    data: 'queued', clientMessageId: 'queued' });
  const replacementPty = { pid: 43 };
  h.session.ptyProcess = replacementPty;
  h.session._launchPlanGeneration += 1;
  release(true);
  const result = await running;
  assert.equal(result.code, 'park_lifetime_changed');
  assert.equal(result.statusCode, 409);
  assert.deepEqual(h.calls.signals, []);
  assert.deepEqual(h.calls.writes, [], 'old deferred bytes must not reach the replacement PTY');
  assert.equal(h.session.ptyProcess, replacementPty);
  assert.equal(h.session._parking, false);
  assert.equal(h.session._parkingPromise, null);
  assert.equal(h.session._lifecycleInputInFlight, false);
  assert.equal(h.session._parkingInputQueue.length, 0);
  assert.deepEqual(h.calls.drops, [{ id: 'queued', outcome: 'refused', reason: 'park_generation_mismatch' }]);
});

test('actual park fences the held post-TERM physical check without touching a newer lifetime/transaction', async (t) => {
  const cases = [
    ['removed', (h) => h.sessions.delete(h.session.id)],
    ['replaced', (h) => h.sessions.set(h.session.id, { id: h.session.id, ptyProcess: { pid: 99 },
      _parking: true, _parkingPromise: 'new-owner', _parkingInputQueue: [{ clientMessageId: 'new-input' }] })],
    ['generation changed', (h) => { h.session._launchPlanGeneration += 1; }],
    ['identity changed', (h) => { h.session._claudeSessionId = 'new-identity'; }],
    ['different live PTY', (h) => { h.session.ptyProcess = { pid: 99 }; }],
    ['newer same-object transaction', (h) => {
      h.session._parkingPromise = 'new-owner';
      h.session._parkingInputQueue = [{ clientMessageId: 'new-input', generation: 99 }];
      h.session._lifecycleInputInFlight = true;
    }],
    ['unchanged captured identity with old PTY now null', () => {}, true],
  ];
  for (const [label, mutate, control] of cases) await t.test(label, async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const prepared = preparedTranscript({ missing: true });
    const h = parkHarness({ prepared, snapshot: async () => true });
    const authority = [];
    h.context.getResumeSpec = () => null;
    h.context.setTimeout = () => 'unused-timeout'; // Exit promise resolves; no real clock or timer runs.
    h.context.sessionInputAuthority = { observeProvider: (value) => authority.push(value) };
    h.context._destroySession = () => assert.fail('post-TERM stale check cannot destroy an ID-scoped current session');
    h.context._createDeferredRestoreSession = () => assert.fail('post-TERM stale check cannot create a placeholder');
    h.context._signalLifecycleProcessGroup = (s, signal, pgid) => {
      h.calls.signals.push({ signal, pgid });
      assert.equal(signal, 'SIGTERM');
      s._parkExitedAt = LifecycleTestDate.now();
      s.ptyProcess = null;
      // Actual enqueue is copy-on-append. Seed before the physical await so a newer
      // promise may replace the queue without letting the old attempt touch it.
      s._parkingInputQueue = enqueueDeferredInput(s._parkingInputQueue, 'old-input', s._parkingInputGeneration,
        { clientMessageId: 'old-input' });
      s._parkExitResolve({ exitedAt: s._parkExitedAt });
      return true;
    };
    h.context._verifyLifecycleTranscriptPhysical = async (input) => {
      h.calls.physical.push(input);
      if (h.calls.physical.length === 1) return input.transcript;
      entered.resolve();
      return release.promise;
    };
    const settled = h.run().then((result) => ({ result }), (error) => ({ error }));
    const reached = await Promise.race([entered.promise.then(() => true), settled.then(() => false)]);
    assert.equal(reached, true, 'actual park must reach the held post-TERM check');
    const oldTransition = h.session._parkingPromise;
    // While this attempt still owns the promise, cleanup must observe its CURRENT
    // queue, not a captured array. A newer owner instead permits only the pre-await
    // snapshot to be refused; no queue framework or deferred-delivery guarantee is added.
    // Structured parking input is already refused:'parked' by the actual input handler.
    h.session._parkingInputQueue = enqueueDeferredInput(h.session._parkingInputQueue, 'during-hold',
      h.session._parkingInputGeneration, { clientMessageId: 'during-hold' });
    mutate(h);
    const oldPromiseSuperseded = h.session._parkingPromise !== oldTransition;
    const newer = h.sessions.get(h.session.id);
    const newerQueue = newer?._parkingPromise === 'new-owner' ? newer._parkingInputQueue : null;
    release.resolve({ ...prepared.transcript, unknown: true });
    const outcome = await settled;
    assert.ifError(outcome.error);
    assert.equal(outcome.result.code, control ? 'transcript_verification_unavailable' : 'park_lifetime_changed');
    assert.equal(outcome.result.statusCode, control ? 503 : 409);
    assert.equal(await oldTransition, outcome.result, 'only the old parking transition must be completed');
    assert.deepEqual(h.calls.signals, [{ signal: 'SIGTERM', pgid: 42 }]);
    assert.deepEqual(h.calls.writes, []);
    assert.equal(authority.length, control ? 1 : 0, 'stale attempt must not update ID-scoped provider authority');
    const expectedIds = oldPromiseSuperseded ? ['old-input'] : ['old-input', 'during-hold'];
    assert.deepEqual(h.calls.drops.map(({ id, reason }) => ({ id, reason })), expectedIds.map((id) => ({ id,
      reason: control ? 'pty-missing' : 'park_generation_mismatch' })));
    if (newerQueue) {
      assert.equal(newer._parking, true);
      assert.equal(newer._parkingPromise, 'new-owner');
      assert.equal(newer._parkingInputQueue, newerQueue);
      assert.equal(newerQueue[0].clientMessageId, 'new-input');
    }
    if (!oldPromiseSuperseded) {
      assert.equal(h.session._parking, false);
      assert.equal(h.session._parkingPromise, null);
      assert.equal(h.session._lifecycleInputInFlight, false);
    }
  });
});

test('actual park fences a held process-group audit before ID-scoped exited authority', async (t) => {
  for (const label of ['replacement', 'newer same-object transaction']) await t.test(label, async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const h = parkHarness({ prepared: preparedTranscript({ missing: true }), snapshot: async () => true });
    const authority = [];
    h.context.getResumeSpec = () => null;
    h.context.setTimeout = (callback) => { callback(); return 'mock-timeout'; };
    h.context.sessionInputAuthority = { observeProvider: (value) => authority.push(value) };
    h.context._signalLifecycleProcessGroup = (s, signal, pgid) => {
      h.calls.signals.push({ signal, pgid });
      if (signal === 'SIGTERM') s._parkingInputQueue = enqueueDeferredInput(s._parkingInputQueue,
        'old-input', s._parkingInputGeneration, { clientMessageId: 'old-input' });
      return true;
    };
    h.context._auditParkedProcessGroup = async () => { entered.resolve(); return release.promise; };
    h.context._verifyLifecycleTranscriptPhysical = async (input) => {
      h.calls.physical.push(input);
      return h.calls.physical.length === 1 ? input.transcript : { ...input.transcript, unknown: true };
    };
    const settled = h.run().then((result) => ({ result }), (error) => ({ error }));
    assert.equal(await Promise.race([entered.promise.then(() => true), settled.then(() => false)]), true);
    const oldTransition = h.session._parkingPromise;
    let newer;
    if (label === 'replacement') {
      newer = { id: h.session.id, ptyProcess: { pid: 99 }, _lifecycleState: 'live',
        _parking: true, _parkingPromise: 'new-owner', _parkingInputQueue: [{ clientMessageId: 'new-input' }] };
      h.sessions.set(newer.id, newer);
    } else {
      newer = h.session;
      newer._parkingPromise = 'new-owner';
      newer._parkingInputQueue = [{ clientMessageId: 'new-input' }];
      newer._lifecycleState = 'live';
    }
    const newerQueue = newer._parkingInputQueue;
    release.resolve({ auditFailed: false, procCount: 0 });
    const outcome = await settled;
    assert.ifError(outcome.error);
    assert.equal(outcome.result.code, 'park_lifetime_changed');
    assert.equal(await oldTransition, outcome.result);
    assert.deepEqual(authority, []);
    assert.equal(h.calls.physical.length, 1, 'stale audited attempt must not proceed into physical verification');
    assert.deepEqual(h.calls.signals, [{ signal: 'SIGTERM', pgid: 42 }, { signal: 'SIGKILL', pgid: 42 }]);
    assert.deepEqual(h.calls.writes, []);
    assert.deepEqual(h.calls.drops, [{ id: 'old-input', outcome: 'refused', reason: 'park_generation_mismatch' }]);
    assert.equal(newer._parking, true);
    assert.equal(newer._parkingPromise, 'new-owner');
    assert.equal(newer._parkingInputQueue, newerQueue);
    assert.equal(newer._lifecycleState, 'live');
    if (newer !== h.session) {
      assert.equal(h.session._parking, false);
      assert.equal(h.session._parkingPromise, null);
      assert.equal(h.session._lifecycleState, 'live', 'only the old parking state is cleared using surviving PTY presence');
    }
  });
});

test('actual post-TERM unsafe-history/no-resume branch retains exited state and explicitly drops queued/stale input', async (t) => {
  const source = serverFunction('parkSession');
  const ast = acorn.parse(source, { ecmaVersion: 'latest' });
  let branch;
  walk.ancestor(ast, { Literal(node, ancestors) {
    if (node.value !== 'transcript_verification_unavailable') return;
    const conditional = [...ancestors].reverse().find((ancestor) => ancestor.type === 'IfStatement');
    if (conditional) branch = source.slice(conditional.start, conditional.end);
  } });
  assert.ok(branch, 'actual park must have an explicit post-TERM unavailable refusal branch');
  for (const [label, transcriptAfter] of [
    ['unknown verification', { missing: true, unknown: true, size: 0 }],
    ['previously missing history appears after TERM', { missing: false, unknown: false, size: 55 }],
  ]) await t.test(label, async () => {
  assert.equal(restoreSpecFromActualPark({ freshSpec: { cmd: 'codex', args: [] }, resumeSpec: null, transcriptAfter }), null,
    'unsafe history cannot select a fresh identity when no resume identity exists');
  const startupRecord = { session_id: 'park-tab', cmd: 'codex', args: [], cwd: '/project' };
  const live = { id: 'park-tab', cmd: 'codex', fileSize: 55, _resumeLoadingFileSize: 55,
    _parking: true, _parkingPromise: 'owned-transition', _lifecycleInputInFlight: true,
    _lifecycleState: 'parking', _parkExitedAt: 1000, ptyProcess: null, _exited: false,
    _parkingInputQueue: [{ generation: 7, data: 'queued', clientMessageId: 'queued' },
      { generation: 6, data: 'stale', clientMessageId: 'stale' }] };
  const drops = [];
  const providerStates = [];
  const finishes = [];
  const context = { Date: LifecycleTestDate, Promise, Map, Set, console: { log() {}, warn() {} }, session: live,
    transcriptAfter, observedTranscriptAfter: transcriptAfter, transcriptBefore: { size: 55 },
    rolloutSizeBytes: 55, resumeSpec: null, freshSpec: { cmd: 'codex', args: [] }, decision: {}, inputGeneration: 7,
    agentType: 'codex', resumeId: '', reason: 'manual', now: 1000, lastOutputAt: 0, recordSessionDiagnostic() {},
    sessions: new Map([[live.id, live]]), getSession: () => live, drainDeferredInputs,
    dbModule: { getStartupTask: () => startupRecord }, broadcastSessionList() {}, broadcastToSession() {},
    promptSubmissionContract: { buildInputDroppedPayload: (entry, reason) => ({ ...entry, reason }) },
    _recordRuntimeInputOutcome: (s, entry, outcome, reason) => drops.push({ id: entry.clientMessageId, outcome, reason }),
    sessionInputAuthority: { observeProvider: (value) => providerStates.push(value.status) },
    finishTransition: (result) => { finishes.push(result); return result; }, finishParkAttempt: (result) => result,
    _destroySession: () => { assert.fail('unknown verification must not destroy the retained session'); },
    _createDeferredRestoreSession: () => { assert.fail('unknown verification must not invent fresh placeholder identity'); },
    _scheduleDeferredRestoreStart: () => { assert.fail('unknown verification must not promise automatic recovery'); },
    _writeLifecyclePty: () => { assert.fail('input must never replay to ended PTY'); },
  };
  vm.createContext(context);
  vm.runInContext(`${serverFunction('_dropDeferredRuntimeInputs')}\nasync function exercise(){ ${branch}\nreturn null; }\nthis.exercise=exercise;`, context);
  const result = await context.exercise();
  assert.ok(result, 'actual post-TERM branch must finish refusal before a null restoreSpec can be dereferenced');
  assert.equal(result.code, 'transcript_verification_unavailable');
  assert.equal(result.statusCode, 503);
  assert.equal(context.sessions.get(live.id), live);
  assert.equal(live._lifecycleState, 'exited');
  assert.equal(live._exited, true);
  assert.equal(live.ptyProcess, null);
  assert.equal(live.fileSize, 55);
  assert.equal(live._parking, false);
  assert.equal(live._parkingPromise, null);
  assert.equal(live._lifecycleInputInFlight, false);
  assert.equal(live._parkingInputQueue.length, 0);
  assert.ok(providerStates.includes('exited'));
  assert.deepEqual(new Set(drops.map((entry) => entry.id)), new Set(['queued', 'stale']));
  assert.ok(drops.every((entry) => entry.outcome === 'refused' && entry.reason));
  assert.equal(drops.find((entry) => entry.id === 'queued').reason, 'pty-missing');
  assert.equal(drops.find((entry) => entry.id === 'stale').reason, 'park_generation_mismatch');
  assert.equal(finishes.length, 1);
  assert.deepEqual(startupRecord, { session_id: 'park-tab', cmd: 'codex', args: [], cwd: '/project' });
  });
});

test('a transcript or rollout already on disk means resume — the ladder is never asked', async () => {
  let asked = 0;
  const resolveRung = async () => { asked += 1; return { rung: 'fresh' }; };
  const base = { session: { id: 's1', cmd: 'claude' }, resumeId: 's1', storedTask: { cmd: 'claude', args: [] }, resolveRung, diagnostic: () => {} };
  // Claude: Claude refuses `--session-id` for an existing .jsonl, so an empty-conversation file must still resume.
  assert.equal(await planFreshRelaunch({ ...base, agentType: 'claude', transcript: { missing: false, filePath: '/p/s1.jsonl' } }), null);
  assert.equal(await planFreshRelaunch({ ...base, agentType: 'codex', codexRolloutPath: '/c/rollout-x.jsonl' }), null);
  assert.equal(asked, 0);
  assert.deepEqual(await planFreshRelaunch({ ...base, agentType: 'claude', transcript: { missing: true, filePath: '/p/s1.jsonl' } }), { cmd: 'claude', args: [] });
  assert.equal(asked, 1);
});

// Adopted-session transcript verification shares this park contract file.
{
  // Regression: a MANUAL park of an ADOPTED (surviving-host) session was refused
  // `transcript_verification_unavailable` (409, protections: []) at the at-signal re-check, long after
  // the physical pre-check had authorized the same park.
  //
  // Root cause pinned here: the two lifecycle transcript verifiers DISAGREED on an EMPTY candidate set.
  //
  //   _verifyLifecycleTranscriptPhysical(empty) -> { missing: true,  unknown: false }   (park authorized)
  //   _lifecycleTranscriptStat(empty)           -> { missing: false, unknown: true  }   (park refused)
  //
  // The asymmetry was the `emptyFreshCandidateSet` flag
  // (`candidates.length === 0 && !resumeId && !found && !codexStateUnavailable`). It only ever encoded
  // the never-prompted FRESH session, so for any session that HAS a resume id but no discoverable
  // transcript path it turned "nothing to verify" into "unverifiable" -- which is exactly an adopted
  // session: its transcript path (`_resumeTranscriptPath`) is a create-path-only runtime value
  // produced by the resume preflight (lib/session-create/provider-process.js), and host adoption runs
  // no preflight, so `jsonlPath` / `_resumeTranscriptPath` / `_tokenJsonlPath` and the durable
  // `agent_sessions.jsonl_path` all stay empty for it.
  //
  // Same style as tests/session-park-eligibility.test.js and tests/park-fresh-relaunch.test.js:
  // the REAL functions are extracted from server.js and executed with controlled dependencies. No
  // provider process, no filesystem IO, no copied park implementation.

  const test = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
  const { resumeTranscriptPaths } = require('../lib/resume-transcript-stat');
  const { evaluatePark, evaluateManualPark } = require('../lib/session-lifecycle');
  const { drainDeferredInputs } = require('../lib/deferred-input-generation');
  const { planFreshRelaunch } = require('../lib/park-fresh-relaunch');

  const SERVER_PATH = path.join(__dirname, '..', 'server.js');
  // The parkSession cluster moved VERBATIM into lib/session-park.js (seam prefix
  // `_deps.` stripped here, same convention as the top-of-file composition above).
  const SERVER_SOURCE = readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");
  const serverFunction = (name) => extractFunctionSource(SERVER_SOURCE, name, { sourcePath: SERVER_PATH }).text;
  class LifecycleTestDate extends Date { static now() { return 3_600_000; } }

  const ADOPTED_THREAD = '5e55b83c-5e55-42b5-8b9c-353e1373874f';

  // The EXACT runtime shape host adoption leaves behind (server.js `_adoptStartupTaskSession`): the
  // provider thread is known, but NO transcript path is -- not `jsonlPath`, not
  // `_resumeTranscriptPath`, not `_tokenJsonlPath`. `agent_sessions.jsonl_path` is empty too
  // (observed on a live adoption), so no durable row can supply one either.
  function adoptedSession(patch = {}) {
    return { id: 'adopted-tab', cmd: 'claude', cwd: '/project', _providerId: 'claude',
      _claudeSessionId: ADOPTED_THREAD, ptyProcess: { pid: 42 }, _lifecycleState: 'live',
      clients: [], createdAt: 1, fileSize: 9, lastMeaningfulActivityAt: 1, lastPtyActivity: 0, ...patch };
  }

  // vm-context values carry a foreign realm's prototypes, so deep comparisons are made against a
  // JSON-normalized copy instead of `assert.deepEqual` on the raw vm object.
  const plain = (value) => JSON.parse(JSON.stringify(value));

  function validRow(p, state = 'missing', size = 0) {
    return { path: p, state, exists: state !== 'missing' && state !== 'error', size, mtimeMs: 1000, birthtimeMs: 1 };
  }

  // Extracts the REAL preparation + both verifiers. `readRestoreFileFingerprint` and
  // `_mainTranscriptReads.statPaths` are the two IO boundaries, and both record their calls so a test
  // can prove what the adopted session actually asked for.
  function transcriptHarness({ statPaths, fingerprint, sessionPatch } = {}) {
    const fingerprintProbes = [];
    const statRequests = [];
    const context = {
      Date: LifecycleTestDate, Map, Set, Promise, Array, Number, String, Object, JSON, Error,
      resumeTranscriptPaths,
      detectAgentType: (cmd) => (cmd === 'codex' ? 'codex' : 'claude'),
      sessions: new Map(),
      _heartbeatTokenFileInfo: new Map(),
      console: { log() {}, warn() {}, error() {} },
      readRestoreFileFingerprint: async (candidate) => {
        fingerprintProbes.push(candidate);
        return fingerprint ? fingerprint(candidate) : { state: 'missing' };
      },
      _mainTranscriptReads: {
        statPaths: async (paths, options) => {
          statRequests.push({ paths, options });
          if (statPaths) return statPaths(paths, options);
          // Mirrors lib/main-transcript-reads.statPaths: no unique path -> an empty Map, no worker hop.
          return new Map(paths.map((p) => [p, validRow(p)]));
        },
        prepareCodexLink: async () => { assert.fail('an adopted Claude session must not query Codex'); },
      },
    };
    vm.createContext(context);
    vm.runInContext([
      serverFunction('_heartbeatTokenPath'),
      serverFunction('_lifecycleResumeTarget'),
      serverFunction('_prepareLifecycleTranscript'),
      serverFunction('_verifyLifecycleTranscriptPhysical'),
      serverFunction('_lifecycleTranscriptStat'),
      'this.prepare = _prepareLifecycleTranscript;',
      'this.physical = _verifyLifecycleTranscriptPhysical;',
      'this.stat = _lifecycleTranscriptStat;',
    ].join('\n'), context, { filename: 'server.js#lifecycle-transcript-adopted-park' });
    return { context, fingerprintProbes, statRequests, session: adoptedSession(sessionPatch) };
  }

  // ------------------------------------------------------------------ the refusal seed

  test('adopted preparation yields ZERO transcript candidates -- the refusal seed', async () => {
    const h = transcriptHarness();
    const prepared = await h.context.prepare(h.session);
    assert.deepEqual(plain(prepared.candidates), [], 'host adoption never learns a transcript path');
    assert.equal(prepared.rows.size, 0);
    assert.equal(h.statRequests.length, 1, 'the empty candidate set is stat-ed once');
    assert.deepEqual(plain(h.statRequests[0].paths), [], 'no path is requested');
    assert.equal(h.statRequests[0].options.requireAvailable, true);
    assert.deepEqual(plain(prepared.transcript), { filePath: '', size: 0, mtimeMs: 0, modifiedAt: '',
      missing: true, unknown: false, candidates: [] });
    assert.equal('emptyFreshCandidateSet' in prepared, false,
      'the fresh-only asymmetric flag must not survive as a computed-but-unread field');
    // The preparation verdict is NOT the disagreement: it already says "missing, not unknown".
    assert.equal(prepared.transcript.unknown, false);
    assert.equal(prepared.transcript.missing, true);
  });

  test('the physical pre-check AUTHORIZES the adopted park and probes nothing', async () => {
    const h = transcriptHarness();
    const prepared = await h.context.prepare(h.session);
    const before = await h.context.physical(prepared);
    assert.deepEqual(h.fingerprintProbes, [], 'zero candidates means zero physical probes');
    assert.equal(before.unknown, false, 'the gate at the pre-check refuses only on unknown');
    assert.equal(before.missing, true);
  });

  // ------------------------------------------------------------------ the disagreement (RED before the fix)

  test('the at-signal re-check AGREES with the physical pre-check on an empty candidate set', async () => {
    const h = transcriptHarness();
    const prepared = await h.context.prepare(h.session);
    const before = await h.context.physical(prepared);
    const atSignal = await h.context.stat(prepared);
    assert.equal(before.unknown, false);
    // Nothing can appear or mutate inside an empty candidate set, so the at-signal re-check must reach
    // the same verdict the pre-check did instead of converting "nothing to check" into "unverifiable".
    assert.equal(atSignal.unknown, false,
      'an empty candidate set is missing history, never unverifiable history');
    assert.equal(atSignal.missing, true);
    assert.deepEqual(plain(atSignal.candidates), []);
    assert.equal(atSignal.filePath, '');
    h.fingerprintProbes.forEach(() => assert.fail('the at-signal re-check must not probe files'));
  });

  test('a fresh (never-prompted) empty candidate set stays accepted, unchanged', async () => {
    const h = transcriptHarness();
    const fresh = await h.context.prepare(adoptedSession({ _claudeSessionId: '', _providerResumeId: '',
      agentSessionId: '', cmd: 'codex' }));
    assert.deepEqual(plain(fresh.candidates), []);
    assert.equal(fresh.transcript.missing, true);
    assert.equal(fresh.transcript.unknown, false);
    const atSignal = await h.context.stat(fresh);
    assert.equal(atSignal.unknown, false, 'the previously-supported fresh case keeps its verdict');
    assert.equal(atSignal.missing, true);
  });

  // ------------------------------------------------------------------ the guard is not loosened

  test('a NON-EMPTY candidate set keeps every existing refusal', async (t) => {
    await t.test('more than three candidates is unverifiable at the signal', async () => {
      const candidates = ['/a.jsonl', '/b.jsonl', '/c.jsonl', '/d.jsonl'];
      const prepared = { candidates, rows: new Map(candidates.map((p) => [p, validRow(p)])),
        codexRolloutPath: '', transcript: { filePath: candidates[0], size: 0, mtimeMs: 0, modifiedAt: '',
          missing: false, unknown: false, candidates } };
      const h = transcriptHarness();
      const atSignal = await h.context.stat(prepared);
      assert.equal(atSignal.unknown, true);
    });

    await t.test('an unknown worker row state is unavailable, never missing', async () => {
      const p = '/only.jsonl';
      const h = transcriptHarness({ statPaths: (paths) => new Map(paths.map((c) => [c,
        { path: c, state: 'error', exists: false, size: 0, mtimeMs: 0, birthtimeMs: 0 }])) });
      const prepared = { candidates: [p], rows: new Map([[p, validRow(p, 'plain', 11)]]),
        codexRolloutPath: '', transcript: { filePath: p, size: 11, mtimeMs: 1000, modifiedAt: '',
          missing: false, unknown: false, candidates: [p] } };
      const atSignal = await h.context.stat(prepared);
      assert.equal(atSignal.unknown, true);
    });

    await t.test('a stat failure stays unverifiable', async () => {
      const p = '/only.jsonl';
      const h = transcriptHarness({ statPaths: () => { throw new Error('worker unavailable'); } });
      const prepared = { candidates: [p], rows: new Map([[p, validRow(p, 'plain', 11)]]),
        codexRolloutPath: '', transcript: { filePath: p, size: 11, mtimeMs: 1000, modifiedAt: '',
          missing: false, unknown: false, candidates: [p] } };
      assert.equal((await h.context.stat(prepared)).unknown, true);
    });

    await t.test('a real candidate that is a DIRECTORY is still unverifiable', async () => {
      const p = '/only.jsonl';
      const h = transcriptHarness({ fingerprint: () => ({ state: 'nonfile' }) });
      const prepared = { candidates: [p], rows: new Map([[p, validRow(p, 'plain', 11)]]),
        codexRolloutPath: '', transcript: { filePath: p, size: 11, mtimeMs: 1000, modifiedAt: '',
          missing: false, unknown: false, candidates: [p] } };
      assert.equal((await h.context.physical(prepared)).unknown, true);
      assert.deepEqual(h.fingerprintProbes, [p]);
    });
  });

  // ------------------------------------------------------------------ end to end: the actual park

  // Executes the ACTUAL parkSession with the REAL preparation and both REAL verifiers. Only the
  // terminal, timer and snapshot boundaries are controlled; the park never reaches a signal here.
  function parkHarness({ session = adoptedSession(), snapshot } = {}) {
    const calls = { snapshots: [], signals: [], writes: [] };
    const sessions = new Map([[session.id, session]]);
    const context = {
      Date: LifecycleTestDate, Promise, Set, Map, Array, Number, String, Object, JSON, Error,
      resumeTranscriptPaths, console: { log() {}, warn() {}, error() {} }, sessions,
      getSession: (id) => sessions.get(id),
      _lifecycleConfig: { parkJournal: false, idleParkAfterMs: 0, parkPreSignalGraceMs: 0, busyTruth: false, idleFloor: false },
      _lifecyclePressure: { level: 'normal' },
      _lifecycleJournalHost: () => ({}), _lifecycleJournalGate: () => ({}), createParkAttemptRecorder: () => () => false,
      sessionPolicy: () => ({ parkable: true }), _connectedLifecycleClientCount: () => 1,
      _sessionLifecycleView: (s) => ({ id: s.id, state: s._lifecycleState, resumable: true, liveStatus: 'idle',
        queueDepth: 0, createdAt: 1, lastMeaningfulActivityAt: 1, lastPtyOutputAt: 0, pinned: !!s._lifecyclePinned }),
      evaluatePark, evaluateManualPark,
      // The REAL park body reads the composer row
      // before each decision; this mirror shows an empty Claude composer row (`❯ ` -> empty).
      readComposerDraft: require('../lib/park-composer-draft').readComposerDraft,
      _getHeadlessRows: async () => [{ text: '❯ ', wrapped: false, dim: false }],
      detectAgentType: (cmd) => (cmd === 'codex' ? 'codex' : 'claude'),
      canResumeAgent: () => true,
      getResumeSpec: (agentType, resumeId) => (resumeId ? { cmd: agentType, args: ['--resume', resumeId] } : null),
      _heartbeatTokenPath: () => '', _heartbeatTokenFileInfo: new Map(),
      dbModule: { getStartupTask: () => ({ cmd: 'claude', args: [] }), getDbPath: () => 'fixture.db' },
      SESSION_TRANSCRIPT_TRASH_ROOT: '/fixture/trash', recordSessionDiagnostic() {},
      _mainTranscriptReads: { statPaths: async () => new Map(),
        prepareCodexLink: async () => { assert.fail('an adopted Claude session must not query Codex'); } },
      readRestoreFileFingerprint: async (candidate) => { assert.fail(`no candidate may be probed: ${candidate}`); },
      _codexRolloutInfo: () => { assert.fail('lifecycle planning must not synchronously discover Codex rollouts'); },
      _lifecycleProcessGroupId: () => 42,
      _codingSessionModelRuntime: require('../lib/coding-session-model-runtime').createCodingSessionModelRuntime({
        getSession: (id) => sessions.get(id), requestOwner: async () => ({ revision: 0, intent: null }),
      }),
      matchesSessionModelParkPrecondition: require('../lib/session-model-action-preconditions').matchesSessionModelParkPrecondition,
      _snapshotSessionScrollbackToFile: async (id) => { calls.snapshots.push(id); return snapshot ? snapshot(id) : false; },
      _readScrollbackSnapshotForRestoreAsync: async () => ({}),
      _signalLifecycleProcessGroup: (...args) => { calls.signals.push(args); assert.fail('this harness must never signal'); },
      _writeLifecyclePty: (...args) => calls.writes.push(args), _promoteDeferredRuntimeInputs() {}, drainDeferredInputs,
      _recordRuntimeInputOutcome() {},
      promptSubmissionContract: { buildInputDroppedPayload: (entry, reason) => ({ ...entry, reason }) },
      broadcastToSession() {}, broadcastSessionList() {},
      clearTimeout() {}, setTimeout: () => { assert.fail('this harness must not wait on lifecycle timers'); },
      require: (name) => {
        if (name === './lib/park-fresh-relaunch') return { planFreshRelaunch };
        if (name === './lib/resume-from-store-client') return { resolveResumeRungOffThread: async () => ({ rung: 'fresh' }) };
        if (name === './lib/deferred-restore-attempt') return require('../lib/deferred-restore-attempt');
        throw new Error(`unexpected lifecycle dependency: ${name}`);
      },
    };
    vm.createContext(context);
    vm.runInContext([
      serverFunction('_heartbeatTokenPath'), serverFunction('_lifecycleResumeTarget'),
      serverFunction('_prepareLifecycleTranscript'), serverFunction('_verifyLifecycleTranscriptPhysical'),
      serverFunction('_lifecycleTranscriptStat'), serverFunction('_waitForLifecycleExit'),
      serverFunction('_dropDeferredRuntimeInputs'), serverFunction('decisionJournalView'),
      serverFunction('parkSession'), 'this.park = parkSession;',
    ].join('\n'), context, { filename: 'server.js#parkSession-adopted' });
    return { context, session, sessions, calls, run: () => context.park(session.id, { manual: true }) };
  }

  test('an actual manual park of an ADOPTED session advances past transcript verification', async () => {
    const h = parkHarness();
    const result = await h.run();
    assert.notEqual(result.code, 'transcript_verification_unavailable',
      'an empty candidate set must not refuse the park at the at-signal re-check');
    assert.equal(result.code, 'snapshot_unavailable',
      'the adopted park reaches ordinary snapshot preparation, exactly like a fresh session');
    assert.deepEqual(h.calls.snapshots, ['adopted-tab']);
    assert.deepEqual(h.calls.signals, [], 'a snapshot refusal still happens before any TERM');
    assert.equal(h.session._lifecycleState, 'live', 'a pre-signal abort leaves the session live');
  });

  test('an actual manual park of an adopted session still refuses when a real candidate is unverifiable', async () => {
    // Same end-to-end park, but the session DOES expose a runtime transcript path whose physical
    // evidence is a directory: the refusal must survive the empty-set fix.
    const h = parkHarness({ session: adoptedSession({ _resumeTranscriptPath: '/project/not-a-file.jsonl' }) });
    h.context.readRestoreFileFingerprint = async () => ({ state: 'nonfile' });
    h.context._mainTranscriptReads.statPaths = async (paths) => new Map(paths.map((p) => [p, validRow(p, 'plain', 7)]));
    const result = await h.run();
    assert.equal(result.code, 'transcript_verification_unavailable');
    assert.deepEqual(h.calls.signals, []);
  });
}

// ---- folded from park-relaunch-policy.test.js (test-file-count ceiling) ----
// A relaunch park ends a session's process
// only to start the SAME session again, so the protections that exist to stop CTM RECLAIMING a
// session (the lifecycle pin above all) must not refuse it. Covers:
//   The pure table + applyRelaunchPolicy contract
//   The REAL parkSession, driven through its configure(deps) seam, ignores the pin for a
//          relaunch park and still refuses a plain manual park on the same pinned session
//   A real composer draft still refuses a relaunch park (and reports `draft`, not `pinned`)
//   The table covers exactly the protections lib/session-lifecycle.js can emit
//   The park carries the pin forward onto the placeholder
//   Every relaunching call site passes `relaunch: true`; the Park button does not
{
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const {
  RELAUNCH_PROTECTION_POLICY, RELAUNCH_REFUSING_PROTECTIONS, applyRelaunchPolicy,
} = require('../lib/park-relaunch-policy');
const { configure, parkSession } = require('../lib/session-park');
const { evaluateManualPark, evaluatePark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
const { readComposerDraft } = require('../lib/park-composer-draft');
const { sessionPolicy } = require('../lib/session-class');

const LIB = path.join(__dirname, '..', 'lib');
const readLib = (rel) => readLogicalSource(path.join(LIB, rel));

// ------------------------------------------------------------------ The pure contract

test('a relaunch park ignores the pin and keeps every other protection', () => {
  assert.deepEqual(applyRelaunchPolicy({ protections: ['pinned'] }),
    { protections: [], ignored: ['pinned'], eligible: true });
  assert.deepEqual(applyRelaunchPolicy({ protections: ['pinned', 'draft'] }),
    { protections: ['draft'], ignored: ['pinned'], eligible: false });
  // An unknown protection is KEPT -- the table fails closed, never open.
  assert.deepEqual(applyRelaunchPolicy({ protections: ['zzz'] }),
    { protections: ['zzz'], ignored: [], eligible: false });
});

test('the input object is not mutated and its other fields are preserved', () => {
  const decision = { eligible: false, protections: ['pinned', 'restore'], idleMs: 12, trueIdleMs: 34, thresholdMs: 56 };
  const snapshot = { ...decision, protections: [...decision.protections] };
  const applied = applyRelaunchPolicy(decision);
  assert.deepEqual(decision, snapshot, 'applyRelaunchPolicy must not mutate its input');
  assert.notEqual(applied, decision);
  assert.notEqual(applied.protections, decision.protections, 'a NEW protections array, never the same one');
  assert.equal(applied.idleMs, 12);
  assert.equal(applied.trueIdleMs, 34);
  assert.equal(applied.thresholdMs, 56);
  assert.deepEqual(applied.protections, ['restore']);
  assert.equal(applied.eligible, false);
  assert.deepEqual(applied.ignored, ['pinned']);
});

test('the derived refusing set is exactly the table\'s `refuse` class', () => {
  assert.deepEqual([...RELAUNCH_REFUSING_PROTECTIONS].sort(), ['draft', 'not-live', 'not-parkable-class', 'not-resumable']);
  assert.equal(RELAUNCH_PROTECTION_POLICY.pinned, 'ignore');
  assert.equal(RELAUNCH_REFUSING_PROTECTIONS.has('pinned'), false);
  assert.ok(Object.isFrozen(RELAUNCH_PROTECTION_POLICY));
});

// ------------------------------------------------------------------ The real park

// A faithful stand-in for server/parts/26-record-lifecycle.js's _sessionLifecycleView: the SAME
// field mapping the server builds, and -- the composerDraft field -- from the
// verdict parkSession itself read off the headless mirror, pinned from _lifecyclePinned.
function lifecycleView(session, options = {}) {
  const now = Number(options.now) || Date.now();
  return {
    id: session?.id || '',
    state: session?._lifecycleState || (session?.ptyProcess ? 'live' : 'unavailable'),
    liveStatus: 'idle',
    hasPendingApproval: false,
    hasPendingInput: false,
    queueDepth: 0,
    composerDraft: session?._parkComposerDraft?.state || 'unread',
    lastClientDisconnectAt: 0,
    resumable: true,
    parkable: sessionPolicy(session).parkable,
    pinned: !!session?._lifecyclePinned,
    isActiveTab: false,
    isMru: false,
    hasBackgroundShell: false,
    isRestoring: false,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    lastFocusedAt: 0,
    lastMeaningfulActivityAt: Number(session?.lastMeaningfulActivityAt || 0),
    lastPtyOutputAt: Number(session?.lastPtyActivity || 0),
    cpuPct: 0,
    visibilityGraceUntil: 0,
    createdAt: Number(session?.createdAt || now),
    rssMB: Number(session?.rssMB || 0),
  };
}

// A pinned, live, idle Claude session whose composer reads `composerRow`. The composer verdict is
// the REAL lib/park-composer-draft.js read, over a one-row headless mirror, and the park decision
// is the REAL lib/session-lifecycle.js evaluateManualPark/evaluatePark.
function parkHarness({ composerRow = 'empty', session: sessionOver = {} } = {}) {
  const session = {
    id: 'sess-1', state: 'live', cmd: 'claude', cwd: '/tmp/proj',
    ptyProcess: { pid: 4321 }, resumable: true, liveStatus: 'idle', queueDepth: 0,
    createdAt: 1_000, lastMeaningfulActivityAt: 1_000, lastPtyActivity: 1_000, rssMB: 120,
    _lifecyclePinned: true, _launchPlanGeneration: 0,
    _claudeSessionId: 'agent-1', _providerResumeId: 'resume-1',
    jsonlPath: '/tmp/proj/sess.jsonl', _resumeTranscriptPath: '/tmp/proj/sess.jsonl',
    ...sessionOver,
  };
  const sessions = new Map([[session.id, session]]);
  const diagnostics = [];
  const placeholders = [];
  const rows = composerRow === 'text'
    ? [{ text: '> hello world', wrapped: false, dim: false }]
    : [{ text: '> ', wrapped: false, dim: false }];
  const transcriptRow = { state: 'plain', exists: true, size: 10, mtimeMs: 1_000, birthtimeMs: 1 };
  const deps = {
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/trash',
    _RESTORE_STORM_GRACE_MS: 1_000,
    _applyPersistedSnapshotToPlaceholder: () => {},
    _broadcastLifecyclePressureStatus: () => {},
    _codingSessionModelRuntime: null,
    _connectedLifecycleClientCount: () => 1,
    _createDeferredRestoreSession: (task) => {
      const placeholder = { id: task.session_id, _ptyCols: 80, _ptyRows: 24 };
      placeholders.push(placeholder);
      return placeholder;
    },
    _destroySession: async () => {},
    _dropDeferredRuntimeInputs: () => {},
    _getHeadlessRows: async () => rows,
    _heartbeatTokenPath: (s) => s.jsonlPath || '',
    _lifecycleConfig: lifecycleConfigFromEnv({}),
    _lifecycleDiagnostics: { recordPark: () => {} },
    _lifecycleJournalGate: () => ({}),
    _lifecycleJournalHost: () => ({}),
    _lifecycleOrphanGroups: new Map(),
    _lifecyclePressure: { level: 'normal' },
    _lifecycleResumeTarget: () => 'resume-1',
    _lifecycleVisibilityGrace: new Map(),
    _liveLifecycleSessions: () => [session],
    _mainTranscriptReads: {
      statPaths: async (paths) => new Map(paths.map((p) => [p, transcriptRow])),
      prepareCodexLink: async () => { throw new Error('not a codex session'); },
    },
    _promoteDeferredRuntimeInputs: () => {},
    _readScrollbackSnapshotForRestoreAsync: async () => ({ fp: 'fp-1' }),
    _sampleLifecycleResources: () => ({}),
    _scheduleDeferredRestoreStart: () => {},
    _sessionLifecycleView: lifecycleView,
    _sessionResourceSampler: {
      sampleDescendants: async () => ({ descendantPids: [] }),
      sampleProcessGroup: async () => ({ pgid: 4321, rssMB: 0, procCount: 0, pids: [], survivorPids: [] }),
    },
    _signalLifecycleProcessGroup: () => true,
    _snapshotSessionScrollbackToFile: async () => true,
    _waitForLifecycleExit: () => Promise.resolve(),
    _writeLifecyclePty: () => {},
    _wsSend: () => {},
    agentSessionKernel: { forgetSession: () => {} },
    armParkFollowup: () => {},
    broadcastSessionList: () => {},
    broadcastToSession: () => {},
    canResumeAgent: () => true,
    cleanAutoApprovalBuffer: () => {},
    cleanIdleNotify: () => {},
    copyWorkerMarkers: () => {},
    createParkAttemptRecorder: () => () => false,
    dbModule: {
      getStartupTask: () => null, getDbPath: () => '/tmp/ctm.sqlite',
      updateSessionLastFootprint: async () => {},
    },
    detectAgentType: () => 'claude',
    drainDeferredInputs: () => ({ data: [], entries: [], stale: [] }),
    errorSink: { report: () => {} },
    evaluateManualPark,
    evaluatePark,
    getResumeSpec: () => ({ cmd: 'claude', args: ['--resume', 'resume-1'] }),
    getSession: (id) => sessions.get(id),
    matchesSessionModelParkPrecondition: () => true,
    parkedSessionMessage: () => 'parked',
    readComposerDraft,
    readRestoreFileFingerprint: async () => ({ state: 'file', size: 10, mtimeMs: 1_000 }),
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push([id, event, detail]),
    restoreRuntime: { restoreProtectionUntil: () => 0 },
    resumeTranscriptPaths: (list) => [...new Set(list.flat().filter(Boolean))],
    sendDeferredRestoreStatus: () => {},
    sessionDiagnostics: { clear: () => {} },
    sessionInputAuthority: { observeProvider: () => {} },
    sessionPolicy,
    sessions,
    get _lastLifecycleRelief() { return null; },
    set _lastLifecycleRelief(value) { void value; },
    get _lifecycleOrphanEvents() { return 0; },
    set _lifecycleOrphanEvents(value) { void value; },
    get _restoreInProgress() { return false; },
    get _restoreCompletedAt() { return 0; },
  };
  configure(deps);
  return { session, sessions, diagnostics, placeholders };
}

test('the real parkSession honours relaunch:true on a pinned session and still refuses a plain manual park', async () => {
  const h = parkHarness();

  // The same pinned, idle session, parked as a RELAUNCH: it reclaims nothing, so the pin is not a
  // refusal. This is the exact call the four relaunching call sites make.
  const relaunched = await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(relaunched.ok, true);
  assert.equal(relaunched.sessionId, 'sess-1');
  assert.equal(relaunched.reason, 'model');

  // A plain manual park (the Park button / a cap victim) is untouched: the pin still refuses it.
  const pinned = await parkSession('sess-1', { manual: true, reason: 'manual' });
  assert.equal(pinned.ok, false);
  assert.equal(pinned.code, 'session_protected');
  assert.equal(pinned.statusCode, 409);
  assert.ok(pinned.protections.includes('pinned'), `expected the pin in ${JSON.stringify(pinned.protections)}`);
});

test('a real composer draft still refuses the relaunch park, and reports `draft`, not `pinned`', async () => {
  const h = parkHarness({ composerRow: 'text' });
  assert.equal(h.session._parkComposerDraft, undefined, 'the verdict is read by the park itself');
  const refused = await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'session_protected');
  assert.equal(h.session._parkComposerDraft.state, 'text', 'the refusal came from the real composer read');
  assert.ok(refused.protections.includes('draft'));
  assert.equal(refused.protections.includes('pinned'), false, 'the pin was ignored, the draft was not');
});

test('the relaunch park carries the pin forward onto the placeholder', async () => {
  const h = parkHarness();
  await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(h.placeholders.length, 1);
  assert.equal(h.placeholders[0]._lifecyclePinned, true, 'a relaunch parks the pin WITH the session, it never clears it');
  assert.equal(h.session._lifecyclePinned, true);
});

// ------------------------------------------------------------------ Meta coverage

test('the policy table covers exactly the protections evaluatePark can emit', () => {
  const lifecycleSource = readLogicalSource(path.join(LIB, 'session-lifecycle.js'));
  const evaluateParkSource = extractFunctionSource(lifecycleSource, 'evaluatePark', {
    kind: 'function', sourcePath: path.join(LIB, 'session-lifecycle.js'),
  }).text;
  const emitted = new Set();
  for (const match of evaluateParkSource.matchAll(/protections\.push\('([^']+)'\)/g)) emitted.add(match[1]);
  assert.ok(emitted.size > 0, 'the extractor must actually see evaluatePark\'s pushes');
  assert.ok(emitted.has('pinned') && emitted.has('draft'), 'the two protections under test must be in the extract');
  assert.deepEqual([...emitted].sort(), Object.keys(RELAUNCH_PROTECTION_POLICY).sort());
});

test('both NON_TRANSIENT_PROTECTIONS holders are derived from the table, not hand-written', () => {
  const initSource = readLib('lead-model-switch/init/01.js');
  const opencodeSource = readLib('opencode-launch-model.js');
  assert.equal(/new Set\(\['pinned'/.test(initSource), false, 'lead-model-switch/init/01.js must not carry a literal pin set');
  assert.equal(/new Set\(\['pinned'/.test(opencodeSource), false, 'opencode-launch-model.js must not carry a literal pin set');
  assert.match(initSource, /RELAUNCH_REFUSING_PROTECTIONS/);
  assert.match(opencodeSource, /RELAUNCH_REFUSING_PROTECTIONS/);
});

// ------------------------------------------------------------------ The call sites

test('every relaunching park passes relaunch:true; the Park button does not', () => {
  const callSites = [
    ['lib/lead-model-switch/parts/02-create-lead.js', /park\(sessionId, \{ manual: true, relaunch: true, reason: 'model'/],
    ['lib/lead-model-switch-runtime.js', /parkSession\(sessionId, \{ manual: true, relaunch: true, reason: 'model-transition-source-recovery'/],
    ['lib/opencode-launch-model.js', /park\(id, \{ manual: true, relaunch: true, reason: 'model' \}\)/],
    ['server/parts/27-state-sync.js', /parkSession\(id, \{ manual: true, relaunch: true, reason: 'agent-bundle-drift' \}\)/],
  ];
  for (const [file, pattern] of callSites) {
    assert.match(readLogicalSource(path.join(__dirname, '..', file)), pattern, `${file} must pass relaunch: true`);
  }
  // The Park button is a plain manual park: a user Park of a pinned session is still refused.
  const lifecycleWs = readLogicalSource(path.join(LIB, 'ws', 'lifecycle.js'));
  assert.match(lifecycleWs, /parkSession\(msg\.id, \{ reason: 'manual', manual: true \}\)/);
  assert.equal(/relaunch/.test(lifecycleWs), false, 'the Park button must never set relaunch');
});
}
