'use strict';

// R4-14: model-sync gather compute on main. `_runCodingSessionModelGeneration` resolved each
// claude session's JSONL path via a per-session synchronous `dbModule.getSessionIdentity` read
// inside the gather loop (cpu-bound blocks on the main thread), and only yielded
// when >8 sessions. Fix: (1) batch-resolve identities via the injected
// resolveClaudeJsonlPathsBatch (backed by ONE read-pool op) BEFORE the loop — the loop touches
// no DB on main; (2) yield every 8ms unconditionally.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createCodingAgentModelSync } = require('../lib/coding-agent-models');
const { createReadPoolClient } = require('../lib/read-pool-client');
// @test-inputs: ../server.js ../server/

test('main model path batch sends complete live items to the worker and never resolves paths on main', async () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const calls = [];
  let mainCalls = 0;
  const deps = {
    _claudeJsonlPathFromParts: () => { mainCalls += 1; return '/MAIN.jsonl'; },
    _modelSyncBreaker: {}, dbModule: { getDbPath: () => '/fixture.db' }, serverConfig: { HOME: '/home', CTM_MODEL_SYNC_READPOOL_TIMEOUT_MS: 3456 },
    _offthreadRead: async (options) => {
      calls.push(options);
      return options.onSuccess({ paths: { complete: '/worker/complete.jsonl', incomplete: '/worker/incomplete.jsonl' }, identities: {} });
    },
  };
  const body = extractFunctionSource(text, '_resolveClaudeJsonlPathsBatchOffThread').text;
  assert.equal(typeof body, 'string');
  const run = new Function(...Object.keys(deps), body + '\nreturn _resolveClaudeJsonlPathsBatchOffThread;')(...Object.values(deps));
  const items = [{ id: 'complete', agentId: 'agent', cwd: '/work' }, { id: 'incomplete' }];
  const paths = await run(items);
  assert.equal(mainCalls, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload, { dbPath: '/fixture.db', items, homeDir: '/home' });
  assert.equal(calls[0].timeoutMs, 3456);
  assert.deepEqual([...paths], [['complete', '/worker/complete.jsonl'], ['incomplete', '/worker/incomplete.jsonl']]);
  deps._offthreadRead = async (options) => options.onFail(new Error('unavailable'));
  const failed = new Function(...Object.keys(deps), body + '\nreturn _resolveClaudeJsonlPathsBatchOffThread;')(...Object.values(deps));
  assert.equal(await failed(items), null);
  assert.equal(mainCalls, 0);
});

test('synchronous main model resolver reads only published hook/jsonl paths without identity or source work', () => {
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = text.indexOf('resolveClaudeJsonlPath:');
  const end = text.indexOf('  // R4-14:', start);
  assert.ok(start >= 0 && end > start);
  const resolve = new Function('dbModule', '_claudeJsonlPathFromParts', `return ({${text.slice(start, end)}}).resolveClaudeJsonlPath;`)(
    { getSessionIdentity: () => assert.fail('sync resolver cannot read identity DB') },
    () => assert.fail('sync resolver cannot discover or stat paths'),
  );
  assert.equal(resolve({ id: 's', _claudeHookTranscriptPath: '/hook', jsonlPath: '/published' }), '/hook');
  assert.equal(resolve({ id: 's', jsonlPath: '/published' }), '/published');
  assert.equal(resolve({ id: 's', _claudeSessionId: 'agent', cwd: '/work' }), '');
  assert.equal(resolve(null), '');
});

function makeFactoryArgs({ sessions, batchImpl, identitySpy, resolveAgentModelsOffThread }) {
  return {
    sessions,
    dbModule: {
      getSessionTitleNew: () => null,
      setSessionTitleNew: () => {},
      updateCodingSessionModel: () => {},
      getSessionIdentity: (...args) => {
        if (identitySpy) identitySpy(...args);
        return null;
      },
    },
    broadcastSessionList: () => {},
    // Legacy per-session resolver — with the batch dep present the gather loop must NEVER
    // call it (it is the main-thread DB read path).
    resolveClaudeJsonlPath: (session) => {
      if (identitySpy) identitySpy('legacy-resolver', session && session.id);
      return '/legacy/should-not-be-used.jsonl';
    },
    resolveClaudeJsonlPathsBatch: batchImpl,
    resolveAgentModelsOffThread: resolveAgentModelsOffThread || (async () => []),
    persistModelSelections: async (intents, metadata = {}) => ({
      entries: intents.map((intent) => ({ id: intent.id, generation: intent.generation, capturedSignature: intent.capturedSignature })),
      generation: metadata.generation,
    }),
  };
}

test('R4-14(1): the gather loop performs ZERO main getSessionIdentity / legacy-resolver calls — one batch resolves all', async () => {
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude' }],                                  // no live agentId/cwd → needs identity
    ['c2', { id: 'c2', cmd: 'claude', _claudeSessionId: 'a2', cwd: '/w' }], // live fields present
    ['c3', { id: 'c3', cmd: 'claude', jsonlPath: '/live/c3.jsonl' }],     // already linked → not in batch
  ]);
  const identityCalls = [];
  const batchCalls = [];
  let capturedItems = null;
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(makeFactoryArgs({
    sessions,
    identitySpy: (...args) => identityCalls.push(args),
    batchImpl: async (items) => {
      batchCalls.push(items);
      return new Map(items.map((it) => [String(it.id), `/resolved/${it.id}.jsonl`]));
    },
    resolveAgentModelsOffThread: async (items) => { capturedItems = items; return []; },
  }));
  await syncCodingSessionModelsOffThread();

  assert.equal(identityCalls.length, 0, 'no main-thread identity/legacy-resolver calls in the gather loop');
  assert.equal(batchCalls.length, 1, 'exactly ONE batch resolution per generation');
  assert.deepEqual(batchCalls[0].map((it) => it.id).sort(), ['c1', 'c2'], 'only unlinked sessions batch-resolve');
  assert.deepEqual(batchCalls[0].find((it) => it.id === 'c2'), { id: 'c2', agentId: 'a2', cwd: '/w' }, 'live fields forwarded');
  const byId = new Map((capturedItems || []).map((it) => [it.id, it]));
  assert.equal(byId.get('c1').claudeJsonlPath, '/resolved/c1.jsonl', 'batch result feeds the worker item');
  assert.equal(byId.get('c3').claudeJsonlPath, '/live/c3.jsonl', 'live-linked path bypasses the batch');
});

test('R4-14(1): batch failure serves empty paths this tick — never falls back to the sync resolver', async () => {
  const sessions = new Map([['c1', { id: 'c1', cmd: 'claude' }]]);
  const identityCalls = [];
  let capturedItems = null;
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(makeFactoryArgs({
    sessions,
    identitySpy: (...args) => identityCalls.push(args),
    batchImpl: async () => { throw new Error('pool down'); },
    resolveAgentModelsOffThread: async (items) => { capturedItems = items; return []; },
  }));
  await syncCodingSessionModelsOffThread();
  assert.equal(identityCalls.length, 0, 'pool failure must not trigger the on-main resolver');
  assert.equal(capturedItems[0].claudeJsonlPath, '', 'unresolved path ships as empty (converges next tick)');
});

test('R4-14(2): the gather loop yields on the 8ms budget even for a SMALL session set', async () => {
  // 3 sessions (≤ the old >8 gate) with a slow-clock stub: every item appears to take 10ms.
  const sessions = new Map([
    ['c1', { id: 'c1', cmd: 'claude', jsonlPath: '/x/1.jsonl' }],
    ['c2', { id: 'c2', cmd: 'claude', jsonlPath: '/x/2.jsonl' }],
    ['c3', { id: 'c3', cmd: 'claude', jsonlPath: '/x/3.jsonl' }],
  ]);
  let fakeNow = 0;
  let yields = 0;
  const args = makeFactoryArgs({ sessions, batchImpl: async () => new Map() });
  args.modelSyncNow = () => { fakeNow += 10; return fakeNow; };
  args.modelSyncYield = async () => { yields += 1; };
  const { syncCodingSessionModelsOffThread } = createCodingAgentModelSync(args);
  await syncCodingSessionModelsOffThread();
  assert.ok(yields >= 1, `small session sets must still yield on budget (yields=${yields})`);
});

test('R4-14: worker op getSessionIdentitiesCompact matches getSessionIdentity semantics for the fields the resolver uses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-14-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE ctm_sessions (
      id TEXT PRIMARY KEY, cwd TEXT, project_path TEXT, provider TEXT
    );
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, jsonl_path TEXT,
      project_path TEXT, provider TEXT, file_size INTEGER,
      modified_at TEXT, updated_at TEXT, created_at TEXT, git_branch TEXT
    );
    CREATE TABLE scrollback_identity (
      ctm_session_id TEXT PRIMARY KEY, agent_type TEXT, agent_session_id TEXT,
      provider_resume_id TEXT, cwd TEXT, cmd TEXT
    );
  `);
  db.prepare("INSERT INTO ctm_sessions VALUES ('ctm-1', '/ctm-cwd', '/ctm-project', 'cursor')").run();
  db.prepare("INSERT INTO agent_sessions VALUES ('agent-old','ctm-1','/old.jsonl','/proj-old','cursor',10,'2026-01-01T00:00:00Z','','','old-branch')").run();
  db.prepare("INSERT INTO agent_sessions VALUES ('agent-new','ctm-1','/new.jsonl','/proj-new','cursor',20,'2026-02-01T00:00:00Z','','','new-branch')").run();
  db.prepare("INSERT INTO scrollback_identity VALUES ('ctm-1','cursor','agent-new','resume-1','/scrollback-cwd','cursor-agent')").run();
  db.close();
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const res = await pool.request('getSessionIdentitiesCompact', { dbPath, ids: ['ctm-1', 'agent-old', 'missing'] });
    // ctm id → NEWEST agent row is primary (same ORDER BY as _orderedAgentSessionsForCtm).
    assert.deepEqual(res.identities['ctm-1'], {
      ctmSessionId: 'ctm-1',
      primaryAgentSessionId: 'agent-new',
      primaryJsonlPath: '/new.jsonl',
      primaryProjectPath: '/proj-new',
      primaryProvider: 'cursor',
      primaryFileSize: 20,
      agentSessionIds: ['agent-new', 'agent-old'],
      agentWorkspaces: [
        { projectPath: '/proj-new', gitBranch: 'new-branch' },
        { projectPath: '/proj-old', gitBranch: 'old-branch' },
      ],
      ctmCwd: '/ctm-cwd',
      ctmProjectPath: '/ctm-project',
      ctmProvider: 'cursor',
      scrollbackAgentType: 'cursor',
      scrollbackAgentSessionId: 'agent-new',
      scrollbackProviderResumeId: 'resume-1',
      scrollbackCwd: '/scrollback-cwd',
      scrollbackCmd: 'cursor-agent',
    });
    // agent id → the requested agent row itself is primary (getSessionIdentity's requestedAgent).
    assert.deepEqual(res.identities['agent-old'], {
      ctmSessionId: 'ctm-1',
      primaryAgentSessionId: 'agent-old',
      primaryJsonlPath: '/old.jsonl',
      primaryProjectPath: '/proj-old',
      primaryProvider: 'cursor',
      primaryFileSize: 10,
      agentSessionIds: ['agent-new', 'agent-old'],
      agentWorkspaces: [
        { projectPath: '/proj-new', gitBranch: 'new-branch' },
        { projectPath: '/proj-old', gitBranch: 'old-branch' },
      ],
      ctmCwd: '/ctm-cwd',
      ctmProjectPath: '/ctm-project',
      ctmProvider: 'cursor',
      scrollbackAgentType: 'cursor',
      scrollbackAgentSessionId: 'agent-new',
      scrollbackProviderResumeId: 'resume-1',
      scrollbackCwd: '/scrollback-cwd',
      scrollbackCmd: 'cursor-agent',
    });
    assert.equal(res.identities['missing'], null, 'unknown ids resolve to null');
    const enriched = await pool.request('getSessionIdentitiesCompact', {
      dbPath, ids: ['ctm-1'], items: [{ id: 'agent-old' }, { id: 'missing' }],
    });
    assert.deepEqual(enriched.identities, res.identities, 'ids and items union preserves the legacy identity fields');
    assert.deepEqual(enriched.paths, { 'agent-old': '', missing: '' });
    assert.deepEqual(Object.keys(res), ['identities'], 'legacy request has no additive paths field');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker identity path mode resolves live items without tables and preserves direct/source precedence', async (t) => {
  const { encodeClaudeProjectEntry } = require('../lib/resume-cwd');
  const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
  const zlib = require('node:zlib');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-model-paths-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const db = new Database(dbPath);
  db.exec(SESSION_DURABILITY_DDL);
  const cwd = path.join(dir, 'work.project');
  fs.mkdirSync(cwd);
  const projectDir = path.join(dir, '.claude', 'projects', encodeClaudeProjectEntry(cwd));
  fs.mkdirSync(projectDir, { recursive: true });
  const candidate = path.join(projectDir, 'live-agent.jsonl');
  fs.writeFileSync(candidate, 'live\n');
  const direct = path.join(dir, 'direct.jsonl');
  fs.writeFileSync(direct, 'direct\n');
  const manifestOnly = path.join(dir, 'manifest.jsonl');
  const invalid = path.join(dir, 'invalid.jsonl');
  const insert = db.prepare(`INSERT INTO source_archive_manifest
    (source_path, provider, member_kind, unit_id, state, size_bytes, archive_path, frames_json, state_changed_at_ms)
    VALUES (?, 'claude', 'main', 'fixture', 'archived', 999, ?, ?, 1)`);
  insert.run(manifestOnly, path.join(dir, 'manifest.zst'), '[[0,999,0,10]]');
  insert.run(invalid, path.join(dir, 'invalid.zst'), 'not an index');
  insert.run(candidate, path.join(dir, 'shadowed.zst'), 'not an index');
  const sibling = path.join(dir, 'headerless.jsonl');
  fs.writeFileSync(`${sibling}.zst`, zlib.zstdCompressSync(Buffer.from('large logical body\n'.repeat(100)), {
    params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 },
  }));
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    assert.deepEqual(await pool.request('getSessionIdentitiesCompact', { dbPath, ids: ['absent'] }), { identities: {} });
    const items = [
      { id: 'live', agentId: 'live-agent', cwd },
      { id: 'direct', agentId: 'live-agent', cwd, directJsonl: direct },
      { id: 'manifest', directJsonl: manifestOnly },
      { id: 'sibling', directJsonl: sibling },
      { id: 'failed', directJsonl: invalid, agentId: 'live-agent', cwd },
      { id: 'missing', agentId: 'absent', cwd },
    ];
    const noTables = await pool.request('getSessionIdentitiesCompact', { dbPath, items, homeDir: dir });
    assert.deepEqual(noTables, { identities: {}, paths: {
      live: candidate, direct, manifest: manifestOnly, sibling, failed: '', missing: '',
    } });
    db.exec(`CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, cwd TEXT, project_path TEXT, provider TEXT);
      CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, jsonl_path TEXT,
        project_path TEXT, provider TEXT, file_size INTEGER, modified_at TEXT, updated_at TEXT, created_at TEXT, git_branch TEXT);`);
    db.prepare('INSERT INTO ctm_sessions VALUES (?, ?, ?, ?)').run('db-item', cwd, '', 'claude');
    db.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('live-agent', 'db-item', manifestOnly, '', 'claude', 999, '2026-01-01', '', '', '');
    const enriched = await pool.request('getSessionIdentitiesCompact', {
      dbPath, ids: ['absent'], items: [{ id: 'db-item' }, { id: 'override', agentId: 'live-agent', cwd, directJsonl: direct }], homeDir: dir,
    });
    assert.equal(enriched.paths['db-item'], manifestOnly, 'DB direct path beats predicted candidate');
    assert.equal(enriched.paths.override, direct, 'item direct path takes precedence');
    assert.equal(enriched.identities.absent, null);
    assert.equal(enriched.identities['db-item'].primaryAgentSessionId, 'live-agent');
    assert.equal(enriched.identities['db-item'].scrollbackAgentType, '', 'optional table stays optional');
    await t.test('complete live fields choose live candidate over stale existing DB direct path', async () => {
      const live = await pool.request('getSessionIdentitiesCompact', {
        dbPath, items: [{ id: 'db-item', agentId: 'live-agent', cwd }], homeDir: dir,
      });
      assert.equal(live.paths['db-item'], candidate);
    });
    await t.test('complete live fields with missing candidate do not revive stale DB direct path', async () => {
      const liveMissing = await pool.request('getSessionIdentitiesCompact', {
        dbPath, items: [{ id: 'db-item', agentId: 'missing-live-agent', cwd }], homeDir: dir,
      });
      assert.equal(liveMissing.paths['db-item'], '');
    });
    const unionIds = Array.from({ length: 5000 }, (_, index) => `legacy-${index}`);
    await t.test('additive identity mode rejects disjoint 5000 ids plus one item', async () => {
      await assert.rejects(pool.request('getSessionIdentitiesCompact', {
        dbPath, ids: unionIds, items: [{ id: 'additional-item' }], homeDir: dir,
      }), { code: 'CTM_READ_POOL_PAGE_TOO_LARGE' });
    });
    await t.test('additive identity mode accepts overlapping 5000 ids plus same item', async () => {
      const overlap = await pool.request('getSessionIdentitiesCompact', {
        dbPath, ids: unionIds, items: [{ id: unionIds[0] }], homeDir: dir,
      });
      assert.equal(Object.keys(overlap.identities).length, 5000);
      assert.deepEqual(overlap.paths, { [unionIds[0]]: '' });
    });
    const predicted = await pool.request('getSessionIdentitiesCompact', {
      dbPath, items: [{ id: 'db-item', directJsonl: path.join(dir, 'gone.jsonl') }], homeDir: dir,
    });
    assert.equal(predicted.paths['db-item'], candidate, 'missing direct path falls through to agentId and ctmCwd');
    await assert.rejects(pool.request('getSessionIdentitiesCompact', { dbPath, items: Array(5001).fill(items[0]) }), {
      code: 'CTM_READ_POOL_PAGE_TOO_LARGE',
    });
  } finally {
    db.close();
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('identity path helper checks existence without learning headerless size or populating frame cache', async () => {
  const source = require('../lib/transcript-source');
  const { getSessionIdentitiesCompact } = require('../lib/transcript-read-ops');
  const zlib = require('node:zlib');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-path-no-decode-'));
  const logical = path.join(dir, 'headerless.jsonl');
  const cacheDir = path.join(dir, 'cache');
  fs.writeFileSync(`${logical}.zst`, zlib.zstdCompressSync(Buffer.from('body\n'.repeat(1000)), {
    params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 },
  }));
  const originalResolve = source.resolveTranscriptSource;
  const originalStat = source.statTranscript;
  const seen = [];
  try {
    source.resolveTranscriptSource = async (candidate, opts) => {
      seen.push(opts.learnSiblingLength);
      return originalResolve(candidate, { ...opts, cacheDir });
    };
    source.statTranscript = () => { throw new Error('exact stat must not run for path existence'); };
    const result = await getSessionIdentitiesCompact({ items: [{ id: 'live', directJsonl: logical }] }, null, () => {});
    assert.deepEqual(result.paths, { live: logical });
    assert.deepEqual(seen, [false]);
    assert.equal(fs.existsSync(cacheDir), false, 'no full-frame cache population');
  } finally {
    source.resolveTranscriptSource = originalResolve;
    source.statTranscript = originalStat;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
