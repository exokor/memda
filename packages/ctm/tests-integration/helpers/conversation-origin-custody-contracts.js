'use strict';

/*
 * The behavioural contracts of canonical SOURCE
 * CUSTODY — migration v63's column/index, the typed write door on `commitConversationBatchV2`, the
 * bounded window read, the local change feed and the canonical CTM-root source scope.
 *
 * Registered ONCE from `tests-integration/storage-schema-sync.test.js`, with that file's
 * own runner wiring, so no new `.test.js` file is added. Every case drives the REAL modules over a REAL
 * in-memory database built by `ensureConversationStoreV2` + `ensurePromptOriginSchema`: the journal row
 * is written by the real `recordPromptOrigin`, the binding comes out of the real shared binder, and the
 * row is committed through the real firehose transaction. No proof JSON is ever hand-written as a
 * substitute for that path.
 */

const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const { loadDatabase } = require('@memda/shared/storage/dev/schema-port');

const {
  commitConversationBatchV2, ensureConversationStoreV2, getConversationCursorV2,
} = require('../../lib/conversation-store-v2');
const {
  readConversationChanges, readConversationItemsSnapshot,
} = require('../../lib/conversation-change-feed');
const { resolveSourceBoundAuthority } = require('../../lib/agent-memory-source-scope');
const {
  readConversationOriginWindow, conversationItemsInvalidateCustody,
} = require('../../lib/conversation-origin-custody');
const { ensurePromptOriginSchema } = require('../../lib/migrations/v62-prompt-origin');
const { migrateToV36 } = require('../../lib/migrations/v36-conversation-projection-deletes');
const {
  migrateToV63, ensureConversationOriginCustodySchema, ORIGIN_WINDOW_INDEX, ORIGIN_CUSTODY_EXPR,
  AUTHORITY_COLUMN, PEER_COLUMN,
} = require('../../lib/migrations/v63-conversation-origin-custody');

const SOURCE_ID = 'src-1';
const SOURCE_FINGERPRINT = 'c'.repeat(64);
const SESSION = 'ctm-custody';
const PROVIDER = 'providerA';
const PROMPT_TEXT = 'custody probe prompt';
const ANSWER_TEXT = 'custody probe answer';
// Trusted source positions, half-open: the prompt's end IS the answer's start.
const PROMPT_START = 100;
const PROMPT_END = PROMPT_START + PROMPT_TEXT.length;
const ANSWER_START = PROMPT_END;
const ANSWER_END = ANSWER_START + ANSWER_TEXT.length;
const WINDOW_END = ANSWER_END;
const FENCE = encodeSourceFence({
  v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: PROMPT_START,
});

// A real store + the real prompt-origin schema on ONE in-memory handle. `instance_identity` is the
// minimal row the replica clock reads to address this node's own origin (the store's own fixtures pin it
// the same way), so a clock assertion below observes a real stamp.
function custodyDb() {
  const Database = loadDatabase();
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  // The projection epoch/delete log the change feed reads (the store's own feed fixture does the same).
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  ensurePromptOriginSchema({ getDb: () => db });
  db.exec('CREATE TABLE IF NOT EXISTS instance_identity (instance_id TEXT PRIMARY KEY)');
  db.prepare('INSERT OR IGNORE INTO instance_identity (instance_id) VALUES (?)').run('custody-origin-1');
  return db;
}

function item(overrides = {}) {
  const base = {
    stableKey: 'sk-prompt', sessionId: SESSION, turnId: 'turn-1', kind: 'user_prompt',
    text: PROMPT_TEXT, provenance: 'human', provider: 'claude', model: null,
    createdAtMs: 1_000, positionKey: '0001',
    ...overrides,
  };
  if (overrides.provenance === undefined) {
    base.provenance = base.kind === 'user_prompt' ? 'human' : '';
  }
  return base;
}

function cursor(overrides = {}) {
  return {
    sourceId: SOURCE_ID, provider: 'claude', sourceFingerprint: SOURCE_FINGERPRINT,
    byteOffset: 0, sourceSize: 4096, parserVersion: 1, ...overrides,
  };
}

// One trusted ingestion window: the prompt and (optionally) the assistant turn that closes it.
function bindWindow({ journalRows, answer = true, windowEnd = WINDOW_END, sessionId = SESSION, providerSessionId = PROVIDER }) {
  const items = [{
    stable_key: 'sk-prompt', kind: 'user_prompt', text: PROMPT_TEXT,
    source_position_start: PROMPT_START, source_position_end: PROMPT_END,
  }];
  if (answer) {
    items.push({
      stable_key: 'sk-answer', kind: 'assistant_final', text: ANSWER_TEXT,
      source_position_start: ANSWER_START, source_position_end: ANSWER_END,
    });
  }
  const bound = bindPromptOrigins({
    items,
    origins: journalRows,
    window_complete: true,
    window_start: 0,
    window_end: windowEnd,
    position_unit: 'byte',
    source_id: SOURCE_ID,
    source_fingerprint: SOURCE_FINGERPRINT,
    ctm_session_id: sessionId,
    provider_session_id: providerSessionId,
  });
  if (bound.state !== 'ok') throw new Error(`the probe window was refused: ${bound.reason}`);
  return bound.entries;
}

function readCustody(db, stableKey) {
  const row = db.prepare(
    'SELECT authority_json, content_version FROM conversation_text_items_v2 WHERE stable_key = ?',
  ).get(stableKey);
  return row || null;
}

function outboxCount(db, stableKey) {
  return Number(db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2 WHERE stable_key = ?',
  ).get(stableKey).n);
}

function clockSeq(db, stableKey) {
  const row = db.prepare('SELECT origin_seq FROM conversation_item_clock WHERE stable_key = ?').get(stableKey);
  return row ? Number(row.origin_seq) : null;
}

// One custody window over the fixture's own source identity; overrides replace the named options only.
const WINDOW_BASE = {
  ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
  sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: 500,
};
function windowCustody(db, overrides = {}) {
  return readConversationOriginWindow(db, { ...WINDOW_BASE, ...overrides });
}

function registerConversationOriginCustodyContracts(context) {
  const { test, assert, recordPromptOrigin } = context;

  // ── migration 63 is additive, guarded and idempotent ────────────────────────────────

  test('custody v63: the migration adds the column and the non-unique window index, idempotently', () => {
    const db = custodyDb();
    try {
      const columns = () => db.prepare('PRAGMA table_info(conversation_text_items_v2)').all().map((c) => c.name);
      const indexes = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all();
      assert.equal(columns().includes('authority_json'), true, 'the store ensure already declares the custody column');
      assert.equal(indexes().some((row) => row.name === ORIGIN_WINDOW_INDEX), true);
      const indexSql = indexes().find((row) => row.name === ORIGIN_WINDOW_INDEX).sql;
      assert.doesNotMatch(indexSql, /UNIQUE/);
      assert.match(indexSql, /ON conversation_text_items_v2\(/);
      assert.match(indexSql, /CASE WHEN json_valid\(authority_json\)/, 'the index itself is guarded');
      // Every custody expression is guarded, so a malformed legacy row can neither crash the index
      // build nor a query over it.
      assert.match(ORIGIN_CUSTODY_EXPR.positionStart, /CASE WHEN json_valid\(authority_json\)/);

      const stamps = [];
      migrateToV63({ getDb: () => db, setSchemaVersion: (v) => stamps.push(v), log: { log() {} } });
      migrateToV63({ getDb: () => db, setSchemaVersion: (v) => stamps.push(v), log: { log() {} } });
      // The module keeps its source-branch name/path; the integrated ladder runs custody at 64
      // (main's v62 is queue-session-origin, and the prompt-origin journal took 63).
      assert.deepEqual(stamps, [64, 64], 'the ladder step is idempotent and stamps exactly its own version');
      assert.equal(columns().includes('authority_json'), true);
      // The sanctioned ensure is the ONE DDL owner: it is safe to re-run on an up-to-date handle.
      assert.equal(ensureConversationOriginCustodySchema(db), true);
      // A legacy row whose custody is not JSON at all does not stop the index from existing.
      db.prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms, authority_json)
        VALUES ('legacy-broken', ?, 'turn-legacy', 'user_prompt', 'legacy body', x'00', 'human', 'claude', 5, '{not json')
      `).run(SESSION);
      assert.equal(ensureConversationOriginCustodySchema(db), true);
      const window = readConversationOriginWindow(db, {
        ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
        sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: 1000,
      });
      assert.equal(window.state, 'ok', 'a malformed legacy row never crashes the window query');
      assert.equal(window.rows.length, 0, 'a row with unusable custody is not positioned by a fabricated value');
      // custody_incomplete is BOUNDED-LOCAL: this window returned no row at all, so it has nothing to say
      // about the legacy row it could not position (that row is invisible to the indexed predicate).
      assert.equal(window.custody_incomplete, 0, 'a row this window never read is not part of its statement');
    } finally { db.close(); }
  });

  test('custody v63: the index is non-unique, so two rows may share one custody prefix', () => {
    const db = custodyDb();
    try {
      const custody = JSON.stringify({
        version: 1, state: 'unknown', reason: 'window_unclosed', origin: null, binding_revision: null,
        binding: {
          stable_key: 'sk-a', source_revision: 'a'.repeat(64), ctm_session_id: SESSION,
          provider_session_id: PROVIDER, source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
          position_unit: 'byte', position_start: 10, position_end: 20, window_end: 30,
        },
      });
      const insert = db.prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms, authority_json)
        VALUES (?, ?, ?, 'user_prompt', ?, x'00', 'human', 'claude', 5, ?)
      `);
      insert.run('sk-a', SESSION, 'turn-a', 'body a', custody);
      insert.run('sk-b', SESSION, 'turn-b', 'body b', custody);
      assert.equal(Number(db.prepare(
        'SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id = ?',
      ).get(SESSION).n), 2, 'a duplicate custody prefix is a real row, never a constraint failure');
    } finally { db.close(); }
  });

  test('custody v63: the window query is served by the new expression index', () => {
    const db = custodyDb();
    try {
      const seen = [];
      const spy = new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') {
            return (sql) => { seen.push(sql); return target.prepare(sql); };
          }
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const args = {
        ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
        sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: 500, limit: 500,
      };
      const window = readConversationOriginWindow(spy, args);
      assert.equal(window.state, 'ok');
      const sql = seen.find((text) => text.includes(ORIGIN_CUSTODY_EXPR.positionStart) && text.includes('ORDER BY'));
      assert.ok(sql, 'the window read must issue the custody query');
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
        args.ctmSessionId, args.providerSessionId, args.sourceId, args.sourceFingerprint,
        args.startPosition, args.endPosition, args.limit + 1,
      );
      const detail = plan.map((row) => row.detail).join(' | ');
      assert.match(detail, new RegExp(`USING INDEX ${ORIGIN_WINDOW_INDEX}`),
        `the window read must search the custody index, saw: ${detail}`);
    } finally { db.close(); }
  });

  test('custody v63: the bounded window refuses overflow, bad limits and a schema without the column', () => {
    const db = custodyDb();
    try {
      // Two rows inside one span, read with limit 1: overflow is EXPLICIT, never a partial page.
      const custodyFor = (key, start) => JSON.stringify({
        version: 1, state: 'unknown', reason: 'window_unclosed', origin: null, binding_revision: null,
        binding: {
          stable_key: key, source_revision: 'a'.repeat(64), ctm_session_id: SESSION,
          provider_session_id: PROVIDER, source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
          position_unit: 'byte', position_start: start, position_end: start + 5, window_end: start + 9,
        },
      });
      const insert = db.prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms, authority_json)
        VALUES (?, ?, ?, 'user_prompt', ?, x'00', 'human', 'claude', 5, ?)
      `);
      insert.run('sk-w1', SESSION, 'turn-w1', 'window body 1', custodyFor('sk-w1', 10));
      insert.run('sk-w2', SESSION, 'turn-w2', 'window body 2', custodyFor('sk-w2', 12));
      const base = {
        ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
        sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: 500,
      };
      assert.equal(readConversationOriginWindow(db, { ...base, limit: 1 }).state, 'overflow');
      assert.deepEqual(readConversationOriginWindow(db, { ...base, limit: 1 }).rows, [], 'an overflow answer carries no partial window');
      assert.equal(readConversationOriginWindow(db, { ...base, limit: 2 }).state, 'ok');
      assert.equal(readConversationOriginWindow(db, { ...base, limit: 2 }).rows.length, 2);
      assert.equal(readConversationOriginWindow(db, { ...base, limit: 501 }).reason, 'window_limit_invalid');
      assert.equal(readConversationOriginWindow(db, { ...base, limit: 0 }).reason, 'window_limit_invalid');
      assert.equal(readConversationOriginWindow(db, { ...base, startPosition: 500, endPosition: 100 }).reason, 'window_range_invalid');
      assert.equal(readConversationOriginWindow(db, { ...base, sourceFingerprint: 'nope' }).reason, 'window_identity_invalid');
      // An old-schema handle: no custody column at all reads as a bounded typed unknown, never a crash.
      const old = loadDatabase()(':memory:');
      try {
        old.exec('CREATE TABLE conversation_text_items_v2 (stable_key TEXT PRIMARY KEY, session_id TEXT, kind TEXT, text TEXT)');
        assert.equal(readConversationOriginWindow(old, base).reason, 'custody_schema_absent');
      } finally { old.close(); }
    } finally { db.close(); }
  });

  test('custody v63: the window read returns exact custody for every row it can position', () => {
    const db = custodyDb();
    try {
      const journal = recordPromptOrigin(db, {
        origin_id: 'o-window', ctm_session_id: SESSION, provider_session_id: PROVIDER, process_generation: 1,
        actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: FENCE, coverage_epoch: 'epoch-window', matched_stable_key: 'sk-prompt', created_at_ms: 7,
      });
      const entries = bindWindow({ journalRows: [journal] });
      commitConversationBatchV2(db, {
        items: [
          item(),
          item({
            stableKey: 'sk-answer', kind: 'assistant_final', text: ANSWER_TEXT, positionKey: '0002',
          }),
        ],
        cursor: cursor(),
        originBindings: entries,
        nowMs: 1_700_000_000_000,
      });
      // A HIDDEN row is still an occurrence witness, so the window includes it.
      db.prepare("UPDATE conversation_item_placement_v2 SET visible = 0 WHERE stable_key = 'sk-answer'").run();
      const window = readConversationOriginWindow(db, {
        ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
        sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: 500,
      });
      assert.equal(window.state, 'ok');
      assert.deepEqual(window.rows.map((row) => row.stable_key), ['sk-prompt', 'sk-answer']);
      const prompt = window.rows[0];
      assert.equal(prompt.kind, 'user_prompt');
      assert.equal(prompt.text, PROMPT_TEXT);
      assert.equal(prompt.provenance, 'human');
      assert.equal(prompt.source_position_start, PROMPT_START);
      assert.equal(prompt.source_position_end, PROMPT_END);
      assert.equal(prompt.position_unit, 'byte');
      assert.equal(prompt.authority_json, entries.get('sk-prompt').authority_json);
      assert.equal(window.rows[1].visible, 0, 'a hidden row is reported as hidden, not filtered away');
      // The half-open span excludes a row that starts exactly at the end.
      const excluded = readConversationOriginWindow(db, {
        ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
        sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: PROMPT_END,
      });
      assert.deepEqual(excluded.rows.map((row) => row.stable_key), ['sk-prompt']);
    } finally { db.close(); }
  });

  test('custody v63: custody_incomplete speaks only about the rows this bounded window returned', () => {
    const db = custodyDb();
    try {
      const entries = bindWindow({ journalRows: [ownerJournal(db)], answer: false });
      commitConversationBatchV2(db, {
        items: [item()], cursor: cursor(), originBindings: entries, nowMs: 1_700_000_000_000,
      });
      assert.equal(windowCustody(db).custody_incomplete, 0, 'a window whose rows all validate reports 0');

      const insert = db.prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms, authority_json)
        VALUES (?, ?, ?, 'user_prompt', ?, x'00', 'human', 'claude', 6, ?)
      `);
      // A legacy row whose custody is not JSON at all: the guarded predicate cannot position it, so this
      // window never reads it — and never claims anything about it (the removed whole-session probe did).
      insert.run('sk-legacy', SESSION, 'turn-legacy', 'legacy body', '{not json');
      assert.equal(windowCustody(db, { startPosition: 0, endPosition: 1000 }).custody_incomplete, 0,
        'a legacy row this window never read is not part of its statement');
      // A tampered row whose JSON MATCHES the identity prefix but is NOT a valid authority document for
      // its own key/text/root. It IS returned, so it is counted: "returned but unreadable" is never
      // "complete".
      insert.run('sk-tampered', SESSION, 'turn-tampered', 'tampered body', JSON.stringify({
        binding: {
          provider_session_id: PROVIDER, source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT,
          position_start: 200, position_end: 205,
        },
      }));
      const window = windowCustody(db, { startPosition: 0, endPosition: 1000 });
      assert.deepEqual(window.rows.map((row) => row.stable_key), ['sk-prompt', 'sk-tampered']);
      assert.equal(window.custody_incomplete, 1, 'exactly the returned row whose custody cannot be validated');
      const promptOnly = windowCustody(db, { startPosition: 0, endPosition: 150 });
      assert.deepEqual(promptOnly.rows.map((row) => row.stable_key), ['sk-prompt']);
      assert.equal(promptOnly.custody_incomplete, 0, 'the tampered row is outside this span');
      // An answer that read no window is UNDETERMINABLE — never 0, which would read as "complete".
      assert.equal(windowCustody(db, { limit: 1 }).custody_incomplete, null, 'an overflow carries no window');
      assert.equal(windowCustody(db, { sourceFingerprint: 'nope' }).custody_incomplete, null, 'so does an unknown');
    } finally { db.close(); }
  });

  // ── the typed canonical write door ──────────────────────────────────────────────────

  function ownerJournal(db, overrides = {}) {
    return recordPromptOrigin(db, {
      origin_id: 'o-owner', ctm_session_id: SESSION, provider_session_id: PROVIDER, process_generation: 1,
      actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(PROMPT_TEXT),
      source_cursor: FENCE, coverage_epoch: 'epoch-1', matched_stable_key: 'sk-prompt', created_at_ms: 7,
      ...overrides,
    });
  }

  function commitTwo(db, entries, overrides = {}) {
    return commitConversationBatchV2(db, {
      items: [
        item(),
        item({ stableKey: 'sk-answer', kind: 'assistant_final', text: ANSWER_TEXT, positionKey: '0002' }),
      ],
      cursor: cursor(),
      originBindings: entries,
      nowMs: 1_700_000_000_000,
      ...overrides,
    });
  }

  test('custody door: a process-local binder seal is stored and surfaces on the feed', () => {
    const db = custodyDb();
    try {
      const entries = bindWindow({ journalRows: [ownerJournal(db)] });
      const promptEntry = entries.get('sk-prompt');
      const answerEntry = entries.get('sk-answer');
      assert.equal(JSON.parse(promptEntry.authority_json).state, 'proved');
      assert.equal(JSON.parse(promptEntry.authority_json).origin.actor, 'owner');
      assert.equal(JSON.parse(answerEntry.authority_json).state, 'unknown',
        'an assistant turn is not a prompt: unknown custody, retained for a later batch');

      const result = commitTwo(db, entries);
      assert.equal(result.inserted, 2);
      assert.equal(readCustody(db, 'sk-prompt').authority_json, promptEntry.authority_json,
        'the sealed entry is persisted byte for byte');
      assert.equal(readCustody(db, 'sk-answer').authority_json, answerEntry.authority_json,
        'an unknown WITH retained custody is persisted too');

      const page = readConversationChanges(db, { afterEventId: 0 });
      assert.equal(page.origin_schema, 1);
      assert.equal(page.events.length, 2);
      const byKey = new Map(page.events.map((event) => [event.stable_key, event]));
      assert.equal(byKey.get('sk-prompt').item.authority, promptEntry.authority_json);
      const snapshot = readConversationItemsSnapshot(db, { afterKey: '' });
      assert.equal(snapshot.origin_schema, 1);
      assert.equal(snapshot.items.find((row) => row.stableKey === 'sk-prompt').authority,
        promptEntry.authority_json, 'the snapshot carries the same stored custody');
      assert.equal(typeof clockSeq(db, 'sk-prompt'), 'number', 'the replica clock addresses the row');
    } finally { db.close(); }
  });

  test('custody door: an authority-only change is one corrected event, and an identical replay is none', () => {
    const db = custodyDb();
    try {
      commitTwo(db, bindWindow({ journalRows: [ownerJournal(db)] }));
      const afterFirst = outboxCount(db, 'sk-prompt');
      const seqBefore = clockSeq(db, 'sk-prompt');

      // A genuinely different, still-valid custody document for the SAME unchanged content: the old
      // journal row is superseded by a new origin fact before the new window is bound.
      db.prepare("DELETE FROM ctm_prompt_origins WHERE origin_id = 'o-owner'").run();
      const entries = bindWindow({ journalRows: [ownerJournal(db, { origin_id: 'o-owner-2', coverage_epoch: 'epoch-2' })] });
      const update = commitTwo(db, entries, { cursor: cursor({ byteOffset: 1, sourceSize: 4097 }), nowMs: 1_700_000_100_000 });
      assert.equal(update.outboxChanges, 1, 'an authority-only change is exactly one outbox row');
      assert.equal(readCustody(db, 'sk-prompt').authority_json, entries.get('sk-prompt').authority_json);
      assert.equal(readCustody(db, 'sk-prompt').content_version, 1,
        'authority has no artificial second content revision');
      assert.equal(outboxCount(db, 'sk-prompt'), afterFirst + 1);
      assert.ok(clockSeq(db, 'sk-prompt') > seqBefore, 'the local clock advances with the metadata change');
      const corrected = readConversationChanges(db, { afterEventId: 0 });
      const promptEvents = corrected.events.filter((event) => event.stable_key === 'sk-prompt');
      assert.equal(promptEvents.length, 2, 'the current row is re-served as one corrected event, not appended twice');
      assert.equal(promptEvents[1].change_kind, 'corrected');
      assert.equal(promptEvents[1].item.authority, entries.get('sk-prompt').authority_json);

      // The IDENTICAL replay (same content, same binding) writes nothing at all.
      const replay = commitTwo(db, entries, { cursor: cursor({ byteOffset: 2, sourceSize: 4098 }), nowMs: 1_700_000_200_000 });
      assert.equal(replay.outboxChanges, 0);
      assert.equal(outboxCount(db, 'sk-prompt'), afterFirst + 1);
      assert.equal(clockSeq(db, 'sk-prompt'), clockSeq(db, 'sk-prompt'));
    } finally { db.close(); }
  });

  // The test above advances the cursor, so the early cursor/digest no-op never fires. These two fixtures
  // hold the cursor EXACTLY where the source already parked it — the shape a poller sends after the file
  // has not moved — which is the only shape that reaches that short-circuit.
  test('custody door: a SAME-cursor batch still completes custody (one outbox row, one clock seq) and its replay writes nothing', () => {
    const db = custodyDb();
    try {
      // (a) The window is ingested with NO bindings, so both rows carry no custody and the cursor is
      // parked at this exact batch — the state a later poll of an UNCHANGED source sees.
      const first = commitTwo(db, undefined, { nowMs: 1_700_000_000_000 });
      assert.equal(first.result, 'new');
      assert.equal(readCustody(db, 'sk-prompt').authority_json, '');
      assert.equal(readCustody(db, 'sk-answer').authority_json, '');
      const parked = getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest;

      // (b) SAME cursor, SAME items: only the prompt's binding is new. The early no-op must not swallow it.
      const promptWindow = bindWindow({ journalRows: [ownerJournal(db)], answer: false });
      const seqBefore = clockSeq(db, 'sk-prompt');
      const completion = commitTwo(db, promptWindow, { nowMs: 1_700_000_100_000 });
      assert.equal(completion.result, 'corrected', 'a metadata change is a correction, never noop/cursor_only');
      assert.equal(completion.outboxChanges, 1, 'exactly one outbox row for the metadata-only change');
      assert.equal(completion.inserted, 0);
      assert.equal(completion.cursorChanges, 0, 'the cursor did not move');
      assert.equal(readCustody(db, 'sk-prompt').authority_json, promptWindow.get('sk-prompt').authority_json);
      assert.equal(readCustody(db, 'sk-prompt').content_version, 1, 'no artificial content revision');
      assert.equal(readCustody(db, 'sk-answer').authority_json, '', 'a row the map did not name is untouched');
      assert.ok(clockSeq(db, 'sk-prompt') > seqBefore, 'the local clock advances with the metadata change');
      assert.equal(getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest, parked);

      // (c) EMPTY items at the SAME cursor: the answer's newly sealed binding still enters the transaction,
      // and the content-empty batch must never replace the parked digest with the empty-batch digest.
      const closed = bindWindow({ journalRows: [ownerJournal(db)] });
      const empty = commitTwo(db, closed, { items: [], nowMs: 1_700_000_200_000 });
      assert.equal(empty.result, 'corrected', 'an empty-batch completion is still a correction');
      assert.equal(empty.outboxChanges, 2, 'prompt unknown -> proved, answer "" -> retained unknown');
      assert.equal(readCustody(db, 'sk-answer').authority_json, closed.get('sk-answer').authority_json);
      assert.equal(getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest, parked,
        'an empty batch keeps the prior accepted digest');

      // (d) The IDENTICAL replay writes nothing at all — and leaves the digest exactly where it was.
      const outboxBefore = outboxCount(db, 'sk-prompt') + outboxCount(db, 'sk-answer');
      const seqAfterEmpty = clockSeq(db, 'sk-answer');
      const replay = commitTwo(db, closed, { items: [], nowMs: 1_700_000_300_000 });
      assert.equal(replay.result, 'noop');
      assert.equal(replay.outboxChanges, 0);
      assert.equal(outboxCount(db, 'sk-prompt') + outboxCount(db, 'sk-answer'), outboxBefore);
      assert.equal(clockSeq(db, 'sk-answer'), seqAfterEmpty, 'a replay spends no clock seq');
      assert.equal(getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest, parked);
      // (e) A batch with NO bindings at that cursor keeps the historical zero-write no-op.
      const plain = commitTwo(db, undefined, { items: [], nowMs: 1_700_000_400_000 });
      assert.equal(plain.result, 'noop');
      assert.equal(plain.outboxChanges, 0);
      assert.equal(getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest, parked);
    } finally { db.close(); }
  });

  test('custody door: a refused map still clears the proof its own content correction invalidated, and applies no subset', () => {
    const db = custodyDb();
    try {
      const journal = ownerJournal(db);
      commitTwo(db, bindWindow({ journalRows: [journal], answer: false }));
      assert.notEqual(readCustody(db, 'sk-prompt').authority_json, '', 'the prompt is proved first');
      assert.equal(readCustody(db, 'sk-answer').authority_json, '');

      // ONE genuine sealed entry (the answer) and ONE forged copy (the prompt) — whose text this very batch
      // corrects. The whole map is refused, so the genuine entry must not be applied; but a refusal is not
      // an early return, so the correction still drops the stale proof on its own row.
      const closed = bindWindow({ journalRows: [journal] });
      const forged = new Map([
        ['sk-answer', closed.get('sk-answer')],
        ['sk-prompt', { ...closed.get('sk-prompt') }],
      ]);
      const refused = commitConversationBatchV2(db, {
        items: [item({ text: 'a corrected body after a refused map' })],
        cursor: cursor({ byteOffset: 1, sourceSize: 4097 }),
        originBindings: forged,
        nowMs: 1_700_000_500_000,
      });
      assert.equal(refused.corrected, 1, 'the ordinary content correction still lands');
      assert.equal(readCustody(db, 'sk-prompt').authority_json, '',
        'a corrected text never keeps a proof the correction invalidated, refused map or not');
      assert.equal(readCustody(db, 'sk-answer').authority_json, '',
        'the genuine entry in a refused map is dropped: no convenient accepted subset');
    } finally { db.close(); }
  });

  // The accepted digest is `contentHash(kind, text)` + key + position — it does NOT cover provenance, so a
  // SAME-cursor batch whose incoming item no longer supports the stored proof used to be swallowed by the
  // early no-op. Reachability note: admission refuses a `user_prompt` whose provenance is not `human`
  // (packages/shared/conversation-admission.js), so the reachable form is a row whose stored custody came from a
  // legacy/foreign writer — exactly the class of row the v63 column's '' default exists for. The proof
  // document below is produced by the REAL shared binder and re-attached out of band.
  test('custody door: a SAME-cursor batch that invalidates stored custody still clears it, and its replay is a no-op', () => {
    const db = custodyDb();
    try {
      const contextItem = (overrides = {}) => item({
        kind: 'context_note', provenance: 'harness_context', text: PROMPT_TEXT, ...overrides,
      });
      const first = commitConversationBatchV2(db, {
        items: [contextItem()], cursor: cursor(), nowMs: 1_700_000_000_000,
      });
      assert.equal(first.result, 'new');
      assert.equal(readCustody(db, 'sk-prompt').authority_json, '');
      const parked = getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest;

      const realDoc = bindWindow({ journalRows: [ownerJournal(db)] }).get('sk-prompt').authority_json;
      assert.equal(JSON.parse(realDoc).origin.actor, 'owner');
      db.prepare(`UPDATE conversation_text_items_v2 SET authority_json = ?, provenance = 'peer'
                   WHERE stable_key = 'sk-prompt'`).run(realDoc);

      const seqBefore = clockSeq(db, 'sk-prompt');
      const outboxBefore = outboxCount(db, 'sk-prompt');
      const tightened = commitConversationBatchV2(db, {
        items: [contextItem()], cursor: cursor(), nowMs: 1_700_000_100_000,
      });
      assert.equal(tightened.result, 'corrected', 'a metadata-only invalidation is a correction, never a noop');
      assert.equal(readCustody(db, 'sk-prompt').authority_json, '',
        'an owner proof cannot survive on a row that is no longer a human prompt');
      assert.equal(db.prepare('SELECT provenance FROM conversation_text_items_v2 WHERE stable_key = ?')
        .get('sk-prompt').provenance, 'harness_context', 'the incoming provenance is persisted');
      assert.equal(tightened.outboxChanges, 1, 'exactly one corrected outbox row');
      assert.equal(outboxCount(db, 'sk-prompt'), outboxBefore + 1);
      assert.ok(clockSeq(db, 'sk-prompt') > seqBefore, 'the clock advances with the metadata change');
      assert.equal(readCustody(db, 'sk-prompt').content_version, 1, 'no artificial content revision');
      assert.equal(getConversationCursorV2(db, { sourceId: SOURCE_ID, provider: 'claude' }).acceptedDigest, parked,
        'no digest recipe rewrite');

      const replay = commitConversationBatchV2(db, {
        items: [contextItem()], cursor: cursor(), nowMs: 1_700_000_200_000,
      });
      assert.equal(replay.result, 'noop');
      assert.equal(replay.outboxChanges, 0);
      assert.equal(outboxCount(db, 'sk-prompt'), outboxBefore + 1);

      // A batch with NO custody anywhere keeps the historical zero-write replay.
      const plain = item({ stableKey: 'sk-plain-note', kind: 'context_note', provenance: 'peer', text: 'plain note' });
      assert.equal(commitConversationBatchV2(db, {
        items: [plain], cursor: cursor({ byteOffset: 5, sourceSize: 4101 }), nowMs: 1_700_000_300_000,
      }).result, 'new');
      const plainReplay = commitConversationBatchV2(db, {
        items: [plain], cursor: cursor({ byteOffset: 5, sourceSize: 4101 }), nowMs: 1_700_000_400_000,
      });
      assert.equal(plainReplay.result, 'noop', 'a no-authority replay stays a noop');
      assert.equal(plainReplay.outboxChanges, 0);
    } finally { db.close(); }
  });

  test('custody door: the invalidation probe is bounded and conservative', () => {
    const db = custodyDb();
    try {
      assert.deepEqual(conversationItemsInvalidateCustody(db, { items: [] }),
        { invalidating: false, overflow: false, checked: 0 });
      assert.equal(conversationItemsInvalidateCustody(db, { items: [item()] }).invalidating, false,
        'an unbound row has no proof to invalidate');
      const many = Array.from({ length: 501 }, (_, index) => item({ stableKey: `sk-${index}` }));
      const overflow = conversationItemsInvalidateCustody(db, { items: many });
      assert.equal(overflow.invalidating, true, 'an overflow bypasses the fast path');
      assert.equal(overflow.overflow, true);
      assert.equal(overflow.checked, 0, 'an overflow reads nothing at all');
    } finally { db.close(); }
  });

  test('custody door: a copied, forged or oversized binding map never writes authority', () => {
    const db = custodyDb();
    try {
      const entries = bindWindow({ journalRows: [ownerJournal(db)] });
      commitTwo(db, entries);
      const stored = readCustody(db, 'sk-prompt').authority_json;
      const events = outboxCount(db, 'sk-prompt');

      const forged = [
        ['a spread copy loses the seal', new Map([['sk-prompt', { ...entries.get('sk-prompt') }]])],
        ['a JSON round-trip loses the seal', new Map([['sk-prompt', JSON.parse(JSON.stringify(entries.get('sk-prompt')))]])],
        ['a structuredClone loses the seal', new Map([['sk-prompt', structuredClone(entries.get('sk-prompt'))]])],
        ['a hand-written wire object is not a seal', new Map([['sk-prompt', {
          stable_key: 'sk-prompt', authority_json: entries.get('sk-prompt').authority_json,
        }]])],
        ['a mis-keyed entry is refused', new Map([['sk-answer', entries.get('sk-prompt')]])],
        ['an oversized map is refused', new Map(Array.from({ length: 501 }, (_, index) => [`k-${index}`, {}]))],
        ['a non-Map is refused', { 'sk-prompt': entries.get('sk-prompt') }],
        ['an array is refused', [entries.get('sk-prompt')]],
      ];
      for (const [label, map] of forged) {
        commitTwo(db, map, { cursor: cursor({ byteOffset: 9, sourceSize: 4099 }), nowMs: 1_700_000_300_000 });
        assert.equal(readCustody(db, 'sk-prompt').authority_json, stored, `${label}: custody must be unchanged`);
        assert.equal(outboxCount(db, 'sk-prompt'), events, `${label}: no outbox row may be invented`);
      }
    } finally { db.close(); }
  });

  test('custody door: generic item JSON can never write authority', () => {
    const db = custodyDb();
    try {
      const authorityJson = bindWindow({ journalRows: [ownerJournal(db)] }).get('sk-prompt').authority_json;
      for (const field of ['authority_json', 'origin_authority', 'originBindings']) {
        assert.throws(() => commitConversationBatchV2(db, {
          items: [item({ [field]: field === 'authority_json' ? authorityJson : { actor: 'owner', source: 'owner_ui' } })],
          cursor: cursor(),
          nowMs: 1_700_000_000_000,
        }), /unknown_durable_field|not admissible/, `${field} must be refused by admission`);
      }
      assert.equal(readCustody(db, 'sk-prompt'), null, 'nothing was written');
    } finally { db.close(); }
  });

  test('custody door: changed text or kind drops an old proof; unchanged content keeps it', () => {
    const db = custodyDb();
    try {
      commitTwo(db, bindWindow({ journalRows: [ownerJournal(db)] }));
      const stored = readCustody(db, 'sk-prompt').authority_json;
      assert.notEqual(stored, '');

      // Unchanged content, no new authority: the proof survives.
      commitConversationBatchV2(db, {
        items: [item()], cursor: cursor({ byteOffset: 1, sourceSize: 4097 }), nowMs: 1_700_000_050_000,
      });
      assert.equal(readCustody(db, 'sk-prompt').authority_json, stored);

      // Changed TEXT: the stored revision no longer describes this row, so the proof is cleared.
      commitConversationBatchV2(db, {
        items: [item({ text: 'a corrected body' })], cursor: cursor({ byteOffset: 2, sourceSize: 4098 }), nowMs: 1_700_000_060_000,
      });
      assert.equal(readCustody(db, 'sk-prompt').authority_json, '', 'a corrected text never re-uses an old proof');

      // A changed KIND with an owner proof is cleared too (an owner envelope is only meaningful for a
      // user_prompt with human provenance).
      db.prepare("UPDATE conversation_text_items_v2 SET authority_json = ? WHERE stable_key = 'sk-prompt'").run(stored);
      commitConversationBatchV2(db, {
        items: [item({ kind: 'assistant_final', text: 'a corrected body' })],
        cursor: cursor({ byteOffset: 3, sourceSize: 4099 }), nowMs: 1_700_000_070_000,
      });
      assert.equal(readCustody(db, 'sk-prompt').authority_json, '');
    } finally { db.close(); }
  });

  test('custody door: a machine proof is persisted as machine, never laundered into owner', () => {
    const db = custodyDb();
    try {
      const journal = recordPromptOrigin(db, {
        origin_id: 'o-machine', ctm_session_id: SESSION, provider_session_id: PROVIDER, process_generation: 1,
        actor: 'application', source: 'fleet_resolver', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: FENCE, coverage_epoch: 'epoch-machine', matched_stable_key: 'sk-prompt', created_at_ms: 7,
      });
      const entries = bindWindow({ journalRows: [journal] });
      const authority = JSON.parse(entries.get('sk-prompt').authority_json);
      assert.equal(authority.state, 'proved');
      assert.equal(authority.origin.actor, 'application');
      commitTwo(db, entries);
      assert.equal(JSON.parse(readCustody(db, 'sk-prompt').authority_json).origin.actor, 'application',
        'a proved machine actor persists as machine');
    } finally { db.close(); }
  });

  test('custody door: a later batch completes an unknown custody for a row it did not write', () => {
    const db = custodyDb();
    try {
      // The first window has no closure yet: the prompt's custody is unknown but RETAINED.
      const first = bindWindow({ journalRows: [ownerJournal(db)], answer: false });
      assert.equal(JSON.parse(first.get('sk-prompt').authority_json).state, 'unknown');
      commitConversationBatchV2(db, {
        items: [item()], cursor: cursor(), originBindings: first, nowMs: 1_700_000_000_000,
      });
      assert.equal(JSON.parse(readCustody(db, 'sk-prompt').authority_json).state, 'unknown');
      const eventsBefore = outboxCount(db, 'sk-prompt');
      const seqBefore = clockSeq(db, 'sk-prompt');

      // The NEXT batch writes the answer only; the prompt row is completed out of band, in the same
      // transaction, and the completion reaches the feed and the clock.
      const second = bindWindow({ journalRows: [ownerJournal(db)] });
      const result = commitConversationBatchV2(db, {
        items: [item({ stableKey: 'sk-answer', kind: 'assistant_final', text: ANSWER_TEXT, positionKey: '0002' })],
        cursor: cursor({ byteOffset: 1, sourceSize: 4097 }),
        originBindings: second,
        nowMs: 1_700_000_100_000,
      });
      assert.equal(result.inserted, 1);
      assert.equal(readCustody(db, 'sk-prompt').authority_json, second.get('sk-prompt').authority_json);
      assert.equal(JSON.parse(readCustody(db, 'sk-prompt').authority_json).state, 'proved');
      assert.equal(outboxCount(db, 'sk-prompt'), eventsBefore + 1, 'the completion is one corrected event');
      assert.ok(clockSeq(db, 'sk-prompt') > seqBefore);
    } finally { db.close(); }
  });

  test('custody door: an injected outbox failure rolls custody, items and cursor back together', () => {
    const db = custodyDb();
    try {
      const entries = bindWindow({ journalRows: [ownerJournal(db)] });
      db.exec(`
        CREATE TRIGGER custody_fail_outbox BEFORE INSERT ON conversation_projection_outbox_v2
        BEGIN SELECT RAISE(ABORT, 'injected outbox failure'); END;
      `);
      assert.throws(() => commitTwo(db, entries), /injected outbox failure/);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 0,
        'the ordinary items rolled back with the custody write');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_ingest_cursor_v2').get().n, 0,
        'the cursor rolled back too');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 0,
        'no clock seq survives the rollback');
      db.exec('DROP TRIGGER custody_fail_outbox');
      commitTwo(db, entries);
      assert.notEqual(readCustody(db, 'sk-prompt').authority_json, '');
    } finally { db.close(); }
  });

  // ── the local authenticated feed ───────────────────────────────────────────────────

  test('custody feed: a pre-v63 handle claims no custody, and a corrupt value reads as unknown', () => {
    const db = custodyDb();
    try {
      commitConversationBatchV2(db, {
        items: [item()], cursor: cursor(), nowMs: 1_700_000_000_000,
      });
      db.prepare("UPDATE conversation_text_items_v2 SET authority_json = '{not json' WHERE stable_key = 'sk-prompt'").run();
      const corrupt = readConversationChanges(db, { afterEventId: 0 });
      assert.equal(corrupt.origin_schema, 1);
      assert.equal(corrupt.events[0].item.authority, undefined,
        'a corrupt value is unknown, never a parsed claim and never a fabricated one');

      // The same handle WITHOUT the columns (pre-v63) reports zero and carries no authority key. BOTH
      // additive v63 columns go, because a real pre-v63 store has neither: dropping only `authority_json`
      // would leave a half-v63 fixture that no migration ever produces.
      db.exec(`DROP INDEX IF EXISTS ${ORIGIN_WINDOW_INDEX}`);
      db.exec(`ALTER TABLE conversation_text_items_v2 DROP COLUMN ${AUTHORITY_COLUMN}`);
      db.exec(`ALTER TABLE conversation_text_items_v2 DROP COLUMN ${PEER_COLUMN}`);
      assert.deepEqual(
        db.prepare('PRAGMA table_info(conversation_text_items_v2)').all()
          .map((c) => c.name).filter((name) => name === AUTHORITY_COLUMN || name === PEER_COLUMN),
        [],
        'the fixture really is a pre-v63 store',
      );
      const legacy = readConversationChanges(db, { afterEventId: 0 });
      assert.equal(legacy.origin_schema, 0);
      assert.equal(legacy.events[0].item.authority, undefined);
      assert.equal(legacy.events[0].item.text, PROMPT_TEXT, 'the row itself is still readable');
      assert.equal(readConversationItemsSnapshot(db, { afterKey: '' }).origin_schema, 0);
      const window = readConversationOriginWindow(db, {
        ctmSessionId: SESSION, providerSessionId: PROVIDER, sourceId: SOURCE_ID,
        sourceFingerprint: SOURCE_FINGERPRINT, startPosition: 0, endPosition: 500,
      });
      assert.equal(window.state, 'unknown');
      assert.equal(window.reason, 'custody_schema_absent');
    } finally { db.close(); }
  });

  // ── the canonical CTM-root source scope ─────────────────────────────────────────────

  function provedDb() {
    const db = custodyDb();
    const journal = ownerJournal(db);
    const entries = bindWindow({ journalRows: [journal] });
    commitTwo(db, entries);
    return { db, entries, journal };
  }

  function scopeLookup(db, sourceKey = 'sk-prompt') {
    return resolveSourceBoundAuthority({
      db,
      identity: { session_id: SESSION, provider_session_id: PROVIDER },
      sourceKey,
      sourceRevision: sourceTextSha256(PROMPT_TEXT),
    });
  }

  test('custody scope: the canonical root path proves from stored custody plus the actual journal row', () => {
    const { db, entries } = provedDb();
    try {
      const entry = scopeLookup(db);
      assert.equal(entry.state, 'proved');
      assert.equal(entry.actor, 'owner');
      assert.equal(entry.origin_id, 'o-owner', 'the answer names the actual core row it read');
      const binding = JSON.parse(entries.get('sk-prompt').authority_json).binding;
      assert.equal(entry.binding_revision, JSON.parse(entries.get('sk-prompt').authority_json).binding_revision);
      assert.deepEqual({ ...entry.source_binding }, binding, 'the validated stored proof is returned');
      assert.equal(entry.source_provider_session_id, PROVIDER, 'the historical provider comes from the journal row');
      assert.equal(Object.prototype.hasOwnProperty.call(entry, 'text'), false, 'no prompt text is ever returned');
    } finally { db.close(); }
  });

  test('custody scope: a bare journal row, a mutated core row and a conflict all stay unknown', () => {
    const bare = provedDb();
    try {
      // (a) no stored custody: a journal row alone is NOT an owner fallback for a CTM-root item.
      bare.db.prepare("UPDATE conversation_text_items_v2 SET authority_json = '' WHERE stable_key = 'sk-prompt'").run();
      assert.equal(scopeLookup(bare.db).state, 'unknown');
    } finally { bare.db.close(); }

    const mutated = provedDb();
    try {
      // (b) the core row moved after the proof was stored: the snapshot no longer describes it. The row
      // is rewritten CONSISTENTLY (a real v63 row whose own revision recomputes), which is exactly the
      // case the field-for-field comparison exists for.
      const row = mutated.db.prepare("SELECT * FROM ctm_prompt_origins WHERE origin_id = 'o-owner'").get();
      row.coverage_epoch = 'epoch-tampered';
      mutated.db.prepare(
        'UPDATE ctm_prompt_origins SET coverage_epoch = ?, authority_revision = ? WHERE origin_id = ?',
      ).run(row.coverage_epoch, computeAuthorityRevision(row), 'o-owner');
      const entry = scopeLookup(mutated.db);
      assert.equal(entry.state, 'unknown');
      assert.equal(entry.reason, 'origin_snapshot_mismatch');
    } finally { mutated.db.close(); }

    const conflict = provedDb();
    try {
      // (c) two bindings on one immutable source key are never resolved by picking the convenient one.
      recordPromptOrigin(conflict.db, {
        origin_id: 'o-owner-other', ctm_session_id: SESSION, provider_session_id: PROVIDER,
        process_generation: 1, actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: FENCE, coverage_epoch: 'epoch-other', matched_stable_key: 'sk-prompt', created_at_ms: 8,
      });
      const entry = scopeLookup(conflict.db);
      assert.equal(entry.state, 'unknown');
      assert.equal(entry.reason, 'source_key_authority_conflict');
    } finally { conflict.db.close(); }
  });

  test('custody scope: a stale historical provider row is refused, and a proved unknown is never owner', () => {
    const db = custodyDb();
    try {
      // A proved envelope whose historical provider is NOT under this root: bound custody is not enough.
      const journal = recordPromptOrigin(db, {
        origin_id: 'o-foreign', ctm_session_id: SESSION, provider_session_id: 'providerB',
        process_generation: 1, actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: FENCE, coverage_epoch: 'epoch-foreign', matched_stable_key: 'sk-prompt', created_at_ms: 7,
      });
      commitTwo(db, bindWindow({ journalRows: [journal], providerSessionId: 'providerB' }));
      const entry = scopeLookup(db);
      assert.equal(entry.state, 'unknown');
      assert.equal(entry.reason, 'origin_provider_unproved');
    } finally { db.close(); }
  });

  test('custody scope: the legacy provider-keyed path is unchanged', () => {
    const db = custodyDb();
    try {
      // The source row lives under a PROVIDER lifetime that is not the CTM root, so the durable binding
      // (and the same-row alias proof) decides, exactly as before this substep.
      const journal = ownerJournal(db, { origin_id: 'o-legacy', provider_session_id: PROVIDER });
      const entries = bindWindow({ journalRows: [journal], sessionId: SESSION, providerSessionId: PROVIDER });
      commitConversationBatchV2(db, {
        items: [item({ sessionId: PROVIDER })], cursor: cursor(), originBindings: entries, nowMs: 1_700_000_000_000,
      });
      const entry = resolveSourceBoundAuthority({
        db,
        identity: { session_id: SESSION, provider_session_id: PROVIDER },
        sourceKey: 'sk-prompt',
        sourceRevision: sourceTextSha256(PROMPT_TEXT),
      });
      assert.equal(entry.state, 'proved');
      assert.equal(entry.actor, 'owner');
      assert.deepEqual(Object.keys(entry).sort(), [
        'actor', 'basis', 'reason', 'revision', 'source', 'source_memory_repository_id',
        'source_process_generation', 'source_provider_session_id', 'source_repository_id', 'state', 'version',
      ], 'the legacy path keeps its historical entry shape');
    } finally { db.close(); }
  });

  test('custody scope: owner custody needs the row\'s OWN human provenance, while a machine proof is preserved', () => {
    // (a) A proved OWNER envelope whose row's own provenance was tightened to a machine value: the role in
    // the stored document is never enough on its own, so the lookup is unknown — and it repairs nothing.
    const owner = provedDb();
    try {
      assert.equal(scopeLookup(owner.db).state, 'proved');
      owner.db.prepare(
        "UPDATE conversation_text_items_v2 SET provenance = 'peer' WHERE stable_key = 'sk-prompt'",
      ).run();
      const entry = scopeLookup(owner.db);
      assert.equal(entry.state, 'unknown', 'an owner proof needs a human row, not a role string');
      assert.equal(entry.reason, 'origin_owner_provenance_unproved');
      assert.equal(readCustody(owner.db, 'sk-prompt').authority_json,
        owner.entries.get('sk-prompt').authority_json, 'the read is not a repair');
    } finally { owner.db.close(); }

    // (b) A MACHINE proof on a row with the same tightened provenance is still proved, AS the machine actor
    // the journal states — the new check is deliberately owner-only.
    const machine = custodyDb();
    try {
      const journal = recordPromptOrigin(machine, {
        origin_id: 'o-app', ctm_session_id: SESSION, provider_session_id: PROVIDER, process_generation: 1,
        actor: 'application', source: 'fleet_resolver', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: FENCE, coverage_epoch: 'epoch-app', matched_stable_key: 'sk-prompt', created_at_ms: 7,
      });
      commitConversationBatchV2(machine, {
        items: [item()],
        cursor: cursor(),
        originBindings: bindWindow({ journalRows: [journal] }),
        nowMs: 1_700_000_000_000,
      });
      machine.prepare(
        "UPDATE conversation_text_items_v2 SET provenance = 'peer' WHERE stable_key = 'sk-prompt'",
      ).run();
      const entry = scopeLookup(machine);
      assert.equal(entry.state, 'proved');
      assert.equal(entry.actor, 'application');
    } finally { machine.close(); }
  });
}

module.exports = { registerConversationOriginCustodyContracts };
