'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createReadPoolClient } = require('../lib/read-pool-client');

test('Memda permission and runtime diagnostics projections execute in the read service', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-read-projection-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, [
    { type: 'user', content: 'copy assets', timestamp: '2026-04-29T01:00:00.000Z' },
    {
      type: 'memda_part',
      partType: 'permission_request',
      timestamp: '2026-04-29T01:00:02.000Z',
      data: { permId: 'perm_tail', toolCallId: 'toolu_1', tool: 'run_shell', command: 'cp a b' },
    },
    {
      type: 'memda_part',
      partType: 'runtime_event',
      timestamp: '2026-04-29T01:00:03.000Z',
      data: { type: 'tool_started', eventId: 'evt-1', data: { tool: 'run_shell' } },
    },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');

  // A real-worker happy path: requestTimeoutMs 0 means "no client deadline" (the pool waits without
  // a timer; the test's hang guard bounds a genuine stall).
  const pool = createReadPoolClient({ size: 2, requestTimeoutMs: 0 });
  try {
    await pool.start();
    const permissions = await pool.request('readMemdaPendingPermissions', {
      items: [{ sessionId: 's-1', paths: [filePath] }],
    });
    assert.equal(permissions.rows[0].sessionId, 's-1');
    assert.equal(permissions.rows[0].pending.permId, 'perm_tail');

    const runtime = await pool.request('extractMemdaRuntimeDiagnostics', { path: filePath, limit: 10 });
    assert.equal(runtime.found, true);
    assert.equal(runtime.diagnostics.eventCount, 1);
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
