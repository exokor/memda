'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

function transcriptReadFixture({ pool = {}, breakerOpen = false, workerFails = false, env = {} } = {}) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const loader = extractFunctionSource(source, '_loadTranscriptStoreMessagesOffThread').text;
  const rowCap = extractFunctionSource(source, '_transcriptFallbackMaxRows').text;
  const calls = { lookup: [], db: [], rpc: [], debt: [], degraded: [], breaker: [] };
  const ids = ['ctm-session', 'agent-session'];
  const messages = [{ role: 'user', content: 'durable message' }];
  const breaker = { isOpen: (now) => { calls.breaker.push(now); return breakerOpen; } };
  const deps = {
    process: { env },
    Date: { now: () => 1234 },
    _getReadPoolClient: () => pool,
    _transcriptBoundedBreaker: breaker,
    _markConversationFreshnessDebt: (...args) => calls.debt.push(args),
    _transcriptLookupIdsForSession: (...args) => { calls.lookup.push(args); return ids; },
    dbModule: new Proxy({}, {
      get: (_, name) => (...args) => {
        calls.db.push([name, ...args]);
        assert.equal(name, 'getDbPath', 'the loader must never read SQLite on main');
        return '/test/transcripts.db';
      },
    }),
    _degradedOperations: {
      degradeInsteadOfMain: (...args) => { calls.degraded.push(args); return { value: args[1] }; },
    },
    _offthreadRead: async (request) => {
      calls.rpc.push(request);
      return workerFails ? request.onFail(new Error('worker unavailable')) : request.onSuccess({ messages });
    },
  };
  // Evaluate complete production functions with isolated dependencies; importing server.js would boot it.
  const run = new Function(...Object.keys(deps), `${rowCap}\n${loader}\nreturn _loadTranscriptStoreMessagesOffThread;`)(
    ...Object.values(deps),
  );
  return { run, calls, ids, messages, breaker };
}

test('session message page and array reads have no synchronous SQLite fallback', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const arrayStart = source.indexOf('async function _fetchSessionMessagesArrayOffThread');
  const arrayEnd = source.indexOf('\nasync function _fetchSessionConversationMetaOffThread', arrayStart);
  const arrayBlock = source.slice(arrayStart, arrayEnd);
  assert.doesNotMatch(arrayBlock, /dbModule\.getSessionMessagesArray/);
});

test('unavailable transcript read pool records freshness debt without lookup or SQLite reads', async () => {
  const { run, calls } = transcriptReadFixture({ pool: null });
  assert.deepEqual(await run('ctm-session', ['extra-session']), []);
  assert.deepEqual(calls.debt, [[
    'ctm-session', { reason: 'transcript-store-read-unavailable' }, 'READ_POOL_UNAVAILABLE',
  ]]);
  assert.deepEqual(calls.lookup, []);
  assert.deepEqual(calls.db, []);
  assert.deepEqual(calls.rpc, []);
  assert.deepEqual(calls.breaker, []);
  assert.deepEqual(calls.degraded, []);
});

test('the bounded transcript read degrades when the pool breaker is open', async () => {
  const { run, calls } = transcriptReadFixture({ breakerOpen: true });
  assert.deepEqual(await run('ctm-session', ['extra-session']), []);
  assert.deepEqual(calls.degraded, [['loadTranscriptMessagesBounded', [], 'breaker_open']]);
  assert.deepEqual(calls.breaker, [1234]);
  assert.deepEqual(calls.lookup, []);
  assert.deepEqual(calls.db, []);
  assert.deepEqual(calls.rpc, []);
  assert.deepEqual(calls.debt, []);
});

test('healthy transcript reads dispatch the lookup ids with the real row cap', async () => {
  for (const [env, maxRows] of [
    [{}, 200],
    [{ CTM_MAIN_TRANSCRIPT_FALLBACK_ROWS: '10' }, 50],
    [{ CTM_MAIN_TRANSCRIPT_FALLBACK_ROWS: '321' }, 321],
  ]) {
    const { run, calls, ids, messages, breaker } = transcriptReadFixture({ env });
    const extraIds = ['extra-session'];
    assert.deepEqual(await run('ctm-session', extraIds), messages);
    assert.deepEqual(calls.lookup, [['ctm-session', extraIds]]);
    assert.deepEqual(calls.db, [['getDbPath']]);
    assert.equal(calls.rpc.length, 1);
    const request = calls.rpc[0];
    assert.equal(request.op, 'loadTranscriptMessagesBounded');
    assert.equal(request.breaker, breaker);
    assert.deepEqual(request.payload, { dbPath: '/test/transcripts.db', ids, maxRows });
    assert.equal(request.timeoutMs, 15000);
    assert.deepEqual(calls.degraded, []);
    assert.deepEqual(calls.debt, []);
  }
});

test('failed transcript workers invoke degradation without inline SQLite reads', async () => {
  const { run, calls } = transcriptReadFixture({ workerFails: true });
  assert.deepEqual(await run('ctm-session'), []);
  assert.deepEqual(calls.lookup, [['ctm-session', []]]);
  assert.equal(calls.rpc.length, 1);
  assert.equal(calls.rpc[0].op, 'loadTranscriptMessagesBounded');
  assert.deepEqual(calls.db, [['getDbPath']]);
  assert.deepEqual(calls.degraded, [['loadTranscriptMessagesBounded', [], 'worker_failure']]);
  assert.deepEqual(calls.debt, []);
});

test('rollout history composition is cursor-only and renders cache misses off-thread', () => {
  // shard S9: _codexRowHistoryBase / _composeCodexRolloutResp / _codexHistoryRenderCacheEntry moved
  // to lib/codex-rollout-history.js, so the three slides below now read the module text (the
  // end anchors that stayed behind in server.js keep their pre-existing "-1 means to the end of
  // the concatenation" behaviour, which is why the module is appended last).
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-rollout-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '') /* shard S9: moved codex rollout history render cluster */;
  const rowStart = source.indexOf('function _codexRowHistoryBase');
  const rowEnd = source.indexOf('\n// Resolve + cache this codex session', rowStart);
  const rowBlock = source.slice(rowStart, rowEnd);
  assert.match(rowBlock, /getSessionRowSourceCursorState/);
  assert.doesNotMatch(rowBlock, /countSessionMessageRows|getSessionRowMetadata|getSessionMessagesPage/);

  const composeStart = source.indexOf('function _composeCodexRolloutResp');
  const composeEnd = source.indexOf('\nfunction _cacheSerializedSnapshot', composeStart);
  const composeBlock = source.slice(composeStart, composeEnd);
  assert.match(composeBlock, /_scheduleCodexHistoryRender/);
  assert.doesNotMatch(composeBlock, /dbModule\.getSessionMessagesPage|_renderCodexHistoryAnsi|_renderClaudeHistoryAnsi|_capHistoryAnsiLines/);

  const renderStart = source.indexOf('function _codexHistoryRenderCacheEntry');
  const renderEnd = source.indexOf('\n// Given a serialize reply', renderStart);
  const renderBlock = source.slice(renderStart, renderEnd);
  assert.match(renderBlock, /_offthreadRead/);
  assert.match(renderBlock, /_codexHistoryRenderQueue/);
  assert.match(renderBlock, /const input = request\.input;[\s\S]*rowSourceId: input\.lookupId/,
    'the worker payload is owned by the dequeued render request');
  assert.match(renderBlock, /\.find\(\(entry\) => entry\.key === input\.renderKey\)/,
    'identical render keys share one queued promise');
  assert.match(renderBlock, /_codexHistoryRenderInFlight/,
    'only one row render is dispatched per session at a time');
  const cacheWriteAt = renderBlock.indexOf('session._codexHistoryRenderCache = cacheEntry');
  const resolveAt = renderBlock.indexOf('request.resolve(cacheEntry)', cacheWriteAt);
  const optionalPushAt = renderBlock.indexOf('_scheduleSecondaryPush', cacheWriteAt);
  assert.ok(cacheWriteAt >= 0 && resolveAt > cacheWriteAt && optionalPushAt > resolveAt,
    'a completed render resolves before optional viewer follow-up work');
  assert.doesNotMatch(renderBlock, /dbModule\.getSessionMessagesPage|_renderCodexHistoryAnsi|_renderClaudeHistoryAnsi/);
});

test('canonical row responses never materialize a full row array on main', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const apiStart = source.indexOf('async function apiSessionMessages');
  const apiEnd = source.indexOf('\nfunction _promptVersionHash', apiStart);
  const apiBlock = source.slice(apiStart, apiEnd);
  assert.match(apiBlock, /_buildSessionMessagesPageResponseFromRowsOffThread/);
  assert.doesNotMatch(apiBlock, /_fetchSessionMessagesArrayOffThread|dbModule\.getSessionMessagesArray/);
});

test('row freshness has no exact-count fallback when the cursor registry is pending', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const start = source.indexOf('function _sessionRowsFreshnessForSource');
  const end = source.indexOf('\nfunction _queueConversationCatchUpIfNeeded', start);
  const block = source.slice(start, end);
  assert.match(block, /getSessionRowSourceCursorState/);
  assert.doesNotMatch(block, /countSessionMessageRows/);
});

test('summary, recent-session enrichment, and prompt-execution failure paths stay bounded', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const sessionStreamApi = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-stream.js'), 'utf8');
  const summaryStart = sessionStreamApi.indexOf('async function handleSessionSummary');
  const summaryEnd = sessionStreamApi.indexOf('\nfunction register', summaryStart);
  const summary = sessionStreamApi.slice(summaryStart, summaryEnd);
  assert.match(summary, /fetchSessionSummaryPageOffThread/);
  assert.doesNotMatch(summary, /_fetchSessionMessagesArrayOffThread/);

  const recentStart = server.indexOf('async function apiRecentSessions');
  const recentEnd = server.indexOf('\nasync function apiSessionMessages', recentStart);
  const recent = server.slice(recentStart, recentEnd);
  assert.doesNotMatch(recent, /dbModule\.getAllSessionsData\(\)/);

  const prompts = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  const listStart = prompts.indexOf('async function handleListExecutions');
  const listEnd = prompts.indexOf('\nasync function handlePromptExecutionStats', listStart);
  const list = prompts.slice(listStart, listEnd);
  assert.match(list, /Buffer\.isBuffer/);
  assert.doesNotMatch(list, /queryPromptExecutions\(db\.getDb\(\)/);

  const statsEnd = prompts.indexOf('\nfunction handleSessionExecutions', listEnd);
  const stats = prompts.slice(listEnd, statsEnd);
  assert.match(stats, /promptExecutionStatsOffThread/);
  assert.doesNotMatch(stats, /db\.getDb\(\)|\.prepare\(/);
});

test('runtime-history probing and failure handling never read SQLite on main', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const apiStart = source.indexOf('async function apiSessionMessages');
  const apiEnd = source.indexOf('\nfunction _promptVersionHash', apiStart);
  const apiBlock = source.slice(apiStart, apiEnd);
  assert.doesNotMatch(apiBlock, /dbModule\.hasRuntimeEvents/);
  assert.doesNotMatch(apiBlock, /runtimeSessionHistory\.readRuntimeThreadHistory/);
  // The single allowed writer-DB touch: contract v4's one-shot heal of a missing turn index (the
  // read-only worker cannot rebuild it; see the turn_index_missing branch). Everything else in the
  // route stays off the main thread's SQLite.
  const withoutTurnIndexHeal = apiBlock.replace(
    /require\('\.\/lib\/conversation-turn-index'\)\.ensureTurnIndex\(dbModule\.getDb\(\), rowSourceId\);/,
    '',
  );
  assert.doesNotMatch(withoutTurnIndexHeal, /dbModule\.getDb\(\)|\.prepare\(/);
});

test('lightweight session broadcasts never perform cold database reads', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  const payloadStart = source.indexOf('function _sessionPayload');
  const payloadEnd = source.indexOf('\nfunction _finishBroadcast', payloadStart);
  const payloadBlock = source.slice(payloadStart, payloadEnd);
  assert.match(payloadBlock, /const allowColdRead = !lightweight && !stormSafe/);

  const prewarmStart = source.indexOf('function _prewarmBroadcastPayloadCaches');
  const prewarmEnd = source.indexOf('\nfunction _sessionActivityIso', prewarmStart);
  const prewarmBlock = source.slice(prewarmStart, prewarmEnd);
  assert.match(prewarmBlock, /_runReadPoolOp\('loadBroadcastPayloadRows'/);
  assert.doesNotMatch(prewarmBlock, /dbModule\.getDb\(\)|\.prepare\(/);
  assert.doesNotMatch(prewarmBlock, /fileRows\.find\(/);

  const broadcastStart = source.indexOf('function _doBroadcastSessionList');
  const broadcastEnd = source.indexOf('\nfunction _finishBroadcast', broadcastStart);
  const broadcastBlock = source.slice(broadcastStart, broadcastEnd);
  assert.doesNotMatch(broadcastBlock, /_invalidateRecentSessionsCache\(\)/);
});

test('session catalog consumers use the read pool without post-worker SQLite reads', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */;
  assert.doesNotMatch(source, /dbModule\.getAllSessionsData\(/);

  const lookupStart = source.indexOf('function buildSessionRowLookup');
  const lookupEnd = source.indexOf('\nfunction _buildSearchSessionMap', lookupStart);
  const lookupBlock = source.slice(lookupStart, lookupEnd);
  assert.doesNotMatch(lookupBlock, /dbModule\.|listProviderChildAgentOwnerMappings/);
  assert.match(lookupBlock, /setImmediate/);

  const catalogStart = source.indexOf('async function _readSessionCatalogOffThread');
  const catalogEnd = source.indexOf('\n// Batch fs.stat', catalogStart);
  assert.match(source.slice(catalogStart, catalogEnd), /_readAllSessionsPagedRun\('getAllSessionsData'/);
});

test('windowed Memda history does not materialize the full durable row array', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* shard S16: moved Memda row-history cluster */;
  const start = source.indexOf('async function _memdaRowHistoryForCtmId');
  const end = source.indexOf('\n// Serve a Memda session', start);
  const block = source.slice(start, end);
  assert.match(block, /if \(limit > 0\)/);
  assert.match(block, /_offthreadRead\(\{[\s\S]*op: 'getMemdaHistoryWindow'/);
  assert.match(block, /reason: 'memda-row-history'/);
});

test('new transcript-scale reads preserve the read pool light lane', () => {
  const registry = require('../lib/read-pool-op-registry').READ_POOL_OPS;
  for (const op of [
    'buildSessionMessagesPageResponseFromRows',
    'getAllSessionsData',
    'getMemdaHistoryWindow',
    'renderRolloutHistory',
    'searchSessionFtsCorpus',
  ]) {
    assert.notEqual(registry[op]?.class, 'interactive', `${op} is heavy-admission classified`);
  }
});
