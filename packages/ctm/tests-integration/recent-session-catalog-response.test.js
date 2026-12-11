'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  buildRecentSessionCatalogResponse,
  buildRecentSessionCatalogVariantBundle,
  decodeRecentSessionCatalogVariantBundle,
  normalizeRecentCatalogShape,
  snapshotRecentCatalogSessions,
} = require('../lib/recent-session-catalog-response');
const { createReadPoolClient } = require('../lib/read-pool-client');
const {
  mapRecentSessionRows,
  mapRecentSessionRowsCooperatively,
  mapRecentSessionRow,
  machineFactsForRecentRow,
  queryRecentCatalogSessions,
} = require('../lib/recent-catalog-query');
const { annotateProgramRows } = require('../lib/program/payload-program');
// @test-inputs: ../server.js ../lib/recent-catalog-query.js ../session-utils.js ../server/ ../session-utils/

// This project's own directory comes from the ONE layout table (tools/lib-repo-layout.js): the tools
// checkout's spelling in the tools tree, `packages/ctm` in the OSS export (tools/layout-literal-lint.js).
// readLogicalSource() resolves a repo-relative entry, so the path is built, never spelled.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;

// the machine-tag inputs main computes with
// `remoteMachineCatalog.machineTagInputs()` — one registered box, this host's own id, and a
// lineage-linked re-mint of it (both local, so neither can ever label a row as a box).
const MACHINE_TAGS = Object.freeze({
  machines: [
    { instanceId: 'box-1', displayName: 'Box A' },
    { instanceId: 'hub-1-old', displayName: 'Old Self' },
  ],
  localIds: ['hub-1', 'hub-1-old'],
});

function mainFunction(name, deps) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  // _apiRecentSessionsLegacy moved to lib/api/session-messages.js, so extract from
  // server.js plus that module (deps prefix stripped) as one text.
  const text = require('../tests/helpers/source-slice').readLogicalSource(path.join(CTM_DIR, 'server.js')) + '\n'
    + require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '../lib', 'api', 'session-messages.js')))
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
  const body = extractFunctionSource(text, name).text;
  assert.equal(typeof body, 'string');
  return new Function(...Object.keys(deps), body + `\nreturn ${name};`)(...Object.values(deps));
}

test('main transcript stat orchestration deduplicates and chunks registered 5000-row batches without constructor or empty IO', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  let dbReads = 0;
  const calls = [];
  const reads = createMainTranscriptReads({
    getDbPath: () => { dbReads += 1; return '/db'; }, getTimeoutMs: () => 3210,
    runReadPoolOp: async (op, payload, options) => {
      calls.push({ op, payload, options });
      return { stats: payload.paths.map((p) => ({ path: p, exists: p !== '/missing', state: p === '/missing' ? 'missing' : 'archived', size: 12, mtimeMs: 1234, birthtimeMs: 100 })) };
    },
  });
  assert.equal(dbReads, 0);
  assert.deepEqual([...await reads.statPaths([])], []);
  assert.equal(calls.length, 0);
  const paths = Array.from({ length: 5001 }, (_, i) => `/source-${i}`);
  const result = await reads.statPaths([...paths, paths[0], '', null, '/missing']);
  assert.deepEqual(calls.map((c) => c.payload.paths.length), [5000, 2]);
  assert.ok(calls.every((c) => c.op === 'statTranscripts' && c.payload.dbPath === '/db' && c.options.timeoutMs === 3210 && c.options.heavy === true));
  assert.deepEqual([...result.keys()], [...paths, '/missing']);
  assert.equal(result.get('/missing').exists, false);
  assert.equal(result.get('/source-0').state, 'archived');
});

test('main transcript stat orchestration keeps error rows distinct and refuses unavailable or incomplete batch results', async () => {
  const { createMainTranscriptReads } = require('../lib/main-transcript-reads');
  const make = (runReadPoolOp) => createMainTranscriptReads({ runReadPoolOp, getDbPath: () => '/db', getTimeoutMs: () => 2000 });
  const row = { path: '/p', exists: false, state: 'error', size: 0, mtimeMs: 0, birthtimeMs: 0, errorCode: 'EACCES' };
  assert.deepEqual((await make(async () => ({ stats: [row] })).statPaths(['/p'])).get('/p'), row);
  for (const value of [null, {}, { stats: null }, { stats: [] }, { stats: [{ path: '/other', exists: true }] }, { stats: [{ path: '/p', exists: 'false', state: 'missing' }] },
    { stats: [{ path: '/p', exists: false, state: 'plain', size: 0, mtimeMs: 0, birthtimeMs: 0 }] }]) {
    const reads = make(async () => value);
    assert.equal(await reads.statPaths(['/p']), null);
    await assert.rejects(reads.statPaths(['/p'], { requireAvailable: true }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  }
  const failed = make(async () => { throw new Error('pool transport unavailable'); });
  assert.equal(await failed.statPaths(['/p']), null);
  await assert.rejects(failed.statPaths(['/p'], { requireAvailable: true }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  let batches = 0;
  const partial = make(async (op, payload) => {
    if (++batches === 2) throw new Error('second batch unavailable');
    return { stats: payload.paths.map((p) => ({ path: p, exists: false, state: 'missing', size: 0, mtimeMs: 0, birthtimeMs: 0 })) };
  });
  assert.equal(await partial.statPaths(Array.from({ length: 5001 }, (_, i) => `/p-${i}`)), null, 'a successful first batch never publishes a partial complete map');
});

test('main recent formatters consume supplied logical metadata and preserve cached fallback without source IO', () => {
  let mainCalls = 0;
  const statSessionFileInfo = mainFunction('statSessionFileInfo', {
    transcriptSource: { statTranscriptOrThrowSync: () => { mainCalls += 1; throw new Error('no main stat'); } },
  });
  const dbRowFileInfo = mainFunction('dbRowFileInfo', { statSessionFileInfo });
  const row = { jsonl_path: '/archive.jsonl', file_size: 50, modified_at: 'cached' };
  const stats = new Map([[row.jsonl_path, { path: row.jsonl_path, exists: true, state: 'archived', size: 700, mtimeMs: 1000.6 }]]);
  assert.deepEqual(dbRowFileInfo(row, stats), {
    filePath: row.jsonl_path, fileSize: 700, modifiedAt: new Date(1001).toISOString(), _stat: { size: 700, mtimeMs: 1000.6 },
  });
  assert.deepEqual(dbRowFileInfo(row), { filePath: row.jsonl_path, fileSize: 50, modifiedAt: 'cached', _stat: undefined });
  stats.set(row.jsonl_path, { path: row.jsonl_path, exists: false, state: 'error' });
  assert.equal(dbRowFileInfo(row, stats).fileSize, 50);
  const virtual = { jsonl_path: '/desktop.db#ctm-claude-desktop=session', file_size: 9, modified_at: 'session-time' };
  stats.set('/desktop.db', { exists: true, state: 'plain', size: 999999, mtimeMs: 1234 });
  assert.equal(dbRowFileInfo(virtual, stats).fileSize, 9, 'container size cannot replace a virtual session size');
  assert.equal(mainCalls, 0);
});

test('main recent serialized fast path does not request new metadata or defer its cached response', async () => {
  class FakeDate extends Date { static now() { return 10000; } }
  const body = Buffer.from('{"sessions":[],"stale":false}');
  let stats = 0;
  const run = mainFunction('_apiRecentSessionsLegacy', {
    Date: FakeDate, _recentSessionsPersistLoaded: true, _recentSessionsCache: [], _recentSessionsCacheTime: 10000,
    _RECENT_SESSIONS_CACHE_TTL: 1000, CTM_RECENT_SERIALIZE_CACHE_ENABLED: true,
    _recentSessionRowsMapCache: { at: 10000 }, _starredIdsCacheAt: 5,
    _recentSessionsSerializedCache: { key: '50|10000|10000|5|0', at: 10000, buffer: body },
    _RECENT_SERIALIZE_CACHE_TTL_MS: 1000,
    _mainTranscriptReads: { statPaths: async () => { stats += 1; assert.fail('serialized hit must return before metadata prefetch'); } },
    // the legacy handler reads the cheap registry snapshot (zero machines here), so the
    // harness must supply the peer — the extracted body now references it.
    remoteMachineCatalog: { machineTagInputs: () => ({ machines: [], localIds: [] }) },
  });
  const response = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(value) { this.body = value; } };
  await run({}, response, new URL('http://fixture/api/recent-sessions'));
  assert.equal(response.body, body);
  assert.equal(response.headers['X-Recent-Cache'], 'hit');
  assert.equal(stats, 0);
});

test('main recent optional metadata unavailability preserves published backing and cached values while marking the response stale', async () => {
  class FakeDate extends Date { static now() { return 10000; } }
  const row = { id: 'row', title: 'Cached title', jsonl_path: '/archived.jsonl', file_size: 9, canonical_backing_observed: true };
  for (const metadata of [null, new Map([['/archived.jsonl', { exists: false, state: 'error' }]])]) {
    let calls = 0;
    const visibility = mainFunction('_shouldIncludeDbOnlyRecentSession', {
      require: () => require('../lib/recent-session-visibility'), sessions: new Map(),
      claudeDesktopSessions: { sourcePathForStat: (p) => p },
    });
    const run = mainFunction('_apiRecentSessionsLegacy', {
      Date: FakeDate, _recentSessionsPersistLoaded: true, _recentSessionsCache: [], _recentSessionsCacheTime: 10000,
      _RECENT_SESSIONS_CACHE_TTL: 1000, CTM_RECENT_SERIALIZE_CACHE_ENABLED: false,
      _recentSessionRowsMapCache: { at: 10000, map: { row }, rows: [row] },
      _isProviderChildAgentRow: () => false, _isProviderChildSessionRow: () => false, dbRowAgentSessionIds: () => [],
      _recentTranscriptPathsForRows: (rows) => rows.map((r) => r.jsonl_path),
      _mainTranscriptReads: { statPaths: async () => { calls += 1; return metadata; } },
      _recentSessionFromDbRow: (r) => ({ sessionId: r.id, displayTitle: r.title, fileSize: r.file_size }),
      _shouldIncludeDbOnlyRecentSession: visibility, _dedupeRecentSessionsByCanonicalId: (rows) => rows,
      HOSTNAME: 'fixture', _recentSessionActivityMs: () => 0, _getCachedStarredSessionIds: () => [],
      _controlSnapshot: { getSetting: (name, fallback) => fallback },
      _perfTracker: { runSyncProbed: (label, fn) => fn() },
      console: { error: () => {} },
      // the legacy handler reads the cheap registry snapshot; zero machines here.
      remoteMachineCatalog: { machineTagInputs: () => ({ machines: [], localIds: [] }) },
    });
    const response = { writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(value); } };
    await run({}, response, new URL('http://fixture/api/recent-sessions'));
    assert.equal(calls, 1);
    assert.equal(response.body.stale, true);
    assert.equal(response.body.sessions.length, 1);
    assert.equal(response.body.sessions[0].fileSize, 9);
  }
});

test('main DB-only visibility uses prepared virtual backing metadata and preserves observed backing when metadata is unavailable', () => {
  const shouldInclude = mainFunction('_shouldIncludeDbOnlyRecentSession', {
    require: (p) => { assert.equal(p, './lib/recent-session-visibility'); return require('../lib/recent-session-visibility'); },
    sessions: new Map(), claudeDesktopSessions: { sourcePathForStat: (p) => p.split('#')[0] },
    transcriptSource: { statTranscriptSync: () => { assert.fail('no main source stat'); } },
  });
  const row = { id: 'desktop', jsonl_path: '/desktop.db#ctm-claude-desktop=s', canonical_backing_observed: true };
  const session = { displayTitle: 'Desktop', fileSize: 9 };
  assert.equal(shouldInclude(row, session, new Map([['/desktop.db', { exists: true, state: 'plain', size: 999999 }]])), true);
  assert.equal(shouldInclude(row, session, null), true, 'unavailable metadata must preserve worker-observed backing');
  assert.equal(shouldInclude(row, session, new Map([['/desktop.db', { exists: false, state: 'error' }]])), true);
  assert.equal(shouldInclude(row, session, new Map([['/desktop.db', { exists: false, state: 'missing' }]])), false);
});

test('clean-empty metadata unavailability defers DB deletion and per-row errors never prove a ghost', async () => {
  for (const metadata of [null, new Map([['/source', { path: '/source', exists: false, state: 'error' }]])]) {
    let deleted = 0;
    let statCalls = 0;
    const row = { id: 'empty', jsonl_path: '/source', agent_sessions: [] };
    const deps = {
      _readSessionCatalogOffThread: async () => ({ rows: [row], providerChildMappings: [] }), buildSessionRowLookup: async () => ({}),
      getAllSessionFilesAsyncOnMain: async () => [], isPrimaryInstance: () => false, CONFIG_DIR: '/dev',
      _safeSessionArtifactRootPaths: () => [], SESSION_TRANSCRIPT_TRASH_ROOT: '/trash', loadTrashIndex: () => ({}),
      _mainTranscriptReads: { statPaths: async () => { statCalls += 1; if (metadata === null) throw Object.assign(new Error('unavailable'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 }); return metadata; } },
      _recentTranscriptPathsForRows: () => ['/source'],
      _recentSessionFromDbRow: () => ({ isEmpty: true }), sessions: new Map(),
      claudeDesktopSessions: { sourcePathForStat: (p) => p }, transcriptSource: { statTranscriptSync: () => ({ exists: false }) },
      isTrueGhost: () => ({ ghost: true }),
      dbModule: { getDb: () => ({}), dbFor: () => ({}), deleteCtmSession: async () => { deleted += 1; } },
      agentSessionKernel: { forgetSession: () => {} }, sessionDiagnostics: { clear: () => {} }, console: { error: () => {} },
    };
    const run = mainFunction('apiCleanEmptySessions', deps);
    const response = { status: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await run({}, response);
    assert.equal(deleted, 0);
    assert.equal(statCalls, 1);
    assert.equal(response.status, metadata === null ? 503 : 200);
  }
});

test('builds final response bytes with activity ordering and pinned overflow', () => {
  const result = buildRecentSessionCatalogResponse({
    sessions: [
      { sessionId: 'old-pinned', lastActivityAt: '2026-01-01T00:00:00Z' },
      { sessionId: 'new', lastActivityAt: '2026-01-03T00:00:00Z' },
      { sessionId: 'middle', lastActivityAt: '2026-01-02T00:00:00Z' },
    ],
    generation: 7,
    query: { limit: 1 },
    hostname: 'dev-host',
    pinnedIds: ['old-pinned'],
    lastActiveProject: '/workspace',
    stale: false,
  });

  assert.ok(Buffer.isBuffer(result.buffer));
  const body = JSON.parse(result.buffer.toString('utf8'));
  assert.equal(body.catalogGeneration, 7);
  assert.equal(body.lastActiveProject, '/workspace');
  assert.equal(body.stale, false);
  assert.deepEqual(body.sessions.map((row) => row.sessionId), ['new', 'old-pinned']);
  assert.ok(body.sessions.every((row) => row.hostname === 'dev-host'));
  assert.equal(result.sessionCount, 2);
  assert.equal(result.bytes, result.buffer.byteLength);
});

test('bounded query shape prevents unbounded response variants', () => {
  assert.deepEqual(normalizeRecentCatalogShape({ limit: 999999 }), { limit: 500 });
  assert.deepEqual(normalizeRecentCatalogShape({ limit: -1 }), { limit: 1 });
  assert.deepEqual(normalizeRecentCatalogShape({ limit: 100 }), { limit: 100 });
});

test('does not mutate the published catalog rows', () => {
  const sessions = [{ sessionId: 's', lastActivityAt: '2026-01-01T00:00:00Z' }];
  buildRecentSessionCatalogResponse({ sessions, query: { limit: 50 }, hostname: 'host' });
  assert.deepEqual(sessions, [{ sessionId: 's', lastActivityAt: '2026-01-01T00:00:00Z' }]);
});

test('catalog admission snapshots drop unknown retained payloads and cap nested rows', () => {
  const huge = 'x'.repeat(20_000);
  const [snapshot] = snapshotRecentCatalogSessions([{
    sessionId: 's',
    firstMessage: huge,
    messages: [{ content: huge }],
    agentSessions: Array.from({ length: 100 }, (_, index) => ({
      agentSessionId: `a-${index}`,
      firstMessage: huge,
      hiddenPayload: huge,
    })),
  }]);
  assert.equal(snapshot.messages, undefined);
  assert.ok(snapshot.firstMessage.length <= 4096);
  assert.equal(snapshot.agentSessions.length, 64);
  assert.equal(snapshot.agentSessions[0].hiddenPayload, undefined);
  assert.ok(snapshot.agentSessions[0].firstMessage.length <= 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') < 512 * 1024);
});

test('variant bundle carries finished fresh and stale buffers without JSON rebuild', () => {
  const bundle = buildRecentSessionCatalogVariantBundle({
    sessions: [{ sessionId: 's', starred: true }],
    generation: 9,
    limits: [1, 50],
  });
  const decoded = decodeRecentSessionCatalogVariantBundle(bundle);
  assert.deepEqual([...decoded.keys()], ['1|0', '1|1', '50|0', '50|1']);
  assert.equal(JSON.parse(decoded.get('50|0')).catalogGeneration, 9);
  assert.equal(JSON.parse(decoded.get('50|1')).stale, true);
});

test('bulk read service returns catalog variants as final transfer bytes', async () => {
  const pool = createReadPoolClient({ size: 2, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const result = await pool.request('buildRecentCatalogVariants', {
      sessions: [{ sessionId: 's', lastActivityAt: '2026-01-01T00:00:00Z' }],
      generation: 11,
      limits: [50],
      hostname: 'worker-host',
    });
    assert.ok(Buffer.isBuffer(result.__resultBuffer));
    const variants = decodeRecentSessionCatalogVariantBundle(result.__resultBuffer);
    assert.equal(JSON.parse(variants.get('50|0')).catalogGeneration, 11);
  } finally {
    await pool.close();
  }
});

test('worker-owned catalog query matches the shared legacy row projection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-catalog-worker-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, starred INTEGER DEFAULT 0
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      hostname TEXT, model TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT,
      thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT,
      created_at TEXT, updated_at TEXT
    );
    INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred)
      VALUES ('ctm-1','/workspace','/workspace','Catalog fixture','2026-07-21T00:00:00Z',1);
    INSERT INTO agent_sessions (
      agent_session_id, ctm_session_id, provider, first_message, user_msg_count,
      file_size, modified_at, hostname, model, created_at, updated_at
    ) VALUES (
      'agent-1','ctm-1','codex','First prompt',3,1024,'2026-07-21T00:00:02Z',
      'fixture-host','gpt-5.6','2026-07-21T00:00:00Z','2026-07-21T00:00:02Z'
    );
  `);
  const expected = annotateProgramRows(queryRecentCatalogSessions(db, { hostname: 'fixture-host' }), { db }); // the worker op stamps `program` (null without program tables)
  db.close();

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const result = await pool.request('buildRecentCatalogVariants', {
      dbPath,
      generation: 12,
      limits: [50],
      hostname: 'fixture-host',
    });
    const variants = decodeRecentSessionCatalogVariantBundle(result.__resultBuffer);
    const body = JSON.parse(variants.get('50|0'));
    assert.deepEqual(body.sessions, expected);
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (parity L3): a catalog rebuilt from the DB must project the same
// agent hostname/model the persisted snapshot (a projection of the LIVE list) carries -------------

// The durable row the DB rebuild reads, exactly as `queryAllSessionsData` selects it, for the
// session parity-22 seeded into the sandbox. `{hostname, model}` is the ONLY difference between the
// two instances of the same build:
//   * `{hostname:'sandbox-host', model:'claude-sonnet-5'}` — what the transcript-derived catalog
//     (and therefore the persisted snapshot) already carries.
//   * `{hostname:'', model:''}` — what a hook-first write leaves in the durable columns while the
//     observed-turn facts (model_source/model_last_turn) are already recorded.
function pf5CatalogDb({ hostname, model }) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, starred INTEGER DEFAULT 0
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      hostname TEXT, model TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT,
      thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT,
      created_at TEXT, updated_at TEXT
    );
    INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred)
      VALUES ('b1a7c0de-0000-4000-8000-000000000004','/workspace/acme-ledger','/workspace/acme-ledger',
              'Review the retry design note','2026-11-03T21:42:05Z',0);
  `);
  db.prepare(`INSERT INTO agent_sessions (
      agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message,
      user_msg_count, file_size, modified_at, hostname, model, model_provider,
      model_source, model_observed_at, model_last_turn, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'b1a7c0de-0000-4000-8000-000000000004', 'b1a7c0de-0000-4000-8000-000000000004', 'claude',
    '/workspace/acme-ledger', '/transcripts/b1a7c0de-0000-4000-8000-000000000004.jsonl',
    'Review the retry design note', 3, 2759, '2026-11-03T21:42:05.656Z',
    hostname, model, 'claude', 'transcript:turn', 1793742184464, 'claude-sonnet-5',
    '2026-11-03T21:42:05Z', '2026-11-03T21:42:08Z',
  );
  return db;
}

test('the DB rebuild projects the same agent hostname/model the persisted snapshot carries', () => {
  const liveDb = pf5CatalogDb({ hostname: 'sandbox-host', model: 'claude-sonnet-5' });
  const hookFirstDb = pf5CatalogDb({ hostname: '', model: '' });
  const options = { hostname: 'sandbox-host' };
  const liveProjection = snapshotRecentCatalogSessions(queryRecentCatalogSessions(liveDb, options));
  const rebuiltProjection = snapshotRecentCatalogSessions(queryRecentCatalogSessions(hookFirstDb, options));
  liveDb.close();
  hookFirstDb.close();

  assert.equal(rebuiltProjection.length, 1);
  const agent = rebuiltProjection[0].agentSessions[0];
  assert.equal(agent.provider, 'claude');
  // Sanity: the projection is populated (the deep-equal below is not trivially true of two empty
  // rows). `modelLastTurn`/`modelSource` are not in RECENT_AGENT_FIELDS, so read them off the
  // pre-projection mapped row — they are the facts the fix falls back to.
  const rawRebuiltAgent = mapRecentSessionRow(
    { id: 'b1a7c0de-0000-4000-8000-000000000004', agent_session_id: 'b1a7c0de-0000-4000-8000-000000000004',
      agent_sessions: [{ agent_session_id: 'b1a7c0de-0000-4000-8000-000000000004', provider: 'claude',
        hostname: '', model: '', model_last_turn: 'claude-sonnet-5', model_source: 'transcript:turn' }] },
    options,
  ).agentSessions[0];
  assert.equal(rawRebuiltAgent.modelLastTurn, 'claude-sonnet-5');
  assert.equal(rawRebuiltAgent.modelSource, 'transcript:turn');
  assert.equal(rebuiltProjection[0].sessionId, 'b1a7c0de-0000-4000-8000-000000000004');
  assert.equal(agent.agentSessionId, 'b1a7c0de-0000-4000-8000-000000000004');
  // The reported symptom, verbatim: `agentSessions[0]` came back `{hostname:"", model:""}`.
  assert.equal(agent.hostname, 'sandbox-host',
    'the rebuilt agent session reports the host the snapshot reports');
  assert.equal(agent.model, 'claude-sonnet-5',
    'the rebuilt agent session reports the model the snapshot reports');
  // the two projections must be identical for EVERY field, not only hostname/model.
  assert.deepEqual(rebuiltProjection, liveProjection);
});

// (parity L3, the second half): the DB rebuild must also carry the
// FACTS a migrated / hook-first row never got — firstMessage, userMsgCount, gitBranch, and the
// model those four imply. above fixed hostname/model via the OBSERVED-TURN columns; this one
// covers the row where even those are empty and the only source left is the transcript on disk,
// exactly as the live scan reads it (`lib/recent-catalog-query.js` `readTranscriptFacts` ->
// `session-utils.parseSessionFile`, the live scan's own parser).

const PF5B_SESSION_ID = 'b1a7c0de-0000-4000-8000-000000000004';
const PF5B_FIRST_MESSAGE = 'Read the design notes and the new-file diff, then propose the minimal patch.';

// A real Claude Code transcript head, written where the durable row points. The live scan (and the
// snapshot it persists) reads exactly these lines: the first user text becomes firstMessage, the
// assistant's `message.model` becomes the session model, `gitBranch` rides on the rows.
function pf5bTranscriptLines() {
  return [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: PF5B_FIRST_MESSAGE }] },
      cwd: '/workspace/acme-ledger', gitBranch: 'main', timestamp: '2026-11-03T21:42:05Z',
      version: '1.2.3', slug: 'example-design' },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Starting from the design note.' }] },
      cwd: '/workspace/acme-ledger', gitBranch: 'main' },
  ];
}

// `facts` is what the DURABLE agent_sessions row carries. The live instance (A/A') has the
// transcript-derived values; a migrated/hook-first instance M has empty strings and zeros while the
// same transcript sits at `transcriptPath` (HOME and ~/.claude/projects are copied, only the DB
// columns are not).
function pf5bCatalogDb({ transcriptPath, facts, dbPath = ':memory:' }) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, starred INTEGER DEFAULT 0
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      hostname TEXT, model TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT,
      thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT,
      created_at TEXT, updated_at TEXT
    );
    INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred)
      VALUES ('${PF5B_SESSION_ID}','/workspace/acme-ledger','/workspace/acme-ledger',
              'Review the retry design note','2026-11-03T21:42:05Z',0);
  `);
  db.prepare(`INSERT INTO agent_sessions (
      agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message,
      user_msg_count, file_size, modified_at, hostname, model, model_provider,
      model_source, model_observed_at, model_last_turn, git_branch, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    PF5B_SESSION_ID, PF5B_SESSION_ID, 'claude', '/workspace/acme-ledger', transcriptPath,
    facts.firstMessage, facts.userMsgCount, 2759, '2026-11-03T21:42:05.656Z',
    'sandbox-host', facts.model, facts.modelProvider,
    '', 0, '', facts.gitBranch,
    '2026-11-03T21:42:05Z', '2026-11-03T21:42:08Z',
  );
  return db;
}

test('the DB rebuild derives firstMessage/userMsgCount/gitBranch/model from the transcript when the durable columns are empty', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pf5b-catalog-'));
  const transcriptPath = path.join(dir, `${PF5B_SESSION_ID}.jsonl`);
  fs.writeFileSync(transcriptPath, `${pf5bTranscriptLines().map((line) => JSON.stringify(line)).join('\n')}\n`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The snapshot side: the values the live scan already wrote (and the persisted snapshot serves).
  const liveDb = pf5bCatalogDb({
    transcriptPath,
    facts: { firstMessage: PF5B_FIRST_MESSAGE, userMsgCount: 1, gitBranch: 'main', model: 'claude-sonnet-5', modelProvider: '' },
  });
  // M: the same session after a migration, where the durable columns are empty and only the
  // transcript is left. `model_last_turn`/`model_source` are empty too — nothing observed a turn.
  const migratedDb = pf5bCatalogDb({
    transcriptPath,
    facts: { firstMessage: '', userMsgCount: 0, gitBranch: '', model: '', modelProvider: '' },
  });
  const options = { hostname: 'sandbox-host' };
  const liveProjection = snapshotRecentCatalogSessions(queryRecentCatalogSessions(liveDb, options));
  const rebuiltProjection = snapshotRecentCatalogSessions(queryRecentCatalogSessions(migratedDb, options));
  liveDb.close();
  migratedDb.close();

  assert.equal(rebuiltProjection.length, 1);
  const rebuilt = rebuiltProjection[0];
  const agent = rebuilt.agentSessions[0];
  // The symptom, verbatim: the rebuilt row served `firstMessage: ""`, `userMsgCount: 0`,
  // `gitBranch: ""`, `agentSessions[0].model: ""`, `modelProvider: "claude"`.
  assert.equal(agent.firstMessage, PF5B_FIRST_MESSAGE, 'the rebuilt agent row reports the transcript first message');
  assert.equal(agent.userMsgCount, 1, 'the rebuilt agent row counts the transcript user turns');
  assert.equal(agent.gitBranch, 'main', 'the rebuilt agent row reports the transcript branch');
  assert.equal(agent.model, 'claude-sonnet-5', 'the rebuilt agent row reports the transcript model');
  assert.equal(agent.modelProvider, 'anthropic', 'the provider follows the model, not the provider name');
  assert.equal(rebuilt.firstMessage, PF5B_FIRST_MESSAGE, 'the session row carries it too');
  assert.equal(rebuilt.userMsgCount, 1);
  assert.equal(rebuilt.gitBranch, 'main');
  assert.equal(rebuilt.model, 'claude-sonnet-5');
  assert.equal(rebuilt.modelProvider, 'anthropic');
  // The two projections must be identical for EVERY field, not only the five named above.
  assert.deepEqual(rebuiltProjection, liveProjection);
});

test('the read-pool rebuild (no cache file) carries the same transcript-derived facts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pf5b-worker-'));
  const transcriptPath = path.join(dir, `${PF5B_SESSION_ID}.jsonl`);
  fs.writeFileSync(transcriptPath, `${pf5bTranscriptLines().map((line) => JSON.stringify(line)).join('\n')}\n`);
  const dbPath = path.join(dir, 'task-manager.db');
  const facts = { firstMessage: '', userMsgCount: 0, gitBranch: '', model: '', modelProvider: '' };
  const seed = pf5bCatalogDb({ transcriptPath, facts, dbPath });
  const expected = annotateProgramRows(queryRecentCatalogSessions(seed, { hostname: 'sandbox-host' }), { db: seed }); // same stamp as the worker op
  seed.close();
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  t.after(async () => {
    try {
      await pool.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await pool.start();
  const result = await pool.request('buildRecentCatalogVariants', { dbPath, generation: 14, limits: [50], hostname: 'sandbox-host' });
  const body = JSON.parse(decodeRecentSessionCatalogVariantBundle(result.__resultBuffer).get('50|0'));
  assert.equal(body.sessions.length, 1);
  const agent = body.sessions[0].agentSessions[0];
  assert.equal(agent.firstMessage, PF5B_FIRST_MESSAGE);
  assert.equal(agent.userMsgCount, 1);
  assert.equal(agent.gitBranch, 'main');
  assert.equal(agent.model, 'claude-sonnet-5');
  assert.equal(agent.modelProvider, 'anthropic');
  // The worker's wire projection round-trips through JSON, so compare it against the CPU projection
  // after the same round trip (undefined-valued keys drop).
  assert.deepEqual(body.sessions, JSON.parse(JSON.stringify(expected)));
});

// parity-22 (sync 2): the same session with a TRANSCRIPT-TURN model_state. The model-state writer
// mirrors the observed turn into the durable agent columns (`model`, `model_last_turn`,
// `model_source='transcript:turn'`) but never writes `first_message` / `git_branch`, and
// `user_msg_count` may still be 0. The read was skipped for any row with a durable MODEL, so the
// rebuilt catalog served the model with `firstMessage: ""`, `gitBranch: ""`, `userMsgCount: 0` while
// the instance without the model_state (side A) served all three from the same transcript.
function pf5bModelStateDb({ transcriptPath, userMsgCount }) {
  const db = pf5bCatalogDb({
    transcriptPath,
    facts: { firstMessage: '', userMsgCount, gitBranch: '', model: 'claude-sonnet-5', modelProvider: '' },
  });
  db.prepare(`UPDATE agent_sessions SET model_last_turn = 'claude-sonnet-5', model_source = 'transcript:turn',
    model_observed_at = 1793853219728 WHERE agent_session_id = ?`).run(PF5B_SESSION_ID);
  db.exec(`CREATE TABLE coding_session_model_state (
    ctm_session_id TEXT PRIMARY KEY, agent_type TEXT, provider_session_id TEXT, process_generation INTEGER,
    revision INTEGER, selection_json TEXT, resolved_json TEXT, completed_turn_json TEXT)`);
  db.prepare(`INSERT INTO coding_session_model_state VALUES (?,?,?,?,?,?,?,?)`).run(
    PF5B_SESSION_ID, 'claude', PF5B_SESSION_ID, 1, 1, null, null,
    JSON.stringify({ value: 'claude-sonnet-5', providerId: null, selectionKind: 'concrete', effort: null,
      source: 'transcript:turn', observedAtMs: 1793853219728, sourceRevision: '5e5571ce-5e55-4bdf-8a26-d27564108235' }),
  );
  return db;
}

for (const userMsgCount of [0, 1]) {
  test(`parity-22: a row with a transcript-turn model_state keeps firstMessage/gitBranch/userMsgCount from the transcript and the model from model_state (durable user_msg_count=${userMsgCount})`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pf5b-model-state-'));
    const transcriptPath = path.join(dir, `${PF5B_SESSION_ID}.jsonl`);
    fs.writeFileSync(transcriptPath, `${pf5bTranscriptLines().map((line) => JSON.stringify(line)).join('\n')}\n`);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = pf5bModelStateDb({ transcriptPath, userMsgCount });
    const sessions = snapshotRecentCatalogSessions(queryRecentCatalogSessions(db, { hostname: 'sandbox-host' }));
    db.close();

    assert.equal(sessions.length, 1);
    const session = sessions[0];
    const agent = session.agentSessions[0];
    assert.equal(session.model, 'claude-sonnet-5', 'the session model comes from model_state');
    assert.equal(agent.model, 'claude-sonnet-5');
    // The parity-22 symptom, verbatim: firstMessage "", gitBranch "", userMsgCount 0.
    assert.equal(session.firstMessage, PF5B_FIRST_MESSAGE, 'the session keeps the transcript first message');
    assert.equal(session.gitBranch, 'main', 'the session keeps the transcript branch');
    assert.equal(session.userMsgCount, 1, 'the session keeps the transcript user-turn count');
    assert.equal(agent.firstMessage, PF5B_FIRST_MESSAGE);
    assert.equal(agent.gitBranch, 'main');
    assert.equal(agent.userMsgCount, 1);
  });
}

test('the read-pool op carries machineTags through, so the worker tags box rows identically', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-catalog-machine-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT,
      created_at TEXT, starred INTEGER DEFAULT 0,
      execution_host_instance_id TEXT, current_owner_instance_id TEXT
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      hostname TEXT, model TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT,
      thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT,
      created_at TEXT, updated_at TEXT
    );
    INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred, execution_host_instance_id)
      VALUES ('box-row','/workspace','/workspace','Box fixture','2026-07-21T00:00:00Z',1,'box-1');
    INSERT INTO ctm_sessions (id, project_path, cwd, title, created_at, starred, execution_host_instance_id)
      VALUES ('local-row','/workspace','/workspace','Local fixture','2026-07-21T00:00:01Z',1,'hub-1');
  `);
  const expected = queryRecentCatalogSessions(db, { hostname: 'fixture-host', machineTags: MACHINE_TAGS });
  db.close();
  const cpuById = new Map(expected.map((row) => [row.sessionId, row]));
  assert.equal(cpuById.get('box-row').machine, 'box-1');
  assert.equal(cpuById.get('box-row').machineName, 'Box A');
  assert.equal(cpuById.get('local-row').machine, undefined);

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const result = await pool.request('buildRecentCatalogVariants', {
      dbPath,
      generation: 13,
      limits: [50],
      hostname: 'fixture-host',
      machineTags: MACHINE_TAGS,
    });
    const variants = decodeRecentSessionCatalogVariantBundle(result.__resultBuffer);
    const body = JSON.parse(variants.get('50|0'));
    const workerById = new Map(body.sessions.map((row) => [row.sessionId, row]));
    assert.deepEqual([...workerById.keys()].sort(), [...cpuById.keys()].sort());
    for (const id of ['box-row', 'local-row']) {
      // NOTE: the worker projection round-trips through JSON, so `undefined`-valued keys the CPU
      // projection keeps (agent, agentSessionId) are dropped — compare the machine facts, not identity.
      assert.equal(workerById.get(id).machine, cpuById.get(id).machine, `${id} machine matches the CPU projection`);
      assert.equal(workerById.get(id).machineName, cpuById.get(id).machineName, `${id} machineName matches`);
    }
    assert.equal(workerById.get('box-row').machine, 'box-1');
    assert.equal(workerById.get('box-row').machineName, 'Box A');
    assert.equal(workerById.get('local-row').machine, undefined, 'a local row is never tagged');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read-pool catalog visibility observes source files and matches CPU and published projections', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-catalog-visibility-'));
  let db;
  let dbClosed = false;
  let pool;
  t.after(async () => {
    try {
      if (pool) await pool.close();
    } finally {
      try {
        if (db && !dbClosed) db.close();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const dbPath = path.join(dir, 'task-manager.db');
  const present = path.join(dir, 'present.jsonl');
  fs.writeFileSync(present, '{}\n');
  const absent = path.join(dir, 'absent.jsonl');
  db = new Database(dbPath);
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT, user_renamed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, project_path TEXT, cwd TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT, first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT, git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT, hostname TEXT, model TEXT, model_provider TEXT, model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT, thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO ctm_sessions VALUES ('base','Base',0,0,'/p','/p','x','x'),('auto','Auto',0,0,'','','x','x'),('renamed','Renamed',1,0,'','','x','x'),('starred','Starred',0,1,'','','x','x'),('live','Live',0,0,'','','x','x'),('present','Present',0,0,'','','x','x'),('absent','Absent',0,0,'','','x','x'),('desktop','Desktop',0,0,'','','x','x');`);
  db.prepare(`INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,project_path,jsonl_path,first_message,user_msg_count,file_size,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`).run('base-a','base','codex','/p','','prompt',1,0,'x','x');
  db.prepare(`INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path,user_msg_count,file_size,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`).run('present-a','present','codex',present,0,0,'x','x');
  db.prepare(`INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path,user_msg_count,file_size,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`).run('absent-a','absent','codex',absent,0,0,'x','x');
  db.prepare(`INSERT INTO agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path,user_msg_count,file_size,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run('desktop-a','desktop','claude-desktop',present + '#ctm-claude-desktop=desktop-fixture',0,0,'x','x');
  db.close();
  dbClosed = true;
  pool = createReadPoolClient({ size: 1, requestTimeoutMs: 0 });
  await pool.start();
  const observed = await pool.request('getAllSessionsData', { dbPath });
  const byId = new Map(observed.rows.map((row) => [row.id, row]));
  assert.equal(byId.get('present').canonical_backing_observed, true);
  assert.equal(byId.get('absent').canonical_backing_observed, false);
  assert.equal(byId.get('desktop').canonical_backing_observed, true,
    'virtual Desktop source identities use the existing physical-path normalizer');
  const options = { liveSessionIds: new Set(['live']) };
  const expected = mapRecentSessionRows(observed.rows, options);
  const cooperative = await mapRecentSessionRowsCooperatively(observed.rows, options);
  assert.deepEqual(expected.map((row) => row.sessionId).sort(), ['base', 'desktop', 'live', 'present', 'renamed', 'starred']);
  assert.deepEqual(cooperative, expected);
  const result = await pool.request('buildRecentCatalogVariants', { dbPath, generation: 1, limits: [50], liveSessionIds: ['live'] });
  const published = JSON.parse(decodeRecentSessionCatalogVariantBundle(result.__resultBuffer).get('50|0')).sessions;
  assert.deepEqual(published.map((row) => row.sessionId).sort(), expected.map((row) => row.sessionId).sort());
  const byIdentity = (rows) => rows.slice().sort((left, right) => left.sessionId.localeCompare(right.sessionId));
  assert.deepEqual(byIdentity(published), byIdentity(JSON.parse(JSON.stringify(annotateProgramRows(expected.map((row) => ({ ...row })), { db })))), // the worker op stamps `program`
    'published wire fields match both CPU projections, not merely their ID sets');
});

test('shared catalog query sources Memda recency from startup lifecycle state', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, project_path TEXT, cwd TEXT, title TEXT, provider TEXT,
      created_at TEXT, updated_at TEXT, starred INTEGER DEFAULT 0
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
      provider_resume_id TEXT, project_path TEXT, jsonl_path TEXT,
      first_message TEXT, last_user_content TEXT, first_assistant_text TEXT, rename_name TEXT,
      git_branch TEXT, user_msg_count INTEGER, file_size INTEGER, modified_at TEXT,
      hostname TEXT, model TEXT, model_provider TEXT,
      model_selected TEXT, model_source TEXT, model_observed_at INTEGER, model_last_turn TEXT, slug TEXT,
      thread_source TEXT, parent_agent_session_id TEXT, agent_nickname TEXT, agent_role TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE startup_tasks (
      ctm_session_id TEXT PRIMARY KEY, created_at TEXT,
      last_meaningful_activity_at INTEGER DEFAULT 0
    );
    INSERT INTO ctm_sessions (
      id, project_path, cwd, title, provider, created_at, updated_at
    ) VALUES (
      'memda-ctm', '/workspace', '/workspace', 'Memda fixture', 'memda',
      '2026-08-03T21:19:25Z', '2026-08-03T21:27:58Z'
    );
    INSERT INTO agent_sessions (
      agent_session_id, ctm_session_id, provider, project_path, jsonl_path,
      file_size, modified_at, created_at, updated_at
    ) VALUES (
      'memda-provider', 'memda-ctm', 'memda', '/workspace', '/tmp/memda-ctm.jsonl',
      476, '2026-08-03T21:19:25Z', '2026-07-01T00:00:00Z', '2026-08-03T21:27:58Z'
    );
    INSERT INTO startup_tasks (
      ctm_session_id, created_at, last_meaningful_activity_at
    ) VALUES (
      'memda-ctm', '2026-07-01T00:00:00Z', ${Date.parse('2026-07-13T00:36:04Z')}
    );
  `);

  const routedTables = new Set();
  const routedDb = new Proxy(db, {
    get(target, property) {
      if (property === '__routeForTable') {
        return (table) => {
          assert.ok(['startup_tasks', 'coding_session_model_state'].includes(table));
          routedTables.add(table);
          return target;
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const [session] = queryRecentCatalogSessions(routedDb);
  db.close();
  assert.deepEqual(routedTables, new Set(['startup_tasks', 'coding_session_model_state']));
  assert.equal(session.timestamp, '2026-07-01T00:00:00Z');
  assert.equal(session.lastMessageAt, '');
  assert.equal(session.lastActivityAt, '2026-07-13T00:36:04.000Z');
  assert.equal(session.modifiedAt, '2026-07-13T00:36:04.000Z');
  assert.equal(session.fileModifiedAt, '');
});

test('cooperative fallback catalog mapping preserves the worker projection contract', async () => {
  const rows = Array.from({ length: 250 }, (_, index) => ({
    id: `ctm-${index}`,
    title: `Session ${index}`,
    project_path: `/workspace/${index}`,
    agent_sessions: [{
      agent_session_id: `agent-${index}`,
      ctm_session_id: `ctm-${index}`,
      provider: index % 2 ? 'claude' : 'codex',
      project_path: `/workspace/${index}`,
      last_message_at: `2026-07-21T00:00:${String(index % 60).padStart(2, '0')}Z`,
    }],
  }));
  const expected = mapRecentSessionRows(rows, { hostname: 'fixture-host' });
  const actual = await mapRecentSessionRowsCooperatively(rows, {
    hostname: 'fixture-host',
    sliceMs: 1,
  });
  assert.equal(expected.length, 250);
  assert.equal(actual.length, 250);
  assert.deepEqual(actual, expected);
});

test('Memda catalog recency ignores file and maintenance times in favor of durable activity', () => {
  const session = mapRecentSessionRow({
    id: 'memda-session',
    provider: 'memda',
    created_at: '2026-07-01T00:00:00Z',
    modified_at: '',
    updated_at: '2026-08-03T21:10:08Z',
    startup_created_at: '2026-07-01T00:00:00Z',
    startup_activity_at: Date.parse('2026-07-13T00:36:04Z'),
    agent_session_id: 'memda-session',
    last_message_at: '',
    agent_sessions: [
      {
        agent_session_id: 'memda-session',
        ctm_session_id: 'memda-session',
        provider: 'memda',
        modified_at: '',
        updated_at: '2026-08-03T21:10:08Z',
        created_at: '2026-07-01T00:00:00Z',
        last_message_at: '',
      },
      {
        agent_session_id: 'memda-provider-session',
        ctm_session_id: 'memda-session',
        provider: 'memda',
        modified_at: '2026-07-13T00:36:04Z',
        updated_at: '2026-08-03T21:10:08Z',
        created_at: '2026-07-01T00:00:00Z',
        last_message_at: '2026-07-13T00:36:04Z',
      },
    ],
  });

  assert.equal(session.lastMessageAt, '');
  assert.equal(session.lastActivityAt, '2026-07-13T00:36:04.000Z');
  assert.equal(session.modifiedAt, '2026-07-13T00:36:04.000Z');
  assert.equal(session.fileModifiedAt, '');
});

test('Memda catalog recency falls back to durable creation when no message exists', () => {
  const session = mapRecentSessionRow({
    id: 'empty-memda-session',
    provider: 'memda',
    created_at: '2026-07-28T12:25:45Z',
    modified_at: '',
    updated_at: '2026-08-03T21:10:08Z',
    startup_created_at: '2026-07-28T12:25:45Z',
    startup_activity_at: 0,
    agent_sessions: [{
      agent_session_id: 'empty-memda-session',
      ctm_session_id: 'empty-memda-session',
      provider: 'memda',
      modified_at: '',
      updated_at: '2026-08-03T21:10:08Z',
      created_at: '2026-07-28T12:25:45Z',
      last_message_at: '',
    }],
  });

  assert.equal(session.lastMessageAt, '');
  assert.equal(session.lastActivityAt, '2026-07-28T12:25:45Z');
  assert.equal(session.modifiedAt, '2026-07-28T12:25:45Z');
  assert.equal(session.fileModifiedAt, '');
});

// the machine tag on a recent row -------------------------

test('with no machines a recent row gains NO machine key (byte-identical projection)', () => {
  const row = { id: 'r-box', execution_host_instance_id: 'box-1', created_at: '2026-04-30T10:00:00Z' };
  const noTags = mapRecentSessionRow(row, {});
  const emptyTags = mapRecentSessionRow(row, { machineTags: { machines: [], localIds: [] } });
  assert.equal(Object.prototype.hasOwnProperty.call(noTags, 'machine'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(noTags, 'machineName'), false);
  assert.deepEqual(noTags, emptyTags, 'an absent or empty machineTags adds nothing');
});

test('a recent row executed on a registered box is tagged machine/machineName only', () => {
  const session = mapRecentSessionRow(
    { id: 'r-box', execution_host_instance_id: 'box-1', created_at: '2026-04-30T10:00:00Z' },
    { machineTags: MACHINE_TAGS },
  );
  assert.equal(session.machine, 'box-1');
  assert.equal(session.machineName, 'Box A');
  assert.equal(Object.prototype.hasOwnProperty.call(session, 'machineHealth'), false,
    'machineHealth is deliberately not stamped on history');

  // The persisted cold-boot snapshot must keep both fields or a warm restart strips the chip.
  const [kept] = snapshotRecentCatalogSessions([session]);
  assert.equal(kept.machine, 'box-1');
  assert.equal(kept.machineName, 'Box A');
});

test('this host\'s id, a lineage-linked re-mint, and an unregistered id all stay untagged', () => {
  // The current owner is a fallback for the execution host.
  assert.equal(mapRecentSessionRow({ id: 'r1', current_owner_instance_id: 'box-1' }, { machineTags: MACHINE_TAGS }).machine, 'box-1');
  assert.equal(machineFactsForRecentRow({ execution_host_instance_id: 'hub-1' }, { machineTags: MACHINE_TAGS }), null,
    'this host is local, never a box');
  assert.equal(machineFactsForRecentRow({ execution_host_instance_id: 'hub-1-old' }, { machineTags: MACHINE_TAGS }), null,
    'a lineage-linked re-mint of this host is local');
  assert.equal(machineFactsForRecentRow({ execution_host_instance_id: 'unregistered-box' }, { machineTags: MACHINE_TAGS }), null,
    'an id no machine registered can never be labelled');
  assert.equal(machineFactsForRecentRow({ id: 'r-noid' }, { machineTags: MACHINE_TAGS }), null,
    'a row naming no host at all stays untagged');
});

// =============================================================================================
// The SOLICITED `list` reply. A peer socket's reply is the provider-owner-local rows
// filtered BEFORE the stringify, with the peer stream's own owner/epoch/seq — and it leaves the
// socket holding no browser sequence, so the next peer broadcast is a consistent FULL list.
// =============================================================================================
const { createPeerCatalogStream } = require('../lib/peer-catalog-stream');

const HANDLE_LIST_OWN = 'hub-1';
const HANDLE_LIST_FOREIGN = 'box-2';

function handleListHarness({ sessions, foreignRows = [], peer = false, identity = { instanceId: HANDLE_LIST_OWN, lineage: new Set() } } = {}) {
  const sent = [];
  // a BROWSER's
  // solicited `list` is the ONE trigger for the saved-tab demand — it probes the owners the browser is
  // about to restore, strictly AFTER the reply, and never for a peer/control/viewer. The two side
  // effects are recorded at their REAL seams (`_wsSend`, `remoteTabInterests.restore`), in call order,
  // so the reply/restore ORDER and the restore COUNT are asserted on what production actually did.
  const events = [];
  const diagnostics = [];
  let mergeCalls = 0;
  const projections = new Map(sessions.map((s) => [s.id, { ownerInstanceId: HANDLE_LIST_OWN }]));
  const stream = createPeerCatalogStream({
    getInstanceIdentity: () => identity,
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: (id) => projections.get(id) || null,
    randomToken: () => 'epoch-abc123',
  });
  const run = mainFunction('handleList', {
    require: (id) => {
      // The reply is serialized by the ONE canonical envelope serializer, and its rows are
      // annotated by the program store — both are read as top-level requires in the logical
      // source, so this sandbox has to answer exactly those two ids and nothing else.
      if (id === './lib/program/payload-program') return { annotateProgramRows: (rows) => rows };
      if (id === './lib/broadcast-serialize') return require('../lib/broadcast-serialize');
      throw new Error(`unexpected require in the handleList sandbox: ${id}`);
    },
    _prewarmBroadcastPayloadCaches: () => {},
    _listableSessions: () => sessions,
    // Truthful DI: `handleList` calls these as TOP-LEVEL bindings in the logical source (the splitter
    // collapses `sessionPayload._sessionPayload` / `wsOutbound._wsSend` /
    // `wsOutbound.recordSessionDiagnostic` / `createHost._kick…`, and restores the post-split
    // `S.remoteTabInterests` to the bare name).
    _sessionPayload: (s) => s.row,
    remoteMachineCatalog: {
      // Counted, not just stubbed: a PEER reply must never reach the remote merge at all (the
      // owner-local row set is chosen from the LOCAL rows before it), a browser reply must reach it once.
      mergeSessionRows: (rows) => { mergeCalls += 1; return rows.concat(foreignRows); },
      hasEnabledMachines: () => foreignRows.length > 0,
      catalogPendingCount: () => foreignRows.length,
    },
    _restoreInProgress: false,
    _restoreCompletedAt: 0,
    _broadcastPayload: { getListSeq: () => 7 },
    _peerCatalogStream: stream,
    _peerCatalogPayload: { getListSeq: () => 3 },
    _wsSend: (ws, payload, opts) => { events.push('ws-send'); sent.push({ ws, payload, opts }); },
    _kickPendingAutoResumeDeferred: () => {},
    // Truthful DI for the demand: the real module's `restore()` returns a promise that never rejects
    // (lib/remote-tab-interests.js catches internally), so production only ever attaches its
    // `.catch(failed)` to it — the stub mirrors that contract and touches no clock or timer.
    remoteTabInterests: { restore: () => { events.push('remote-tab-restore'); return Promise.resolve(); } },
    recordSessionDiagnostic: (...args) => { diagnostics.push(args); },
  });
  const ws = peer ? { readyState: 1, peerLink: 'control' } : { readyState: 1 };
  run(ws);
  return { sent: sent.filter((entry) => entry.ws === ws), ws, events, diagnostics, mergeCalls };
}

test('a peer solicited list is owner-local, omits machinesPending, and resets the socket cursor', () => {
  const foreign = [{ id: 'f1', title: 'Foreign', machine: HANDLE_LIST_FOREIGN, currentOwnerInstanceId: HANDLE_LIST_FOREIGN }];
  const sessions = [{ id: 'own-1', row: { id: 'own-1', title: 'Own' } }];
  const { sent, ws, events, diagnostics, mergeCalls } = handleListHarness({ sessions, foreignRows: foreign, peer: true });
  assert.equal(sent.length, 1, 'exactly one reply');
  const frame = JSON.parse(sent[0].payload);
  assert.deepEqual(frame.sessions.map((row) => row.id), ['own-1'], 'ONLY the owner-local row crosses the edge');
  assert.equal(frame.machinesPending, undefined, 'fleet-wide metadata never rides the peer stream');
  assert.equal(frame.catalogOwnerInstanceId, HANDLE_LIST_OWN);
  assert.equal(frame.catalogEpoch, 'epoch-abc123');
  assert.equal(frame.listSeq, 3, 'the peer stream names its own sequence');
  assert.deepEqual(Object.keys(frame), ['type', 'restoring', 'sessions', 'catalogOwnerInstanceId', 'catalogEpoch', 'complete', 'listSeq'],
    'the reply IS the canonical envelope (lib/broadcast-serialize.js serializeSessionListEnvelope)');
  assert.equal(sent[0].opts.cause, 'list-reply', 'a solicited reply names itself in the outbound counters');
  assert.equal(ws._sessionsListSeq, null, 'the direct reply leaves the socket holding no sequence');
  assert.equal(mergeCalls, 0, 'the owner-local choice happens BEFORE the remote merge — a peer never reaches it');
  // the trigger is a BROWSER list, so a known-identity peer reply sends once and
  // probes the saved-tab owners ZERO times.
  assert.deepEqual(events, ['ws-send'], 'a peer reply never fires the saved-tab demand');
  assert.equal(diagnostics.length, 0, 'and records no failure diagnostic');
});

test('an unknown identity withholds the peer rows entirely, and a browser reply is byte-for-byte unchanged', () => {
  const foreign = [{ id: 'f1', title: 'Foreign', machine: HANDLE_LIST_FOREIGN, currentOwnerInstanceId: HANDLE_LIST_FOREIGN }];
  const sessions = [{ id: 'own-1', row: { id: 'own-1', title: 'Own' } }];
  const unknown = handleListHarness({ sessions, foreignRows: foreign, peer: true, identity: null });
  const withheld = JSON.parse(unknown.sent[0].payload);
  assert.deepEqual(withheld.sessions, [], 'an unknown identity exports nothing (never a guessed owner)');
  assert.equal(withheld.catalogOwnerInstanceId, undefined);
  assert.deepEqual(unknown.events, ['ws-send'], 'an unknown-identity peer reply never fires the saved-tab demand either');
  assert.equal(unknown.diagnostics.length, 0, 'and records no failure diagnostic');

  const browser = handleListHarness({ sessions, foreignRows: foreign });
  const frame = JSON.parse(browser.sent[0].payload);
  assert.deepEqual(frame.sessions.map((row) => row.id), ['own-1', 'f1'], 'the browser still gets the merged rows');
  assert.equal(frame.machinesPending, 1, 'and the fleet-wide pending count');
  assert.equal(frame.listSeq, 7, 'and the browser stream\'s sequence');
  assert.deepEqual(Object.keys(frame), ['type', 'restoring', 'sessions', 'machinesPending', 'listSeq'],
    'the browser reply is the canonical envelope too — same serializer, same key order');
  assert.equal(browser.sent[0].opts.cause, 'list-reply', 'and it names itself in the outbound counters');
  assert.equal(browser.ws._sessionsListSeq, 7, 'the browser cursor is set exactly as before');
  assert.equal(frame.catalogOwnerInstanceId, undefined);
  assert.equal(browser.mergeCalls, 1, 'the browser reply merges exactly once, so its rows match a broadcast');
  // The reply bytes above are unchanged by the demand: it fires EXACTLY once, strictly AFTER the reply
  // left for the wire (the recorded order is the production order), and its success is not an error.
  assert.deepEqual(browser.events, ['ws-send', 'remote-tab-restore'],
    'the browser reply fires the saved-tab demand exactly once, after the reply');
  assert.equal(browser.diagnostics.length, 0, 'a successful probe records no failure diagnostic');
});

// =============================================================================================
// The REAL producers. (a) `_finishBroadcast` with no browser
// recipient must never call `mergeSessionRows` at all; (b) `_broadcastRestoreSessionList`'s restore
// pass is partitioned — the browser keeps `restoreProgress`, the peer gets the normal owner-local
// stream (stamped owner+epoch, `restoring: true`, no `restoreProgress`, no foreign row).
// =============================================================================================
const { createBroadcastPayloadSerializer } = require('../lib/broadcast-serialize');
const { buildListPayloads, encodeResult } = require('../lib/session-list-delta');
const { ADMISSION_RESULTS } = require('../lib/ws-send-admission');

const PRODUCER_OWN = 'hub-1';

function producerFn(names, deps) {
  const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice');
  const sourcePath = path.join(__dirname, '..', 'server.js');
  const source = readLogicalSource(path.join(CTM_DIR, 'server.js'));
  const body = names
    .map((name) => extractFunctionSource(source, name, { sourcePath }).text).join('\n');
  return new Function(...Object.keys(deps), body + `\nreturn ${names[names.length - 1]};`)(...Object.values(deps));
}

// A real peer catalog serializer whose wire frames are captured verbatim.
function peerWire() {
  const sent = [];
  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
    }),
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: () => { throw new Error('the peer fan-out must never touch main'); },
    wsSend: (_client, payload) => { sent.push(payload); return ADMISSION_RESULTS.SENT; },
    coalesceKey: 'peer-catalog-broadcast',
  });
  return { serializer, sent };
}

function producerStream(identity = { instanceId: PRODUCER_OWN, lineage: new Set() }) {
  return createPeerCatalogStream({
    getInstanceIdentity: () => identity,
    isSameOwnerLineage: (candidate, current) => candidate === current,
    getOwnershipProjection: (id) => (id === 'own-1' ? { ownerInstanceId: PRODUCER_OWN } : null),
    randomToken: () => 'epoch-abc123',
  });
}

const producerRequire = (id) => {
  if (id === './lib/program/payload-program') return { annotateProgramRows: (rows) => rows };
  if (id === './lib/broadcast-serialize') return require('../lib/broadcast-serialize');
  throw new Error(`unexpected require in a producer sandbox: ${id}`);
};
const peerClient = { readyState: 1, peerLink: 'control' };
const browserClient = { readyState: 1 };

test('with no browser recipient the merged payload is never built — mergeSessionRows is NOT CALLED', async () => {
  const wire = peerWire();
  const run = producerFn(['_partitionSessionClients', '_broadcastPeerCatalog', '_finishBroadcast'], {
    require: producerRequire,
    remoteMachineCatalog: {
      // Poison: reaching the merge at all is precisely the failure this test exists to catch.
      mergeSessionRows: () => { throw new Error('mergeSessionRows must not be called without a browser recipient'); },
      lastMergeSignature: () => { throw new Error('lastMergeSignature must not be called without a browser recipient'); },
      hasEnabledMachines: () => true,
      catalogPendingCount: () => 0,
    },
    _broadcastReasonStats: require('../lib/broadcast-reason-stats'),
    _restoreInProgress: false,
    _BROADCAST_ELIDE_NOOP: true,
    _lightPayloadMemo: { isMemoBypass: () => false },
    wantsSessionList: require('../lib/tunnel-ws-compression').wantsSessionList,
    // The composed fan-out asks BOTH predicates (the catalog bucket and the
    // phone-only detection) and calls the shared `_pokeSessionsChanged` once per settlement.
    wantsSessionPoke: require('../lib/tunnel-ws-compression').wantsSessionPoke,
    _pokeSessionsChanged: () => {},
    wss: { clients: new Set([peerClient]) },
    _peerCatalogStream: producerStream(),
    _peerCatalogPayload: { broadcast: (...args) => wire.serializer.broadcast(...args) },
    _broadcastPayload: { broadcast: () => { throw new Error('the browser serializer must not run without a browser recipient'); } },
  });
  assert.equal(run([{ id: 'own-1', _lightPayloadMemo: { key: 'k1' } }], [{ id: 'own-1', title: 'Own' }], false, 'test'), null,
    'no browser receipt is returned');
  await Promise.resolve();
  await Promise.resolve();
  const frame = JSON.parse(wire.sent[0]);
  assert.deepEqual(frame.sessions, [{ id: 'own-1', title: 'Own' }]);
  assert.equal(frame.catalogOwnerInstanceId, PRODUCER_OWN);
  assert.equal(frame.catalogEpoch, 'epoch-abc123');
  assert.equal(frame.machinesPending, undefined);
});

test('the restore producer partitions — browser keeps restoreProgress, the peer gets a stamped owner-local frame', async () => {
  const wire = peerWire();
  const browserFrames = [];
  const peerCalls = [];
  const pokes = [];
  const pokeSpy = () => { pokes.push(browserFrames.length); };
  let flush = null;
  let noteBrowserSent;
  const browserSent = new Promise((resolve) => { noteBrowserSent = resolve; });
  const sessions = [
    { id: 'own-1', row: { id: 'own-1', title: 'Own', currentOwnerInstanceId: PRODUCER_OWN } },
    // An AT-REST startup mirror of another box: `local` by list membership, but NOT owner-local.
    { id: 'mirror-1', row: { id: 'mirror-1', title: 'Mirror', currentOwnerInstanceId: 'box-2', machine: 'box-2' } },
  ];
  const run = producerFn(['_partitionSessionClients', '_broadcastPeerCatalog', '_maybePrewarmRestoreBroadcastPayloadCaches', '_broadcastRestoreSessionList'], {
    require: producerRequire,
    setTimeout: (fn) => { flush = fn; return { unref() {} }; },
    console: { warn() {}, error() {} },
    _perfWrap: (_name, fn) => fn,
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    buildSlicedPayloads: async (list, build) => list.map(build),
    _lightweightSessionPayloadMemoized: (session) => session.row,
    _prewarmBroadcastPayloadCaches: () => {},
    RESTORE_BROADCAST_PREWARM_MS: 0,
    _restoreBroadcastPrewarmAt: 0,
    _restoreInProgress: true,
    _restoreSessionListProgress: { done: 3, total: 9 },
    _restoreSessionListTimer: null,
    _restoreSessionListBuildInFlight: false,
    _restoreSessionListCoalesced: false,
    _BROADCAST_BUILD_SLICE_MS: 1,
    RESTORE_SESSION_LIST_BROADCAST_MS: 1,
    // Truthful DI for the restore producer: the logical source spells these as top-level bindings.
    _listableSessions: () => sessions,
    _wsSend: (_client, payload) => { browserFrames.push(payload); noteBrowserSent(); },
    _lightPayloadMemo: require('../lib/broadcast-payload-memo'), // the REAL memo module `_broadcastPeerCatalog` reads for its elision signature
    wantsSessionList: require('../lib/tunnel-ws-compression').wantsSessionList,
    wantsSessionPoke: require('../lib/tunnel-ws-compression').wantsSessionPoke,
    // the restore pass pokes ONCE, after its send loop — asserted below on the real call.
    _pokeSessionsChanged: pokeSpy,
    wss: { clients: new Set([browserClient, peerClient]) },
    _peerCatalogStream: producerStream(),
    _peerCatalogPayload: { broadcast: (...args) => { const call = wire.serializer.broadcast(...args); peerCalls.push(call); return call; } },
  });
  run({ done: 3, total: 9 });
  assert.equal(typeof flush, 'function', 'the restore pass is armed');
  assert.deepEqual(browserFrames, [], 'nothing is sent before the pass fires');
  flush();
  await browserSent; // causal barrier: the browser _wsSend fired, so the same pass has already issued the peer frame
  await Promise.all(peerCalls); // and let that peer serializer's own promise settle (no tick budget, no sleep)

  const browserFrame = JSON.parse(browserFrames[0]);
  assert.deepEqual(browserFrame.restoreProgress, { done: 3, total: 9 }, 'the browser keeps the restore progress field');
  assert.deepEqual(browserFrame.sessions.map((row) => row.id), ['own-1', 'mirror-1'], 'and the full local list');
  assert.equal(browserFrame.restoring, true);

  const peerFrame = JSON.parse(wire.sent[0]);
  assert.equal(peerFrame.type, 'sessions');
  assert.equal(peerFrame.restoring, true);
  assert.deepEqual(peerFrame.sessions.map((row) => row.id), ['own-1'], 'the at-rest foreign mirror never crosses a peer edge');
  assert.equal(peerFrame.catalogOwnerInstanceId, PRODUCER_OWN, 'the peer frame is stamped, never an untagged downgrade');
  assert.equal(peerFrame.catalogEpoch, 'epoch-abc123');
  assert.equal(peerFrame.restoreProgress, undefined, 'fleet-wide progress metadata stays on the browser stream');
  assert.deepEqual(pokes, [1], 'exactly one poke, after the browser send loop (never one per socket)');
});

test('the REAL raw-owner evidence decides the peer export BEFORE the encoder', async () => {
  const { rememberCatalogOwnerEvidence, catalogOwnerEvidence } = require('../lib/catalog-owner-evidence');
  const browser = peerWire();
  const peer = peerWire();

  // Three payload rows carrying the NORMALIZED projection object parts/44 embeds BY REFERENCE. The
  // private raw proof rides a WeakMap keyed by that exact object, so no public field is added and no
  // browser byte changes — but the peer export is decided by the RAW owner, not the display default.
  const blankDefault = { ctmSessionId: 'blank-1', ownerInstanceId: PRODUCER_OWN, currentOwnerInstanceId: PRODUCER_OWN };
  assert.equal(rememberCatalogOwnerEvidence(blankDefault, { id: 'blank-1', originInstanceId: 'box-2' }), blankDefault,
    'the record call is a pass-through: the payload keeps the very same object reference');
  assert.deepEqual(catalogOwnerEvidence(blankDefault), { ownerInstanceId: null }, 'raw owner blank ⇒ no export proof');
  const explicitLocal = { ctmSessionId: 'own-1', ownerInstanceId: PRODUCER_OWN, currentOwnerInstanceId: PRODUCER_OWN };
  rememberCatalogOwnerEvidence(explicitLocal, { id: 'own-1', currentOwnerInstanceId: PRODUCER_OWN });
  const foreign = { ctmSessionId: 'foreign-1', ownerInstanceId: 'box-2', currentOwnerInstanceId: 'box-2' };
  rememberCatalogOwnerEvidence(foreign, { id: 'foreign-1', current_owner_instance_id: 'box-2' });

  const built = [
    { id: 'blank-1', title: 'Blank raw owner', ownership: blankDefault },
    { id: 'own-1', title: 'Own', ownership: explicitLocal },
    { id: 'foreign-1', title: 'Foreign', ownership: foreign, machine: 'box-2' },
  ];
  const arr = built.map((row) => ({ id: row.id, _lightPayloadMemo: { key: row.id } }));
  const run = producerFn(['_partitionSessionClients', '_broadcastPeerCatalog', '_finishBroadcast'], {
    require: producerRequire,
    remoteMachineCatalog: {
      mergeSessionRows: (rows) => rows,
      lastMergeSignature: () => 'sig',
      hasEnabledMachines: () => true,
      catalogPendingCount: () => 0,
    },
    _broadcastReasonStats: require('../lib/broadcast-reason-stats'),
    _restoreInProgress: false,
    _BROADCAST_ELIDE_NOOP: true,
    _lightPayloadMemo: { isMemoBypass: () => false },
    wantsSessionList: require('../lib/tunnel-ws-compression').wantsSessionList,
    wantsSessionPoke: require('../lib/tunnel-ws-compression').wantsSessionPoke,
    _pokeSessionsChanged: () => {},
    wss: { clients: new Set([browserClient, peerClient]) },
    _peerCatalogStream: producerStream(),
    _peerCatalogPayload: { broadcast: (...args) => peer.serializer.broadcast(...args) },
    _broadcastPayload: browser.serializer,
  });
  run(arr, built, false, 'test');
  // Deterministic microtask drain: the browser frame resolves inside the serializer, the peer frame
  // one tick later (no sleeps, no elapsed-time assertions).
  for (let i = 0; i < 6; i += 1) await Promise.resolve();

  const browserFrame = JSON.parse(browser.sent[0]);
  assert.deepEqual(browserFrame.sessions.map((row) => row.id), ['blank-1', 'own-1', 'foreign-1'],
    'browser display semantics are UNCHANGED: the raw-blank row stays locally visible');
  assert.equal(built[0].ownership, blankDefault, 'the row still holds the same projection reference at encode time');

  const peerFrame = JSON.parse(peer.sent[0]);
  assert.deepEqual(peerFrame.sessions.map((row) => row.id), ['own-1'],
    'the peer gets only the row whose RAW owner is this host');
  assert.ok(!peer.sent[0].includes('blank-1') && !peer.sent[0].includes('foreign-1'),
    'a withheld row never reaches the encoder');
  assert.equal(peerFrame.catalogOwnerInstanceId, PRODUCER_OWN);
  assert.equal(peerFrame.catalogEpoch, 'epoch-abc123');
});
