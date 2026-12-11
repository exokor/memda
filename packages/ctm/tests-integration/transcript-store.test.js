'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');
const dbModule = require('../db');
const { createErrorSink } = require('../lib/error-sink');
const { createIngestCooldown } = require('../lib/ingest-cooldown');
const tempDb = require('../tests/helpers/temp-db');
const transcriptStore = require('../lib/transcript-store');
const crypto = require('node:crypto');
const { MAX_PREFIX_GUARD_BYTES } = require('../lib/conversation-import/source-checkpoint');
const { createManifestGuard } = require('../lib/conversation-import/prefix-manifest');
const { isTurnStart } = require('../lib/session-messages-page');
const {
  catchUpTranscriptFiles,
  ensureTranscriptTables,
  ftsSearchTranscriptEvents,
  getLocalTranscriptLedger,
  ingestJsonlFile,
  loadTranscriptMessages,
  markTranscriptFileError,
  mergeMessageLists,
  transcriptSourceIds,
  rekeyTranscriptCursorToNewPath,
  resolveOwningCtmSessionId,
  healSelfLinkedTranscriptRows,
  healSelfLinkedTranscriptKeys,
} = require('../lib/transcript-store');

function withTempDb(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  try {
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
    ensureTranscriptTables(dbModule.getDb());
    return fn({ dir, db: dbModule.getDb() });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function ingestToEof(db, options, maxSlices = 100) {
  let result = null;
  let inserted = 0;
  let slices = 0;
  do {
    result = ingestJsonlFile(db, options);
    inserted += Number(result.inserted || 0);
    slices += 1;
  } while (result.partial && slices < maxSlices);
  assert.equal(result?.partial || false, false, `ingest did not converge within ${maxSlices} slices`);
  return { ...result, inserted, slices };
}

function line(row) {
  return `${JSON.stringify(row)}\n`;
}

function claudeUser(text, timestamp = '2026-05-17T10:00:00.000Z') {
  return {
    type: 'user',
    timestamp,
    cwd: '/tmp/project',
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function claudeAssistant(text, timestamp = '2026-05-17T10:00:01.000Z') {
  return {
    type: 'assistant',
    timestamp,
    parentUuid: 'parent-1',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

function codexUser(text, timestamp = '2026-05-17T10:01:00.000Z') {
  return {
    type: 'event_msg',
    timestamp,
    payload: { type: 'user_message', message: text },
  };
}

function codexTaskComplete(text, timestamp = '2026-05-17T10:01:01.000Z') {
  return {
    type: 'event_msg',
    timestamp,
    payload: { type: 'task_complete', last_agent_message: text, turn_id: 'turn-1' },
  };
}

function codexAssistant(text, timestamp = '2026-05-17T10:01:02.000Z') {
  return {
    type: 'response_item',
    timestamp,
    payload: {
      type: 'message',
      role: 'assistant',
      phase: 'final_answer',
      content: [{ type: 'output_text', text }],
    },
  };
}

test('bounded transcript reads return the newest rows across sources in chronological order', () => {
  withTempDb('ctm-transcript-store-bounded-', ({ dir, db }) => {
    const claudeFile = path.join(dir, 'claude.jsonl');
    const codexFile = path.join(dir, 'codex.jsonl');
    fs.writeFileSync(claudeFile,
      line(claudeUser('old-claude', '2026-05-17T10:00:00.000Z'))
      + line(claudeAssistant('newest-claude', '2026-05-17T10:04:00.000Z')));
    fs.writeFileSync(codexFile,
      line(codexUser('middle-codex', '2026-05-17T10:02:00.000Z'))
      + line(codexAssistant('new-codex', '2026-05-17T10:03:00.000Z')));
    ingestJsonlFile(db, { filePath: claudeFile, agentSessionId: 'claude-s', ctmSessionId: 'ctm-multi', provider: 'claude' });
    ingestJsonlFile(db, { filePath: codexFile, agentSessionId: 'codex-s', ctmSessionId: 'ctm-multi', provider: 'codex' });

    assert.deepEqual(
      loadTranscriptMessages(db, ['ctm-multi'], { maxRows: 2 }).map(message => message.text),
      ['new-codex', 'newest-claude'],
      'the bound applies globally by event time, not independently restarting source sequence numbers',
    );
  });
});

// The bounded read is the MAIN-THREAD fallback (server.js _loadTranscriptStoreMessagesForSession)
// taken whenever the off-thread read times out, so "bounded" has to mean bounded WORK, not just
// bounded rows. Written the obvious way (SELECT <cols> ... ORDER BY ... LIMIT ?), SQLite sorts every
// matching row — each carrying its full `content` — through a temp B-tree and only then drops all
// but maxRows. On a large production session, that blocked the primary's
// main loop for an extended span. Selecting ids first and fetching content only for the winners leaves
// `content` in its overflow pages: same rows, O(maxRows) content touched.
test('the bounded transcript read never drags message content through the sort', () => {
  withTempDb('ctm-transcript-store-bounded-work-', ({ dir, db }) => {
    const file = path.join(dir, 'big.jsonl');
    const body = 'x'.repeat(4096); // large enough to live in overflow pages
    let jsonl = '';
    for (let i = 0; i < 60; i++) {
      const ts = `2026-05-17T10:${String(i).padStart(2, '0')}:00.000Z`;
      jsonl += line(i % 2 ? claudeAssistant(`m${i}-${body}`, ts) : claudeUser(`m${i}-${body}`, ts));
    }
    fs.writeFileSync(file, jsonl);
    ingestJsonlFile(db, { filePath: file, agentSessionId: 'big-s', ctmSessionId: 'ctm-big', provider: 'claude' });

    const prepared = [];
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql) => { prepared.push(String(sql)); return originalPrepare(sql); };
    const bounded = loadTranscriptMessages(db, ['ctm-big'], { maxRows: 5 });
    db.prepare = originalPrepare;

    // Semantics unchanged: the newest maxRows rows, returned chronologically.
    const all = loadTranscriptMessages(db, ['ctm-big']);
    assert.deepEqual(
      bounded.map(m => m.text),
      all.slice(-5).map(m => m.text),
      'bounded read returns exactly the newest maxRows rows, in chronological order',
    );

    // …and it got there by sorting ids, not rows. Isolate the SELECT that the LIMIT actually
    // applies to (the innermost one) — its projection is what the temp B-tree has to carry.
    const limited = prepared.find(sql => /LIMIT \?/.test(sql));
    assert.ok(limited, 'the bounded read issues a LIMITed query');
    const limitAt = limited.indexOf('LIMIT ?');
    const limitedSelect = limited.slice(limited.lastIndexOf('SELECT', limitAt), limitAt);
    assert.ok(
      !/content/i.test(limitedSelect),
      `content must not be projected into the sort that feeds LIMIT — that is what makes the bound real. Got: ${limitedSelect.trim()}`,
    );
  });
});

test('transcript store ingests across sub-transaction chunk boundaries without dropping or duplicating events', () => {
  // The whole-file db.transaction() was observed holding the write lock ~20s on large
  // catch-ups; ingest now commits in bounded sub-transactions. Force one event per
  // transaction and drive budget-bounded slices to EOF. Verify every event lands exactly
  // once, the durable cursor advances, and a re-read is idempotent.
  withTempDb('ctm-transcript-store-chunk-', ({ dir, db }) => {
    const file = path.join(dir, 'session-chunk.jsonl');
    const rows = [];
    const expected = [];
    for (let i = 0; i < 6; i += 1) {
      rows.push(line(claudeUser(`prompt ${i}`, `2026-05-17T10:0${i}:00.000Z`)));
      rows.push(line(claudeAssistant(`answer ${i}`, `2026-05-17T10:0${i}:01.000Z`)));
      expected.push(`user:prompt ${i}`, `assistant:answer ${i}`);
    }
    fs.writeFileSync(file, rows.join(''));

    const result = ingestToEof(db, {
      filePath: file,
      agentSessionId: 'session-chunk',
      ctmSessionId: 'ctm-chunk',
      provider: 'claude',
      ingestChunkSize: 5,
      ingestMaxChunkBytes: 1, // a lone event always progresses, so this forces one per tx
    });
    assert.equal(result.inserted, 12, 'all 12 events inserted across chunk boundaries');
    assert.equal(result.partialLine, '', 'cursor advanced to end of file');
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-chunk']).map(m => `${m.role}:${m.text}`), expected);

    const reread = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'session-chunk',
      ctmSessionId: 'ctm-chunk',
      provider: 'claude',
      ingestChunkSize: 5,
      ingestMaxChunkBytes: 1,
    });
    assert.equal(reread.inserted, 0, 'idempotent re-read after chunked ingest inserts nothing');
  });
});

test('transcript store adaptive lock-hold keeps inserting every event when the chunk shrinks', () => {
  // The ingest loop adapts its chunk size at runtime (shrink after a slow lock-hold, grow
  // when cheap) to bound how long each transaction holds the cross-process write lock. Set an
  // aggressive MAX_HOLD so the shrink path is taken, and verify the loop arithmetic still
  // advances by the real slice length — every event lands exactly once, no drops/dupes, and a
  // re-read is idempotent. Guards the while-loop rewrite (advance by slice.length, not chunk).
  const prev = process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS;
  process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS = '0.0001'; // any real insert overruns → forces shrink to floor
  try {
    withTempDb('ctm-transcript-store-adaptive-', ({ dir, db }) => {
      const file = path.join(dir, 'session-adaptive.jsonl');
      const rows = [];
      const seen = new Set();
      for (let i = 0; i < 120; i += 1) {
        // Keep minutes/seconds valid (0-59); the count + idempotency assertions below don't
        // depend on ordering, only on every distinct event landing exactly once.
        const ts = `2026-05-17T${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`;
        rows.push(line(claudeUser(`prompt ${i}`, ts)));
        rows.push(line(claudeAssistant(`answer ${i}`, ts)));
      }
      fs.writeFileSync(file, rows.join(''));

      const result = ingestToEof(db, {
        filePath: file,
        agentSessionId: 'session-adaptive',
        ctmSessionId: 'ctm-adaptive',
        provider: 'claude',
        ingestBudgetMs: 60000, // callers cannot raise the 50ms hard cap; continuations converge
      });
      assert.equal(result.inserted, 240, 'all 240 events inserted across adaptive chunk boundaries');
      const got = loadTranscriptMessages(db, ['ctm-adaptive']).map(m => `${m.role}:${m.text}`);
      assert.equal(got.length, 240, 'exactly 240 rows persisted (no drops, no dupes)');
      for (const g of got) seen.add(g);
      assert.equal(seen.size, 240, 'every event is distinct (no duplicate rows)');

      const reread = ingestToEof(db, {
        filePath: file,
        agentSessionId: 'session-adaptive',
        ctmSessionId: 'ctm-adaptive',
        provider: 'claude',
        ingestBudgetMs: 60000,
      });
      assert.equal(reread.inserted, 0, 'idempotent re-read after adaptive ingest inserts nothing');
    });
  } finally {
    if (prev === undefined) delete process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS;
    else process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS = prev;
  }
});

test('transcript store statement-count budget shrinks the chunk even when holds are fast', () => {
  // A slice's SQL cost isn't just a function of its row/byte size (e.g. the canonical
  // commit kernel's dense reindex can emit statements proportional to the session's total
  // row count, not this slice's). MAX_HOLD_STATEMENTS is a companion trigger to the
  // time-based MAX_HOLD_MS: force it very low (disable the time trigger with MAX_HOLD_MS=0)
  // and verify the loop still converges correctly — every event lands exactly once, no
  // drops/dupes, idempotent re-read — while insertChunkStatements proves the shrink path
  // was actually taken (max stays near the floor-chunk cost, not the whole-file cost).
  // MAX_HOLD_MS only reads from the env var (no options fallback) — disable it so this
  // test isolates the new statement-count trigger.
  const prevHoldMs = process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS;
  process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS = '0';
  try {
    withTempDb('ctm-transcript-store-stmt-budget-', ({ dir, db }) => {
      const file = path.join(dir, 'session-stmt-budget.jsonl');
      const rows = [];
      for (let i = 0; i < 60; i += 1) {
        const ts = `2026-05-17T${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`;
        rows.push(line(claudeUser(`prompt ${i}`, ts)));
        rows.push(line(claudeAssistant(`answer ${i}`, ts)));
      }
      fs.writeFileSync(file, rows.join(''));

      // ingestJsonlFile itself is also budget-bounded per call (shouldYieldAfterChunk), so
      // draining to EOF takes several calls; aggregate insertChunkStatements across ALL of
      // them rather than relying on ingestToEof's last-result-only shape.
      const ingestOptions = {
        filePath: file,
        agentSessionId: 'session-stmt-budget',
        ctmSessionId: 'ctm-stmt-budget',
        provider: 'claude',
        ingestBudgetMs: 60000,
        ingestMaxHoldStatements: 1, // any real insert overruns → forces shrink every sub-transaction
      };
      let inserted = 0;
      let totalSamples = 0;
      let sawMultiSampleShrink = false;
      let result = null;
      let calls = 0;
      do {
        result = ingestJsonlFile(db, ingestOptions);
        inserted += Number(result.inserted || 0);
        totalSamples += result.insertChunkStatements.samples;
        // Within any single call that produced 2+ sub-transactions, the budget should have
        // pushed the LAST one to be no larger than the FIRST (shrink-or-hold, never grow,
        // since every real commit here overruns the 1-statement budget).
        if (result.insertChunkStatements.samples >= 2) {
          const { values } = result.insertChunkStatements;
          if (values[values.length - 1] <= values[0]) sawMultiSampleShrink = true;
        }
        calls += 1;
      } while (result.partial && calls < 100);
      assert.equal(result.partial, false, `ingest did not converge within 100 calls`);
      assert.equal(inserted, 120, 'all 120 events inserted across statement-budget chunk boundaries');
      const got = loadTranscriptMessages(db, ['ctm-stmt-budget']).map(m => `${m.role}:${m.text}`);
      assert.equal(got.length, 120, 'exactly 120 rows persisted (no drops, no dupes)');
      assert.equal(new Set(got).size, 120, 'every event is distinct (no duplicate rows)');
      // The statement budget must force MULTIPLE sub-transactions overall (never one
      // whole-file commit), and at least one call must show the shrink-not-grow behavior.
      assert.ok(totalSamples > calls,
        `expected multiple sub-transactions per call on average, got ${totalSamples} samples over ${calls} calls`);
      assert.ok(sawMultiSampleShrink,
        'expected at least one ingest call to shrink (not grow) its sub-transaction width under the statement budget');

      const reread = ingestJsonlFile(db, ingestOptions);
      assert.equal(reread.inserted, 0, 'idempotent re-read after statement-budget ingest inserts nothing');
    });
  } finally {
    if (prevHoldMs === undefined) delete process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS;
    else process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS = prevHoldMs;
  }
});

test('transcript store cold enrollment starts at byte zero', () => {
  withTempDb('ctm-transcript-store-tail-', ({ dir, db }) => {
    const file = path.join(dir, 'session-b.jsonl');
    fs.writeFileSync(file, [
      line(claudeUser('old prompt', '2026-05-17T09:00:00.000Z')),
      line(claudeAssistant('old answer', '2026-05-17T09:00:01.000Z')),
      line(claudeUser('latest prompt', '2026-05-17T10:00:00.000Z')),
      line(claudeAssistant('latest answer', '2026-05-17T10:00:01.000Z')),
    ].join(''));

    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'session-b',
      ctmSessionId: 'ctm-b',
      provider: 'claude',
    });

    assert.equal(result.resetReason, 'cold-full');
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-b']).map(m => m.text), [
      'old prompt',
      'old answer',
      'latest prompt',
      'latest answer',
    ]);
  });
});

test('transcript store parses Codex task completion without full conversation import', () => {
  withTempDb('ctm-transcript-store-codex-', ({ dir, db }) => {
    const threadId = '019dfd2d-1000-7000-8000-000000000001';
    const file = path.join(dir, `rollout-2026-05-17T10-00-00-${threadId}.jsonl`);
    fs.writeFileSync(file, [
      line(codexUser('implement transcript row store')),
      line(codexTaskComplete('row store implemented')),
    ].join(''));

    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: threadId,
      ctmSessionId: 'ctm-codex',
      provider: 'codex',
    });

    assert.equal(result.inserted, 2);
    const messages = loadTranscriptMessages(db, ['ctm-codex']);
    assert.deepEqual(messages.map(m => `${m.role}:${m.text}`), [
      'user:implement transcript row store',
      'assistant:row store implemented',
    ]);
    assert.equal(messages[1].metadata.finalSource, 'task_complete');
    assert.equal(messages[1].metadata.turnId, 'turn-1');
    assert.equal(messages[1].metadata.providerEventType, 'task_complete');
    assert.equal(messages[1].metadata.uuid.length, 40);
    assert.deepEqual(transcriptSourceIds(db, 'ctm-codex').sort(), ['ctm-codex', threadId].sort());
  });
});

test('transcript event FTS indexes ingested provider rows for DB-only search', () => {
  withTempDb('ctm-transcript-store-fts-', ({ dir, db }) => {
    const threadId = '019dfd2d-2000-7000-8000-000000000001';
    const file = path.join(dir, `rollout-2026-05-17T10-02-00-${threadId}.jsonl`);
    fs.writeFileSync(file, [
      line(codexUser('search should find the append-tail transcript index')),
      line(codexTaskComplete('append-tail transcript index is searchable')),
    ].join(''));

    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: threadId,
      ctmSessionId: 'ctm-search',
      provider: 'codex',
    });

    assert.equal(result.inserted, 2);
    const hits = ftsSearchTranscriptEvents(db, 'append-tail searchable', 10, { joiner: 'OR' });
    assert.equal(hits.length, 2);
    assert.deepEqual([...new Set(hits.map(row => row.session_id))], ['ctm-search']);
    assert.ok(hits.some(row => row.content.includes('append-tail transcript index')));
  });
});

test('transcript store skips Claude provider image metadata emitted as user rows', () => {
  withTempDb('ctm-transcript-store-image-meta-', ({ dir, db }) => {
    const file = path.join(dir, 'session-image-meta.jsonl');
    fs.writeFileSync(file, [
      line(claudeUser('Describe the attached screenshot')),
      line({
        ...claudeUser('[Image: original 400x3000, displayed at 267x2000. Multiply coordinates by 1.50 to map to original image.]', '2026-05-17T10:00:00.500Z'),
        isMeta: true,
      }),
      line(claudeUser('[Image: source: /Users/example-test/images/screenshot.png]', '2026-05-17T10:00:00.600Z')),
      line(claudeAssistant('The screenshot shows a mobile timeline.')),
    ].join(''));

    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'session-image-meta',
      ctmSessionId: 'ctm-image-meta',
      provider: 'claude',
    });

    assert.equal(result.inserted, 2);
    const messages = loadTranscriptMessages(db, ['ctm-image-meta']);
    assert.deepEqual(messages.map(m => `${m.role}:${m.text}`), [
      'user:Describe the attached screenshot',
      'assistant:The screenshot shows a mobile timeline.',
    ]);
  });
});

// A subagent prompt keeps its USER role and
// carries provenance 'subagent'. It is no longer re-roled to 'system' to keep it
// out of the prompt list -- the provenance is what does that, and the turn-start
// predicate reads it (see session-messages-page's isTurnStart test).
test('transcript store types Claude subagent task prompts as non-human user rows', () => {
  withTempDb('ctm-transcript-store-subagent-', ({ dir, db }) => {
    const subagentDir = path.join(dir, 'parent-session', 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    const file = path.join(subagentDir, 'agent-worker.jsonl');
    fs.writeFileSync(file, [
      line(claudeUser('De-flake a rendering spec in the worker checkout')),
      line(claudeAssistant('I fixed the test race.')),
    ].join(''));

    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'agent-worker',
      ctmSessionId: 'ctm-subagent-parent',
      provider: 'claude',
    });

    assert.equal(result.inserted, 2);
    const messages = loadTranscriptMessages(db, ['ctm-subagent-parent']);
    assert.deepEqual(messages.map(m => `${m.role}:${m.text}`), [
      'user:De-flake a rendering spec in the worker checkout',
      'assistant:I fixed the test race.',
    ]);
    assert.equal(messages[0].provenance, 'subagent');
    assert.equal(isTurnStart(messages[0]), false, 'a subagent prompt owns no human turn');
    assert.equal(messages[0].agentLabel, 'Subagent prompt');
    assert.equal(messages[0].metadata.sourceKind, 'subagent');
    assert.equal(messages[0].metadata.originalRole, 'user');
    assert.equal(messages[0].metadata.promptKind, 'subagent');
  });
});

// A task notification is CONTEXT, not noise -- it is stored as a
// non-human row instead of being dropped, so the conversation keeps what the
// model actually saw. It just never counts as a prompt.
test('transcript store types legacy Claude task notifications as non-human user rows', () => {
  withTempDb('ctm-transcript-store-task-note-', ({ dir, db }) => {
    const file = path.join(dir, 'session-task-note.jsonl');
    fs.writeFileSync(file, [
      line(claudeUser('<task-notification>Worker finished</task-notification>')),
      line(claudeUser('real follow-up prompt')),
    ].join(''));

    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'session-task-note',
      ctmSessionId: 'ctm-task-note',
      provider: 'claude',
    });

    assert.equal(result.inserted, 2);
    const noteMessages = loadTranscriptMessages(db, ['ctm-task-note']);
    assert.deepEqual(noteMessages.map(m => `${m.role}:${m.provenance}:${m.text}`), [
      'user:task_notification:<task-notification>Worker finished</task-notification>',
      'user:human:real follow-up prompt',
    ]);
    assert.equal(isTurnStart(noteMessages[0]), false);
    assert.equal(isTurnStart(noteMessages[1]), true);
  });
});

test('transcript event FTS backfills existing row-store events during migration', () => {
  withTempDb('ctm-transcript-store-fts-backfill-', ({ db }) => {
    ensureTranscriptTables(db, { skipFtsBackfill: true });
    db.prepare(`
      INSERT INTO transcript_events
        (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ctm-backfill',
      'agent-backfill',
      'codex',
      '/tmp/backfill.jsonl',
      0,
      'assistant',
      '2026-05-17T10:02:00.000Z',
      'existing transcript row should be searchable after migration',
      0,
      10,
      'hash-backfill',
      '{}'
    );

    ensureTranscriptTables(db);
    const hits = ftsSearchTranscriptEvents(db, 'existing searchable migration', 10, { joiner: 'OR' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session_id, 'ctm-backfill');
  });
});

test('transcript ingest indexes only the bounded inline preview for overflow rows', () => {
  withTempDb('ctm-transcript-store-fts-overflow-', ({ dir, db }) => {
    const file = path.join(dir, 'session-fts-overflow.jsonl');
    const fullText = `overflow marker ${'x'.repeat(384 * 1024)}`;
    fs.writeFileSync(file, line(claudeUser(fullText)));

    const originalPrepare = db.prepare.bind(db);
    const indexedPayloads = [];
    db.prepare = (sql) => {
      const statement = originalPrepare(sql);
      if (String(sql).trim() !== 'INSERT INTO transcript_events_fts(rowid, content) VALUES (?, ?)') {
        return statement;
      }
      return {
        run(...args) {
          indexedPayloads.push(String(args[1] || ''));
          return statement.run(...args);
        },
      };
    };
    try {
      const result = ingestToEof(db, {
        filePath: file,
        agentSessionId: 'session-fts-overflow',
        ctmSessionId: 'ctm-fts-overflow',
        provider: 'claude',
      });
      assert.equal(result.inserted, 1);
    } finally {
      db.prepare = originalPrepare;
    }

    const inline = db.prepare(
      'SELECT content FROM transcript_events WHERE ctm_session_id = ?',
    ).get('ctm-fts-overflow').content;
    assert.equal(indexedPayloads.length, 1);
    assert.equal(indexedPayloads[0], inline);
    assert.ok(Buffer.byteLength(indexedPayloads[0], 'utf8') <= 256 * 1024);
    assert.ok(Buffer.byteLength(fullText, 'utf8') > Buffer.byteLength(indexedPayloads[0], 'utf8'));
  });
});

test('transcript store resets safely after shrink and records the new file identity cursor', () => {
  withTempDb('ctm-transcript-store-shrink-', ({ dir, db }) => {
    const file = path.join(dir, 'session-d.jsonl');
    fs.writeFileSync(file, line(claudeUser('before shrink')) + line(claudeAssistant('before answer')));
    assert.equal(ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'session-d',
      ctmSessionId: 'ctm-d',
      provider: 'claude',
    }).inserted, 2);

    fs.writeFileSync(file, line(claudeUser('after shrink', '2026-05-17T11:00:00.000Z')));
    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'session-d',
      ctmSessionId: 'ctm-d',
      provider: 'claude',
    });
    assert.equal(result.resetReason, 'identity-reset-shrunk');
    assert.equal(result.inserted, 1);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-d']).map(m => m.text), [
      'before shrink',
      'before answer',
      'after shrink',
    ]);

    const cursor = db.prepare('SELECT offset, partial_line FROM transcript_files WHERE jsonl_path = ?').get(path.resolve(file));
    assert.equal(cursor.offset, fs.statSync(file).size);
    assert.equal(cursor.partial_line, '');
  });
});

test('transcript catch-up starts a bounded cold backfill at byte zero and drains to EOF', () => {
  withTempDb('ctm-transcript-store-catchup-', ({ dir, db }) => {
    const file = path.join(dir, 'session-e.jsonl');
    fs.writeFileSync(file, [
      line(claudeUser('ancient prompt', '2026-05-17T08:00:00.000Z')),
      line(claudeAssistant('ancient answer', '2026-05-17T08:00:01.000Z')),
      'x'.repeat(1024),
      '\n',
      line(claudeUser('recent prompt', '2026-05-17T12:00:00.000Z')),
      line(claudeAssistant('recent answer', '2026-05-17T12:00:01.000Z')),
    ].join(''));

    const catchup = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-e',
      filePaths: [file],
      maxBytesPerFile: 420,
    });

    assert.equal(catchup.coldBackfillFiles, 1);
    assert.ok(catchup.bytesRead <= 420);
    assert.equal(catchup.fileResults[0].generation, 1);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-e']).map(m => m.text), [
      'ancient prompt',
      'ancient answer',
    ]);

    for (let i = 0; i < 10; i += 1) {
      const cursor = db.prepare('SELECT offset, size FROM transcript_files WHERE jsonl_path = ?').get(path.resolve(file));
      if (Number(cursor?.offset || 0) >= Number(cursor?.size || 0)) break;
      catchUpTranscriptFiles(db, {
        sessionId: 'ctm-e',
        filePaths: [file],
        maxBytesPerFile: 420,
      });
    }
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-e']).map(m => m.text), [
      'ancient prompt',
      'ancient answer',
      'recent prompt',
      'recent answer',
    ]);

    const merged = mergeMessageLists(
      [{ role: 'user', text: 'stale prompt', timestamp: '2026-05-17T07:00:00.000Z' }],
      loadTranscriptMessages(db, ['ctm-e'])
    );
    assert.deepEqual(merged.map(m => m.text), [
      'stale prompt', 'ancient prompt', 'ancient answer', 'recent prompt', 'recent answer',
    ]);
  });
});

test('transcript catch-up skips durable hard ingest failures until the file changes', () => {
  withTempDb('ctm-transcript-store-hard-failure-', ({ dir, db }) => {
    const file = path.join(dir, 'session-hard.jsonl');
    fs.writeFileSync(file, line(claudeUser('before hard failure')));
    const initialStat = fs.statSync(file);
    markTranscriptFileError(
      db,
      file,
      new Error('Cannot create a string longer than 0x1fffffe8 characters'),
      {
        agentSessionId: 'session-hard',
        ctmSessionId: 'ctm-hard',
        provider: 'claude',
        stat: initialStat,
      },
    );

    const skipped = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-hard',
      filePaths: [file],
    });
    assert.equal(skipped.hardFailureSkipped, 1);
    assert.equal(skipped.failed, 0);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-hard']).map(m => m.text), []);

    fs.appendFileSync(file, line(claudeAssistant('after file changed', '2026-05-17T10:00:02.000Z')));
    const retried = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-hard',
      filePaths: [file],
    });
    assert.equal(retried.hardFailureSkipped, 0);
    assert.equal(retried.failed, 0);
    assert.equal(retried.inserted, 2);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-hard']).map(m => m.text), [
      'before hard failure',
      'after file changed',
    ]);
  });
});

test('transcript catch-up file budget advances past already-current files', () => {
  withTempDb('ctm-transcript-store-file-budget-', ({ dir, db }) => {
    const firstFile = path.join(dir, 'session-file-budget-a.jsonl');
    const secondFile = path.join(dir, 'session-file-budget-b.jsonl');
    fs.writeFileSync(firstFile, line(claudeUser('first file prompt')));
    fs.writeFileSync(secondFile, line(claudeUser('second file prompt')));

    const first = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-file-budget',
      filePaths: [firstFile, secondFile],
      maxFilesPerRun: 1,
      ingestBudgetMs: 60000,
    });
    assert.equal(first.partial, true);
    assert.equal(first.filesProcessed, 1);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-file-budget']).map(m => m.text), [
      'first file prompt',
    ]);

    const second = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-file-budget',
      filePaths: [firstFile, secondFile],
      maxFilesPerRun: 1,
      ingestBudgetMs: 60000,
    });
    assert.equal(second.filesProcessed, 1);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-file-budget']).map(m => m.text), [
      'first file prompt',
      'second file prompt',
    ]);
  });
});

// Coverage for the background conversation-import slice budget (api-prompts.js
// _conversationImportSliceBudgetMs / CTM_CONVERSATION_IMPORT_SLICE_BUDGET_MS), which
// importConversationSources threads down as catchUpTranscriptFiles' catchUpBudgetMs. This proves
// the two budgets it relies on (catchUpBudgetMs at this level, ingestBudgetMs one level down)
// still stop a giant cold source mid-file and durably resume it — exactly the shape of a giant
// Codex rollout being force-crawled in the background without ever finishing one call.
test('catchUpTranscriptFiles stops a giant cold source mid-file under a tight slice budget and resumes to completion', () => {
  withTempDb('ctm-transcript-store-slice-budget-', ({ dir, db }) => {
    // The asserted bound is the default CHUNK=50-row slice
    // (calls > 1, first-slice inserted < MESSAGE_COUNT) — 120 crosses it with 3 resumed calls
    // instead of 8, matching the 120-row convention already used elsewhere in this file.
    const MESSAGE_COUNT = 120;
    const file = path.join(dir, 'giant-cold.jsonl');
    let content = '';
    for (let i = 0; i < MESSAGE_COUNT; i += 1) {
      const minute = String(Math.floor(i / 60)).padStart(2, '0');
      const second = String(i % 60).padStart(2, '0');
      content += line(claudeUser(`giant prompt ${i}`, `2026-05-17T10:${minute}:${second}.000Z`));
    }
    fs.writeFileSync(file, content);
    const fileSize = fs.statSync(file).size;

    const options = {
      sessionId: 'ctm-giant-cold',
      filePaths: [file],
      providerByAgentId: { 'giant-cold': 'claude' },
      // ingestBudgetMs:0 is the deterministic "stop after exactly one chunk" contract (see the
      // 'ingest stops at the time budget' test above) — this is what actually forces a mid-file
      // stop (catchUpTranscriptFiles does not thread a custom chunk size down, so the chunk is
      // the default CHUNK=50 rows). catchUpBudgetMs is set generously here so the OUTER per-call
      // wrapper doesn't also cut the call short before ingestJsonlFile even runs; it is the
      // parameter importConversationSources now computes from priority and threads into this
      // same call.
      ingestBudgetMs: 0,
      catchUpBudgetMs: 60_000,
    };

    const first = catchUpTranscriptFiles(db, options);
    assert.equal(first.partial, true, 'a giant cold file must not complete in a single slice');
    assert.ok(first.inserted > 0 && first.inserted < MESSAGE_COUNT, 'first slice made forward progress without finishing');
    const firstOffset = Number(first.fileResults[0]?.offset || 0);
    assert.ok(firstOffset > 0 && firstOffset < fileSize, 'byte cursor advanced partway through the file, not to EOF');

    let result = first;
    let totalInserted = first.inserted;
    let calls = 1;
    while (result.partial) {
      result = catchUpTranscriptFiles(db, options);
      totalInserted += result.inserted;
      calls += 1;
      if (calls > 200) throw new Error('did not converge — suspected stall');
    }
    assert.ok(calls > 1, 'expected multiple resumed calls, not one giant slice');
    assert.equal(totalInserted, MESSAGE_COUNT, 'every message ingested exactly once across resumed calls');
    const cursor = db.prepare('SELECT offset FROM transcript_files WHERE jsonl_path = ?').get(path.resolve(file));
    assert.equal(cursor.offset, fileSize, 'cursor durably lands at EOF');
    assert.deepEqual(
      loadTranscriptMessages(db, ['ctm-giant-cold']).map(m => m.text),
      Array.from({ length: MESSAGE_COUNT }, (_, i) => `giant prompt ${i}`),
    );

    // A further call is a clean no-op (idempotent resume contract).
    const again = catchUpTranscriptFiles(db, options);
    assert.equal(again.inserted, 0);
    assert.equal(again.partial, false);
  });
});

test('transcript catch-up honors zero-yield ingest cooldown', () => {
  withTempDb('ctm-transcript-store-cooldown-', ({ dir, db }) => {
    const file = path.join(dir, 'session-cooldown.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', cwd: '/tmp/project' })}\n`);
    let skip = false;
    const decisions = [];
    const ingestCooldown = {
      shouldSkip(filePath) {
        assert.equal(filePath, path.resolve(file));
        return skip;
      },
      recordResult(filePath, result) {
        assert.equal(filePath, path.resolve(file));
        decisions.push({ inserted: result.inserted, bytesRead: result.bytesRead });
        return { cooling: result.inserted === 0 && result.bytesRead > 0 };
      },
    };

    const first = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-cooldown',
      filePaths: [file],
      ingestCooldown,
    });
    assert.equal(first.inserted, 0);
    assert.equal(first.cooldownSkipped, 0);
    assert.deepEqual(decisions, [{ inserted: 0, bytesRead: fs.statSync(file).size }]);

    skip = true;
    const second = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-cooldown',
      filePaths: [file],
      ingestCooldown,
    });
    assert.equal(second.cooldownSkipped, 1);
    assert.equal(second.bytesRead, 0);
  });
});

test('transcript catch-up keeps draining an incomplete giant JSONL line without cooldown', () => {
  withTempDb('ctm-transcript-store-partial-cooldown-', ({ dir, db }) => {
    const file = path.join(dir, 'session-partial-cooldown.jsonl');
    fs.writeFileSync(file, line(claudeAssistant('x'.repeat(2048), '2026-05-17T10:00:02.000Z')));
    const ingestCooldown = createIngestCooldown({ baseMs: 60_000, now: () => 1_000 });

    const first = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-partial-cooldown',
      filePaths: [file],
      maxBytesPerFile: 128,
      largeFileThresholdBytes: 1024 * 1024,
      ingestCooldown,
    });
    assert.equal(first.inserted, 0);
    assert.equal(first.bytesRead, 128);
    assert.equal(first.cooldownSkipped, 0);

    const second = catchUpTranscriptFiles(db, {
      sessionId: 'ctm-partial-cooldown',
      filePaths: [file],
      maxBytesPerFile: 128,
      largeFileThresholdBytes: 1024 * 1024,
      ingestCooldown,
    });
    assert.equal(second.cooldownSkipped, 0, 'partial-line progress stays eligible on the next scan tick');
    assert.equal(second.bytesRead, 128);
  });
});

// Regression for the input-hang freeze: the importer is a low-priority background citizen —
// one ingest call must never hold the db-owner worker (and its write-lock claims) past its
// time budget. With the budget elapsed it stops at a chunk boundary, persists the cursor at
// the last ingested message's absolute byteEnd (partial:true), and the next call resumes
// exactly there — same safety as the supported crash-between-chunks case.
test('ingest stops at the time budget with a resumable cursor and completes across slices', () => {
  withTempDb('ctm-transcript-store-budget-', ({ dir, db }) => {
    const file = path.join(dir, 'session-budget.jsonl');
    let content = '';
    for (let i = 0; i < 120; i++) content += line(claudeUser(`prompt ${i}`));
    fs.writeFileSync(file, content);
    const fileSize = fs.statSync(file).size;
    // ingestBudgetMs: 0 → deterministic: budget elapses after the first chunk.
    const opts = {
      filePath: file,
      agentSessionId: 'budget-s',
      ctmSessionId: 'budget-c',
      provider: 'claude',
      ingestChunkSize: 25,
      ingestBudgetMs: 0,
    };

    const first = ingestJsonlFile(db, opts);
    assert.equal(first.partial, true, 'budget elapsed → partial slice');
    assert.equal(first.parsed, 25, 'exactly one chunk processed');
    assert.equal(first.inserted, 25);
    assert.ok(first.offset > 0 && first.offset < fileSize, 'cursor persisted mid-file');

    // Resume slice by slice until the file completes; no row lost, none duplicated.
    let res = first;
    let totalInserted = first.inserted;
    let guard = 0;
    while (res.partial && guard++ < 20) {
      res = ingestJsonlFile(db, opts);
      totalInserted += res.inserted;
    }
    assert.equal(res.partial, false, 'final slice completes');
    assert.equal(totalInserted, 120, 'every message ingested exactly once');
    assert.equal(res.offset, fileSize, 'cursor lands at EOF');
    const count = db.prepare("SELECT COUNT(*) AS c FROM transcript_events WHERE agent_session_id = 'budget-s'").get().c;
    assert.equal(count, 120);

    // A re-run from the final cursor is a no-op (idempotent).
    const again = ingestJsonlFile(db, opts);
    assert.equal(again.inserted, 0);
    assert.equal(again.partial || false, false);
  });
});

test('default ingest budget does not truncate a normal-size ingest', () => {
  withTempDb('ctm-transcript-store-budget-default-', ({ dir, db }) => {
    const file = path.join(dir, 'session-normal.jsonl');
    fs.writeFileSync(file, line(claudeUser('p1')) + line(claudeAssistant('a1')) + line(claudeUser('p2')));
    const result = ingestJsonlFile(db, {
      filePath: file,
      agentSessionId: 'normal-s',
      ctmSessionId: 'normal-c',
      provider: 'claude',
    });
    assert.equal(result.partial || false, false);
    assert.equal(result.inserted, 3);
    assert.equal(result.offset, fs.statSync(file).size);
  });
});

test('ingest bounds chunk transactions by BYTES so giant messages cannot form one monster write-lock txn', () => {
  // Regression: the row-store migration chunked purely by row count (250). Giant messages
  // (~100KB+ each) meant a 250-row transaction was many MB, holding the write lock 7s+ and
  // degrading the db-owner worker. ingestJsonlFile now caps each chunk by estimated bytes.
  const { estimateMessageBytes } = require('../lib/transcript-ingest-chunker');
  withTempDb('ctm-transcript-store-bytecap-', ({ dir, db }) => {
    const file = path.join(dir, 'session-big.jsonl');
    const big = 'x'.repeat(3 * 1024); // ~3KB per message
    const rows = [];
    const expected = [];
    for (let i = 0; i < 6; i += 1) {
      rows.push(line(claudeUser(`${big}-u${i}`, `2026-05-17T10:0${i}:00.000Z`)));
      rows.push(line(claudeAssistant(`${big}-a${i}`, `2026-05-17T10:0${i}:01.000Z`)));
      expected.push(`user:${big}-u${i}`, `assistant:${big}-a${i}`);
    }
    fs.writeFileSync(file, rows.join(''));

    // Spy on the chunk transaction runnable to capture each committed slice's byte size.
    const realTxn = db.transaction.bind(db);
    const sliceBytes = [];
    db.transaction = (fn) => {
      const runnable = realTxn(fn);
      const wrapped = (input) => {
        const slice = Array.isArray(input) ? input : input?.slice;
        if (Array.isArray(slice)) sliceBytes.push(slice.reduce((s, m) => s + estimateMessageBytes(m), 0));
        return runnable(input);
      };
      return wrapped;
    };

    const MAX_BYTES = 8 * 1024; // ~2 of the ~3KB messages per chunk
    const result = ingestToEof(db, {
      filePath: file,
      agentSessionId: 'session-big',
      ctmSessionId: 'ctm-big',
      provider: 'claude',
      ingestChunkSize: 250,        // row cap alone would put all 12 giant msgs in ONE txn
      ingestMaxChunkBytes: MAX_BYTES,
      ingestBudgetMs: 60000,       // clamped to 50ms; helper drives every continuation
    });
    db.transaction = realTxn; // restore

    // No data loss: every giant message landed, in order.
    assert.equal(result.inserted, 12);
    assert.deepEqual(loadTranscriptMessages(db, ['ctm-big']).map(m => `${m.role}:${m.text}`), expected);

    // The fix: no single committed transaction exceeded the byte budget — proving giant
    // messages no longer pile into one multi-second write-lock hold.
    assert.ok(sliceBytes.length >= 6, `expected many small chunks, got ${sliceBytes.length}`);
    assert.ok(Math.max(...sliceBytes) <= MAX_BYTES, `a chunk exceeded the byte cap: ${Math.max(...sliceBytes)}`);

    // Idempotent re-read.
    const reread = ingestToEof(db, {
      filePath: file, agentSessionId: 'session-big', ctmSessionId: 'ctm-big', provider: 'claude',
    });
    assert.equal(reread.inserted, 0);
  });
});

// ===========================================================================
// Merged from tests-integration/transcript-store-r3.test.js (part of the
// transcript-store {,-r3,-rekey,-shadow,-selflink-heal} 5 → 1 merge).
// Reuses this file's own
// withTempDb() verbatim; claudeLine() below is r3's own line-builder (kept
// distinctly named — it differs from rekey's claudeLine() below, renamed to
// rekeyClaudeLine to avoid a silent clobber).
// ===========================================================================

function claudeLine(type, text, timestamp) {
  return `${JSON.stringify({
    type,
    timestamp,
    message: { role: type, content: [{ type: 'text', text }] },
  })}\n`;
}

test('initial ingest chunk policy is independent of historical file size', () => {
  const { initialIngestChunkSize } = require('../lib/transcript-ingest-policy');
  assert.equal(initialIngestChunkSize({ configuredChunk: 80, fileSize: 100 * 1024 * 1024 }), 80);
  assert.equal(initialIngestChunkSize({ configuredChunk: 80, fileSize: 1024 }), 80);
  assert.equal(initialIngestChunkSize({
    configuredChunk: 80,
    fileSize: 100 * 1024 * 1024,
    persistedChunk: 25,
  }), 25);
});

test('one-slice cold start persists the configured chunk quantum', () => {
  withTempDb('ctm-cold-chunk-', ({ dir, db }) => {
    const file = path.join(dir, 'cold-giant.jsonl');
    fs.writeFileSync(file, Array.from({ length: 80 }, (_, index) => claudeLine(
      index % 2 === 0 ? 'user' : 'assistant',
      `cold row ${index}`,
      `2026-07-16T00:03:${String(index).padStart(2, '0')}.000Z`,
    )).join(''));
    const priorHold = process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS;
    process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS = '100000';
    try {
      const result = transcriptStore.ingestJsonlFile(db, {
        filePath: file,
        agentSessionId: 'cold-chunk-agent',
        ctmSessionId: 'cold-chunk-session',
        provider: 'claude',
        ingestChunkSize: 40,
        ingestMaxChunkBytes: 1024 * 1024,
        ingestBudgetMs: 0,
      });
      assert.equal(result.partial, true);
      assert.equal(result.parsed, 40);
      assert.equal(
        db.prepare('SELECT ingest_chunk_size FROM transcript_files WHERE jsonl_path=?').get(file).ingest_chunk_size,
        40,
        'the cursor commit stores the configured next-dispatch quantum',
      );
    } finally {
      if (priorHold === undefined) delete process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS;
      else process.env.CTM_TRANSCRIPT_INGEST_MAX_HOLD_MS = priorHold;
    }
  });
});

// ===========================================================================
// Merged from tests-integration/transcript-store-rekey.test.js.
// Regression tests for the transcript ingest-cursor rekey: when the SAME
// physical transcript is reached via a NEW absolute path (symlink/
// relocation/CODEX_HOME or CTM_CODEX_SESSIONS_DIR change), ingestion must
// resume from the recorded offset instead of cold re-reading the whole
// rollout, and must not strand an orphan transcript_files row — WITHOUT
// collapsing a genuinely different file (.jsonl.bak). Reuses this file's
// own withTempDb(); rekeyClaudeLine/writeTranscript/fileRows/eventCount are
// this source file's own helpers (claudeLine renamed to avoid colliding
// with r3's differently-shaped claudeLine() above).
// ===========================================================================

function rekeyClaudeLine(role, text, ts) {
  const entry = role === 'user'
    ? { type: 'user', timestamp: ts, cwd: '/tmp/p', message: { role: 'user', content: [{ type: 'text', text }] } }
    : { type: 'assistant', timestamp: ts, parentUuid: 'p', message: { role: 'assistant', content: [{ type: 'text', text }] } };
  return JSON.stringify(entry) + '\n';
}

function writeTranscript(filePath, turns) {
  let body = '';
  let i = 0;
  for (const t of turns) {
    body += rekeyClaudeLine('user', t.u, `2026-05-17T10:00:${String(i).padStart(2, '0')}.000Z`);
    body += rekeyClaudeLine('assistant', t.a, `2026-05-17T10:00:${String(i + 1).padStart(2, '0')}.000Z`);
    i += 2;
  }
  fs.writeFileSync(filePath, body);
}

function fileRows(db) {
  return db.prepare('SELECT jsonl_path, agent_session_id, dev, ino, offset FROM transcript_files ORDER BY jsonl_path').all();
}
function eventCount(db, sid) {
  return db.prepare('SELECT COUNT(*) AS n FROM transcript_events WHERE agent_session_id = ?').get(sid).n;
}

test('rename (same inode, new path) resumes the cursor with no re-read and no orphan row', () => {
  withTempDb('ctm-rekey-rename-', ({ dir, db }) => {
    const SID = 'sid-rename-001';
    const a = path.join(dir, 'rollout-a.jsonl');
    writeTranscript(a, [{ u: 'first prompt', a: 'first answer' }]);

    const r1 = ingestJsonlFile(db, { filePath: a, agentSessionId: SID, provider: 'claude' });
    assert.equal(r1.inserted, 2, 'first ingest inserts both events');
    const sizeA = fs.statSync(a).size;
    let rows = fileRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].jsonl_path, a);
    assert.equal(rows[0].offset, sizeA);

    // Relocate the file to a new path, preserving the inode (mv within same fs).
    const b = path.join(dir, 'rollout-b.jsonl');
    fs.renameSync(a, b);

    const r2 = ingestJsonlFile(db, { filePath: b, agentSessionId: SID, provider: 'claude' });
    assert.equal(r2.skipped, true, 'caught up — no content re-read');
    assert.equal(r2.inserted || 0, 0, 'no events re-inserted');

    rows = fileRows(db);
    assert.equal(rows.length, 1, 'exactly one cursor row — old path was rekeyed, not orphaned');
    assert.equal(rows[0].jsonl_path, b, 'cursor PRIMARY KEY moved to the new path');
    assert.equal(rows[0].offset, sizeA, 'offset preserved across the rekey');
    assert.equal(eventCount(db, SID), 2, 'no duplicate events');
  });
});

test('append after relocation resumes incrementally (reads only the new tail)', () => {
  withTempDb('ctm-rekey-append-', ({ dir, db }) => {
    const SID = 'sid-append-002';
    const a = path.join(dir, 'a.jsonl');
    writeTranscript(a, [{ u: 'p1', a: 'a1' }]);
    ingestJsonlFile(db, { filePath: a, agentSessionId: SID, provider: 'claude' });
    const sizeA = fs.statSync(a).size;

    // Relocate (same inode) then append a second turn.
    const b = path.join(dir, 'b.jsonl');
    fs.renameSync(a, b);
    fs.appendFileSync(b,
      rekeyClaudeLine('user', 'p2', '2026-05-17T10:05:00.000Z') +
      rekeyClaudeLine('assistant', 'a2', '2026-05-17T10:05:01.000Z'));
    const sizeB = fs.statSync(b).size;

    const r2 = ingestJsonlFile(db, { filePath: b, agentSessionId: SID, provider: 'claude' });
    assert.equal(r2.inserted, 2, 'only the appended turn is parsed');
    assert.equal(r2.bytesRead, sizeB - sizeA, 'only the tail bytes were read, not the whole file');

    const rows = fileRows(db);
    assert.equal(rows.length, 1, 'single cursor row at the new path');
    assert.equal(rows[0].jsonl_path, b);
    assert.equal(rows[0].offset, sizeB);
    assert.equal(eventCount(db, SID), 4, 'all four events, none duplicated');
  });
});

test('a different file (.jsonl.bak, different inode) is NOT rekeyed/collapsed', () => {
  withTempDb('ctm-rekey-bak-', ({ dir, db }) => {
    const SID = 'sid-bak-003';
    const live = path.join(dir, 'rollout.jsonl');
    writeTranscript(live, [{ u: 'live prompt', a: 'live answer' }]);
    ingestJsonlFile(db, { filePath: live, agentSessionId: SID, provider: 'claude' });
    const liveOffset = fileRows(db)[0].offset;

    // A sibling .bak: a SEPARATE file (own inode) with DISTINCT content but the
    // same session id. It must ingest as its own cursor row, not steal the live one.
    const bak = path.join(dir, 'rollout.jsonl.bak');
    writeTranscript(bak, [{ u: 'bak prompt', a: 'bak answer' }]);
    assert.notEqual(fs.statSync(bak).ino, fs.statSync(live).ino, 'sanity: different inodes');

    const r = ingestJsonlFile(db, { filePath: bak, agentSessionId: SID, provider: 'claude' });
    assert.equal(r.inserted, 2, 'distinct content ingests fresh (not deduped away)');

    const rows = fileRows(db);
    assert.equal(rows.length, 2, 'two distinct cursor rows — no collapse');
    const liveRow = rows.find(x => x.jsonl_path === live);
    assert.ok(liveRow, 'live cursor row still present');
    assert.equal(liveRow.offset, liveOffset, 'live cursor untouched');
    assert.equal(eventCount(db, SID), 4, 'both files contributed their events');
  });
});

test('different agent_session_id cold-ingests independently (no cross-session rekey)', () => {
  withTempDb('ctm-rekey-distinct-', ({ dir, db }) => {
    const a = path.join(dir, 'one.jsonl');
    writeTranscript(a, [{ u: 'u', a: 'a' }]);
    ingestJsonlFile(db, { filePath: a, agentSessionId: 'sid-A', provider: 'claude' });
    const b = path.join(dir, 'two.jsonl');
    writeTranscript(b, [{ u: 'u', a: 'a' }]);
    const r = ingestJsonlFile(db, { filePath: b, agentSessionId: 'sid-B', provider: 'claude' });
    assert.equal(r.inserted, 2);
    assert.equal(fileRows(db).length, 2, 'two independent cursor rows');
  });
});

test('rekey helper returns null when the current file has no dev/ino identity', () => {
  withTempDb('ctm-rekey-guard-', ({ dir, db }) => {
    const SID = 'sid-guard-005';
    const a = path.join(dir, 'a.jsonl');
    writeTranscript(a, [{ u: 'u', a: 'a' }]);
    ingestJsonlFile(db, { filePath: a, agentSessionId: SID, provider: 'claude' });

    // Identity unknown for the incoming file → must never rekey (would risk a wrong match).
    const out = rekeyTranscriptCursorToNewPath(db, {
      agentSessionId: SID,
      stat: { dev: '', ino: '' },
      newPath: path.join(dir, 'b.jsonl'),
    });
    assert.equal(out, null);
    // The original row is untouched.
    const rows = fileRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].jsonl_path, a);
  });
});

test('rekey helper returns null when no prior row shares the (session, dev, ino)', () => {
  withTempDb('ctm-rekey-nomatch-', ({ dir, db }) => {
    const SID = 'sid-nomatch-006';
    const a = path.join(dir, 'a.jsonl');
    writeTranscript(a, [{ u: 'u', a: 'a' }]);
    ingestJsonlFile(db, { filePath: a, agentSessionId: SID, provider: 'claude' });
    const st = fs.statSync(a);

    // Same dev/ino but a DIFFERENT session id → no match, no rekey.
    const out = rekeyTranscriptCursorToNewPath(db, {
      agentSessionId: 'other-session',
      stat: { dev: st.dev, ino: st.ino },
      newPath: path.join(dir, 'b.jsonl'),
    });
    assert.equal(out, null);
    assert.equal(fileRows(db).length, 1);
    assert.equal(fileRows(db)[0].jsonl_path, a, 'original PK unchanged');
  });
});

// ===========================================================================
// Merged from tests-integration/transcript-store-selflink-heal.test.js
// Regression: a RESUMED codex session has one ctm_session_id
// but many rollout ids. The historical hot-path ingest keyed transcript rows
// by the rollout's own agent_session_id (self-link), splitting the
// session's Conv tab into orphaned buckets. These tests pin the canonical
// keying (resolve owner via agent_sessions) + heal-on-ingest + one-shot
// repair. This section deliberately does NOT use this file's withTempDb()/
// tempDb.cloneDb() (a full CTM db skeleton) — its own withDb() below is a
// lighter-weight raw better-sqlite3 db with a minimal hand-rolled
// agent_sessions table, which is the source file's actual (materially
// different, not just renamed) setup; forcing it onto cloneDb would change
// what these tests exercise, so it is kept as its own helper.
// ===========================================================================

function withDb(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-selflink-'));
  const db = new Database(path.join(tmp, 'tm.db'));
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY,
    ctm_session_id TEXT
  );`);
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  try {
    fn(db, tmp);
  } finally {
    try { db.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeRollout(tmp, rolloutId, lines) {
  const p = path.join(tmp, `rollout-${rolloutId}.jsonl`);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

// A user+assistant exchange in claude transcript shape. The keying logic under test is
// provider-agnostic; claude lines parse deterministically through messageFromEntry.
function exchange(tag) {
  return [
    { type: 'user', message: { role: 'user', content: `prompt ${tag}` }, timestamp: '2026-06-13T10:00:00.000Z', uuid: `u-${tag}` },
    { type: 'assistant', message: { role: 'assistant', content: `answer ${tag}` }, timestamp: '2026-06-13T10:00:01.000Z' },
  ];
}
function appendExchange(file, tag) {
  fs.appendFileSync(file, exchange(tag).map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function eventsForCtm(db, ctmId) {
  return db.prepare('SELECT seq, role, content, ctm_session_id, agent_session_id FROM transcript_events WHERE ctm_session_id = ? ORDER BY seq').all(ctmId);
}

test('resolveOwningCtmSessionId returns the agent_sessions owner, or empty when unmapped', () => {
  withDb((db) => {
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run('rollout-A', 'ctm-1');
    assert.strictEqual(resolveOwningCtmSessionId(db, 'rollout-A'), 'ctm-1');
    assert.strictEqual(resolveOwningCtmSessionId(db, 'rollout-unknown'), '');
    assert.strictEqual(resolveOwningCtmSessionId(db, ''), '');
  });
});

test('ingest keys transcript rows by the owning ctm_session_id, NOT the rollout id (self-link)', () => {
  withDb((db, tmp) => {
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run('019dfNEW', 'ctm-real');
    const file = writeRollout(tmp, '019dfNEW', exchange('x'));
    // Caller passes the historical self-link hint — ingest must override it via agent_sessions.
    const res = ingestJsonlFile(db, { filePath: file, agentSessionId: '019dfNEW', ctmSessionId: '019dfNEW', provider: 'claude' });
    assert.ok(res.inserted >= 2, `expected >=2 inserted, got ${res.inserted}`);
    assert.strictEqual(eventsForCtm(db, '019dfNEW').length, 0, 'no rows should be self-linked');
    assert.ok(eventsForCtm(db, 'ctm-real').length >= 2, 'rows keyed to the real ctm session');
    const tf = db.prepare('SELECT ctm_session_id FROM transcript_files WHERE agent_session_id = ?').get('019dfNEW');
    assert.strictEqual(tf.ctm_session_id, 'ctm-real');
  });
});

test('first-import race: self-link bootstrap, then heal-on-ingest re-keys once the owner appears', () => {
  withDb((db, tmp) => {
    // Owner mapping not written yet (codex rollout seen before _importCodexSessionFile).
    const file = writeRollout(tmp, '019dfRACE', exchange('a'));
    const r1 = ingestJsonlFile(db, { filePath: file, agentSessionId: '019dfRACE', ctmSessionId: '019dfRACE', provider: 'claude' });
    assert.ok(r1.inserted >= 2);
    // Bootstrap self-link is expected while no owner exists.
    assert.ok(eventsForCtm(db, '019dfRACE').length >= 2, 'bootstrap self-link before owner known');

    // Now the mapping is written, and the file grows (resume continues).
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run('019dfRACE', 'ctm-owner');
    appendExchange(file, 'b');
    const r2 = ingestJsonlFile(db, { filePath: file, agentSessionId: '019dfRACE', ctmSessionId: '019dfRACE', provider: 'claude' });
    assert.ok(r2.inserted >= 2);

    // Heal-on-ingest must have re-keyed the bootstrap rows AND the new ones to the owner.
    assert.strictEqual(eventsForCtm(db, '019dfRACE').length, 0, 'no orphaned self-linked rows remain');
    assert.ok(eventsForCtm(db, 'ctm-owner').length >= 4, 'all rows now under the owner');
    const tf = db.prepare('SELECT ctm_session_id FROM transcript_files WHERE agent_session_id = ?').get('019dfRACE');
    assert.strictEqual(tf.ctm_session_id, 'ctm-owner');
  });
});

test('healSelfLinkedTranscriptRows only touches still-self-linked rows for that rollout', () => {
  withDb((db) => {
    // Seed: one self-linked row (orphan) + one already-correct row for the SAME rollout +
    // an unrelated session's row that must be left alone.
    db.prepare('INSERT INTO transcript_events (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json, turn_ordinal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('R1', 'R1', 'codex', '/x', 0, 'user', '', 'orphan', 0, 1, 'h1', '{}', 1);
    db.prepare('INSERT INTO transcript_events (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json, turn_ordinal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('ctm-real', 'R1', 'codex', '/x', 1, 'assistant', '', 'already-correct', 1, 2, 'h2', '{}', 1);
    db.prepare('INSERT INTO transcript_events (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json, turn_ordinal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('other', 'other', 'codex', '/y', 0, 'user', '', 'unrelated', 0, 1, 'h3', '{}', 1);

    const res = healSelfLinkedTranscriptRows(db, 'R1', 'ctm-real');
    assert.strictEqual(res.events, 1, 'only the single self-linked R1 row re-keyed');
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='ctm-real'").get().c, 2);
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='R1'").get().c, 0);
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='other'").get().c, 1, 'unrelated session untouched');
  });
});

test('healSelfLinkedTranscriptRows is a no-op when owner == agent id (e.g. claude where ctm id IS the uuid)', () => {
  withDb((db) => {
    db.prepare('INSERT INTO transcript_events (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json, turn_ordinal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('claude-uuid', 'claude-uuid', 'claude', '/c', 0, 'user', '', 'hi', 0, 1, 'h1', '{}', 1);
    const res = healSelfLinkedTranscriptRows(db, 'claude-uuid', 'claude-uuid');
    assert.deepStrictEqual(res, { files: 0, events: 0 });
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='claude-uuid'").get().c, 1);
  });
});

test('healSelfLinkedTranscriptKeys: one-shot sweep re-keys idle orphaned sessions, idempotent on re-run', () => {
  withDb((db) => {
    // Two resumed codex sessions, each self-linked in BOTH tables; agent_sessions knows the owners.
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?,?)').run('rollA', 'ctmA');
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?,?)').run('rollB', 'ctmB');
    // A correctly-keyed session that must not be disturbed.
    db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?,?)').run('rollC', 'ctmC');
    for (const [agent, ctm] of [['rollA', 'rollA'], ['rollB', 'rollB'], ['rollC', 'ctmC']]) {
      db.prepare('INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id) VALUES (?,?,?)').run(`/${agent}`, agent, ctm);
      db.prepare('INSERT INTO transcript_events (ctm_session_id, agent_session_id, provider, jsonl_path, seq, role, timestamp, content, byte_start, byte_end, event_hash, metadata_json, turn_ordinal) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(ctm, agent, 'codex', `/${agent}`, 0, 'user', '', 'x', 0, 1, `h-${agent}`, '{}', 1);
    }

    const out = healSelfLinkedTranscriptKeys(db);
    assert.strictEqual(out.sessions, 2, 'only the two orphaned sessions healed');
    assert.strictEqual(out.events, 2);
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='ctmA'").get().c, 1);
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='ctmB'").get().c, 1);
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id IN ('rollA','rollB')").get().c, 0);
    assert.strictEqual(db.prepare("SELECT count(*) c FROM transcript_events WHERE ctm_session_id='ctmC'").get().c, 1, 'correct session untouched');

    // Idempotent: second run finds nothing to do.
    const out2 = healSelfLinkedTranscriptKeys(db);
    assert.deepStrictEqual(out2, { sessions: 0, files: 0, events: 0 });
  });
});

// ===========================================================================
// Merged from tests-integration/transcript-store-shadow.test.js (part of the
// transcript-store merge). Reuses this file's own line() helper verbatim (byte-identical to
// the source file's own `line` const).
// ===========================================================================

const cUser = (text, uuid, ts) => ({
  type: 'user',
  timestamp: ts,
  uuid,
  cwd: '/tmp/project',
  message: { role: 'user', content: [{ type: 'text', text }] },
});
const cAsst = (text, parentUuid, model, ts) => ({
  type: 'assistant',
  timestamp: ts,
  parentUuid,
  message: { role: 'assistant', model, content: [{ type: 'text', text }] },
});

test('transcript JSONL ingest commits source-owned v2 text without a Postgres shadow tap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-kernel-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const previousV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;

  try {
    process.env.CTM_DATA_DIR = dir;
    process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
    const shadowDb = require('../db');
    const shadowTranscriptStore = require('../lib/transcript-store');
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: shadowDb });
    const sqlite = shadowDb.getDb();
    const file = path.join(dir, 'session-kernel.jsonl');
    fs.writeFileSync(file,
      line(cUser('first prompt', 'u1', '2026-07-04T00:00:00.000Z'))
      + line(cAsst('first answer', 'p1', 'claude-opus-4', '2026-07-04T00:00:01.000Z')));

    shadowTranscriptStore.ingestJsonlFile(sqlite, {
      filePath: file,
      agentSessionId: 'agent-kernel',
      ctmSessionId: 'ctm-kernel',
      provider: 'claude',
    });

    const rows = sqlite.prepare(`
      SELECT i.kind,i.text,i.provider,i.source_event_digest,i.provider_message_digest
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1
       ORDER BY p.position_key,p.stable_key
    `).all('ctm-kernel');
    assert.deepEqual(rows.map((row) => `${row.kind}:${row.text}`), [
      'user_prompt:first prompt',
      'assistant_final:first answer',
    ]);
    assert.ok(rows.every((row) => row.provider === 'claude'));
    assert.ok(rows.every((row) => /^[a-f0-9]{64}$/.test(row.source_event_digest)));
    assert.ok(rows.every((row) => /^(?:|[a-f0-9]{64})$/.test(row.provider_message_digest)));
    assert.equal(sqlite.prepare(`SELECT 1 FROM sqlite_master
      WHERE type IN ('table','view') AND name='session_message_rows'`).get(), undefined);

    const source = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'transcript-store.js')));
    assert.doesNotMatch(source, /createDirectShadowTap|recordWrite\s*\(|appendSessionMessageRows/);
  } finally {
    try {
      const shadowDb = require('../db');
      shadowDb.closeDb({ checkpointMode: 'NONE' });
    } catch {}
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    if (previousV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = previousV2Ingest;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A Claude `tool_result` arrives as a user-role entry. Before
// the change it became a user row (`role: isSubagentTask ? 'system' : 'user'`); it is
// now always role system with no provenance, so admission drops it and NO
// durable conversation row is written. That drop is the INTENDED behaviour --
// the anti-goal is that tool payloads are not conversation rows (their
// content reaches the store as one activity_summary per assistant entry)
// -- so it is asserted here rather than left to be rediscovered as a regression.
test('a tool_result user entry is never a durable conversation row (capture off)', () => {
  const { messagesFromEntry } = require('../lib/transcript-store');
  const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');
  const toolResultEntry = {
    type: 'user',
    uuid: 'tool-result-1',
    timestamp: '2026-05-17T10:00:02.000Z',
    cwd: '/tmp/project',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'BUILD_STDOUT_CANARY' }],
    },
  };
  const messages = messagesFromEntry(toolResultEntry, 'claude', {});
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'system', 'a tool result is not a user-role conversation row');
  assert.equal(messages[0].provenance, undefined, 'and it carries no provenance verdict');

  const prompt = messagesFromEntry(
    { type: 'user', uuid: 'u1', timestamp: '2026-05-17T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Run the build' }] } },
    'claude', {},
  );
  const items = messagesToDurableItems([...prompt, ...messages], {
    provider: 'claude', canonicalSessionId: 'ctm-tool-result',
    sourceId: 'claude:ctm-tool-result', memberId: 'ctm-jsonl',
  });
  assert.deepEqual(items.map((item) => [item.kind, item.text]), [['user_prompt', 'Run the build']],
    'admission keeps the prompt and drops the tool result');
  assert.equal(JSON.stringify(items).includes('BUILD_STDOUT_CANARY'), false,
    'tool output never reaches the durable store');
});

// getLocalTranscriptLedger used to call
// ensureTranscriptTables(db) -- a schema/migration routine (CREATE TABLE/INDEX + guarded ALTER
// TABLE) -- on every launch-metadata projection, including from the read-pool worker's READONLY
// db handle. A read path must never run DDL: on a readonly handle an ALTER path either throws
// (swallowed -> null -> the feature silently never fires) or the DDL is wasted work on a hot
// path. These prove it's now a pure read: table-existence via sqlite_master, then only SELECTs --
// no schema write, on a genuinely readonly better-sqlite3 handle.
function withWritableAndReadonlyLedgerDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-local-transcript-ledger-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const writable = new Database(dbPath);
  try {
    ensureTranscriptTables(writable);
    const readonly = new Database(dbPath, { readonly: true });
    try {
      fn({ writable, readonly, dir });
    } finally {
      readonly.close();
    }
  } finally {
    writable.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('getLocalTranscriptLedger: returns the row from a genuinely readonly handle, and issues no schema write', () => withWritableAndReadonlyLedgerDb(({ writable, readonly }) => {
  writable.prepare(`
    INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms)
    VALUES (?, ?, ?, 'claude', ?, ?)
  `).run('/home/x/.claude/projects/-repo/id.jsonl', 'id', 'ctm-id', 27611265, 1757736660000);

  const schemaVersionBefore = writable.pragma('schema_version', { simple: true });

  const result = getLocalTranscriptLedger(readonly, { jsonlPath: '/home/x/.claude/projects/-repo/id.jsonl', resumeId: 'id' });

  const schemaVersionAfter = writable.pragma('schema_version', { simple: true });
  assert.equal(schemaVersionAfter, schemaVersionBefore, 'no DDL/schema write must happen on this read path');

  assert.ok(result);
  assert.equal(result.size, 27611265);
  assert.equal(result.mtimeMs, 1757736660000);
  assert.equal(result.jsonlPath, '/home/x/.claude/projects/-repo/id.jsonl');

  // A genuinely readonly handle would throw on any write attempt -- prove the handle really is
  // readonly (not just "happened not to write"), so the schema-version check above means something.
  assert.throws(() => readonly.prepare("INSERT INTO transcript_files (jsonl_path, agent_session_id) VALUES ('x','x')").run());
}));

test('getLocalTranscriptLedger: falls back to agent_session_id when jsonl_path misses, still with no schema write', () => withWritableAndReadonlyLedgerDb(({ writable, readonly }) => {
  writable.prepare(`
    INSERT INTO transcript_files (jsonl_path, agent_session_id, size, mtime_ms) VALUES (?, ?, ?, ?)
  `).run('/rollout.jsonl', 'thread-1', 4096, 1000);
  const schemaVersionBefore = writable.pragma('schema_version', { simple: true });

  const result = getLocalTranscriptLedger(readonly, { jsonlPath: '/definitely/not/it.jsonl', resumeId: 'thread-1' });

  assert.equal(writable.pragma('schema_version', { simple: true }), schemaVersionBefore);
  assert.ok(result);
  assert.equal(result.size, 4096);
}));

test('getLocalTranscriptLedger: table missing returns null with no error report and no schema write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-local-transcript-ledger-missing-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const writable = new Database(dbPath); // no ensureTranscriptTables -- table genuinely absent
  try {
    const readonly = new Database(dbPath, { readonly: true });
    // Swap in a spy sink, then restore a fresh default-shaped one afterward (createErrorSink is
    // the exact constructor transcript-store.js itself uses at module load) so no state leaks
    // into any other test in this process.
    const reports = [];
    transcriptStore.setErrorSink({ report: (...args) => reports.push(args) });
    try {
      const schemaVersionBefore = writable.pragma('schema_version', { simple: true });
      const result = getLocalTranscriptLedger(readonly, { jsonlPath: '/x.jsonl', resumeId: 'x' });
      assert.equal(writable.pragma('schema_version', { simple: true }), schemaVersionBefore);
      assert.equal(result, null);
      assert.deepEqual(reports, [], 'a missing table is an expected, quiet case -- not an error to report');
    } finally {
      transcriptStore.setErrorSink(createErrorSink({ name: 'transcript-store' }));
      readonly.close();
    }
  } finally {
    writable.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

{
// ---- ingest completeness -------------------------------------------------------------
// A session's `.jsonl.bak` and `.jsonl` each own an ingest cursor. An oversized
// Claude line is skipped with a diagnostic instead of wedging the file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cloneDb } = require('../tests/helpers/temp-db');
const { buildEntries } = require('../tests/fixtures/conversation-turns-40');
const { transcriptCursorSourceId, v2SourceFingerprint } = require('../lib/transcript-source-identity');
const { cursorAnchorGuard, verifyCursorAnchor, cursorTailGuard, resumablePrefixGuard,
  parseAnchorGuard } = require('../lib/conversation-import/source-checkpoint');
const { prepareCursorGuardStart } = require('../lib/conversation-import/cursor-guard-owner');
const { seedBakTranscriptFileCursor } = require('../lib/conversation-import/bak-cursor-owner');

function withV2Ingest(t) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v2-ingest-'));
  const dbModule = require('../db');
  const db = cloneDb(tmpDir);
  t.after(() => {
    try { dbModule.closeDb(); } catch { /* expected: already closed */ }
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { db, tmpDir };
}

// Replaces the retired "oversized manifest verification advances
// durably across a database reopen" case, which asserted the deferral this change deletes.
test('a live transcript above 256 MiB advances on every append with O(1) anchor guards', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'anchor-live-growth';
  const file = path.join(tmpDir, sessionId + '.jsonl');
  const startOffset = MAX_PREFIX_GUARD_BYTES + 512 * 1024;
  const fd = fs.openSync(file, 'w');
  try { fs.ftruncateSync(fd, startOffset); } finally { fs.closeSync(fd); }
  const stat = fs.statSync(file);
  ensureTranscriptTables(db);
  const sourceId = transcriptCursorSourceId('claude', sessionId, file);
  db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,partial_line,
     parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'',?,0,?,'ok','',datetime('now'))`).run(
    file, sessionId, sessionId, 'claude', String(stat.dev), String(stat.ino), startOffset, stat.mtimeMs,
    startOffset, transcriptStore.PARSER_VERSION, cursorAnchorGuard(file, startOffset),
  );
  db.prepare(`INSERT INTO conversation_ingest_cursor_v2
    (source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,accepted_digest,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    sourceId, 'claude', v2SourceFingerprint('claude', sourceId, stat), startOffset, startOffset,
    transcriptStore.PARSER_VERSION, Buffer.alloc(32), Date.now(),
  );

  let previousOffset = startOffset;
  let guardBytesRead = 0;
  for (let i = 0; i < 20; i += 1) {
    const stamp = '2026-09-23T10:' + String(i).padStart(2, '0') + ':';
    fs.appendFileSync(file, line(claudeUser('growth prompt ' + i, stamp + '00.000Z'))
      + line(claudeAssistant('growth answer ' + i, stamp + '01.000Z'))
      + line(claudeUser('growth follow-up ' + i, stamp + '02.000Z')));
    const metrics = {};
    const result = ingestJsonlFile(db, {
      filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude',
      maxBytes: 64 * 1024, metrics,
    });
    guardBytesRead += Number(metrics.guardBytesRead || 0);
    assert.notEqual(result.status, 'deferred', 'iteration ' + i + ': the ingest never defers');
    assert.notEqual(result.deferred, true, 'iteration ' + i + ': no deferred flag');
    assert.equal(result.deferredReason, undefined, 'iteration ' + i + ': no deferral reason');
    const cursor = db.prepare('SELECT byte_offset FROM conversation_ingest_cursor_v2 WHERE source_id=?').get(sourceId);
    assert.ok(Number(cursor.byte_offset) > previousOffset,
      'iteration ' + i + ': v2 byte_offset strictly increases');
    previousOffset = Number(cursor.byte_offset);
    const guard = db.prepare('SELECT cursor_guard FROM transcript_files WHERE jsonl_path=?').get(file).cursor_guard;
    assert.ok(String(guard).startsWith('anchor-v1:'), 'iteration ' + i + ': the guard is an anchor');
  }
  assert.ok(guardBytesRead <= 20 * 16384,
    'total guardBytesRead ' + guardBytesRead + ' must be <= ' + (20 * 16384));
});

// Every legacy guard family is adopted once, in place, when the inode and
// size still agree; a different inode resets with identity-reset-legacy-guard.
test('a legacy guard with matching ino and size >= offset is adopted; a different ino resets', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const file = path.join(tmpDir, 'legacy-adoption.jsonl');
  const body = 'first line\nsecond line\nthird line\n';
  fs.writeFileSync(file, body);
  const stat = fs.statSync(file);
  const offset = stat.size;
  const bodySha = crypto.createHash('sha256').update(Buffer.from(body)).digest('hex');
  ensureTranscriptTables(db);
  const families = {
    'full-hex': 'full-' + bodySha,
    'full-manifest-v1': createManifestGuard(offset, [{ length: offset, sha256: bodySha }]),
    'full-progress-v1': resumablePrefixGuard(file, offset, null, { maxBytes: 8 }).progress,
    'tail-64hex': cursorTailGuard(file, offset),
    empty: '',
  };
  const writeRow = (guard, ino) => db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,partial_line,
     parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'',?,0,?,'ok','',datetime('now'))
    ON CONFLICT(jsonl_path) DO UPDATE SET dev=excluded.dev,ino=excluded.ino,size=excluded.size,
      mtime_ms=excluded.mtime_ms,offset=excluded.offset,parser_version=excluded.parser_version,
      cursor_guard=excluded.cursor_guard`).run(
    file, 'legacy-agent', 'ctm-legacy', 'claude', String(stat.dev), String(ino), stat.size, stat.mtimeMs,
    offset, transcriptStore.PARSER_VERSION, guard,
  );

  for (const [name, guard] of Object.entries(families)) {
    writeRow(guard, stat.ino);
    const start = prepareCursorGuardStart(db, {
      filePath: file, stat, parserVersion: transcriptStore.PARSER_VERSION,
    });
    assert.equal(start.resetReason, '', name + ': adopted without a reset');
    assert.equal(start.adopted, true, name + ': reports adoption');
    assert.equal(Number(start.row.offset), offset, name + ': the offset is kept');
    assert.ok(String(start.row.cursor_guard).startsWith('anchor-v1:'), name + ': rewritten to an anchor');
    assert.equal(verifyCursorAnchor(file, offset, start.row.cursor_guard), true, name + ': the new anchor verifies');
  }

  writeRow('full-' + bodySha, Number(stat.ino) + 1);
  const mismatch = prepareCursorGuardStart(db, {
    filePath: file, stat, parserVersion: transcriptStore.PARSER_VERSION,
  });
  assert.equal(mismatch.resetReason, 'identity-reset-legacy-guard', 'a different ino resets');
  assert.equal(mismatch.adopted, false);
  assert.equal(Number(mismatch.row.offset), 0);
  assert.equal(String(mismatch.row.cursor_guard), '');
});

// The .bak row is seeded from an anchor row iff the bak's own windows verify.
test('a .jsonl.bak is seeded from an anchor row only when the bak windows verify', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'anchor-bak';
  const main = path.join(tmpDir, sessionId + '.jsonl');
  const bak = main + '.bak';
  const body = line(claudeUser('bak prompt', '2026-09-22T10:00:00.000Z'))
    + line(claudeAssistant('bak answer', '2026-09-22T10:00:01.000Z'));
  fs.writeFileSync(main, body);
  fs.linkSync(main, bak); // rotation semantics: the .bak shares the base file's inode
  const stat = fs.statSync(main);
  const offset = stat.size;
  ensureTranscriptTables(db);
  db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,partial_line,
     parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'',?,0,?,'ok','',datetime('now'))`).run(
    main, sessionId, sessionId, 'claude', String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs,
    offset, transcriptStore.PARSER_VERSION, cursorAnchorGuard(main, offset),
  );

  assert.equal(seedBakTranscriptFileCursor(db, { filePath: main, stat }), true, 'a verifying bak is seeded');
  const seeded = db.prepare('SELECT * FROM transcript_files WHERE jsonl_path=?').get(bak);
  assert.ok(seeded, 'the .bak row exists');
  assert.equal(Number(seeded.offset), offset);
  assert.ok(String(seeded.cursor_guard).startsWith('anchor-v1:'));

  db.prepare('DELETE FROM transcript_files WHERE jsonl_path=?').run(bak);
  fs.writeFileSync(bak, 'a different file entirely\n');
  assert.equal(seedBakTranscriptFileCursor(db, { filePath: main, stat }), false, 'a non-verifying bak is not seeded');
  assert.equal(db.prepare('SELECT 1 FROM transcript_files WHERE jsonl_path=?').get(bak), undefined);
});

// A v2 cursor written under the OLD fingerprint recipe (dev included) is not a
// reset when the row's anchor verifies at exactly priorCursor.byteOffset; the next commit stores
// the new, dev-free fingerprint.
test('an anchor-verified v2 cursor survives the dev-free fingerprint recipe change', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'recipe-change';
  const file = path.join(tmpDir, sessionId + '.jsonl');
  fs.writeFileSync(file, line(codexUser('recipe prompt', '2026-09-24T10:00:00.000Z'))
    + line(codexAssistant('recipe answer', '2026-09-24T10:00:01.000Z')));
  ensureTranscriptTables(db);
  const stat = fs.statSync(file);
  const offset = stat.size;
  const sourceId = transcriptCursorSourceId('codex', sessionId, file);
  const provider = 'openai';
  // The older recipe: prefix + provider + sourceId + dev + ino.
  const oldRecipe = crypto.createHash('sha256')
    .update('conversation-transcript-source-v2\0')
    .update(provider).update('\0').update(sourceId).update('\0')
    .update(String(stat.dev)).update('\0').update(String(stat.ino)).digest('hex');
  const newRecipe = v2SourceFingerprint(provider, sourceId, stat);
  assert.notEqual(oldRecipe, newRecipe, 'the recipe changed (dev is gone)');
  db.prepare(`INSERT INTO transcript_files
    (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,partial_line,
     parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'',?,0,?,'ok','',datetime('now'))`).run(
    file, sessionId, sessionId, 'codex', String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs,
    offset, transcriptStore.PARSER_VERSION, cursorAnchorGuard(file, offset),
  );
  db.prepare(`INSERT INTO conversation_ingest_cursor_v2
    (source_id,provider,source_fingerprint,byte_offset,source_size,parser_version,accepted_digest,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    sourceId, provider, oldRecipe, offset, offset, transcriptStore.PARSER_VERSION, Buffer.alloc(32), Date.now(),
  );
  const first = ingestJsonlFile(db, {
    filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'codex',
  });
  assert.equal(first.resetReason, '', 'the verified anchor keeps the generation');
  assert.equal(Number(cursorOffset(db, sourceId)), offset, 'byte_offset is not reset');
  assert.equal(db.prepare('SELECT source_fingerprint FROM conversation_ingest_cursor_v2 WHERE source_id=?')
    .get(sourceId).source_fingerprint, newRecipe, 'the commit stores the dev-free recipe');

  fs.appendFileSync(file, line(codexAssistant('recipe answer two', '2026-09-24T10:00:02.000Z')));
  ingestJsonlFile(db, { filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'codex' });
  assert.equal(db.prepare('SELECT source_fingerprint FROM conversation_ingest_cursor_v2 WHERE source_id=?')
    .get(sourceId).source_fingerprint, v2SourceFingerprint(provider, sourceId, fs.statSync(file)),
  'the appended ingest stores the current dev-free recipe');
});

// A v2 anchor mismatch writes exactly one stats row naming the reason; a
// cold full scan writes none.
test('a v2 anchor mismatch is recorded once in conversation_import_source_stats; cold-full is not', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'visible-reset';
  const file = path.join(tmpDir, sessionId + '.jsonl');
  const body = line(codexUser('visible prompt', '2026-09-25T10:00:00.000Z'))
    + line(codexAssistant('visible answer', '2026-09-25T10:00:01.000Z'));
  fs.writeFileSync(file, body);
  // Cold start: no row yet, offset 0 -> the cold-full reset is deliberately NOT recorded.
  const cold = ingestJsonlFile(db, { filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'codex' });
  assert.equal(cold.resetReason, 'v2-source-generation');
  const sourceId = transcriptCursorSourceId('codex', sessionId, file);

  // Break the anchor: flip one byte inside the head window, then re-ingest.
  const fd = fs.openSync(file, 'r+');
  try {
    const byte = Buffer.alloc(1);
    fs.readSync(fd, byte, 0, 1, 3);
    byte[0] ^= 1;
    fs.writeSync(fd, byte, 0, 1, 3);
  } finally { fs.closeSync(fd); }
  const broken = ingestJsonlFile(db, { filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'codex' });
  assert.equal(broken.resetReason, 'identity-reset-anchor-mismatch');
  const rows = db.prepare('SELECT * FROM conversation_import_source_stats WHERE source_id=?').all(sourceId);
  assert.equal(rows.length, 1, 'exactly one stats row');
  assert.equal(rows[0].last_reset_reason, 'identity-reset-anchor-mismatch');
  assert.equal(Number(rows[0].cursor_resets), 1);

  const empty = db.prepare(`DELETE FROM conversation_import_source_stats`).run();
  assert.ok(empty.changes >= 1);
  const fresh = path.join(tmpDir, 'cold-scan.jsonl');
  fs.writeFileSync(fresh, body);
  const freshSource = transcriptCursorSourceId('codex', 'cold-scan', fresh);
  ingestJsonlFile(db, { filePath: fresh, agentSessionId: 'cold-scan', ctmSessionId: 'cold-scan', provider: 'codex' });
  assert.equal(db.prepare('SELECT 1 FROM conversation_import_source_stats WHERE source_id=?').get(freshSource), undefined,
    'a cold full scan records no stats row');
});

function ingestToEof(db, filePath, sessionId, extra = {}) {
  const size = fs.statSync(filePath).size;
  let result;
  for (let guard = 0; guard < 200; guard += 1) {
    result = transcriptStore.ingestJsonlFile(db, {
      filePath, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude',
      maxBytes: size, ...extra,
    });
    if (result.offset >= size || result.partial === false) break;
  }
  return result;
}

const cursorOffset = (db, sourceId) => db.prepare(
  'SELECT byte_offset FROM conversation_ingest_cursor_v2 WHERE source_id=?',
).get(sourceId)?.byte_offset;

test('a session .jsonl.bak and .jsonl each reach EOF on their own cursor, re-run is a no-op, 40 turns indexed', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'bak-main-pair';
  const entries = buildEntries(sessionId);
  const split = entries.findIndex((e) => e.message?.content?.[0]?.text === '/compact');
  assert.ok(split > 0, 'fixture has its /compact turn');
  const write = (name, list) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, list.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return file;
  };
  const bak = write(`${sessionId}.jsonl.bak`, entries.slice(0, split));
  const main = write(`${sessionId}.jsonl`, entries.slice(split));

  // Alternate the files: with a shared cursor each call reset the other's to byte 0.
  ingestToEof(db, bak, sessionId, { maxBytes: 64 * 1024 });
  ingestToEof(db, main, sessionId, { maxBytes: 64 * 1024 });
  ingestToEof(db, bak, sessionId);
  ingestToEof(db, main, sessionId);

  const bakId = transcriptCursorSourceId('claude', sessionId, bak);
  const mainId = transcriptCursorSourceId('claude', sessionId, main);
  assert.equal(bakId, `claude:${sessionId}:bak`);
  assert.equal(mainId, `claude:${sessionId}`);
  assert.equal(cursorOffset(db, bakId), fs.statSync(bak).size, '.bak cursor at EOF');
  assert.equal(cursorOffset(db, mainId), fs.statSync(main).size, 'main cursor at EOF');
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS n FROM conversation_ingest_cursor_v2 WHERE source_id LIKE ?",
  ).get(`claude:${sessionId}%`).n, 2, 'two cursor rows');

  const countItems = () => db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id=?',
  ).get(sessionId).n;
  const before = countItems();
  const generation = db.prepare(
    'SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get(sessionId).generation;
  const again = ingestToEof(db, bak, sessionId);
  ingestToEof(db, main, sessionId);
  assert.equal(countItems(), before, 're-run adds nothing');
  assert.equal(again.inserted, 0);
  assert.equal(db.prepare(
    'SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get(sessionId).generation, generation, 'alternating files does not churn the session generation');

  const turns = db.prepare(
    "SELECT COUNT(*) AS n FROM conversation_turn_index_v2 WHERE session_id=? AND kind IN ('human','compaction')",
  ).get(sessionId).n;
  assert.equal(turns, 40, 'turn index shows all 40 turns across the pair');
});

const userLine = (sessionId, uuid, text, ts, parent = null) => JSON.stringify({
  uuid, parentUuid: parent, sessionId, type: 'user', timestamp: ts, isSidechain: false,
  message: { role: 'user', content: [{ type: 'text', text }] },
});
const assistantLine = (sessionId, uuid, text, ts, parent) => JSON.stringify({
  uuid, parentUuid: parent, sessionId, type: 'assistant', timestamp: ts, isSidechain: false,
  message: { role: 'assistant', model: 'm', content: [{ type: 'text', text }] },
});
const promptTexts = (db, sessionId) => db.prepare(
  `SELECT i.text FROM conversation_text_items_v2 i
     JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE i.session_id=? AND i.kind='user_prompt' ORDER BY p.position_key`,
).all(sessionId).map((r) => r.text);

test('a line larger than the read window is extended and INGESTED (never skipped); later lines ingest too', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'oversized-line';
  const file = path.join(tmpDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, [
    userLine(sessionId, 'a-1', 'first prompt', '2026-09-20T10:00:00.000Z'),
    userLine(sessionId, 'big-1', `pasted ${'x'.repeat(300 * 1024)}`, '2026-09-20T10:00:01.000Z'),
    userLine(sessionId, 'a-2', 'prompt after the oversized line', '2026-09-20T10:00:02.000Z'),
  ].join('\n') + '\n');
  const size = fs.statSync(file).size;
  let last;
  for (let guard = 0; guard < 20; guard += 1) {
    last = transcriptStore.ingestJsonlFile(db, {
      filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude',
      maxBytes: 64 * 1024, // window smaller than the big line
    });
    if (last.offset >= size) break;
  }
  assert.equal(last.offset, size, 'cursor advanced past the big line to EOF');
  const texts = promptTexts(db, sessionId);
  assert.equal(texts.length, 3, 'the big line is a prompt, not a skip');
  assert.equal(texts[0], 'first prompt');
  assert.ok(texts[1].startsWith('pasted xxx'), 'stored as the bounded inline preview');
  assert.ok(texts[1].length < 300 * 1024, 'inline caps still bound the stored text');
  assert.equal(texts[2], 'prompt after the oversized line');
  const diag = db.prepare(
    'SELECT last_reset_reason FROM conversation_import_source_stats WHERE source_id=?',
  ).get(`claude:${sessionId}`);
  assert.doesNotMatch(String(diag?.last_reset_reason || ''), /transcript_oversized_line/);
});

test('a 3 MiB base64-ish user line is ingested as a prompt and owns its answer turn', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'base64-3mib';
  const file = path.join(tmpDir, `${sessionId}.jsonl`);
  const payload = Buffer.alloc(3 * 1024 * 1024, 7).toString('base64').slice(0, 3 * 1024 * 1024);
  fs.writeFileSync(file, [
    userLine(sessionId, 'u-1', `describe this screenshot ${payload}`, '2026-09-20T10:00:00.000Z'),
    assistantLine(sessionId, 'u-2', 'It shows a chart.', '2026-09-20T10:00:01.000Z', 'u-1'),
  ].join('\n') + '\n');
  const size = fs.statSync(file).size;
  const last = ingestToEof(db, file, sessionId, { maxBytes: 2 * 1024 * 1024 });
  assert.equal(last.offset, size);
  const texts = promptTexts(db, sessionId);
  assert.equal(texts.length, 1);
  assert.ok(texts[0].startsWith('describe this screenshot '));
  const turns = db.prepare(
    "SELECT kind,row_count FROM conversation_turn_index_v2 WHERE session_id=? AND turn_id<>'setup'",
  ).all(sessionId);
  assert.equal(turns.length, 1, 'one turn: the prompt owns its answer');
  assert.equal(turns[0].row_count, 2);
});

test('a pre-parsed 256 KiB delta with a 300 KiB line at the cursor and >2 MiB unread is refused, and nothing is lost', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'preparsed-delta';
  const file = path.join(tmpDir, `${sessionId}.jsonl`);
  const lines = [userLine(sessionId, 'p-0', `head ${'y'.repeat(300 * 1024)}`, '2026-09-20T10:00:00.000Z')];
  for (let n = 1; n <= 40; n += 1) {
    lines.push(userLine(sessionId, `p-${n}`, `tail prompt ${n} ${'z'.repeat(80 * 1024)}`, `2026-09-20T10:00:${String(n).padStart(2, '0')}.000Z`));
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const size = fs.statSync(file).size;
  assert.ok(size > 2 * 1024 * 1024 + 300 * 1024 && size < 8 * 1024 * 1024);
  const preParsed = transcriptStore.parseTranscriptTail({
    filePath: file, provider: 'claude', fromOffset: 0, maxBytes: 256 * 1024,
  });
  assert.equal(preParsed.messages.length, 0, 'the 256 KiB producer window holds no complete line');
  const refused = transcriptStore.ingestJsonlFile(db, {
    filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude', preParsed,
  });
  assert.equal(refused.refused, 'window-too-small');
  assert.equal(promptTexts(db, sessionId).length, 0, 'nothing skipped or written');
  ingestToEof(db, file, sessionId, { maxBytes: 2 * 1024 * 1024 });
  const texts = promptTexts(db, sessionId);
  assert.equal(texts.length, 41, 'every line, including the 300 KiB head, is ingested');
  assert.ok(texts[0].startsWith('head y'));
});

test('a line with no newline inside the chase cap is a permanent error, not a skip', () => {
  const { resolveOversizedLine, OVERSIZED_LINE_ERROR_CODE } = require('../lib/transcript-source-identity');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-chase-'));
  try {
    const file = path.join(dir, 'x.jsonl');
    fs.writeFileSync(file, `${'x'.repeat(4096)}\n`);
    const args = { filePath: file, startOffset: 0, scanStart: 0, readCeiling: 4097, windowSaturated: true, parseTail: () => null };
    assert.throws(() => resolveOversizedLine({ ...args, chaseCapBytes: 1024 }), (e) => e.code === OVERSIZED_LINE_ERROR_CODE);
    assert.equal(resolveOversizedLine({ ...args, chaseCapBytes: 8192, parseTail: () => 'parsed' }).parsed, 'parsed');
    assert.equal(resolveOversizedLine({ ...args, windowSaturated: false }).parsed, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const order of ['bak-first', 'main-first']) {
  test(`compaction rotation (rename main to .jsonl.bak) seeds the .bak cursor, ${order}: no re-ingest, no generation bump`, (t) => {
    const { db, tmpDir } = withV2Ingest(t);
    const sessionId = `rotate-${order}`;
    const main = path.join(tmpDir, `${sessionId}.jsonl`);
    const bak = `${main}.bak`;
    fs.writeFileSync(main, [
      userLine(sessionId, 'r-1', 'old prompt one', '2026-09-20T10:00:00.000Z'),
      assistantLine(sessionId, 'r-2', 'old answer one', '2026-09-20T10:00:01.000Z', 'r-1'),
      userLine(sessionId, 'r-3', 'old prompt two', '2026-09-20T10:00:02.000Z', 'r-2'),
    ].join('\n') + '\n');
    ingestToEof(db, main, sessionId);
    const generation = () => db.prepare(
      'SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?',
    ).get(sessionId).generation;
    const genBefore = generation();
    const placementsBefore = JSON.stringify(db.prepare(
      'SELECT stable_key,position_key FROM conversation_item_placement_v2 WHERE session_id=? ORDER BY stable_key',
    ).all(sessionId));
    const outboxBefore = db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2 WHERE session_id=?',
    ).get(sessionId).n;

    fs.renameSync(main, bak);
    fs.writeFileSync(main, userLine(sessionId, 'n-1', 'new main prompt', '2026-09-20T11:00:00.000Z') + '\n');
    const files = order === 'bak-first' ? [bak, main] : [main, bak];
    for (const file of files) ingestToEof(db, file, sessionId);

    assert.equal(cursorOffset(db, `claude:${sessionId}:bak`), fs.statSync(bak).size, '.bak cursor seeded at its EOF');
    assert.equal(cursorOffset(db, `claude:${sessionId}`), fs.statSync(main).size, 'new main ingested from 0');
    assert.equal(generation(), genBefore, 'rotation does not bump the session generation');
    const placementsAfter = db.prepare(
      'SELECT stable_key,position_key FROM conversation_item_placement_v2 WHERE session_id=? ORDER BY stable_key',
    ).all(sessionId);
    for (const old of JSON.parse(placementsBefore)) {
      assert.ok(placementsAfter.some((p) => p.stable_key === old.stable_key && p.position_key === old.position_key),
        `placement of ${old.stable_key} unchanged`);
    }
    assert.equal(promptTexts(db, sessionId).length, 3, 'two old prompts + the new main prompt');
    const outboxAfter = db.prepare(
      'SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2 WHERE session_id=?',
    ).get(sessionId).n;
    assert.equal(outboxAfter, outboxBefore + 1, 'only the new main row is outboxed; the rotated rows were not re-written');
  });
}

test('a second rotation of the same session id (restore .bak to main, compact again) re-ingests nothing', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'second-rotation';
  const main = path.join(tmpDir, `${sessionId}.jsonl`);
  const bak = `${main}.bak`;
  fs.writeFileSync(main, [
    userLine(sessionId, 'r-1', 'old prompt one', '2026-09-20T10:00:00.000Z'),
    assistantLine(sessionId, 'r-2', 'old answer one', '2026-09-20T10:00:01.000Z', 'r-1'),
    userLine(sessionId, 'r-3', 'old prompt two', '2026-09-20T10:00:02.000Z', 'r-2'),
  ].join('\n') + '\n');
  ingestToEof(db, main, sessionId);
  // First rotation.
  fs.renameSync(main, bak);
  fs.writeFileSync(main, userLine(sessionId, 'n-1', 'new main prompt', '2026-09-20T11:00:00.000Z') + '\n');
  for (const file of [bak, main]) ingestToEof(db, file, sessionId);
  // CTM resume: the .bak is copied back over the main (a new inode, the same rows), the session
  // continues, then compaction rotates again over the old .bak.
  fs.rmSync(main);
  fs.copyFileSync(bak, main);
  fs.appendFileSync(main, assistantLine(sessionId, 'r-4', 'old answer two', '2026-09-20T12:00:00.000Z', 'r-3') + '\n');
  ingestToEof(db, main, sessionId);
  const generation = () => db.prepare(
    'SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get(sessionId).generation;
  const placements = () => JSON.stringify(db.prepare(
    'SELECT stable_key,position_key FROM conversation_item_placement_v2 WHERE session_id=? ORDER BY stable_key',
  ).all(sessionId));
  const genBefore = generation();
  const placementsBefore = placements();
  const promptsBefore = promptTexts(db, sessionId).length;
  fs.renameSync(main, bak);
  fs.writeFileSync(main, userLine(sessionId, 'n-2', 'second new main prompt', '2026-09-20T13:00:00.000Z') + '\n');
  for (const file of [bak, main]) ingestToEof(db, file, sessionId);
  assert.equal(cursorOffset(db, `claude:${sessionId}:bak`), fs.statSync(bak).size, '.bak cursor re-seeded at the new .bak EOF');
  assert.equal(generation(), genBefore, 'the second rotation does not bump the generation');
  const after = JSON.parse(placements());
  for (const old of JSON.parse(placementsBefore)) {
    assert.ok(after.some(p => p.stable_key === old.stable_key && p.position_key === old.position_key),
      `placement of ${old.stable_key} unchanged`);
  }
  assert.equal(promptTexts(db, sessionId).length, promptsBefore + 1, 'only the new main prompt is added');
});

test('a partial tail line (file ends mid-line) is NOT skipped as oversized', (t) => {
  const { db, tmpDir } = withV2Ingest(t);
  const sessionId = 'partial-tail';
  const file = path.join(tmpDir, `${sessionId}.jsonl`);
  const full = JSON.stringify({
    uuid: 'p-1', parentUuid: null, sessionId, type: 'user', timestamp: '2026-09-20T10:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text: 'partial write '.repeat(200) }] },
  });
  fs.writeFileSync(file, full.slice(0, 1500)); // no newline: writer is mid-line
  const result = transcriptStore.ingestJsonlFile(db, {
    filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude', maxBytes: 64 * 1024,
  });
  assert.equal(result.offset, 0, 'cursor waits for the newline');
  assert.equal(result.oversizedNonRetainedRecordsSkipped, 0);
});
}

// ===========================================================================
// The live v2 ingest adopts a partition that the
// first-import race left under the rollout's agent id, and reports its cursor resets.
// ===========================================================================

function withAdoptionV2Db(t) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-adopt-v2-'));
  const db = new Database(path.join(tmp, 'tm.db'));
  db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT);');
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  require('../lib/conversation-store-v2').ensureConversationStoreV2(db);
  t.after(() => {
    try { db.close(); } catch { /* expected: already closed */ }
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { db, tmp };
}

const ADOPT_TABLES = [
  'conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_session_generation_v2',
  'conversation_turn_index_v2', 'conversation_projection_outbox_v2',
];
const adoptRowsFor = (db, id) => Object.fromEntries(ADOPT_TABLES.map((table) => [
  table, db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id=?`).get(id).n,
]));
const adoptKindCount = (db, id, pred) => db.prepare(
  'SELECT kind FROM conversation_text_items_v2 WHERE session_id=?').all(id).filter((r) => pred(r.kind)).length;
const adoptPrompts = (db, id) => adoptKindCount(db, id, (k) => k === 'user_prompt');
const adoptAssistants = (db, id) => adoptKindCount(db, id, (k) => k.startsWith('assistant'));
const adoptOptions = (file, thread, extra = {}) => ({
  filePath: file, agentSessionId: thread, provider: 'codex', ...extra,
});
const adoptCodexUser = (text, i) => codexUser(text, `2026-05-17T10:${String(i % 60).padStart(2, '0')}:00.000Z`);
const adoptCodexAssistant = (text, i) => codexAssistant(text, `2026-05-17T10:${String(i % 60).padStart(2, '0')}:30.000Z`);
function captureLogs(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => { lines.push(args.join(' ')); };
  try { return { value: fn(), lines }; } finally { console.log = original; }
}

test('v2 first-import race: a self-linked partition is adopted by the owner on the next ingest and replayed from byte 0', (t) => {
  const { db, tmp } = withAdoptionV2Db(t);
  const thread = '019dfADOPTv2';
  const file = path.join(tmp, `rollout-${thread}.jsonl`);
  fs.writeFileSync(file,
    line(adoptCodexUser('adopt prompt one', 1)) + line(adoptCodexAssistant('adopt answer a1', 2))
    + line(adoptCodexAssistant('adopt answer a2', 3))
    + line(adoptCodexUser('adopt prompt two', 4)) + line(adoptCodexAssistant('adopt answer a3', 5))
    + line(adoptCodexAssistant('adopt answer a4', 6)));
  const first = ingestJsonlFile(db, adoptOptions(file, thread));
  assert.ok(first.inserted >= 1);
  assert.ok(adoptPrompts(db, thread) >= 1, 'bootstrap rows sit under the thread id');

  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?,?,?)')
    .run(thread, 'ctm-owner', 'codex');
  fs.appendFileSync(file, line(adoptCodexAssistant('adopt answer a5', 7)));
  const second = ingestJsonlFile(db, adoptOptions(file, thread));

  assert.equal(adoptPrompts(db, 'ctm-owner'), 2);
  assert.equal(adoptAssistants(db, 'ctm-owner'), 5);
  assert.deepEqual(adoptRowsFor(db, thread), Object.fromEntries(ADOPT_TABLES.map((x) => [x, 0])));
  assert.equal(second.resetReason, 'self-link-adopt');
  assert.equal(second.metrics.fullScanReason, 'self-link-adopt');
  assert.equal(second.adoption.adopted, true);
  const cursors = db.prepare('SELECT byte_offset FROM conversation_ingest_cursor_v2 WHERE source_id LIKE ?').all(`%${thread}%`);
  assert.equal(cursors.length, 1);
  assert.equal(cursors[0].byte_offset, fs.statSync(file).size);

  // A third import with no file change adopts nothing and reports no reset.
  const third = ingestJsonlFile(db, adoptOptions(file, thread));
  assert.equal(third.resetReason, '');
  assert.equal(third.adoption, null);
  assert.equal(third.inserted, 0, 'the V2 result exposes `inserted` (inserted + corrected); a no-op replay is 0');
});

test('v2 reports a source-generation reset through metrics.fullScanReason', (t) => {
  const { db, tmp } = withAdoptionV2Db(t);
  const thread = '019dfGENv2';
  const file = path.join(tmp, `rollout-${thread}.jsonl`);
  fs.writeFileSync(file, line(adoptCodexUser('gen prompt', 1)) + line(adoptCodexAssistant('gen answer', 2)));
  const first = ingestJsonlFile(db, adoptOptions(file, thread));
  assert.equal(first.metrics.fullScanReason, 'v2-source-generation', 'a cold source is a generation reset');
  const again = ingestJsonlFile(db, adoptOptions(file, thread));
  assert.equal(again.metrics.fullScanReason, '');
  db.prepare("UPDATE conversation_ingest_cursor_v2 SET source_fingerprint='changed' WHERE source_id LIKE ?")
    .run(`%${thread}%`);
  // A fingerprint change alone is NO LONGER a reset while the row's anchor verifies
  // at exactly the stored byte offset -- the prefix is provably continuous.
  const third = ingestJsonlFile(db, adoptOptions(file, thread));
  assert.equal(third.metrics.fullScanReason, '', 'an anchor-proven cursor survives a fingerprint change');
  assert.equal(third.resetReason, '');
  // A v2 cursor the anchor does not prove (its byte_offset differs from the anchored row offset)
  // still reports the generation reset.
  db.prepare("UPDATE conversation_ingest_cursor_v2 SET source_fingerprint='changed', byte_offset = byte_offset - 1 WHERE source_id LIKE ?")
    .run(`%${thread}%`);
  const fourth = ingestJsonlFile(db, adoptOptions(file, thread));
  assert.equal(fourth.metrics.fullScanReason, 'v2-source-generation');
  assert.equal(fourth.resetReason, 'v2-source-generation');
});

test('v2 race under interleaved chunked imports: every trial converges to one owner partition', (t) => {
  const startedAt = Date.now();
  const thread = '019dfTRIALv2';
  const records = [];
  for (let i = 0; i < 40; i += 1) {
    if (i % 7 === 0 && records.filter((r) => r.payload?.type === 'user_message').length < 6) {
      records.push(adoptCodexUser(`trial prompt ${i}`, i));
    } else if (i % 5 === 4) {
      records.push(codexTaskComplete(`trial done ${i}`, `2026-05-17T10:${String(i % 60).padStart(2, '0')}:45.000Z`));
    } else records.push(adoptCodexAssistant(`trial answer ${i}`, i));
  }
  const prompts = records.filter((r) => r.payload?.type === 'user_message').length;
  assert.equal(prompts, 6, 'fixture carries six user prompts');
  // Every (chunks, linkAfter) pair, exhaustively: the trial varies only these two, so the 21 pairs
  // cover what 50 seeded-random draws (mostly repeats) did, in well under half the wall time.
  const pairs = [];
  for (let c = 1; c <= 6; c += 1) for (let l = 0; l < c; l += 1) pairs.push([c, l]);
  for (const [trial, [chunks, linkAfter]] of pairs.entries()) {
    const { db, tmp } = withAdoptionV2Db(t);
    const file = path.join(tmp, `rollout-${thread}.jsonl`);
    const per = Math.ceil(records.length / chunks);
    const logs = [];
    const original = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    try {
      fs.writeFileSync(file, '');
      for (let c = 0; c < chunks; c += 1) {
        fs.appendFileSync(file, records.slice(c * per, (c + 1) * per).map(line).join(''));
        ingestJsonlFile(db, adoptOptions(file, thread));
        if (c === linkAfter) {
          db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?,?,?)')
            .run(thread, 'ctm-owner', 'codex');
        }
      }
      // The link may land after the final chunk, so the next import still adopts; the one after is the no-op.
      ingestJsonlFile(db, adoptOptions(file, thread));
      const last = ingestJsonlFile(db, adoptOptions(file, thread));
      assert.equal(last.resetReason, '', `trial ${trial}: final import is a no-op`);
    } finally { console.log = original; }
    assert.deepEqual(adoptRowsFor(db, thread), Object.fromEntries(ADOPT_TABLES.map((x) => [x, 0])), `trial ${trial}`);
    assert.equal(adoptPrompts(db, 'ctm-owner'), 6, `trial ${trial}: owner prompts`);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM conversation_text_fts_v2').get().n,
      db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n,
      `trial ${trial}: fts rows match text items`,
    );
    const adoptLogs = logs.filter((l) => l.includes('[conversation-adopt]')).length;
    // The adoption only fires when the thread had a self-linked partition: the link inserted after
    // the LAST chunk leaves nothing to adopt until the final import, which still sees the partition.
    assert.equal(adoptLogs, 1, `trial ${trial}: exactly one adoption`);
  }
  const elapsed = Date.now() - startedAt;
  console.error(`[perf] ${pairs.length} trials in ${elapsed} ms`);
});

test('a large self-linked rollout adopted after the owner appears records its backfill range under the owner', (t) => {
  const { db, tmp } = withAdoptionV2Db(t);
  const thread = '019dfBIGv2';
  const file = path.join(tmp, `rollout-${thread}.jsonl`);
  const pad = 'x'.repeat(2000);
  let body = '';
  for (let i = 0; i < 60; i += 1) {
    body += line(adoptCodexUser(`big prompt ${i} ${pad}`, i)) + line(adoptCodexAssistant(`big answer ${i} ${pad}`, i));
  }
  fs.writeFileSync(file, body);
  const opts = adoptOptions(file, thread, { tailFirstThresholdBytes: 16 * 1024, resetTailBytes: 16 * 1024 });
  ingestJsonlFile(db, opts);
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?,?,?)')
    .run(thread, 'ctm-owner', 'codex');
  const second = ingestJsonlFile(db, opts);
  assert.equal(second.resetReason, 'self-link-adopt');
  const ranges = db.prepare('SELECT ctm_session_id, reset_reason FROM transcript_byte_backfill_ranges').all();
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].ctm_session_id, 'ctm-owner');
  assert.equal(ranges[0].reset_reason, 'self-link-adopt');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges WHERE ctm_session_id=?').get(thread).n, 0);
});
