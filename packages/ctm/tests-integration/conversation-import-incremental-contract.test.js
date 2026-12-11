'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const sourceRegistry = require('../lib/conversation-source-registry');
const {
  createMemdaDeltaCheckpoint,
  readMemdaIncrementalDelta,
} = require('../lib/memda-incremental-import');
const {
  runIncrementalImportControlPlaneMigration,
} = require('../lib/migrations/v15-incremental-import-control-plane');
const {
  createPartialMutationContinuation,
  resolvePendingMutationOffset,
} = require('../lib/conversation-import/memda-mutation-continuation');
const { readCompleteLines } = require('../lib/conversation-import/bounded-line-reader');

function line(value) {
  return `${JSON.stringify(value)}\n`;
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('source freshness debt is durable, coalesced, and claimed through an indexed plan', () => {
  const dir = tempDir('ctm-source-debt-');
  const dbPath = path.join(dir, 'debt.db');
  let db = new Database(dbPath);
  try {
    sourceRegistry.ensureConversationKernelTables(db);
    sourceRegistry.enrollConversationSource(db, {
      sourceId: 'codex:agent-a',
      provider: 'codex',
      adapterKind: 'append-log',
      canonicalSessionId: 'ctm-a',
      logicalSessionKey: 'agent-a',
      lineageGroup: 'codex:agent-a',
    });
    sourceRegistry.upsertConversationSourceMember(db, 'codex:agent-a', {
      memberId: 'rollout.jsonl',
      locator: '/tmp/rollout.jsonl',
      observedSize: 10,
      byteCursor: 10,
    });
    sourceRegistry.observeConversationSourceMember(db, 'codex:agent-a', {
      memberId: 'rollout.jsonl',
      locator: '/tmp/rollout.jsonl',
      observedSize: 42,
      observedMtimeMs: 123,
      reason: 'watcher-change',
      priority: 1,
    });
    sourceRegistry.markConversationSourceDebt(db, 'codex:agent-a', {
      reason: 'codex-file-change',
      priority: 0,
    });
    db.close();

    db = new Database(dbPath);
    const debt = sourceRegistry.listConversationSourceDebt(db, { limit: 10 });
    assert.equal(debt.length, 1, 'repeated hints coalesce by source id and survive reopen');
    assert.equal(debt[0].sourceId, 'codex:agent-a');
    assert.equal(debt[0].canonicalSessionId, 'ctm-a');
    assert.equal(debt[0].observedSize, 42);
    assert.equal(debt[0].committedBytes, 10);

    const deferredAt = 2_000_000;
    sourceRegistry.markConversationSourceDebt(db, 'codex:agent-a', {
      reason: 'pipeline-error',
      notBeforeMs: deferredAt + 1_000,
      nowMs: deferredAt,
    });
    assert.equal(sourceRegistry.listConversationSourceDebt(db, {
      limit: 10,
      nowMs: deferredAt,
    }).length, 0, 'explicit retry backoff must not be collapsed by an existing debt row');
    assert.equal(sourceRegistry.listConversationSourceDebt(db, {
      limit: 10,
      nowMs: deferredAt + 1_000,
    }).length, 1);

    sourceRegistry.markConversationSourceDebt(db, 'codex:agent-a', {
      reason: 'source-audit-change',
      nowMs: deferredAt + 1,
    });
    assert.equal(sourceRegistry.listConversationSourceDebt(db, {
      limit: 10,
      nowMs: deferredAt + 1,
    }).length, 1, 'fresh source evidence makes deferred debt runnable immediately');

    const plan = db.prepare(`EXPLAIN QUERY PLAN
      SELECT d.source_id
        FROM conversation_source_debt d
       WHERE d.not_before_ms <= ?
       ORDER BY d.priority ASC, d.updated_at_ms ASC
       LIMIT ?`).all(Date.now(), 10);
    assert.ok(plan.some((row) => /idx_conversation_source_debt_claim/i.test(row.detail)), plan);
    assert.ok(!plan.some((row) => /SCAN d$/i.test(row.detail)), plan);

    sourceRegistry.clearConversationSourceDebt(db, 'codex:agent-a');
    assert.equal(sourceRegistry.listConversationSourceDebt(db, { limit: 10 }).length, 0);
  } finally {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy deterministic delta debt is repaired once and future invalid debt stays quarantined', () => {
  const db = new Database(':memory:');
  try {
    sourceRegistry.ensureConversationKernelTables(db);
    sourceRegistry.enrollConversationSource(db, {
      sourceId: 'claude:legacy-invalid',
      provider: 'claude',
      adapterKind: 'compound-log',
      canonicalSessionId: 'ctm-invalid',
      logicalSessionKey: 'legacy-invalid',
    });
    sourceRegistry.markConversationSourceDebt(db, 'claude:legacy-invalid', {
      memberId: 'legacy-invalid.jsonl',
      reason: 'registry-debt',
      notBeforeMs: Date.now() + 60_000,
    });
    sourceRegistry.failConversationSourceDebt(
      db,
      'claude:legacy-invalid',
      new Error('sourceEventKey must be non-empty and unique in a delta'),
    );
    sourceRegistry.quarantineConversationSourceDebt(
      db,
      'claude:legacy-invalid',
      'conversation-delta-invalid: sourceEventKey must be non-empty and unique in a delta',
    );

    assert.equal(sourceRegistry.repairLegacyConversationDeltaDebt(db), 1);
    const repaired = sourceRegistry.listConversationSourceDebt(db, { limit: 10 })[0];
    assert.equal(repaired.sourceId, 'claude:legacy-invalid');
    assert.equal(repaired.reason, 'repair-conversation-delta-ordinal');
    assert.equal(repaired.attempts, 0);
    assert.equal(repaired.lastError, '');
    assert.equal(sourceRegistry.repairLegacyConversationDeltaDebt(db), 0);

    sourceRegistry.quarantineConversationSourceDebt(
      db,
      'claude:legacy-invalid',
      'conversation-delta-invalid: sourceEventKey must be non-empty and unique in a delta',
    );
    assert.equal(sourceRegistry.listConversationSourceDebt(db, { limit: 10 }).length, 0,
      'a deterministic failure after repair remains parked');
    assert.equal(sourceRegistry.repairLegacyConversationDeltaDebt(db), 0,
      'the repair marker prevents a restart loop');
  } finally {
    db.close();
  }
});

test('source audit cursor resumes between members that share the same locator hash', () => {
  const db = new Database(':memory:');
  try {
    sourceRegistry.ensureConversationKernelTables(db);
    for (const sourceId of ['claude:a', 'claude:b']) {
      sourceRegistry.enrollConversationSource(db, {
        sourceId,
        provider: 'claude',
        adapterKind: 'compound-log',
        canonicalSessionId: `ctm-${sourceId.at(-1)}`,
        logicalSessionKey: sourceId,
      });
      sourceRegistry.upsertConversationSourceMember(db, sourceId, {
        memberId: 'history.jsonl',
        locator: '/tmp/shared-history.jsonl',
      });
    }

    const first = sourceRegistry.listConversationSourceMembersForAudit(db, { limit: 1 });
    const second = sourceRegistry.listConversationSourceMembersForAudit(db, {
      cursor: first[0].auditCursor,
      limit: 1,
    });
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.notEqual(second[0].sourceId, first[0].sourceId);
    assert.equal(sourceRegistry.listConversationSourceMembersForAudit(db, {
      cursor: second[0].auditCursor,
      limit: 1,
    }).length, 0);

    const plan = db.prepare(`EXPLAIN QUERY PLAN
      SELECT m.source_id
        FROM conversation_source_members m INDEXED BY idx_conversation_source_members_audit
       WHERE (m.locator_hash, m.source_id, m.member_id) > (?, ?, ?)
       ORDER BY m.locator_hash, m.source_id, m.member_id
       LIMIT ?`).all('', '', '', 1);
    assert.ok(plan.some((row) => /idx_conversation_source_members_audit/i.test(row.detail)), plan);
  } finally {
    db.close();
  }
});

test('bounded line reads rewind an incomplete UTF-8 suffix before resuming', () => {
  const dir = tempDir('ctm-utf8-boundary-');
  const filePath = path.join(dir, 'history.jsonl');
  try {
    const prefix = '{"text":"';
    const document = `${prefix}\u{1f642}"}\n`;
    fs.writeFileSync(filePath, document);
    const splitInsideCodePoint = Buffer.byteLength(prefix) + 2;

    const first = readCompleteLines(filePath, { maxBytes: splitInsideCodePoint });
    assert.equal(first.lines.length, 0);
    assert.equal(first.nextOffset, Buffer.byteLength(prefix));
    assert.equal(first.partialLine, prefix);

    const second = readCompleteLines(filePath, {
      startOffset: first.nextOffset,
      partialLine: first.partialLine,
      maxBytes: fs.statSync(filePath).size - first.nextOffset,
    });
    assert.equal(second.lines.length, 1);
    assert.equal(second.lines[0].line, document.trimEnd());
    assert.equal(second.nextOffset, fs.statSync(filePath).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrade automatically and resumably seeds debt without resetting a proven cursor', () => {
  const db = new Database(':memory:');
  try {
    sourceRegistry.ensureConversationKernelTables(db);
    sourceRegistry.enrollConversationSource(db, {
      sourceId: 'claude:agent-upgrade', provider: 'claude', adapterKind: 'compound-log',
      canonicalSessionId: 'ctm-upgrade', logicalSessionKey: 'agent-upgrade',
    });
    sourceRegistry.upsertConversationSourceMember(db, 'claude:agent-upgrade', {
      memberId: 'history.jsonl', locator: '/tmp/history.jsonl',
      observedSize: 200, byteCursor: 125, partialLine: 'partial',
      committedHwm: { bytes: 125 },
    });

    const first = runIncrementalImportControlPlaneMigration(db, { limit: 1 });
    assert.equal(first.complete, false, 'exact-size batches persist a continuation cursor');
    assert.equal(sourceRegistry.listConversationSourceMembers(db, 'claude:agent-upgrade')[0].byteCursor, 125);
    assert.equal(sourceRegistry.listConversationSourceDebt(db, { limit: 10 }).length, 1);

    const second = runIncrementalImportControlPlaneMigration(db, { limit: 1 });
    assert.equal(second.complete, true);
    assert.equal(runIncrementalImportControlPlaneMigration(db, { limit: 1 }).complete, true);
    assert.equal(sourceRegistry.listConversationSourceDebt(db, { limit: 10 }).length, 1,
      'restart/replay coalesces the same source debt');
  } finally {
    db.close();
  }
});

test('Memda durable fold resumes after a fresh process boundary and updates the original permission row', async () => {
  const dir = tempDir('ctm-memda-delta-');
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const prefix = [
      line({ type: 'session_meta', provider: 'memda', sessionId: 'session-a', cwd: '/tmp/project' }),
      line({ type: 'user', provider: 'memda', uuid: 'user-1', content: 'run it', timestamp: '2026-07-17T00:00:00.000Z' }),
      line({
        type: 'memda_part', partType: 'permission_request', uuid: 'perm-row-1', parentUuid: 'user-1',
        timestamp: '2026-07-17T00:00:01.000Z',
        data: { permId: 'permission-1', tool: 'run_shell', command: 'make deploy' },
      }),
    ].join('');
    fs.writeFileSync(filePath, prefix);

    const first = await readMemdaIncrementalDelta({ filePath, maxBytes: 1024 * 1024 });
    assert.equal(first.bytesRead, Buffer.byteLength(prefix));
    assert.equal(first.hasMore, false);
    const pending = first.messages.find((message) => message.uuid === 'perm-row-1');
    assert.equal(pending.metadata.permission.status, 'pending');

    const persisted = JSON.parse(JSON.stringify(first.checkpoint));
    const resolution = line({
      type: 'memda_part', partType: 'permission_resolved', uuid: 'resolution-1',
      parentUuid: 'perm-row-1', timestamp: '2026-07-17T00:00:02.000Z',
      data: { permId: 'permission-1', decision: 'allow', source: 'user' },
    });
    fs.appendFileSync(filePath, resolution);

    const resumed = await readMemdaIncrementalDelta({
      filePath,
      checkpoint: persisted,
      maxBytes: 1024 * 1024,
    });
    assert.equal(resumed.bytesRead, Buffer.byteLength(resolution), 'restart reads only appended source bytes');
    assert.equal(resumed.resetReason, '');
    assert.equal(resumed.messages.length, 1);
    assert.equal(resumed.messages[0].uuid, 'perm-row-1', 'resolution upserts the stable original row');
    assert.equal(resumed.messages[0].metadata.permission.status, 'resolved');
    assert.equal(resumed.messages[0].metadata.permission.decision, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda durable fold carries provider attempt evidence across a checkpoint boundary', async () => {
  const dir = tempDir('ctm-memda-provider-attempt-delta-');
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const prefix = [
      line({ type: 'user', provider: 'memda', uuid: 'user-attempt', content: 'finish it' }),
      line({
        type: 'memda_part',
        partType: 'provider_attempt_error',
        uuid: 'provider-attempt-1',
        parentUuid: 'user-attempt',
        data: {
          message: 'The provider exceeded the request deadline.',
          messageId: 'assistant-attempt-1',
          providerError: {
            channel: 'provider_deadline',
            channelCode: 'MEMDA_REQUEST_DEADLINE',
          },
        },
      }),
    ].join('');
    fs.writeFileSync(filePath, prefix);

    const first = await readMemdaIncrementalDelta({ filePath, maxBytes: 1024 * 1024 });
    const persisted = JSON.parse(JSON.stringify(first.checkpoint));
    assert.equal(persisted.fold.pendingProviderAttempts.length, 1);

    const completion = line({
      type: 'assistant',
      uuid: 'assistant-final',
      parentUuid: 'provider-attempt-1',
      content: 'The raised-deadline retry completed.',
    });
    fs.appendFileSync(filePath, completion);

    const resumed = await readMemdaIncrementalDelta({
      filePath,
      checkpoint: persisted,
      maxBytes: 1024 * 1024,
    });
    const activity = resumed.messages.find((message) => message.liveActivity);
    assert.ok(activity);
    assert.equal(activity.metadata.providerAttempts.length, 1);
    assert.equal(activity.metadata.providerAttempts[0].messageId, 'assistant-attempt-1');
    assert.equal(activity.metadata.providerAttempts[0].providerError.channel, 'provider_deadline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda durable fold removes an EOF provisional assistant when its canonical final arrives', async () => {
  const dir = tempDir('ctm-memda-provisional-final-delta-');
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const streamed = 'This is a deliberately long streamed answer. '.repeat(8);
    const prefix = [
      line({
        type: 'user', uuid: 'user-provisional', content: 'finish the answer',
        timestamp: '2026-08-15T23:46:44.000Z',
      }),
      line({
        type: 'memda_part', partType: 'text', uuid: 'part-provisional',
        parentUuid: 'user-provisional', timestamp: '2026-08-15T23:46:45.710Z',
        data: { messageId: 'assistant-lineage-1', text: streamed },
      }),
    ].join('');
    fs.writeFileSync(filePath, prefix);

    const first = await readMemdaIncrementalDelta({ filePath, maxBytes: 1024 * 1024 });
    const provisional = first.messages.find((message) => (
      message.role === 'assistant' && message.metadata?.source === 'memda-text-part'
    ));
    assert.ok(provisional, 'EOF materializes the useful provisional assistant');
    assert.equal(provisional.text, streamed.trim());

    const canonicalRow = line({
      type: 'assistant', uuid: 'canonical-final', parentUuid: 'user-provisional',
      timestamp: '2026-08-15T23:46:46.947Z',
      content: `${streamed}The canonical final is complete.`,
      model: 'claude-opus-5',
    });
    fs.appendFileSync(filePath, canonicalRow);
    const completed = await readMemdaIncrementalDelta({
      filePath,
      checkpoint: JSON.parse(JSON.stringify(first.checkpoint)),
      maxBytes: 1024 * 1024,
    });

    assert.ok(completed.messages.some((message) => message.uuid === 'canonical-final'));
    assert.deepEqual(completed.removedMessages.map((message) => message.uuid), [provisional.uuid]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda durable fold upserts one stable open-turn activity row and removes it at completion', async () => {
  const dir = tempDir('ctm-memda-open-turn-delta-');
  const filePath = path.join(dir, 'session.jsonl');
  try {
    const prefix = [
      line({
        type: 'user', provider: 'memda', uuid: 'user-open-turn', content: 'inspect and fix it',
        timestamp: '2026-08-11T13:52:54.000Z',
      }),
      line({
        type: 'memda_part', partType: 'reasoning', uuid: 'reasoning-open-turn',
        parentUuid: 'user-open-turn', timestamp: '2026-08-11T13:52:55.000Z',
        data: {
          text: 'I will inspect the event boundary first.', messageId: 'assistant-open-turn',
          sectionId: 'reasoning-section-1', visibility: 'summarized', availability: 'enabled',
        },
      }),
      line({
        type: 'memda_part', partType: 'tool_call', uuid: 'tool-row-bare',
        parentUuid: 'reasoning-open-turn', timestamp: '2026-08-11T13:52:56.000Z',
        data: { id: 'tool-open-turn' },
      }),
      line({
        type: 'memda_part', partType: 'tool_call', uuid: 'tool-row-named',
        parentUuid: 'tool-row-bare', timestamp: '2026-08-11T13:52:56.100Z',
        data: {
          id: 'tool-open-turn', name: 'run_shell', summary: 'Running run_shell',
          input: { command: 'git status --short' },
        },
      }),
    ].join('');
    fs.writeFileSync(filePath, prefix);

    const first = await readMemdaIncrementalDelta({ filePath, maxBytes: 1024 * 1024 });
    const firstActivity = first.messages.find((message) => message.liveActivity);
    assert.ok(firstActivity, 'the open turn is materialized before a final assistant row exists');
    assert.equal(firstActivity.uuid, 'memda-open-turn-user-open-turn');
    assert.equal(firstActivity.parentUuid, 'user-open-turn');
    assert.equal(firstActivity.toolCalls.length, 1, 'duplicate projections of one tool id merge');
    assert.equal(firstActivity.toolCalls[0].id, 'tool-open-turn');
    assert.equal(firstActivity.toolCalls[0].name, 'run_shell');
    const openSourceSeq = firstActivity.sourceSeq;
    assert.ok(Number.isInteger(openSourceSeq));

    const persisted = JSON.parse(JSON.stringify(first.checkpoint));
    const result = line({
      type: 'memda_part', partType: 'tool_result', uuid: 'tool-result-open-turn',
      parentUuid: 'tool-row-named', timestamp: '2026-08-11T13:52:57.000Z',
      data: {
        id: 'tool-open-turn', name: 'run_shell', summary: 'Completed run_shell',
        result: 'clean',
      },
    });
    fs.appendFileSync(filePath, result);

    const resumed = await readMemdaIncrementalDelta({
      filePath,
      checkpoint: persisted,
      maxBytes: 1024 * 1024,
    });
    assert.equal(resumed.messages.length, 1, 'progress upserts only the changed open row');
    assert.equal(resumed.messages[0].uuid, firstActivity.uuid);
    assert.equal(resumed.messages[0].sourceSeq, openSourceSeq);
    assert.equal(resumed.messages[0].toolCalls.length, 1);
    assert.equal(resumed.messages[0].toolCalls[0].status, 'done');
    assert.deepEqual(resumed.removedMessages, []);

    const resumedCheckpoint = JSON.parse(JSON.stringify(resumed.checkpoint));
    const completion = line({
      type: 'assistant', uuid: 'assistant-open-turn', parentUuid: 'tool-result-open-turn',
      timestamp: '2026-08-11T13:52:58.000Z', content: 'The event boundary is fixed.',
    });
    fs.appendFileSync(filePath, completion);

    const completed = await readMemdaIncrementalDelta({
      filePath,
      checkpoint: resumedCheckpoint,
      maxBytes: 1024 * 1024,
    });
    assert.ok(completed.removedMessages.some((message) => message.uuid === firstActivity.uuid),
      'the provisional open row is deleted when durable completion replaces it');
    assert.ok(completed.messages.some((message) => message.uuid === 'assistant-open-turn'));
    assert.ok(completed.messages.some((message) => message.liveActivity && message.metadata?.completed));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda warm append source reads are independent of historical file size', async () => {
  const dir = tempDir('ctm-memda-sparse-scale-');
  const sizes = [1024 * 1024, 1024 * 1024 * 1024];
  try {
    const observed = [];
    for (const size of sizes) {
      const filePath = path.join(dir, `history-${size}.jsonl`);
      const fd = fs.openSync(filePath, 'w');
      fs.ftruncateSync(fd, size);
      fs.closeSync(fd);
      const append = line({
        type: 'user', provider: 'memda', uuid: 'user-scale-fixture',
        content: 'same append', timestamp: '2026-07-17T00:00:00.000Z',
      });
      fs.appendFileSync(filePath, append);
      const guard = crypto.createHash('sha256').update(Buffer.alloc(256)).digest('hex');
      const checkpoint = createMemdaDeltaCheckpoint({
        consumedBytes: size,
        prefixGuard: guard,
      });
      const result = await readMemdaIncrementalDelta({ filePath, checkpoint, maxBytes: 1024 * 1024 });
      observed.push(result.bytesRead);
      assert.equal(result.resetReason, '');
      assert.equal(result.messages[0].text, 'same append');
    }
    assert.deepEqual(observed, observed.map(() => observed[0]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda intra-delta continuation resumes only an identical bounded delta', () => {
  const checkpoint = createMemdaDeltaCheckpoint({ consumedBytes: 100, prefixGuard: 'before' });
  const nextCheckpoint = createMemdaDeltaCheckpoint({ consumedBytes: 200, prefixGuard: 'after' });
  const mutations = [
    { op: 'upsert', sourceEventKey: 'one', role: 'user', text: 'one' },
    { op: 'upsert', sourceEventKey: 'two', role: 'assistant', text: 'two' },
  ];
  const partial = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, 0)(1);
  assert.equal(resolvePendingMutationOffset(partial, nextCheckpoint, mutations), 1);
  assert.equal(resolvePendingMutationOffset(partial, nextCheckpoint, [
    { ...mutations[0], text: 'rewritten' }, mutations[1],
  ]), 0, 'a changed source delta replays idempotently from zero rather than skipping new content');
  assert.equal(resolvePendingMutationOffset(partial, {
    ...nextCheckpoint, consumedBytes: 201,
  }, mutations), 0, 'a different source range invalidates the mutation offset');
});
