'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { readLogicalSource } = require('./helpers/source-slice');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return readLogicalSource(path.join(ROOT, rel));
}

function assertNoGenericSqlWorker(rel) {
  const text = read(rel);
  const forbidden = [
    /case\s+['"](?:sql|runSql|executeSql|querySql|rawSql)['"]/i,
    /\b(?:runSql|executeSql|querySql|rawSql)\b/,
    /\bpayload\.sql\b/,
    /\bdb\.prepare\s*\(\s*payload\b/,
    /\bprepare\s*\(\s*payload\.query\b/,
  ];
  for (const re of forbidden) {
    assert.doesNotMatch(text, re, `${rel} must not expose generic SQL: ${re}`);
  }
  // Both workers must REJECT an unknown op rather than falling through to
  // something generic — that is the contract. The two spell their identity
  // differently after the read worker's rename ("Unsupported Brain owner worker
  // op" vs "Unsupported Brain query service op"), so match the rejection itself
  // rather than one worker's noun. Still requires the message to exist.
  assert.match(text, /Unsupported Brain [\w ]+ op:/);
}

test('Brain workers expose typed operations, not generic SQL', () => {
  assertNoGenericSqlWorker('workers/brain-owner-worker.js');
  assertNoGenericSqlWorker('workers/brain-read-worker.js');
});

test('Brain worker clients start isolated process roles', () => {
  const owner = read('lib/brain-owner-env.js');
  const { buildOwnerEnv } = require('../lib/brain-owner-env');
  assert.equal(buildOwnerEnv('/tmp/fixture-brain.db', false, {}).MEMDA_PROCESS_ROLE, 'brain-owner-worker');
  const reader = read('lib/brain-read-pool-client.js');
  assert.match(owner, /env\.MEMDA_PROCESS_ROLE\s*=\s*['"]brain-owner-worker['"]/);
  assert.match(owner, /const\s+env\s*=\s*\{\}/, 'owner env must start empty and be allowlisted');
  assert.doesNotMatch(owner, /\.\.\.process\.env/, 'owner must not inherit arbitrary parent roles or credentials');
  assert.doesNotMatch(
    owner.match(/const OWNER_ENV_KEYS\s*=\s*\[[\s\S]*?\];/)?.[0] || '',
    /CTM_PROCESS_ROLE/,
    'CTM process identity must not enter the owner env allowlist',
  );
  // The read worker was renamed to a "query service": lib/brain-read-pool-client.js
  // spawns it as MEMDA_PROCESS_ROLE 'brain-query-service' and the worker itself
  // throws "Unsupported Brain query service op". Those two agree; only this test
  // still carried the old 'brain-read-worker' literal. The CONTRACT is unchanged
  // and still asserted: the child must be given its own distinct role rather than
  // inheriting the parent's, and CTM's process identity must be cleared.
  assert.match(reader, /MEMDA_PROCESS_ROLE:\s*['"]brain-query-service['"]/);
  assert.match(reader, /CTM_PROCESS_ROLE:\s*['"]{2}/, 'reader must clear the CTM process identity');
});

test('action-memory policy degrades when its isolated owner is unavailable', () => {
  const orchestrator = read('coding-orchestrator.js');
  const start = orchestrator.indexOf('function createActionMemoryPolicyForRun');
  const end = orchestrator.indexOf('function stringifyIntent', start);
  const factory = orchestrator.slice(start, end);
  assert.match(factory, /isolated owner is unavailable/);
  assert.doesNotMatch(factory, /new ActionMemoryStore/);
  assert.doesNotMatch(factory, /require\(['"]\.\/coding\/action-memory-store['"]\)/);
});

test('runtime event ledger excludes raw tool payload fields', () => {
  const brain = read('brain.js');
  // There is no longer a separate `_runtimeEventPayload` builder — the
  // payload-shaping logic (migration 52's freshDatabase path dropped
  // runtime_events.message_id/tool_name/summary/payload_json) was inlined
  // directly into appendRuntimeEvent's own column list/bound params, so that
  // is the function to scan now.
  const start = brain.indexOf('function appendRuntimeEvent');
  const end = brain.indexOf('function listRuntimeEvents', start);
  assert.notEqual(start, -1);
  assert.ok(end > start);
  const payloadBuilder = brain.slice(start, end);
  for (const forbidden of ['content', 'command', 'output', 'result', 'frame', 'raw']) {
    assert.doesNotMatch(payloadBuilder, new RegExp(`['"]${forbidden}['"]`));
  }
});

test('chat records runtime progress through the owner write queue', () => {
  const chat = read('chat.js');
  // Runtime progress events are appended via lib/brain-service's writeBrain(),
  // which forwards to the isolated brain-owner-worker process — that process
  // (and its single-message-queue handling) IS the owner write queue. This
  // superseded the earlier direct brain.enqueueOwnerWrite('runtime_event:chat', ...)
  // call since the process-isolation refactor; chat.js must
  // never call into brain.js's in-process write queue directly.
  assert.match(chat, /require\(['"]\.\/lib\/brain-service['"]\)/);
  assert.match(chat, /writeBrain\(['"]appendRuntimeEvent['"]/);
  assert.match(chat, /appendRuntimeEvent/);
});

test('Memda health surfaces include structured readiness without changing liveness status', () => {
  const api = read('api-memda.js');
  assert.match(api, /getServiceReadiness/);
  assert.match(api, /status:\s*['"]ok['"]/);
  assert.match(api, /\breadiness\b/);
});
