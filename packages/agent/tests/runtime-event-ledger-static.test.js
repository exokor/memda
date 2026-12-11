'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('runtime event ledger schema and exports are present', () => {
  const brain = read('brain.js');
  // The brain.js domain split: createTables() — and the runtime_events DDL
  // inside it — moved to brain/schema.js; brain.js re-exports the same functions
  // unchanged. Check the schema DDL there and the function/export wiring in brain.js.
  const schema = read('brain/schema.js');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS runtime_events/);
  assert.match(schema, /CREATE INDEX IF NOT EXISTS idx_runtime_events_session/);
  assert.match(brain, /function appendRuntimeEvent/);
  assert.match(brain, /function listRuntimeEvents/);
  assert.match(brain, /appendRuntimeEvent,/);
  assert.match(brain, /listRuntimeEvents,/);
});

test('runtime event storage is payload-free and fixed-column only', () => {
  const brain = read('brain.js');
  const start = brain.indexOf('function appendRuntimeEvent');
  const end = brain.indexOf('function listRuntimeEvents', start);
  assert.notEqual(start, -1);
  assert.ok(end > start);
  const writer = brain.slice(start, end);

  for (const forbidden of ['payload_json', 'content', 'command', 'output', 'result', 'frame', 'raw', 'tool_name']) {
    assert.doesNotMatch(writer, new RegExp(`['"]${forbidden}['"]`));
  }
  assert.match(writer, /event_type/);
  assert.match(writer, /duration_ms/);
  assert.match(writer, /WHERE runtime_events\.source IS NOT excluded\.source/);
});

test('chat progress writes runtime ledger through the owner queue', () => {
  const chat = read('chat.js');
  assert.match(chat, /runtimeLedgerEventTypes/);
  // The runtime ledger write is routed through lib/brain-service's writeBrain(),
  // which forwards to the isolated brain-owner-worker process (the owner write
  // queue). This replaced the earlier in-process brain.enqueueOwnerWrite('runtime_event:chat', ...)
  // call as part of the process-isolation refactor — chat.js no
  // longer touches brain.js's local write queue directly.
  assert.match(chat, /require\(['"]\.\/lib\/brain-service['"]\)/);
  assert.match(chat, /writeBrain\(['"]appendRuntimeEvent['"]/);
  assert.match(chat, /appendRuntimeEvent/);
  const start = chat.indexOf('const runtimeLedgerEventTypes');
  const end = chat.indexOf('let runtimeLedgerWarningLogged', start);
  assert.notEqual(start, -1);
  assert.ok(end > start);
  assert.doesNotMatch(chat.slice(start, end), /conversation_frame/);
});

test('event-loop warnings write runtime ledger through the owner queue', () => {
  const agent = read('agent.js');
  const start = agent.indexOf('function persistEventLoopWarning');
  const end = agent.indexOf('function bootstrapSkills', start);
  assert.notEqual(start, -1);
  assert.ok(end > start);
  const fn = agent.slice(start, end);
  assert.match(fn, /runtimeEventLedgerEnabled/);
  assert.match(fn, /runtime_event:event_loop/);
  assert.match(fn, /appendRuntimeEvent/);
  assert.match(fn, /enqueueOwnerWrite/);
  assert.match(fn, /event_loop_blocked/);
});
