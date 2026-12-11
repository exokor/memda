'use strict';

// @test-inputs: ../server.js ../server/ ../lib/transcript-store.js ../lib/transcript-store/

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const kernel = require('../lib/agent-session-kernel');

const { readLogicalSource } = require('../tests/helpers/source-slice');

const root = path.join(__dirname, '..');
// After the split, server.js is an 82-line loader, so read the reconstructed
// pre-split program through the one helper rather than the loader's requires.
const read = relative => (relative === 'server.js'
  ? readLogicalSource(`${projectDirs().ctm}/server.js`)
  : relative === 'lib/transcript-store.js'
    ? readLogicalSource(`${projectDirs().ctm}/lib/transcript-store.js`)
    : fs.readFileSync(path.join(root, relative), 'utf8'));

test('canonical event recording never hydrates SQLite on the caller thread', () => {
  kernel.resetSequenceCache();
  let reads = 0;
  const writes = [];
  const db = {
    listRuntimeEvents() { reads += 1; throw new Error('main-thread read forbidden'); },
    appendRuntimeEvent(row) { writes.push(row); return { payload: row.payload }; },
  };
  const event = kernel.recordCanonicalEvent(db, 'session-a', { id: 'event-a', type: 'assistant', text: 'hello' });
  assert.equal(event.seq, 1);
  assert.equal(reads, 0);
  assert.equal(writes.length, 1);
});

test('off-thread canonical hydration preserves sequence and deduplication', () => {
  kernel.resetSequenceCache();
  kernel.hydrateCanonicalEventCache('session-a', [
    { id: 'old-a', seq: 7, type: 'message.completed' },
  ]);
  let writes = 0;
  const db = { appendRuntimeEvent(row) { writes += 1; return { payload: row.payload }; } };
  const duplicate = kernel.recordCanonicalEvent(db, 'session-a', { id: 'old-a', type: 'assistant' });
  const next = kernel.recordCanonicalEvent(db, 'session-a', { id: 'new-a', type: 'assistant' });
  assert.equal(duplicate.seq, 7);
  assert.equal(next.seq, 8);
  assert.equal(writes, 1);
});

test('runtime read routes and hosted context never call synchronous DB projections', () => {
  const server = read('server.js');
  const runtimeApi = server.slice(server.indexOf('async function handleRuntimeApprovalsApi'), server.indexOf('// --- API Handlers ---'));
  const hosted = server.slice(server.indexOf('async function _buildHostedRuntimeContext'), server.indexOf('function _manifestCorsHeaders'));
  assert.match(runtimeApi, /await _readRuntimeProjectionOffThread/);
  assert.doesNotMatch(runtimeApi, /latestRegistryProjection\(dbModule|latestContextTruth\(dbModule|lineageProjectionForSession\(dbModule/);
  assert.match(hosted, /await _readHostedStorageContextOffThread/);
  assert.doesNotMatch(hosted, /getHostedSyncSchemaStatus|listHostedWorkspaceBindings/);
});

test('runtime approval fixture awaits owner-worker persistence before responding', () => {
  const server = read('server.js');
  const runtimeApi = server.slice(server.indexOf('async function handleRuntimeApprovalsApi'), server.indexOf('// --- API Handlers ---'));
  assert.match(runtimeApi, /const result = await runtimeApprovals\.recordRuntimeApprovalRequested\(dbModule,/);
});

test('durable terminal input dedup reads through the read pool and preserves phase ordering', () => {
  const server = read('server.js');
  const cache = read('lib/runtime-input-phase-cache.js');
  const start = server.indexOf('const _durableInputDispatchCoordinator');
  const end = server.indexOf('async function handleAttachImage', start);
  const inputPath = server.slice(start, end);
  const coordinatorStart = cache.indexOf('function createDurableInputDispatchCoordinator');
  const coordinatorEnd = cache.indexOf('\nfunction ', coordinatorStart + 20);
  const coordinator = cache.slice(coordinatorStart, coordinatorEnd);
  assert.match(inputPath, /createDurableInputDispatchCoordinator\(\)/);
  assert.match(inputPath, /_durableInputDispatchCoordinator\.dispatch\(/);
  assert.match(coordinator, /const tails = new Map\(\)/);
  assert.match(coordinator, /findRecentDurableInputPhase\(session, clientMessageId\)/);
  assert.ok(
    coordinator.indexOf('findRecentDurableInputPhase(session, clientMessageId)')
      < coordinator.indexOf('await options.lookupPersistent(durableInputId)'),
    'the shared in-memory phase cache must be checked before the persistent lookup',
  );
  assert.match(inputPath, /await _runReadPoolOp\('readRuntimeInputEnvelope'/);
  assert.doesNotMatch(inputPath, /dbModule\.getRuntimeInputEnvelope/);
  const confirmStart = server.indexOf('function _confirmAgentWebInputFromStreamEvent');
  const confirmEnd = server.indexOf('\nfunction ', confirmStart + 20);
  const confirmPath = server.slice(confirmStart, confirmEnd);
  assert.match(confirmPath, /findDeliveredInputByText/);
  assert.match(confirmPath, /_runReadPoolOp\('findRuntimeInputEnvelope'/);
  assert.doesNotMatch(confirmPath, /listRuntimeInputEnvelopes/);
  assert.match(inputPath, /_terminalInputPlanForSession\(/,
    'Agent Web input envelopes must reuse the terminal input planner on the server');
  const plannerStart = server.indexOf('function _terminalInputPlanForSession(');
  const plannerEnd = server.indexOf('\nfunction ', plannerStart + 20);
  const planner = server.slice(plannerStart, plannerEnd);
  assert.match(planner, /buildTerminalQueuePlan\(/,
    'the server input planner must delegate to the queue planner implementation');
  assert.match(planner, /kind === 'image'.*mime\.startsWith\('image\/'\)/s,
    'server-side replanning must ignore non-image attachments even for image-capable providers');
  assert.match(inputPath, /_executeTerminalInputPlan/,
    'plan steps must execute inside the per-session durable dispatch chain');
  assert.match(inputPath, /Array\.isArray\(msg\.attachments\)/,
    'server rebuilds plans from structured attachments rather than trusting client plan bytes');
});

test('terminal ownership checks consume only the published in-memory projection', () => {
  const server = read('server.js');
  const decisionStart = server.indexOf('function _sessionOwnerDecision(');
  const decisionEnd = server.indexOf('\nfunction _emitOwnerMismatchDiagnostic', decisionStart);
  const projectionStart = server.indexOf('function _sessionOwnershipProjection(');
  const projectionEnd = server.indexOf('\nasync function _sessionOwnerDecisionAsync', projectionStart);
  const decision = server.slice(decisionStart, decisionEnd);
  const projection = server.slice(projectionStart, projectionEnd);
  assert.match(decision, /_sessionOwnershipProjection\(cleanId, \{ refresh: false \}\)/);
  assert.doesNotMatch(decision, /dbModule\./);
  assert.match(projection, /_refreshSessionOwnershipProjection\(cleanId\)/);
  assert.doesNotMatch(projection, /dbModule\.(?:getSessionIdentity|getCurrentHostedInstanceId)/);
});

test('only server-provenance launch plans can reach handleCreate', () => {
  const identity = read('lib/session-create/identity.js');
  // The preparation body
  // moved verbatim to lib/session-create/prepared.js; server.js keeps only the thin named wrapper,
  // so these assertions must read the actual moved implementation, never the wrapper.
  const prepared = read('lib/session-create/prepared.js');
  assert.doesNotMatch(prepared, /if \(msg\?\._preparedLaunchPlan\)/,
    'an untrusted WebSocket frame must never bypass launch preparation');
  assert.match(prepared, /_trustedLaunchPlans\.add\(result\.plan\)/);
  assert.match(identity, /deps\.isTrustedLaunchPlan\(candidate\)/);
  assert.match(identity, /deps\.consumeTrustedLaunchPlan\(preparedLaunchPlan\)/,
    'a trusted plan is single-use');
  assert.ok(identity.indexOf('deps.isTrustedLaunchPlan(candidate)')
    < identity.indexOf('deps.consumeTrustedLaunchPlan(preparedLaunchPlan)'),
  'trust must be checked before the single-use capability is consumed');
});

test('conversation import slices target 25ms and enforce a 50ms hard ceiling', () => {
  const server = read('server.js');
  const store = read('lib/transcript-store.js');
  assert.match(server, /CTM_CONVERSATION_IMPORT_SLICE_MS[^\n]*25/);
  assert.match(server, /Math\.min\(50,[^\n]*budgetMs/);
  assert.match(store, /IMPORT_SLICE_HARD_MAX_MS\s*=\s*50/);
});
