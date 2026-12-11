'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWriteAuditLog } = require('../db/write-audit');

test('write audit persists only fixed aggregate fields', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-audit-v2-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const audit = createWriteAuditLog({ dataDir });
  audit.logWrite('source ingest TOOL_OP_CANARY', 'memories TOOL_TABLE_CANARY', {
    id: 'PRIVATE_ID_CANARY',
    content: 'CONTENT_CANARY',
    meta: { tool: 'NESTED_TOOL_CANARY' },
    payload_json: 'PAYLOAD_CANARY',
    inserted: 3,
    durationMs: 7,
    status: 'success',
  });
  await audit.close();
  const raw = fs.readFileSync(path.join(dataDir, 'brain-wal.jsonl'), 'utf8');
  const row = JSON.parse(raw);
  assert.deepEqual(Object.keys(row).sort(), ['duration_ms', 'op', 'result', 'rows', 'table', 'ts']);
  assert.equal(row.rows, 3);
  assert.equal(row.duration_ms, 7);
  assert.equal(/PRIVATE_ID_CANARY|CONTENT_CANARY|NESTED_TOOL_CANARY|PAYLOAD_CANARY/.test(raw), false);
  assert.equal(/TOOL_OP_CANARY|TOOL_TABLE_CANARY/.test(raw), false);
});
