'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const Database = require('better-sqlite3');

const {
  classifyMemories,
  run,
} = require('../scripts/reconcile-phantom-brain');
const { MAX_SERIALIZED_ENTRY_BYTES, replayJournalRetryMarkers } = require('../coding/session-journal');

// Minimal literal copy of the `memories` table DDL from packages/agent/brain/schema.js
// (CREATE TABLE IF NOT EXISTS memories ...). This test never opens the real
// brain and never goes through brain.js — the phantom is a bare sqlite file.
const MEMORIES_DDL = `
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    source_id TEXT,
    source_channel TEXT,
    memory_type TEXT NOT NULL,
    direction TEXT,
    participants TEXT,
    subject TEXT,
    content TEXT NOT NULL,
    content_raw TEXT,
    metadata TEXT,
    importance REAL DEFAULT 0.5,
    timestamp TEXT NOT NULL,
    ingested_at TEXT DEFAULT (datetime('now')),
    consolidated_at TEXT,
    archived_at TEXT,
    extraction_status TEXT DEFAULT 'pending',
    domain TEXT,
    topic TEXT,
    last_accessed TEXT,
    access_count INTEGER DEFAULT 0,
    dedup_group TEXT,
    trigger_hint TEXT DEFAULT '',
    embed_failed_count INTEGER
  );
`;

let workDir;
let savedEnv;

// The journal lane's `resolveServedDir` falls back to
// lib/live-data-role-guard.js resolveServedBrainDbPath, whose live-data
// branch checks os.homedir()/.memda/live-data/instance-id.json (via
// packages/agent/lib/health.js resolveLiveDataDir, which — unlike MEMDA_DATA_DIR —
// is NOT overridable through a passed-in env object, only via the real
// process.env MEMDA_LIVE_DATA_DIR). Point that override at a directory this
// suite owns and that never has an instance-id.json, so every `run()` call
// in this file that omits --served-dir resolves "no served brain" instead of
// ever touching the developer's real ~/.memda/live-data.
test.before(() => {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reconcile-phantom-')));
  savedEnv = {
    MEMDA_LIVE_DATA_DIR: process.env.MEMDA_LIVE_DATA_DIR,
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
  };
  process.env.MEMDA_LIVE_DATA_DIR = path.join(workDir, 'no-such-live-data');
  process.env.MEMDA_DATA_DIR = '';
});

test.after(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function buildPhantom(name, rows) {
  const dbPath = path.join(workDir, name);
  const db = new Database(dbPath);
  db.exec(MEMORIES_DDL);
  const insert = db.prepare(`
    INSERT INTO memories (
      id, source, source_id, source_channel, memory_type, direction, participants, subject,
      content, content_raw, metadata, importance, timestamp, trigger_hint
    )
    VALUES (
      @id, @source, @source_id, @source_channel, @memory_type, @direction, @participants, @subject,
      @content, @content_raw, @metadata, @importance, @timestamp, @trigger_hint
    )
  `);
  for (const row of rows) {
    const content = row.content || 'placeholder-content-never-read-by-the-script';
    insert.run({
      id: row.id,
      source: row.source,
      source_id: row.source_id || null,
      source_channel: row.source_channel || null,
      memory_type: row.memory_type || 'session_summary',
      direction: row.direction || null,
      participants: row.participants || null,
      subject: row.subject || null,
      content,
      content_raw: row.content_raw || null,
      metadata: JSON.stringify(row.metadata || {}),
      importance: row.importance != null ? row.importance : 0.5,
      timestamp: row.timestamp || '2026-01-01T00:00:00.000Z',
      trigger_hint: row.trigger_hint || '',
    });
  }
  db.close();
  return dbPath;
}

function readMarkers(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
}

function fileHash(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function startStubDaemon(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = handler(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/mcp` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('dry run classifies memories (file-lane rows as session-ingest-retired) and never writes the phantom', async () => {
  const existingTranscript = path.join(workDir, 'session-a.jsonl');
  fs.writeFileSync(existingTranscript, '{}\n');

  const rows = [
    {
      id: 'm1',
      source: 'claude-code-jsonl',
      source_id: 'session-a:item-1',
      metadata: { sourceFile: existingTranscript, sourceId: 'session-a', cwd: '/repo' },
    },
    {
      id: 'm2',
      source: 'claude-code-jsonl',
      source_id: 'session-a:item-2',
      metadata: { sourceFile: existingTranscript, sourceId: 'session-a', cwd: '/repo' },
    },
    {
      id: 'm3',
      source: 'codex-jsonl',
      source_id: 'session-b:item-1',
      metadata: { sourceFile: path.join(workDir, 'does-not-exist.jsonl'), sourceId: 'session-b', cwd: '/repo' },
    },
    {
      id: 'm4',
      source: 'slack',
      source_id: 'slack-thread-1',
      metadata: { sourceFile: existingTranscript },
    },
  ];
  const phantomPath = buildPhantom('phantom-dry-run.db', rows);
  const hashBefore = fileHash(phantomPath);
  const statBefore = fs.statSync(phantomPath);

  const result = await run(['--phantom', phantomPath]);

  assert.equal(result.mode, 'dry-run');
  assert.equal(result.counts.total, 4);
  assert.equal(result.counts.journal, 0);
  assert.equal(result.counts.unimportable, 4);
  // The two rows the deleted FILE lane used to re-ingest are counted
  // unimportable with reason session-ingest-retired; a session row whose source file is
  // gone is a different reason, and a non-session source was never re-ingestable.
  assert.deepEqual(result.counts.unimportableByReason, {
    'session-ingest-retired': 2,
    'source-file-missing': 1,
    'unsupported-source': 1,
  });
  assert.equal(result.renameBlocked, true, 'file-lane memories block the rename');
  assert.equal('files' in result, false, 'the file lane (and its file listing) is deleted');

  const statAfter = fs.statSync(phantomPath);
  assert.equal(fileHash(phantomPath), hashBefore, 'phantom bytes must be untouched by a dry run');
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, 'phantom mtime must be untouched by a dry run');
  assert.ok(fs.existsSync(phantomPath), 'dry run must never rename the phantom');
});

test('apply leaves a phantom with file-lane memories in place and posts nothing', async () => {
  const fileOne = path.join(workDir, 'session-c.jsonl');
  const fileTwo = path.join(workDir, 'session-d.jsonl');
  fs.writeFileSync(fileOne, '{}\n');
  fs.writeFileSync(fileTwo, '{}\n');

  const rows = [
    { id: 'n1', source: 'claude-code-jsonl', source_id: 'session-c:item-1', metadata: { sourceFile: fileOne, sourceId: 'session-c', cwd: '/repo-c' } },
    { id: 'n2', source: 'claude-code-jsonl', source_id: 'session-c:item-2', metadata: { sourceFile: fileOne, sourceId: 'session-c', cwd: '/repo-c' } },
    { id: 'n3', source: 'memda-jsonl', source_id: 'session-d:item-1', metadata: { sourceFile: fileTwo, sourceId: 'session-d', cwd: '/repo-d' } },
  ];
  const phantomPath = buildPhantom('phantom-apply.db', rows);

  // A daemon that would fail loudly if it were ever contacted: the file lane is deleted,
  // so the script must not POST anything at all.
  const calls = [];
  const { server, url } = await startStubDaemon((body) => {
    calls.push(body.params?.arguments);
    return { jsonrpc: '2.0', id: body.id, result: { content: [], isError: false } };
  });

  try {
    const result = await run(['--phantom', phantomPath, '--apply'], { env: { ...process.env, MEMDA_MCP_URL: url } });

    assert.equal(result.mode, 'apply');
    assert.equal(calls.length, 0, 'no memda_source_ingest POST: the file lane is deleted');
    assert.equal(result.counts.unimportable, 3);
    assert.equal(result.counts.unimportableByReason['session-ingest-retired'], 3);
    assert.equal(result.renameBlocked, true);
    assert.equal(result.renamed, null);
    assert.ok(fs.existsSync(phantomPath), 'unimportable rows must keep the phantom in place, never rename it away');
    const renamed = fs.readdirSync(workDir).filter((name) => name.startsWith('memda-brain.phantom-'));
    assert.deepEqual(renamed, [], 'no renamed phantom may exist');
  } finally {
    await closeServer(server);
  }
});

test('a journal-only phantom still applies and renames (no file lane involved)', async () => {
  const rows = [
    {
      id: 'q1',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-q:run-1',
      content: 'journal body',
      metadata: { runId: 'run-1', sessionId: 'session-q' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ];
  const phantomPath = buildPhantom('phantom-journal-only.db', rows);
  const servedDir = fs.mkdtempSync(path.join(workDir, 'served-only-'));

  const result = await run(['--phantom', phantomPath, '--served-dir', servedDir, '--apply'], {
    replay: async () => ({ found: 1, replayed: 1, failed: 0, skipped: 0, remaining: 0 }),
  });

  assert.equal(result.counts.journal, 1);
  assert.equal(result.renameBlocked, false);
  assert.ok(result.renamed, 'a fully consumed journal lane with no file-lane memories renames the phantom');
  assert.ok(!fs.existsSync(phantomPath));
});

test('--apply writes journal-retry markers for coding_journal rows and replays them', async () => {
  const rows = [
    {
      id: 'j2',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-x:run-2',
      content: 'journal body 2',
      metadata: { runId: 'run-2', sessionId: 'session-x' },
      timestamp: '2026-02-02T00:00:00.000Z',
    },
    {
      id: 'j1',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-x:run-1',
      content: 'journal body 1',
      metadata: { runId: 'run-1', sessionId: 'session-x' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'j3',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-x:run-3',
      content: 'journal body 3',
      metadata: { runId: 'run-3', sessionId: 'session-x' },
      timestamp: '2026-03-03T00:00:00.000Z',
    },
  ];
  const phantomPath = buildPhantom('phantom-journal-apply.db', rows);
  const servedDir = fs.mkdtempSync(path.join(workDir, 'served-'));

  const replayCalls = [];
  const stubReplay = async (options) => {
    replayCalls.push(options);
    return { found: 3, replayed: 3, failed: 0, skipped: 0, remaining: 0 };
  };

  const result = await run(
    ['--phantom', phantomPath, '--served-dir', servedDir, '--apply'],
    { replay: stubReplay },
  );

  const markerDir = path.join(servedDir, 'journal-retry');
  assert.equal(result.mode, 'apply');
  // The file lane is gone, so the apply result no longer carries `results`.
  assert.equal('results' in result, false, 'the file-lane result list is deleted');
  assert.equal(result.journal.written, 3);
  assert.equal(replayCalls.length, 1);
  assert.equal(replayCalls[0].backstopDir, markerDir);

  const markerNames = readMarkers(markerDir);
  assert.equal(markerNames.length, 3);
  const markers = markerNames.map((name) => JSON.parse(fs.readFileSync(path.join(markerDir, name), 'utf8')));
  for (const marker of markers) {
    assert.equal(marker.version, 1);
    assert.equal(marker.retryable, true);
    assert.equal(marker.kind, 'entry');
    assert.ok(marker.entry.content);
    assert.ok(marker.entry.metadata);
  }
  // Marker filenames sorted lexically == rows sorted by timestamp asc (j1, j2, j3).
  const sourceIdsInFilenameOrder = markers.map((m) => m.entry.source_id);
  assert.deepEqual(sourceIdsInFilenameOrder, [
    'coding-journal:session-x:run-1',
    'coding-journal:session-x:run-2',
    'coding-journal:session-x:run-3',
  ]);

  assert.ok(!fs.existsSync(phantomPath), 'phantom must be renamed after a clean journal-lane apply');

  // Prove the envelope is compatible with the REAL replay path, not just
  // self-consistent with our own stub: point a fresh replay at the same
  // marker dir (re-populate it first, since the stub above did not consume it)
  // with an injected dispatcher and confirm it reads every marker.
  const secondPhantom = buildPhantom('phantom-journal-apply-2.db', [rows[0]]);
  const servedDir2 = fs.mkdtempSync(path.join(workDir, 'served2-'));
  await run(['--phantom', secondPhantom, '--served-dir', servedDir2, '--apply'], {
    replay: async () => ({ found: 1, replayed: 0, failed: 0, skipped: 0, remaining: 1 }),
  });
  const seen = [];
  const realReplayResult = await replayJournalRetryMarkers({
    backstopDir: path.join(servedDir2, 'journal-retry'),
    dispatcher: { dispatchEntry: async (entry) => { seen.push(entry.source_id); return {}; }, dispatchSegment: async () => ({}) },
  });
  assert.deepEqual(seen, ['coding-journal:session-x:run-2']);
  assert.equal(realReplayResult.replayed, 1);
});

test('a journal row over 64 KiB is counted tooLarge and gets no marker (predicted by the dry run too)', async () => {
  const bigContent = 'x'.repeat(MAX_SERIALIZED_ENTRY_BYTES + 1000);
  const rows = [
    {
      id: 'big1',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-y:run-1',
      content: bigContent,
      metadata: { runId: 'run-1', sessionId: 'session-y' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ];
  const phantomPath = buildPhantom('phantom-journal-toolarge.db', rows);

  const dryRun = await run(['--phantom', phantomPath]);
  assert.equal(dryRun.counts.journal, 1);
  assert.equal(dryRun.journal.tooLarge, 1);

  const servedDir = fs.mkdtempSync(path.join(workDir, 'served-big-'));
  const result = await run(
    ['--phantom', phantomPath, '--served-dir', servedDir, '--apply'],
    { replay: async () => ({ found: 0, replayed: 0, failed: 0, skipped: 0, remaining: 0 }) },
  );
  assert.equal(result.journal.tooLarge, 1);
  assert.equal(result.journal.written, 0);
  const markerDir = path.join(servedDir, 'journal-retry');
  assert.ok(!fs.existsSync(markerDir) || readMarkers(markerDir).length === 0, 'no marker for an oversized entry');
});

test('--apply with journal rows and no served brain rejects with MEMDA_NO_SERVED_BRAIN and writes nothing', async () => {
  const rows = [
    {
      id: 'k1',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-z:run-1',
      content: 'journal body',
      metadata: { runId: 'run-1', sessionId: 'session-z' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ];
  const phantomPath = buildPhantom('phantom-journal-noserved.db', rows);
  // Demonstrates the options.env threading path explicitly (rather than
  // relying on the file-level MEMDA_LIVE_DATA_DIR override from test.before):
  // an env with no MEMDA_DATA_DIR and a MEMDA_LIVE_DATA_DIR that has no
  // instance-id.json resolves to "no served brain" without touching
  // ~/.memda/live-data at all.
  const noBrainLiveDataDir = fs.mkdtempSync(path.join(workDir, 'no-brain-live-data-'));
  const noBrainEnv = { ...process.env, MEMDA_DATA_DIR: '', MEMDA_LIVE_DATA_DIR: noBrainLiveDataDir };

  let replayCalled = false;
  await assert.rejects(
    run(['--phantom', phantomPath, '--apply'], {
      env: noBrainEnv,
      replay: async () => { replayCalled = true; return { found: 1, replayed: 1, failed: 0, skipped: 0, remaining: 0 }; },
    }),
    (error) => {
      assert.equal(error.code, 'MEMDA_NO_SERVED_BRAIN');
      return true;
    },
  );

  assert.equal(replayCalled, false, 'the journal lane must never run without a served brain');
  assert.ok(fs.existsSync(phantomPath), 'the phantom must not be renamed on this failure');
});

test('a wedged replay (remaining/failed > 0) blocks the rename and is reported', async () => {
  const rows = [
    {
      id: 'w1',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-w:run-1',
      content: 'journal body',
      metadata: { runId: 'run-1', sessionId: 'session-w' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ];
  const phantomPath = buildPhantom('phantom-journal-wedged.db', rows);
  const servedDir = fs.mkdtempSync(path.join(workDir, 'served-wedged-'));

  const result = await run(
    ['--phantom', phantomPath, '--served-dir', servedDir, '--apply'],
    { replay: async () => ({ found: 1, replayed: 0, failed: 1, skipped: 0, remaining: 1 }) },
  );

  assert.equal(result.journal.failed, 1);
  assert.equal(result.journal.remaining, 1);
  assert.equal(result.renamed, null);
  assert.ok(fs.existsSync(phantomPath), 'a wedged journal replay must never rename the phantom');
});

test('a transient dispatch failure retried to success (failed > 0, remaining 0) still renames', async () => {
  const rows = [
    {
      id: 't1',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-t:run-1',
      content: 'journal body',
      metadata: { runId: 'run-1', sessionId: 'session-t' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 't2',
      source: 'memda-coding',
      memory_type: 'coding_journal',
      source_id: 'coding-journal:session-t:run-2',
      content: 'journal body 2',
      metadata: { runId: 'run-2', sessionId: 'session-t' },
      timestamp: '2026-01-02T00:00:00.000Z',
    },
  ];
  const phantomPath = buildPhantom('phantom-journal-transient.db', rows);
  const servedDir = fs.mkdtempSync(path.join(workDir, 'served-transient-'));

  // Pass 1 replays one marker and fails the other (SQLITE_BUSY-shaped), which
  // stays behind; pass 2 replays it. (A pass that replays nothing ends the
  // loop — that is the wedged case.)
  const passes = [
    { found: 2, replayed: 1, failed: 1, skipped: 0, remaining: 1 },
    { found: 1, replayed: 1, failed: 0, skipped: 0, remaining: 0 },
  ];
  const result = await run(
    ['--phantom', phantomPath, '--served-dir', servedDir, '--apply'],
    { replay: async () => passes.shift() },
  );

  assert.equal(result.journal.failed, 1, 'the transient failure is still reported');
  assert.equal(result.journal.remaining, 0);
  assert.ok(result.renamed, 'every marker was consumed, so the phantom is renamed');
  assert.ok(!fs.existsSync(phantomPath));
});

test('classifyMemories buckets unimportable reasons and never reads content', () => {
  const rows = [
    { source: 'claude-code-jsonl', metadata: JSON.stringify({ sourceFile: __filename, sourceId: 's', cwd: '' }) },
    { source: 'other-thing', metadata: JSON.stringify({ sourceFile: __filename }) },
  ];
  const out = classifyMemories(rows);
  assert.equal(out.counts.total, 2);
  // No `reingestable`/`files` — a session-adapter row with a readable file is
  // the retired file lane's case, and any other source was never re-ingestable.
  assert.equal(out.counts.reingestable, undefined);
  assert.equal(out.counts.unimportable, 2);
  assert.deepEqual(out.counts.unimportableByReason, {
    'session-ingest-retired': 1,
    'source-file-missing': 0,
    'unsupported-source': 1,
  });
  assert.deepEqual(out.counts.perSource, { 'claude-code-jsonl': 1, 'other-thing': 1 });
  assert.deepEqual(out.journalIds, []);
  assert.ok(!('content' in rows[0]));
});
