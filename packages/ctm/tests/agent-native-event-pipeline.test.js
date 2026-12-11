'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Kernel = require('../lib/agent-session-kernel');
const { createAgentWebStreamIngress } = require('../lib/agent-web-stream-ingress');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'agent-native');
const PROVIDERS = ['memda', 'codex', 'claude', 'opencode'];

function durableAdapter() {
  const rows = [];
  return {
    rows,
    appendRuntimeEvent(input) {
      const prior = rows.find((row) => row.idempotencyKey === input.idempotencyKey);
      if (prior) return prior;
      const row = { id: rows.length + 1, ...input };
      rows.push(row);
      return row;
    },
    listRuntimeEvents(sessionId, options = {}) {
      let found = rows.filter((row) => row.ctmSessionId === sessionId &&
        (!options.eventType || row.type === options.eventType));
      found = found.sort((left, right) => left.id - right.id);
      if (options.newestFirst) found = found.slice().reverse();
      return found.slice(0, Number(options.limit || found.length) || found.length);
    },
  };
}

function workRecord(provider) {
  if (provider === 'memda') return {
    type: 'memda_part', partType: 'lane_event', uuid: 'pipeline-work-memda',
    data: { items: [{ label: 'Verify durable replay', status: 'running' }], current: 'Verify durable replay' },
  };
  if (provider === 'codex') return {
    type: 'response_item', payload: { type: 'function_call', name: 'update_plan', call_id: 'pipeline-work-codex',
      arguments: JSON.stringify({ plan: [{ step: 'Verify durable replay', status: 'in_progress' }] }) },
  };
  if (provider === 'claude') return {
    type: 'assistant', uuid: 'pipeline-work-claude', message: { role: 'assistant', content: [{
      type: 'tool_use', id: 'pipeline-work-claude-tool', name: 'TodoWrite',
      input: { todos: [{ content: 'Verify durable replay', status: 'in_progress' }] },
    }] },
  };
  return null;
}

test('stream projection carries canonical identity and revision to the browser', () => {
  const ingress = createAgentWebStreamIngress({
    recordCanonicalEvent: () => ({ id: 'message-1', seq: 42, type: 'assistant', role: 'assistant', data: { text: 'done' } }),
  });
  const source = { sessionId: 'provider-session', type: 'assistant', data: { text: 'done' } };
  const canonical = ingress.canonicalize('ctm-session', source, { adapter: 'claude' });
  const payload = ingress.projectWsPayload('ctm-session', source, canonical);
  assert.equal(payload.id, 'message-1');
  assert.equal(payload.revision, 42);
  assert.equal(payload.data.revision, 42);
});

test('recorded native providers survive server ingress and durable replay', () => {
  for (const provider of PROVIDERS) {
    const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${provider}.json`), 'utf8'));
    const sessionId = `durable-native-${provider}`;
    const records = fixture.records.concat(workRecord(provider) || []);
    const native = Kernel.canonicalizeProviderRecords(provider, records, {
      sessionId, providerSessionId: `provider-${provider}`,
    });
    const db = durableAdapter();
    Kernel.resetSequenceCache();
    const ingress = createAgentWebStreamIngress({
      recordCanonicalEvent: (id, event, context) => Kernel.recordCanonicalEvent(db, id, event, context),
    });
    native.forEach((event) => ingress.canonicalize(sessionId, event, {
      adapter: provider, agentSessionId: `provider-${provider}`,
    }));

    const replay = Kernel.replayCanonicalEvents(db, sessionId, { limit: 10000 });
    const byType = (type) => replay.events.filter((event) => event.type === type);

    assert.equal(ingress.getCounters().canonicalizations, native.length, `${provider}: one ingress canonicalization per native event`);
    assert.equal(db.rows.length, native.length, `${provider}: one durable row per native event`);
    assert.equal(replay.lastSeq, native.length, `${provider}: durable high-water mark`);
    assert.ok(byType('tool.completed').length, `${provider}: tool replay`);
    assert.ok(byType('approval.requested').length, `${provider}: approval replay`);
    assert.equal(byType('queue.updated').length, 1, `${provider}: queue replay`);
    assert.match(replay.events.filter((event) => event.data?.isFinal).map((event) => event.text).join('\n'),
      /Implemented and verified/, `${provider}: final answer replay`);
    if (provider !== 'opencode') {
      const work = byType('work.updated').pop();
      assert.equal(work.data.current, 'Verify durable replay', `${provider}: native work replay`);
    }
  }
});

// ── One native provider record travels the narrow side channel to exactly one
// owner-accepted activity and one durable selector revision. The envelope carries no command,
// output or environment, and a child/worker actor can never displace the root selection.
const Database = require('better-sqlite3');
const { SessionStream } = require('../lib/session-stream');
const { createSessionWorkspaceActivityStore } = require('../lib/storage/session-workspace-activity-store');
const { createSessionWorkspaceTrackingRuntime } = require('../lib/session-workspace-tracking-runtime');

const PIPELINE_KEY = '/repo/.git\u0000/repo/.git';
const PIPELINE_SOURCE_PATH = '/repo/rollout.jsonl';
const PIPELINE_READER_ID = 'reader-pipeline';

// Sanitized host provenance in the ACTUAL shape the production reader publishes: the canonical
// transcript path, the proven-identity flag, the real inode the fingerprint was derived from, the
// verified size for the generation, and the reader generation fence. Never a private path.
function hostProvenance(extra = {}) {
  return {
    byteStart: 0, byteEnd: 420, ino: 77, sourceFilePath: PIPELINE_SOURCE_PATH,
    identityVerified: true, readerId: PIPELINE_READER_ID, resetSerial: 0, sourceSize: 420,
    ...extra,
  };
}

function nativeRecord({ id, cwd }) {
  return {
    type: 'event_msg', timestamp: '2026-10-14T18:39:24.161Z',
    payload: {
      type: 'item_completed', thread_id: 'codex-pipeline-thread', turn_id: 'native-turn-9',
      started_at_ms: 1792000000000, completed_at_ms: 1792000001000,
      item: {
        type: 'CommandExecution', id, cwd, parsed_cmd: [],
        command: ['/bin/zsh', '-c', 'git status'],
        source: 'unified_exec_startup', status: 'completed', exit_code: 0,
        aggregated_output: 'pipeline output that must never reach the owner',
      },
    },
  };
}

function pipelineHarness() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_workspace_activity (
    session_id TEXT PRIMARY KEY, session_epoch INTEGER NOT NULL,
    state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const store = createSessionWorkspaceActivityStore(() => db);
  store.beginSessionWorkspaceEpoch('ctm-pipeline');
  const observed = [];
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => store.applySessionWorkspaceActivity(event),
    bindSessionWorkspaceActivitySource: (input, options) => store.bindSessionWorkspaceActivitySource(input, options),
    observeWorkspace: async ({ path: dir }) => {
      observed.push(dir);
      return { workspace: { key: PIPELINE_KEY, incarnation: 'v2:11:22', root: dir },
        checkout: { kind: 'branch', branch: dir.split('/').pop(), ref: `refs/heads/${dir.split('/').pop()}`, oid: 'a'.repeat(40) },
        tracked: { state: 'known', dirtyPaths: 0 }, integration: { state: 'known', patchUniqueCommits: 0 } };
    },
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const delivered = [];
  const rejections = [];
  // One stable session object: the runtime's WeakMap state (and its CTM session epoch) is keyed
  // by object identity, so a fresh object per delivery would bump the owner epoch every time.
  const session = { id: 'ctm-pipeline' };
  stream.on('workspace-activity', (payload) => {
    delivered.push(payload);
    // The production listener re-applies the mapped provider→CTM guard, then the runtime.
    const { activity, provenance } = payload;
    runtime.observeNativeActivity(session, {
      eventId: activity.eventId, actorId: activity.actorId, actorRole: activity.actorRole,
      sourceId: provenance.sourceId, sourceFingerprint: provenance.sourceFingerprint,
      sourceResetReason: provenance.sourceResetReason,
      // The proof the reader published must travel through the listener unchanged.
      sourceFilePath: provenance.sourceFilePath,
      identityVerified: provenance.identityVerified === true,
      ino: provenance.ino, readerId: provenance.readerId, resetSerial: provenance.resetSerial,
      sourceSize: provenance.sourceSize,
      providerSessionId: 'codex-pipeline-thread',
      path: activity.path,
      evidenceKind: activity.evidenceKind, orderingKind: activity.orderingKind,
      phase: activity.phase, observedAt: activity.observedAt, sourceSeq: activity.sourceSeq,
    }).then((result) => { if (!result?.accepted) rejections.push(result); });
  });
  const state = stream._createSessionState('codex-pipeline-thread', 'ctm-pipeline', PIPELINE_SOURCE_PATH);
  stream._state.set('codex-pipeline-thread', state);
  return { db, store, runtime, stream, state, session, delivered, rejections, observed };
}

test('one native completion produces exactly one owner activity and one durable selector revision', async () => {
  const harness = pipelineHarness();
  harness.stream._processEntry('codex-pipeline-thread', harness.state,
    nativeRecord({ id: 'exec-pipe-1', cwd: 'file:///repo/.worktrees/pipeline-branch' }),
    hostProvenance());
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(harness.delivered.length, 1, 'one provider record, one side-channel record');
  assert.deepEqual(harness.rejections, []);
  const tracking = harness.store.readSessionWorkspaceTracking('ctm-pipeline');
  assert.equal(tracking.selectionVersion, 1, 'exactly one durable selector revision');
  assert.equal(tracking.selection.path, '/repo/.worktrees/pipeline-branch');
  assert.equal(tracking.selection.phase, 'execution-completed');
  assert.equal(tracking.selection.ordering, 'completion-observed');
  assert.equal(tracking.nextActivitySeq, 1);
  assert.equal(Object.keys(tracking.sourceBindings).length, 1, 'one owner-authorized source generation');
  assert.deepEqual(harness.observed, ['/repo/.worktrees/pipeline-branch'], 'Git is probed for the observed executor cwd');

  // The narrow envelope never carries the command, its output or the raw provider payload.
  const serialized = JSON.stringify(harness.delivered);
  assert.doesNotMatch(serialized, /git status|aggregated_output|parsed_cmd|pipeline output/);
  assert.equal(Object.keys(harness.delivered[0].activity).some((key) => /command|output|env|payload/i.test(key)), false);
  harness.db.close();
});

test('a repeated item/phase is a replay and never becomes a second selector revision', async () => {
  const harness = pipelineHarness();
  const record = nativeRecord({ id: 'exec-pipe-dup', cwd: 'file:///repo/.worktrees/pipeline-branch' });
  const provenance = hostProvenance();
  harness.stream._processEntry('codex-pipeline-thread', harness.state, record, provenance);
  await new Promise((resolve) => setImmediate(resolve));
  const firstVersion = harness.store.readSessionWorkspaceTracking('ctm-pipeline').selectionVersion;
  harness.stream._processEntry('codex-pipeline-thread', harness.state, record, provenance);
  await new Promise((resolve) => setImmediate(resolve));
  const after = harness.store.readSessionWorkspaceTracking('ctm-pipeline');
  assert.equal(after.selectionVersion, firstVersion, 'the same item/phase/byte position adds no revision');
  assert.ok(harness.rejections.length >= 1);
  assert.ok(['duplicate_event', 'source_replay'].includes(harness.rejections[0].reason), harness.rejections[0].reason);
  harness.db.close();
});
// The server's mapped native workspace-activity guard, exercised through the
// REAL production ingress factory (lib/native-workspace-activity-ingress.js) — the same factory
// server.js constructs and hands to the tracking runtime as its `isCurrentNativeActivity` fence.
// The guard requires the record's provider thread to be the session's CURRENT native mapping,
// requires the declared CTM id to be that same session, and requires the bytes to come from the
// session's canonical live transcript — never the executor cwd, an archive or a `.bak` rotation.
const { createNativeWorkspaceActivityIngress } = require('../lib/native-workspace-activity-ingress');

/** The live SessionStream link, mocked with the real contract: a frozen narrow
 * `{ctmSessionId, providerSessionId, filePath}` for the EXACT owner/provider pair, else null. The
 * legacy `_activeSessionStreamPath` cache is deliberately not provided, so a surviving use of it
 * inside the guard fails instead of quietly authorizing a stale path. */
function liveLinkedSource(live, livePath = '/repo/rollout.jsonl') {
  return {
    getLinkedSource: (ctmSessionId, providerSessionId) => {
      if (!live || !livePath) return null;
      if (String(ctmSessionId || '') !== String(live.id)) return null;
      if (String(providerSessionId || '') !== String(live._claudeSessionId)) return null;
      return Object.freeze({
        ctmSessionId: String(live.id), providerSessionId: String(live._claudeSessionId), filePath: livePath,
      });
    },
  };
}

function serverSandbox({ live = null, livePath = '/repo/rollout.jsonl', runtime = null } = {}) {
  const calls = { observe: [], diagnostics: [], rechecks: [] };
  const ingress = createNativeWorkspaceActivityIngress({
    getSession: (id) => (live && live.id === id ? live : null),
    findLiveSessionByAnyId: (id) => (live && (live.id === id || live._claudeSessionId === id) ? live : null),
    getSessionStream: () => liveLinkedSource(live, livePath),
    recordSessionDiagnostic: (sessionId, event, details) => calls.diagnostics.push({ sessionId, event, details }),
    scheduleBranchRecheck: (id) => calls.rechecks.push(id),
    // One wrapper for both paths: the override is consulted only for the RESULT, so every
    // delivered record is still recorded in calls.observe exactly once.
    observeNativeActivity: (session, input) => {
      calls.observe.push({ sessionId: session.id, input });
      return runtime ? runtime(session, input) : Promise.resolve({ accepted: true });
    },
  });
  return { calls, ingress };
}


function nativePayload(overrides = {}) {
  return {
    provider: 'codex', agentSessionId: 'codex-thread-1', providerSessionId: 'codex-thread-1',
    ctmSessionId: 'ctm-1',
    activity: {
      eventId: 'codex:codex-thread-1:exec-1:execution-completed', actorId: 'codex-thread-1',
      actorRole: 'foreground', sourceId: 'codex:codex-thread-1', sourceEpoch: null, sourceSeq: 0,
      path: '/repo/.worktrees/feature-A', evidenceKind: 'executor-cwd',
      orderingKind: 'completion-observed', phase: 'execution-completed',
      observedAt: '2026-10-14T18:39:24.161Z',
    },
    provenance: {
      byteStart: 0, byteEnd: 420, sourceId: 'codex:codex-thread-1',
      sourceFilePath: PIPELINE_SOURCE_PATH,
      sourceFingerprint: 'f'.repeat(64), sourceResetReason: null,
      readerId: 'reader-1', resetSerial: 0, ino: 42, identityVerified: true,
      nativeThreadId: 'codex-thread-1', nativeTurnId: 'turn-1', startedAtMs: 1, completedAtMs: 2,
    },
    ...overrides,
  };
}

test('server maps native activity through the strict provider -> CTM guard before the owner', async () => {
  const live = { id: 'ctm-1', _claudeSessionId: 'codex-thread-1' };
  const ok = serverSandbox({ live });
  ok.ingress.observeNativeWorkspaceActivity(nativePayload());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ok.calls.observe.length, 1, 'a fully mapped record reaches the runtime');
  assert.equal(ok.calls.observe[0].sessionId, 'ctm-1');
  assert.equal(ok.calls.observe[0].input.path, '/repo/.worktrees/feature-A');
  assert.equal(ok.calls.observe[0].input.sourceId, 'codex:codex-thread-1');
  assert.equal(ok.calls.observe[0].input.orderingKind, 'completion-observed');
  assert.equal(ok.calls.observe[0].input.identityVerified, true);
  assert.equal(ok.calls.observe[0].input.readerId, 'reader-1');
  assert.deepEqual(ok.calls.diagnostics, []);
  assert.deepEqual(ok.calls.rechecks, ['ctm-1']);

  // A declared CTM id that disagrees with the provider's live mapping is refused.
  const mismatch = serverSandbox({ live });
  mismatch.ingress.observeNativeWorkspaceActivity(nativePayload({ ctmSessionId: 'ctm-other' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(mismatch.calls.observe, []);
  assert.deepEqual(mismatch.calls.diagnostics.map((entry) => entry.details.reason), ['ctm_mapping_mismatch']);

  // An unmapped provider session is refused.
  const unmapped = serverSandbox({ live: null });
  unmapped.ingress.observeNativeWorkspaceActivity(nativePayload());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unmapped.calls.observe, []);
  assert.deepEqual(unmapped.calls.diagnostics.map((entry) => entry.details.reason), ['unmapped_provider_session']);

  // A record whose payload thread is not this tab's provider session is refused.
  const foreign = serverSandbox({ live });
  const payload = nativePayload();
  foreign.ingress.observeNativeWorkspaceActivity({ ...payload, provenance: { ...payload.provenance, nativeThreadId: 'other-thread' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(foreign.calls.observe, []);
  assert.deepEqual(foreign.calls.diagnostics.map((entry) => entry.details.reason), ['provider_thread_mismatch']);

  // The executor cwd is NOT a source identity: an archive path is refused on the transcript path.
  const archived = serverSandbox({ live });
  archived.ingress.observeNativeWorkspaceActivity(nativePayload({
    provenance: { ...payload.provenance, sourceFilePath: '/repo/rollout.jsonl.bak' },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(archived.calls.observe, []);
  assert.deepEqual(archived.calls.diagnostics.map((entry) => entry.details.reason), ['archive_source']);

  // Any other transcript is not this session's canonical live source.
  const otherSource = serverSandbox({ live });
  otherSource.ingress.observeNativeWorkspaceActivity(nativePayload({
    provenance: { ...payload.provenance, sourceFilePath: '/repo/other-rollout.jsonl' },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(otherSource.calls.observe, []);
  assert.deepEqual(otherSource.calls.diagnostics.map((entry) => entry.details.reason), ['unmapped_source_path']);

  // Every diagnostic is bounded: IDs, byte position and reason only — never a path or a command.
  for (const entry of [...mismatch.calls.diagnostics, ...unmapped.calls.diagnostics,
    ...foreign.calls.diagnostics, ...archived.calls.diagnostics, ...otherSource.calls.diagnostics]) {
    assert.deepEqual(Object.keys(entry.details).sort(),
      ['byteEnd', 'byteStart', 'provider', 'providerSessionId', 'reason', 'sourceId']);
    assert.doesNotMatch(JSON.stringify(entry.details), /\/repo|zsh/);
  }
});

test('a repeated identical disposition is coalesced, and normal traffic writes nothing', async () => {
  const live = { id: 'ctm-1', _claudeSessionId: 'codex-thread-1' };
  const sandbox = serverSandbox({ live });
  // A duplicate/replay is NORMAL traffic: the runtime refuses it and the guard logs nothing.
  sandbox.ingress.observeNativeWorkspaceActivity(nativePayload({ ctmSessionId: 'ctm-other' }));
  sandbox.ingress.observeNativeWorkspaceActivity(nativePayload({ ctmSessionId: 'ctm-other' }));
  sandbox.ingress.observeNativeWorkspaceActivity(nativePayload({ ctmSessionId: 'ctm-other' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sandbox.calls.diagnostics.length, 1,
    'a repeated identical disposition is coalesced into one bounded diagnostic, not a storm');
});

test('isCurrentNativeActivity re-checks the live session, the provider mapping and the canonical live source', () => {
  const live = { id: 'ctm-1', _claudeSessionId: 'codex-thread-1' };
  const { isCurrentNativeActivity } = serverSandbox({ live }).ingress;
  assert.equal(isCurrentNativeActivity(live, { providerSessionId: 'codex-thread-1', sourceFilePath: PIPELINE_SOURCE_PATH }), true,
    'the live session, its current provider thread and the exact linked transcript all agree');
  assert.equal(isCurrentNativeActivity(live), true, 'no provider/source claim still requires the live session');
  assert.equal(isCurrentNativeActivity({ id: 'ctm-1', _claudeSessionId: 'codex-thread-1' }, { providerSessionId: 'codex-thread-1' }), false,
    'a detached session with the same id is not the live one');
  assert.equal(isCurrentNativeActivity(live, { providerSessionId: 'other-thread' }), false,
    'a relinked provider thread fails the fence');
  assert.equal(isCurrentNativeActivity(live, { providerSessionId: 'codex-thread-1', sourceFilePath: '/repo/other-rollout.jsonl' }), false,
    'another transcript is not this pair\'s linked source');
  assert.equal(isCurrentNativeActivity(live, { providerSessionId: 'codex-thread-1', sourceFilePath: `${PIPELINE_SOURCE_PATH}.bak` }), false,
    'an archived transcript never satisfies the canonical-live-source fence');
  // No live link for THIS pair: the same live session object (so the reference fence passes) with
  // an empty link and a real source claim — the refusal must come from the missing link itself.
  const noLink = serverSandbox({ live, livePath: '' });
  assert.equal(noLink.ingress.isCurrentNativeActivity(
    live, { providerSessionId: 'codex-thread-1', sourceFilePath: PIPELINE_SOURCE_PATH }), false,
    'no live link for the pair means no attribution');
});

test('the ingress factory touches no getter or runtime callback until a record is delivered', async () => {
  const live = { id: 'ctm-1', _claudeSessionId: 'codex-thread-1' };
  const touched = [];
  const ingress = createNativeWorkspaceActivityIngress({
    getSession: (id) => { touched.push('getSession'); return live.id === id ? live : null; },
    findLiveSessionByAnyId: (id) => { touched.push('findLiveSessionByAnyId'); return (live.id === id || live._claudeSessionId === id) ? live : null; },
    getSessionStream: () => { touched.push('getSessionStream'); return liveLinkedSource(live); },
    recordSessionDiagnostic: () => { touched.push('recordSessionDiagnostic'); },
    scheduleBranchRecheck: () => { touched.push('scheduleBranchRecheck'); },
    observeNativeActivity: () => { touched.push('observeNativeActivity'); return Promise.resolve({ accepted: true }); },
  });
  assert.deepEqual(touched, [], 'construction is pure: no getter and no runtime callback runs yet');
  // This is the server's boot order — the ingress exists before the runtime it will be handed to.
  ingress.observeNativeWorkspaceActivity(nativePayload());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(touched.includes('observeNativeActivity'), 'the runtime forwarder is reached lazily, at delivery');
  assert.deepEqual(touched.filter((name) => name === 'recordSessionDiagnostic'), [], 'an accepted record reports nothing');
});

test('a transient owner/Git failure stays silent, and only an allowlisted final disposition is reported', async () => {
  const live = { id: 'ctm-1', _claudeSessionId: 'codex-thread-1' };
  const transient = serverSandbox({ live, runtime: () => Promise.resolve({ accepted: false, transient: true }) });
  transient.ingress.observeNativeWorkspaceActivity(nativePayload());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transient.calls.observe.length, 1, 'the record still reaches the runtime once');
  assert.deepEqual(transient.calls.diagnostics, [], 'a transient failure is retained for the next drain, not reported');
  assert.deepEqual(transient.calls.rechecks, [], 'nothing is rechecked until the owner accepts');

  // A real owner refusal that names a mapping/source/capacity problem is reported, exactly once.
  const refused = serverSandbox({ live, runtime: () => Promise.resolve({ accepted: false, reason: 'source_capacity' }) });
  refused.ingress.observeNativeWorkspaceActivity(nativePayload());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(refused.calls.diagnostics.map((entry) => entry.details.reason), ['source_capacity']);
  assert.deepEqual(refused.calls.rechecks, [], 'a refusal is never a recheck');

  // Normal traffic (a duplicate/replay reason outside the closed disposition set) writes nothing.
  const replay = serverSandbox({ live, runtime: () => Promise.resolve({ accepted: false, reason: 'source_replay' }) });
  replay.ingress.observeNativeWorkspaceActivity(nativePayload());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replay.calls.observe.length, 1);
  assert.deepEqual(replay.calls.diagnostics, [], 'a non-allowlisted reason is normal traffic, never a diagnostic');
});

// The asynchronous SessionStream is the SOLE native activity
// producer now that the conversation read lane no longer feeds native selection, and its narrow
// side channel runs BEFORE display/message filtering. One eligible completion arriving amid
// irrelevant, malformed and partial traffic must produce exactly one owner activity.
test('the async stream is the sole native activity producer and runs before display filtering', async () => {
  const harness = pipelineHarness();
  const display = [];
  const rejected = [];
  harness.stream.on('event', (evt) => display.push(evt));
  harness.stream.on('workspace-activity-rejected', (payload) => rejected.push(payload));

  // Irrelevant traffic: an ordinary message is not native execution evidence.
  harness.stream._processEntry('codex-pipeline-thread', harness.state, {
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'not activity' }] },
  }, hostProvenance({ byteStart: 0, byteEnd: 120 }));
  // Malformed traffic: a completion wrapper that carries no item at all.
  harness.stream._processEntry('codex-pipeline-thread', harness.state, {
    type: 'event_msg', payload: { type: 'item_completed' },
  }, hostProvenance({ byteStart: 120, byteEnd: 180 }));
  // Partial traffic: an execution item missing the fields that prove a process actually ran.
  harness.stream._processEntry('codex-pipeline-thread', harness.state, {
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: 'codex-pipeline-thread', item: { type: 'CommandExecution', id: 'exec-partial' } },
  }, hostProvenance({ byteStart: 180, byteEnd: 240 }));

  const displayBefore = display.length;
  // The eligible completion, later in the same tail: the async stream is the only producer.
  harness.stream._processEntry('codex-pipeline-thread', harness.state,
    nativeRecord({ id: 'exec-sole-reader', cwd: 'file:///repo/.worktrees/sole-reader' }),
    hostProvenance({ byteStart: 240, byteEnd: 660 }));
  assert.equal(display.length, displayBefore, 'a native completion fabricates no display/ring event');

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.delivered.length, 1, 'exactly one activity, produced by the async stream');
  assert.equal(harness.delivered[0].provider, 'codex');
  assert.equal(harness.delivered[0].ctmSessionId, 'ctm-pipeline');
  assert.equal(harness.delivered[0].providerSessionId, 'codex-pipeline-thread');
  assert.equal(harness.delivered[0].activity.path, '/repo/.worktrees/sole-reader');
  assert.deepEqual(rejected, [], 'irrelevant/malformed/partial traffic is not a native rejection');
  assert.deepEqual(harness.rejections, []);
  const tracking = harness.store.readSessionWorkspaceTracking('ctm-pipeline');
  assert.equal(tracking.selection.path, '/repo/.worktrees/sole-reader');
  assert.equal(tracking.selectionVersion, 1, 'exactly one durable selector revision');
  assert.equal(harness.observed.length, 1, 'the single activity drove exactly one Git observation');
  harness.db.close();
});

// ── lib/native-workspace-activity-ingress.js, "not installed YET" ──────────────────────
// A native completion can be READ from the canonical rollout before the CTM<->provider link is
// installed: the transcript is tailed by the ordinary watcher/reconcile lane, while `linkSession`
// lands later (lib/codex-restore-linker.js:232, lib/api/session-stream.js:35). Dropping that record
// loses the workspace it proved until some LATER completion rewrites the transcript, so the sidebar
// badge keeps the old branch. The forced order below is the whole point: the record is read while
// unlinked and NOTHING re-reads it afterwards, so only the ingress's own retention + re-attempt —
// driven by the stream's `'link'` announcement (lib/session-stream.js:530), never a poll — can
// still deliver it. Real tailer, real ingress, real owner store: no test double on that path.
const PRE_LINK_CTM_ID = 'ctm-prelink';
const PRE_LINK_PROVIDER_ID = 'codex-pipeline-thread';
const PRE_LINK_CWD = 'file:///repo/.worktrees/feature-b/nested/checkout';
const PRE_LINK_PATH = '/repo/.worktrees/feature-b/nested/checkout';

// The owner path is promise-only work here (in-memory store, stubbed probe), so let every microtask
// turn run instead of sleeping on a condition.
async function settleOwner() {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

function preLinkHarness() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_workspace_activity (
    session_id TEXT PRIMARY KEY, session_epoch INTEGER NOT NULL,
    state_json TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const store = createSessionWorkspaceActivityStore(() => db);
  store.beginSessionWorkspaceEpoch(PRE_LINK_CTM_ID);
  const runtime = createSessionWorkspaceTrackingRuntime({
    beginSessionWorkspaceEpoch: (id) => store.beginSessionWorkspaceEpoch(id),
    applySessionWorkspaceActivity: (event) => store.applySessionWorkspaceActivity(event),
    bindSessionWorkspaceActivitySource: (input, options) => store.bindSessionWorkspaceActivitySource(input, options),
    observeWorkspace: async ({ path: dir }) => ({
      workspace: { key: `${dir}\u0000.git`, incarnation: 'v2:11:22', root: dir },
      checkout: { kind: 'branch', branch: dir.split('/').pop(), ref: `refs/heads/${dir.split('/').pop()}`, oid: 'b'.repeat(40) },
      tracked: { state: 'known', dirtyPaths: 0 }, integration: { state: 'known', patchUniqueCommits: 0 },
    }),
    onChange: () => {}, onError: () => {}, now: () => 1000,
  });
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  // One stable session object: the runtime's WeakMap state is keyed by object identity.
  const session = { id: PRE_LINK_CTM_ID, cwd: '/repo', _claudeSessionId: PRE_LINK_PROVIDER_ID };
  const diagnostics = [];
  let rechecks = 0;
  const ingress = createNativeWorkspaceActivityIngress({
    getSession: (id) => (id === session.id ? session : null),
    findLiveSessionByAnyId: (id) => (id === session.id || id === session._claudeSessionId ? session : null),
    getSessionStream: () => stream,
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    scheduleBranchRecheck: () => { rechecks += 1; },
    observeNativeActivity: (current, input) => runtime.observeNativeActivity(current, input),
  });
  stream.on('workspace-activity', (payload) => ingress.observeNativeWorkspaceActivity(payload));
  return { db, store, stream, ingress, diagnostics, rechecks: () => rechecks };
}

test('a native completion read before its provider link lands still reaches the owner once the link lands', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prelink-'));
  try {
    const rollout = path.join(dir, 'rollout-native-b.jsonl');
    fs.writeFileSync(rollout, `${JSON.stringify(nativeRecord({ id: 'exec-prelink-b', cwd: PRE_LINK_CWD }))}\n`);
    const harness = preLinkHarness();
    const { stream, store, ingress, diagnostics } = harness;

    // (1) FORCED ORDER: the transcript is tailed while the CTM <-> provider pair is NOT linked yet.
    const state = stream._createSessionState(PRE_LINK_PROVIDER_ID, PRE_LINK_CTM_ID, rollout);
    stream._state.set(PRE_LINK_PROVIDER_ID, state);
    assert.equal(stream.getLinkedSource(PRE_LINK_CTM_ID, PRE_LINK_PROVIDER_ID), null, 'the forced order starts unlinked');
    await stream._readAndProcessOnce(PRE_LINK_PROVIDER_ID, rollout, { drain: true, initial: true });
    await settleOwner();
    assert.deepEqual(diagnostics.map((entry) => entry.details.reason), ['unmapped_source_path'],
      'an unlinked canonical source is refused, not trusted');
    assert.equal(store.readSessionWorkspaceTracking(PRE_LINK_CTM_ID)?.selection ?? null, null,
      'the owner was never handed the refused record');

    // (2) The link lands — production announces it and nothing re-reads the transcript.
    stream.linkSession(PRE_LINK_CTM_ID, PRE_LINK_PROVIDER_ID, rollout);
    await settleOwner();

    // (3) The workspace the completion proved must reach the durable owner.
    assert.equal(store.readSessionWorkspaceTracking(PRE_LINK_CTM_ID)?.selection?.path ?? null, PRE_LINK_PATH,
      'the retained native completion reached the owner after the link landed');
    assert.equal(ingress.deferredNativeActivityCount(), 0, 'the retained record is released once accepted');
    assert.equal(harness.rechecks(), 1, 'the accepted re-attempt refreshes the branch');
    assert.deepEqual(diagnostics.map((entry) => entry.details.reason), ['unmapped_source_path'],
      'the one refusal disposition is still written exactly once');
    harness.db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The other side of the same contract: a refusal the record CANNOT outgrow stays immediate and is
// never retained, so retention can never turn a real problem into a silently pending one.
test('a permanent native refusal is reported at once and never retained', () => {
  const harness = preLinkHarness();
  harness.ingress.observeNativeWorkspaceActivity({
    agentSessionId: PRE_LINK_PROVIDER_ID, ctmSessionId: PRE_LINK_CTM_ID, providerSessionId: PRE_LINK_PROVIDER_ID,
    provenance: { nativeThreadId: PRE_LINK_PROVIDER_ID, sourceFilePath: '/repo/rollout.jsonl.bak',
      identityVerified: true, ino: 77, sourceId: `codex:${PRE_LINK_PROVIDER_ID}`, sourceFingerprint: 'f'.repeat(64) },
    activity: { eventId: `codex:${PRE_LINK_PROVIDER_ID}:exec-bak:execution-completed`, actorRole: 'foreground',
      evidenceKind: 'executor-cwd', orderingKind: 'completion-observed', phase: 'execution-completed',
      sourceSeq: 1, path: PRE_LINK_PATH },
  });
  assert.deepEqual(harness.diagnostics.map((entry) => entry.details.reason), ['archive_source']);
  assert.equal(harness.ingress.deferredNativeActivityCount(), 0, 'a permanent refusal is never retained');
  harness.db.close();
});
