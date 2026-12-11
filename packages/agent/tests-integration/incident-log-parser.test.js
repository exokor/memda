'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseIncidentLogs, reconcileIncidentSummary } = require('../lib/incident-log-parser');

test('incident parser selects one generation and reconciles exact health counters', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-incident-parser-'));
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ generation: 'g1', role: 'primary', db_identity: 'db1', id: 'g1:1', delay_ms: 220, classification: 'main_cpu' }),
    JSON.stringify({ generation: 'g2', role: 'primary', db_identity: 'db1', id: 'g2:1', delay_ms: 900, classification: 'unknown' }),
    JSON.stringify({ generation: 'g1', role: 'primary', db_identity: 'db1', id: 'g1:2', delay_ms: 510, classification: 'main_gc' }),
  ].join('\n'));
  try {
    const summary = await parseIncidentLogs(file, { generation: 'g1', role: 'primary', dbIdentity: 'db1' });
    assert.equal(summary.records, 2);
    assert.equal(summary.max_delay_ms, 510);
    assert.deepEqual(summary.by_classification, { main_cpu: 1, main_gc: 1 });
    assert.deepEqual(reconcileIncidentSummary(summary, {
      event_loop: { incidents: { generation: 'g1', total: 2, recorded: 2, incidents: [{ id: 'g1:1' }, { id: 'g1:2' }] } },
    }), {
      generation: 'g1', parsed: 2, health_total: 2, exact: true, missing_incident_ids: [],
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
