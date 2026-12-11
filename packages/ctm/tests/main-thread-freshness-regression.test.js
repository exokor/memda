'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readServerWithSessionCreate } = require('./helpers/session-create-source');
const { extractFunctionSource } = require('./helpers/source-slice');
const test = require('node:test');
const vm = require('node:vm');

const serverSource = readServerWithSessionCreate(path.join(__dirname, '..')) + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") /* shard S8: moved Memda history serve cluster */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* shard S16: moved Memda row-history cluster */;
const dbSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'db.js')));
const { projectionLagFromCursor } = require('../lib/memda-projection-lag');

function extractNamedFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing ${name}`);
  let params = 0;
  let open = -1;
  for (let i = source.indexOf('(', start); i < source.length; i += 1) {
    if (source[i] === '(') params += 1;
    if (source[i] === ')') params -= 1;
    if (params === 0 && source[i] === '{') {
      open = i;
      break;
    }
  }
  assert.notEqual(open, -1, `missing body for ${name}`);
  let depth = 0;
  let quote = null;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === '\\') { i += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

test('Memda row freshness reads only published cursor and file metadata', () => {
  const source = extractNamedFunction(serverSource, '_memdaSessionRowsFreshness');
  const sandbox = {
    Number,
    Math,
    fs: { statSync() { throw new Error('request path must not stat JSONL'); } },
    dbModule: { getSessionRowMetadata() { throw new Error('request path must not query SQLite'); } },
    rowCursorRegistry: {
      get(id) {
        return id === 'memda-ctm' ? {
          ctmSessionId: 'memda-ctm',
          rowCount: 4,
          jsonlSize: 160,
          jsonlMtimeMs: 42,
          cursorOffset: 160,
          maxByteEnd: 0,
          parserVersion: 1,
        } : null;
      },
    },
    projectionLagFromCursor,
  };
  vm.runInNewContext(`${source}\nthis.freshness = _memdaSessionRowsFreshness;`, sandbox);
  const result = sandbox.freshness({
    ctmSessionId: 'memda-ctm',
    agentSessionId: 'memda-agent',
    jsonlPath: '/private/memda.jsonl',
  });
  assert.deepEqual({ ...result }, {
    fresh: true,
    state: 'fresh',
    cacheFresh: true,
    importedSize: 160,
    expectedSize: 160,
    lagBytes: 0,
    lagMs: 0,
    lagSeconds: 0,
  });
});

test('conversation-updated resolves an agent source from the cursor registry without SQLite', () => {
  const source = [
    extractNamedFunction(serverSource, '_sessionMessageRowsHwm'),
    extractNamedFunction(serverSource, '_notifyConversationUpdated'),
  ].join('\n');
  const broadcasts = [];
  const clients = [{}];
  const rows = new Map([
    ['agent-1', {
      ctmSessionId: 'ctm-1', rowCount: 3, maxRowId: 11,
      maxMessageIndex: 2, rowMaxTimestamp: '2026-07-10T00:00:00.000Z',
    }],
  ]);
  const sandbox = {
    String,
    Number,
    Date,
    Array,
    sessions: new Map([['ctm-1', { clients }]]),
    rowCursorRegistry: { get: (id) => rows.get(id) || null },
    CTM_MSG_CACHE_SESSION_INVALIDATE: false,
    dbModule: {
      getDb() { throw new Error('conversation update must not open SQLite'); },
      getSessionRowSourceCursorState() { throw new Error('conversation update must not query SQLite'); },
    },
    broadcastToSession: (id, session, payload) => broadcasts.push({ id, session, payload }),
  };
  vm.runInNewContext(`${source}\n;this.notify = _notifyConversationUpdated;`, sandbox);
  sandbox.notify('agent-1', { rowSourceId: 'agent-1', inserted: 2, reason: 'delta' });
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].id, 'ctm-1');
  assert.equal(broadcasts[0].payload.rowCount, 3);
  assert.equal(broadcasts[0].payload.rowSourceId, 'agent-1');
});

test('Memda persistence dispatchers never stat files on the main thread', () => {
  for (const name of ['_cacheMemdaSessionConversation', '_persistMemdaSessionOffThread']) {
    const source = extractNamedFunction(serverSource, name);
    assert.doesNotMatch(source, /fs\.statSync\(/, `${name} must leave file metadata acquisition to the owner worker`);
  }
});

test('Memda row rehydration gates from the registry and uses read-pool-only metadata and row reads', () => {
  const source = extractFunctionSource(serverSource, '_memdaRowHistoryForCtmId').text;
  assert.doesNotMatch(source, /dbModule\.(?:sessionContentRowsAvailable|getSessionRowMetadata|getSessionMessagesArray)\s*\(/);
  assert.match(source, /_memdaSessionRowsFreshness\(source\)/);
  assert.match(source, /await _fetchMemdaHistoryMetaOffThread\(id,/);
  assert.match(source, /_offthreadRead\(\{[\s\S]*op: 'getMemdaHistoryWindow'/);
  assert.match(source, /await _fetchSessionMessagesArrayOffThread\(id,\s*\{[\s\S]*?allowMainFallback:\s*false,[\s\S]*?reason:\s*'memda-row-history'/);
});

test('Memda messages use the published cursor verdict instead of the synchronous row oracle', () => {
  const memdaMessagesPath = extractFunctionSource(serverSource, '_sendMemdaSessionHistory').text;
  assert.match(memdaMessagesPath, /await _resolveMemdaHistorySourceOffThread\(session\)/);
  assert.match(memdaMessagesPath, /await _memdaRowHistoryForCtmId\(source,/);
  assert.doesNotMatch(memdaMessagesPath, /dbModule\.sessionContentRowsAvailable\s*\(/);
});

test('Memda rehydration read helpers return null when the read pool is saturated', async () => {
  const source = [
    extractNamedFunction(serverSource, '_fetchSessionMessagesArrayOffThread'),
    extractNamedFunction(serverSource, '_fetchSessionConversationMetaOffThread'),
  ].join('\n');
  let mainReads = 0;
  const sandbox = {
    _getReadPoolClient: () => ({}),
    _offthreadRead: async ({ onFail }) => onFail(),
    _sessionMessagesPageBreaker: null,
    _SESSION_MESSAGES_READPOOL_TIMEOUT_MS: 1,
    dbModule: {
      getDbPath: () => '/tmp/ctm.db',
      getSessionMessagesArray() { mainReads += 1; throw new Error('main row read forbidden'); },
    },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    Array,
  };
  vm.runInNewContext(`${source}\nthis.rows = _fetchSessionMessagesArrayOffThread; this.meta = _fetchSessionConversationMetaOffThread;`, sandbox);
  assert.equal(await sandbox.rows('memda-ctm', { allowMainFallback: false }), null);
  assert.equal(await sandbox.meta('memda-ctm'), null);
  assert.equal(mainReads, 0);
});

test('shadow repair never falls back to a full main-thread row materialization', () => {
  const start = serverSource.indexOf('const readSessionRowsForShadowRepair = async');
  const end = serverSource.indexOf('\n} catch {}', start);
  assert.ok(start >= 0 && end > start, 'shadow repair provider wiring exists');
  const provider = serverSource.slice(start, end);
  assert.doesNotMatch(provider, /dbModule\.getSessionMessagesArray\s*\(/);
  assert.match(provider, /throw new Error\(/, 'pool failure defers repair instead of returning empty rows');
  assert.match(provider, /setSessionRowsShadowRepairReader/, 'the settings shadow tap shares the read-pool provider');
});

test('shadow idle-repair counts come from the published row registry, not SQLite', () => {
  const source = extractNamedFunction(dbSource, '_sessionMessageRowCountsForShadowRepair');
  assert.match(source, /if \(!_rowCursorRegistryFullySeeded\) return null/);
  assert.match(source, /rowCursorRegistry\.publishedAfter\(0\)/);
  assert.doesNotMatch(source, /\.prepare\s*\(/);
  assert.match(serverSource, /markRowCursorRegistryFullySeeded/, 'the complete boot seed enables the sweep');
});

test('off-thread row cursor seeds are ingested before the registry is declared complete', () => {
  const boot = extractFunctionSource(serverSource, '_runBootSequence', {
    sourcePath: path.join(__dirname, '..', 'server.js'),
  }).text;
  assert.match(boot, /_seedRowCursorRegistryOffMain\s*\(\s*\[\]/);
  assert.match(boot, /_seedRowCursorRegistryOffMain[\s\S]*markRowCursorRegistryFullySeeded/);

  const seedHelper = extractNamedFunction(serverSource, '_seedRowCursorRegistryOffMain');
  assert.match(seedHelper, /_runReadPoolOp\s*\(\s*['"]seedRowCursorRegistry['"]/);
  assert.match(seedHelper, /_ingestRowCursorSeedResult\s*\(\s*result\s*\)/);

  const workerFactory = extractNamedFunction(serverSource, '_getCtmDbWorkerClient');
  assert.match(workerFactory, /_seedRowCursorRegistryOffMain/);
  assert.doesNotMatch(workerFactory, /_runReadPoolOp\s*\(\s*['"]seedRowCursorRegistry['"]/);
});

test('off-thread row cursor seeding publishes transported snapshots into the main registry', async () => {
  const source = [
    extractNamedFunction(serverSource, '_ingestRowCursorSeedResult'),
    extractNamedFunction(serverSource, '_seedRowCursorRegistryOffMain'),
  ].join('\n');
  const calls = [];
  const transported = [{ sourceId: 'agent-1', ctmSessionId: 'ctm-1', rowCount: 620 }];
  const sandbox = {
    Array,
    Set,
    String,
    dbModule: { getDbPath: () => '/tmp/task-manager.db' },
    rowCursorRegistry: {
      ingest(values) {
        calls.push({ kind: 'ingest', values });
        return values;
      },
    },
    _runReadPoolOp: async (op, payload, options) => {
      calls.push({ kind: 'read', op, payload, options });
      return { rowCursors: transported };
    },
  };
  vm.runInNewContext(`${source}\nthis.seed = _seedRowCursorRegistryOffMain;`, sandbox);

  const result = await sandbox.seed(['agent-1', 'agent-1', ''], {
    requestClass: 'test-recovery',
    coalesceKey: 'test-seed',
  });

  assert.equal(result.rowCursors[0].rowCount, 620);
  assert.equal(calls[0].kind, 'read');
  assert.equal(calls[0].op, 'seedRowCursorRegistry');
  assert.equal(calls[0].payload.dbPath, '/tmp/task-manager.db');
  assert.deepEqual(Array.from(calls[0].payload.sourceIds), ['agent-1']);
  assert.equal(calls[0].options.heavy, true);
  assert.equal(calls[0].options.requestClass, 'test-recovery');
  assert.equal(calls[0].options.coalesceKey, 'test-seed');
  assert.equal(calls[1].kind, 'ingest');
  assert.equal(calls[1].values, transported);
});

test('conversation focus repairs a missing source mapping and queues the discovered transcript', async () => {
  const source = extractNamedFunction(serverSource, '_focusConversationRecovery');
  const scopedSeeds = [];
  const catchups = [];
  const sandbox = {
    Date,
    Map,
    Number,
    String,
    _conversationRecoveryFocus: { sessionId: '', expiresAt: 0 },
    _orderKeyMigrationSeedAt: new Map(),
    _rowCursorFocusSeedAt: new Map(),
    rowCursorRegistry: { get: () => ({ rowCount: 134 }) },
    _seedScopedRowCursorRegistryOffMain: async (sourceIds, options) => {
      scopedSeeds.push({ sourceIds: Array.from(sourceIds), options });
      return { rowCursors: [] };
    },
    _resolveCanonicalRowSources: () => ({
      sources: [
        { id: 'ctm-stale', isCanonical: true },
        { id: 'codex-transcript', isCanonical: false },
      ],
    }),
    _sessionRowsFreshnessForSource: (_requestedId, _rowSourceId, options) => ({
      fresh: false,
      state: 'catching_up',
      lagBytes: 149_000_000,
      knownRowCount: options.knownRowCount,
    }),
    _queueConversationCatchUpIfNeeded: (sessionId, freshness, reason, options) => {
      catchups.push({
        sessionId, freshness, reason, priority: options.priority,
        sourceIds: Array.from(options.sourceIds),
      });
      return true;
    },
    _runCtmDbWorkerOp: async () => ({}),
  };
  vm.runInNewContext(`${source}\nthis.focus = _focusConversationRecovery;`, sandbox);

  sandbox.focus('ctm-stale');
  sandbox.focus('ctm-stale');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(scopedSeeds.length, 1, 'focus seeding is debounced per session');
  assert.deepEqual(scopedSeeds[0].sourceIds, ['ctm-stale']);
  assert.equal(scopedSeeds[0].options.priority, 'high');
  assert.equal(catchups.length, 1);
  assert.equal(catchups[0].sessionId, 'ctm-stale');
  assert.equal(catchups[0].freshness.knownRowCount, 134);
  assert.equal(catchups[0].priority, 'high');
  assert.deepEqual(
    catchups[0].sourceIds,
    ['codex-transcript'],
    'the canonical alias must not trigger a redundant import of the same provider transcript',
  );
});

test('result-bearing targeted imports redrive only while bounded high-priority progress continues', () => {
  const source = extractNamedFunction(serverSource, '_shouldContinueTargetedConversationRequest');
  const sandbox = { Number };
  vm.runInNewContext(`${source}\nthis.shouldContinue = _shouldContinueTargetedConversationRequest;`, sandbox);

  assert.equal(sandbox.shouldContinue({
    priority: 'high', hasMore: true, imported: 1, slices: 7, maxSlices: 8,
  }), true);
  assert.equal(sandbox.shouldContinue({
    priority: 'high', hasMore: true, imported: 1, slices: 8, maxSlices: 8,
  }), false, 'the cap prevents an endlessly growing source from monopolizing the worker');
  assert.equal(sandbox.shouldContinue({
    priority: 'low', hasMore: true, imported: 1, slices: 1, maxSlices: 8,
  }), false, 'background imports remain scheduler controlled');
  assert.equal(sandbox.shouldContinue({
    priority: 'high', hasMore: true, imported: 0, slices: 1, maxSlices: 8,
  }), false, 'a non-progressing import does not spin');
});

test('full row cursor boot seed declares a bound large enough for existing-user registries', () => {
  const registry = require('../lib/read-pool-op-registry');
  const declaration = registry.READ_POOL_OPS.seedRowCursorRegistry;
  assert.equal(declaration.maxRows, 10_000);
  assert.ok(declaration.maxOutputBytes >= 32 * 1024 * 1024);
});

test('full shadow repair rows are never materialized by the primary DB connection', () => {
  const source = extractNamedFunction(dbSource, '_sessionMessageRowsForShadowRepair');
  assert.match(source, /if \(isMainThread\) throw new Error\(/);
  assert.match(source, /ORDER BY message_index ASC/);
});
