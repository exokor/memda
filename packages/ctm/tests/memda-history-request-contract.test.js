'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S3: moved session-messages API */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'diagnostics.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* shard S4: moved perf-summary/client-health API */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") /* shard S8: moved Memda history serve cluster */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-rollout-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '') /* shard S9: moved codex rollout history render cluster */ + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* shard S16: moved Memda row-history cluster */;

test('history lane budget nests read rungs inside the client deadline', () => {
  const { createHistoryLaneBudget } = require('../lib/memda-history-request-contract');
  let now = 1_000;
  const budget = createHistoryLaneBudget(12_000, { now: () => now });

  assert.equal(budget.timeoutFor('meta'), 2_500);
  now += 10_000;
  assert.equal(budget.timeoutFor('window'), 0, 'a rung that cannot fit is skipped');
  assert.equal(budget.reason(), 'budget_exhausted');
});

test('history read rungs opt out of pressure and restore-storm timeout expansion', () => {
  const start = serverSource.indexOf('async function _offthreadRead(');
  const end = serverSource.indexOf('\nasync function _readSessionCatalogOffThread', start);
  const helper = serverSource.slice(start, end);
  assert.match(helper, /strictTimeout\s*=\s*false/);
  assert.match(helper, /strictTimeout\s*\?\s*base/);

  for (const functionName of ['_fetchMemdaHistoryMetaOffThread', '_memdaRowHistoryForCtmId']) {
    const functionStart = serverSource.indexOf(`function ${functionName}(`);
    const functionEnd = serverSource.indexOf('\nasync function ', functionStart + 10);
    assert.match(serverSource.slice(functionStart, functionEnd), /strictTimeout:\s*true/);
  }
});

test('read-pool misses retain stable degraded reasons', () => {
  const { classifyReadPoolMiss, readPoolQueueFullKind } = require('../lib/memda-history-request-contract');
  assert.equal(classifyReadPoolMiss(Object.assign(new Error('paused'), { code: 'CTM_READ_POOL_QUEUE_FULL', reason: 'batch admission is paused' })), 'pool_paused');
  assert.equal(classifyReadPoolMiss(Object.assign(new Error('open'), { code: 'CTM_READ_POOL_BREAKER_OPEN' })), 'breaker_open');
  assert.equal(classifyReadPoolMiss(Object.assign(new Error('late'), { code: 'CTM_READ_POOL_TIMEOUT' })), 'pool_timeout');
  assert.equal(classifyReadPoolMiss(new Error('other')), 'meta_unavailable');
  assert.equal(readPoolQueueFullKind(Object.assign(new Error('read-pool batch admission is paused'), { code: 'QUEUE_FULL' })), 'paused');
  assert.equal(readPoolQueueFullKind(Object.assign(new Error('read-pool interactive queue is full'), { code: 'QUEUE_FULL' })), 'full');
});

test('all correlated history replies use the solicited interactive send helper', () => {
  assert.match(serverSource, /CTM_WS_SOLICITED_REPLY_INTERACTIVE[^\n]*!== '0'/);
  assert.match(serverSource, /function _sendMemdaHistoryReply\([\s\S]*?class:\s*'interactive'[\s\S]*?channel:\s*'memda-history'/);
  assert.doesNotMatch(serverSource, /type:\s*'memda-history'[\s\S]{0,350}?\}\)\);/,
    'history frames must not bypass the reply helper with a bare _wsSend');
});

test('server-initiated attach and deferred restore do not emit uncorrelated history replies', () => {
  assert.doesNotMatch(serverSource, /if \(session\.type === 'memda'\) \{\s*_sendMemdaSessionHistory\(ws, session\)/);
  assert.doesNotMatch(serverSource, /_sendMemdaSessionHistory\(client, restored\)/);
});

test('history request handler contains rejections and forwards the client deadline', () => {
  const start = serverSource.indexOf('function handleMemdaHistoryRequest(');
  const end = serverSource.indexOf('\nfunction ', start + 10);
  const source = serverSource.slice(start, end);
  assert.match(source, /deadlineMs:\s*msg\.deadlineMs/);
  assert.match(source, /_sendMemdaSessionHistory\([\s\S]*?\.catch\(/);
  assert.match(source, /_sendMemdaHistoryErrorFrame/);
});

test('committed Memda rows stay visible while their source is revalidating', () => {
  const sendStart = serverSource.indexOf('async function _sendMemdaSessionHistory(');
  const sendEnd = serverSource.indexOf('\nfunction _memdaHistoryForReview', sendStart);
  const sendSource = serverSource.slice(sendStart, sendEnd);
  const staleRowsStart = sendSource.indexOf('if (limit > 0 && stale && Array.isArray(stale.messages))');
  const staleRowsEnd = sendSource.indexOf('const reason = stale?.__miss', staleRowsStart);
  const staleRowsBranch = sendSource.slice(staleRowsStart, staleRowsEnd);

  assert.ok(staleRowsStart >= 0 && staleRowsEnd > staleRowsStart);
  // The stale-lane reply can ALSO be an expiry, which must
  // never be stamped catchingUp:true/readiness rows_behind -- the literal always-true
  // pins became a ternary that still names 'rows_behind' for the non-expired case.
  assert.match(staleRowsBranch, /readiness:\s*\{\s*reason:\s*staleExpired \? 'cursor_expired' : 'rows_behind'\s*\}/);
  assert.doesNotMatch(staleRowsBranch, /readiness:\s*\{ reason: 'source_unavailable' \}/);
  assert.match(staleRowsBranch, /stale:\s*true/);
  assert.match(staleRowsBranch, /catchingUp:\s*!staleExpired/);
});

test('Memda row catch-up republishes the conversation after the import settles', () => {
  const catchUpStart = serverSource.indexOf('function _scheduleMemdaSessionRowsCatchUp(');
  const catchUpEnd = serverSource.indexOf('\n//', catchUpStart);
  const catchUpSource = serverSource.slice(catchUpStart, catchUpEnd);

  assert.ok(catchUpStart >= 0 && catchUpEnd > catchUpStart);
  assert.match(catchUpSource, /await requestTargetedConversationImport/);
  assert.match(catchUpSource, /_notifyConversationUpdated\(source\.ctmSessionId,\s*\{[\s\S]*?reason/,
    'a reload that receives stale rows must be told to refetch once catch-up commits');
});

test('Memda file-change imports republish semantic row updates', () => {
  const handlerStart = serverSource.indexOf('const _handleProviderRootFileEvent = ');
  const handlerEnd = serverSource.indexOf("\n  jsonlWatcher.on('file-new'", handlerStart);
  const handlerSource = serverSource.slice(handlerStart, handlerEnd);
  const memdaBranchStart = handlerSource.indexOf("if (evt.provider === 'memda')");
  const memdaBranchEnd = handlerSource.indexOf('\n      if (_eventDeltaOffthreadEnabled', memdaBranchStart);
  const memdaBranch = handlerSource.slice(memdaBranchStart, memdaBranchEnd);

  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
  assert.ok(memdaBranchStart >= 0 && memdaBranchEnd > memdaBranchStart);
  assert.match(memdaBranch, /requestTargetedConversationImport/);
  assert.match(memdaBranch, /_notifyConversationUpdated\(ownerId,\s*\{[\s\S]*?reason/,
    'semantic transcript boundaries must become visible without waiting for another attach');
});

test('live Memda transcript parts schedule their structured projection after append', () => {
  // the leased half of the Memda turn moved verbatim from
  // server.js to lib/memda/turn.js, where it runs to end of file.
  const turnSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));
  const runnerSource = turnSource.slice(turnSource.indexOf('async function handleMemdaMessageWithTranscriptLease('));
  const emitStart = runnerSource.indexOf('const emitMemdaProgress = ');
  const emitEnd = runnerSource.indexOf('\n\n  const startReadyWaitTool', emitStart);
  const emitSource = runnerSource.slice(emitStart, emitEnd);

  assert.ok(emitStart >= 0 && emitEnd > emitStart);
  assert.match(emitSource,
    /if \(part\) \{[\s\S]*?_appendMemdaPart\(session, part\.partType, part\.data\);[\s\S]*?_persistMemdaSessionOffThread\(session\.id, session\);[\s\S]*?\}/,
    'the importer must observe the semantic part only after the append is durable');
});

test('live Memda projection persistence republishes changed rows', () => {
  const persistStart = serverSource.indexOf('function _persistMemdaSessionOffThread(');
  const persistEnd = serverSource.indexOf('\nasync function _refreshMemdaSessionIndex', persistStart);
  const persistSource = serverSource.slice(persistStart, persistEnd);

  assert.ok(persistStart >= 0 && persistEnd > persistStart);
  assert.match(persistSource, /requestTargetedConversationImport/);
  assert.match(persistSource, /\.then\(\(result\) => \{[\s\S]*?_notifyConversationUpdated\(sessionId/,
    'a reload racing the live import must refetch after its open-turn row commits');
});

test('version 3 history replies echo the immutable contract on success and error paths', () => {
  const payloadStart = serverSource.indexOf('function _memdaHistoryPayload(');
  const payloadEnd = serverSource.indexOf('\nfunction ', payloadStart + 10);
  const payloadSource = serverSource.slice(payloadStart, payloadEnd);
  assert.match(payloadSource, /\.\.\.correlation/);
  assert.match(payloadSource, /requestedOrderingGeneration:\s*correlation\.requestedOrderingGeneration/);

  const errorStart = serverSource.indexOf('function _sendMemdaHistoryErrorFrame(');
  const errorEnd = serverSource.indexOf('\nfunction ', errorStart + 10);
  const errorSource = serverSource.slice(errorStart, errorEnd);
  assert.match(errorSource, /\.\.\.correlation/);
  assert.match(errorSource, /mode:\s*correlation\.historyMode/);
  assert.match(errorSource, /requestedCursor:\s*correlation\.requestedCursor/);

  const handlerStart = serverSource.indexOf('function handleMemdaHistoryRequest(');
  const handlerEnd = serverSource.indexOf('\nfunction ', handlerStart + 10);
  const handlerSource = serverSource.slice(handlerStart, handlerEnd);
  assert.match(handlerSource, /historyContractVersion\s*>=\s*3/);
  assert.match(handlerSource, /invalid_history_contract/);
  assert.match(handlerSource, /requestedOrderingGeneration:\s*msg\.requestedOrderingGeneration/);
  assert.match(serverSource, /memdaHistoryContractVersion:\s*3/);
});

test('HTTP history fallback accepts and echoes version 3 correlation without rewriting the body', () => {
  const apiStart = serverSource.indexOf('async function apiSessionMessages(');
  const apiEnd = serverSource.indexOf('\nasync function ', apiStart + 10);
  const apiSource = serverSource.slice(apiStart, apiEnd);
  assert.match(apiSource, /_memdaHistoryHttpCorrelationFromUrl\(url\)/);
  assert.match(apiSource, /X-CTM-History-Request-Id/);
  assert.match(apiSource, /X-CTM-History-Requested-Ordering-Generation/);
  assert.match(apiSource, /historyHttpCorrelation\.error/);

  // Ownership repair: this segment used to source-extract the body of the old
  // `_memdaHistoryHttpCorrelationFromUrl` out of server.js. Owning that helper moved
  // to lib/memda-history-request-contract.js (exported as
  // `memdaHistoryHttpCorrelationFromUrl`), so the same three contracts are asserted
  // as executable behaviour of the exported helper instead of as a regex over
  // server source. The apiSessionMessages wiring assertions above are unchanged.
  const { memdaHistoryHttpCorrelationFromUrl } = require('../lib/memda-history-request-contract');
  assert.equal(typeof memdaHistoryHttpCorrelationFromUrl, 'function');
  const correlationUrl = new URL('http://ctm.test/api/session/messages');
  correlationUrl.searchParams.set('historyContractVersion', '3');
  correlationUrl.searchParams.set('historyRequestId', '17');
  correlationUrl.searchParams.set('historyCycleId', '2');
  correlationUrl.searchParams.set('historyMode', 'prepend');
  correlationUrl.searchParams.set('historyCursor', 'row cursor|x');
  correlationUrl.searchParams.set('requestedGeneration', '7');
  correlationUrl.searchParams.set('requestedOrderingGeneration', '3');

  const correlation = memdaHistoryHttpCorrelationFromUrl(correlationUrl);
  assert.equal(correlation.error, '');
  assert.equal(correlation.fields.historyRequestId, 17);
  assert.equal(correlation.fields.historyCycleId, 2);
  assert.equal(correlation.fields.historyMode, 'prepend');
  assert.equal(
    correlation.fields.requestedCursor, 'row cursor|x',
    'the requested cursor round-trips exactly through the v3 contract',
  );
  assert.equal(correlation.fields.requestedGeneration, 7);
  assert.equal(correlation.fields.requestedOrderingGeneration, 3);

  correlationUrl.searchParams.delete('historyCursor');
  assert.equal(
    memdaHistoryHttpCorrelationFromUrl(correlationUrl).error, 'invalid_history_contract',
    'a version-3 request missing the required cursor still fails the contract',
  );
});

test('rollout rendering and interactive Memda history have isolated breakers', () => {
  assert.match(serverSource, /const _rolloutRenderBreaker = createReadPoolBreaker/);
  assert.match(serverSource, /const _memdaHistoryWindowBreaker = createReadPoolBreaker/);
  const renderStart = serverSource.indexOf('function _runCodexHistoryRenderQueue(');
  const renderEnd = serverSource.indexOf('\nfunction ', renderStart + 10);
  assert.match(serverSource.slice(renderStart, renderEnd), /breaker:\s*_rolloutRenderBreaker/);
  const rowStart = serverSource.indexOf('async function _memdaRowHistoryForCtmId(');
  const rowEnd = serverSource.indexOf('\nasync function ', rowStart + 10);
  assert.match(serverSource.slice(rowStart, rowEnd), /breaker:\s*_memdaHistoryWindowBreaker/);
});

// A successful
// codex history worker render must resolve, notify secondary viewers, and (when the pty
// caught up mid-render) push a clean snapshot -- it must NOT fall through into the
// `.catch` that logs '[rollout-history] worker render completion failed', which is reserved
// for a real worker/read-pool failure. `_runCodexHistoryRenderQueue` has no test-time
// dependency-injection seam (server.js boots on require, so it can't be exercised directly in
// a unit test -- see tests-integration/rollout-history-tail-render.test.js /
// tests-integration/scrollback-archive-http.test.js for this file's actual behavioral render
// coverage), so this pins the STRUCTURE the runtime behavior depends on: the success `.then()`
// body is the one and only place `request.resolve(cacheEntry)` and the `_sendCleanSnapshot`
// call live, it is textually disjoint from the `.catch` handler, and the
// deletion of the dangling `_maybeScheduleTerminalRowCatchUp` call did not leave any residual
// reference in the success path.
test('a successful codex history render resolves and reaches _sendCleanSnapshot without touching the worker-failure .catch', () => {
  const start = serverSource.indexOf('function _runCodexHistoryRenderQueue(');
  assert.ok(start >= 0, '_runCodexHistoryRenderQueue must exist');
  const thenStart = serverSource.indexOf('.then((renderedResult) => {', start);
  const catchStart = serverSource.indexOf(".catch((err) => {\n    console.error('[rollout-history] worker render completion failed:'", thenStart);
  assert.ok(thenStart > start && catchStart > thenStart,
    'expected a .then(...).catch(...) chain with the worker-failure catch AFTER the success then');
  const successBody = serverSource.slice(thenStart, catchStart);

  assert.match(successBody, /request\.resolve\(cacheEntry\);/,
    'the success path must resolve the request with the rendered cache entry');
  assert.match(successBody, /session\._sendCleanSnapshot\(request\.sessionId, null, \{/,
    'a settled render at the current pty width must push a clean snapshot');
  assert.doesNotMatch(successBody, /_maybeScheduleTerminalRowCatchUp/,
    'deleted this dangling call from the success path -- it must not come back here');

  const catchBody = serverSource.slice(catchStart, serverSource.indexOf('.finally(', catchStart));
  assert.match(catchBody, /worker render completion failed/,
    'the failure log must live only in the .catch, never in the success .then');
  assert.doesNotMatch(catchBody, /request\.resolve\(cacheEntry\)/,
    'the success resolve must never be reachable from the failure branch');
});

test('history diagnostics expose breaker state and split queue-full reasons', () => {
  assert.match(serverSource, /historyBreakers:\s*_historyBreakerSnapshot\(\)/);
  assert.match(serverSource, /historyReadMisses:\s*\{\s*\.\.\._memdaHistoryReadMissCounters\s*\}/);
  assert.match(serverSource, /queueFull:\s*\{\s*paused:\s*0,\s*full:\s*0\s*\}/);
});

// The function this
// test used to source-diagnose, `_drainVisibleHiddenDigest`, was dead code left over from
// after its only caller (the DROPPED_HIDDEN admission path) was deleted -- deleted here.
// A later change went further and
// deleted the digest itself (`drainHiddenDigest`, and the digest/sessionListDirty admission
// state) -- `_scheduleWakeManifest` no longer drains a digest or republishes Memda
// conversations from it; the wake manifest carries only seq/epoch/status per session.
test('wake-manifest no longer drains a digest or republishes from it', () => {
  const start = serverSource.indexOf('function _scheduleWakeManifest(');
  assert.ok(start >= 0, '_scheduleWakeManifest must exist');
  const end = serverSource.indexOf('\nconst _clientHealthReports', start);
  assert.ok(end > start, 'expected _scheduleWakeManifest to precede _clientHealthReports');
  const source = serverSource.slice(start, end);
  assert.doesNotMatch(source, /drainHiddenDigest/,
    'deleted the digest -- _scheduleWakeManifest must not drain one');
  assert.doesNotMatch(serverSource, /function _drainVisibleHiddenDigest\(/,
    'deleted this dead function -- it must not come back');
});

test('history source resolution is off-thread and preserves durable provider identity', () => {
  const start = serverSource.indexOf('async function _sendMemdaSessionHistory(');
  const end = serverSource.indexOf('\nfunction _memdaHistoryForReview', start);
  const source = serverSource.slice(start, end);
  assert.match(source, /await _resolveMemdaHistorySourceOffThread\(session\)/);
  assert.doesNotMatch(source, /_resolveMemdaHistorySource\(session\)/);
  assert.match(serverSource, /provider\s*===\s*'memda'/);
});

// The server half: noCache is a request to skip the fresh row-store
// lane, not a pre-declared verdict that the read is degraded. At base,
// `degradedReason` was seeded to 'freshness_gate' whenever options.noCache
// was true — before any read was even attempted — so the client's own
// noCache:true auto-retry forced every one of its own requests into
// the degraded lane regardless of what the read actually found. Only a real
// __miss from _memdaRowHistoryForCtmId may set degradedReason now.
test('noCache no longer pre-seeds a degraded reason', () => {
  const start = serverSource.indexOf('async function _sendMemdaSessionHistory(');
  const end = serverSource.indexOf('\nfunction _memdaHistoryForReview', start);
  const source = serverSource.slice(start, end);
  assert.match(source, /let degradedReason = '';/,
    'degradedReason must start empty regardless of options.noCache');
  assert.doesNotMatch(source, /degradedReason\s*=\s*options\.noCache\s*===\s*true\s*\?\s*'freshness_gate'/,
    'noCache must no longer pre-seed freshness_gate before any read is attempted');
});

// An unmatched miss on the stale/syncing lane must say so
// honestly — 'unknown_miss' — rather than borrowing 'freshness_gate', which
// belongs to the freshness predicates in _memdaRowHistoryForCtmId and is only
// correct when THEY actually fire (via rowHistory.__miss / stale.__miss).
test('an unclassified stale-lane miss is labelled unknown_miss, not freshness_gate', () => {
  const start = serverSource.indexOf('async function _sendMemdaSessionHistory(');
  const end = serverSource.indexOf('\nfunction _memdaHistoryForReview', start);
  const source = serverSource.slice(start, end);
  const staleRowsIdx = source.indexOf("if (limit > 0 && stale && Array.isArray(stale.messages))");
  assert.ok(staleRowsIdx >= 0, 'could not find the stale-rows reply branch');
  const nextIdx = source.indexOf('recordSessionDiagnostic', staleRowsIdx);
  const staleRowsBranch = source.slice(staleRowsIdx, nextIdx);
  assert.match(staleRowsBranch, /const reason = degradedReason \|\| 'unknown_miss';/);
  assert.doesNotMatch(staleRowsBranch, /const reason = degradedReason \|\| 'freshness_gate';/);
});

test('classifyReadPoolMiss maps coded pool slot/budget timeouts to pool_timeout before regex checks', () => {
  const { classifyReadPoolMiss } = require('../lib/memda-history-request-contract');
  for (const code of ['CTM_READ_POOL_SLOT_TIMEOUT', 'CTM_READ_POOL_WAIT_BUDGET_EXCEEDED']) {
    const error = Object.assign(new Error('read-pool queue is full pressure'), { code });
    assert.equal(classifyReadPoolMiss(error), 'pool_timeout');
  }
});

test('server admission error codes include the coded pool timeouts', () => {
  const match = serverSource.match(/const READ_POOL_ADMISSION_ERROR_CODES = new Set\(\[([^\]]*)\]\)/);
  assert.ok(match);
  assert.match(match[1], /CTM_READ_POOL_SLOT_TIMEOUT/);
  assert.match(match[1], /CTM_READ_POOL_WAIT_BUDGET_EXCEEDED/);
});

// ---------------------------------------------------------------------------
// Controller incarnation, contract half. The client-side refusal is proven in
// the client suite (tests/memda-session-latch-deadlines.test.js); these cases pin
// the two correlation normalizers the server already owns (they move unchanged
// from server.js into this EXISTING contract module) plus the optional controller
// marker both must carry. The marker is OPTIONAL: an absent marker stays absent
// (unfenced compatibility), while an explicit malformed marker never degrades
// into omission.
// ---------------------------------------------------------------------------

test('optional controller correlation preserves absence and explicit invalid presence', () => {
  const { memdaHistoryCorrelationFields } = require('../lib/memda-history-request-contract');
  assert.equal(
    typeof memdaHistoryCorrelationFields, 'function',
    'the existing contract module must export the correlation-field normalizer',
  );

  const legacyInput = {
    historyRequestId: 12,
    historyContractVersion: 3,
    historyCycleId: 5,
    historyMode: 'prepend',
    historyCursor: 'row-9',
    requestedGeneration: 21,
    requestedOrderingGeneration: 8,
  };
  const legacy = memdaHistoryCorrelationFields(legacyInput);
  assert.equal(legacy.historyRequestId, 12);
  assert.equal(legacy.historyContractVersion, 3);
  assert.equal(legacy.historyCycleId, 5);
  assert.equal(legacy.historyMode, 'prepend');
  assert.equal(legacy.requestedCursor, 'row-9');
  assert.equal(legacy.requestedGeneration, 21);
  assert.equal(legacy.requestedOrderingGeneration, 8);
  assert.equal(
    Object.prototype.hasOwnProperty.call(legacy, 'historyControllerInstanceId'), false,
    'an absent marker input stays absent in the output, never null-by-default',
  );
  assert.equal(Object.keys(legacy).length, 7, 'the old seven-field shape is preserved exactly');

  const unrelated = memdaHistoryCorrelationFields(Object.assign({}, legacyInput, {
    controllerInstanceId: 77,
    instanceId: 88,
    historyControllerInstance: 99,
  }));
  assert.equal(
    Object.prototype.hasOwnProperty.call(unrelated, 'historyControllerInstanceId'), false,
    'irrelevant option names never supply the marker',
  );
  assert.equal(unrelated.historyRequestId, 12);

  for (const [label, value] of [
    ['a primitive number', 123],
    ['canonical decimal text', '123'],
  ]) {
    const fields = memdaHistoryCorrelationFields(Object.assign({}, legacyInput, {
      historyControllerInstanceId: value,
    }));
    assert.equal(
      Object.prototype.hasOwnProperty.call(fields, 'historyControllerInstanceId'), true,
      `${label} is an explicit marker`,
    );
    assert.equal(fields.historyControllerInstanceId, 123, `${label} normalizes to the number 123`);
    assert.equal(typeof fields.historyControllerInstanceId, 'number');
    assert.equal(fields.historyRequestId, 12, `${label} leaves the old correlation fields alone`);
  }

  const invalidMarkers = [
    ['null', null],
    ['undefined', undefined],
    ['zero', 0],
    ['negative one', -1],
    ['the fraction 1.5', 1.5],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['empty text', ''],
    ['whitespace text', '   '],
    ['exponent text', '1e2'],
    ['trailing-zero text', '1.0'],
    ['a plain object', {}],
    ['an array', []],
  ];
  for (const [label, value] of invalidMarkers) {
    const fields = memdaHistoryCorrelationFields(Object.assign({}, legacyInput, {
      historyControllerInstanceId: value,
    }));
    assert.equal(
      Object.prototype.hasOwnProperty.call(fields, 'historyControllerInstanceId'), true,
      `an explicit ${label} marker must never become omission`,
    );
    assert.equal(
      fields.historyControllerInstanceId, null,
      `an explicit ${label} marker normalizes to the null sentinel`,
    );
    assert.equal(fields.historyRequestId, 12, `an explicit ${label} marker leaves the old fields alone`);
  }
});

test('HTTP optional controller correlation retains version3 legacy and invalid-contract semantics', () => {
  const { memdaHistoryHttpCorrelationFromUrl } = require('../lib/memda-history-request-contract');
  assert.equal(
    typeof memdaHistoryHttpCorrelationFromUrl, 'function',
    'the existing contract module must export the HTTP correlation normalizer',
  );

  // Local to this case: the required version-3 query contract a real fallback
  // request carries, with `undefined` overrides deleting a parameter.
  const v3Url = (overrides = {}) => {
    const url = new URL('http://ctm.test/api/session/messages');
    const params = Object.assign({
      id: 'memda-http-contract',
      limit: '50',
      compact: 'conversation',
      historyRequestId: '1',
      historyContractVersion: '3',
      historyCycleId: '1',
      historyMode: 'replace',
      historyCursor: '',
      requestedGeneration: '7',
      requestedOrderingGeneration: '3',
    }, overrides);
    Object.keys(params).forEach((key) => {
      if (params[key] === undefined) url.searchParams.delete(key);
      else url.searchParams.set(key, String(params[key]));
    });
    return url;
  };

  const headerless = memdaHistoryHttpCorrelationFromUrl(v3Url());
  assert.equal(headerless.error, '');
  assert.equal(
    Object.prototype.hasOwnProperty.call(headerless.fields, 'historyControllerInstanceId'), false,
    'a headerless v3 request keeps exactly the old field shape',
  );
  assert.equal(headerless.fields.historyRequestId, 1);
  assert.equal(headerless.fields.historyContractVersion, 3);
  assert.equal(headerless.fields.historyCycleId, 1);
  assert.equal(headerless.fields.historyMode, 'replace');
  assert.equal(headerless.fields.requestedCursor, '');
  assert.equal(headerless.fields.requestedGeneration, 7);
  assert.equal(headerless.fields.requestedOrderingGeneration, 3);

  const marked = memdaHistoryHttpCorrelationFromUrl(v3Url({ historyControllerInstanceId: '123' }));
  assert.equal(marked.error, '');
  assert.equal(
    marked.fields.historyControllerInstanceId, 123,
    'canonical text normalizes to the number 123',
  );
  assert.equal(typeof marked.fields.historyControllerInstanceId, 'number');
  assert.equal(marked.fields.historyRequestId, 1);

  for (const malformed of ['', '0', '-1', '1.5', '1e2', 'null', 'undefined', '9007199254740992']) {
    const parsed = memdaHistoryHttpCorrelationFromUrl(v3Url({ historyControllerInstanceId: malformed }));
    assert.equal(
      parsed.error, 'invalid_history_contract',
      `the malformed marker ${JSON.stringify(malformed)} stays an explicit contract error`,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(parsed.fields, 'historyControllerInstanceId'), true,
      `the malformed marker ${JSON.stringify(malformed)} is presence, never omission`,
    );
    assert.equal(
      parsed.fields.historyControllerInstanceId, null,
      `the malformed marker ${JSON.stringify(malformed)} carries the null sentinel`,
    );
  }

  for (const required of [
    'historyRequestId', 'historyCycleId', 'historyMode', 'historyCursor',
    'requestedGeneration', 'requestedOrderingGeneration',
  ]) {
    const parsed = memdaHistoryHttpCorrelationFromUrl(v3Url({ [required]: undefined }));
    assert.equal(
      parsed.error, 'invalid_history_contract',
      `a missing ${required} still fails the version-3 contract`,
    );
  }

  for (const marker of [undefined, '123']) {
    const parsed = memdaHistoryHttpCorrelationFromUrl(v3Url({
      historyContractVersion: '2',
      historyControllerInstanceId: marker,
    }));
    assert.equal(parsed, null, 'version 2 stays outside the correlated contract, marker or not');
  }
});
