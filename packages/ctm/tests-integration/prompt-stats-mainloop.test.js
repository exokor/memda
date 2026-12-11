'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const api = require('../api-prompts');

function responseCapture() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
    end(value = '') { this.body = Buffer.from(String(value)); },
  };
}

async function request(pathname) {
  const res = responseCapture();
  await api.handlePromptApi({ method: 'GET' }, res, new URL(`http://localhost${pathname}`));
  return res;
}

test('prompt request-path stats forward off-thread results without opening the main DB', async () => {
  const originalGetDb = db.getDb;
  let syncCalls = 0;
  db.getDb = () => { syncCalls += 1; throw new Error('main DB access forbidden'); };
  api.setPromptStatsOffThread(async (kind) => {
    if (kind === 'domain') return { domains: { engineering: 2 }, recentPrompts: [], staleCount: 0 };
    if (kind === 'harvest') return { lastScanAt: null, filesScanned: 3, promptsHarvested: 2, promptCount: 2, patternCount: 1, executionCount: 3 };
    return null;
  });
  try {
    const domain = await request('/api/prompts/domain-stats');
    const harvest = await request('/api/harvest/stats');
    assert.equal(domain.status, 200);
    assert.deepEqual(JSON.parse(domain.body), { domains: { engineering: 2 }, recentPrompts: [], staleCount: 0 });
    assert.equal(harvest.status, 200);
    assert.equal(JSON.parse(harvest.body).executionCount, 3);
    assert.equal(syncCalls, 0);
  } finally {
    api.setPromptStatsOffThread(null);
    db.getDb = originalGetDb;
  }
});

test('prompt request-path stats defer when their off-thread reader is unavailable', async () => {
  api.setPromptStatsOffThread(async () => null);
  try {
    for (const pathname of ['/api/prompts/domain-stats', '/api/harvest/stats']) {
      const res = await request(pathname);
      assert.equal(res.status, 503, pathname);
      assert.equal(res.headers['Retry-After'], '1', pathname);
      assert.deepEqual(JSON.parse(res.body), { deferred: true, retry: true }, pathname);
    }
  } finally {
    api.setPromptStatsOffThread(null);
  }
});

test('transcript ingest forwards a bounded file request to the owner without statSync or a main DB handle', async () => {
  const originalStatSync = require('node:fs').statSync;
  let syncStats = 0;
  let payload = null;
  require('node:fs').statSync = () => { syncStats += 1; throw new Error('main-thread stat forbidden'); };
  api.setTranscriptIngestRunner(async (op, nextPayload) => {
    payload = { op, ...nextPayload };
    return { inserted: 2, bytesRead: 128, offset: 128, sessionRowsInserted: 2 };
  });
  try {
    const result = await api._ingestTranscriptStoreForParsedFile('/tmp/session.jsonl', {
      sessionId: 'session-1',
      agent: 'claude',
      fileSize: 128,
      modifiedAt: '2026-07-15T00:00:00.000Z',
    });
    assert.equal(result.inserted, 2);
    assert.equal(syncStats, 0);
    assert.deepEqual(payload, {
      op: 'catchUpTranscriptFiles',
      sessionId: 'session-1',
      filePaths: ['/tmp/session.jsonl'],
      providerByAgentId: { 'session-1': 'claude' },
      maxFilesPerRun: 1,
      maxBytesPerFile: 128,
      ingestBudgetMs: undefined,
    });
  } finally {
    api.setTranscriptIngestRunner(null);
    require('node:fs').statSync = originalStatSync;
  }
});

test('production server wires prompt stats and manual import to worker-owned runners', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /setPromptStatsOffThread\(_getPromptStatsOffThread\)/);
  assert.match(source, /setManualConversationImportRunner\(\(\) => \{/);
  assert.match(source, /requestConversationImport\('manual-api'\)/);
  assert.doesNotMatch(source, /runConversationImportOnDbOwner\(\{ cooperative: true \}\)/);
});
