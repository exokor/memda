'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const brain = require('../brain');
const { persistJournalEntry } = require('../coding/session-journal');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

// Fixture cleanup: this file opens a brain connection per fixture (~16 of them) and
// `brain.closeDb(true)` is fire-and-forget for its write-audit stream, so an inline
// `fs.rmSync(dir)` immediately afterwards could unlink the directory before that stream had
// opened/closed — the observed `write-audit ENOENT`. Reuse the sanctioned temp-brain-db.js
// process-exit pattern instead: the brain is still closed synchronously at the end of each
// fixture (never deferred), and its directory is removed by ONE exit listener after all
// pending I/O has drained.
const _fixtureDirs = new Set();
function scheduleFixtureCleanup(dir) {
  if (typeof dir === 'string' && dir) _fixtureDirs.add(dir);
}
process.once('exit', () => {
  for (const dir of _fixtureDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* temp fixture directory only */ }
  }
});

// Every test in this file opened its own
// fresh brain.initDb() path -- 12 sites walking the full
// createTables()/migration ladder. cloneDb() builds that ladder's schema
// ONCE per process (memoized by brain.js's mtime) and copies the cheap
// bytes here instead. The migration-48 test below is the one exception: its
// SECOND initDb() call is the thing under test (walking the ladder forward
// from a deliberately stale schema version), so it stays a raw initDb().


test('journal persistence supersedes every prior open row beyond one maintenance page', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-supersession-query-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const sessionId = 'bulk-session';
    const repoKey = '/fixture/repo';
    for (let index = 0; index < 520; index += 1) {
      brain.insertMemory({
        source: 'memda-coding',
        source_id: `coding-journal:${sessionId}:prior-${index}`,
        source_channel: repoKey,
        memory_type: 'coding_journal',
        direction: 'outbound',
        subject: sessionId,
        content: `prior ${index}`,
        metadata: JSON.stringify({
          sessionId,
          runId: `prior-${index}`,
          blockers: index % 2 === 0 ? [`blocker ${index}`] : [],
          nextSteps: index % 2 === 0 ? [] : [`next ${index}`],
        }),
        timestamp: `2026-07-16T20:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
      });
    }
    brain.insertMemory({
      source: 'memda-coding', source_id: `coding-journal:${sessionId}:resolved`,
      source_channel: repoKey, memory_type: 'coding_journal', subject: sessionId,
      content: 'resolved', metadata: JSON.stringify({ sessionId, blockers: [], nextSteps: [] }),
      timestamp: '2026-07-16T21:00:00.000Z',
    });
    brain.insertMemory({
      source: 'memda-coding', source_id: `coding-journal:${sessionId}:already-superseded`,
      source_channel: repoKey, memory_type: 'coding_journal', subject: sessionId,
      content: 'already superseded', metadata: JSON.stringify({
        sessionId, blockers: ['old blocker'], nextSteps: [], superseded_by: 'existing-successor',
      }), timestamp: '2026-07-16T21:00:01.000Z',
    });
    brain.insertMemory({
      source: 'memda-coding', source_id: 'coding-journal:other-session:open',
      source_channel: repoKey, memory_type: 'coding_journal', subject: 'other-session',
      content: 'other session', metadata: JSON.stringify({
        sessionId: 'other-session', blockers: ['other blocker'], nextSteps: [],
      }), timestamp: '2026-07-16T21:00:02.000Z',
    });

    const inserted = persistJournalEntry(brain, {
      sessionId,
      runId: 'new-run',
      repoKey,
      terminalStatus: 'done',
      timestamp: '2026-07-16T22:00:00.000Z',
    });

    assert.ok(inserted?.id);
    const db = brain.getDb();
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS count FROM memories
       WHERE subject = ? AND source_id LIKE 'coding-journal:bulk-session:prior-%'
         AND json_extract(metadata, '$.superseded_by') = ?
    `).get(sessionId, 'coding-journal:bulk-session:new-run').count, 520);
    assert.equal(db.prepare(`
      SELECT json_extract(metadata, '$.superseded_by') AS successor
        FROM memories WHERE source_id = ?
    `).get(`coding-journal:${sessionId}:resolved`).successor, null);
    assert.equal(db.prepare(`
      SELECT json_extract(metadata, '$.superseded_by') AS successor
        FROM memories WHERE source_id = ?
    `).get(`coding-journal:${sessionId}:already-superseded`).successor, 'existing-successor');
    assert.equal(db.prepare(`
      SELECT json_extract(metadata, '$.superseded_by') AS successor
        FROM memories WHERE source_id = 'coding-journal:other-session:open'
    `).get().successor, null);
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('journal supersession keeps the newest timestamp head during delayed retry and duplicate replay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-out-of-order-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const base = { sessionId: 'ordered-session', repoKey: '/fixture/repo', blockers: ['open'] };
    persistJournalEntry(brain, { ...base, runId: 'newer', timestamp: '2026-07-16T22:00:00.000Z' });
    persistJournalEntry(brain, { ...base, runId: 'older', timestamp: '2026-07-16T21:00:00.000Z' });
    persistJournalEntry(brain, { ...base, runId: 'older', timestamp: '2026-07-16T21:00:00.000Z' });

    const rows = brain.listMemories({
      source: 'memda-coding', memoryType: 'coding_journal', subject: 'ordered-session',
    });
    const bySource = new Map(rows.map((row) => [row.source_id, JSON.parse(row.metadata)]));
    assert.equal(bySource.get('coding-journal:ordered-session:newer').superseded_by, undefined);
    assert.equal(
      bySource.get('coding-journal:ordered-session:older').superseded_by,
      'coding-journal:ordered-session:newer',
    );
    assert.equal(
      bySource.get('coding-journal:ordered-session:older').superseded_at,
      '2026-07-16T22:00:00.000Z',
    );
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('journal supersession prefers the persisted candidate when active runs share one timestamp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-journal-equal-time-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const timestamp = '2026-07-16T22:00:00.000Z';
    const base = { sessionId: 'equal-time-session', repoKey: '/fixture/repo', blockers: ['open'], timestamp };
    persistJournalEntry(brain, { ...base, runId: 'prior' });
    persistJournalEntry(brain, { ...base, runId: 'new-run' });

    let rows = brain.listMemories({
      source: 'memda-coding', memoryType: 'coding_journal', subject: 'equal-time-session',
    });
    let bySource = new Map(rows.map((row) => [row.source_id, JSON.parse(row.metadata)]));
    assert.equal(bySource.get('coding-journal:equal-time-session:new-run').superseded_by, undefined);
    assert.equal(
      bySource.get('coding-journal:equal-time-session:prior').superseded_by,
      'coding-journal:equal-time-session:new-run',
    );

    persistJournalEntry(brain, { ...base, runId: 'prior' });
    rows = brain.listMemories({
      source: 'memda-coding', memoryType: 'coding_journal', subject: 'equal-time-session',
    });
    bySource = new Map(rows.map((row) => [row.source_id, JSON.parse(row.metadata)]));
    assert.equal(bySource.get('coding-journal:equal-time-session:new-run').superseded_by, undefined);
    assert.equal(
      bySource.get('coding-journal:equal-time-session:prior').superseded_by,
      'coding-journal:equal-time-session:new-run',
    );
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('indexed consolidation candidates return only durable unprocessed eligible rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-consolidation-query-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const timestamp = '2026-07-16T10:00:00.000Z';
    const insert = (row) => brain.insertMemory({
      direction: 'internal', content: row.id, metadata: '{}', timestamp, ingested_at: timestamp,
      ...row,
    });
    const eligibleIds = [
      insert({ id: 'a-journal', source: 'memda-coding', source_id: 'journal-a', memory_type: 'coding_journal' }).id,
      insert({ id: 'aa-diary', source: 'memda-diary', source_id: 'diary-a', memory_type: 'agent_diary', subject: 'legacy-a', source_channel: '/repo' }).id,
      insert({ id: 'b-journal', source: 'memda-coding', source_id: 'journal-b', memory_type: 'coding_journal' }).id,
      insert({ id: 'c-diary', source: 'memda-diary', source_id: 'diary-c', memory_type: 'agent_diary', subject: 'legacy-c', source_channel: '/repo' }).id,
      insert({ id: 'd-journal', source: 'memda-coding', source_id: 'journal-d', memory_type: 'coding_journal' }).id,
    ].sort();
    // Migration 79: *-jsonl memories are no longer consolidation candidates.
    insert({ id: 'e-user-excluded', source: 'claude-code-jsonl', source_id: 'user-e', memory_type: 'coding_session_user_message' });
    insert({ id: 'e-exchange-excluded', source: 'memda-jsonl', source_id: 'exchange-e', memory_type: 'coding_session_exchange' });
    insert({ id: 'e-tool-excluded', source: 'memda-jsonl', source_id: 'tool-e', memory_type: 'coding_session_tool_call' });
    insert({ id: 'f-slack-excluded', source: 'slack', source_id: 'slack-f', memory_type: 'message' });

    const first = brain.listMemoryConsolidationCandidates({ limit: 2 });
    for (const row of first) brain.markMemoryConsolidated(row.id, '2026-07-16T20:00:00.000Z');
    const second = brain.listMemoryConsolidationCandidates({ limit: 2 });
    for (const row of second) brain.markMemoryConsolidated(row.id, '2026-07-16T20:01:00.000Z');
    const third = brain.listMemoryConsolidationCandidates({ limit: 2 });

    assert.deepEqual(first.map((row) => row.id), eligibleIds.slice(0, 2));
    assert.deepEqual(second.map((row) => row.id), eligibleIds.slice(2, 4));
    assert.deepEqual(third.map((row) => row.id), eligibleIds.slice(4));
    assert.equal(brain.getMemory(first[0].id).consolidated_at, '2026-07-16T20:00:00.000Z');
    const indexes = brain.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name);
    assert.ok(indexes.includes('idx_memories_consolidation_pending'));
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('schema migration 48 rebuilds maintenance indexes for legacy agent diaries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-diary-index-migration-'));
  const dbPath = path.join(dir, 'brain.db');
  try {
    cloneDb(dir, { name: 'brain.db' });
    const db = brain.getDb();
    db.exec(`
      DROP INDEX idx_memories_consolidation_pending;
      CREATE INDEX idx_memories_consolidation_pending ON memories(ingested_at ASC, id ASC)
        WHERE archived_at IS NULL AND consolidated_at IS NULL
          AND source = 'memda-coding' AND memory_type = 'coding_journal';
      DROP INDEX idx_memories_stale_unrecalled;
      CREATE INDEX idx_memories_stale_unrecalled ON memories(COALESCE(last_accessed, timestamp) ASC, id ASC)
        WHERE archived_at IS NULL AND source = 'memda-coding' AND memory_type = 'coding_journal';
      PRAGMA user_version = 47;
    `);
    brain.closeDb(true);

    // Kept as a raw initDb(): this reopen is the thing under test -- it must
    // walk the real migration ladder forward from the deliberately-stale
    // user_version=47 set above, not receive an already-current schema.
    brain.initDb(dbPath);
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);
    for (const name of ['idx_memories_consolidation_pending', 'idx_memories_stale_unrecalled']) {
      const sql = brain.getDb().prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name).sql;
      assert.match(sql, /source = 'memda-diary'/);
      assert.match(sql, /memory_type = 'agent_diary'/);
    }
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('ordinary duplicate ingest cannot clear durable consolidation state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-consolidation-replay-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const memory = {
      source: 'claude-code-jsonl', source_id: 'replayed', memory_type: 'coding_session_user_message',
      content: 'same source replay', metadata: '{}', timestamp: '2026-07-16T00:00:00.000Z',
    };
    const inserted = brain.insertMemory(memory);
    brain.markMemoryConsolidated(inserted.id, '2026-07-16T01:00:00.000Z');

    assert.equal(brain.insertMemory(memory), null);
    assert.equal(brain.getMemory(inserted.id).consolidated_at, '2026-07-16T01:00:00.000Z');
    assert.deepEqual(brain.listMemoryConsolidationCandidates({ limit: 10 }), []);
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('exact indexed project summary lookup is not limited by globally newer summaries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-project-summary-query-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const target = brain.insertMemory({
      source: 'memda-consolidation', source_id: 'target', source_channel: '/target',
      memory_type: 'project_memory_summary', content: 'target', metadata: '{}',
      timestamp: '2020-01-01T00:00:00.000Z',
    });
    for (let index = 0; index < 510; index += 1) brain.insertMemory({
      source: 'memda-consolidation', source_id: `noise-${index}`, source_channel: `/other/${index}`,
      memory_type: 'project_memory_summary', content: 'noise', metadata: '{}',
      timestamp: '2026-07-16T00:00:00.000Z',
    });

    assert.equal(brain.getProjectMemorySummary('/target').id, target.id);
    const indexes = brain.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name);
    assert.ok(indexes.includes('idx_memories_project_summary'));
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('indexed daily journal query includes only active journals inside the exact UTC day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-daily-journal-query-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const insert = (id, timestamp, overrides = {}) => brain.insertMemory({
      id, source: 'memda-coding', source_id: id, memory_type: 'coding_journal',
      content: id, metadata: '{}', timestamp, ...overrides,
    });
    insert('before', '2026-07-15T23:59:59.999Z');
    insert('start', '2026-07-16T00:00:00.000Z');
    insert('end', '2026-07-16T23:59:59.999Z');
    insert('after', '2026-07-17T00:00:00.000Z');
    insert('noise', '2026-07-16T12:00:00.000Z', { source: 'slack', memory_type: 'message' });
    const archived = insert('archived', '2026-07-16T13:00:00.000Z');
    brain.archiveMemory(archived.id, { archivedAt: '2026-07-16T14:00:00.000Z', reason: 'fixture' });

    const rows = brain.listDailyCodingJournals('2026-07-16', { limit: 40 });

    assert.deepEqual(rows.map((row) => row.source_id), ['start', 'end']);
    const indexes = brain.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name);
    assert.ok(indexes.includes('idx_memories_daily_journal'));
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('daily journal query chooses the newest page then returns it chronologically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-daily-journal-page-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    for (let index = 0; index < 55; index += 1) {
      const second = String(index).padStart(2, '0');
      brain.insertMemory({
        id: `journal-${second}`, source: 'memda-coding', source_id: `journal-${second}`,
        memory_type: 'coding_journal', content: `journal ${second}`, metadata: '{}',
        timestamp: `2026-07-16T10:00:${second}.000Z`,
      });
    }

    const rows = brain.listDailyCodingJournals('2026-07-16', { limit: 40 });

    assert.equal(rows.length, 40);
    assert.equal(rows[0].source_id, 'journal-15');
    assert.equal(rows.at(-1).source_id, 'journal-54');
    assert.deepEqual(rows.map((row) => row.source_id),
      [...rows.map((row) => row.source_id)].sort());
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('stale journal query is independent and conditional archive rechecks last_accessed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stale-journal-query-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const old = brain.insertMemory({
      source: 'memda-coding', source_id: 'old', memory_type: 'coding_journal',
      content: 'old', metadata: '{}', timestamp: '2026-05-01T00:00:00.000Z',
    });
    const recalled = brain.insertMemory({
      source: 'memda-coding', source_id: 'recalled', memory_type: 'coding_journal',
      content: 'recalled', metadata: '{}', timestamp: '2026-05-01T00:00:00.000Z',
    });
    brain.getDb().prepare('UPDATE memories SET last_accessed = ? WHERE id = ?')
      .run('2026-07-15T00:00:00.000Z', recalled.id);
    const cutoff = '2026-06-16T00:00:00.000Z';

    const stale = brain.listStaleUnrecalledJournals(cutoff, { limit: 100 });
    assert.deepEqual(stale.map((row) => row.id), [old.id]);
    brain.getDb().prepare('UPDATE memories SET last_accessed = ? WHERE id = ?')
      .run('2026-07-15T00:00:00.000Z', old.id);
    assert.equal(brain.archiveMemoryIfUnrecalled(old.id, {
      cutoff, archivedAt: '2026-07-16T00:00:00.000Z', reason: 'unrecalled_30d',
    }), null);
    assert.equal(brain.getMemory(old.id).archived_at, null);
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('31-day legacy agent diary is stale-archived and excluded from active session recall', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-stale-diary-query-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const old = brain.insertMemory({
      source: 'memda-diary', source_id: 'diary:codex:legacy-session:stop',
      source_channel: '/repo', memory_type: 'agent_diary', subject: 'legacy-session',
      content: 'Legacy blocker should expire',
      metadata: JSON.stringify({ sessionId: 'legacy-session', cwd: '/repo', blockers: ['stale blocker'] }),
      timestamp: '2026-06-15T11:59:59.000Z',
    });
    const cutoff = '2026-06-16T12:00:00.000Z';

    assert.deepEqual(brain.listStaleUnrecalledJournals(cutoff, { limit: 100 }).map((row) => row.id), [old.id]);
    assert.ok(brain.archiveMemoryIfUnrecalled(old.id, {
      cutoff, archivedAt: '2026-07-16T12:00:00.000Z', reason: 'unrecalled_30d',
    }));
    assert.deepEqual(brain.getSessionMemorySummaries(['legacy-session']), []);
    assert.deepEqual(brain.listMemories({ source: 'memda-diary' }), []);
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

// ---------------------------------------------------------------------------------------------
// The context-only current-state read.
//
// The fixtures below are real SQLite rows in the cloned brain DB, so the lineage CTE — not a JS
// de-duplication — is what is under test. `current_state: true` is internal: the assertions also
// pin that the DEFAULT (explicit / date-filtered) read still returns the historical row.
// ---------------------------------------------------------------------------------------------

function withBrainFixture(name, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  cloneDb(dir, { name: 'brain.db' });
  try {
    return run();
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
}

function insertJournalRow({
  sessionId, content, timestamp, agent, cwd, branch, memoryType = 'coding_journal',
  source = 'memda-coding', sourceId, metadata = {}, subject,
}) {
  return brain.insertMemory({
    source,
    source_id: sourceId || `${source}:${sessionId}:${timestamp}:${content}`,
    source_channel: cwd || null,
    memory_type: memoryType,
    direction: 'outbound',
    subject: subject === undefined ? sessionId : subject,
    content,
    metadata: JSON.stringify({
      sessionId, cwd: cwd || '', branch: branch || '', agent: agent || '', ...metadata,
    }),
    timestamp,
    importance: 0.7,
  });
}

test('a current-state read answers with the latest hand-off, never the old blocked one', () => {
  withBrainFixture('memda-current-state-old-blocked', () => {
    const old = insertJournalRow({
      sessionId: 'cs-1', content: 'hand-off: blocked on EPERM writing the cache',
      timestamp: '2026-08-01T10:00:00.000Z',
    });
    insertJournalRow({
      sessionId: 'cs-1', content: 'hand-off: cache writer finished, nothing outstanding',
      timestamp: '2026-08-01T11:00:00.000Z',
    });

    const current = brain.searchMemories({ query: 'blocked cache writer', current_state: true });
    assert.equal(current.length, 1);
    assert.match(current[0].content, /cache writer finished/);
    assert.doesNotMatch(current[0].content, /blocked on EPERM/);

    // Explicit history is untouched: the old state is still reachable, and still OLD.
    const history = brain.searchMemories({ query: 'blocked', since: '2026-08-01T00:00:00.000Z' });
    assert.ok(history.some((row) => row.id === old.id));
    assert.ok(brain.getMemory(old.id));
  });
});

test('a query matching ONLY the old wording still answers with the current state content', () => {
  withBrainFixture('memda-current-state-old-only-wording', () => {
    insertJournalRow({ sessionId: 'cs-2', content: 'zeta-task blocked on the flaky port', timestamp: '2026-08-02T10:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-2', content: 'everything is green now', timestamp: '2026-08-02T12:00:00.000Z' });

    const current = brain.searchMemories({ query: 'zeta-task', current_state: true });
    assert.equal(current.length, 1);
    assert.equal(current[0].content, 'everything is green now');
    assert.ok(current[0].match_score > 0, 'the historical match is preserved as relevance');
  });
});

test('a later hand-off after a stop wins — a stop is not read as task completion', () => {
  withBrainFixture('memda-current-state-after-stop', () => {
    insertJournalRow({ sessionId: 'cs-3', content: 'stopped for the night', timestamp: '2026-08-03T20:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-3', content: 'resumed, now blocked on review', timestamp: '2026-08-04T09:00:00.000Z' });

    const current = brain.searchMemories({ query: 'stopped resumed review', current_state: true });
    assert.equal(current.length, 1);
    assert.equal(current[0].content, 'resumed, now blocked on review');
  });
});

test('lineages never merge across agent, branch, or session', () => {
  withBrainFixture('memda-current-state-lineage-isolation', () => {
    insertJournalRow({ sessionId: 'cs-4', content: 'iso note by agent alpha', timestamp: '2026-08-05T10:00:00.000Z', agent: 'alpha' });
    insertJournalRow({ sessionId: 'cs-4', content: 'iso note by agent beta', timestamp: '2026-08-05T11:00:00.000Z', agent: 'beta' });
    insertJournalRow({ sessionId: 'cs-5', content: 'iso note on branch main', timestamp: '2026-08-05T10:00:00.000Z', branch: 'main' });
    insertJournalRow({ sessionId: 'cs-5', content: 'iso note on branch feature', timestamp: '2026-08-05T11:00:00.000Z', branch: 'feature' });
    insertJournalRow({ sessionId: 'cs-6', content: 'iso note in another session', timestamp: '2026-08-05T10:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-7', content: 'iso note in a fourth session', timestamp: '2026-08-05T10:00:00.000Z' });

    const rows = brain.searchMemories({ query: 'iso note', current_state: true, limit: 20 });
    const contents = rows.map((row) => row.content).sort();
    assert.deepEqual(contents, [
      'iso note by agent alpha',
      'iso note by agent beta',
      'iso note in a fourth session',
      'iso note in another session',
      'iso note on branch feature',
      'iso note on branch main',
    ]);
  });
});

test('equal instants are deterministic (integer rowid tie), and timestamps are parsed not string-compared', () => {
  withBrainFixture('memda-current-state-tie', () => {
    insertJournalRow({ sessionId: 'cs-8', content: 'tie first', timestamp: '2026-08-06T00:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-8', content: 'tie second', timestamp: '2026-08-06T00:00:00.000Z' });
    const tie = brain.searchMemories({ query: 'tie', current_state: true });
    assert.equal(tie.length, 1);
    assert.equal(tie[0].content, 'tie second', 'the later rowid wins an exact instant tie');

    // Both strings are the same wall-clock instant by SQLite's parsed order, but the offset form is
    // LATER in absolute time — julianday() orders them correctly where a lexical compare would not.
    insertJournalRow({ sessionId: 'cs-9', content: 'offset utc marker', timestamp: '2026-08-07T00:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-9', content: 'offset local marker', timestamp: '2026-08-07T00:00:00.000-07:00' });
    const offset = brain.searchMemories({ query: 'offset marker', current_state: true });
    assert.equal(offset.length, 1);
    assert.equal(offset[0].content, 'offset local marker');
  });
});

test('ineligible matching rows (tool / archived / superseded / recall-excluded) cannot starve a valid lineage', () => {
  withBrainFixture('memda-current-state-starvation', () => {
    for (let index = 0; index < 130; index += 1) {
      insertJournalRow({
        sessionId: 'cs-10', content: `starve blocker ${index}`, timestamp: `2026-08-08T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
        metadata: { provenance: 'tool' },
      });
    }
    const archived = insertJournalRow({
      sessionId: 'cs-10', content: 'starve archived newer', timestamp: '2026-08-08T05:00:00.000Z',
    });
    brain.getDb().prepare('UPDATE memories SET archived_at = ? WHERE id = ?').run('2026-08-09T00:00:00.000Z', archived.id);
    insertJournalRow({
      sessionId: 'cs-10', content: 'starve superseded newer', timestamp: '2026-08-08T06:00:00.000Z',
      metadata: { superseded_by: 'someone-else' },
    });
    insertJournalRow({
      sessionId: 'cs-10', content: 'starve recall-excluded newer', timestamp: '2026-08-08T07:00:00.000Z',
      metadata: { excludeFromRecall: true },
    });
    // A raw provider-transcript row (a legacy coding source) is served by the conversation-projection
    // leg, never by this CTE — it must not enter through the generic branch as task state.
    brain.insertMemory({
      source: 'codex-jsonl', source_id: 'starve-legacy-1', memory_type: 'assistant_context_summary',
      content: 'starve raw provider envelope newer', metadata: JSON.stringify({ sessionId: 'cs-10' }),
      timestamp: '2026-08-08T08:00:00.000Z',
    });
    insertJournalRow({ sessionId: 'cs-10', content: 'starve done', timestamp: '2026-08-08T04:00:00.000Z' });

    const rows = brain.searchMemories({ query: 'starve', current_state: true, limit: 5 });
    assert.deepEqual(rows.map((row) => row.content), ['starve done']);
  });
});

test('rows whose session identity is missing are isolated by rowid, never collapsed', () => {
  withBrainFixture('memda-current-state-missing-identity', () => {
    brain.insertMemory({
      source: 'memda-coding', memory_type: 'coding_journal', source_id: 'anon-1',
      content: 'ident anonymous one', subject: null, metadata: JSON.stringify({}),
      timestamp: '2026-08-10T10:00:00.000Z',
    });
    brain.insertMemory({
      source: 'memda-coding', memory_type: 'coding_journal', source_id: 'anon-2',
      content: 'ident anonymous two', subject: null, metadata: JSON.stringify({}),
      timestamp: '2026-08-10T11:00:00.000Z',
    });
    const rows = brain.searchMemories({ query: 'ident anonymous', current_state: true, limit: 10 });
    assert.deepEqual(rows.map((row) => row.content).sort(), ['ident anonymous one', 'ident anonymous two']);
  });
});

test('named-session summaries resolve the latest state per lineage in SQL', () => {
  withBrainFixture('memda-current-state-session-summaries', () => {
    insertJournalRow({ sessionId: 'cs-11', content: 'summary older', timestamp: '2026-08-11T10:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-11', content: 'summary newer', timestamp: '2026-08-11T12:00:00.000Z' });
    insertJournalRow({ sessionId: 'cs-12', content: 'summary other session', timestamp: '2026-08-11T12:00:00.000Z' });

    const rows = brain.getSessionMemorySummaries(['cs-11'], { limit: 10, current_state: true });
    assert.deepEqual(rows.map((row) => row.content), ['summary newer']);
    assert.deepEqual(rows.map((row) => row.memory_type), ['coding_journal']);

    // Explicit (default) read keeps returning the full history for the alias.
    const history = brain.getSessionMemorySummaries(['cs-11'], { limit: 10 });
    assert.deepEqual(history.map((row) => row.content).sort(), ['summary newer', 'summary older']);
  });
});


// ---------------------------------------------------------------------------------------------
// The same contract proven against a REAL FTS5 index (the production DDL from
// scripts/db-optimize/migrate.js) and the REAL recall-hint index created by brain/schema.js.
//
// The FTS probe is module-PRIVATE (`resetMemoriesFtsProbe` is destructured inside brain.js but is
// NOT a root export), so the fixture creates the index and then RE-OPENS the brain — initDb()
// re-probes on open — and wraps `db.prepare` to prove the MATCH statement really executed. Nothing
// here stubs a result or asserts on source text.
// ---------------------------------------------------------------------------------------------

const FTS_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    content, source, participants, source_channel, content='memories', content_rowid='rowid'
  );
  CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
    VALUES (new.rowid, new.content, new.source, COALESCE(new.participants, ''), COALESCE(new.source_channel, ''));
  END;
  CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, source, participants, source_channel)
    VALUES ('delete', old.rowid, old.content, old.source, COALESCE(old.participants, ''), COALESCE(old.source_channel, ''));
  END;
  CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE OF content, source, participants, source_channel ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, source, participants, source_channel)
    VALUES ('delete', old.rowid, old.content, old.source, COALESCE(old.participants, ''), COALESCE(old.source_channel, ''));
    INSERT INTO memories_fts(rowid, content, source, participants, source_channel)
    VALUES (new.rowid, new.content, new.source, COALESCE(new.participants, ''), COALESCE(new.source_channel, ''));
  END;
`;

/**
 * Clone -> create the optional FTS index BEFORE the first search in this process -> observe the
 * prepared SQL. `cloneDb` already initializes the brain and clears the module-private FTS probe, so
 * the fixture's first search probes a database that ALREADY has `memories_fts`; no bare `initDb()`
 * reopen (and no new brain.js export) is used here.
 */
function withFtsFixture(name, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  cloneDb(dir, { name: 'brain.db' });
  const db = brain.getDb();
  db.exec(FTS_DDL);
  const prepared = [];
  const originalPrepare = typeof db.prepare === 'function' ? db.prepare : null;
  db.prepare = function observedPrepare(sql) { prepared.push(String(sql)); return originalPrepare.call(db, sql); };
  try {
    return run({
      prepared,
      assertStatementRan(pattern) {
        assert.ok(prepared.some((sql) => pattern.test(sql)),
          `no prepared statement matched ${pattern} (${prepared.length} statements were prepared)`);
      },
    });
  } finally {
    try { delete db.prepare; } catch { /* the handle is closed immediately below */ }
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
}

function iso(seconds) {
  return new Date(Date.UTC(2026, 8, 1, 0, 0, 0) + seconds * 1000).toISOString();
}

test('real FTS leg collapses every lineage BEFORE the limit (no cross-lineage starvation)', () => {
  withFtsFixture('memda-current-state-fts-starvation', ({ assertStatementRan }) => {
    for (let index = 0; index < 140; index += 1) {
      insertJournalRow({ sessionId: 'fts-a', content: `ftsprobe old row ${index}`, timestamp: iso(index) });
    }
    insertJournalRow({ sessionId: 'fts-a', content: 'ftsprobe head of lineage a', timestamp: iso(500) });
    insertJournalRow({ sessionId: 'fts-b', content: 'ftsprobe head of lineage b', timestamp: iso(501) });

    const rows = brain.searchMemories({ query: 'ftsprobe', current_state: true, limit: 5 });
    assertStatementRan(/memories_fts\s+MATCH/);
    assert.deepEqual(rows.map((row) => row.content).sort(),
      ['ftsprobe head of lineage a', 'ftsprobe head of lineage b'],
      '140 same-lineage matches must not consume the window');
  });
});

test('real FTS leg answers an old-only term with the current state body', () => {
  withFtsFixture('memda-current-state-fts-old-only', ({ assertStatementRan }) => {
    insertJournalRow({ sessionId: 'fts-c', content: 'ftsold zeta blocked on the flaky port', timestamp: iso(10) });
    insertJournalRow({ sessionId: 'fts-c', content: 'ftsold everything green now', timestamp: iso(20) });
    const rows = brain.searchMemories({ query: 'zeta', current_state: true });
    assertStatementRan(/memories_fts\s+MATCH/);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, 'ftsold everything green now');
  });
});

test('real recall-hint leg collapses before the limit and keeps trigger_match', () => {
  withFtsFixture('memda-current-state-hint-leg', ({ assertStatementRan }) => {
    for (let index = 0; index < 140; index += 1) {
      insertJournalRow({
        sessionId: 'hint-a', content: `hintprobe old state ${index}`,
        timestamp: iso(index), metadata: { trigger_hint: 'hintprobe' },
      });
    }
    insertJournalRow({
      sessionId: 'hint-a', content: 'hintprobe head of lineage a',
      timestamp: iso(500), metadata: { trigger_hint: 'hintprobe' },
    });
    insertJournalRow({
      sessionId: 'hint-b', content: 'hintprobe head of lineage b',
      timestamp: iso(501), metadata: { trigger_hint: 'hintprobe' },
    });
    const rows = brain.searchMemoryRecallHints({ query: 'hintprobe', limit: 5, current_state: true });
    assertStatementRan(/memories_recall_hints_fts\s+MATCH/);
    assert.deepEqual(rows.map((row) => row.content).sort(),
      ['hintprobe head of lineage a', 'hintprobe head of lineage b']);
    assert.ok(rows.every((row) => row.trigger_match === 1));
  });
});

test('generic memories keep ordinary retrieval; provider transcript sources stay excluded', () => {
  withBrainFixture('memda-current-state-generic-preserved', () => {
    insertJournalRow({ sessionId: 'gen-1', content: 'genprobe journal old hand-off', timestamp: iso(10) });
    insertJournalRow({ sessionId: 'gen-1', content: 'genprobe journal current head', timestamp: iso(20) });
    brain.insertMemory({
      source: 'slack', source_id: 'slack-1', memory_type: 'message', content: 'genprobe slack message from a teammate',
      metadata: JSON.stringify({}), timestamp: iso(30),
    });
    brain.insertMemory({
      source: 'claude-code-jsonl', source_id: 'ccj-1', memory_type: 'assistant_final',
      content: 'genprobe raw provider envelope', metadata: JSON.stringify({}), timestamp: iso(40),
    });

    const rows = brain.searchMemories({ query: 'genprobe', current_state: true, limit: 20 });
    const contents = rows.map((row) => row.content);
    assert.ok(contents.includes('genprobe slack message from a teammate'), 'generic memories survive context mode');
    assert.ok(contents.includes('genprobe journal current head'));
    assert.equal(contents.includes('genprobe journal old hand-off'), false);
    assert.equal(contents.some((text) => /raw provider envelope/.test(text)), false,
      'legacy provider sources never enter through the generic branch');
  });
});

test('identity / metadata / timestamp / pair edge cases (SQL and JS agree)', () => {
  withBrainFixture('memda-current-state-edges', () => {
    const currentState = require('../brain/current-state-memory');
    // Malformed / non-object metadata on GENERIC rows must not throw and must still be retrieved.
    brain.insertMemory({ source: 'slack', source_id: 'bad-json', memory_type: 'message', content: 'edgeprobe bad json row', metadata: '{not json', timestamp: iso(1) });
    brain.insertMemory({ source: 'slack', source_id: 'scalar-json', memory_type: 'message', content: 'edgeprobe scalar metadata row', metadata: '"scalar"', timestamp: iso(2) });
    brain.insertMemory({ source: 'slack', source_id: 'array-json', memory_type: 'message', content: 'edgeprobe array metadata row', metadata: '[1,2]', timestamp: iso(3) });
    brain.insertMemory({ source: 'slack', source_id: 'null-json', memory_type: 'message', content: 'edgeprobe null metadata row', metadata: 'null', timestamp: iso(4) });
    // A STATE row is eligible only when its metadata is a JSON OBJECT. Each case gets its own
    // lineage so the verdict is observable (SQL and the JS twin must agree on every one).
    const setStateMetadata = (sessionId, ts, value) => {
      brain.getDb().prepare("UPDATE memories SET metadata = ? WHERE source_id LIKE ?")
        .run(value, `memda-coding:${sessionId}:${ts}%`);
    };
    insertJournalRow({ sessionId: 'edge-arr', content: 'edgeprobe state with array metadata', timestamp: iso(5) });
    setStateMetadata('edge-arr', iso(5), '[1,2,3]');
    insertJournalRow({ sessionId: 'edge-scal', content: 'edgeprobe state with scalar metadata', timestamp: iso(6) });
    setStateMetadata('edge-scal', iso(6), '"scalar"');
    insertJournalRow({ sessionId: 'edge-jsonnull', content: 'edgeprobe state with json-null metadata', timestamp: iso(7) });
    setStateMetadata('edge-jsonnull', iso(7), 'null');
    insertJournalRow({ sessionId: 'edge-sqlnull', content: 'edgeprobe state with sql-null metadata', timestamp: iso(8) });
    setStateMetadata('edge-sqlnull', iso(8), null);
    insertJournalRow({ sessionId: 'edge-obj', content: 'edgeprobe state with object metadata', timestamp: iso(8) });
    // A newer INELIGIBLE row must not displace the older valid state of the same lineage.
    insertJournalRow({ sessionId: 'edge-newbad', content: 'edgeprobe valid older state', timestamp: iso(9) });
    insertJournalRow({ sessionId: 'edge-newbad', content: 'edgeprobe newer array-metadata state', timestamp: iso(19) });
    setStateMetadata('edge-newbad', iso(19), '[9]');

    // An invalid timestamp is ineligible as current state, so the older VALID row stays current.
    insertJournalRow({ sessionId: 'edge-a', content: 'edgeprobe invalid timestamp newer', timestamp: 'not-a-timestamp' });
    insertJournalRow({ sessionId: 'edge-a', content: 'edgeprobe valid timestamp head', timestamp: iso(10) });
    // TWO whitespace-only state identities must stay two lineages (SQL TRIM == JS trim).
    brain.insertMemory({
      source: 'memda-coding', source_id: 'blank-1', memory_type: 'coding_journal', subject: '   ',
      content: 'edgeprobe blank identity one', metadata: JSON.stringify({ sessionId: '   ' }), timestamp: iso(11),
    });
    brain.insertMemory({
      source: 'memda-coding', source_id: 'blank-2', memory_type: 'coding_journal', subject: '\t',
      content: 'edgeprobe blank identity two', metadata: JSON.stringify({ sessionId: '\t' }), timestamp: iso(12),
    });
    // A REAL session literally named '#123' must not collide with the SQL missing-identity sentinel.
    insertJournalRow({ sessionId: '#123', content: 'edgeprobe sentinel-named session older', timestamp: iso(13) });
    insertJournalRow({ sessionId: '#123', content: 'edgeprobe sentinel-named session newer', timestamp: iso(14) });
    // Source/type pairs are EXACT: a diary type under the coding source is not a state pair.
    insertJournalRow({ sessionId: 'edge-b', content: 'edgeprobe cross pair one', timestamp: iso(15), memoryType: 'agent_diary' });
    insertJournalRow({ sessionId: 'edge-b', content: 'edgeprobe cross pair two', timestamp: iso(16), memoryType: 'agent_diary' });

    assert.equal(currentState.isStatePair({ source: 'memda-coding', memory_type: 'agent_diary' }), false);
    assert.equal(currentState.isStatePair({ source: 'memda-diary', memory_type: 'coding_journal' }), false);
    assert.equal(currentState.isStatePair({ source: 'memda-coding', memory_type: 'coding_journal' }), true);
    assert.equal(currentState.isStatePair({ source: 'memda-diary', memory_type: 'agent_diary' }), true);

    const rows = brain.searchMemories({ query: 'edgeprobe', current_state: true, limit: 30 });
    const contents = rows.map((row) => row.content).sort();
    for (const expected of ['edgeprobe bad json row', 'edgeprobe scalar metadata row', 'edgeprobe array metadata row',
      'edgeprobe null metadata row', 'edgeprobe valid timestamp head', 'edgeprobe blank identity one',
      'edgeprobe blank identity two', 'edgeprobe sentinel-named session newer', 'edgeprobe cross pair one',
      'edgeprobe cross pair two', 'edgeprobe state with sql-null metadata', 'edgeprobe valid older state']) {
      assert.ok(contents.includes(expected), `missing ${expected}`);
    }
    assert.equal(contents.includes('edgeprobe invalid timestamp newer'), false);
    assert.equal(contents.includes('edgeprobe sentinel-named session older'), false, 'same session collapses to its head');
    for (const rejected of ['edgeprobe state with array metadata', 'edgeprobe state with scalar metadata',
      'edgeprobe state with json-null metadata', 'edgeprobe newer array-metadata state']) {
      assert.equal(contents.includes(rejected), false, `${rejected} must not be eligible state`);
    }
    assert.ok(contents.includes('edgeprobe state with object metadata'));
  });
});

test('the incremental summary merge folds an existing state into the new head', () => {
  const currentState = require('../brain/current-state-memory');
  const lineage = { summary_type: 'coding_journal', session_id: 's1', source: 'memda-coding', agent: 'codex', cwd: '/repo', branch: 'main' };
  const older = { ...lineage, timestamp: '2026-09-01T10:00:00.000Z', content: 'OLD head', row_id: 7 };
  const newer = { ...lineage, timestamp: '2026-09-01T11:00:00.000Z', content: 'NEW head', row_id: 9 };
  const analysis = { summary_type: 'session_analysis', session_id: 's1', timestamp: '2026-09-01T09:00:00.000Z', content: 'analysis excerpt' };

  const merged = currentState.mergeSessionSummaries([older, analysis], [newer]);
  assert.deepEqual(merged.map((item) => item.content), ['NEW head', 'analysis excerpt'],
    'one new head only, analyses retained after the states');

  // Rows with an incomplete identity AND no stable id are still distinct, not collapsed.
  const anonOne = { summary_type: 'coding_journal', session_id: '', timestamp: '2026-09-01T10:00:00.000Z', content: 'anon one' };
  const anonTwo = { summary_type: 'coding_journal', session_id: '', timestamp: '2026-09-01T10:00:00.000Z', content: 'anon two' };
  assert.equal(currentState.mergeSessionSummaries([], [anonOne, anonTwo]).length, 2);
});

test('the unscoped summary read selects state inside SQL (a generic flood cannot starve it)', () => {
  withBrainFixture('memda-current-state-state-only-summary', () => {
    const currentState = require('../brain/current-state-memory');
    for (let index = 0; index < 120; index += 1) {
      brain.insertMemory({
        source: 'slack', source_id: `flood-${index}`, memory_type: 'message',
        content: `summaryprobe generic flood ${index}`, metadata: JSON.stringify({}), timestamp: iso(index),
      });
    }
    insertJournalRow({ sessionId: 'sum-1', content: 'summaryprobe journal head', timestamp: iso(400) });

    const rows = currentState.contextMemorySummaries({ brain, query: 'summaryprobe', limit: 3 });
    assert.equal(rows.length, 1, 'only the journal state is a summary row');
    assert.equal(rows[0].content, 'summaryprobe journal head');
    assert.equal(rows[0].memory_type, 'coding_journal');
  });
});

test('context_selection excludes malformed canonical knowledge but keeps generic/native rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-current-state-knowledge-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const db = brain.getDb();
    const insert = db.prepare(`
      INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed,
                             status, extraction_method, metadata_json)
      VALUES (?, 'technical', 'wp4zebra', 'notes', ?, 0.9, ?, ?, 'active', ?, ?)
    `);
    const stamp = '2026-09-01T00:00:00.000Z';
    const canonical = (version) => JSON.stringify({ agent_memory: { scope_verified: true, scope: { kind: 'session', id: 's1' }, ...(version === undefined ? {} : { policy_version: version }) } });
    for (let index = 0; index < 60; index += 1) {
      insert.run(`spill-${index}`, `spill ${index}`, stamp, stamp, 'extraction', canonical(1));
    }
    // The eligibility gate is `policy_version >= AUTOMATIC_CAPTURE_POLICY_VERSION` (3 today), and it is
    // an INTEGER test: the CURRENT policy is the positive here, and the immediately previous policy is
    // the negative that proves the gate really moved rather than merely accepting every canonical note.
    insert.run('p-policy3', 'current canonical', stamp, stamp, 'extraction', canonical(3));
    insert.run('p-policy2', 'previous-policy canonical', stamp, stamp, 'extraction', canonical(2));
    insert.run('p-policy1', 'legacy canonical', stamp, stamp, 'extraction', canonical(1));
    insert.run('p-missing', 'canonical without policy', stamp, stamp, 'extraction', canonical(undefined));
    insert.run('p-string2', 'canonical with string policy', stamp, stamp, 'extraction', canonical('2'));
    insert.run('m-null', 'null marker', stamp, stamp, 'extraction', JSON.stringify({ agent_memory: null }));
    insert.run('m-array', 'array marker', stamp, stamp, 'extraction', JSON.stringify({ agent_memory: [] }));
    insert.run('m-string', 'string marker', stamp, stamp, 'extraction', JSON.stringify({ agent_memory: 'canonical' }));
    insert.run('g-empty', 'generic empty metadata', stamp, stamp, 'extraction', '{}');
    insert.run('g-malformed', 'generic malformed metadata', stamp, stamp, 'extraction', '{not json');
    insert.run('g-null', 'generic null metadata', stamp, stamp, 'extraction', null);
    insert.run('n-native', 'native derived document', stamp, stamp, 'memory-file',
      JSON.stringify({ source: 'codex-memory', source_project: '/fixture/repo' }));

    const ctx = await brain.searchKnowledge({ query: 'wp4zebra', limit: 10, context_selection: true });
    assert.deepEqual(ctx.map((row) => row.id).sort(), ['g-empty', 'g-malformed', 'g-null', 'n-native', 'p-policy3'],
      'pre-current/malformed/non-integer canonical notes are excluded before the LIMIT; generic + native + the CURRENT policy pass');

    const explicit = await brain.searchKnowledge({ query: 'wp4zebra', limit: 200 });
    const explicitIds = explicit.map((row) => row.id);
    for (const id of ['p-policy2', 'p-policy1', 'p-missing', 'p-string2', 'm-null', 'm-array', 'm-string', 'g-empty', 'g-malformed', 'g-null', 'n-native']) {
      assert.ok(explicitIds.includes(id), `explicit search still returns ${id}`);
    }
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

test('context_selection skips the unscoped KNN leg (injected backend work counter)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-current-state-knn-'));
  try {
    cloneDb(dir, { name: 'brain.db' });
    const db = brain.getDb();
    db.prepare(`
      INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed,
                             status, extraction_method, metadata_json)
      VALUES ('knn-generic', 'technical', 'knnprobe', 'notes', 'lexical row', 0.9, ?, ?, 'active', 'extraction', '{}')
    `).run('2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z');

    let knnCalls = 0;
    const createKnowledgeSearchModule = require('../brain/knowledge-search');
    const search = createKnowledgeSearchModule({
      getDb: () => db,
      getEmbeddings: () => ({
        isAvailable: () => true,
        searchSimilarKnowledge: () => { knnCalls += 1; return []; },
      }),
    });

    const rows = await search.searchKnowledge({ query: 'knnprobe', limit: 5, context_selection: true });
    assert.ok(rows.length >= 1);
    assert.equal(knnCalls, 0, 'the unscoped KNN backend is never consulted in context mode');

    // An explicit query keeps the hybrid behaviour: the vector leg IS consulted (the embedding is
    // supplied, so the KNN backend is reached without any provider call).
    const explicit = await search.searchKnowledge({ query: 'knnprobe', limit: 5, embedding: [0.1, 0.2] });
    assert.ok(explicit.length >= 1);
    assert.equal(knnCalls, 1, 'an explicit query still runs the hybrid vector leg');
  } finally {
    brain.closeDb(true);
    scheduleFixtureCleanup(dir);
  }
});

// ---------------------------------------------------------------------------------------------
// Rowid carriage, typed-identity eligibility, and failure propagation.
// ---------------------------------------------------------------------------------------------

test('a timestamp tie resolves by SQL rowid, not by the id text order', () => {
  withBrainFixture('memda-current-state-rowid-tie', () => {
    const currentState = require('../brain/current-state-memory');
    const { deterministicMemoryId } = require('../brain/deterministic-id');
    const candidates = ['tieprobe-a', 'tieprobe-b'].map((sourceId) => ({
      sourceId,
      id: deterministicMemoryId('memda-coding', sourceId),
    })).sort((left, right) => (left.id < right.id ? 1 : -1)); // insert the LARGER id FIRST
    const inserted = candidates.map((row) => insertJournalRow({
      sessionId: 'tie-1', content: `tieprobe ${row.sourceId}`, timestamp: iso(100), sourceId: row.sourceId,
    }));
    assert.equal(inserted[1].id, [inserted[0].id, inserted[1].id].sort()[0],
      'fixture precondition: the higher rowid carries the SMALLER id');

    const rows = currentState.contextMemorySummaries({ brain, query: 'tieprobe', limit: 5 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, `tieprobe ${candidates[1].sourceId}`, 'the higher rowid wins the exact instant');
    assert.ok(Number.isSafeInteger(rows[0].row_id), 'the numeric SQL rowid survives the projection');

    // ...and the winner plus its numeric rowid survive the projection -> merge path too.
    const projected = currentState.projectMemorySummaries(rows);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].content, `tieprobe ${candidates[1].sourceId}`);
    assert.ok(Number.isSafeInteger(projected[0].row_id),
      'the projection keeps the numeric SQL rowid rather than substituting the id text');
    const merged = currentState.mergeSessionSummaries(
      [{ summary_type: 'session_analysis', session_id: 'tie-1', timestamp: iso(0), content: 'excerpt' }],
      projected,
    );
    assert.equal(merged[0].content, `tieprobe ${candidates[1].sourceId}`, 'the merge preserves the SQL winner');
    assert.equal(merged[0].row_id, projected[0].row_id, 'the merged row keeps the numeric rowid');
    assert.equal(currentState.compareSummaryOrder(
      { row_id: 2, memory_id: 'zzz', timestamp: iso(100) },
      { row_id: 1, memory_id: 'aaa', timestamp: iso(100) },
    ), -1, 'the comparator prefers the numeric rowid over the id text');
    assert.equal(currentState.compareSummaryOrder(
      { row_id: null, memory_id: 'zzz', timestamp: iso(100) },
      { memory_id: 'aaa', timestamp: iso(100) },
    ), -1, 'an absent rowid is never read as row 0');
  });
});

test('the named-alias read returns the newest state of each independent lineage', () => {
  withBrainFixture('memda-current-state-alias-latest', () => {
    insertJournalRow({ sessionId: 'alias-1', content: 'aliasprobe agent a older', timestamp: iso(10), agent: 'a' });
    insertJournalRow({ sessionId: 'alias-1', content: 'aliasprobe agent a newer', timestamp: iso(20), agent: 'a' });
    insertJournalRow({ sessionId: 'alias-1', content: 'aliasprobe agent b', timestamp: iso(30), agent: 'b' });
    insertJournalRow({ sessionId: 'alias-1', content: 'aliasprobe agent c', timestamp: iso(40), agent: 'c' });

    const rows = brain.getSessionMemorySummaries(['alias-1'], { limit: 2, current_state: true });
    assert.deepEqual(rows.map((row) => row.content), ['aliasprobe agent c', 'aliasprobe agent b'],
      'the cap keeps the NEWEST lineages, newest first');
  });
});

test('a state row with a TYPED identity is not current state, and history retains it', () => {
  withBrainFixture('memda-current-state-typed-identity', () => {
    const db = brain.getDb();
    insertJournalRow({ sessionId: 'typed-1', content: 'typedprobe object branch older', timestamp: iso(10) });
    insertJournalRow({ sessionId: 'typed-1', content: 'typedprobe object branch newer', timestamp: iso(20) });
    db.prepare('UPDATE memories SET metadata = ? WHERE source_id LIKE ?')
      .run(JSON.stringify({ sessionId: 'typed-1', branch: { nested: true } }), 'memda-coding:typed-1:2026-09-01T00:00:20%');
    insertJournalRow({ sessionId: 'typed-2', content: 'typedprobe numeric session', timestamp: iso(30) });
    db.prepare('UPDATE memories SET metadata = ? WHERE source_id LIKE ?')
      .run(JSON.stringify({ sessionId: 42 }), 'memda-coding:typed-2:2026-09-01T00:00:30%');

    const rows = brain.searchMemories({ query: 'typedprobe', current_state: true, limit: 10 });
    const contents = rows.map((row) => row.content);
    assert.ok(contents.includes('typedprobe object branch older'),
      'the malformed NEWER row is skipped and the older valid state stays current');
    assert.equal(contents.includes('typedprobe object branch newer'), false);
    assert.equal(contents.includes('typedprobe numeric session'), false);

    const history = brain.searchMemories({ query: 'typedprobe' });
    const historyContents = history.map((row) => row.content);
    assert.ok(historyContents.includes('typedprobe object branch newer'), 'history retains the malformed row');
    assert.ok(historyContents.includes('typedprobe numeric session'), 'history retains the typed-session row');
  });
});

test('a real summary read failure propagates instead of reading as an empty result', () => {
  const currentState = require('../brain/current-state-memory');
  assert.throws(
    () => currentState.contextMemorySummaries({
      brain: { getDb: () => { throw new Error('brain read failed'); } },
      query: 'propagateprobe',
      limit: 5,
    }),
    /brain read failed/,
  );
  // A brain object that does not expose the read at all is an explicit empty contract, not a failure.
  assert.deepEqual(currentState.contextMemorySummaries({ brain: {}, query: 'propagateprobe', limit: 5 }), []);
});

test('summary ordering is timezone-independent for SQLite-style timestamps', () => {
  const currentState = require('../brain/current-state-memory');
  // The exact mixed shape the HOST broker measured: one SQLite-naive row, one ISO row with an
  // explicit Z. Their instants differ, so the ORDER must not change with the host timezone.
  const mixed = [
    { memory_id: 'a', source: 'memda-coding', memory_type: 'coding_journal', session_id: 'tz-1', timestamp: '2026-09-01 10:00:00', source_rowid: 1, content: 'tzprobe naive earlier' },
    { memory_id: 'b', source: 'memda-coding', memory_type: 'coding_journal', session_id: 'tz-1', timestamp: '2026-09-01T11:00:00Z', source_rowid: 2, content: 'tzprobe zoned newer' },
  ];
  const savedTz = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Los_Angeles']) {
      process.env.TZ = tz;
      // One parser: an unzoned SQLite value is UTC, an explicit Z/offset keeps its real instant.
      assert.equal(currentState.parseSummaryTime('2026-09-01 10:00:00'), Date.UTC(2026, 8, 1, 10, 0, 0), `${tz}: unzoned is UTC`);
      assert.equal(currentState.parseSummaryTime('2026-09-01T10:00:00Z'), Date.UTC(2026, 8, 1, 10, 0, 0), `${tz}: explicit Z keeps its instant`);
      assert.equal(currentState.parseSummaryTime('2026-09-01T10:00:00-07:00'), Date.UTC(2026, 8, 1, 17, 0, 0), `${tz}: explicit offset keeps its instant`);
      // The comparator, on the RAW SQL-shaped rows...
      assert.equal(currentState.compareSummaryOrder(mixed[1], mixed[0]), -1, `${tz}: the newer row sorts first`);
      // ...and the projection -> merge path must agree.
      const merged = currentState.mergeSessionSummaries([], currentState.projectMemorySummaries([...mixed].reverse()));
      assert.equal(merged.length, 1);
      assert.equal(merged[0].content, 'tzprobe zoned newer', `${tz}: the merge keeps the newest head`);
      assert.equal(merged[0].row_id, 2, `${tz}: the numeric rowid survives`);
      // Same instant, different textual form: the numeric rowid decides, identically in both zones.
      assert.equal(currentState.compareSummaryOrder(
        { row_id: 2, timestamp: '2026-09-01T10:00:00Z' },
        { row_id: 1, timestamp: '2026-09-01 10:00:00' },
      ), -1, `${tz}: a same-instant tie resolves by numeric rowid`);
      assert.equal(currentState.compareSummaryOrder(
        { row_id: 1, timestamp: '2026-09-01 10:00:00' },
        { row_id: 2, timestamp: '2026-09-01T10:00:00Z' },
      ), 1, `${tz}: and symmetrically`);
    }
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  }
  assert.equal(process.env.TZ, savedTz, 'the process timezone is restored');
});

// =============================================================================================
// ONE logical session
// is reachable under several EXACT ids (CTM root, provider/agent session id, conversation id). The
// current-state lineage folds them ONLY through the map CTM proved from its own bundle resolution —
// never by title/cwd/basename/UUID/text similarity — and a conflicting, oversized or tampered map
// never becomes best-effort authority.
// =============================================================================================

const STATE_LINEAGE = Object.freeze({
  summary_type: 'agent_diary', source: 'memda-diary', agent: 'codex', cwd: '/repo', branch: 'main',
});
const BLOCKED_HANDOFF = {
  ...STATE_LINEAGE, session_id: 'ctm-1', timestamp: '2026-09-01T10:00:00.000Z', content: 'BLOCKED old hand-off',
};
const COMPLETED_HANDOFF = {
  ...STATE_LINEAGE, session_id: 'agent-1', timestamp: '2026-09-01T11:00:00.000Z', content: 'COMPLETED later hand-off',
};
const PROVED_MAP = () => new Map([['agent-1', 'ctm-1'], ['ctm-1', 'ctm-1']]);

test('the proved alias map folds provider id and CTM root into ONE current head', () => {
  const currentState = require('../brain/current-state-memory');
  const merged = currentState.mergeSessionSummaries([], [BLOCKED_HANDOFF, COMPLETED_HANDOFF], { sessionAliases: PROVED_MAP() });
  assert.deepEqual(merged.map((item) => item.content), ['COMPLETED later hand-off']);
  // Identity is used for GROUPING only: the returned row keeps its own ids, content and timestamp.
  assert.equal(merged[0].session_id, 'agent-1');
  assert.equal(merged[0].timestamp, '2026-09-01T11:00:00.000Z');
  assert.equal(merged[0].source, 'memda-diary');
  // The reverse existing/incoming order answers identically — nothing depends on arrival order.
  assert.deepEqual(
    currentState.mergeSessionSummaries([COMPLETED_HANDOFF], [BLOCKED_HANDOFF], { sessionAliases: PROVED_MAP() })
      .map((item) => item.content),
    ['COMPLETED later hand-off'],
  );
  assert.deepEqual(
    currentState.mergeSessionSummaries([], [COMPLETED_HANDOFF, BLOCKED_HANDOFF], { sessionAliases: PROVED_MAP() })
      .map((item) => item.content),
    ['COMPLETED later hand-off'],
  );
});

test('with no map (or an empty one) the pre-alias behavior is byte-compatible', () => {
  const currentState = require('../brain/current-state-memory');
  assert.deepEqual(
    currentState.mergeSessionSummaries([], [BLOCKED_HANDOFF, COMPLETED_HANDOFF]).map((item) => item.content),
    ['COMPLETED later hand-off', 'BLOCKED old hand-off'],
    'two distinct sessions stay two lineages',
  );
  for (const options of [{}, { sessionAliases: null }, { sessionAliases: new Map() }]) {
    assert.deepEqual(
      currentState.mergeSessionSummaries([], [BLOCKED_HANDOFF, COMPLETED_HANDOFF], options).map((item) => item.content),
      ['COMPLETED later hand-off', 'BLOCKED old hand-off'],
    );
  }
  // summaryLineageKey keeps its ORDINAL second argument, and an unmapped identity is untouched.
  const anonymous = { summary_type: 'coding_journal', session_id: '', timestamp: '2026-09-01T10:00:00.000Z' };
  assert.equal(currentState.summaryLineageKey(anonymous, 4), JSON.stringify(['row', '#4', 'coding_journal']));
  assert.equal(
    currentState.summaryLineageKey(anonymous, 4, { sessionAliases: PROVED_MAP() }),
    currentState.summaryLineageKey(anonymous, 4),
  );
  assert.equal(
    currentState.summaryLineageKey(BLOCKED_HANDOFF, 0, { sessionAliases: new Map([['ctm-1', 'ROOT']]) }),
    JSON.stringify(['lin', 'memda-diary', 'ROOT', 'codex', '/repo', 'main']),
  );
  assert.equal(
    currentState.summaryLineageKey(BLOCKED_HANDOFF, 0, { sessionAliases: new Map([['other', 'ROOT']]) }),
    currentState.summaryLineageKey(BLOCKED_HANDOFF, 0),
    'only an exact mapped id is replaced',
  );
});

test('canonicalization replaces ONLY the session dimension', () => {
  const currentState = require('../brain/current-state-memory');
  const same = (overrides) => ({ ...COMPLETED_HANDOFF, timestamp: '2026-09-01T12:00:00.000Z', ...overrides });
  const merged = currentState.mergeSessionSummaries([], [
    BLOCKED_HANDOFF,
    COMPLETED_HANDOFF,
    same({ content: 'other agent', agent: 'claude' }),
    same({ content: 'other cwd', cwd: '/other' }),
    same({ content: 'other branch', branch: 'feature' }),
    same({ content: 'other source', summary_type: 'coding_journal', source: 'memda-coding' }),
  ], { sessionAliases: PROVED_MAP() });
  // One row per (source, session, agent, cwd, branch) lineage: the shared lineage folds to one head,
  // every differing dimension stays a distinct state.
  assert.deepEqual(
    merged.map((item) => item.content).sort(),
    ['COMPLETED later hand-off', 'other agent', 'other branch', 'other cwd', 'other source'],
  );
  assert.equal(merged.some((item) => item.content === 'BLOCKED old hand-off'), false);
});

test('an alias claimed by two roots is OMITTED, never first-or-last wins', () => {
  const { createProvenSessionAliases, parseSessionAliases } = require('../brain/session-summary-aliases');
  const field = createProvenSessionAliases([
    { session_id: 'r1', ctm_session_id: 'r1', agent_session_ids: ['shared', 'only-1'] },
    { session_id: 'r2', ctm_session_id: 'r2', agent_session_ids: ['shared', 'only-2'] },
  ]);
  assert.equal(field.reason, 'alias_conflict');
  assert.deepEqual(field.pairs, [['only-1', 'r1'], ['only-2', 'r2'], ['r1', 'r1'], ['r2', 'r2']],
    'the conflicting alias is out; the non-conflicting pairs are preserved');
  const map = parseSessionAliases(field);
  assert.equal(map.has('shared'), false);
  assert.equal(map.get('only-1'), 'r1');
  assert.equal(map.get('only-2'), 'r2');
});

test('a root that is not itself proved self-mapped poisons every pair targeting it', () => {
  const { createProvenSessionAliases, parseSessionAliases } = require('../brain/session-summary-aliases');
  // TWO REAL BUNDLES: rootA lists rootB as ITS agent session id, while rootB lists providerB. A
  // one-step map would emit providerB -> rootB even though rootB's own root is contested, folding two
  // different sessions together. The target must be self-mapped, so only rootA survives.
  const field = createProvenSessionAliases([
    { session_id: 'rootA', ctm_session_id: 'rootA', agent_session_ids: ['rootB'] },
    { session_id: 'rootB', ctm_session_id: 'rootB', agent_session_ids: ['providerB'] },
  ]);
  assert.equal(field.reason, 'alias_conflict');
  assert.deepEqual(field.pairs, [['rootA', 'rootA']], 'only the proved self-mapped root survives');
  const map = parseSessionAliases(field);
  assert.equal(map.has('providerB'), false, 'providerB must NOT fold into an ambiguous rootB');
  assert.equal(map.has('rootB'), false);
  assert.equal(map.get('rootA'), 'rootA');
  // The producer's own output always satisfies the parser's self-mapped requirement.
  assert.equal(parseSessionAliases(createProvenSessionAliases([
    { session_id: 'ctm-1', ctm_session_id: 'ctm-1', agent_session_ids: ['agent-1'], conversation_ids: ['ctm-1', 'agent-1'] },
  ])).get('agent-1'), 'ctm-1');
});

test('an over-cap sessions array is refused BEFORE any element is inspected', () => {
  const { createProvenSessionAliases, parseSessionAliases, SESSION_ALIAS_PAIR_LIMIT } = require('../brain/session-summary-aliases');
  // The first bundles repeat one root (so a truncated scan would look harmless) and the LAST element
  // carries a disagreeing-root claim a cut-off scan would never see. Truncating at the cap would
  // therefore silently drop a conflict, so the length is checked first and nothing is inspected.
  let elementReads = 0;
  let propertyReads = 0;
  const bundles = new Proxy(Array.from({ length: SESSION_ALIAS_PAIR_LIMIT + 2 }, (_, index) => (
    index === SESSION_ALIAS_PAIR_LIMIT + 1
      ? { session_id: 'repeated-root', ctm_session_id: 'conflicting-root' }
      : { session_id: 'repeated-root', ctm_session_id: 'repeated-root', agent_session_ids: ['repeated-root'] }
  )), {
    get(target, property, receiver) {
      propertyReads += 1;
      if (typeof property === 'string' && /^\d+$/.test(property)) elementReads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const field = createProvenSessionAliases(bundles);
  assert.deepEqual(field, { version: 1, pairs: [], reason: 'alias_limit' });
  assert.equal(elementReads, 0, `zero element reads on an over-cap array, observed ${elementReads}`);
  assert.equal(propertyReads, 1, `only the array length is read, observed ${propertyReads} property read(s)`);
  assert.equal(parseSessionAliases(field).size, 0);
});

test('the 5000-pair cap disables canonicalization ENTIRELY, never partially', () => {
  const { createProvenSessionAliases, parseSessionAliases, SESSION_ALIAS_PAIR_LIMIT } = require('../brain/session-summary-aliases');
  assert.equal(SESSION_ALIAS_PAIR_LIMIT, 5000);
  const bundle = (index) => ({ session_id: `cap-${index}`, ctm_session_id: `cap-${index}` });
  const atCap = createProvenSessionAliases(Array.from({ length: SESSION_ALIAS_PAIR_LIMIT }, (_, index) => bundle(index)));
  assert.equal(atCap.reason, null);
  assert.equal(atCap.pairs.length, SESSION_ALIAS_PAIR_LIMIT);
  const overCap = createProvenSessionAliases(Array.from({ length: SESSION_ALIAS_PAIR_LIMIT + 1 }, (_, index) => bundle(index)));
  assert.deepEqual(overCap, { version: 1, pairs: [], reason: 'alias_limit' });
  assert.equal(parseSessionAliases(overCap).size, 0);
  assert.equal(parseSessionAliases({ version: 1, pairs: [['a', 'b']], reason: 'alias_limit' }).size, 0,
    'a non-empty alias_limit envelope is not the shape this module writes, so it is malformed');
});

test('an invalid or over-long id is refused, never truncated; disagreeing roots map nothing', () => {
  const { createProvenSessionAliases, SESSION_ALIAS_ID_MAX_LENGTH } = require('../brain/session-summary-aliases');
  const overLong = 'z'.repeat(SESSION_ALIAS_ID_MAX_LENGTH + 1);
  const exact = 'y'.repeat(SESSION_ALIAS_ID_MAX_LENGTH);
  const field = createProvenSessionAliases([{
    session_id: 'root-ok',
    ctm_session_id: 'root-ok',
    agent_session_ids: ['', '   ', overLong, 'ctl\u0001char', 42, { id: 'x' }, exact, 'ok-id'],
    conversation_ids: 'not-an-array',
  }]);
  assert.equal(field.reason, null);
  assert.deepEqual(field.pairs, [['ok-id', 'root-ok'], ['root-ok', 'root-ok'], [exact, 'root-ok']],
    'sorted by alias, and the over-long id is simply absent');
  const aliases = new Set(field.pairs.map(([alias]) => alias));
  assert.equal(aliases.has(overLong), false, 'an over-long id is refused, never truncated');
  assert.equal(aliases.has(overLong.slice(0, SESSION_ALIAS_ID_MAX_LENGTH)), false, 'no truncated alias is invented');
  assert.equal(aliases.has('ctl\u0001char'), false, 'a control character is refused');
  assert.equal(aliases.has(42), false, 'a non-string id is refused');
  // A bundle whose two root fields disagree proves nothing, and neither does an empty root list.
  assert.deepEqual(createProvenSessionAliases([{ session_id: 'a', ctm_session_id: 'b', agent_session_ids: ['x'] }]).pairs, []);
  assert.deepEqual(createProvenSessionAliases([{ session_id: '', ctm_session_id: '' }]).pairs, []);
  assert.deepEqual(createProvenSessionAliases(null).pairs, []);
  assert.deepEqual(createProvenSessionAliases([{ ctm_session_id: 'only' }]).pairs, [['only', 'only']]);
});

test('the parser refuses a tampered envelope instead of trusting it best-effort', () => {
  const { parseSessionAliases } = require('../brain/session-summary-aliases');
  // A well-formed envelope is TOTAL over its roots: every target is itself proved self-mapped, which
  // is exactly what the producer emits (see the two-bundle case below).
  assert.equal(parseSessionAliases({ version: 1, pairs: [['a', 'r'], ['r', 'r']], reason: null }).get('a'), 'r');
  assert.equal(parseSessionAliases(null), null, 'no field on the pack = no canonicalization (older CTM)');
  assert.equal(parseSessionAliases(undefined), null);
  const malformed = [
    { version: 2, pairs: [], reason: null },
    { version: '1', pairs: [], reason: null },
    { version: 1, pairs: [], reason: 'made-up' },
    { version: 1, pairs: 'nope', reason: null },
    { version: 1, pairs: [['a', 'r'], ['a', 'r2']], reason: null },
    // A target root that is not self-mapped is malformed, NOT a one-step mapping to trust.
    { version: 1, pairs: [['a', 'r']], reason: null },
    { version: 1, pairs: [['a', 'r'], ['r', 'other']], reason: null },
    { version: 1, pairs: [['a', 'b'], ['b', 'a']], reason: null },
    { version: 1, pairs: [['a']], reason: null },
    { version: 1, pairs: [['a', 7]], reason: null },
    { version: 1, pairs: [['a', 'r']], reason: null, extra: true },
    ['a', 'r'],
    'a',
  ];
  for (const field of malformed) {
    const parsed = parseSessionAliases(field);
    assert.ok(parsed instanceof Map, `expected a Map, got ${typeof parsed}`);
    assert.equal(parsed.size, 0, `a malformed envelope must yield an EMPTY map: ${JSON.stringify(field)}`);
  }
});

test('malformed input costs BOUNDED work (an id-read counter, not a timer)', () => {
  const { createProvenSessionAliases, SESSION_ALIAS_WORK_LIMIT } = require('../brain/session-summary-aliases');
  let reads = 0;
  const hostile = new Proxy(Array.from({ length: 200_000 }, () => 'duplicate'), {
    get(target, property, receiver) {
      reads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const field = createProvenSessionAliases([{
    session_id: 'work-root', ctm_session_id: 'work-root', agent_session_ids: hostile,
  }]);
  assert.deepEqual(field, { version: 1, pairs: [], reason: 'alias_limit' });
  assert.ok(reads <= SESSION_ALIAS_WORK_LIMIT + 16, `bounded id reads, observed ${reads}`);
  assert.doesNotThrow(() => createProvenSessionAliases([{
    session_id: 'r', ctm_session_id: 'r', agent_session_ids: { length: 1e9 },
  }]));
});

test('the current-state contract reports policy version 2', () => {
  const currentState = require('../brain/current-state-memory');
  assert.equal(currentState.CURRENT_STATE_POLICY_VERSION, 2);
});

// An OVERSIZED stub is a proved missing-data notice (one bounded notice, no object dump);
// empty or merely malformed bodies render NOTHING. The predicate is closed, so a payload that is
// not `available:false` from the canonical transcript can never become model-facing text.
test('only a proved omission stub renders a bounded notice; empty and malformed bodies do not', () => {
  const { renderContextMarkdown } = require('../memory/ctm-session-context');
  const rendered = renderContextMarkdown({
    messages: [
      { role: 'user', session_id: 's1', timestamp: 'T0', content: '   ' },
      { role: 'assistant', session_id: 's1', timestamp: 'T1', content: 'REALPROBE answer' },
      {
        role: 'user', session_id: 's1', timestamp: 'T2',
        omitted: true, omission_reason: 'envelope_exceeds_byte_budget',
        payload: { available: false, raw_bytes: 4096, details_available_from: 'canonical_provider_transcript', reason: 'not_persisted_in_ctm' },
      },
      {
        role: 'user', session_id: 's1', timestamp: 'T3',
        omitted: true, omission_reason: 'turn_exceeds_row_budget',
        payload: { available: false, raw_bytes_at_least: 8192, details_available_from: 'canonical_provider_transcript' },
      },
      // Closed-predicate rejections: not `available:false`, wrong reference, or no bounded byte count.
      { role: 'user', session_id: 's1', timestamp: 'T4', omitted: true, payload: { available: true, raw_bytes: 10, details_available_from: 'canonical_provider_transcript' } },
      { role: 'user', session_id: 's1', timestamp: 'T5', omitted: true, payload: { available: false, raw_bytes: 10, details_available_from: 'somewhere_else' } },
      { role: 'user', session_id: 's1', timestamp: 'T6', omitted: true, payload: { available: false, details_available_from: 'canonical_provider_transcript' } },
      { role: 'user', session_id: 's1', timestamp: 'T7' },
    ],
  });
  assert.equal((rendered.match(/^### /gm) || []).length, 3, 'two notices + one real body render a header; nothing else does');
  assert.match(rendered, /^### assistant \| T1 \| s1$/m);
  assert.match(rendered, /^### user \| T2 \| s1$/m);
  assert.match(rendered, /^### user \| T3 \| s1$/m);
  assert.match(rendered, /\[omitted: 4096 bytes; details_available_from=canonical_provider_transcript\]/);
  assert.match(rendered, /\[omitted: >=8192 bytes; details_available_from=canonical_provider_transcript\]/);
  for (const rejected of ['T0', 'T4', 'T5', 'T6', 'T7']) {
    assert.doesNotMatch(rendered, new RegExp(`### (?:user|assistant) \\| ${rejected}`), `${rejected} must render no header`);
  }
  assert.doesNotMatch(rendered, /omission_reason|not_persisted_in_ctm|envelope_exceeds_byte_budget|turn_exceeds_row_budget/);
  assert.doesNotMatch(rendered, /\{"available"/, 'never an object stringify');
});

// Numeric guard: a byte count is real only as a NON-NEGATIVE SAFE INTEGER.
// `Number(raw_bytes)` used to coerce `null` -> 0 and to accept 1e300; a hostile stub must instead be
// rejected outright — no coercion, no negative, no NaN/Infinity, no fractional, no unsafe integer.
test('the omission notice accepts only a real safe non-negative integer byte count', () => {
  const { omissionNotice } = require('../memory/context-message-presentation');
  const details = 'canonical_provider_transcript';
  const stub = (payload) => ({ omitted: true, role: 'user', payload });

  // Accepted: exact integers (both boundaries) and a valid `raw_bytes_at_least` floor.
  assert.equal(omissionNotice(stub({ available: false, raw_bytes: 0, details_available_from: details })),
    '[omitted: 0 bytes; details_available_from=canonical_provider_transcript]');
  assert.equal(omissionNotice(stub({ available: false, raw_bytes: 4096, details_available_from: details })),
    '[omitted: 4096 bytes; details_available_from=canonical_provider_transcript]');
  assert.equal(omissionNotice(stub({ available: false, raw_bytes: Number.MAX_SAFE_INTEGER, details_available_from: details })),
    `[omitted: ${Number.MAX_SAFE_INTEGER} bytes; details_available_from=canonical_provider_transcript]`);
  assert.equal(omissionNotice(stub({ available: false, raw_bytes_at_least: 0, details_available_from: details })),
    '[omitted: >=0 bytes; details_available_from=canonical_provider_transcript]');
  assert.equal(omissionNotice(stub({ available: false, raw_bytes_at_least: 8192, details_available_from: details })),
    '[omitted: >=8192 bytes; details_available_from=canonical_provider_transcript]');

  // Rejected: NO coercion, and never a negative, NaN, Infinity, fractional or unsafe integer.
  const hostile = [null, undefined, '4096', true, false, -1, -0.5, NaN, Infinity, -Infinity, 1e300, 4096.5, 2 ** 53, Number.MAX_SAFE_INTEGER + 1, [4096], {}];
  for (const raw_bytes of hostile) {
    assert.equal(
      omissionNotice(stub({ available: false, raw_bytes, details_available_from: details })),
      null,
      `raw_bytes=${String(raw_bytes)} must not produce a notice`,
    );
  }
  for (const raw_bytes_at_least of [null, '8192', true, -1, NaN, Infinity, 8192.5, 2 ** 53, 1e300, {}]) {
    assert.equal(
      omissionNotice(stub({ available: false, raw_bytes_at_least, details_available_from: details })),
      null,
      `raw_bytes_at_least=${String(raw_bytes_at_least)} must not produce a notice`,
    );
  }
  // No countable field at all is not a notice either, and an invalid stub never reaches the renderer.
  assert.equal(omissionNotice(stub({ available: false, details_available_from: details })), null);
  const { renderContextMarkdown } = require('../memory/ctm-session-context');
  const rendered = renderContextMarkdown({
    messages: [stub({ available: false, raw_bytes: null, details_available_from: details })],
  });
  assert.equal((rendered.match(/^### /gm) || []).length, 0);
  assert.doesNotMatch(rendered, /omitted/);
});
