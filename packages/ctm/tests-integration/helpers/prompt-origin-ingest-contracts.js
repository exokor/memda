'use strict';

/*
 * Contract tests for REAL JSONL prompt-origin ingestion and late-journal
 * reconciliation. This is a HELPER, not a .test file: it is registered ONCE from the existing
 * tests-integration/transcript-v2-ingest-cutover.test.js entry, so the per-tier file ceiling is
 * untouched.
 *
 * Everything here is REAL: a real temp JSONL file, the exported `ingestJsonlFile`, the real
 * conversation store and its one cursor/outbox/clock transaction, the real CORE prompt-origin journal
 * (written by lib/prompt-origin-store.js, never hand-authored JSON), and the SHARED binder through the
 * store's own write door. Assertions read the stored custody back with the canonical reader
 * (lib/conversation-origin-custody.js#readStoredSourceCustody), never with a fabricated document.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  ensureTranscriptTables,
  ingestJsonlFile,
  parseTranscriptTail,
  reconcileRecordedPromptOrigin,
  normalizeProvider,
  isSubagentTranscriptPath,
  messagesFromEntry,
  boundParsedMessage,
} = require('../../lib/transcript-store');
const { createImportMetrics } = require('../../lib/conversation-import/import-metrics');
const { createCodexUserDeduper } = require('../../lib/session-history');
const { readCompleteLines } = require('../../lib/conversation-import/bounded-line-reader');
const { projectProviderLines } = require('../../lib/conversation-import/provider-line-projector');
const {
  parseTranscriptTail: parseTranscriptTailWithDeps,
  readPinnedProofLines,
} = require('../../lib/conversation-import/transcript-tail-parser');
const {
  preparePromptOriginBindings,
  durableItemsForSource,
} = require('../../lib/prompt-origin-ingest');
const {
  ensureConversationStoreV2,
  getConversationCursorV2,
} = require('../../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../../lib/conversation-provider-adapters');
const { readStoredSourceCustody } = require('../../lib/conversation-origin-custody');
const { recordPromptOrigin } = require('../../lib/prompt-origin-store');
const { ensurePromptOriginSchema } = require('../../lib/migrations/v62-prompt-origin');
const { encodeSourceFence } = require('@memda/shared/agent-memory-source-binding');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { transcriptCursorSourceId, v2SourceFingerprint } = require('../../lib/transcript-source-identity');
const transcriptSource = require('../../lib/transcript-source');

const T0 = '2026-08-11T10:00:00.000Z';
const T1 = '2026-08-11T10:00:01.000Z';
const FENCE_UNIT = 'byte';

function withV2Flag(run) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  try {
    return run();
  } finally {
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
  }
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-ingest-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => {
    try { db.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);
  ensurePromptOriginSchema({ getDb: () => db });
  return { dir, db };
}

function claudeUser(uuid, text) {
  return { type: 'user', uuid, timestamp: T0, message: { role: 'user', content: [{ type: 'text', text }] } };
}

function claudeAssistant(text) {
  return {
    type: 'assistant',
    parentUuid: 'u-1',
    timestamp: T1,
    message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }] },
  };
}

// A Claude assistant record written the way the provider really writes one: an ARRAY of content blocks.
// `thinking` + `text` in ONE record is ONE physical JSONL line that the projection turns into TWO parsed
// messages sharing that line's half-open byte interval — which is the shape that used to reach the shared
// binder as two closure candidates at one start.
function claudeAssistantParts(blocks, uuid = 'a-1') {
  return {
    type: 'assistant',
    uuid,
    parentUuid: 'u-1',
    timestamp: T1,
    message: { role: 'assistant', model: 'claude-test', content: blocks },
  };
}

function thinkingThenText(reasoning, answer = 'ANSWER') {
  return [{ type: 'thinking', thinking: reasoning }, { type: 'text', text: answer }];
}

// Writes JSONL and returns the ACTUAL UTF-8 byte offset of each record, so a position assertion can
// never be satisfied by a character count (they differ as soon as the source has a multibyte glyph).
function writeJsonl(filePath, rows) {
  const lines = rows.map((row) => JSON.stringify(row));
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
  const starts = [];
  const ends = [];
  let offset = 0;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    starts.push(offset);
    ends.push(offset + bytes);
    offset += bytes;
  }
  return { starts, ends, size: offset };
}

function sourceSpace(filePath, provider, agentSessionId) {
  const sourceId = transcriptCursorSourceId(provider, agentSessionId, filePath);
  const durable = provider === 'codex' ? 'openai' : provider;
  const stat = transcriptSource.statTranscriptSync(filePath);
  return { sourceId, durable, fingerprint: v2SourceFingerprint(durable, sourceId, stat) };
}

function fenceFor({ sourceId, fingerprint, position }) {
  return encodeSourceFence({
    v: 1, unit: FENCE_UNIT, source_id: sourceId, source_fingerprint: fingerprint, position,
  });
}

function originRow({ originId, ctmSessionId, providerSessionId, text, cursor, actor = 'owner', source = 'owner_terminal' }) {
  return {
    origin_id: originId,
    ctm_session_id: ctmSessionId,
    provider_session_id: providerSessionId,
    process_generation: 1,
    actor,
    source,
    text_sha256: sourceTextSha256(text),
    source_cursor: cursor,
    coverage_epoch: 'epoch-1',
  };
}

function storedCustody(db, ctmSessionId, kind) {
  const row = db.prepare(
    'SELECT stable_key, text, authority_json FROM conversation_text_items_v2 WHERE session_id=? AND kind=? ORDER BY stable_key',
  ).get(ctmSessionId, kind);
  if (!row) return null;
  const authorityJson = String(row.authority_json || '');
  return {
    stableKey: row.stable_key,
    text: row.text,
    authorityJson,
    envelope: readStoredSourceCustody(authorityJson, {
      stable_key: row.stable_key, text: row.text, ctm_session_id: ctmSessionId,
    }),
  };
}

function totalChanges(db) {
  return Number(db.prepare('SELECT total_changes() AS n').get().n);
}

// The three tables a content write goes through: the row, the change feed and the replica clock. A
// "writes nothing" assertion is only honest if it counts all three.
function writeCounts(db) {
  const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  return {
    items: count('conversation_text_items_v2'),
    outbox: count('conversation_projection_outbox_v2'),
    clock: count('conversation_item_clock'),
  };
}

function appendJsonl(filePath, rows) {
  fs.appendFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

// ── 1. the position seam: real UTF-8 byte intervals, no ordinal fallback ─────────────────────────

test('onSourceItem reports the ACTUAL UTF-8 byte interval of each kept row', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-pos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session-pos.jsonl');
  // The multibyte glyph is inside the PROMPT, so a character count and a byte count disagree on the
  // very first record and a wrong implementation cannot pass by accident.
  const prompt = 'MULTIBYTE ✓ PROMPT';
  const { starts, ends } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
  const parsed = parseTranscriptTail({ filePath, provider: 'claude', fromOffset: 0 });
  const seen = [];
  const items = messagesToDurableItems(
    parsed.messages.map((message, index) => ({ ...message, sourceSeq: Number(message.byteStart ?? index) })),
    {
      provider: 'claude',
      canonicalSessionId: 'ctm-pos',
      sourceId: 'claude:session-pos',
      memberId: path.basename(filePath),
      memberOrder: 1,
      storedHumanTurns: [],
      onSourceItem: (item, positions) => seen.push({ kind: item.kind, positions }),
    },
  );
  assert.ok(items.length >= 2);
  const userSeen = seen.find((entry) => entry.kind === 'user_prompt');
  assert.ok(userSeen, 'the user prompt must be reported through the seam');
  assert.equal(userSeen.positions.source_position_start, starts[0]);
  assert.equal(userSeen.positions.source_position_end, ends[0]);
  // The byte interval is strictly WIDER than the record's character count — proof the value is a byte
  // offset and not `String.length`.
  assert.ok(userSeen.positions.source_position_end - userSeen.positions.source_position_start
    > JSON.stringify(claudeUser('u-1', prompt)).length);
});

// ── 2. the positive contract: a journal row committed BEFORE the user bytes proves the prompt ────

test('a journal row preceding the user line proves the prompt through the shared binder', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-a.jsonl');
    const prompt = 'OWNER PROMPT ✓';
    const { starts, ends, size } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-a');
    recordPromptOrigin(db, originRow({
      originId: 'origin-a-1',
      ctmSessionId: 'ctm-a',
      providerSessionId: 'session-a',
      text: prompt,
      cursor: fenceFor({ ...space, position: starts[0] }),
    }));

    const result = ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-a', ctmSessionId: 'ctm-a', coreDb: db,
    });
    assert.equal(result.refused, undefined);

    const user = storedCustody(db, 'ctm-a', 'user_prompt');
    assert.ok(user.envelope, 'the stored custody must re-validate with the canonical reader');
    assert.equal(user.envelope.state, 'proved');
    assert.equal(user.envelope.origin.actor, 'owner');
    assert.equal(user.envelope.binding.source_revision, sourceTextSha256(prompt));
    // ACTUAL positions, and the read window is the real covered byte span.
    assert.equal(user.envelope.binding.position_start, starts[0]);
    assert.equal(user.envelope.binding.position_end, ends[0]);
    assert.equal(user.envelope.binding.window_end, size);
    assert.equal(user.envelope.binding.source_id, space.sourceId);
    assert.equal(user.envelope.binding.source_fingerprint, space.fingerprint);
    // The assistant closure keeps custody but is never promoted to a prompt proof.
    const assistant = storedCustody(db, 'ctm-a', 'assistant_final');
    assert.ok(assistant.envelope);
    assert.notEqual(assistant.envelope.state, 'proved');
  });
});

// ── 3. no convenient shortcuts: a foreign source space or lifetime never promotes ────────────────

test('a foreign fingerprint or provider lifetime never promotes the prompt', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-b.jsonl');
    const prompt = 'PROMPT NOT PROVABLE';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-b');
    // (a) same source id, DIFFERENT fingerprint: not this source space at all.
    recordPromptOrigin(db, originRow({
      originId: 'origin-b-foreign-source',
      ctmSessionId: 'ctm-b',
      providerSessionId: 'session-b',
      text: prompt,
      cursor: fenceFor({ sourceId: space.sourceId, fingerprint: 'f'.repeat(64), position: starts[0] }),
    }));
    // (b) a DIFFERENT provider lifetime (foreign generation), same root and text.
    recordPromptOrigin(db, originRow({
      originId: 'origin-b-foreign-lifetime',
      ctmSessionId: 'ctm-b',
      providerSessionId: 'session-b-other-lifetime',
      text: prompt,
      cursor: fenceFor({ ...space, position: starts[0] }),
    }));
    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-b', ctmSessionId: 'ctm-b', coreDb: db,
    });
    // The PROMPT ROW is not the proof: neither a foreign fingerprint nor a foreign provider lifetime
    // makes this source space authoritative, so the row is stored with NO authority at all. That is the
    // honest `unknown` — the text is still ingested (it is a real prompt in this transcript) and the
    // absence of a proof is expressed as an EMPTY authority document, never as a missing row.
    const user = storedCustody(db, 'ctm-b', 'user_prompt');
    assert.ok(user, 'the prompt text is still ingested and stored');
    assert.equal(user.text, prompt, 'the ACTUAL source text is retained');
    assert.equal(typeof user.stableKey, 'string');
    assert.ok(user.stableKey.length > 0);
    assert.equal(user.authorityJson, '', 'no journal row in this exact source space means no authority');
    assert.equal(user.envelope, null, 'an empty authority document re-validates to no envelope at all');
  });
});

test('an unknown-actor journal row yields unknown custody, never a proof', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-c.jsonl');
    const prompt = 'PROMPT WITH UNKNOWN ACTOR';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-c');
    recordPromptOrigin(db, originRow({
      originId: 'origin-c-unknown-actor',
      ctmSessionId: 'ctm-c',
      providerSessionId: 'session-c',
      text: prompt,
      cursor: fenceFor({ ...space, position: starts[0] }),
      actor: 'unknown',
      source: 'unknown',
    }));
    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-c', ctmSessionId: 'ctm-c', coreDb: db,
    });
    const user = storedCustody(db, 'ctm-c', 'user_prompt');
    assert.ok(user && user.envelope, 'an unknown envelope with retained custody is still persisted');
    assert.equal(user.envelope.state, 'unknown');
    assert.equal(user.envelope.reason, 'origin_actor_unknown');
  });
});

// ── 4. the late-journal race ────────────────────────────────────────────────────────────────────

test('a journal row landing after both chunks reconciles with the SAME cursor and no content change', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-d.jsonl');
    const prompt = 'LATE JOURNAL PROMPT';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-d');

    // Both chunks ingested with NO journal row yet: content lands, authority cannot be proved.
    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-d', ctmSessionId: 'ctm-d', coreDb: db,
    });
    const before = storedCustody(db, 'ctm-d', 'user_prompt');
    assert.ok(before, 'the prompt row itself must be stored');
    assert.equal(before.authorityJson, '');

    const cursorBefore = getConversationCursorV2(db, { sourceId: space.sourceId, provider: space.durable });
    const offsetBefore = Number(cursorBefore.byteOffset);

    // The journal write lands later — exactly the physical-ACK-before-journal race.
    const sealed = recordPromptOrigin(db, originRow({
      originId: 'origin-d-1',
      ctmSessionId: 'ctm-d',
      providerSessionId: 'session-d',
      text: prompt,
      cursor: fenceFor({ ...space, position: starts[0] }),
    }));

    const reconciled = reconcileRecordedPromptOrigin({ firehoseDb: db, coreDb: db, origin: sealed });
    assert.equal(reconciled.state, 'ok');

    const after = storedCustody(db, 'ctm-d', 'user_prompt');
    assert.equal(after.envelope.state, 'proved');
    assert.equal(after.envelope.origin.actor, 'owner');
    assert.equal(after.envelope.binding.position_start, starts[0]);
    // No ordinary text re-ingest and no cursor advance.
    const cursorAfter = getConversationCursorV2(db, { sourceId: space.sourceId, provider: space.durable });
    assert.equal(Number(cursorAfter.byteOffset), offsetBefore);
    // Content is untouched: the correction is authority-only.
    assert.equal(after.text, before.text);
    assert.equal(after.stableKey, before.stableKey);

    // An IDENTICAL replay of the reconciliation is a true zero-write.
    const changesBefore = totalChanges(db);
    const replay = reconcileRecordedPromptOrigin({ firehoseDb: db, coreDb: db, origin: sealed });
    assert.equal(replay.state, 'ok');
    assert.equal(totalChanges(db), changesBefore, `identical replay must write nothing (${after.envelope.binding_revision})`);
  });
});

// ── 5. strict proof window vs. tolerant normal ingest ───────────────────────────────────────────

test('strictOriginWindow refuses a malformed record that ordinary ingest skips', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-strict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session-strict.jsonl');
  const good = JSON.stringify(claudeUser('u-1', 'TOLERANT PROMPT'));
  const assistant = JSON.stringify(claudeAssistant('ANSWER'));
  const malformed = '{"type":"user","uuid":"u-broken",';
  fs.writeFileSync(filePath, `${good}\n${malformed}\n${assistant}\n`);

  // Ordinary (tolerant) projection: the malformed line is skipped and the rest is projected.
  const tolerant = parseTranscriptTail({ filePath, provider: 'claude', fromOffset: 0 });
  assert.ok(tolerant.messages.length >= 2);

  // Strict (proof-only) projection: the same window is refused with a FIXED typed code.
  let thrown = null;
  try {
    parseTranscriptTail({ filePath, provider: 'claude', fromOffset: 0, strictOriginWindow: true });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'a strict read of a window with a malformed record must be refused');
  assert.equal(thrown.code, 'CTM_ORIGIN_PROOF_WINDOW_PARSE');
});

test('strictOriginWindow refuses a dropped duplicate Codex user witness', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-dedupe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'rollout-dedupe.jsonl');
  const dup = { type: 'event_msg', timestamp: T0, payload: { type: 'user_message', message: 'DUPLICATE PROMPT' } };
  fs.writeFileSync(filePath, `${JSON.stringify(dup)}\n${JSON.stringify(dup)}\n`);

  // Ordinary ingest keeps its dedup behaviour: exactly one user record is projected.
  const tolerant = parseTranscriptTail({ filePath, provider: 'codex', fromOffset: 0 });
  assert.equal(tolerant.messages.filter((message) => message.role === 'user').length, 1);

  let thrown = null;
  try {
    parseTranscriptTail({ filePath, provider: 'codex', fromOffset: 0, strictOriginWindow: true });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'a strict read that dropped a duplicate user witness must be refused');
  assert.equal(thrown.code, 'CTM_ORIGIN_PROOF_WINDOW_DEDUPE');
});

// ── 6. bounded candidate page: overflow is a refusal, never a convenient subset ──────────────────

test('an overflowing candidate page yields no proof at all', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-e.jsonl');
    const prompt = 'OVERFLOW PROMPT';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-e');
    // COUNT-ONLY fixtures: the refusal happens before any row is read, so these carry no proof and the
    // assertion is only that the page is refused rather than truncated to its first 1000 rows.
    const insert = db.prepare(`
      INSERT INTO ctm_prompt_origins
        (origin_id, ctm_session_id, provider_session_id, process_generation, actor, source,
         text_sha256, source_cursor, coverage_epoch, authority_revision, created_at_ms)
      VALUES (?, 'ctm-e', 'session-e', 1, 'owner', 'owner_terminal', ?, ?, 'epoch-1', ?, 0)
    `);
    const cursor = fenceFor({ ...space, position: starts[0] });
    const hash = sourceTextSha256(prompt);
    const seed = db.transaction(() => {
      for (let i = 0; i < 1001; i += 1) insert.run(`overflow-${i}`, hash, cursor, 'a'.repeat(64));
    });
    seed();

    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-e', ctmSessionId: 'ctm-e', coreDb: db,
    });
    const user = storedCustody(db, 'ctm-e', 'user_prompt');
    assert.ok(user, 'text ingestion still succeeds');
    assert.equal(user.authorityJson, '', 'an overflowing candidate page proves nothing');
  });
});

// ── 7. graceful degradation: no core journal table at all ────────────────────────────────────────

test('a missing core journal table never fails text ingestion', (t) => {
  withV2Flag(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-nocore-'));
    const db = new Database(path.join(dir, 'task-manager.db'));
    t.after(() => {
      try { db.close(); } catch { /* closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    // Deliberately NO ensurePromptOriginSchema: the journal does not exist on this handle.
    ensureTranscriptTables(db, { skipFtsBackfill: true });
    ensureConversationStoreV2(db);
    const filePath = path.join(dir, 'session-f.jsonl');
    writeJsonl(filePath, [claudeUser('u-1', 'NO JOURNAL PROMPT'), claudeAssistant('ANSWER')]);

    const result = ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-f', ctmSessionId: 'ctm-f', coreDb: db,
    });
    assert.equal(result.refused, undefined);
    assert.ok(result.inserted >= 2);
    const user = storedCustody(db, 'ctm-f', 'user_prompt');
    assert.ok(user, 'the prompt row is still stored');
    assert.equal(user.authorityJson, '');
  });
});

function registerPromptOriginIngestContracts() {
  // The module-level test() calls above ARE the registration; this function exists so the entry file
  // states the intent explicitly and the helper is obviously registered exactly once.
}

// ── 8. the worker op's REAL call site ───────────────────────────────────
//
// The db-owner worker's `recordPromptOrigin` op is dispatched through the real `_runOp` body on real
// core + firehose handles, so the late reconciliation is pinned by EXECUTION and not by reading the
// source: the op must still return the ORIGINAL sealed journal row, and the already-ingested prompt's
// custody must become `proved` as a side effect of the op itself.
test('the worker recordPromptOrigin op reconciles a late journal row through its real dispatch body', async (t) => {
  await withV2FlagAsync(async () => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-g.jsonl');
    const prompt = 'OP PROMPT';
    const { starts, ends, size } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-g');
    // Both chunks ingested first: this is the physical-ACK-before-journal race.
    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-g', ctmSessionId: 'ctm-g', coreDb: db,
    });
    assert.equal(storedCustody(db, 'ctm-g', 'user_prompt').authorityJson, '');

    // The worker state is a singleton; touch only the keys this op reads and put them back.
    const S = require('../../workers/db-owner-worker/state');
    const saved = { ready: S.ready, db: S.db, getDbOwnerOpDeclaration: S.getDbOwnerOpDeclaration };
    t.after(() => {
      S.ready = saved.ready;
      S.db = saved.db;
      S.getDbOwnerOpDeclaration = saved.getDbOwnerOpDeclaration;
    });
    S.ready = true;
    S.db = { getDomainDb: () => db, getDb: () => db };
    S.getDbOwnerOpDeclaration = require('../../lib/db-owner-op-registry').getDbOwnerOpDeclaration;
    const { _runOp } = require('../../workers/db-owner-worker/parts/02-run-op');

    const returned = await _runOp('recordPromptOrigin', {
      origin_id: 'origin-g-1',
      ctm_session_id: 'ctm-g',
      provider_session_id: 'session-g',
      process_generation: 1,
      actor: 'owner',
      source: 'owner_terminal',
      text_sha256: sourceTextSha256(prompt),
      source_cursor: fenceFor({ ...space, position: starts[0] }),
      coverage_epoch: 'epoch-1',
    }, null);

    // The ORIGINAL store result is returned unchanged: the actual sealed row, with its own id and
    // revision — never a reconciliation verdict.
    assert.equal(returned.origin_id, 'origin-g-1');
    assert.equal(returned.ctm_session_id, 'ctm-g');
    assert.equal(typeof returned.authority_revision, 'string');

    // …and the derived reconciliation did land, on the already-committed row.
    const user = storedCustody(db, 'ctm-g', 'user_prompt');
    assert.equal(user.envelope.state, 'proved');
    assert.equal(user.envelope.origin.actor, 'owner');
    assert.equal(user.envelope.binding.position_end, ends[0]);
    assert.equal(user.envelope.binding.window_end, size);
  });
});

// ── 9. replay + cross-chunk + actor class + rollback ─────────────────────────────

test('an identical ordinary replay writes nothing (row, feed and clock all unchanged)', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-h.jsonl');
    const prompt = 'REPLAY PROMPT';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-h');
    recordPromptOrigin(db, originRow({
      originId: 'origin-h-1', ctmSessionId: 'ctm-h', providerSessionId: 'session-h',
      text: prompt, cursor: fenceFor({ ...space, position: starts[0] }),
    }));
    const options = {
      filePath, provider: 'claude', agentSessionId: 'session-h', ctmSessionId: 'ctm-h', coreDb: db,
    };
    const first = ingestJsonlFile(db, options);
    assert.ok(first.inserted >= 2);
    assert.equal(storedCustody(db, 'ctm-h', 'user_prompt').envelope.state, 'proved');
    const before = writeCounts(db);

    const second = ingestJsonlFile(db, options);
    assert.equal(second.inserted, 0, 'a replay lands no new or corrected item');
    assert.equal(second.conversationV2.result, 'noop');
    assert.deepEqual(writeCounts(db), before, 'row, feed and clock are all untouched by the replay');
    // …and the proof it already held is still exactly the same document.
    assert.equal(storedCustody(db, 'ctm-h', 'user_prompt').envelope.state, 'proved');
  });
});

test('a later assistant chunk proves the prompt stored by an EARLIER chunk from the same source', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-i.jsonl');
    const prompt = 'SPLIT CHUNK PROMPT';
    // Chunk 1 stops after the user line: the source is committed to that byte offset.
    writeJsonl(filePath, [claudeUser('u-1', prompt)]);
    const space = sourceSpace(filePath, 'claude', 'session-i');
    recordPromptOrigin(db, originRow({
      originId: 'origin-i-1', ctmSessionId: 'ctm-i', providerSessionId: 'session-i',
      text: prompt, cursor: fenceFor({ ...space, position: 0 }),
    }));
    const options = {
      filePath, provider: 'claude', agentSessionId: 'session-i', ctmSessionId: 'ctm-i', coreDb: db,
    };
    ingestJsonlFile(db, options);
    const firstChunk = storedCustody(db, 'ctm-i', 'user_prompt');
    assert.ok(firstChunk, 'the prompt is stored from the first chunk');
    // No assistant turn has arrived yet, so the prompt cannot be closed or proved -- but the deferred
    // UNKNOWN keeps its source custody (root, provider lifetime, positions), which is what lets the
    // later chunk complete it. It is never a proof.
    assert.equal(firstChunk.envelope.state, 'unknown');
    assert.equal(firstChunk.envelope.reason, 'window_unclosed');
    assert.equal(firstChunk.envelope.binding.position_start, 0);
    const offsetAfterFirst = Number(
      getConversationCursorV2(db, { sourceId: space.sourceId, provider: space.durable }).byteOffset,
    );
    assert.equal(offsetAfterFirst, Buffer.byteLength(JSON.stringify(claudeUser('u-1', prompt)), 'utf8') + 1);

    appendJsonl(filePath, [claudeAssistant('ANSWER')]);
    ingestJsonlFile(db, options);

    // The later chunk's proof reread starts at the preceding recent fence, so it re-sees the EARLIER
    // stored user and proves THAT row — same row, same stable key, now with authority.
    const proved = storedCustody(db, 'ctm-i', 'user_prompt');
    assert.equal(proved.stableKey, firstChunk.stableKey, 'the same stored row is completed, not re-added');
    assert.equal(proved.envelope.state, 'proved');
    assert.equal(proved.envelope.origin.actor, 'owner');
    assert.equal(proved.envelope.binding.position_start, 0);
    assert.equal(proved.envelope.binding.source_revision, sourceTextSha256(prompt));
  });
});

test('an application- or peer-authored journal row stays machine, never owner', (t) => {
  withV2Flag(() => {
    const cases = [
      { id: 'ctm-j', agent: 'session-j', actor: 'application', source: 'runtime_api', probe: 'APP PROMPT' },
      { id: 'ctm-k', agent: 'session-k', actor: 'peer', source: 'session_peer', probe: 'PEER PROMPT' },
    ];
    for (const one of cases) {
      const { dir, db } = makeFixture(t);
      const filePath = path.join(dir, `${one.agent}.jsonl`);
      const { starts } = writeJsonl(filePath, [claudeUser('u-1', one.probe), claudeAssistant('ANSWER')]);
      const space = sourceSpace(filePath, 'claude', one.agent);
      recordPromptOrigin(db, originRow({
        originId: `origin-${one.agent}`, ctmSessionId: one.id, providerSessionId: one.agent,
        text: one.probe, cursor: fenceFor({ ...space, position: starts[0] }),
        actor: one.actor, source: one.source,
      }));
      ingestJsonlFile(db, {
        filePath, provider: 'claude', agentSessionId: one.agent, ctmSessionId: one.id, coreDb: db,
      });
      const user = storedCustody(db, one.id, 'user_prompt');
      assert.equal(user.envelope.state, 'proved');
      assert.equal(user.envelope.origin.actor, one.actor, `${one.actor} is retained as itself`);
      assert.notEqual(user.envelope.origin.actor, 'owner', `${one.actor} is never laundered into owner`);
      assert.equal(user.envelope.origin.source, one.source);
    }
  });
});

test('an outbox failure rolls back the canonical metadata/clock/cursor and leaves the core journal row committed', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-l.jsonl');
    const prompt = 'ROLLBACK PROMPT';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-l');
    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-l', ctmSessionId: 'ctm-l', coreDb: db,
    });
    const sealed = recordPromptOrigin(db, originRow({
      originId: 'origin-l-1', ctmSessionId: 'ctm-l', providerSessionId: 'session-l',
      text: prompt, cursor: fenceFor({ ...space, position: starts[0] }),
    }));
    const before = writeCounts(db);
    const cursorBefore = getConversationCursorV2(db, { sourceId: space.sourceId, provider: space.durable });
    const authorityBefore = storedCustody(db, 'ctm-l', 'user_prompt').authorityJson;

    // A REAL failure inside the store's own transaction: the change-feed insert is refused.
    db.exec('CREATE TRIGGER wp1_block_outbox BEFORE INSERT ON conversation_projection_outbox_v2'
      + " BEGIN SELECT RAISE(ABORT, 'wp1 blocked'); END");
    let failed = null;
    try {
      failed = reconcileRecordedPromptOrigin({ firehoseDb: db, coreDb: db, origin: sealed });
    } finally {
      db.exec('DROP TRIGGER wp1_block_outbox');
    }
    assert.equal(failed.state, 'unknown');
    assert.equal(failed.reason, 'commit_failed');

    // The COMMITTED core journal row is untouched and still present…
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_origins WHERE origin_id=?').get('origin-l-1').n, 1,
      'the core journal row survives the derived failure',
    );
    // …and nothing derived escaped the rollback.
    assert.equal(storedCustody(db, 'ctm-l', 'user_prompt').authorityJson, authorityBefore);
    assert.deepEqual(writeCounts(db), before, 'no item/feed/clock row survived the failed transaction');
    const cursorAfter = getConversationCursorV2(db, { sourceId: space.sourceId, provider: space.durable });
    assert.equal(Number(cursorAfter.byteOffset), Number(cursorBefore.byteOffset));

    // A replay of the same operation retries safely and succeeds.
    const retry = reconcileRecordedPromptOrigin({ firehoseDb: db, coreDb: db, origin: sealed });
    assert.equal(retry.state, 'ok');
    assert.equal(storedCustody(db, 'ctm-l', 'user_prompt').envelope.state, 'proved');
  });
});

async function withV2FlagAsync(run) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  try {
    return await run();
  } finally {
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
  }
}

// ── 10. one PHYSICAL Claude record carries several projected parts (correction) ──────────
//
// A Claude assistant entry with `thinking` + `text` is ONE line and TWO parsed messages bound to the SAME
// half-open byte interval. The shared binder is right to call two assistant candidates at one first start
// `closure_ambiguous` — from arbitrary items it cannot tell one record's parts from two records — so the
// trusted proof reader normalizes the ACTUAL physical interval before the binder sees it. These contracts
// pin that: real JSONL, real `ingestJsonlFile`, real core journal, and a positive `owner` proof read back
// through the canonical custody reader.

function ingestWithJournal({ dir, db }, { agent, ctm, prompt, rows }) {
  const filePath = path.join(dir, `${agent}.jsonl`);
  const { starts } = writeJsonl(filePath, rows);
  const space = sourceSpace(filePath, 'claude', agent);
  recordPromptOrigin(db, originRow({
    originId: `origin-${agent}`,
    ctmSessionId: ctm,
    providerSessionId: agent,
    text: prompt,
    cursor: fenceFor({ ...space, position: starts[0] }),
  }));
  const result = ingestJsonlFile(db, {
    filePath, provider: 'claude', agentSessionId: agent, ctmSessionId: ctm, coreDb: db,
  });
  return { filePath, space, result };
}

function countKind(db, ctm, kind) {
  return Number(db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id=? AND kind=?',
  ).get(ctm, kind).n);
}

test('thinking + text in ONE Claude record still proves the prompt as owner', (t) => {
  withV2Flag(() => {
    const fixture = makeFixture(t);
    const prompt = 'THINKING PLUS TEXT PROMPT';
    ingestWithJournal(fixture, {
      agent: 'session-m', ctm: 'ctm-m', prompt,
      rows: [claudeUser('u-1', prompt), claudeAssistantParts(thinkingThenText('Synthetic reasoning.'))],
    });
    const user = storedCustody(fixture.db, 'ctm-m', 'user_prompt');
    assert.ok(user && user.envelope);
    assert.equal(user.envelope.state, 'proved',
      `one physical assistant record must close the prompt (reason=${user.envelope.reason})`);
    assert.equal(user.envelope.origin.actor, 'owner');
    assert.equal(user.envelope.binding.source_revision, sourceTextSha256(prompt));
  });
});

test('hidden (redacted) thinking + text in one Claude record still proves the prompt', (t) => {
  withV2Flag(() => {
    const fixture = makeFixture(t);
    const prompt = 'HIDDEN THINKING PROMPT';
    ingestWithJournal(fixture, {
      agent: 'session-n', ctm: 'ctm-n', prompt,
      rows: [claudeUser('u-1', prompt), claudeAssistantParts([
        { type: 'redacted_thinking', data: 'REDACTED' },
        { type: 'text', text: 'ANSWER' },
      ])],
    });
    const user = storedCustody(fixture.db, 'ctm-n', 'user_prompt');
    assert.equal(user.envelope.state, 'proved',
      `a hidden reasoning part is still one physical record (reason=${user.envelope.reason})`);
    assert.equal(user.envelope.origin.actor, 'owner');
    // The hidden part is stored as its own row, and it is never itself a prompt proof.
    assert.equal(countKind(fixture.db, 'ctm-n', 'reasoning_hidden'), 1);
  });
});

test('several thinking parts in one Claude record collapse to one closure witness', (t) => {
  withV2Flag(() => {
    const fixture = makeFixture(t);
    const prompt = 'MULTI THINKING PROMPT';
    ingestWithJournal(fixture, {
      agent: 'session-o', ctm: 'ctm-o', prompt,
      rows: [claudeUser('u-1', prompt), claudeAssistantParts([
        { type: 'thinking', thinking: 'R one' },
        { type: 'thinking', thinking: 'R two' },
        { type: 'text', text: 'ANSWER' },
      ])],
    });
    const user = storedCustody(fixture.db, 'ctm-o', 'user_prompt');
    assert.equal(user.envelope.state, 'proved', `reason=${user.envelope.reason}`);
    assert.equal(user.envelope.origin.actor, 'owner');
    // …while the ingest product keeps BOTH reasoning rows: normalization is a binder-side projection of
    // one physical record, never a change to what is stored.
    assert.equal(countKind(fixture.db, 'ctm-o', 'assistant_reasoning'), 2);
    assert.equal(countKind(fixture.db, 'ctm-o', 'assistant_final'), 1);
  });
});

test('separate assistant records are NOT collapsed into one closure witness', (t) => {
  withV2Flag(() => {
    const fixture = makeFixture(t);
    const prompt = 'SEPARATE RECORDS PROMPT';
    // Distinct answer text on purpose: the adapter legitimately treats two rows with the SAME
    // kind+text as a provider echo, so identical text would test that rule instead of this one.
    ingestWithJournal(fixture, {
      agent: 'session-p', ctm: 'ctm-p', prompt,
      rows: [
        claudeUser('u-1', prompt),
        claudeAssistantParts(thinkingThenText('First record reasoning.', 'ANSWER-ONE'), 'a-1'),
        claudeAssistantParts(thinkingThenText('Second record reasoning.', 'ANSWER-TWO'), 'a-2'),
      ],
    });
    // Two distinct positions remain two records: the closure is the FIRST one's start, so the prompt
    // still proves — and both records are present in the ingest product.
    const user = storedCustody(fixture.db, 'ctm-p', 'user_prompt');
    assert.equal(user.envelope.state, 'proved', `reason=${user.envelope.reason}`);
    assert.equal(user.envelope.origin.actor, 'owner');
    assert.equal(countKind(fixture.db, 'ctm-p', 'assistant_final'), 2, 'two records keep two finals');
    assert.equal(countKind(fixture.db, 'ctm-p', 'assistant_reasoning'), 2, 'two records keep two reasonings');
  });
});

test('a duplicate user witness still vetoes the proof', (t) => {
  withV2Flag(() => {
    const fixture = makeFixture(t);
    const prompt = 'DUPLICATE USER PROMPT';
    // Two IDENTICAL prompts at two positions, and the fence names the FIRST one: the revision occurs
    // twice inside the fenced span, which is a veto — a duplicate occurrence is never erased to make a
    // convenient single-occurrence proof.
    ingestWithJournal(fixture, {
      agent: 'session-q', ctm: 'ctm-q', prompt,
      rows: [
        claudeUser('u-1', prompt),
        claudeUser('u-2', prompt),
        claudeAssistantParts(thinkingThenText('R'), 'a-1'),
      ],
    });
    const user = storedCustody(fixture.db, 'ctm-q', 'user_prompt');
    assert.ok(user, 'both user occurrences are stored');
    assert.equal(user.envelope.state, 'unknown');
    assert.equal(user.envelope.reason, 'duplicate_prompt_revision');
  });
});

test('an ORIGINAL row count over the batch bound still refuses, even though the parts collapse', (t) => {
  withV2Flag(() => {
    const fixture = makeFixture(t);
    const prompt = 'OVERFLOW ROWS PROMPT';
    const blocks = [];
    for (let i = 0; i < 600; i += 1) blocks.push({ type: 'thinking', thinking: `reasoning block ${i}` });
    blocks.push({ type: 'text', text: 'ANSWER' });
    const { result } = ingestWithJournal(fixture, {
      agent: 'session-r', ctm: 'ctm-r', prompt,
      rows: [claudeUser('u-1', prompt), claudeAssistantParts(blocks, 'a-1')],
    });
    // The cap counts the rows the adapter ACTUALLY produced, before any normalization: this page is only
    // under the bound once one record's parts are collapsed, so it is still an overflowing page.
    assert.equal(result.refused, undefined, 'text ingestion still succeeds');
    assert.ok(result.inserted >= 2);
    const user = storedCustody(fixture.db, 'ctm-r', 'user_prompt');
    assert.ok(user, 'the prompt row is still stored');
    assert.equal(user.authorityJson, '', 'an overflowing original row count proves nothing');
  });
});

test('the late journal path also proves a thinking + text transcript', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-s.jsonl');
    const prompt = 'LATE THINKING PROMPT';
    const { starts } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistantParts(thinkingThenText('Late reasoning.'))]);
    const space = sourceSpace(filePath, 'claude', 'session-s');
    // Ingested FIRST, with no journal row: content lands without authority, exactly as in the physical
    // ACK-before-journal race.
    ingestJsonlFile(db, {
      filePath, provider: 'claude', agentSessionId: 'session-s', ctmSessionId: 'ctm-s', coreDb: db,
    });
    assert.equal(storedCustody(db, 'ctm-s', 'user_prompt').authorityJson, '');
    const sealed = recordPromptOrigin(db, originRow({
      originId: 'origin-s-1', ctmSessionId: 'ctm-s', providerSessionId: 'session-s',
      text: prompt, cursor: fenceFor({ ...space, position: starts[0] }),
    }));
    const reconciled = reconcileRecordedPromptOrigin({ firehoseDb: db, coreDb: db, origin: sealed });
    assert.equal(reconciled.state, 'ok', `reconcile reason=${reconciled.reason}`);
    const user = storedCustody(db, 'ctm-s', 'user_prompt');
    assert.equal(user.envelope.state, 'proved', `state=${user.envelope.state} reason=${user.envelope.reason}`);
    assert.equal(user.envelope.origin.actor, 'owner');
    assert.equal(user.envelope.binding.position_start, starts[0]);
  });
});

// ── 11. the proof window is pinned to the descriptor its bytes came from ────────
//
// A pathname stat before an open cannot say which file supplied the bytes: a real read-identity
// race replaced the file between the preparer's stat and the parse, and the preparer still proved
// the OLD identity.
// These contracts pin the fix: the strict read opens ONE descriptor, fstats it, reads the window from
// it and closes it exactly once; the identity is recomputed from that descriptor's own stat.
//
// The deps below are the ACTUAL ones `lib/transcript-store.js` binds for the production entry; only the
// descriptor factory is wrapped, so a race can be ordered deterministically without any sleep.

function tailParserDeps(createTranscriptFileOps) {
  return {
    path,
    transcriptSource,
    createImportMetrics,
    normalizeProvider,
    readCompleteLines,
    createCodexUserDeduper,
    isSubagentTranscriptPath,
    messagesFromEntry,
    boundParsedMessage,
    projectProviderLines,
    ...(createTranscriptFileOps ? { createTranscriptFileOps } : {}),
  };
}

// The REAL descriptor factory, plus an ordered hook that runs with the descriptor already open, before a
// single byte is read: that is what makes a mid-read race deterministic with no sleep anywhere.
function countingFileOps(openHook) {
  const calls = { opened: 0, closed: 0 };
  const factory = (options) => {
    const real = transcriptSource.createTranscriptFileOps(options);
    return {
      openSync: (p) => {
        const fd = real.openSync(p);
        calls.opened += 1;
        if (typeof openHook === 'function') openHook({ filePath: p, fd, ops: real, calls });
        return fd;
      },
      fstatSync: (fd) => real.fstatSync(fd),
      readSync: (fd, buffer, offset, length, position) => real.readSync(fd, buffer, offset, length, position),
      closeSync: (fd) => { calls.closed += 1; return real.closeSync(fd); },
    };
  };
  factory.calls = calls;
  return factory;
}

test('a source replaced between the path stat and the parser open proves nothing', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-t.jsonl');
    const replacement = path.join(dir, 'replacement.jsonl');
    const prompt = 'REPLACED SOURCE PROMPT';
    const rows = [claudeUser('u-1', prompt), claudeAssistant('ANSWER')];
    writeJsonl(filePath, rows);
    // The same BYTES, written as a DIFFERENT file (its own inode) — the identity fence of a plain file is
    // its dev:ino, so this is a different source however equal its content looks.
    writeJsonl(replacement, rows);
    const space = sourceSpace(filePath, 'claude', 'session-t');
    recordPromptOrigin(db, originRow({
      originId: 'origin-t-1', ctmSessionId: 'ctm-t', providerSessionId: 'session-t',
      text: prompt, cursor: fenceFor({ ...space, position: 0 }),
    }));
    const completeOffset = fs.statSync(filePath).size;
    const result = preparePromptOriginBindings({
      coreDb: db,
      ctmSessionId: 'ctm-t',
      providerSessionId: 'session-t',
      provider: 'claude',
      filePath,
      sourceId: space.sourceId,
      sourceFingerprint: space.fingerprint,
      completeOffset,
      toItems: durableItemsForSource,
      restat: () => transcriptSource.statTranscriptSync(filePath),
      // The race: the path is atomically repointed at a different inode AFTER the preparer's stat and
      // BEFORE the strict parse opens its descriptor.
      parseTail: (options) => {
        fs.renameSync(replacement, filePath);
        return parseTranscriptTail(options);
      },
    });
    assert.equal(result.state, 'unknown', 'a replaced source is never proved');
    assert.equal(result.reason, 'source_replaced');
    assert.equal(result.originBindings, null);
  });
});

test('a rename after the pinned open still reads the ORIGINAL descriptor bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-pinned-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session-u.jsonl');
  const replacement = path.join(dir, 'replacement.jsonl');
  const originalPrompt = 'ORIGINAL PINNED PROMPT';
  writeJsonl(filePath, [claudeUser('u-1', originalPrompt), claudeAssistant('ANSWER-ORIGINAL')]);
  // A DIFFERENT length and different text, so a reader that fell back to the path is unmistakable.
  writeJsonl(replacement, [
    claudeUser('u-9', 'REPLACEMENT PROMPT THAT MUST NEVER BE READ'),
    claudeAssistant('ANSWER-REPLACEMENT'),
    claudeAssistant('ANSWER-REPLACEMENT-THIRD-LINE'),
  ]);
  const originalStat = fs.statSync(filePath);
  const originalSize = originalStat.size;
  const originalIno = originalStat.ino;
  const factory = countingFileOps(({ filePath: openedPath, fd, ops, calls }) => {
    // The descriptor is open and its identity is readable: THIS is the file the bytes will come from.
    assert.equal(ops.fstatSync(fd).ino, originalIno);
    fs.renameSync(replacement, openedPath);
    calls.renamed = true;
  });
  const result = parseTranscriptTailWithDeps(
    { filePath, provider: 'claude', fromOffset: 0, strictOriginWindow: true },
    tailParserDeps(factory),
  );
  assert.equal(result.proofWindowComplete, true);
  assert.ok(result.proofSourceStat, 'the strict result carries the descriptor stat');
  assert.equal(result.proofSourceStat.ino, originalIno, 'the identity is the descriptor that was opened');
  // The window is the ORIGINAL file's bytes: its size, its offset, and its text — never the replacement's.
  assert.equal(result.read.nextOffset, originalSize);
  assert.equal(result.read.bytesRead, originalSize);
  assert.deepEqual(result.messages.map((message) => message.text), [originalPrompt, 'ANSWER-ORIGINAL']);
  assert.ok(!JSON.stringify(result.messages).includes('REPLACEMENT'));
  assert.equal(factory.calls.opened, 1);
  assert.equal(factory.calls.closed, 1);
});

test('a strict result without a descriptor stat fails closed before binding', (t) => {
  withV2Flag(() => {
    const { dir, db } = makeFixture(t);
    const filePath = path.join(dir, 'session-v.jsonl');
    const prompt = 'MISSING DESCRIPTOR STAT PROMPT';
    writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
    const space = sourceSpace(filePath, 'claude', 'session-v');
    recordPromptOrigin(db, originRow({
      originId: 'origin-v-1', ctmSessionId: 'ctm-v', providerSessionId: 'session-v',
      text: prompt, cursor: fenceFor({ ...space, position: 0 }),
    }));
    const completeOffset = fs.statSync(filePath).size;
    // A REAL strict parse, with only the descriptor identity removed: the window itself is complete and
    // well formed, so only the pinned-identity check can refuse it.
    const intact = parseTranscriptTail({
      filePath, provider: 'claude', fromOffset: 0, maxBytes: completeOffset, strictOriginWindow: true,
    });
    assert.equal(intact.proofWindowComplete, true);
    assert.ok(intact.proofSourceStat, 'the real strict parse carries the descriptor stat');
    const { proofSourceStat, ...withoutStat } = intact;
    assert.ok(proofSourceStat);
    const result = preparePromptOriginBindings({
      coreDb: db,
      ctmSessionId: 'ctm-v',
      providerSessionId: 'session-v',
      provider: 'claude',
      filePath,
      sourceId: space.sourceId,
      sourceFingerprint: space.fingerprint,
      completeOffset,
      toItems: durableItemsForSource,
      parseTail: () => withoutStat,
    });
    assert.equal(result.state, 'unknown', 'no descriptor identity means no proof');
    assert.equal(result.reason, 'source_replaced');
    assert.equal(result.originBindings, null);
  });
});

test('the pinned read opens one descriptor and closes it exactly once', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-fd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session-w.jsonl');
  const { size } = writeJsonl(filePath, [claudeUser('u-1', 'FD PROMPT'), claudeAssistant('ANSWER')]);

  // success: the read is returned, the descriptor is closed.
  const okFactory = countingFileOps();
  const pinned = readPinnedProofLines(
    { transcriptSource, readCompleteLines, createTranscriptFileOps: okFactory },
    filePath,
    { startOffset: 0, maxBytes: size },
  );
  assert.equal(pinned.read.lines.length, 2);
  assert.ok(pinned.proofSourceStat);
  assert.equal(okFactory.calls.opened, 1);
  assert.equal(okFactory.calls.closed, 1);

  // cancel mid-read: the real fixed code propagates and the descriptor is still closed exactly once.
  const cancelFactory = countingFileOps();
  let cancelled = null;
  try {
    readPinnedProofLines(
      { transcriptSource, readCompleteLines, createTranscriptFileOps: cancelFactory },
      filePath,
      { startOffset: 0, maxBytes: size, shouldCancel: () => true },
    );
  } catch (error) {
    cancelled = error;
  }
  assert.ok(cancelled, 'a cancelled read must throw');
  assert.equal(cancelled.code, 'CTM_READ_POOL_REQUEST_CANCELLED');
  assert.equal(cancelFactory.calls.opened, 1);
  assert.equal(cancelFactory.calls.closed, 1);
});

test('a strict PARSE refusal also leaves the descriptor closed exactly once', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-fdparse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session-x.jsonl');
  const good = JSON.stringify(claudeUser('u-1', 'PROOF PROMPT'));
  const malformed = '{"type":"user","uuid":"u-broken",';
  fs.writeFileSync(filePath, `${good}\n${malformed}\n`);
  const size = fs.statSync(filePath).size;
  const factory = countingFileOps();
  let thrown = null;
  try {
    parseTranscriptTailWithDeps(
      { filePath, provider: 'claude', fromOffset: 0, maxBytes: size, strictOriginWindow: true },
      tailParserDeps(factory),
    );
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'a strict window with a malformed record is refused');
  assert.equal(thrown.code, 'CTM_ORIGIN_PROOF_WINDOW_PARSE');
  assert.equal(factory.calls.opened, 1);
  assert.equal(factory.calls.closed, 1, 'the pinned descriptor is closed before the projection runs');
});

test('the ordinary parse keeps its shape, its own reader, and its exact projection', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-origin-ordinary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'session-y.jsonl');
  const prompt = 'ORDINARY SHAPE PROMPT';
  const { size } = writeJsonl(filePath, [claudeUser('u-1', prompt), claudeAssistant('ANSWER')]);
  const ordinary = parseTranscriptTailWithDeps(
    { filePath, provider: 'claude', fromOffset: 0 },
    tailParserDeps(),
  );
  assert.ok(!('proofWindowComplete' in ordinary), 'the strict-only marker stays out of an ordinary result');
  assert.ok(!('proofSourceStat' in ordinary), 'the ordinary result carries no descriptor identity');

  const strict = parseTranscriptTailWithDeps(
    { filePath, provider: 'claude', fromOffset: 0, maxBytes: size, strictOriginWindow: true },
    tailParserDeps(),
  );
  // Same bytes in, same projection out: pinning the descriptor changes neither the messages nor the read
  // offsets, it only adds the identity of the file they came from.
  assert.deepEqual(strict.messages, ordinary.messages);
  assert.deepEqual(strict.read, ordinary.read);
  assert.equal(strict.proofWindowComplete, true);
});

module.exports = { registerPromptOriginIngestContracts };
