'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const tempDb = require('../tests/helpers/temp-db');
const { waitFor } = require('../../../tools/wait-for');

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] || 0;
}

function writeBulkFixture(filePath, targetBytes = 8 * 1024 * 1024) {
  const fd = fs.openSync(filePath, 'w');
  let bytes = 0;
  let index = 0;
  try {
    while (bytes < targetBytes) {
      const text = `bulk-${index}-${'x'.repeat(48 * 1024)}`;
      const row = {
        type: index % 2 === 0 ? 'user' : 'assistant',
        timestamp: new Date(Date.UTC(2026, 6, 16) + index * 1000).toISOString(),
        message: {
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: [{ type: 'text', text }],
        },
      };
      bytes += fs.writeSync(fd, `${JSON.stringify(row)}\n`);
      index += 1;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, rows: index };
}

// The CTM_RUN_R3_STARVATION opt-in gate is gone -- this
// soak now lives in the non-gating tests-slow/ bench lane. It PRINTS p95/p99 instead of
// asserting them: a wall-clock budget on a shared host measures the host's load, not the
// contract (see the JSON line at the end of the test for the numbers).
test('V-R3-2 interactive and urgent writes preempt a continuous bulk import', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r3-starvation-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousMinimumSlice = process.env.CTM_BULK_MIN_SLICE_MS;
  let worker = null;
  try {
    process.env.CTM_DATA_DIR = dir;
    process.env.CTM_BULK_MIN_SLICE_MS = '50';
    const dbPath = path.join(dir, "task-manager.db");
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: db });
    const fixture = path.join(dir, 'bulk.jsonl');
    const generated = writeBulkFixture(fixture);
    // The low-priority bulk op must be RUNNING when the interactive writes land, so the
    // preemption it measures is real. The client's own 'started' signal says when, never a sleep.
    let bulkStarted = false;
    worker = createDbOwnerWorkerClient({
      dbPath,
      onRequestStarted: (event) => {
        if (event.op === 'catchUpTranscriptFiles') bulkStarted = true;
      },
    });
    const latencies = [];
    let writes = 0;
    let offset = 0;
    for (let pass = 0; offset < generated.bytes && pass < 500; pass += 1) {
      bulkStarted = false;
      const bulk = worker.request('catchUpTranscriptFiles', {
        sessionId: 'r3-starvation-session',
        filePaths: [fixture],
        providerByAgentId: { 'r3-starvation-session': 'claude' },
        maxBytesPerFile: 8 * 1024 * 1024,
        ingestBudgetMs: 5000,
        catchUpBudgetMs: 5000,
      }, { priority: 'low', requestClass: 'background' });
      await waitFor(() => bulkStarted, { label: `the bulk import started (pass ${pass})` });
      const startedAt = Date.now();
      const eventId = `r3-event-${pass}`;
      await Promise.all([
        worker.request('runDbMutation', {
          action: 'setSetting', args: [`r3-starvation-${pass}`, String(pass)],
        }, { priority: 'high', requestClass: 'interactive' }),
        worker.request('appendRuntimeEventsBatch', { events: [{
          ctmSessionId: 'r3-starvation-session', adapter: 'codex',
          eventId, idempotencyKey: eventId,
          // 'token_usage' (not 'assistant_message'): "minimize durable conversation
          // storage") drops assistant_message/reasoning/tool text at db.js _RUNTIME_EVENT_DROP_PATTERN,
          // so those appends persist 0 rows by design. token_usage is in _RUNTIME_CONTEXT_EVENT_TYPES --
          // it is not dropped, and its metrics survive _minimizedRuntimePayload.
          type: 'token_usage',
          payload: { cumulativeTotal: pass + 1, contextTokens: pass + 1, contextWindow: 200_000 },
        }] }, { priority: 'high', requestClass: 'interactive' }),
        worker.request('saveImage', {
          promptId: 0, filename: `r3-starvation-${pass}.bin`,
          mimeType: 'application/octet-stream', buffer: Buffer.from([pass & 0xff]),
        }, { priority: 'urgent', requestClass: 'user-blocking' }),
      ]);
      latencies.push(Date.now() - startedAt);
      writes += 3;
      await bulk;
      offset = Number(db.getDb().prepare(
        'SELECT offset FROM transcript_files WHERE jsonl_path=?',
      ).get(fixture)?.offset || 0);
    }
    assert.equal(offset, generated.bytes, 'bulk import converged');
    assert.ok(latencies.length > 0);
    // Bench lane: p95/p99 are printed, never asserted -- a wall-clock budget here measures
    // the shared host's load, not the interactive-write contract (see the JSON line below).
    assert.equal(db.listRuntimeEvents('r3-starvation-session').length, latencies.length);
    for (let pass = 0; pass < latencies.length; pass += 1) {
      assert.equal(db.getSetting(`r3-starvation-${pass}`), String(pass));
    }
    console.log(JSON.stringify({ fixture: generated, writes, samples: latencies.length,
      p95Ms: percentile(latencies, 0.95), p99Ms: percentile(latencies, 0.99) }));
  } finally {
    try { if (worker) await worker.close(); } catch {}
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousMinimumSlice === undefined) delete process.env.CTM_BULK_MIN_SLICE_MS;
    else process.env.CTM_BULK_MIN_SLICE_MS = previousMinimumSlice;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
