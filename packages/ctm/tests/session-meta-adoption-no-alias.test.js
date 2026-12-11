'use strict';

//
// Rule: the page never writes into a subtree shared with the delta client's held rows.
// `reprojectRow` path-local copy-on-write, so a resolved row (`CTMSessionListDelta.resolveMessage` ->
// `onSessionsList`) shares every subtree the COW did not rewrite with the row the client keeps in
// `state.byId` -- `agentSessions`, `agentSessionIds`, `workspaceTracking`, ... included.
//
// `_ensureTerminalSessionClientShape` (public/js/terminal/runtime-20.js) adopted such a row with a
// shallow spread, so `s.meta.agentSessions` WAS the held row's array. The client's own agent-link
// handlers then mutate those arrays in place (`s.meta.agentSessionIds.unshift(...)`,
// `s.meta.agentSessions.unshift(...)`), which wrote the mutation into the row the client holds. The
// fix gives `s.meta` its own one-level copies of every array/plain-object value it takes from `meta`.
//
// These tests load the REAL `_ensureTerminalSessionClientShape` from runtime-20.js and the REAL
// `onSessionTokenCaptured` mutator from index.html (the same `new Function('context', 'with (context)
// ...')` pattern tests/warm-session-selection-contract.test.js uses for a runtime-20 function), adopt a
// DEEP-FROZEN resolved row, then run the mutator and assert nothing threw and the row is byte-identical.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource } = require('./helpers/source-slice');

const RUNTIME_20_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-20.js'), 'utf8');
const INDEX_HTML_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

const ON_TOKEN_CAPTURED = extractFunctionSource(INDEX_HTML_SOURCE, 'onSessionTokenCaptured').text;
// The REAL warm-build guard
// runtime-20.js now routes every warm-live createTerminal through.
const WARM_GUARD_SOURCE = extractFunctionSource(fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal', 'warm-terminal-guard.js'), 'utf8'), '_buildWarmTerminalOrStub').text;
const ClientErrorSink = require('../public/js/client-error-sink.js');

// The pre-fix adoption line, rebuilt in memory from the shipped file so the "before" arm below runs the
// real code path it replaced. Nothing on disk is reverted.
const ADOPT_NEEDLE = 's.meta = { ...(s.meta || {}), ...(meta || {}) }';
const PRE_FIX_SOURCE = RUNTIME_20_SOURCE
  .split('\n')
  .map((line) => (line.includes(ADOPT_NEEDLE) ? '    s.meta = { ...(s.meta || {}), ...(meta || {}) };' : line))
  .join('\n');

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

// A resolved session-list row: the object shape the delta client hands `onSessionsList`.
function resolvedRow(extra) {
  return Object.assign({
    id: 'row-1',
    label: 'row one',
    title: 'row one',
    status: 'stopped',
    liveStatus: 'stopped',
    workspaceTracking: { git: { branch: 'main', tracked: { dirtyPaths: ['a.js'] } } },
    runtimeWork: { updatedAt: 1_800_000_000_000 },
    agentSessions: [{ agentSessionId: 'agent-1', ctmSessionId: 'row-1' }],
    agentSessionIds: ['agent-1'],
  }, extra || {});
}

// The page context `_ensureTerminalSessionClientShape` runs in, with every collaborator stubbed.
// `runtimeSource` defaults to the shipped file and exists so the counter-case can load the pre-fix line.
// `overrides` replaces collaborators (a throwing createTerminal, a fake DOM, a real error sink).
function pageContext(existing, runtimeSource = RUNTIME_20_SOURCE, overrides = {}) {
  const state = { sessions: new Map(), tabOrder: [], activeTab: null };
  if (existing) state.sessions.set(existing.id, existing);
  const calls = { created: [], stubbed: [], warm: [], released: [], disposed: [], memdaDisposed: [] };
  const context = {
    state,
    normalizeLiveSessionStatus: (value) => (value === undefined || value === null ? 'unknown' : String(value)),
    _sessionIsNativeMemda: () => false,
    _terminalReleaseSessionAttachmentSources: (s) => calls.released.push(s),
    _disposeSessionClientSurface: (s) => calls.disposed.push(s),
    _disposeMemdaSessionController: (id) => calls.memdaDisposed.push(id),
    _presentationStore: { removeSession() {} },
    createTerminal: (id, opts) => {
      calls.created.push([id, opts]);
      state.sessions.set(id, { id, meta: {}, term: {}, needsTerminal: false, needsAttach: false });
    },
    _createTerminalStub: (id) => {
      calls.stubbed.push(id);
      state.sessions.set(id, { id, meta: {}, term: null });
    },
    _registerWarmSessionSurface: (id) => calls.warm.push(id),
    // onSessionTokenCaptured's own collaborators.
    _clientAgentTypeForSession: () => 'claude',
    _clientAgentCaps: () => ({ promptNavigation: 'none' }),
    scanPromptLines() {},
    document: { getElementById: () => null },
    window: {},
  };
  if (typeof overrides === 'function') overrides(context, state, calls);
  /* eslint-disable-next-line no-new-func */
  context._buildWarmTerminalOrStub = new Function('context', `with (context) { return (${WARM_GUARD_SOURCE}); }`)(context);
  /* eslint-disable-next-line no-new-func */
  const run = new Function('context', `with (context) { return { ensure: (${ensureShape(runtimeSource)}), capture: (${ON_TOKEN_CAPTURED}) }; }`)(context);
  return { state, calls, ...run };
}

function snapshot(value) {
  return JSON.stringify(value);
}

function ensureShape(runtimeSource) {
  return extractFunctionSource(runtimeSource, '_ensureTerminalSessionClientShape').text;
}

test('the agent-link unshift writes s.meta’s own arrays, never the resolved row’s', () => {
  const row = deepFreeze(resolvedRow());
  const before = snapshot(row);
  const session = { id: 'row-1', meta: { type: 'pty' }, term: {}, container: null };
  const { state, ensure, capture } = pageContext(session);

  const s = ensure('row-1', row);
  assert.equal(s, state.sessions.get('row-1'), 'the existing tab is reused');

  // The adoption gave s.meta its own copies: same values, different objects.
  assert.deepEqual(s.meta.agentSessions, row.agentSessions, 'the copied array still carries the row’s value');
  assert.notEqual(s.meta.agentSessions, row.agentSessions, 's.meta.agentSessions must not BE the row’s array');
  assert.notEqual(s.meta.agentSessionIds, row.agentSessionIds, 's.meta.agentSessionIds must not BE the row’s array');
  assert.notEqual(s.meta.workspaceTracking, row.workspaceTracking, 's.meta.workspaceTracking must not BE the row’s object');
  assert.equal(s.meta.workspaceTracking.git.branch, 'main', 'the copy carries the row’s value');
  assert.equal(s.meta.label, 'row one', 'scalars are adopted unchanged');

  // The REAL page mutator (index.html onSessionTokenCaptured), against a deep-frozen row.
  assert.doesNotThrow(() => capture({ id: 'row-1', token: 'agent-2' }));

  const meta = state.sessions.get('row-1').meta;
  assert.deepEqual(meta.agentSessionIds, ['agent-2', 'agent-1'], 'the new id is prepended to s.meta');
  assert.equal(meta.agentSessions.length, 2, 'the new agent entry lands on s.meta');
  assert.equal(meta.agentSessions[0].agentSessionId, 'agent-2');
  assert.equal(meta.agentSessionToken, 'agent-2');

  assert.equal(snapshot(row), before, 'the resolved row is byte-identical after the page mutation');
  assert.equal(row.agentSessionIds.length, 1, 'the held row’s array did not gain the token');
  assert.equal(row.agentSessions.length, 1, 'the held row’s array did not gain the agent entry');
  assert.ok(Object.isFrozen(row.agentSessions) && Object.isFrozen(row.agentSessionIds),
    'the row’s arrays are still the frozen originals');
});

test('counter-case: the pre-fix shallow spread aliases the row (the hazard this change removes)', () => {
  const row = deepFreeze(resolvedRow());
  const old = { ...row };
  assert.equal(old.agentSessions, row.agentSessions,
    'the old adoption line shared the row’s array by reference');
  assert.equal(old.workspaceTracking, row.workspaceTracking,
    'and shared every plain-object value too');
  // That sharing is exactly what made the page’s unshift illegal.
  assert.throws(() => old.agentSessions.unshift({ agentSessionId: 'agent-2' }), TypeError,
    'writing through the aliased array hits the held row');
});

test('the fresh-stub path (createTerminal) adopts its own copies as well', () => {
  const row = deepFreeze(resolvedRow({ liveStatus: 'live' }));
  const before = snapshot(row);
  const { state, calls, ensure, capture } = pageContext(null);

  const s = ensure('row-1', row);
  assert.equal(calls.created.length, 1, 'a live row materializes its terminal');
  assert.equal(s, state.sessions.get('row-1'));
  assert.notEqual(s.meta.agentSessions, row.agentSessions);
  assert.doesNotThrow(() => capture({ id: 'row-1', token: 'agent-9' }));
  assert.deepEqual(s.meta.agentSessionIds, ['agent-9', 'agent-1']);
  assert.equal(snapshot(row), before, 'the row is untouched on the create path too');
});

// The "before the fix" arm: the SAME flow, run against runtime-20.js with only the
// adoption line reverted in memory. Pre-fix the page's unshift reaches the deep-frozen held row and
// throws; post-fix it writes s.meta's own arrays and the row is untouched.
test('before/after: the pre-fix adoption line writes into the held row, the shipped one does not', () => {
  assert.notEqual(PRE_FIX_SOURCE, RUNTIME_20_SOURCE,
    'the pre-fix arm must actually differ from the shipped source (the adoption line was found)');

  const flow = (runtimeSource) => {
    const row = deepFreeze(resolvedRow());
    const { state, ensure, capture } = pageContext({ id: 'row-1', meta: {}, term: {} }, runtimeSource);
    ensure('row-1', row);
    const meta = state.sessions.get('row-1').meta;
    let threw = null;
    try { capture({ id: 'row-1', token: 'agent-2' }); } catch (error) { threw = error; }
    return { row, meta, threw };
  };

  const pre = flow(PRE_FIX_SOURCE);
  assert.equal(pre.meta.agentSessions, pre.row.agentSessions, 'pre-fix, s.meta held the row’s own array');
  assert.equal(pre.meta.agentSessionIds, pre.row.agentSessionIds, 'pre-fix, and the row’s own id list');
  assert.ok(pre.threw instanceof TypeError, 'pre-fix, the page’s unshift writes into the frozen held row');
  assert.deepEqual(pre.row.agentSessionIds, ['agent-1'], 'the held row’s contents are still the originals');

  const post = flow(RUNTIME_20_SOURCE);
  assert.notEqual(post.meta.agentSessions, post.row.agentSessions, 'post-fix, s.meta holds its own array');
  assert.equal(post.threw, null, 'post-fix, the same flow completes without touching the row');
  assert.deepEqual(post.meta.agentSessionIds, ['agent-2', 'agent-1'], 'post-fix, the token lands on s.meta');
});

test('the memda normalisation and non-plain values are unchanged', () => {
  const at = new Date(1_800_000_000_000);
  const row = deepFreeze(resolvedRow({ type: 'memda', agentSessions: [], agentSessionIds: [], at }));
  const { state, ensure } = pageContext({ id: 'row-1', meta: {}, term: {} });
  const s = ensure('row-1', row);
  assert.equal(s.meta.type, 'pty', 'the memda type is still normalised to pty');
  assert.equal(s.meta.at, at, 'a Date is passed by reference, never spread into {}');
  assert.equal(s.meta.at.getTime(), 1_800_000_000_000);
});

// Steady state: every later list frame re-adopts the row at onSessionsList's `existing.meta =` line.
test('the steady-state list adoption owns the row arrays (ownRowMeta), never the held row', () => {
  const Delta = require(path.join(__dirname, '..', 'public', 'js', 'core', 'session-list-delta-client.js'));
  const held = Object.freeze({
    id: 'sess-1', agentSessions: Object.freeze([Object.freeze({ id: 'agent-1' })]),
    agentSessionIds: Object.freeze(['agent-1']), workspaceTracking: Object.freeze({ branch: 'b' }),
    when: new Date(0), title: 't',
  });
  const meta = Delta.ownRowMeta(held);
  assert.notEqual(meta.agentSessions, held.agentSessions);
  assert.notEqual(meta.agentSessionIds, held.agentSessionIds);
  assert.notEqual(meta.workspaceTracking, held.workspaceTracking);
  assert.equal(meta.when, held.when);
  assert.doesNotThrow(() => { meta.agentSessionIds.unshift('agent-2'); meta.agentSessions.unshift({ id: 'agent-2' }); });
  assert.deepEqual(held.agentSessionIds, ['agent-1']);
  assert.deepEqual(meta.agentSessionIds, ['agent-2', 'agent-1']);
  const body = extractFunctionSource(INDEX_HTML_SOURCE, 'onSessionsList').text;
  const adoption = body.split('\n').filter((line) => /existing\.meta = /.test(line));
  assert.equal(adoption.length, 1, 'onSessionsList has one steady-state adoption line');
  assert.match(adoption[0], /CTMSessionListDelta\.ownRowMeta\(/);
});

// --- A failed warm build leaves a stub, not a hole ---

// The page's #terminal-area children, as far as these helpers touch them: createTerminal appends
// `#term-<id>` (index.html:10490) BEFORE it can throw on a missing addon (index.html:10557), and
// _createTerminalStub (runtime-11.js) appends its own container.
function fakeTerminalArea() {
  const nodes = [];
  const append = (id) => {
    const el = { id, remove() { const at = nodes.indexOf(el); if (at >= 0) nodes.splice(at, 1); } };
    nodes.push(el);
    return el;
  };
  return {
    nodes,
    append,
    termCount: () => nodes.filter((node) => node.id.startsWith('term-')).length,
    document: { getElementById: (id) => nodes.find((node) => node.id === id) || null },
  };
}

// The production failure: `new FitAddon.FitAddon()` throws after the container is mounted.
function throwingBuildWorld() {
  const area = fakeTerminalArea();
  const sink = ClientErrorSink.createClientErrorSink({ console: { warn() {} } });
  const overrides = (context, state, calls) => {
    context.document = area.document;
    context.window = { ClientErrors: sink };
    context.createTerminal = (id, opts) => {
      calls.created.push([id, opts]);
      area.append(`term-${id}`);
      throw new ReferenceError('FitAddon is not defined');
    };
    context._createTerminalStub = (id) => {
      if (state.sessions.has(id)) return;
      calls.stubbed.push(id);
      const container = area.append(`term-${id}`);
      state.sessions.set(id, { _id: id, term: null, container, needsTerminal: true });
    };
  };
  return { area, sink, overrides };
}

const liveRow = (id) => deepFreeze(resolvedRow({ id, status: 'running', liveStatus: 'running' }));

test('a warm build that throws leaves a terminalBuildFailed stub, one container, one report', () => {
  const { area, sink, overrides } = throwingBuildWorld();
  const { state, calls, ensure } = pageContext(null, RUNTIME_20_SOURCE, overrides);

  let s;
  assert.doesNotThrow(() => { s = ensure('x', liveRow('x')); }, 'the shape helper never propagates the build throw');
  assert.equal(calls.created.length, 1, 'the warm build was attempted once');
  const stub = state.sessions.get('x');
  assert.ok(stub, 'the session is NOT a hole: state.sessions holds an entry');
  assert.equal(s, stub, 'the helper returns the stub');
  assert.equal(stub.term, null);
  assert.equal(stub.needsTerminal, true, 'activateTab’s needsTerminal path can still materialize it');
  assert.equal(stub.terminalBuildFailed, true);
  assert.equal(stub.meta.liveStatus, 'running', 'row metadata still merges onto the stub');
  assert.equal(area.nodes.filter((node) => node.id === 'term-x').length, 1, 'exactly one #term-x (the orphan was removed)');
  assert.equal(stub.container, area.document.getElementById('term-x'), 'the surviving container is the stub’s own');
  assert.equal(calls.warm.length, 0, 'a stub is never registered as a warm surface');
  const records = sink.snapshot().top.filter((record) => record.scope === 'session-terminal-build');
  assert.equal(records.length, 1, 'one session-terminal-build record');
  assert.equal(records[0].count, 1, 'reported once');
});

test('50 more passes for the same warm-live meta never rebuild and never add a container', () => {
  const { area, sink, overrides } = throwingBuildWorld();
  const { state, calls, ensure } = pageContext(null, RUNTIME_20_SOURCE, overrides);
  ensure('x', liveRow('x'));
  const stub = state.sessions.get('x');
  for (let pass = 0; pass < 50; pass += 1) ensure('x', liveRow('x'));
  assert.equal(calls.created.length, 1, 'createTerminal called 0 more times after the failure');
  assert.equal(area.termCount(), 1, 'exactly one #term-x after 50 more passes');
  assert.equal(state.sessions.get('x'), stub, 'the same stub is kept across passes');
  assert.equal(stub.terminalBuildFailed, true);
  assert.equal(sink.snapshot().top.find((record) => record.scope === 'session-terminal-build').count, 1,
    'no further report: nothing was retried');
});

test('a later successful build (activation retry) replaces the failed stub and clears the flag', () => {
  const { overrides } = throwingBuildWorld();
  let context = null;
  const { state, ensure } = pageContext(null, RUNTIME_20_SOURCE, (c, st, calls) => { overrides(c, st, calls); context = c; });
  ensure('x', liveRow('x'));
  assert.equal(state.sessions.get('x').terminalBuildFailed, true);
  // activateTab's needsTerminal path (frozen, unchanged) builds a FULL entry that replaces the stub.
  const full = { id: 'x', meta: {}, term: {}, needsTerminal: false };
  assert.equal(context._buildWarmTerminalOrStub('x', () => state.sessions.set('x', full)), true);
  assert.equal(state.sessions.get('x'), full);
  assert.equal(full.terminalBuildFailed, undefined, 'the full entry carries no failure flag');
});

test('a conv-only build that returns normally without a terminal is neither reported nor flagged', () => {
  const { area, sink, overrides } = throwingBuildWorld();
  let context = null;
  const { state, ensure } = pageContext(null, RUNTIME_20_SOURCE, (c, st, calls) => { overrides(c, st, calls); context = c; });
  let convOnly = null;
  // createTerminalGated answers a CLI-unavailable session with the conv-only shape and returns normally.
  context.createTerminal = (id) => {
    convOnly = { _id: id, term: null, container: area.append(`term-${id}`), convOnly: true, meta: {} };
    state.sessions.set(id, convOnly);
    return convOnly;
  };
  const s = ensure('c', liveRow('c'));
  assert.equal(state.sessions.get('c'), convOnly, 'the conv-only entry is kept, not replaced by a stub');
  assert.equal(s, convOnly);
  assert.equal(convOnly.terminalBuildFailed, undefined, 'a normal return is never flagged as a failed build');
  assert.equal(area.termCount(), 1, 'its container is not removed');
  assert.equal(sink.snapshot().top.filter((record) => record.scope === 'session-terminal-build').length, 0,
    'no session-terminal-build report');
});

test('a normal return that leaves no entry gets a plain stub (no hole), unflagged and unreported', () => {
  const { sink, overrides } = throwingBuildWorld();
  let context = null;
  const { state, calls } = pageContext(null, RUNTIME_20_SOURCE, (c, st, cl) => { overrides(c, st, cl); context = c; });
  assert.equal(context._buildWarmTerminalOrStub('y', () => undefined), false);
  assert.deepEqual(calls.stubbed, ['y']);
  assert.equal(state.sessions.get('y').needsTerminal, true);
  assert.equal(state.sessions.get('y').terminalBuildFailed, undefined);
  assert.equal(sink.snapshot().top.length, 0, 'nothing reported');
});

test('meta-test: 50 list passes x 20 warm rows with a throwing createTerminal stay bounded', () => {
  const { area, sink, overrides } = throwingBuildWorld();
  const { state, calls, ensure } = pageContext(null, RUNTIME_20_SOURCE, overrides);
  const ids = Array.from({ length: 20 }, (_, index) => `warm-${index}`);
  const rows = ids.map(liveRow);
  for (let pass = 0; pass < 50; pass += 1) {
    for (let index = 0; index < rows.length; index += 1) ensure(ids[index], rows[index]);
  }
  assert.equal(calls.created.length, 20, 'createTerminal called exactly once per row (20), not 1,000 times');
  assert.equal(area.termCount(), 20, 'exactly 20 [id^=term-] elements (no leaked containers)');
  assert.equal(state.sessions.size, 20, 'every row is present as a stub');
  for (const id of ids) assert.equal(state.sessions.get(id).terminalBuildFailed, true);
  const records = sink.snapshot().top.filter((record) => record.scope === 'session-terminal-build');
  assert.equal(records.length, 1, 'one sink record per fingerprint');
  assert.equal(records[0].count, 20, 'the fingerprint counts 20 failures (one per row), not 1,000');
});
