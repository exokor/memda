'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const {
  MAX_PREFIX_GUARD_BYTES,
  ANCHOR_PREFIX,
  ANCHOR_WINDOW_BYTES,
  cursorAnchorGuard,
  cursorTailGuard,
  cursorFullGuard,
  parseAnchorGuard,
  planTailFirstRecovery,
  resolveStartCursor,
  resolveMemberFingerprint,
  prefixGuardProgress,
  verifyCursorAnchor,
} = require('../lib/conversation-import/source-checkpoint');
const transcriptSource = require('../lib/transcript-source');
const { parseManifestGuard, resumablePrefixGuard, createManifestGuard, bindManifestReceipt, DEFAULT_CHUNK_BYTES } = require('../lib/conversation-import/prefix-manifest');
const { verifyCursorGuard } = require('../lib/conversation-import/source-checkpoint');
const { ensureConversationKernelTables } = require('../lib/conversation-source-registry');
const { estimatePayloadBytes } = require('../lib/read-pool-client');
const { createConversationImportProgressTracker } = require('../lib/conversation-import-progress');
const { createStateTransitionHysteresis } = require('../lib/state-transition-hysteresis');
const { createCoopScheduler } = require('../lib/db-owner-cooperative-scheduler');
const { createRecoverySchedulingPolicy } = require('../lib/recovery-scheduling-policy');
const { readConversationImportDiagnostics, readConversationRecoveryState } = require('../lib/conversation-import-diagnostics');
const rowCursorRegistry = require('../lib/row-cursor-registry');
const { messageRowToObject } = require('../lib/session-messages-page');
const {
  catchUpTranscriptFiles,
  drainTranscriptByteBackfill,
  ensureTranscriptTables,
  ingestJsonlFile,
  PARSER_VERSION,
  parseTranscriptTail,
  resolveTranscriptParseWindow,
} = require('../lib/transcript-store');
const {
  withTempDir, withTempDb, visibleV2Texts, withTempDbAsync, backfillRecoveryFixture,
  cleanupAnchorDir, anchorDirPath, anchorPattern, anchorWriteFile, anchorEncodeAnchor, anchorFlip,
} = require('./helpers/conversation-freeze-redesign-fixtures');

test('cursor resume is guard-first and survives a stat.dev change', () => {
  withTempDir('ctm-cursor-guard-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"one":1}\n{"two":2}\n');
    const stat = fs.statSync(file);
    const offset = stat.size;
    const row = {
      dev: String(Number(stat.dev) + 1000),
      ino: String(stat.ino),
      offset,
      partial_line: '',
      parser_version: 17,
      cursor_guard: cursorFullGuard(file, offset),
    };

    const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
    assert.equal(cursor.offset, offset);
    assert.equal(cursor.resetReason, '');
    assert.equal(cursor.identityRestamp, true);
    // A stored guard is the strongest signal available — no adoption is needed or attempted.
    assert.equal(cursor.guardAdopted, false);
  });
});

test('cursor reset reasons identify parser, shrink, and guard failures', () => {
  withTempDir('ctm-cursor-reasons-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"one":1}\n{"two":2}\n');
    const stat = fs.statSync(file);
    const base = {
      dev: String(stat.dev), ino: String(stat.ino), offset: stat.size,
      partial_line: '', parser_version: 17,
      cursor_guard: cursorFullGuard(file, stat.size),
    };
    assert.equal(resolveStartCursor(base, stat, 18, { filePath: file }).resetReason, 'identity-reset-parser');
    assert.equal(resolveStartCursor({ ...base, offset: stat.size + 1 }, stat, 17, { filePath: file }).resetReason, 'identity-reset-shrunk');
    assert.equal(resolveStartCursor({ ...base, cursor_guard: 'full-bad' }, stat, 17, { filePath: file }).resetReason, 'identity-reset-guard-mismatch');
  });
});

test('full cursor guard catches a same-size middle rewrite while preserving append resume', () => {
  withTempDir('ctm-cursor-full-prefix-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    const original = Buffer.from('head-record\nmiddle-original\ntail-record\n');
    fs.writeFileSync(file, original);
    const stat = fs.statSync(file);
    const offset = original.length;
    const row = {
      dev: String(stat.dev), ino: String(stat.ino), offset, partial_line: '', parser_version: 17,
      cursor_guard: `full-${crypto.createHash('sha256').update(original).digest('hex')}`,
    };
    fs.writeFileSync(file, Buffer.from('head-record\nmiddle-altered!\ntail-record\n'));
    assert.equal(fs.statSync(file).size, stat.size);
    assert.equal(resolveStartCursor(row, fs.statSync(file), 17, { filePath: file }).resetReason, 'identity-reset-guard-mismatch');

    fs.writeFileSync(file, original);
    fs.appendFileSync(file, 'appended-record\n');
    const resumed = resolveStartCursor(row, fs.statSync(file), 17, { filePath: file });
    assert.equal(resumed.offset, offset);
    assert.equal(resumed.resetReason, '');
  });
});

test('full cursor guard rejects a plain file replaced during the positional read', () => {
  withTempDir('ctm-cursor-replaced-during-read-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    const originalBytes = Buffer.from('original-record\n');
    fs.writeFileSync(file, originalBytes);
    const replacementPath = path.join(dir, 'replacement.jsonl');
    const replacementBytes = Buffer.from('replaced-record\n');
    assert.equal(replacementBytes.length, originalBytes.length);
    const openReader = transcriptSource.openTranscriptReaderSync;
    let replaced = false;
    transcriptSource.openTranscriptReaderSync = (...args) => {
      const reader = openReader(...args);
      return {
        ...reader,
        readSync(buffer, offset, length, position) {
          const bytesRead = reader.readSync(buffer, offset, length, position);
          if (!replaced) {
            replaced = true;
            fs.writeFileSync(replacementPath, replacementBytes);
            fs.renameSync(replacementPath, file);
          }
          return bytesRead;
        },
      };
    };
    try {
      assert.throws(() => cursorFullGuard(file, originalBytes.length), (error) => error.code === 'CTM_CURSOR_PREFIX_CHANGED');
      assert.equal(replaced, true);
    } finally {
      transcriptSource.openTranscriptReaderSync = openReader;
    }
  });
});

test('resumable prefix manifests survive restart, extend verified prefixes, and detect rewrites', () => {
  withTempDir('ctm-prefix-manifest-resume-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    const initial = Buffer.from('first line\nsecond line\nthird line\n');
    fs.writeFileSync(file, initial);
    let step = resumablePrefixGuard(file, initial.length, null, { maxBytes: 8 });
    assert.equal(step.status, 'pending');
    const progress = step.progress;
    step = resumablePrefixGuard(file, initial.length, null, { maxBytes: 8, progress });
    assert.equal(step.status, 'pending');
    step = resumablePrefixGuard(file, initial.length, null, { maxBytes: 8, progress: step.progress });
    assert.equal(step.status, 'pending');
    step = resumablePrefixGuard(file, initial.length, null, { maxBytes: 8, progress: step.progress });
    assert.equal(step.status, 'pending');
    step = resumablePrefixGuard(file, initial.length, null, { maxBytes: 8, progress: step.progress });
    assert.equal(step.status, 'complete');
    const priorGuard = step.guard;
    assert.equal(parseManifestGuard(priorGuard).offset, initial.length);
    const smallerBudget = resumablePrefixGuard(file, initial.length, null, {
      maxBytes: 4, baseGuard: priorGuard, baseOffset: initial.length,
    });
    assert.equal(smallerBudget.status, 'pending');
    assert.equal(prefixGuardProgress(smallerBudget.progress).nextOffset, 8,
      'a resumed chunk larger than the requested budget still advances within the fixed 8 MiB ceiling');

    fs.appendFileSync(file, Buffer.from('append\n'));
    let extended = resumablePrefixGuard(file, fs.statSync(file).size, null, {
      maxBytes: 8, baseGuard: priorGuard, baseOffset: initial.length,
    });
    while (extended.status === 'pending') {
      extended = resumablePrefixGuard(file, fs.statSync(file).size, null, {
        maxBytes: 8, baseGuard: priorGuard, baseOffset: initial.length, progress: extended.progress,
      });
    }
    assert.equal(parseManifestGuard(extended.guard).offset, fs.statSync(file).size);

    const changedTarget = fs.statSync(file).size;
    let changed = resumablePrefixGuard(file, changedTarget, null, { maxBytes: 8 });
    assert.equal(changed.status, 'pending');
    const changedBytes = Buffer.from(fs.readFileSync(file));
    changedBytes[changedBytes.length - 2] ^= 1;
    fs.writeFileSync(file, changedBytes);
    const changedTime = new Date(fs.statSync(file).mtimeMs + 2000);
    fs.utimesSync(file, changedTime, changedTime);
    assert.throws(() => resumablePrefixGuard(file, changedTarget, null, {
      maxBytes: 8, progress: changed.progress,
    }), (error) => error.code === 'CTM_CURSOR_PREFIX_CHANGED');
  });
});

test('shared cursor verifier accepts a large manifest and rejects a rewritten segment', () => {
  withTempDir('ctm-prefix-manifest-shared-verify-', (dir) => {
    const file = path.join(dir, 'large.jsonl');
    const size = DEFAULT_CHUNK_BYTES + 5;
    const fd = fs.openSync(file, 'w');
    try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); }
    const chunkDigest = crypto.createHash('sha256').update(Buffer.alloc(DEFAULT_CHUNK_BYTES)).digest('hex');
    const tailDigest = crypto.createHash('sha256').update(Buffer.alloc(5)).digest('hex');
    const guard = createManifestGuard(size, [
      { length: DEFAULT_CHUNK_BYTES, sha256: chunkDigest },
      { length: 5, sha256: tailDigest },
    ]);
    assert.equal(verifyCursorGuard(file, size, guard), true);
    const stat = transcriptSource.statTranscriptSync(file);
    const receiptContext = { sourceId: 'claude:receipt-session', sourceFingerprint: 'f'.repeat(64), parserVersion: 3, generation: 2 };
    const receiptGuard = bindManifestReceipt(guard, {
      filePath: file, ...receiptContext, offset: size, dev: String(stat.dev), ino: String(stat.ino),
      size: stat.size, mtimeMs: stat.mtimeMs,
    });
    const receiptOptions = { receiptRequired: true, receiptContext, anchorOffset: Math.floor(DEFAULT_CHUNK_BYTES / 2) };
    assert.equal(verifyCursorGuard(file, size, receiptGuard, null, receiptOptions), true);
    const writeFd = fs.openSync(file, 'r+');
    try { fs.writeSync(writeFd, Buffer.from([1]), 0, 1, Math.floor(DEFAULT_CHUNK_BYTES / 2)); }
    finally { fs.closeSync(writeFd); }
    fs.utimesSync(file, new Date(stat.mtimeMs), new Date(stat.mtimeMs));
    assert.equal(verifyCursorGuard(file, size, receiptGuard, null, receiptOptions), false,
      'the anchor segment digest invalidates an owner receipt even when its mtime is restored');
    assert.throws(() => verifyCursorGuard(file, size, guard), (error) => error.code === 'CTM_CURSOR_PREFIX_CHANGED');
  });
});

test('member fingerprint fallback reports expected guard mismatch and propagates unexpected read errors', () => {
  withTempDir('ctm-member-fingerprint-disposition-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, 'one\ntwo\n');
    const stat = transcriptSource.statTranscriptSync(file);
    const fallback = resolveMemberFingerprint({
      filePath: file,
      stat,
      cursorRow: { cursor_guard: 'full-wrong', offset: stat.size, parser_version: 17, dev: String(stat.dev), ino: String(stat.ino) },
      member: { fingerprint: 'stored-member' },
      parserVersion: 17,
    });
    assert.equal(fallback.enrolled, false);
    assert.equal(fallback.guardDisposition, 'mismatch');

    const original = transcriptSource.openTranscriptReaderSync;
    transcriptSource.openTranscriptReaderSync = () => { throw Object.assign(new Error('unexpected read failure'), { code: 'EIO' }); };
    try {
      assert.throws(() => resolveMemberFingerprint({
        filePath: file,
        stat,
        cursorRow: { cursor_guard: `full-${'0'.repeat(64)}`, offset: stat.size, parser_version: 17, dev: String(stat.dev), ino: String(stat.ino) },
        member: { fingerprint: 'stored-member' },
        parserVersion: 17,
      }), (error) => error.code === 'EIO');
    } finally {
      transcriptSource.openTranscriptReaderSync = original;
    }
  });
});

test('empty cursor_guard + same-inode dev change replays before enrolling a full witness', () => {
  withTempDir('ctm-cursor-adopt-match-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"one":1}\n'.repeat(150)); // 1500 bytes (10 bytes/line)
    const stat = fs.statSync(file);
    const offset = 1000; // simulates "we'd previously read this far" (500 bytes remain unread)
    const row = {
      dev: String(Number(stat.dev) + 1000), // remounted: dev changed
      ino: String(stat.ino), // same inode: same file
      offset, partial_line: '', parser_version: 17, cursor_guard: '',
    };

    const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
    assert.equal(cursor.offset, 0, 'an unguarded prefix must be re-imported before it can be trusted');
    assert.equal(cursor.resetReason, 'identity-reset-legacy-prefix-replay');
  });
});

test('valid legacy tail guard is replayed before it can receive a full prefix witness', () => {
  withTempDir('ctm-cursor-legacy-upgrade-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, 'first\nsecond\nthird\n');
    const stat = fs.statSync(file);
    const row = { dev: String(stat.dev), ino: String(stat.ino), offset: stat.size, parser_version: 17,
      partial_line: '', cursor_guard: cursorTailGuard(file, stat.size) };
    const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
    assert.equal(cursor.offset, 0);
    assert.equal(cursor.resetReason, 'identity-reset-legacy-prefix-replay');
  });
});

test('legacy ingest defers an oversized full-prefix guard before source-member reconciliation', () => {
  withTempDb('ctm-cursor-prefix-deferred-', (db, dir) => {
    const file = path.join(dir, 'deferred.jsonl');
    const fd = fs.openSync(file, 'w');
    try { fs.ftruncateSync(fd, MAX_PREFIX_GUARD_BYTES + 1); } finally { fs.closeSync(fd); }
    const stat = fs.statSync(file);
    db.prepare(`INSERT INTO transcript_files(jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,
      offset,partial_line,parser_version,ingest_chunk_size,cursor_guard,status,last_error,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'',?,0,?,'ok','',datetime('now'))`)
      .run(file, 'deferred-agent', 'ctm-deferred', 'claude', String(stat.dev), String(stat.ino), stat.size,
        stat.mtimeMs, stat.size, PARSER_VERSION, `full-${'0'.repeat(64)}`);
    const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '0';
    let result;
    try { result = ingestJsonlFile(db, { filePath: file, agentSessionId: 'deferred-agent', ctmSessionId: 'ctm-deferred', provider: 'claude' }); }
    finally {
      if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
      else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
    }
    assert.equal(result.status, 'deferred');
    assert.equal(result.deferredReason, 'cursor-prefix-over-sync-budget');
    assert.equal(result.resetReason, 'cursor-prefix-deferred');
    assert.equal(result.metrics.cursorGuardDeferred, 1);
    assert.equal(result.offset, stat.size);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_source_members').get().n, 0,
      'the legacy ingest returns before source-member reconciliation');
    assert.equal(db.prepare('SELECT offset FROM transcript_files WHERE jsonl_path=?').get(file).offset, stat.size);
  });
});

test('empty cursor_guard + genuinely different inode still resets (no adoption)', () => {
  withTempDir('ctm-cursor-adopt-mismatch-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"one":1}\n{"two":2}\n');
    const stat = fs.statSync(file);
    const row = {
      dev: String(Number(stat.dev) + 1000),
      ino: String(Number(stat.ino) + 1), // different inode: genuinely a different file
      offset: stat.size, partial_line: '', parser_version: 17, cursor_guard: '',
    };
    const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
    assert.equal(cursor.offset, 0);
    assert.equal(cursor.resetReason, 'identity-reset-legacy-prefix-replay');
    assert.equal(cursor.guardAdopted, undefined);
  });
});

test('legacy guard replay is independent of the retired adoption switch', () => {
  withTempDir('ctm-cursor-adopt-killswitch-', (dir) => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, '{"one":1}\n{"two":2}\n');
    const stat = fs.statSync(file);
    const row = {
      dev: String(Number(stat.dev) + 1000),
      ino: String(stat.ino), // same inode — would adopt with the switch on
      offset: stat.size, partial_line: '', parser_version: 17, cursor_guard: '',
    };
    const prior = process.env.CTM_CURSOR_GUARD_ADOPTION;
    process.env.CTM_CURSOR_GUARD_ADOPTION = '0';
    try {
      const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
      assert.equal(cursor.offset, 0);
      assert.equal(cursor.resetReason, 'identity-reset-legacy-prefix-replay');
    } finally {
      if (prior === undefined) delete process.env.CTM_CURSOR_GUARD_ADOPTION;
      else process.env.CTM_CURSOR_GUARD_ADOPTION = prior;
    }
  });
});

test('tail-first plan records the skipped byte range and aligns by the scanner', () => {
  const plan = planTailFirstRecovery({
    cursor: { offset: 1024, partialLine: '', trimLeadingPartial: false, resetReason: '' },
    fileSize: 20 * 1024 * 1024,
    thresholdBytes: 8 * 1024 * 1024,
    tailBytes: 4 * 1024 * 1024,
  });
  assert.equal(plan.offset, 16 * 1024 * 1024);
  assert.equal(plan.trimLeadingPartial, true);
  assert.deepEqual(plan.backfillRange, {
    startOffset: 1024,
    endOffset: 16 * 1024 * 1024,
    partialLine: '',
  });
});

test('payload estimator measures large shallow catalogs instead of fabricating overflow', () => {
  const payload = {
    sessions: Array.from({ length: 1000 }, (_, index) => ({
      id: `session-${index}`,
      agents: Array.from({ length: 25 }, (_, agent) => ({ id: `${index}-${agent}`, active: false })),
    })),
  };
  const actual = Buffer.byteLength(JSON.stringify(payload));
  const estimated = estimatePayloadBytes(payload, 16 * 1024 * 1024);
  assert.ok(estimated >= actual);
  assert.ok(estimated < 16 * 1024 * 1024);
});

test('tail-first ingest exposes recent rows before a resumable byte-gap backfill', () => {
  withTempDb('ctm-tail-first-ingest-', (db, dir) => {
    ensureTranscriptTables(db);
    const file = path.join(dir, 'tail-first.jsonl');
    const lines = Array.from({ length: 160 }, (_, index) => JSON.stringify({
      type: index % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-21T00:${String(Math.floor(index / 2)).padStart(2, '0')}:00.000Z`,
      uuid: `row-${index}`,
      message: {
        role: index % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: `payload-${index}-${'x'.repeat(80)}` }],
      },
    }));
    fs.writeFileSync(file, `${lines.slice(0, 5).join('\n')}\n`);
    ingestJsonlFile(db, {
      filePath: file, agentSessionId: 'tail-first', ctmSessionId: 'ctm-tail-first', provider: 'claude',
      tailFirstThresholdBytes: 1024 * 1024,
      maxBytes: 1024 * 1024, ingestBudgetMs: 1000, ingestChunkSize: 500,
    });
    fs.appendFileSync(file, `${lines.slice(5).join('\n')}\n`);

    const first = ingestJsonlFile(db, {
      filePath: file, agentSessionId: 'tail-first', ctmSessionId: 'ctm-tail-first', provider: 'claude',
      tailFirstThresholdBytes: 2048, resetTailBytes: 2048,
      maxBytes: 4096, ingestBudgetMs: 1000, ingestChunkSize: 500,
    });
    assert.ok(first.offset > 0);
    const foregroundOffset = db.prepare(`SELECT byte_offset AS byteOffset
      FROM conversation_ingest_cursor_v2 WHERE source_id='claude:tail-first'`).get().byteOffset;
    assert.equal(foregroundOffset, first.offset);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 1);
    assert.ok(Number(rowCursorRegistry.get('tail-first')?.backfillLagBytes || 0) > 0);
    assert.ok(visibleV2Texts(db, 'ctm-tail-first').some((text) => text.startsWith('payload-159-')));

    let drain;
    let attempts = 0;
    do {
      drain = drainTranscriptByteBackfill(db, {
        maxBytes: 4096, budgetMs: 1000, ingestChunkSize: 500,
      });
      attempts += 1;
      assert.ok(attempts < 100);
      assert.equal(db.prepare(`SELECT byte_offset AS byteOffset
        FROM conversation_ingest_cursor_v2 WHERE source_id='claude:tail-first'`).get().byteOffset,
      foregroundOffset, 'backfill must never regress the foreground cursor');
    } while (drain.hasMore);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 0);
    assert.equal(Number(rowCursorRegistry.get('tail-first')?.backfillLagBytes || 0), 0);
    const texts = visibleV2Texts(db, 'ctm-tail-first');
    assert.equal(texts.length, 160);
    assert.ok(texts.some((text) => text.startsWith('payload-5-')));
    assert.equal(new Set(texts).size, 160);
    assert.equal(rowCursorRegistry.get('ctm-tail-first')?.rowCount, 160);
    assert.equal(db.prepare(`SELECT 1 FROM sqlite_master
      WHERE type IN ('table','view') AND name='session_message_rows'`).get(), undefined);
  });
});

// The proactive byte-backfill sweep no longer defers a giant, idle backlog by size — every
// eligible range drains in bounded slices (maxBytes + one line per call). `deferred` is gone.
test('byte-backfill sweep drains every range in bounded slices; no size deferral', () => {
  withTempDb('ctm-byte-backfill-slice-', (db, dir) => {
    ensureTranscriptTables(db);
    const line = (i) => JSON.stringify({
      type: i % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-21T00:0${i}:00.000Z`,
      uuid: `row-${i}`,
      message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `payload-${i}-${'x'.repeat(120)}` }] },
    });
    // ~200 KB multi-line file: single slices can't finish it, so it must advance in bounded steps.
    const giantFile = path.join(dir, 'giant.jsonl');
    const giantLines = Array.from({ length: 1500 }, (_, i) => line(i));
    fs.writeFileSync(giantFile, `${giantLines.join('\n')}\n`);
    const giantStat = fs.statSync(giantFile);
    assert.ok(giantStat.size > 64 * 1024, 'fixture must exceed maxBytes to force multiple slices');
    const smallFile = path.join(dir, 'small.jsonl');
    fs.writeFileSync(smallFile, `${[0, 1].map(line).join('\n')}\n`);
    const smallStat = fs.statSync(smallFile);
    assert.ok(smallStat.size < giantStat.size);

    const insertRange = db.prepare(`
      INSERT INTO transcript_byte_backfill_ranges
        (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
         start_offset, end_offset, next_offset, partial_line, status, updated_at)
      VALUES (?, ?, ?, ?, 'claude', 0, ?, 0, '', 'pending', datetime('now'))
    `);
    // Giant first with the oldest updated_at so the sweep's claim order picks it deterministically.
    db.prepare(`
      INSERT INTO transcript_byte_backfill_ranges
        (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
         start_offset, end_offset, next_offset, partial_line, status, updated_at)
      VALUES (?, ?, ?, ?, 'claude', 0, ?, 0, '', 'pending', datetime('now','-5 minutes'))
    `).run(giantFile, 'claude:giant', 'ctm-giant', 'giant', giantStat.size);
    insertRange.run(smallFile, 'claude:small', 'ctm-small', 'small', smallStat.size);

    // One bounded slice: the giant is NOT deferred — it advances by at most maxBytes plus the
    // remainder of the line that straddles the boundary.
    const drain = drainTranscriptByteBackfill(db, {
      maxBytes: 64 * 1024, budgetMs: 1000, ingestChunkSize: 500,
    });
    assert.equal(drain.deferred, undefined, 'size deferral is gone');
    const giantAfter = db.prepare('SELECT next_offset FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(giantFile);
    assert.ok(giantAfter, 'the giant range must still have work after one bounded slice');
    assert.ok(giantAfter.next_offset > 0, 'the giant range must advance, not be deferred');
    assert.ok(
      giantAfter.next_offset <= 64 * 1024 + line(0).length + 8,
      `one slice must stay bounded (~${64 * 1024} + one line), got ${giantAfter.next_offset}`,
    );

    // Loop the drain until it reports no more work; both rows must clear.
    let guard = 0;
    let last;
    do {
      last = drainTranscriptByteBackfill(db, { maxBytes: 64 * 1024, budgetMs: 1000, ingestChunkSize: 500 });
      guard += 1;
      assert.ok(guard < 100, 'drain must converge well under 100 iterations');
    } while (last.hasMore);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 0,
      'every range drains fully and is cleared',
    );

    // A targeted (session-open) drain works the same way for a single path.
    const targetedFile = path.join(dir, 'targeted.jsonl');
    fs.writeFileSync(targetedFile, `${[0, 1].map(line).join('\n')}\n`);
    insertRange.run(targetedFile, 'claude:targeted', 'ctm-targeted', 'targeted', fs.statSync(targetedFile).size);
    const targeted = drainTranscriptByteBackfill(db, {
      jsonlPath: targetedFile, maxBytes: 4096, budgetMs: 1000, ingestChunkSize: 500,
    });
    assert.equal(targeted.deferred, undefined);
    assert.equal(
      db.prepare('SELECT 1 FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(targetedFile),
      undefined,
      'targeted drain clears its own path',
    );
  });
});

// A range whose source cannot be resolved (not plain, not archived) can never drain;
// the sweep parks it terminally as 'missing' so it stops counting toward `remaining`.
test('byte-backfill parks a range whose source is gone as missing and stops counting it', () => {
  withTempDb('ctm-byte-backfill-missing-', (db, dir) => {
    ensureTranscriptTables(db);
    const goneFile = path.join(dir, 'does-not-exist.jsonl');
    const insertRange = db.prepare(`
      INSERT INTO transcript_byte_backfill_ranges
        (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
         start_offset, end_offset, next_offset, partial_line, status, updated_at)
      VALUES (?, ?, ?, ?, 'claude', 0, 4096, 0, '', 'pending', datetime('now'))
    `);
    insertRange.run(goneFile, 'claude:gone', 'ctm-gone', 'gone');

    const drain = drainTranscriptByteBackfill(db, { maxBytes: 64 * 1024, budgetMs: 1000, ingestChunkSize: 500 });
    const row = db.prepare('SELECT status, last_error FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(goneFile);
    assert.equal(row.status, 'missing');
    assert.equal(row.last_error, 'source-missing');
    assert.equal(drain.hasMore, false);
    assert.equal(drain.remaining, 0);
  });
});

// An error row waits 10 minutes between retries — it is neither selected nor counted
// until its updated_at is at least 10 minutes old.
test('an error range waits 10 minutes before it is retried', () => {
  withTempDb('ctm-byte-backfill-error-wait-', (db, dir) => {
    ensureTranscriptTables(db);
    const file = path.join(dir, 'error-wait.jsonl');
    fs.writeFileSync(file, `${[0, 1, 2].map((i) => JSON.stringify({
      type: i % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-21T00:0${i}:00.000Z`,
      uuid: `row-${i}`,
      message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `payload-${i}` }] },
    })).join('\n')}\n`);
    const size = fs.statSync(file).size;
    db.prepare(`
      INSERT INTO transcript_byte_backfill_ranges
        (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
         start_offset, end_offset, next_offset, partial_line, status, last_error, updated_at)
      VALUES (?, ?, ?, ?, 'claude', 0, ?, 0, '', 'error', 'boom', datetime('now'))
    `).run(file, 'claude:err', 'ctm-err', 'err', size);

    const drained = drainTranscriptByteBackfill(db, { maxBytes: 64 * 1024, budgetMs: 1000, ingestChunkSize: 500 });
    assert.equal(drained.remaining, 0, 'a fresh error row is not counted');
    assert.equal(drained.hasMore, false);
    const untouched = db.prepare('SELECT next_offset FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(file);
    assert.equal(untouched.next_offset, 0, 'a fresh error row is not selected');

    // Past the 10-minute window the same row is eligible again.
    db.prepare(`UPDATE transcript_byte_backfill_ranges SET updated_at=datetime('now','-11 minutes') WHERE jsonl_path=?`).run(file);
    const retried = drainTranscriptByteBackfill(db, { maxBytes: 64 * 1024, budgetMs: 1000, ingestChunkSize: 500 });
    const after = db.prepare('SELECT 1 FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(file);
    assert.equal(after, undefined, 'an eligible error row is retried and cleared');
    assert.equal(retried.remaining, 0);
  });
});

// When an eligible error row advances (partial drain), the v2 advance UPDATE resets it
// back to pending with an empty last_error.
test('an error range that advances returns to pending', () => {
  withTempDb('ctm-byte-backfill-error-advance-', (db, dir) => {
    ensureTranscriptTables(db);
    const line = (i) => JSON.stringify({
      type: i % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-21T00:0${i}:00.000Z`,
      uuid: `row-${i}`,
      message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `payload-${i}-${'x'.repeat(120)}` }] },
    });
    const file = path.join(dir, 'error-advance.jsonl');
    fs.writeFileSync(file, `${Array.from({ length: 1500 }, (_, i) => line(i)).join('\n')}\n`);
    const size = fs.statSync(file).size;
    assert.ok(size > 64 * 1024);
    db.prepare(`
      INSERT INTO transcript_byte_backfill_ranges
        (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
         start_offset, end_offset, next_offset, partial_line, status, last_error, updated_at)
      VALUES (?, ?, ?, ?, 'claude', 0, ?, 0, '', 'error', 'boom', datetime('now','-11 minutes'))
    `).run(file, 'claude:err-adv', 'ctm-err-adv', 'err-adv', size);

    drainTranscriptByteBackfill(db, { maxBytes: 64 * 1024, budgetMs: 1000, ingestChunkSize: 500 });
    const row = db.prepare('SELECT next_offset, status, last_error FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(file);
    assert.ok(row, 'a partial drain leaves the row in place');
    assert.ok(row.next_offset > 0, 'the error range advanced');
    assert.equal(row.status, 'pending');
    assert.equal(row.last_error, '');
  });
});

// One-drain ownership: the conversation-byte-backfill coop job is now the ONLY path that
// drains transcript_byte_backfill_ranges. A 'high'-priority (interactive/session-open) catch-up
// used to also drain its own path's gap inline (drainByteBackfillOnOpen/byteBackfillOnOpen*); the
// worker is serial and the cursor write a compare-and-swap, so that on-open fast path protected
// nothing and only starved the coop job. This test pins the removal: catchUpTranscriptFiles leaves
// a pending gap untouched, and the drain option no longer exists in production source.
test('catchUpTranscriptFiles leaves a pending byte-backfill gap for the coop job', () => {
  withTempDb('ctm-session-open-backfill-', (db, dir) => {
    ensureTranscriptTables(db);
    const file = path.join(dir, 'open-drain.jsonl');
    const lines = Array.from({ length: 40 }, (_, index) => JSON.stringify({
      type: index % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-21T01:${String(index).padStart(2, '0')}:00.000Z`,
      uuid: `open-${index}`,
      message: {
        role: index % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: `open-payload-${index}-${'x'.repeat(60)}` }],
      },
    }));
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    // Tiny thresholds force a tail-first reset on this cold first import, recording a backfill
    // gap for [0, tailStart) — the exact RC-C shape (tail caught up, history behind it pending).
    ingestJsonlFile(db, {
      filePath: file, agentSessionId: 'open-drain', ctmSessionId: 'ctm-open-drain', provider: 'claude',
      tailFirstThresholdBytes: 512, resetTailBytes: 512,
      maxBytes: 4096, ingestBudgetMs: 1000, ingestChunkSize: 500,
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 1);

    const before = db.prepare('SELECT next_offset FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(file);
    assert.equal(before.next_offset, 0, 'the gap starts at offset 0');

    catchUpTranscriptFiles(db, {
      sessionId: 'ctm-open-drain',
      filePaths: [file],
      providerByAgentId: { 'open-drain': 'claude' },
      maxBytesPerFile: 4096,
    });

    const after = db.prepare('SELECT next_offset FROM transcript_byte_backfill_ranges WHERE jsonl_path=?').get(file);
    assert.ok(after, 'the pending gap is still recorded — only the coop job drains it');
    assert.equal(after.next_offset, before.next_offset,
      'catchUpTranscriptFiles must not advance the byte-backfill gap itself');

    // The on-open drain option is gone from production source, not just unwired.
    const store = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '../lib/transcript-store.js')));
    assert.equal(store.includes('drainByteBackfillOnOpen'), false, 'the on-open drain option is gone');
    assert.equal(store.includes('byteBackfillOnOpen'), false, 'no on-open budget/chunk options remain');
    const apiPrompts = fs.readFileSync(path.join(__dirname, '../api-prompts.js'), 'utf8');
    assert.equal(apiPrompts.includes('drainByteBackfillOnOpen'), false,
      'the caller no longer wires an on-open drain');
  });
});

// One-drain ownership: the single remaining drain — one drainTranscriptByteBackfill call —
// still completes the focused session's gap ahead of an older, unfocused one (claim order).
test('one drain advances the focused session byte-backfill gap before an older unfocused one', () => {
  withTempDb('ctm-focused-drain-order-', (db, dir) => {
    ensureTranscriptTables(db);
    const focusedFile = path.join(dir, 'open-drain.jsonl');
    const focusedLines = Array.from({ length: 40 }, (_, index) => JSON.stringify({
      type: index % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-21T01:${String(index).padStart(2, '0')}:00.000Z`,
      uuid: `open-${index}`,
      message: {
        role: index % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: `open-payload-${index}-${'x'.repeat(60)}` }],
      },
    }));
    fs.writeFileSync(focusedFile, `${focusedLines.join('\n')}\n`);
    // Cold tail-first import records the focused session's gap (RC-C shape), same as the test above.
    ingestJsonlFile(db, {
      filePath: focusedFile, agentSessionId: 'open-drain', ctmSessionId: 'ctm-open-drain', provider: 'claude',
      tailFirstThresholdBytes: 512, resetTailBytes: 512,
      maxBytes: 4096, ingestBudgetMs: 1000, ingestChunkSize: 500,
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 1);

    // An older, unfocused range the sweep's claim order would otherwise reach first.
    const olderFile = path.join(dir, 'older.jsonl');
    const olderLines = Array.from({ length: 20 }, (_, index) => JSON.stringify({
      type: index % 2 ? 'assistant' : 'user',
      timestamp: `2026-07-20T01:${String(index).padStart(2, '0')}:00.000Z`,
      uuid: `older-${index}`,
      message: {
        role: index % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: `older-payload-${index}-${'x'.repeat(60)}` }],
      },
    }));
    fs.writeFileSync(olderFile, `${olderLines.join('\n')}\n`);
    db.prepare(`
      INSERT INTO transcript_byte_backfill_ranges
        (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
         start_offset, end_offset, next_offset, partial_line, status, updated_at)
      VALUES (?, 'claude:older', 'ctm-older', 'older', 'claude', 0, ?, 0, '', 'pending', datetime('now','-5 minutes'))
    `).run(olderFile, fs.statSync(olderFile).size);

    const result = drainTranscriptByteBackfill(db, {
      prioritizeCtmSessionId: 'ctm-open-drain',
      maxBytes: 16 * 1024,
      budgetMs: 1000,
      ingestChunkSize: 500,
    });
    assert.equal(result.ctmSessionId, 'ctm-open-drain', 'the focused session is claimed first');
    assert.equal(result.backfillComplete, true, 'the focused gap advances to completion');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
      WHERE ctm_session_id='ctm-open-drain'`).get().n, 0, 'the focused gap is closed');
    assert.equal(db.prepare(`SELECT next_offset FROM transcript_byte_backfill_ranges
      WHERE ctm_session_id='ctm-older'`).get().next_offset, 0,
    'the older unfocused range is left for a later slice');
  });
});

test('off-thread tail-first parse uses the same aligned cursor as apply', () => {
  withTempDb('ctm-tail-first-delta-', (db, dir) => {
    ensureTranscriptTables(db);
    const file = path.join(dir, 'tail-first-delta.jsonl');
    const lines = Array.from({ length: 100 }, (_, index) => JSON.stringify({
      type: index % 2 ? 'assistant' : 'user',
      timestamp: new Date(Date.UTC(2026, 6, 21, 1) + index * 1000).toISOString(),
      uuid: `delta-${index}`,
      message: {
        role: index % 2 ? 'assistant' : 'user',
        content: [{ type: 'text', text: `delta-payload-${index}-${'x'.repeat(80)}` }],
      },
    }));
    fs.writeFileSync(file, `${lines.slice(0, 4).join('\n')}\n`);
    ingestJsonlFile(db, {
      filePath: file, agentSessionId: 'tail-delta', ctmSessionId: 'ctm-tail-delta',
      provider: 'claude', tailFirstThresholdBytes: 1024 * 1024,
    });
    fs.appendFileSync(file, `${lines.slice(4).join('\n')}\n`);

    const win = resolveTranscriptParseWindow(db, {
      filePath: file, tailFirstThresholdBytes: 1024, resetTailBytes: 1024,
    });
    assert.equal(win.trimLeadingPartial, false);
    assert.ok(win.fromOffset > 0);
    const delta = parseTranscriptTail({ filePath: file, provider: 'claude', ...win });
    const applied = ingestJsonlFile(db, {
      filePath: file, agentSessionId: 'tail-delta', ctmSessionId: 'ctm-tail-delta',
      provider: 'claude', tailFirstThresholdBytes: 1024, resetTailBytes: 1024,
      preParsed: delta,
    });
    assert.equal(applied.refused, undefined);
    assert.ok(applied.sessionRowsInserted > 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges').get().n, 1);
  });
});

test('row projection self-bounds giant content and emits a lazy content reference', () => {
  const projected = messageRowToObject({
    ctm_session_id: 'ctm-large',
    message_index: 42,
    message_uuid: 'row-large',
    role: 'assistant',
    text: 'z'.repeat(1024 * 1024),
    timestamp: '2026-07-21T00:00:00.000Z',
    meta: JSON.stringify({ tcol: 1 }),
  }, { maxInlineBytes: 256 * 1024 });
  assert.equal(projected.truncated, true);
  assert.ok(Buffer.byteLength(projected.text) <= 256 * 1024);
  assert.equal(projected.historyIndex, 42);
  assert.equal(projected.contentOverflow.originalBytes, 1024 * 1024);
  assert.equal(projected.contentRef.href,
    '/api/session/message-content?id=ctm-large&index=42');
});

test('row projection applies the content budget to structured provider messages', () => {
  const content = [{ type: 'tool_result', content: 'z'.repeat(1024 * 1024) }];
  const projected = messageRowToObject({
    ctm_session_id: 'ctm-structured',
    message_index: 7,
    message_uuid: 'row-structured',
    role: 'assistant',
    text: '',
    timestamp: '2026-07-21T00:00:00.000Z',
    meta: JSON.stringify({ role: 'assistant', content }),
  }, { maxInlineBytes: 256 * 1024 });
  assert.equal(projected.truncated, true);
  assert.equal(typeof projected.content, 'string');
  assert.ok(Buffer.byteLength(projected.content) <= 256 * 1024);
  assert.equal(projected.contentRef.href,
    '/api/session/message-content?id=ctm-structured&index=7');
});

test('low-progress imports back off after three cycles and reset on real progress', () => {
  const tracker = createConversationImportProgressTracker({ baseDelayMs: 1000, maxDelayMs: 5000 });
  assert.equal(tracker.record('source', 10_000).backoffMs, 0);
  assert.equal(tracker.record('source', 10_000).backoffMs, 0);
  const backedOff = tracker.record('source', 10_000);
  assert.equal(backedOff.lowProgress, true);
  assert.equal(backedOff.backoffMs, 1000);
  assert.equal(tracker.record('source', 0).backoffMs, 2000);
  const recovered = tracker.record('source', 64 * 1024);
  assert.equal(recovered.lowProgress, false);
  assert.equal(recovered.backoffMs, 0);
});

test('publication state logging ignores flaps shorter than the hysteresis window', () => {
  const tracker = createStateTransitionHysteresis({ initialState: 'healthy', holdMs: 30_000 });
  assert.equal(tracker.observe('backing-off', 'busy', 0), null);
  assert.equal(tracker.observe('healthy', '', 10_000), null);
  assert.equal(tracker.observe('backing-off', 'busy', 20_000), null);
  const transition = tracker.observe('backing-off', 'busy', 50_000);
  assert.equal(transition.state, 'backing-off');
  assert.equal(tracker.snapshot(50_000).flapCount, 1);
});

test('conversation import diagnostics includes cursor lag, backfill gap, debt, and ETA', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT, ctm_session_id TEXT, provider TEXT,
      offset INTEGER, size INTEGER, status TEXT, last_error TEXT, updated_at TEXT
    );
    CREATE TABLE conversation_import_source_stats (
      source_id TEXT PRIMARY KEY, ctm_session_id TEXT, jsonl_path TEXT, cursor_offset INTEGER,
      file_size INTEGER, bytes_read INTEGER, rows_committed INTEGER, cycle_ms INTEGER,
      cursor_resets INTEGER, last_reset_reason TEXT, low_progress INTEGER, updated_at TEXT
    );
    CREATE TABLE transcript_byte_backfill_ranges (
      jsonl_path TEXT PRIMARY KEY, start_offset INTEGER, end_offset INTEGER, next_offset INTEGER,
      status TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE conversation_reindex_debt (
      ctm_session_id TEXT PRIMARY KEY, phase TEXT, dirty INTEGER, total_rows INTEGER, rows_applied INTEGER,
      last_error TEXT
    );
    CREATE TABLE conversation_recovery_progress (
      job_name TEXT PRIMARY KEY, total_bytes INTEGER, ewma_bps REAL,
      last_progress_at_ms INTEGER, last_observed_at_ms INTEGER, updated_at TEXT
    );
    INSERT INTO transcript_files VALUES ('/tmp/a.jsonl','agent','session','codex',900,1000,'ok','','now');
    INSERT INTO conversation_import_source_stats VALUES
      ('codex:agent','session','/tmp/a.jsonl',900,1000,500,5,100,2,'identity-reset-parser',1,'now');
    INSERT INTO transcript_byte_backfill_ranges (jsonl_path,start_offset,end_offset,next_offset,status)
      VALUES ('/tmp/a.jsonl',0,800,300,'pending');
    INSERT INTO conversation_reindex_debt VALUES ('session','apply',0,20,5,'');
    INSERT INTO conversation_recovery_progress VALUES
      ('conversation-byte-backfill',4096,2500,100000,100000,'now');
  `);
  const diagnostics = readConversationImportDiagnostics(db, { now: 110000 });
  assert.equal(diagnostics.sources[0].lagBytes, 600);
  assert.equal(diagnostics.sources[0].foregroundLagBytes, 100); // 1000 (size) - 900 (cursor)
  assert.equal(diagnostics.sources[0].backfillGap.lagBytes, 500);
  assert.equal(diagnostics.sources[0].reindexDebt.remainingRows, 15);
  assert.equal(diagnostics.sources[0].reindexDebt.remainingRowsEstimated, undefined); // legacy staged path
  assert.equal(diagnostics.aggregate.bytesPerSecond, 2500);
  assert.equal(diagnostics.aggregate.etaSeconds, 1);
  // Readyz-facing split — foreground (real tail lag) vs backfill (skipped-history gap).
  assert.equal(diagnostics.aggregate.foregroundLagBytes, 100);
  assert.equal(diagnostics.aggregate.backfillLagBytes, 500);
  assert.equal(diagnostics.aggregate.totalLagBytes, 600);
  assert.equal(diagnostics.sources[0].recoveryState.backfill, 'draining');
  assert.equal(readConversationImportDiagnostics(db, { sourceId: 'codex:agent' }).sources.length, 1);
  const stale = readConversationImportDiagnostics(db, { sourceId: 'codex:agent', now: 300001 });
  assert.equal(stale.sources.length, 1);
  assert.equal(stale.aggregate.bytesPerSecond, 0);
  assert.equal(stale.aggregate.etaSeconds, null);
  assert.equal(stale.sources[0].recoveryState.backfill, 'gated');
  db.close();
});

// A drain that has eligible ranges
// but has made no progress for an hour is a REPORTED state ('stalled'), and a range whose
// source is gone ('missing', terminal) must not keep counting as lag.
test('a pending range with an hour-stale progress row reports backfill stalled, a recent one drains', () => {
  const db = backfillRecoveryFixture();
  try {
    const now = 10_000_000;
    db.prepare(`INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path, ctm_session_id, agent_session_id, provider, start_offset, end_offset, next_offset, status)
      VALUES (?, ?, ?, 'claude', 0, 1000, 0, 'pending')`).run('/tmp/stall.jsonl', 'ctm-stall', 'stall');
    db.prepare(`INSERT INTO conversation_recovery_progress
      (job_name, total_bytes, ewma_bps, last_progress_at_ms, last_observed_at_ms)
      VALUES ('conversation-byte-backfill', 0, 1000, ?, ?)`)
      .run(now - 2 * 60 * 60 * 1000, now - 2 * 60 * 60 * 1000);
    const stalled = readConversationRecoveryState(db, 'ctm-stall', { now });
    assert.equal(stalled.backfill, 'stalled');
    assert.equal(stalled.backfillLagBytes, 1000);

    // Fresh progress (inside the 120 s `recent` window) with a positive rate is 'draining'.
    db.prepare(`UPDATE conversation_recovery_progress SET ewma_bps=500, last_progress_at_ms=?
      WHERE job_name='conversation-byte-backfill'`).run(now - 60_000);
    const draining = readConversationRecoveryState(db, 'ctm-stall', { now });
    assert.equal(draining.backfill, 'draining');
    assert.equal(draining.drainRateBps, 500);
  } finally { db.close(); }
});

test('a pending range created two hours ago with no progress row is stalled at the job level', () => {
  const db = backfillRecoveryFixture();
  try {
    db.prepare(`INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path, ctm_session_id, agent_session_id, provider, start_offset, end_offset, next_offset, status, created_at)
      VALUES (?, ?, ?, 'claude', 0, 4000, 0, 'pending', datetime('now','-2 hours'))`)
      .run('/tmp/created-stale.jsonl', 'ctm-created-stale', 'created-stale');
    db.prepare(`INSERT INTO transcript_files VALUES
      ('/tmp/created-stale.jsonl', 'created-stale', 'ctm-created-stale', 'claude', 0, 4000, 'pending', '', 'now')`).run();

    const state = readConversationRecoveryState(db, 'ctm-created-stale');
    assert.equal(state.backfill, 'stalled');

    const diagnostics = readConversationImportDiagnostics(db);
    assert.equal(diagnostics.aggregate.backfillStalled, true);
    assert.equal(diagnostics.aggregate.backfillPendingRanges, 1);
    assert.match(String(diagnostics.aggregate.backfillOldestPendingCreatedAt), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(diagnostics.sources[0].recoveryState.backfill, 'stalled');
  } finally { db.close(); }
});

test('a range whose source is gone (missing) is terminal and contributes zero lag', () => {
  const db = backfillRecoveryFixture();
  try {
    db.prepare(`INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path, ctm_session_id, agent_session_id, provider, start_offset, end_offset, next_offset, status)
      VALUES (?, ?, ?, 'claude', 0, 4096, 1024, 'missing')`).run('/tmp/gone.jsonl', 'ctm-gone', 'gone');
    const state = readConversationRecoveryState(db, 'ctm-gone');
    assert.equal(state.backfill, 'done');
    assert.equal(state.backfillLagBytes, 0);
  } finally { db.close(); }
});

test('byte backfill completes the focused small range first and records durable drain rate', () => {
  withTempDb('ctm-focused-backfill-', (db, dir) => {
    ensureTranscriptTables(db);
    const makeFile = (name, count) => {
      const file = path.join(dir, `${name}.jsonl`);
      const lines = Array.from({ length: count }, (_, index) => JSON.stringify({
        type: index % 2 ? 'assistant' : 'user',
        timestamp: new Date(Date.UTC(2026, 6, 21, 2) + index * 1000).toISOString(),
        uuid: `${name}-${index}`,
        message: { role: index % 2 ? 'assistant' : 'user', content: `payload-${name}-${index}-${'x'.repeat(200)}` },
      }));
      fs.writeFileSync(file, `${lines.join('\n')}\n`);
      return { file, size: fs.statSync(file).size };
    };
    const large = makeFile('large', 300);
    const focused = makeFile('focused', 8);
    const insert = db.prepare(`INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
       start_offset, end_offset, next_offset, partial_line)
      VALUES (?, ?, ?, ?, 'claude', 0, ?, 0, '')`);
    insert.run(large.file, 'large', 'ctm-large', 'large', large.size);
    insert.run(focused.file, 'focused', 'ctm-focused', 'focused', focused.size);

    const result = drainTranscriptByteBackfill(db, {
      prioritizeCtmSessionId: 'ctm-focused',
      maxBytes: 1024 * 1024,
      budgetMs: 1000,
      recordRecoveryProgress: true,
      now: () => 100_000,
    });
    assert.equal(result.ctmSessionId, 'ctm-focused');
    assert.equal(result.backfillComplete, true);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
      WHERE ctm_session_id='ctm-focused'`).get().n, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
      WHERE ctm_session_id='ctm-large'`).get().n, 1);
    const progress = db.prepare(`SELECT * FROM conversation_recovery_progress
      WHERE job_name='conversation-byte-backfill'`).get();
    assert.ok(Number(progress.total_bytes) >= focused.size);
    assert.ok(Number(progress.ewma_bps) > 0);

    drainTranscriptByteBackfill(db, {
      maxBytes: 1024 * 1024,
      budgetMs: 1000,
      now: () => 200_000,
    });
    assert.deepEqual(db.prepare(`SELECT total_bytes, ewma_bps, last_progress_at_ms
      FROM conversation_recovery_progress
      WHERE job_name='conversation-byte-backfill'`).get(), {
      total_bytes: progress.total_bytes,
      ewma_bps: progress.ewma_bps,
      last_progress_at_ms: progress.last_progress_at_ms,
    }, 'interactive drains must not contaminate background drain-rate telemetry');
  });
});

test('a real backfill drains under permanent active thrash using one half-budget token per generation', async () => {
  await withTempDbAsync('ctm-paced-backfill-', async (db, dir) => {
    ensureTranscriptTables(db);
    const file = path.join(dir, 'paced.jsonl');
    const lines = Array.from({ length: 400 }, (_, index) => JSON.stringify({
      type: index % 2 ? 'assistant' : 'user',
      timestamp: new Date(Date.UTC(2026, 6, 21, 6) + index * 1000).toISOString(),
      uuid: `paced-${index}`,
      message: { role: index % 2 ? 'assistant' : 'user', content: `paced-${index}-${'x'.repeat(1024)}` },
    }));
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const size = fs.statSync(file).size;
    db.prepare(`INSERT INTO transcript_byte_backfill_ranges
      (jsonl_path, source_id, ctm_session_id, agent_session_id, provider,
       start_offset, end_offset, next_offset, partial_line)
      VALUES (?, 'paced', 'ctm-paced', 'paced', 'claude', 0, ?, 0, '')`).run(file, size);

    let generation = 0;
    let clock = 1_000;
    let observedBudget = 0;
    const registrations = new Map();
    const scheduler = {
      register: (def) => registrations.set(def.name, def),
      wake() {},
    };
    const policy = createRecoverySchedulingPolicy({ now: () => clock });
    const coop = createCoopScheduler({ scheduler, now: () => clock, log: { error() {} } });
    coop.register({
      name: 'paced-backfill', intervalMs: 30_000, sliceBudgetMs: 200, hardCeilingMs: 1_000,
      startGate: ({ status }) => policy.evaluate({
        jobName: 'paced-backfill', status,
        pressure: { shedding: true, activeThrash: true, batchTokenGeneration: generation },
      }),
      step: async ({ sliceBudgetMs }) => {
        observedBudget = sliceBudgetMs;
        return drainTranscriptByteBackfill(db, {
          maxBytes: 128 * 1024, budgetMs: sliceBudgetMs, ingestChunkSize: 50,
          now: () => clock, logger() {},
        });
      },
    });

    let result = { hasMore: true };
    let slices = 0;
    while (result.hasMore) {
      generation += 1;
      clock += 30_000;
      result = await coop._drive('paced-backfill');
      assert.equal(observedBudget, 100);
      assert.ok(++slices < 30);
    }
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM transcript_byte_backfill_ranges
      WHERE ctm_session_id='ctm-paced'`).get().n, 0);
    const status = coop.statusReport()[0];
    assert.ok(status.productiveSteps > 0);
    assert.equal(status.starvationAlarms, 0);
  });
});

test('client degradation states keep last-good data and expose retry banners', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const streamSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-view.js'), 'utf8');
  const loadingSource = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'conversation-loading-state.js'),
    'utf8',
  );
  assert.match(indexSource, /ctm_recent_sessions_last_good_v1/);
  assert.match(indexSource, /catalogDegraded/);
  assert.match(indexSource, /recent-refreshing-chip/);
  assert.match(streamSource, /resp\.status === 503/);
  assert.match(streamSource, /CTM_CONVERSATION_HISTORY_DEFERRED/);
  assert.match(loadingSource, /Earlier history is still being indexed\./);
  assert.match(loadingSource, /Conversation history could not be loaded\./);
});

test('recovery jobs use the starvation-proof policy instead of the raw shedding boolean', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(serverSource, /createRecoverySchedulingPolicy/);
  assert.match(serverSource, /CTM_RECOVERY_MIN_PROGRESS_MS/);
  for (const [name, next] of [
    ['conversation-import', 'domain-split-advance'],
  ]) {
    const start = serverSource.indexOf(`name: '${name}'`);
    const end = serverSource.indexOf(`name: '${next}'`, start);
    const registration = serverSource.slice(start, end);
    assert.match(registration, /_recoverySchedulingPolicy\.evaluate/);
    assert.doesNotMatch(registration, /_underTransientLoadSurge/);
  }
  // apiSessionMessages moved to lib/api/session-messages.js; read server.js plus that
  // module (deps prefix stripped) and bound the slice at the module's next declaration.
  const serverWithSessionMessages = `${serverSource}\n${require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js'))).replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/")}`;
  const messagesStart = serverWithSessionMessages.indexOf('async function apiSessionMessages');
  const messagesEnd = serverWithSessionMessages.indexOf('\nasync function _computePromptMessagesFromFreshestSource', messagesStart);
  assert.match(serverWithSessionMessages.slice(messagesStart, messagesEnd), /_focusConversationRecovery\(sessionId\)/);
  assert.match(serverSource, /_currentConversationRecoveryFocusSessionId\(\)/);
});

// By POSITION (post-landing defect of the conversation view):
// a subagent transcript that ran under the FIRST prompt is often ingested after
// a LATER prompt is already stored. Its rows must still be owned by the prompt
// they followed in time, not by whichever prompt was newest at ingest time.
test('a late-ingested subagent transcript is owned by the prompt it ran under, not the newest one', () => {
  withTempDb('ctm-subagent-owner-', (db, dir) => {
    const row = (type, text, timestamp, uuid) => JSON.stringify({
      type, timestamp, uuid, cwd: '/tmp/project',
      ...(type === 'assistant' ? { parentUuid: `${uuid}-parent` } : {}),
      message: { role: type, content: [{ type: 'text', text }] },
    });
    const main = path.join(dir, 'parent-session.jsonl');
    fs.writeFileSync(main, [
      row('user', 'First ask', '2026-05-17T10:00:00.000Z', 'u1'),
      row('assistant', 'First answer.', '2026-05-17T10:00:05.000Z', 'a1'),
      row('user', 'Second ask', '2026-05-17T12:00:00.000Z', 'u2'),
      row('assistant', 'Second answer.', '2026-05-17T12:00:05.000Z', 'a2'),
    ].join('\n') + '\n');
    ingestJsonlFile(db, { filePath: main, agentSessionId: 'parent-session', ctmSessionId: 'ctm-owner-parent', provider: 'claude' });

    const subagentDir = path.join(dir, 'parent-session', 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    const worker = path.join(subagentDir, 'agent-worker.jsonl');
    fs.writeFileSync(worker, [
      row('user', 'Census the repo for the first ask', '2026-05-17T10:30:00.000Z', 'w1'),
      row('assistant', 'Census done.', '2026-05-17T10:31:00.000Z', 'w2'),
    ].join('\n') + '\n');
    ingestJsonlFile(db, { filePath: worker, agentSessionId: 'agent-worker', ctmSessionId: 'ctm-owner-parent', provider: 'claude' });

    const turnOf = (text) => db.prepare(
      'SELECT turn_id FROM conversation_text_items_v2 WHERE session_id=? AND text=?',
    ).get('ctm-owner-parent', text)?.turn_id;
    const first = turnOf('First ask');
    const second = turnOf('Second ask');
    assert.ok(first && second && first !== second, `two human prompts mint two turns (${first}, ${second})`);
    assert.equal(turnOf('Census the repo for the first ask'), first, 'the subagent prompt ran under the first ask');
    assert.equal(turnOf('Census done.'), first, 'and so did its answer');
    assert.equal(turnOf('Second answer.'), second);
  });
});

// ---------------------------------------------------------------------------
// Moved from tests/conversation-cursor-anchor.test.js (freeze-file consolidation;
// the commit gate's test-file-count lint caps the number of test files).
//
// The O(1) anchor guard primitive - round trip, append stability,
// truncation, window sensitivity, the accepted mid-file blind spot, malformed inputs, and
// the O(1) read budget on a 300 MB sparse file. Plus the resolveStartCursor anchor branch
// ---------------------------------------------------------------------------

test.after(() => {
  cleanupAnchorDir();
});

test('anchor round trip at offsets 0, 100, 4096 and 10000', () => {
  const file = anchorWriteFile('roundtrip.jsonl', anchorPattern(12000));
  for (const offset of [0, 100, 4096, 10000]) {
    const guard = cursorAnchorGuard(file, offset);
    assert.ok(guard.startsWith(ANCHOR_PREFIX), 'offset ' + offset + ' carries the anchor prefix');
    const parsed = parseAnchorGuard(guard);
    assert.ok(parsed, 'offset ' + offset + ' parses');
    assert.equal(parsed.offset, offset);
    assert.equal(parsed.headLen, Math.min(offset, ANCHOR_WINDOW_BYTES));
    assert.equal(parsed.tailLen, Math.min(offset, ANCHOR_WINDOW_BYTES));
    assert.equal(verifyCursorAnchor(file, offset, guard), true, 'offset ' + offset + ' verifies');
  }
});

test('offset 0 guard is empty-windowed and still round trips', () => {
  const file = anchorWriteFile('zero.jsonl', anchorPattern(64));
  const guard = cursorAnchorGuard(file, 0);
  const parsed = parseAnchorGuard(guard);
  assert.deepEqual(
    { offset: parsed.offset, headLen: parsed.headLen, head: parsed.head, tailLen: parsed.tailLen, tail: parsed.tail },
    { offset: 0, headLen: 0, head: '', tailLen: 0, tail: '' },
  );
  assert.equal(verifyCursorAnchor(file, 0, guard), true);
  assert.equal(verifyCursorAnchor(file, 1, guard), false, 'offset must match the guard');
});

test('an append keeps the anchor valid', () => {
  const file = anchorWriteFile('append.jsonl', anchorPattern(10000));
  const guard = cursorAnchorGuard(file, 10000);
  fs.appendFileSync(file, anchorPattern(500, 3));
  assert.equal(fs.statSync(file).size, 10500);
  assert.equal(verifyCursorAnchor(file, 10000, guard), true, 'a growing file never invalidates a valid cursor');
});

test('a truncation below the offset makes the anchor invalid', () => {
  const file = anchorWriteFile('truncate.jsonl', anchorPattern(10000));
  const guard = cursorAnchorGuard(file, 10000);
  const fd = fs.openSync(file, 'r+');
  try { fs.ftruncateSync(fd, 5000); } finally { fs.closeSync(fd); }
  assert.equal(verifyCursorAnchor(file, 10000, guard), false);
});

test('one flipped byte in the head window makes the anchor invalid', () => {
  const file = anchorWriteFile('head-flip.jsonl', anchorPattern(10000));
  const guard = cursorAnchorGuard(file, 10000);
  anchorFlip(file, 10);
  assert.equal(verifyCursorAnchor(file, 10000, guard), false);
});

test('one flipped byte in the tail window makes the anchor invalid', () => {
  const file = anchorWriteFile('tail-flip.jsonl', anchorPattern(10000));
  const guard = cursorAnchorGuard(file, 10000);
  anchorFlip(file, 9500); // inside [offset - 4096, offset) = [5904, 10000)
  assert.equal(verifyCursorAnchor(file, 10000, guard), false);
});

test('documents the accepted mid-file blind spot', () => {
  // Head covers [0, 4096); tail covers [5904, 10000). A rewrite strictly between them is
  // the accepted blind spot shared with every surveyed tailer.
  const file = anchorWriteFile('blind-spot.jsonl', anchorPattern(10000));
  const guard = cursorAnchorGuard(file, 10000);
  anchorFlip(file, 5000); // strictly between 4096 and 5904
  assert.equal(verifyCursorAnchor(file, 10000, guard), true, 'mid-file rewrite between the two windows is undetected');
  // Byte 6000 is NOT in that gap: it falls inside the tail window, so it IS caught.
  anchorFlip(file, 6000);
  assert.equal(verifyCursorAnchor(file, 10000, guard), false, 'byte 6000 lies in the tail window and is detected');
});

test('malformed and other-prefix guards parse to null and verify false', () => {
  const file = anchorWriteFile('malformed.jsonl', anchorPattern(4096));
  const valid = cursorAnchorGuard(file, 4096);
  const parsedValid = parseAnchorGuard(valid);
  const good = { v: 1, offset: 4096, headLen: 4096, head: parsedValid.head, tailLen: 4096, tail: parsedValid.tail };
  const malformed = [
    '', 'full-' + '0'.repeat(64), 'full-manifest-v1:abc', 'full-progress-v1:abc', 'anchor-v2:abc',
    ANCHOR_PREFIX, ANCHOR_PREFIX + 'not-base64!!',
    anchorEncodeAnchor(Object.assign({}, good, { v: 2 })),
    anchorEncodeAnchor(Object.assign({}, good, { offset: -1 })),
    anchorEncodeAnchor(Object.assign({}, good, { offset: 1.5 })),
    anchorEncodeAnchor(Object.assign({}, good, { headLen: 4095 })),
    anchorEncodeAnchor(Object.assign({}, good, { tailLen: 0 })),
    anchorEncodeAnchor(Object.assign({}, good, { head: 'AB'.repeat(32) })),
    anchorEncodeAnchor(Object.assign({}, good, { head: 'a'.repeat(63) })),
    anchorEncodeAnchor(Object.assign({}, good, { tail: '' })),
    anchorEncodeAnchor({ v: 1, offset: 0, headLen: 0, head: 'ab', tailLen: 0, tail: '' }),
  ];
  for (const guard of malformed) {
    const label = JSON.stringify(String(guard).slice(0, 24));
    assert.equal(parseAnchorGuard(guard), null, 'parseAnchorGuard rejects ' + label);
    assert.equal(verifyCursorAnchor(file, 4096, guard), false, 'verifyCursorAnchor rejects ' + label);
  }
  assert.ok(parseAnchorGuard(valid), 'the valid guard still parses');
  assert.equal(verifyCursorAnchor(file, 4096, valid), true);
});

test('cursorAnchorGuard reads at most 8 KiB on a 300 MB sparse file', () => {
  const file = path.join(anchorDirPath(), 'sparse-300mb.jsonl');
  const size = 300 * 1024 * 1024;
  const fd = fs.openSync(file, 'w');
  try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); }
  const metrics = {};
  const guard = cursorAnchorGuard(file, size, metrics);
  assert.equal(parseAnchorGuard(guard).offset, size);
  assert.ok(Number(metrics.guardBytesRead) <= 8192, 'guardBytesRead must be <= 8192, got ' + metrics.guardBytesRead);
  assert.equal(Number(metrics.fsReadCalls), 2, 'one head read and one tail read');
  assert.equal(verifyCursorAnchor(file, size, guard), true);
});

test('resolveStartCursor keeps the offset for a valid anchor and flags anchorVerified', () => {
  const file = anchorWriteFile('resolve-valid.jsonl', anchorPattern(10000));
  const stat = fs.statSync(file);
  const row = {
    dev: String(stat.dev), ino: String(stat.ino), offset: 10000, partial_line: '',
    parser_version: 17, cursor_guard: cursorAnchorGuard(file, 10000),
  };
  const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
  assert.equal(cursor.offset, 10000);
  assert.equal(cursor.resetReason, '');
  assert.equal(cursor.anchorVerified, true);
  assert.equal(cursor.identityRestamp, false);
  assert.equal(cursor.guardAdopted, false);
});

test('resolveStartCursor reports identity-reset-anchor-mismatch for a broken anchor', () => {
  const file = anchorWriteFile('resolve-mismatch.jsonl', anchorPattern(10000));
  const stat = fs.statSync(file);
  const guard = cursorAnchorGuard(file, 10000);
  anchorFlip(file, 20);
  const row = {
    dev: String(stat.dev), ino: String(stat.ino), offset: 10000, partial_line: '',
    parser_version: 17, cursor_guard: guard,
  };
  const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
  assert.equal(cursor.offset, 0);
  assert.equal(cursor.resetReason, 'identity-reset-anchor-mismatch');
});

test('a shrunk file still reports identity-reset-shrunk before the anchor check', () => {
  const file = anchorWriteFile('resolve-shrunk.jsonl', anchorPattern(10000));
  const stat = fs.statSync(file);
  const row = {
    dev: String(stat.dev), ino: String(stat.ino), offset: stat.size + 1, partial_line: '',
    parser_version: 17, cursor_guard: cursorAnchorGuard(file, stat.size),
  };
  assert.equal(resolveStartCursor(row, stat, 17, { filePath: file }).resetReason, 'identity-reset-shrunk');
});

test('a dev change with the same ino keeps the anchor valid', () => {
  const file = anchorWriteFile('resolve-dev.jsonl', anchorPattern(10000));
  const stat = fs.statSync(file);
  const row = {
    dev: String(Number(stat.dev) + 1000), ino: String(stat.ino), offset: 10000,
    partial_line: '', parser_version: 17, cursor_guard: cursorAnchorGuard(file, 10000),
  };
  const cursor = resolveStartCursor(row, stat, 17, { filePath: file });
  assert.equal(cursor.offset, 10000, 'dev is no longer part of anchor identity');
  assert.equal(cursor.resetReason, '');
  assert.equal(cursor.anchorVerified, true);
});

// Source-text assertions. Read by path so a rename fails with
// ENOENT instead of passing vacuously.
test('cursor-guard-owner.js no longer references the whole-prefix proof or its budget', () => {
  const owner = fs.readFileSync(path.join(__dirname, '../lib/conversation-import/cursor-guard-owner.js'), 'utf8');
  const forbidden = [
    'resumablePrefixGuard',
    'cursorFullGuard',
    'PREFIX_MANIFEST_PROGRESS',
    'PROGRESS_PREFIX',
    'MAX_PREFIX_GUARD_BYTES',
    'prefixManifestGuard',
    'persistCursorGuardProgress',
    'bindManifestReceipt',
    'cursor-prefix-verification-in-progress',
  ];
  for (const name of forbidden) {
    assert.equal(owner.includes(name), false, 'cursor-guard-owner.js must not reference ' + name);
  }
});

test('bak-cursor-owner.js seeds from an anchor, not a full-prefix guard', () => {
  const owner = fs.readFileSync(path.join(__dirname, '../lib/conversation-import/bak-cursor-owner.js'), 'utf8');
  assert.equal(owner.includes('cursorFullGuard'), false, 'the full-prefix guard is gone');
  assert.ok(owner.includes('parseAnchorGuard'), 'it parses an anchor');
  assert.ok(owner.includes('verifyCursorAnchor'), 'it verifies an anchor');
});

test('v2SourceFingerprint no longer hashes stat.dev', () => {
  const source = fs.readFileSync(path.join(__dirname, '../lib/transcript-source-identity.js'), 'utf8');
  const start = source.indexOf('function v2SourceFingerprint');
  assert.ok(start >= 0, 'the function exists');
  const body = source.slice(start, source.indexOf('\n}', start));
  assert.equal(body.includes('dev'), false, 'the fingerprint recipe must not read dev');
  assert.ok(body.includes('stat.ino'), 'it still reads ino');
  assert.ok(body.includes('conversation-transcript-source-v2\\0'), 'the prefix string is unchanged');
});

test('the conversation-byte-backfill coop job is registered and dispatches the drain op', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf("name: 'conversation-byte-backfill'");
  assert.ok(start >= 0, 'the conversation-byte-backfill coop job is registered');
  const nextEnd = server.indexOf('\n  });', start);
  const block = nextEnd > start ? server.slice(start, nextEnd) : server.slice(start, start + 1600);
  assert.ok(block.includes('drainTranscriptByteBackfill'), 'the step dispatches the drain op');
  assert.ok(block.includes('_currentConversationRecoveryFocusSessionId()'), 'focused session first');
  assert.ok(block.includes('recordRecoveryProgress: true'), 'records recovery progress');
  assert.equal(block.includes('giantDeferThresholds'), false, 'no giant-defer leftovers');
  assert.ok(server.includes('_registerConversationByteBackfillJob();'), 'boot registers the job');
  assert.equal(require('../lib/db-owner-op-registry').DB_OWNER_OPS.drainTranscriptByteBackfill.cooperative, true);
});

// One-drain ownership: the coop job is the ONLY drain, so its startGate must no longer be
// gated on _conversationImportRunning — that gate denied the job on every tick for ~9 minutes on
// dev while the serial worker and compare-and-swap cursor write protected nothing. The
// db-worker-degraded gate (real backpressure) stays.
test('the conversation-byte-backfill job is not gated on conversation-import-running', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = server.indexOf('function _registerConversationByteBackfillJob()');
  assert.ok(start >= 0, 'the job registration function exists');
  const end = server.indexOf('\n}\n', start);
  assert.ok(end > start, 'the function body is delimited');
  const body = server.slice(start, end);
  assert.equal(body.includes('_conversationImportRunning'), false,
    'the conversation-import-running hard gate is gone');
  assert.equal(body.includes('conversation-import-running'), false,
    'no leftover conversation-import-running reason string');
  assert.ok(body.includes('db-worker-degraded'),
    'the db-worker-degraded gate is retained');
});
