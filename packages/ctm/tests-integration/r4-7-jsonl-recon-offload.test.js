'use strict';

// `jsonl-reconciliation`: the full agent_sessions table load and the per-new-file parse, on main.
// The 10-min safety-net scan SELECTed EVERY agent_sessions row synchronously on main
// (loadAgentSessionsMap, a blocking full-table read) and ran session-utils parseSessionFile inline
// per new file. Fix: the map load moves to read-pool op `loadAgentSessionsCompact`; new-file
// parses batch through `parseSessionMetaBatch`; pool failure → skip tick / defer new files.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { registerSessionJobs } = require('../lib/session-jobs');
const { Scheduler } = require('../lib/scheduler');
const { parseSessionFile } = require('../session-utils');

function writeClaudeJsonl(dir, sessionId, text) {
  const p = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(p, [
    JSON.stringify({ sessionId, type: 'user', message: { role: 'user', content: text }, cwd: '/tmp/r4-7', timestamp: '2026-07-01T00:00:00Z' }),
    JSON.stringify({ sessionId, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'sure' }] }, timestamp: '2026-07-01T00:00:01Z' }),
  ].join('\n') + '\n');
  return p;
}

test('worker op parseSessionMetaBatch is parity-identical to in-process parseSessionFile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-7a-'));
  const sid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const p = writeClaudeJsonl(dir, sid, 'parse me please');
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const res = await pool.request('parseSessionMetaBatch', {
      items: [{ filePath: p, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' }],
    });
    const expected = parseSessionFile(p, '/tmp/r4-7', '-tmp-r4-7');
    assert.equal(res.results.length, 1);
    assert.deepEqual(res.results[0].parsed, expected, 'same parser, same result — parity by construction');
    // A bad file yields a per-item error, not a batch failure.
    const bad = await pool.request('parseSessionMetaBatch', {
      items: [{ filePath: path.join(dir, 'missing.jsonl'), projectPath: '', projectEntry: '' }],
    });
    assert.ok(bad.results[0].error, 'missing file reported per-item');
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker op loadAgentSessionsCompact returns the compact rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-7b-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, file_size INTEGER,
    modified_at TEXT, compact_bak_size INTEGER, extra_col TEXT
  );`);
  db.prepare('INSERT INTO agent_sessions VALUES (?,?,?,?,?,?)').run('agent-1', 'ctm-1', 123, '2026-07-01T00:00:00Z', 0, 'ignored');
  db.close();
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10000 });
  try {
    await pool.start();
    const res = await pool.request('loadAgentSessionsCompact', { dbPath });
    assert.deepEqual(res.rows, [{
      agent_session_id: 'agent-1', ctm_session_id: 'ctm-1', file_size: 123,
      modified_at: '2026-07-01T00:00:00Z', compact_bak_size: 0,
    }]);
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeReconHarness({ files, mapRows, parseBatchImpl, mapImpl, statImpl, legacyStatImpl, inlineParseImpl, overrides = {} }) {
  const scheduler = new Scheduler();
  const ownerOps = [];
  const mainPrepared = [];
  const dbModule = {
    getDb: () => ({
      prepare: (sql) => {
        mainPrepared.push(sql);
        return { all: () => [], get: () => null, run: () => {} };
      },
    }),
  };
  dbModule.getDomainDb = () => dbModule.getDb();
  const parseBatchCalls = [];
  const statCalls = [];
  registerSessionJobs(scheduler, {
    dbModule,
    parseSessionFile: inlineParseImpl || parseSessionFile,
    getAllSessionFilesAsync: async () => files,
    encodeProjectEntry: () => '',
    decodeProjectEntry: () => '',
    sessions: new Map(),
    broadcastSessionList: () => {},
    runAutoTitleGeneration: async () => {},
    healStartupTaskSessionIds: () => {},
    sessionIntegrity: { runIntegrityCheck: () => ({}) },
    getAllSessionFiles: () => [],
    telemetry: { track: () => {} },
    syncCodingSessionModels: () => {},
    statFilesOffThread: legacyStatImpl || (async () => new Map()),
    statTranscriptsOffThread: async (paths) => {
      statCalls.push(paths.slice());
      if (statImpl !== undefined) return typeof statImpl === 'function' ? statImpl(paths) : statImpl;
      const stats = new Map();
      for (const p of paths) {
        try {
          const stat = await fs.promises.stat(p);
          stats.set(p, { path: p, exists: stat.isFile(), state: stat.isFile() ? 'plain' : 'missing',
            size: stat.isFile() ? stat.size : 0, mtimeMs: stat.isFile() ? stat.mtimeMs : 0,
            birthtimeMs: stat.isFile() ? stat.birthtimeMs : 0 });
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
          stats.set(p, logicalStat(p, 0, 'missing'));
        }
      }
      return stats;
    },
    loadAgentSessionsCompactOffThread: mapImpl || (async () => mapRows),
    parseSessionMetaBatchOffThread: async (items, profile) => {
      parseBatchCalls.push(items.map((i) => i.filePath));
      if (parseBatchImpl) return parseBatchImpl(items, profile);
      return items.map((it) => ({ filePath: it.filePath, parsed: parseSessionFile(it.filePath, it.projectPath, it.projectEntry) }));
    },
    // record the dispatch options too (the caller must use the LOW lane) and return the
    // completed-batch shape -- the caller now redrives while `done === false`.
    runDbOwnerOp: async (op, payload, options) => { ownerOps.push([op, payload, options]); return { done: true, remaining: {} }; },
    isRestoreInProgress: () => false,
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000,
    ...overrides,
  });
  return { job: scheduler._jobs.get('jsonl-reconciliation'), ownerOps, mainPrepared, parseBatchCalls, statCalls };
}

function logicalStat(p, size, state = 'plain', mtimeMs = 1234.6) {
  return { path: p, exists: state !== 'missing' && state !== 'error', state, size, mtimeMs, birthtimeMs: 1 };
}

function requestedStats(paths, known = new Map()) {
  return new Map(paths.map((p) => [p, known.get(p) || logicalStat(p, 0, 'missing', 0)]));
}

test('the run loads the map via the op (no main SQL) and batches new-file parses into ONE op call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-7c-'));
  const knownId = 'aaaaaaaa-2222-4222-8222-222222222222';
  const newId1 = 'bbbbbbbb-2222-4222-8222-222222222223';
  const newId2 = 'cccccccc-2222-4222-8222-222222222224';
  const knownPath = writeClaudeJsonl(dir, knownId, 'existing session');
  const newPath1 = writeClaudeJsonl(dir, newId1, 'brand new session one');
  const newPath2 = writeClaudeJsonl(dir, newId2, 'brand new session two');
  const knownStat = fs.statSync(knownPath);
  const files = [
    { filePath: knownPath, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
    { filePath: newPath1, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
    { filePath: newPath2, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
  ];
  // Existing row with STALE metadata → metadata-update path (no parse).
  const mapRows = [{
    agent_session_id: knownId, ctm_session_id: 'ctm-x',
    file_size: knownStat.size - 1, modified_at: '2020-01-01T00:00:00Z', compact_bak_size: 0,
  }];
  const { job, ownerOps, mainPrepared, parseBatchCalls } = makeReconHarness({ files, mapRows });

  const result = await job.descriptor.run();
  assert.equal(result.totalFiles, 3);
  assert.equal(result.skipped, undefined);
  assert.equal(mainPrepared.filter((sql) => /FROM agent_sessions/i.test(sql)).length, 0,
    'no main-thread agent_sessions SELECT — the map comes from the read-pool op');
  assert.equal(parseBatchCalls.length, 1, 'both new files parse in ONE batched op call');
  assert.deepEqual(parseBatchCalls[0].sort(), [newPath1, newPath2].sort());
  // Metadata refresh for the known session flushed through the owner op.
  const metadataBatches = ownerOps.filter(([op, p]) => op === 'persistJsonlReconciliationBatch' && Array.isArray(p.metadataUpdates));
  assert.ok(metadataBatches.some(([, p]) => p.metadataUpdates.some((u) => u.sessionId === knownId)),
    'stale existing row gets a metadata update');
  // Both new sessions upserted with parsed titles.
  const upsertBatches = ownerOps.filter(([op, p]) => op === 'persistJsonlReconciliationBatch' && Array.isArray(p.upserts));
  const upserts = upsertBatches.flatMap(([, p]) => p.upserts);
  const ids = upserts.map((u) => u.data.agentSessionId).sort();
  assert.deepEqual(ids, [newId1, newId2].sort(), 'both new files inserted');
  assert.ok(upserts.every((u) => u.data.firstMessage.startsWith('brand new session')), 'parsed metadata flows into the upsert');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('count truth reconciles an existing session even when file metadata is unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-count-truth-schedule-'));
  const knownId = 'aaaaaaaa-5555-4555-8555-555555555555';
  const knownPath = writeClaudeJsonl(dir, knownId, 'existing session');
  const stat = fs.statSync(knownPath);
  const { job, ownerOps, parseBatchCalls } = makeReconHarness({
    files: [{ filePath: knownPath, projectPath: '/tmp/count-truth', projectEntry: '-tmp-count-truth' }],
    mapRows: [{
      agent_session_id: knownId,
      ctm_session_id: 'ctm-count-truth',
      file_size: stat.size,
      modified_at: stat.mtime.toISOString(),
      compact_bak_size: 0,
    }],
  });

  const result = await job.descriptor.run();
  const metadataUpdates = ownerOps
    .filter(([op, payload]) => op === 'persistJsonlReconciliationBatch' && Array.isArray(payload.metadataUpdates))
    .flatMap(([, payload]) => payload.metadataUpdates);
  assert.equal(result.upserted, 0, 'unchanged metadata is not reported as an upsert');
  assert.equal(parseBatchCalls.length, 0, 'existing file is not reparsed');
  assert.deepEqual(metadataUpdates, [{
    sessionId: knownId,
    ctmSessionId: 'ctm-count-truth',
    fileSize: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    updateFileMetadata: false,
    reconcileCountFromRows: true,
  }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('map-op failure skips the whole tick with zero main SQL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-7d-'));
  const p = writeClaudeJsonl(dir, 'dddddddd-3333-4333-8333-333333333333', 'hi');
  const { job, ownerOps, mainPrepared, parseBatchCalls } = makeReconHarness({
    files: [{ filePath: p, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' }],
    mapImpl: async () => null, // pool failure signal
  });
  const result = await job.descriptor.run();
  assert.equal(result.skipped, 'agent_sessions_offthread_unavailable');
  assert.equal(result.upserted, 0);
  assert.equal(mainPrepared.filter((sql) => /FROM agent_sessions/i.test(sql)).length, 0, 'no on-main fallback SELECT');
  assert.equal(parseBatchCalls.length, 0, 'nothing parsed on a skipped tick');
  assert.equal(ownerOps.length, 0, 'no writes on a skipped tick');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parse-batch failure defers new files but still flushes metadata updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r4-7e-'));
  const knownId = 'eeeeeeee-4444-4444-8444-444444444444';
  const newId = 'ffffffff-4444-4444-8444-444444444445';
  const knownPath = writeClaudeJsonl(dir, knownId, 'existing');
  const newPath = writeClaudeJsonl(dir, newId, 'new');
  const knownStat = fs.statSync(knownPath);
  const { job, ownerOps } = makeReconHarness({
    files: [
      { filePath: knownPath, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
      { filePath: newPath, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
    ],
    mapRows: [{
      agent_session_id: knownId, ctm_session_id: 'ctm-y',
      file_size: knownStat.size - 1, modified_at: '2020-01-01T00:00:00Z', compact_bak_size: 0,
    }],
    parseBatchImpl: () => null, // parse pool failure
  });
  const result = await job.descriptor.run();
  assert.equal(result.skipped, undefined, 'metadata half of the run still completes');
  const upserts = ownerOps
    .filter(([op, p]) => op === 'persistJsonlReconciliationBatch' && Array.isArray(p.upserts))
    .flatMap(([, p]) => p.upserts);
  assert.equal(upserts.length, 0, 'new files deferred — never parsed on main as a fallback');
  const metadataUpdates = ownerOps
    .filter(([op, p]) => op === 'persistJsonlReconciliationBatch' && Array.isArray(p.metadataUpdates))
    .flatMap(([, p]) => p.metadataUpdates);
  assert.ok(metadataUpdates.some((u) => u.sessionId === knownId), 'existing-session metadata still refreshed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reconciliation disabled or absent map dependency never selects or parses inline', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-map-required-'));
  const p = writeClaudeJsonl(dir, 'required-map', 'new conversation');
  const files = [{ filePath: p, projectPath: dir, projectEntry: '-fixture' }];
  try {
    for (const mode of ['disabled', 'missing']) {
      await t.test(mode, async () => {
        const previous = process.env.CTM_JSONL_RECON_OFFLOAD;
        if (mode === 'disabled') process.env.CTM_JSONL_RECON_OFFLOAD = '0';
        let inlineCalls = 0;
        try {
          const h = makeReconHarness({ files, mapRows: [],
            inlineParseImpl: () => { inlineCalls += 1; return {}; },
            overrides: mode === 'missing' ? { loadAgentSessionsCompactOffThread: undefined } : {} });
          const result = await h.job.descriptor.run();
          assert.equal(result.skipped, 'agent_sessions_offthread_unavailable');
          assert.deepEqual(h.mainPrepared, []);
          assert.equal(inlineCalls, 0);
          assert.deepEqual(h.ownerOps, []);
        } finally {
          if (previous === undefined) delete process.env.CTM_JSONL_RECON_OFFLOAD;
          else process.env.CTM_JSONL_RECON_OFFLOAD = previous;
        }
      });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconciliation logical-stat RPC failure or absence skips before owner writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-stat-required-'));
  const p = writeClaudeJsonl(dir, 'stat-required', 'known conversation');
  try {
    for (const mode of ['null', 'throw', 'missing']) {
      await t.test(mode, async () => {
        const h = makeReconHarness({ files: [{ filePath: p, projectPath: dir, projectEntry: '-fixture' }],
          mapRows: [{ agent_session_id: 'stat-required', ctm_session_id: 'ctm', file_size: 1, modified_at: '', compact_bak_size: 0 }],
          statImpl: mode === 'throw' ? () => { throw new Error('pool unavailable'); } : null,
          overrides: mode === 'missing' ? { statTranscriptsOffThread: undefined } : {} });
        const result = await h.job.descriptor.run();
        assert.equal(result.skipped, 'transcript_stat_offthread_unavailable');
        assert.deepEqual(h.ownerOps, []);
        assert.deepEqual(h.parseBatchCalls, []);
        assert.deepEqual(h.mainPrepared, []);
      });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconciliation worker logical archives supply metadata and prevent false orphan cleanup', async (t) => {
  const live = '/fixture/archive-agent.jsonl';
  const bak = `${live}.bak`;
  const known = new Map([[live, logicalStat(live, 3000, 'archived')], [bak, logicalStat(bak, 1000, 'archived')]]);
  t.mock.method(fs.promises, 'stat', () => { assert.fail('job must not physically stat logical archives'); });
  const h = makeReconHarness({
    files: [{ filePath: bak, sessionId: 'archive-agent' }, { filePath: live, sessionId: 'archive-agent' }],
    mapRows: [{ agent_session_id: 'archive-agent', ctm_session_id: 'ctm-archive', file_size: 1, modified_at: '', compact_bak_size: 1000 }],
    statImpl: (paths) => requestedStats(paths, known),
  });
  await h.job.descriptor.run();
  assert.equal(h.statCalls.length, 1);
  assert.deepEqual(new Set(h.statCalls[0]), new Set([live, bak]));
  assert.equal(h.statCalls[0].length, 2, 'one deduplicated logical path request');
  const updates = h.ownerOps.flatMap(([, payload]) => payload.metadataUpdates || []);
  assert.equal(updates.at(-1).fileSize, 4000);
  assert.equal(updates.at(-1).modifiedAt, new Date(Math.round(1234.6)).toISOString());
  assert.ok(h.ownerOps.every(([, payload]) => !payload.orphanBakIds), 'archived live is present and cannot authorize orphan cleanup');
});

test('reconciliation unknown/error live or backup stats never authorize ghost cleanup or zero metadata', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-unknown-stats-'));
  const live = path.join(dir, 'orphan.jsonl');
  const bak = `${live}.bak`;
  fs.writeFileSync(bak, 'backup body');
  try {
    for (const mode of ['missing-live-row', 'error-live', 'error-bak', 'incomplete-bak']) {
      await t.test(mode, async () => {
        const h = makeReconHarness({ files: [{ filePath: bak, sessionId: 'orphan' }],
          mapRows: [{ agent_session_id: 'orphan', ctm_session_id: 'ctm', file_size: 1000, modified_at: '', compact_bak_size: 100 }],
          statImpl: (paths) => {
            const rows = requestedStats(paths, new Map([[bak, logicalStat(bak, 11)]]));
            if (mode === 'missing-live-row') rows.delete(live);
            if (mode === 'error-live') rows.set(live, logicalStat(live, 0, 'error', 0));
            if (mode === 'error-bak') rows.set(bak, logicalStat(bak, 0, 'error', 0));
            if (mode === 'incomplete-bak') rows.set(bak, { exists: true, size: 11 });
            return rows;
          } });
        await h.job.descriptor.run();
        assert.deepEqual(h.ownerOps, [], 'unknown evidence must leave metadata and ghost identity untouched');
      });
    }
    const h = makeReconHarness({ files: [{ filePath: bak, sessionId: 'orphan' }], mapRows: [],
      statImpl: (paths) => requestedStats(paths, new Map([[bak, logicalStat(bak, 11)]])),
      parseBatchImpl: () => [] });
    await h.job.descriptor.run();
    const ids = h.ownerOps.flatMap(([, payload]) => payload.orphanBakIds || []);
    assert.deepEqual(ids, ['orphan'], 'explicit known missing live preserves existing ghost repair');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconciliation virtual metadata prefers raw logical size and only falls back on explicit missing', async (t) => {
  const desktop = require('../lib/claude-desktop-sessions');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-virtual-'));
  const normalized = path.join(dir, 'desktop-cache');
  fs.writeFileSync(normalized, 'x'.repeat(100));
  const raw = desktop.virtualSessionPath(normalized, 'desktop-id');
  try {
    for (const state of ['plain', 'missing', 'error']) {
      await t.test(state, async () => {
        const known = new Map([[raw, logicalStat(raw, state === 'plain' ? 17 : 0, state)], [normalized, logicalStat(normalized, 99)]]);
        const h = makeReconHarness({ files: [{ filePath: raw, sessionId: 'desktop-id' }],
          mapRows: [{ agent_session_id: 'desktop-id', ctm_session_id: 'ctm-desktop', file_size: 1, modified_at: '', compact_bak_size: 0 }],
          statImpl: (paths) => requestedStats(paths, known) });
        await h.job.descriptor.run();
        assert.deepEqual(new Set(h.statCalls[0]), new Set([raw, normalized, `${normalized}.bak`]));
        const updates = h.ownerOps.flatMap(([, payload]) => payload.metadataUpdates || []);
        if (state === 'error') assert.deepEqual(updates, []);
        else assert.equal(updates[0].fileSize, state === 'plain' ? 17 : 99);
      });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconciliation successful backup seed stays offline after TTL expiry', async (t) => {
  const cursor = require('../lib/transcript-cursor');
  const source = require('../lib/transcript-source');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-cache-expiry-'));
  const p = path.join(dir, 'cache-agent.jsonl');
  fs.writeFileSync(p, 'x'.repeat(100));
  let clock = 100;
  t.mock.method(Date, 'now', () => clock);
  const originalSize = cursor.effectiveSourceSize;
  t.mock.method(cursor, 'effectiveSourceSize', (...args) => { clock += 10_000; return originalSize(...args); });
  t.mock.method(source, 'statTranscriptSync', () => { assert.fail('successful seed must not enable main synchronous fallback after expiry'); });
  try {
    const known = new Map([[p, logicalStat(p, 100)], [`${p}.bak`, logicalStat(`${p}.bak`, 50, 'archived')]]);
    const h = makeReconHarness({ files: [{ filePath: p, sessionId: 'cache-agent' }],
      mapRows: [{ agent_session_id: 'cache-agent', ctm_session_id: 'ctm-cache', file_size: 1, modified_at: '', compact_bak_size: 50 }],
      statImpl: (paths) => requestedStats(paths, known), legacyStatImpl: (paths) => requestedStats(paths, known) });
    await h.job.descriptor.run();
    const updates = h.ownerOps.flatMap(([, payload]) => payload.metadataUpdates || []);
    assert.equal(updates.length, 1, 'valid worker evidence must still persist metadata after the TTL advance');
    assert.equal(updates[0].fileSize, 150);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconciliation absent parser defers new files but preserves valid existing metadata', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-parser-required-'));
  const known = writeClaudeJsonl(dir, 'known', 'existing');
  const fresh = writeClaudeJsonl(dir, 'fresh', 'new');
  let inlineCalls = 0;
  try {
    const h = makeReconHarness({ files: [{ filePath: known }, { filePath: fresh }],
      mapRows: [{ agent_session_id: 'known', ctm_session_id: 'ctm', file_size: 1, modified_at: '', compact_bak_size: 0 }],
      inlineParseImpl: () => { inlineCalls += 1; return {}; }, overrides: { parseSessionMetaBatchOffThread: undefined } });
    await h.job.descriptor.run();
    assert.equal(inlineCalls, 0);
    assert.equal(h.parseBatchCalls.length, 0);
    assert.ok(h.ownerOps.some(([, payload]) => payload.metadataUpdates?.some((update) => update.sessionId === 'known')));
    assert.ok(h.ownerOps.every(([, payload]) => !payload.upserts?.length));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reconciliation legacy worker parse profile preserves standalone titles and provider child identities', async () => {
  const known = new Map([['/fixture/main.jsonl', logicalStat('/fixture/main.jsonl', 2000)], ['/fixture/child.jsonl', logicalStat('/fixture/child.jsonl', 3000)]]);
  const h = makeReconHarness({ files: [{ filePath: '/fixture/main.jsonl', projectPath: '/project', projectEntry: '-project' },
    { filePath: '/fixture/child.jsonl', projectPath: '/project', projectEntry: '-project' }], mapRows: [],
    statImpl: (paths) => requestedStats(paths, known), parseBatchImpl: (items, profile) => {
      assert.equal(profile, undefined, 'job retains default 16 KiB legacy metadata parser profile');
      return items.map((item) => ({ filePath: item.filePath, parsed: { sessionId: item.fileSessionId,
        agent: 'codex', project: '/project', cwd: '/project', firstMessage: 'first prompt', title: 'Existing title policy', userMsgCount: 1,
        fileSize: item.stat.size, modifiedAt: '2026-01-01T00:00:00Z',
        ...(item.filePath.includes('child') ? { threadSource: 'subagent', parentAgentSessionId: 'main' } : {}) } }));
    } });
  await h.job.descriptor.run();
  const upserts = h.ownerOps.flatMap(([, payload]) => payload.upserts || []);
  const children = h.ownerOps.flatMap(([, payload]) => payload.childIdentities || []);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].data.title, 'Existing title policy');
  assert.equal(upserts[0].data.firstMessage, 'first prompt');
  assert.equal(children.length, 1);
  assert.equal(children[0].data.parentAgentSessionId, 'main');
  assert.equal(children[0].data.firstMessage, 'first prompt');
});

// ------------------------------------------------------------------------------------------------
// The caller dispatches the recon batch on the LOW lane and redrives the op's `remaining` tail until `done`; a redrive that
// fails to shrink the tail is a bug, never a spin.
test('the caller dispatches recon on the LOW lane and redrives the op tail to done', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-caller-'));
  const id1 = 'wp4d-1111-4111-8111-111111111111';
  const id2 = 'wp4d-2222-4222-8222-222222222222';
  const p1 = writeClaudeJsonl(dir, id1, 'first');
  const p2 = writeClaudeJsonl(dir, id2, 'second');
  const s1 = fs.statSync(p1);
  const s2 = fs.statSync(p2);
  const calls = [];
  try {
    const h = makeReconHarness({
      files: [
        { filePath: p1, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
        { filePath: p2, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' },
      ],
      // Both rows carry STALE metadata → two metadata units in one batch.
      mapRows: [
        { agent_session_id: id1, ctm_session_id: 'ctm-wp4-1', file_size: s1.size - 1, modified_at: '2020-01-01T00:00:00Z', compact_bak_size: 0 },
        { agent_session_id: id2, ctm_session_id: 'ctm-wp4-2', file_size: s2.size - 1, modified_at: '2020-01-01T00:00:00Z', compact_bak_size: 0 },
      ],
      overrides: {
        // Mimic the sliced op: the first dispatch applies one unit and hands back the tail.
        runDbOwnerOp: async (op, payload, options) => {
          calls.push({ op, payload, options });
          if (Array.isArray(payload.metadataUpdates) && payload.metadataUpdates.length > 1) {
            return { ok: true, done: false, remaining: { metadataUpdates: payload.metadataUpdates.slice(1) } };
          }
          return { ok: true, done: true, remaining: {} };
        },
      },
    });
    const result = await h.job.descriptor.run();
    const reconCalls = calls.filter((c) => c.op === 'persistJsonlReconciliationBatch');
    assert.equal(reconCalls.length, 2, 'one dispatch plus one redrive of the returned tail');
    assert.ok(reconCalls.every((c) => c.options?.priority === 'low'),
      "every recon dispatch must be on the LOW lane -- a 'high' dispatch counts itself in the yield cell and self-yields");
    assert.equal(reconCalls[0].payload.metadataUpdates.length, 2);
    assert.equal(reconCalls[1].payload.metadataUpdates.length, 1, 'the redrive carries only the unprocessed tail');
    assert.equal(reconCalls[1].payload.metadataUpdates[0].sessionId, id2);
    assert.equal(result.totalFiles, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a redrive that makes zero progress fails loudly instead of spinning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-noprogress-'));
  const id = 'wp4d-3333-4333-8333-333333333333';
  const p = writeClaudeJsonl(dir, id, 'stale');
  const stat = fs.statSync(p);
  try {
    const h = makeReconHarness({
      files: [{ filePath: p, projectPath: '/tmp/r4-7', projectEntry: '-tmp-r4-7' }],
      mapRows: [{ agent_session_id: id, ctm_session_id: 'ctm-wp4-3', file_size: stat.size - 1, modified_at: '2020-01-01T00:00:00Z', compact_bak_size: 0 }],
      overrides: {
        // A stuck op: `done:false` but the same tail comes back unchanged.
        runDbOwnerOp: async (op, payload) => ({ ok: true, done: false, remaining: payload }),
      },
    });
    await assert.rejects(
      () => h.job.descriptor.run(),
      /made no progress redriving remaining items/,
      'a redrive that does not shrink the tail must throw, never loop',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the orphan-bak redrive sums per-slice repairs and stays on the LOW lane', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-orphan-'));
  const bak1 = path.join(dir, 'o1.jsonl.bak');
  const bak2 = path.join(dir, 'o2.jsonl.bak');
  fs.writeFileSync(bak1, 'backup one');
  fs.writeFileSync(bak2, 'backup two');
  const known = new Map([[bak1, logicalStat(bak1, 11)], [bak2, logicalStat(bak2, 11)]]);
  const calls = [];
  try {
    const h = makeReconHarness({
      files: [{ filePath: bak1, sessionId: 'o1' }, { filePath: bak2, sessionId: 'o2' }],
      mapRows: [],
      parseBatchImpl: () => [],
      statImpl: (paths) => requestedStats(paths, known),
      overrides: {
        runDbOwnerOp: async (op, payload, options) => {
          calls.push({ op, payload, options });
          if (Array.isArray(payload.orphanBakIds) && payload.orphanBakIds.length > 1) {
            return { ok: true, done: false, remaining: { orphanBakIds: payload.orphanBakIds.slice(1) }, repairedOrphans: 1 };
          }
          return { ok: true, done: true, remaining: {}, repairedOrphans: Array.isArray(payload.orphanBakIds) ? 1 : 0 };
        },
      },
    });
    const result = await h.job.descriptor.run();
    assert.equal(result.orphanBakGhostRowsRepaired, 2, 'per-slice repairs are summed across the redrive');
    assert.ok(calls.every((c) => c.options?.priority === 'low'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The op-side regression lives in tests-integration/session-count-truth.test.js: `flushUpserts`
// (lib/session-jobs.js:377-390) sends
// `{ upserts, childIdentities }` and splices BOTH queues out as soon as `drainReconBatch` resolves.
// That splice is only safe because the redrive hands the op every unprocessed item across ALL lists;
// this pins that the caller really does dispatch the later list after a yield in `upserts` (a caller
// that redrove only the yielding list would drop them while still splicing them out).
test('a yield in `upserts` still redrives the later child identities (caller boundary)', async () => {
  const known = new Map([
    ['/fixture/main.jsonl', logicalStat('/fixture/main.jsonl', 2000)],
    ['/fixture/child.jsonl', logicalStat('/fixture/child.jsonl', 3000)],
    ['/fixture/third.jsonl', logicalStat('/fixture/third.jsonl', 4000)],
  ]);
  const calls = [];
  let sliced = false;
  const h = makeReconHarness({
    files: [
      { filePath: '/fixture/main.jsonl', projectPath: '/project', projectEntry: '-project' },
      { filePath: '/fixture/child.jsonl', projectPath: '/project', projectEntry: '-project' },
      { filePath: '/fixture/third.jsonl', projectPath: '/project', projectEntry: '-project' },
    ],
    mapRows: [],
    statImpl: (paths) => requestedStats(paths, known),
    parseBatchImpl: (items) => items.map((item) => ({ filePath: item.filePath, parsed: {
      sessionId: item.fileSessionId, agent: 'codex', project: '/project', cwd: '/project',
      firstMessage: 'first prompt', title: 'Caller redrive policy', userMsgCount: 1,
      fileSize: item.stat.size, modifiedAt: '2026-01-01T00:00:00Z',
      ...(item.filePath.includes('child') ? { threadSource: 'subagent', parentAgentSessionId: 'main' } : {}) } })),
    overrides: {
      // Mimic the sliced op on the mixed payload: apply ONE upsert, hand back the rest of `upserts`
      // AND every child identity (the later list survives the yield).
      runDbOwnerOp: async (op, payload, options) => {
        calls.push({ op, payload, options });
        const upserts = payload.upserts || [];
        const children = payload.childIdentities || [];
        if (!sliced && (upserts.length || children.length)) {
          sliced = true;
          return { ok: true, done: false, remaining: { upserts: upserts.slice(1), childIdentities: children } };
        }
        return { ok: true, done: true, remaining: {} };
      },
    },
  });
  const result = await h.job.descriptor.run();
  const reconCalls = calls.filter((c) => c.op === 'persistJsonlReconciliationBatch');
  assert.ok(reconCalls.length >= 2, 'a yielded dispatch must be redriven');
  assert.ok(reconCalls.every((c) => c.options?.priority === 'low'));
  // Two standalone sessions (main, third) upsert; the 'child' path is a provider child identity, not
  // an upsert (lib/session-jobs.js:440-471 returns before the upsert push), so the batch is 2 + 1.
  assert.equal(reconCalls[0].payload.upserts.length, 2, 'the first dispatch carries the whole upsert batch');
  assert.equal(reconCalls[0].payload.childIdentities.length, 1);
  const redrive = reconCalls[1].payload;
  assert.equal(redrive.upserts.length, 1, 'the redrive carries the unapplied upserts');
  assert.equal(redrive.childIdentities.length, 1,
    'the later list is redriven too -- the caller must not splice out a child it never dispatched');
  assert.equal(result.totalFiles, 3);
});
