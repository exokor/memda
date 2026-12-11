'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

test('runtime telemetry drops trajectory events and minimizes aggregate payloads', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-min-v2-'));
  t.after(() => {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, "task-manager.db");
  tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });

  assert.equal(db.appendRuntimeEvent({
    eventId: 'tool-id-TOOL_ID_CANARY', idempotencyKey: 'tool-idem-TOOL_IDEM_CANARY',
    ctmSessionId: 'runtime-min-session', type: 'canonical_ui_event',
    payload: { event: { type: 'tool_call', name: 'TOOL_NAME_CANARY', input: 'TOOL_INPUT_CANARY' } },
  }), null);
  assert.equal(db.appendRuntimeEvent({
    eventId: 'reasoning-id', idempotencyKey: 'reasoning-idem', ctmSessionId: 'runtime-min-session',
    type: 'reasoning_summary', payload: { text: 'REASONING_CANARY' },
  }), null);

  const aggregate = {
    eventId: 'raw-context-event-id', idempotencyKey: 'raw-context-idempotency',
    ctmSessionId: 'runtime-min-session', turnId: 'turn-1', adapter: 'codex',
    type: 'context_token_usage',
    payload: {
      total: 123, ctx: 45, contextWindow: 1000, provider: 'openai', model: 'gpt-test', exact: true,
      breakdown: { prompt: 'BREAKDOWN_CANARY' }, diagnostics: { tool: 'DIAGNOSTIC_CANARY' },
    },
    createdAtMs: 1000,
  };
  const first = db.appendRuntimeEvent(aggregate);
  const telemetry = db.dbFor('ctm_runtime_events');
  const before = telemetry.prepare('SELECT total_changes() AS n').get().n;
  db.appendRuntimeEvent(aggregate);
  const after = telemetry.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(after, before, 'unchanged aggregate replay performs zero writes');
  assert.match(first.eventId, /^event-v2:[a-f0-9]{32}$/);
  assert.match(first.idempotencyKey, /^idem-v2:[a-f0-9]{32}$/);
  assert.deepEqual(first.payload, {
    cumulativeTotal: 123, contextTokens: 45, contextWindow: 1000,
    exact: true, model: 'gpt-test', provider: 'openai',
  });
  const columns = telemetry.prepare('PRAGMA table_info(ctm_runtime_events)').all().map((row) => row.name);
  assert.equal(columns.includes('payload_json'), false);

  const raw = JSON.stringify(telemetry.prepare('SELECT * FROM ctm_runtime_events').all());
  assert.equal(/TOOL_|REASONING_CANARY|BREAKDOWN_CANARY|DIAGNOSTIC_CANARY|raw-context/.test(raw), false);

  telemetry.prepare('ALTER TABLE ctm_runtime_events ADD COLUMN payload_json TEXT').run();
  telemetry.prepare("UPDATE ctm_runtime_events SET payload_json='LEGACY_RUNTIME_PAYLOAD_CANARY'").run();
  db.closeDb();
  db.initDb(dbPath);
  const reopened = db.dbFor('ctm_runtime_events');
  const reopenedColumns = reopened.prepare('PRAGMA table_info(ctm_runtime_events)').all()
    .map((row) => row.name);
  assert.equal(reopenedColumns.includes('payload_json'), true,
    'ordinary boot must not bypass the gated destructive migration');
  assert.equal(/LEGACY_RUNTIME_PAYLOAD_CANARY/.test(JSON.stringify(
    reopened.prepare('SELECT * FROM ctm_runtime_events').all(),
  )), true);
});
