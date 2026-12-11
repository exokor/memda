'use strict';

// `.jsonl.zst` rollout support through the transcript resolver (lib/transcript-source.js) and the
// session-history / parser wiring. Newer Codex versions compress cold rollouts; the resolver serves
// them under their `.jsonl` name from its bounded frame cache. No real .zst fixtures exist on dev
// machines, so these tests synthesize archives with zlib.zstdCompressSync.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const hasZstd = typeof zlib.zstdCompressSync === 'function';

let tmp;

let prevDataDir;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-zst-')));
  // session-history / parser callers pass no cache dir: the frame cache lives under getDataDir().
  prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = path.join(tmp, 'data');
});

after(() => {
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const source = require('../lib/transcript-source');
// @test-inputs: ../server.js ../server/

function codexMainFunction(name, deps) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  // The codex rollout history render cluster (_matchingPublishedCodexRollout and 13
  // neighbours) moved VERBATIM to lib/codex-rollout-history.js; its server.js bindings read as
  // `_deps.<name>` there, so that module is appended with the seam prefix stripped.
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '../lib/codex-rollout-history.js'), 'utf8')
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '');
  const body = extractFunctionSource(text, name).text;
  assert.equal(typeof body, 'string');
  return new Function(...Object.keys(deps), body + `\nreturn ${name};`)(...Object.values(deps));
}

// The ensure-link orchestration under test is the REAL module (lib/codex-restore-linker.js). The
// selected-target classification stays PRIVATE to that module -- it is not re-declared here -- and
// the two exported pure gates are the same functions the boot/deferred callers use. This adapter
// maps the harness deps (server-scope names) onto the module's declared factory input and
// re-implements no production helper.
function codexEnsureLinkFunction(deps) {
  const { createCodexRestoreLinker } = require('../lib/codex-restore-linker');
  return createCodexRestoreLinker({
    getReadPoolClient: () => deps._getReadPoolClient(),
    getSession: (id) => deps.getSession(id),
    getStartupTask: (id) => deps._taskForSession(id),
    getLiveSessionIds: () => [...deps.sessions.keys()],
    runReadPoolOp: (op, payload, options) => deps._runReadPoolOp(op, payload, options),
    getMainTranscriptReads: () => deps._mainTranscriptReads,
    getDbPath: () => deps.dbModule.getDbPath(),
    upsertSession: (...args) => deps.dbModule.upsertSession(...args),
    getHomeDir: () => deps.serverConfig.HOME,
    memdaSessionsDir: deps.MEMDA_SESSIONS_DIR,
    memdaProjectEntry: deps.memdaTranscript.MEMDA_PROJECT_ENTRY,
    getResolveTimeoutMs: () => Math.max(5_000, Number(deps.serverConfig.CTM_SESSION_FILE_RESOLVE_TIMEOUT_MS) || 30_000),
    existingAgentOwner: (agentSessionId) => deps._existingAgentOwner(agentSessionId),
    shouldReclaimStandaloneAgentOwner: (agentSessionId, ctmSessionId) => deps._shouldReclaimStandaloneAgentOwner(agentSessionId, ctmSessionId),
    recordIdentityMismatch: (ctmSessionId, details) => deps._recordCodexAgentIdentityMismatch(ctmSessionId, details),
    runOwnerMutation: (name, operation) => deps._detachOwnerMutation(name, operation),
    persistStartupTaskResume: (ctmSessionId, fields) => deps._persistStartupTaskAgentResume(ctmSessionId, fields),
    getSessionStream: () => deps._sessionStream,
    threadTitle: (thread) => deps._codexThreadTitle(thread),
    logger: deps.console, hostname: () => deps.os.hostname(),
  }).ensure;
}

function preparedLinkHarness({ owner = () => null, reclaim = () => false, upsert = () => Promise.resolve({ durable: true }) } = {}) {
  const calls = [];
  let sourceReads = 0;
  const deps = {
    path, os: { hostname: () => 'test' }, console: { log: () => {}, error: () => {} },
    _existingAgentOwner: (id) => { calls.push(['owner', id]); return owner(id); },
    _shouldReclaimStandaloneAgentOwner: (id) => { calls.push(['reclaim', id]); return reclaim(id); },
    _codexRolloutInfo: () => { sourceReads += 1; return { rolloutPath: '/unprepared', fileSize: 99, modifiedAt: 'bad' }; },
    _codexRolloutInfoByFilename: () => { sourceReads += 1; return { rolloutPath: '/unprepared-direct', fileSize: 99, modifiedAt: 'bad' }; },
    _codexCanonicalAgentIdFromRollout: () => { sourceReads += 1; return 'unprepared'; },
    _recordCodexAgentIdentityMismatch: () => {}, recordSessionDiagnostic: () => {}, telemetry: { track: () => {} },
    clearTimeout: () => {}, _scheduleCodexRolloutMaterialization: () => {},
    _detachOwnerMutation: (name, fn) => fn(), _scrollbackIdentityForSession: () => ({}),
    dbModule: { setScrollbackIdentity: async () => {}, getSessionTitleNew: () => null, upsertSession: (...args) => { calls.push(['upsert', ...args]); return upsert(...args); } },
    _codexThreadTitle: (thread) => thread._source === 'codex_state' ? '' : thread.title || '', shouldApplyCodexAutoTitle: () => true,
    _persistStartupTaskAgentResume: () => {}, _sessionStream: null, broadcastToAll: () => {}, broadcastSessionList: () => {},
    persistCodexStartupResumeFromLink: require('../lib/session-create/codex-startup-pointer').persistCodexStartupResumeFromLink,
    _markHeartbeatDirty: () => {},
  };
  return { run: codexMainFunction('_linkCodexThreadToSession', deps), calls, reads: () => sourceReads };
}

const preparedRollout = () => ({ agentSessionId: 'agent', providerResumeId: 'resume', rolloutPath: '/rollout.jsonl', fileSize: 42, mtimeMs: 1000,
  modifiedAt: 'time', historyMode: 'paginated', metadataPresent: true, ownerCtmSessionId: '' });

test('main Codex linking refuses absent preparation and rechecks fresh ownership even when worker owner snapshot is blank', () => {
  const h = preparedLinkHarness({ owner: () => ({ ctm_session_id: 'foreign' }) });
  const live = { id: 'ctm', _claudeSessionId: 'other', cwd: '/work' };
  assert.equal(h.run('ctm', live, { id: 'resume' }, 'test', preparedRollout()), false);
  assert.deepEqual(h.calls.filter((c) => c[0] === 'owner'), [['owner', 'agent']]);
  assert.equal(h.calls.some((c) => c[0] === 'upsert'), false);
  const missing = preparedLinkHarness();
  assert.equal(missing.run('ctm', live, { id: 'resume' }, 'test'), false);
  assert.equal(missing.reads(), 0, 'no discovery/stat fallback is allowed without preparation');
});

test('main Codex conditional direct candidate is used before reclaim and never scans for a substitute', () => {
  const h = preparedLinkHarness({ owner: (id) => id === 'agent' ? { ctm_session_id: 'foreign' } : null });
  const live = { id: 'ctm', _claudeSessionId: 'resume', cwd: '/work' };
  const resolved = { ...preparedRollout(), directResumeCandidate: { ...preparedRollout(), agentSessionId: 'resume', providerResumeId: '', rolloutPath: '/direct.jsonl', fileSize: 7 } };
  assert.equal(h.run('ctm', live, { id: 'resume', _source: 'codex_state', title: 'Do not auto-title from state' }, 'test', resolved), true);
  assert.deepEqual(h.calls.filter((c) => c[0] === 'owner'), [['owner', 'agent'], ['owner', 'resume']]);
  assert.equal(h.reads(), 0);
  assert.equal(live._claudeSessionId, 'resume');
  assert.equal(live._providerResumeId, '');
  assert.equal(live._codexRolloutPathCache.path, '/direct.jsonl');
  assert.equal(live._codexRolloutPathCache.fileSize, 7);
});

test('prepared Codex link publishes complete file/history metadata and preserves owner durability failures', async () => {
  const h = preparedLinkHarness();
  const live = { id: 'ctm', _claudeSessionId: 'resume', cwd: '/work', _lightPayloadMemo: { stale: true } };
  assert.equal(h.run('ctm', live, { id: 'resume', _source: 'rollout', first_user_message: 'Original provenance', title: 'Title' }, 'test', preparedRollout()), true);
  await live._agentMappingPromise;
  assert.deepEqual(live._codexRolloutPathCache, { threadId: 'agent', providerResumeId: 'resume', path: '/rollout.jsonl', fileSize: 42, mtimeMs: 1000, modifiedAt: 'time', historyMode: 'paginated', metadataPresent: true });
  assert.equal(live._lightPayloadMemo, undefined);
  assert.equal(h.reads(), 0);
  const failure = new Error('sync owner refused');
  const throws = preparedLinkHarness({ upsert: () => { throw failure; } });
  assert.throws(() => throws.run('ctm', { id: 'ctm', cwd: '/work' }, { id: 'resume' }, 'test', preparedRollout()), (err) => err === failure);
});

test('active file info consumes only matching published metadata, never source discovery', () => {
  let reads = 0;
  const matching = (session) => {
    const cache = session?._codexRolloutPathCache;
    const agent = session?._claudeSessionId || session?._providerResumeId || session?.id;
    const alias = session?._providerResumeId && session._providerResumeId !== agent ? session._providerResumeId : '';
    return cache && cache.threadId === agent && (cache.providerResumeId === undefined || cache.providerResumeId === alias) ? cache : null;
  };
  const session = { id: 'ctm', _claudeSessionId: 'agent', _providerResumeId: 'resume', _codexRolloutPathCache: {
    threadId: 'agent', providerResumeId: 'resume', path: '/rollout', fileSize: 42, mtimeMs: 10, modifiedAt: 'time', historyMode: 'legacy', metadataPresent: true,
  } };
  const active = codexMainFunction('_activeSessionFileInfo', {
    // The caller now reaches _matchingPublishedCodexRollout through the module object.
    codexRolloutHistory: { _matchingPublishedCodexRollout: matching },
    _cachedActiveSessionFileInfo: () => ({ filePath: '', modifiedAt: '' }),
    _runtimeActiveSessionFileInfo: () => ({ filePath: '', fileSize: 0, modifiedAt: '' }),
    _codexRolloutInfoByFilename: () => { reads += 1; return { rolloutPath: '/discovered', fileSize: 99, modifiedAt: 'bad' }; },
    _codexRolloutInfo: () => { reads += 1; return {}; },
  });
  assert.equal(active(session, 'codex').fileSize, 42);
  assert.equal(reads, 0);
});

test('held ensure-link resolution cannot resurrect a removed startup task or mutate a replacement live object', async () => {
  for (const liveMode of [false, true]) {
    const registry = new Map();
    const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: 'agent', _providerResumeId: '', _launchPlanGeneration: 1, cmd: 'codex', cwd: '/work' };
    if (liveMode) registry.set('ctm', live);
    let task = { session_id: 'ctm', ctm_session_id: 'ctm', cmd: 'codex', args: ['resume', 'agent'], cwd: '/work', agent_session_id: 'agent' };
    let release, entered;
    const requested = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let writes = 0;
    const deps = {
      registry, sessions: registry, getSession: (id) => registry.get(id), _getReadPoolClient: () => ({}),
      _taskForSession: () => task, path, os: { hostname: () => 'host' }, serverConfig: { HOME: '/home' },
      MEMDA_SESSIONS_DIR: '/memda', memdaTranscript: { MEMDA_PROJECT_ENTRY: 'memda' },
      dbModule: { getDbPath: () => '/db', upsertSession: async () => { writes += 1; } },
      _runReadPoolOp: async () => { entered(); await gate; return { recoveredCodex: { ...preparedRollout(), thread: { id: 'resume' } } }; },
      _linkCodexThreadToSession: () => { writes += 1; return true; },
      _recordCodexAgentIdentityMismatch: () => {}, _persistStartupTaskAgentResume: () => { writes += 1; },
      _detachOwnerMutation: (name, fn) => fn(), _codexThreadTitle: () => '', _sessionStream: null,
      _existingAgentOwner: () => null, _shouldReclaimStandaloneAgentOwner: () => false,
      console: { warn: () => {}, error: () => {} },
    };
    const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
    deps._mainTranscriptReads = createMainTranscriptReads({
      getSession: deps.getSession, getLiveSessionIds: () => [...registry.keys()], reportError: () => {},
      applyCodexLink: deps._linkCodexThreadToSession,
    });
    const run = codexEnsureLinkFunction(deps);
    const pending = run('ctm', 'test');
    await requested;
    if (liveMode) registry.set('ctm', { ...live, _claudeSessionId: 'new-agent' });
    else task = null;
    release();
    const result = await pending;
    assert.equal(writes, 0);
    assert.ok(result.status === 'unavailable' || result.status === 'stale');
  }
});

for (const mutation of ['new-live', 'removed-task', 'changed-task', 'unchanged']) {
  test(`no-live ensure refences ${mutation} after held owner completion before stream publication`, async () => {
    const registry = new Map();
    let task = { session_id: 'ctm', ctm_session_id: 'ctm', cmd: 'codex', args: ['resume', 'resume'], cwd: '/work', agent_session_id: 'resume' };
    let release, signal;
    const held = new Promise((resolve) => { release = resolve; });
    const ownerEntered = new Promise((resolve) => { signal = resolve; });
    let ownerWrites = 0, streamLinks = 0, startupWrites = 0;
    const deps = {
      getSession: (id) => registry.get(id), sessions: registry, _getReadPoolClient: () => ({}),
      _taskForSession: () => task, path, os: { hostname: () => 'host' }, serverConfig: { HOME: '/home' },
      MEMDA_SESSIONS_DIR: '/memda', memdaTranscript: { MEMDA_PROJECT_ENTRY: 'memda' },
      dbModule: { getDbPath: () => '/db', upsertSession: async () => { ownerWrites += 1; signal(); await held; } },
      _runReadPoolOp: async () => ({ recoveredCodex: { ...preparedRollout(), thread: { id: 'resume' } } }),
      _recordCodexAgentIdentityMismatch: () => {}, _persistStartupTaskAgentResume: () => { startupWrites += 1; },
      _detachOwnerMutation: (name, fn) => fn(), _codexThreadTitle: () => '',
      _sessionStream: { linkSession: () => { streamLinks += 1; } },
      _existingAgentOwner: () => null, _shouldReclaimStandaloneAgentOwner: () => false,
      console: { warn() {}, error() {} },
    };
    const pending = codexEnsureLinkFunction(deps)('ctm', 'test');
    await ownerEntered;
    assert.equal(streamLinks, 0);
    if (mutation === 'new-live') registry.set('ctm', { id: 'ctm', _providerId: 'codex', _claudeSessionId: 'new-agent' });
    if (mutation === 'removed-task') task = null;
    if (mutation === 'changed-task') task = { ...task, args: ['resume', 'different'] };
    release();
    const result = await pending;
    assert.equal(ownerWrites, 1, 'the already admitted owner write is allowed to settle');
    if (mutation === 'unchanged') {
      assert.equal(result.status, 'linked');
      assert.equal(streamLinks, 1);
      assert.equal(startupWrites, 1);
    } else {
      assert.equal(streamLinks, 0, mutation);
      assert.equal(result.status, 'stale', mutation);
    }
  });
}

for (const liveMode of [true, false]) {
  test(`fresh main ownership refusal preserves a blocked DTO with live=${liveMode}`, async () => {
    const registry = new Map();
    const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: 'other', _providerResumeId: '', cmd: 'codex', cwd: '/work' };
    if (liveMode) registry.set('ctm', live);
    let ownerWrites = 0, streamLinks = 0;
    const linker = preparedLinkHarness({ owner: () => ({ ctm_session_id: 'fresh-foreign' }), upsert: async () => { ownerWrites += 1; } });
    const deps = {
      getSession: (id) => registry.get(id), sessions: registry, _getReadPoolClient: () => ({}),
      _taskForSession: () => ({ session_id: 'ctm', ctm_session_id: 'ctm', cmd: 'codex', args: [], cwd: '/work' }),
      path, os: { hostname: () => 'host' }, serverConfig: { HOME: '/home' },
      MEMDA_SESSIONS_DIR: '/memda', memdaTranscript: { MEMDA_PROJECT_ENTRY: 'memda' },
      dbModule: { getDbPath: () => '/db', upsertSession: async () => { ownerWrites += 1; } },
      _runReadPoolOp: async () => ({ recoveredCodex: { ...preparedRollout(), thread: { id: 'resume' }, blocked: false } }),
      _recordCodexAgentIdentityMismatch: () => {}, _persistStartupTaskAgentResume: () => { assert.fail('blocked owner must not update startup task'); },
      _detachOwnerMutation: (name, fn) => fn(), _codexThreadTitle: () => '',
      _sessionStream: { linkSession: () => { streamLinks += 1; } },
      _existingAgentOwner: () => ({ ctm_session_id: 'fresh-foreign' }), _shouldReclaimStandaloneAgentOwner: () => false,
      console: { warn() {}, error() {} },
    };
    deps._mainTranscriptReads = require('../lib/main-transcript-reads').createMainTranscriptReads({ getSession: deps.getSession, applyCodexLink: linker.run });
    const result = await codexEnsureLinkFunction(deps)('ctm', 'test');
    assert.equal(result.status, 'blocked');
    assert.equal(result.blocked, true, `live=${liveMode}: existing restore gates read blocked, not status`);
    assert.equal(result.ownerCtmSessionId, 'fresh-foreign');
    assert.equal(result.reason, 'agent-owned-by-other-ctm');
    let launches = 0;
    if (!result?.blocked) launches += 1;
    assert.equal(launches, 0, 'the existing blocked-property gate must refuse downstream launch');
    assert.equal(ownerWrites, 0);
    assert.equal(streamLinks, 0);
  });
}

// --- The SELECTED Codex restore identity crossing the real main boundary ----------------
//
// server.js:24712: a selected canonical/alias pair is re-prepared through the EXISTING exact
// operation, and anything that is not that pair has no effect at all. The extracted server linker
// runs against the real lib/main-transcript-reads boundary; only its read-pool RPC is supplied
// here, so this is the boundary a selection actually has to cross.

const SELECTED_THREAD = 'aaaa1111-2222-4333-8444-555566667777';
const SELECTED_ALIAS = 'cccc1111-2222-4333-8444-555566667777';
const OTHER_THREAD = 'bbbb1111-2222-4333-8444-555566667777';

const selectedCodexTarget = (overrides = {}) => ({ agentSessionId: SELECTED_THREAD, resumeSessionId: SELECTED_ALIAS, ...overrides });

// The exact-op reply for the SELECTED pair: canonical SELECTED_THREAD under CLI alias
// SELECTED_ALIAS (the alias-only shape the incident's selected row had).
const selectedExactReply = (resolved = {}) => ({
  status: 'found', known: true, thread: { id: SELECTED_ALIAS, cwd: '/work' },
  resolved: { agentSessionId: SELECTED_THREAD, providerResumeId: SELECTED_ALIAS,
    rolloutPath: '/rollout-selected.jsonl', fileSize: 10, mtimeMs: 5, modifiedAt: 't',
    historyMode: 'legacy', metadataPresent: true,
    ownership: { state: 'unowned', ownerCtmSessionId: '' }, ...resolved },
});

const selectedCodexTask = () => ({
  session_id: 'ctm', ctm_session_id: 'ctm', cmd: 'codex', label: 'tab',
  args: ['resume', SELECTED_ALIAS], cwd: '/work',
});

function selectedIdentityLinker({ rpc, live = null, task = null }) {
  const registry = new Map();
  if (live) registry.set('ctm', live);
  const calls = { rpc: [], generic: 0, exact: 0, upserts: 0, startup: 0, stream: 0, links: 0, reports: [] };
  const record = (op, payload) => {
    calls.rpc.push({ op, payload });
    if (op === 'resolveSessionFiles') calls.generic += 1;
    if (op === 'findCodexThreadForSession') calls.exact += 1;
    return rpc(op, payload);
  };
  const reads = require('../lib/main-transcript-reads').createMainTranscriptReads({
    runReadPoolOp: record,
    getDbPath: () => '/db', getHomeDir: () => '/home', getResolveTimeoutMs: () => 1_000,
    getSession: (id) => registry.get(id),
    getLiveSessionIds: () => [...registry.keys()],
    reportError: (error) => { calls.reports.push(String(error?.code || '')); },
    applyCodexLink: (id, session) => { calls.links += 1; session._agentMappingPromise = Promise.resolve(); return true; },
  });
  const deps = {
    getSession: (id) => registry.get(id), sessions: registry, _getReadPoolClient: () => ({}),
    _taskForSession: () => task, path, os: { hostname: () => 'host' }, serverConfig: { HOME: '/home' },
    MEMDA_SESSIONS_DIR: '/memda', memdaTranscript: { MEMDA_PROJECT_ENTRY: 'memda' },
    dbModule: { getDbPath: () => '/db', upsertSession: async () => { calls.upserts += 1; } },
    _runReadPoolOp: record,
    _mainTranscriptReads: reads,
    _recordCodexAgentIdentityMismatch: () => {},
    _persistStartupTaskAgentResume: () => { calls.startup += 1; },
    _detachOwnerMutation: (name, fn) => fn(), _codexThreadTitle: () => '',
    _sessionStream: { linkSession: () => { calls.stream += 1; } },
    _existingAgentOwner: () => null, _shouldReclaimStandaloneAgentOwner: () => false,
    console: { warn: () => {}, error: () => {} },
  };
  return { run: codexEnsureLinkFunction(deps), calls, registry };
}

test('a selected Codex pair is prepared through the exact operation and published exactly once', async () => {
  const h = selectedIdentityLinker({ task: selectedCodexTask(), rpc: async (op) => {
    assert.equal(op, 'findCodexThreadForSession');
    return selectedExactReply();
  } });
  const result = await h.run('ctm', 'restore-codex', { selectedIdentity: selectedCodexTarget() });
  assert.equal(result.status, 'linked');
  assert.equal(result.agentSessionId, SELECTED_THREAD);
  assert.deepEqual(h.calls.rpc.map((entry) => entry.op), ['findCodexThreadForSession'],
    'no generic resolveSessionFiles discovery runs for a selected target');
  assert.equal(h.calls.rpc[0].payload.threadId, SELECTED_ALIAS, 'the exact operation is named by the selected resume id');
  assert.equal(h.calls.rpc[0].payload.liveAgentSessionId, SELECTED_THREAD);
  assert.equal(h.calls.upserts, 1);
  assert.equal(h.calls.startup, 1);
  assert.equal(h.calls.stream, 1);
});

test('without a selected target the existing generic discovery path is unchanged', async () => {
  const h = selectedIdentityLinker({ task: selectedCodexTask(), rpc: async (op) => {
    assert.equal(op, 'resolveSessionFiles');
    return { recoveredCodex: { ...preparedRollout(), thread: { id: 'resume' } } };
  } });
  const result = await h.run('ctm', 'restore-codex');
  assert.equal(result.status, 'linked');
  assert.equal(h.calls.generic, 1);
  assert.equal(h.calls.exact, 0);
});

test('a selected pair answered with another canonical thread has zero upsert, pointer and stream effect', async () => {
  const h = selectedIdentityLinker({ task: selectedCodexTask(), rpc: async (op) => {
    assert.equal(op, 'findCodexThreadForSession');
    return selectedExactReply({ agentSessionId: OTHER_THREAD, providerResumeId: '' });
  } });
  const result = await h.run('ctm', 'restore-codex', { selectedIdentity: selectedCodexTarget() });
  assert.equal(result.status, 'unavailable');
  assert.equal(h.calls.generic, 0, 'a mismatched selection never falls back to discovery');
  assert.equal(h.calls.exact, 1);
  assert.equal(h.calls.upserts, 0);
  assert.equal(h.calls.startup, 0);
  assert.equal(h.calls.stream, 0);
  assert.equal(h.calls.links, 0);
  assert.deepEqual(h.calls.reports, ['CTM_CODEX_RESTORE_IDENTITY_MISMATCH'],
    'the exact primitive reports the bounded mismatch reason');
});

const MALFORMED_SELECTED_IDENTITIES = [
  ['an empty object', {}],
  ['a half pair', { agentSessionId: SELECTED_THREAD }],
  ['a numeric alias', { agentSessionId: SELECTED_THREAD, resumeSessionId: 12345 }],
  ['a false alias', { agentSessionId: SELECTED_THREAD, resumeSessionId: false }],
  ['a null canonical', { agentSessionId: null, resumeSessionId: SELECTED_ALIAS }],
  ['an array', [SELECTED_THREAD, SELECTED_ALIAS]],
  ['a bare string', SELECTED_THREAD],
];

for (const [label, selectedIdentity] of MALFORMED_SELECTED_IDENTITIES) {
  test(`a malformed selected Codex identity (${label}) is refused with no resolver RPC and no effect`, async () => {
    const h = selectedIdentityLinker({ task: selectedCodexTask(), rpc: async () => {
      throw new Error('no resolver RPC may run for a malformed selection');
    } });
    const result = await h.run('ctm', 'restore-codex', { selectedIdentity });
    assert.equal(result.status, 'unavailable');
    assert.match(result.reason, /^selected_identity_/);
    assert.equal(h.calls.rpc.length, 0, 'a malformed selection never reaches a resolver RPC');
    assert.equal(h.calls.generic, 0);
    assert.equal(h.calls.upserts + h.calls.startup + h.calls.stream, 0);
  });
}

test('a whitespace-only selected alias is refused by the exact primitive before any worker request', async () => {
  const h = selectedIdentityLinker({ task: selectedCodexTask(), rpc: async () => {
    throw new Error('a whitespace-only alias is rejected before dispatch');
  } });
  const result = await h.run('ctm', 'restore-codex', {
    selectedIdentity: { agentSessionId: SELECTED_THREAD, resumeSessionId: '   ' },
  });
  assert.equal(result.status, 'unavailable');
  assert.equal(h.calls.exact, 0);
  assert.equal(h.calls.generic, 0);
  assert.equal(h.calls.upserts + h.calls.startup + h.calls.stream, 0);
  assert.deepEqual(h.calls.reports, ['CTM_CODEX_RESTORE_IDENTITY_MISMATCH']);
});

test('a selected target never re-points a live session that already holds a different binding', async () => {
  const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: OTHER_THREAD, _providerResumeId: '', cmd: 'codex', cwd: '/work' };
  const h = selectedIdentityLinker({ live, rpc: async () => {
    throw new Error('no RPC may run for a refused live conflict');
  } });
  const result = await h.run('ctm', 'restore-codex', { selectedIdentity: selectedCodexTarget() });
  assert.equal(result.status, 'stale');
  assert.equal(result.reason, 'live_canonical_conflict');
  assert.equal(h.calls.rpc.length, 0);
  assert.equal(h.calls.links, 0);
  assert.equal(live._claudeSessionId, OTHER_THREAD, 'the existing canonical binding is never replaced');
  assert.equal(live._providerResumeId, '');
});

test('a live session whose explicit alias differs from the selection is refused without any request', async () => {
  const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: SELECTED_THREAD, _providerResumeId: OTHER_THREAD, cmd: 'codex', cwd: '/work' };
  const h = selectedIdentityLinker({ live, rpc: async () => {
    throw new Error('no RPC may run for a refused alias conflict');
  } });
  const result = await h.run('ctm', 'restore-codex', { selectedIdentity: selectedCodexTarget() });
  assert.equal(result.status, 'stale');
  assert.equal(result.reason, 'live_resume_alias_conflict');
  assert.equal(h.calls.rpc.length, 0);
  assert.equal(live._providerResumeId, OTHER_THREAD);
});

test('a live canonical equal to the selection with a blank alias is admitted and proved by exact preparation', async () => {
  const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: SELECTED_THREAD, _providerResumeId: '', cmd: 'codex', cwd: '/work' };
  const h = selectedIdentityLinker({ live, rpc: async (op) => {
    assert.equal(op, 'findCodexThreadForSession');
    return selectedExactReply();
  } });
  const result = await h.run('ctm', 'restore-codex', { selectedIdentity: selectedCodexTarget() });
  assert.equal(result.status, 'linked', 'a blank alias is not proof of a different one');
  assert.equal(h.calls.exact, 1);
  assert.equal(h.calls.generic, 0);
  assert.equal(h.calls.links, 1);
});

// The alias-only shape -- canonical A stored under CLI alias R, already owned
// by ANOTHER CTM session -- is refused by the real ownership primitive (ownership.state
// 'owned_by_other'), and the refusal must publish nothing: no owner upsert, no startup pointer, no
// stream link, and never a fallback discovery that could hand this tab a different conversation.
test('an alias-only selected pair owned by another session is blocked with zero owner, pointer and stream effect', async () => {
  const h = selectedIdentityLinker({ task: selectedCodexTask(), rpc: async (op) => {
    assert.equal(op, 'findCodexThreadForSession');
    return selectedExactReply({ ownership: { state: 'owned_by_other', ownerCtmSessionId: 'fresh-foreign' } });
  } });
  const result = await h.run('ctm', 'restore-codex', { selectedIdentity: selectedCodexTarget() });
  assert.equal(result.status, 'blocked');
  assert.equal(result.blocked, true, 'the restore gates read the blocked property, not only status');
  assert.equal(result.reason, 'agent-owned-by-other-ctm');
  assert.equal(result.ownerCtmSessionId, 'fresh-foreign');
  assert.equal(result.agentSessionId, SELECTED_THREAD, 'the DTO still names the selected canonical');
  assert.equal(h.calls.exact, 1);
  assert.equal(h.calls.generic, 0, 'a blocked selection never falls back to discovery');
  assert.equal(h.calls.upserts, 0);
  assert.equal(h.calls.startup, 0);
  assert.equal(h.calls.stream, 0);
  assert.equal(h.calls.links, 0);
});

test('telemetry Codex token persistence returns the original prepared/durable mapping failure without main model or thread reads', async () => {
  const failure = new Error('durable write refused');
  let reject;
  const mapping = new Promise((resolve, no) => { reject = no; });
  let reads = 0;
  const queued = [];
  const live = { id: 'ctm', cmd: 'codex', cwd: '/work' };
  const run = codexMainFunction('_persistTelemetrySessionToken', {
    sessions: new Map([['ctm', live]]), getSession: () => live, detectAgentType: () => 'codex',
    _mainTranscriptReads: { queueCodexTelemetryLink: (id, session, opts) => { queued.push(opts); session._agentMappingPromise = mapping; return mapping; } },
    getCodexThreadById: () => { reads += 1; return null; }, getCodexThreadModelTruth: () => { reads += 1; return {}; },
    _linkCodexThreadToSession: () => true,
  });
  const pending = run({ ctmSessionId: 'ctm', agentSessionId: 'thread', serviceName: 'codex_cli_rs', session: live });
  assert.deepEqual(queued[0], { threadId: 'thread', source: 'telemetry' }, 'the telemetry link goes through the bounded-retry queue');
  assert.equal(reads, 0);
  const observed = assert.rejects(pending, (err) => err === failure);
  reject(failure);
  await observed;
});

test('actual published Codex cache qualifier rejects stale agent and normalized resume aliases', () => {
  const qualify = codexMainFunction('_matchingPublishedCodexRollout', {});
  const cache = { threadId: 'agent', providerResumeId: 'resume', path: '/rollout' };
  const live = { id: 'ctm', _claudeSessionId: 'agent', _providerResumeId: 'resume', _codexRolloutPathCache: cache };
  assert.equal(qualify(live), cache);
  assert.equal(qualify({ ...live, _claudeSessionId: 'other' }), null);
  assert.equal(qualify({ ...live, _providerResumeId: 'other' }), null);
  assert.equal(qualify({ ...live, _providerResumeId: 'agent' }), null, 'an alias equal to canonical agent normalizes to empty');
  assert.equal(qualify({ ...live, _providerResumeId: '', _codexRolloutPathCache: { ...cache, providerResumeId: '' } }).path, '/rollout');
});

test('existing rollout materialization timer cannot read sources or rearm a superseded generation', async () => {
  const live = { id: 'ctm', _providerId: 'codex', _claudeSessionId: 'resume', _providerResumeId: '', _launchPlanGeneration: 1, cwd: '/work', cmd: 'codex' };
  const registry = new Map([['ctm', live]]);
  const timers = [];
  let reads = 0;
  let queued = 0;
  const run = codexMainFunction('_scheduleCodexRolloutMaterialization', {
    sessions: registry, getSession: (id) => registry.get(id), CODEX_ROLLOUT_MATERIALIZE_DELAYS_MS: [5000, 15000],
    setTimeout: (fn) => { timers.push(fn); return { unref() {} }; },
    _queueCodexSessionLink: async () => { queued += 1; return { linked: false, status: 'missing_rollout' }; },
    _codexRolloutInfo: () => { reads += 1; return { rolloutPath: '' }; },
    getCodexThreadById: () => { reads += 1; return null; }, console: { error: () => {} },
  });
  run('ctm', live, 'resume', 'test');
  live._launchPlanGeneration = 2;
  await timers[0]();
  assert.equal(reads, 0);
  assert.equal(queued, 0);
  assert.equal(timers.length, 1, 'stale lifetime cannot rearm the old resume id');
});

const THREAD_ID = 'aaaa1111-2222-4333-8444-555566667777';
const ROLLOUT_NAME = `rollout-2026-06-01T10-00-00-${THREAD_ID}.jsonl`;

function rolloutContent() {
  return [
    JSON.stringify({ timestamp: '2026-06-01T10:00:00Z', type: 'session_meta', payload: { id: THREAD_ID, cwd: '/x', timestamp: '2026-06-01T10:00:00Z', originator: 'codex-tui' } }),
    JSON.stringify({ timestamp: '2026-06-01T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'archived prompt' } }),
    JSON.stringify({ timestamp: '2026-06-01T10:00:05Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'archived answer' }] } }),
  ].join('\n') + '\n';
}

function writeZstRollout(dir, name = ROLLOUT_NAME) {
  fs.mkdirSync(dir, { recursive: true });
  const zstPath = path.join(dir, name + '.zst');
  fs.writeFileSync(zstPath, zlib.zstdCompressSync(Buffer.from(rolloutContent(), 'utf8')));
  return zstPath;
}

test('the resolver names a .zst under its .jsonl name and reports the original size', { skip: !hasZstd }, async () => {
  const zstPath = writeZstRollout(path.join(tmp, 'sessions', '2026', '06', '01'));
  const logical = source.logicalTranscriptPath(zstPath);
  assert.equal(logical, zstPath.replace(/\.zst$/, ''));
  assert.equal(source.logicalTranscriptPath('/some/rollout-x.jsonl'), '/some/rollout-x.jsonl');
  const st = await source.statTranscript(logical, { cacheDir: path.join(tmp, 'cache') });
  assert.deepEqual([st.exists, st.state, st.size], [true, 'archived', Buffer.byteLength(rolloutContent())]);
});

test('a live .jsonl sibling wins over the .zst and candidate lists carry one logical entry', { skip: !hasZstd }, () => {
  const dir = path.join(tmp, 'sibling');
  const zstPath = writeZstRollout(dir);
  const livePath = zstPath.replace(/\.zst$/, '');
  fs.writeFileSync(livePath, rolloutContent());
  assert.equal(source.resolveTranscriptSourceSync(livePath).state, 'plain');
  fs.unlinkSync(livePath);
  assert.equal(source.resolveTranscriptSourceSync(livePath, { cacheDir: path.join(tmp, 'cache') }).state, 'archived');
});

test('session-history discovery + metadata + full parse work on a .zst rollout', { skip: !hasZstd }, () => {
  const sessionsRoot = path.join(tmp, 'disc-sessions');
  const zstPath = writeZstRollout(path.join(sessionsRoot, '2026', '06', '01'));

  const sh = require('../lib/session-history');
  assert.equal(sh.isCodexRolloutCandidateName(path.basename(zstPath)), true);
  const logicalPath = source.logicalTranscriptPath(zstPath);

  const found = sh.findCodexSessionFilesByFilename(THREAD_ID, sessionsRoot, tmp);
  assert.deepEqual(found, [logicalPath], 'archive discovered by thread id, listed under its .jsonl name');

  const row = sh.readCodexRolloutMetadata(logicalPath);
  assert.ok(row, 'metadata readable through materialization');
  assert.equal(row.id, THREAD_ID);
  assert.equal(row.first_user_message, 'archived prompt');

  const messages = [];
  const parsed = sh.parseCodexJsonlFileIntoMessages(logicalPath, messages);
  assert.ok(!parsed.failed);
  assert.deepEqual(messages.map(m => [m.role, m.text]), [
    ['user', 'archived prompt'],
    ['assistant', 'archived answer'],
  ]);
});

test('parseSessionFiles renders a .zst rollout end to end', { skip: !hasZstd }, () => {
  const zstPath = writeZstRollout(path.join(tmp, 'psf', '.codex', 'sessions', '2026', '06', '01'));
  const { parseSessionFiles } = require('../lib/jsonl-conversation-parser');
  const r = parseSessionFiles([zstPath], {});
  assert.deepEqual(r.messages.map(m => [m.role, m.text]), [
    ['user', 'archived prompt'],
    ['assistant', 'archived answer'],
  ]);
  assert.equal(r.partialLoad, false);
});
