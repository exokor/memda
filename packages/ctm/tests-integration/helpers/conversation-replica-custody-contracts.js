'use strict';

/*
 * The behavioural
 * contracts of SOURCE AUTHORITY over the EXISTING conversation replica.
 *
 * Everything here drives REAL modules over REAL in-memory databases: the store is built by
 * `ensureConversationStoreV2` (which owns the v63 custody column), the journal row is written by the
 * real `recordPromptOrigin` (so `computeAuthorityRevision` produces the stored revision), the binding
 * comes out of the real shared binder `bindPromptOrigins` (a genuine process-local seal — nothing is
 * hand-written JSON), and the page travels through the actual feed (`conversationChangesSince`) and the
 * actual apply (`applyConversationChanges`) with the closed private context a paired CTM service gets.
 *
 * Registered ONCE from `tests-integration/conversation-sync.test.js`, so no new `.test.js` file is added.
 */

const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { bindPromptOrigins, encodeSourceFence } = require('@memda/shared/agent-memory-source-binding');
const { loadDatabase } = require('@memda/shared/storage/dev/schema-port');
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
const { sealPromptOrigin } = require('@memda/shared/agent-memory-contract');

const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../../lib/conversation-store-v2');
const { ensurePromptOriginSchema } = require('../../lib/migrations/v62-prompt-origin');
const { migrateToV36 } = require('../../lib/migrations/v36-conversation-projection-deletes');
const { recordPromptOrigin } = require('../../lib/prompt-origin-store');
const { resolveSourceBoundAuthority } = require('../../lib/agent-memory-source-scope');
const sync = require('../../lib/conversation-sync');
const replicaCustody = require('../../lib/conversation-replica-custody');
const {
  ITEMS_TABLE, AUTHORITY_COLUMN, PEER_COLUMN, ORIGIN_WINDOW_INDEX,
} = require('../../lib/migrations/v63-conversation-origin-custody');

const SESSION = 'ctm-replica-custody';
const PROVIDER = 'providerA';
const SOURCE_ID = 'replica-src';
const SOURCE_FINGERPRINT = 'd'.repeat(64);
const PROMPT_TEXT = 'replica custody prompt';
const ANSWER_TEXT = 'replica custody answer';
const WINDOW_START = 0;
const PROMPT_START = 100;
const PROMPT_END = PROMPT_START + PROMPT_TEXT.length;
const ANSWER_START = PROMPT_END;
const ANSWER_END = ANSWER_START + ANSWER_TEXT.length;
const PROMPT_KEY = 'sk-replica-prompt';
const ANSWER_KEY = 'sk-replica-answer';

/**
 * ONE real in-memory CTM conversation store, with the v63 custody column (the store's own ensure owns
 * that DDL), the v62 journal schema, the v36 delete feed the subscriber reads, and the minimal
 * host-local rows the clock/seed helpers consult. No mocked proof, no candidate actor label.
 */
function replicaWorld(instanceId) {
  const Database = loadDatabase();
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  `);
  db.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(instanceId, '2026-11-09T00:00:00.000Z', 'fp', 'test');
  store(db);
  return db;
}

function store(db) {
  ensureConversationStoreV2(db);
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  ensurePromptOriginSchema({ getDb: () => db });
}

/** The real journal writer, so the stored `authority_revision` is computed by the shared contract. */
function genuineJournalRow(db, { originId, stableKey = PROMPT_KEY, sessionId = SESSION }) {
  return recordPromptOrigin(db, {
    origin_id: originId,
    ctm_session_id: sessionId,
    provider_session_id: PROVIDER,
    process_generation: 1,
    actor: 'owner',
    source: 'owner_ui',
    text_sha256: sourceTextSha256(PROMPT_TEXT),
    source_cursor: encodeSourceFence({
      v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: PROMPT_START,
    }),
    coverage_epoch: `epoch-${originId}`,
    matched_stable_key: stableKey,
    created_at_ms: 11,
  });
}

/** The genuine SEALED bindings for this fixture's window: a proved owner prompt plus its closing answer. */
function genuineBindings(journalRow, { sessionId = SESSION, windowEnd = ANSWER_END } = {}) {
  const bound = bindPromptOrigins({
    items: [
      {
        stable_key: PROMPT_KEY, kind: 'user_prompt', text: PROMPT_TEXT,
        source_position_start: PROMPT_START, source_position_end: PROMPT_END,
      },
      {
        stable_key: ANSWER_KEY, kind: 'assistant_final', text: ANSWER_TEXT,
        source_position_start: ANSWER_START, source_position_end: ANSWER_END,
      },
    ],
    origins: [journalRow],
    window_complete: true,
    window_start: WINDOW_START,
    window_end: windowEnd,
    position_unit: 'byte',
    source_id: SOURCE_ID,
    source_fingerprint: SOURCE_FINGERPRINT,
    ctm_session_id: sessionId,
    provider_session_id: PROVIDER,
  });
  if (bound.state !== 'ok') throw new Error(`the fixture window was refused: ${bound.reason}`);
  return bound.entries;
}

function replicaItem(overrides = {}) {
  const base = {
    stableKey: PROMPT_KEY, sessionId: SESSION, turnId: 'turn-1', kind: 'user_prompt',
    text: PROMPT_TEXT, provenance: 'human', provider: 'claude', model: null,
    createdAtMs: 1_000, positionKey: '0001',
  };
  return { ...base, ...overrides };
}

function replicaCursor(overrides = {}) {
  return {
    sourceId: SOURCE_ID, provider: 'claude', sourceFingerprint: SOURCE_FINGERPRINT,
    byteOffset: 0, sourceSize: 4096, parserVersion: 1, ...overrides,
  };
}

let _originSeq = 0;

/** Commit the fixture window through the REAL store, with the genuine sealed bindings. */
function commitWindow(db, { journalRow, items, cursor, bindings, nowMs = 1_700_000_000_000 } = {}) {
  _originSeq += 1;
  const row = journalRow || genuineJournalRow(db, { originId: `o-replica-${_originSeq}` });
  const list = items || [
    replicaItem(),
    replicaItem({
      stableKey: ANSWER_KEY, kind: 'assistant_final', text: ANSWER_TEXT, positionKey: '0002', provenance: '',
    }),
  ];
  return commitConversationBatchV2(db, {
    items: list,
    cursor: cursor || replicaCursor(),
    originBindings: bindings || genuineBindings(row),
    nowMs,
  });
}

/** One page of the REAL feed. */
function feedPage(db, { since = {}, limit } = {}) {
  return sync.conversationChangesSince(db, { since, limit });
}

/** The receiver half: the ACTUAL apply, with the closed private context a paired CTM service gets. */
function applyPage(db, entries, { sourceInstanceId, context, originSchema } = {}) {
  return sync.applyConversationChanges(db, { sourceInstanceId, entries, context, originSchema });
}

function pairedContext(peerInstanceId) {
  return Object.freeze({ kind: replicaCustody.PAIRED_SERVICE_KIND, peer_instance_id: peerInstanceId });
}

/** A route-equivalent principal for `derivePairedServiceCustody` (scopes as a real Set by default). */
function pairedAuth(peerInstanceId, { source = 'machine-pool', scopes = new Set(['sync', 'peer-control']) } = {}) {
  return {
    authenticated: true, isLoopback: false, source, scopes,
    peerInstanceId, peer_instance_id: peerInstanceId,
  };
}

function rawCustody(db, stableKey) {
  const row = db.prepare('SELECT authority_json, text FROM conversation_text_items_v2 WHERE stable_key = ?').get(stableKey);
  return row || null;
}

/** The receipt column of one row ('' on a legacy/half-v63 handle by construction). */
function rawReceipt(db, stableKey) {
  const row = db.prepare(`SELECT ${PEER_COLUMN} AS peer FROM ${ITEMS_TABLE} WHERE stable_key = ?`).get(stableKey);
  return row ? row.peer : null;
}

/** The canonical source-scope answer for this fixture's prompt, through the REAL resolver. */
function scopeLookup(db, { sessionId = SESSION, providerSessionId = PROVIDER } = {}) {
  return resolveSourceBoundAuthority({
    db,
    identity: { session_id: sessionId, provider_session_id: providerSessionId },
    sourceKey: PROMPT_KEY,
    sourceRevision: sourceTextSha256(PROMPT_TEXT),
  });
}

function counts(db) {
  const one = (sql) => Number(db.prepare(sql).get().n);
  return {
    items: one('SELECT COUNT(*) AS n FROM conversation_text_items_v2'),
    outbox: one('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2'),
    clock: one('SELECT COUNT(*) AS n FROM conversation_item_clock'),
    vv: one('SELECT COUNT(*) AS n FROM conversation_vv'),
    deletes: one('SELECT COUNT(*) AS n FROM conversation_projection_deletes_v2'),
  };
}

/** H -> member pull, then H -> member push, exactly as `syncMemberConversationOnce` drives them. */
function exchange(hubDb, hubId, memberDb, memberId, { limit = 2000, maxPages = 20 } = {}) {
  let pulled = 0;
  let pullVector = sync.readConversationVector(hubDb).vector;
  for (let page = 0; page < maxPages; page += 1) {
    const changes = feedPage(memberDb, { since: pullVector, limit });
    if (changes.entries.length) {
      const result = applyPage(hubDb, changes.entries, {
        sourceInstanceId: memberId, context: pairedContext(memberId), originSchema: changes.origin_schema,
      });
      pulled += result.applied;
      pullVector = result.vector;
    }
    if (changes.more !== true) break;
  }
  let pushed = 0;
  let pushVector = sync.readConversationVector(memberDb).vector;
  for (let page = 0; page < maxPages; page += 1) {
    const changes = feedPage(hubDb, { since: pushVector, limit });
    if (changes.entries.length) {
      const result = applyPage(memberDb, changes.entries, {
        sourceInstanceId: hubId, context: pairedContext(hubId), originSchema: changes.origin_schema,
      });
      pushed += result.applied;
      pushVector = result.vector;
    }
    if (changes.more !== true) break;
  }
  return { pulled, pushed };
}

function registerConversationReplicaCustodyContracts({ test, assert }) {
  const custodyOf = (db, key) => {
    const row = rawCustody(db, key);
    return row ? row.authority_json : null;
  };
  const cleared = (db) => {
    db.prepare('DELETE FROM conversation_text_items_v2').run();
    db.prepare('DELETE FROM conversation_item_clock').run();
    db.prepare('DELETE FROM conversation_vv').run();
    db.prepare('DELETE FROM conversation_ingest_cursor_v2').run();
  };

  test('replica custody: a paired service attests the stored fact and the receiver keeps the EXACT bytes', () => {
    const A = replicaWorld('box-1');
    const H = replicaWorld('hub');
    const B = replicaWorld('box-2');
    try {
      commitWindow(A);
      const pageA = feedPage(A);
      assert.equal(pageA.origin_schema, 1, 'the store owns the v63 column, so the page negotiates custody');
      const entry = pageA.entries.find((e) => e.stableKey === PROMPT_KEY);
      assert.equal(typeof entry.authority, 'string');
      assert.ok(entry.authority.length > 0, 'the exact stored authority travels on the ENTRY, outside the item');
      assert.ok(!('authority' in entry.item), 'never inside the durable item');
      assert.ok(!('authority_json' in entry.item));

      exchange(H, 'hub', A, 'box-1');
      exchange(H, 'hub', B, 'box-2');

      assert.equal(custodyOf(B, PROMPT_KEY), entry.authority, 'B stores the SAME bytes, never a re-serialization');
      const parsed = JSON.parse(custodyOf(B, PROMPT_KEY));
      assert.equal(parsed.state, 'proved');
      assert.equal(parsed.origin.actor, 'owner');
      assert.equal(parsed.binding.ctm_session_id, SESSION, 'the proof stays pinned to the ORIGIN root');
      const answer = JSON.parse(custodyOf(B, ANSWER_KEY));
      assert.equal(answer.state, 'unknown');
      assert.notEqual(answer.binding, null, 'an unknown keeps its retained custody');
    } finally { A.close(); H.close(); B.close(); }
  });

  test('replica custody: a relay is not the owner caller — origin box-1 keeps its own custody through the hub', () => {
    const A = replicaWorld('box-1');
    const H = replicaWorld('hub');
    const B = replicaWorld('box-2');
    try {
      commitWindow(A);
      exchange(H, 'hub', A, 'box-1');
      const onHub = rawCustody(H, PROMPT_KEY).authority_json;
      exchange(H, 'hub', B, 'box-2');
      // The hub is the CALLER on the second hop (sourceInstanceId 'hub') while the entry's origin is
      // 'box-1': a multi-hop relay is legitimate and is never compared against the entry's origin label.
      const clockOrigin = B.prepare('SELECT origin_instance_id FROM conversation_item_clock WHERE stable_key = ?').get(PROMPT_KEY);
      assert.equal(clockOrigin.origin_instance_id, 'box-1');
      assert.equal(custodyOf(B, PROMPT_KEY), onHub, 'custody relays byte-for-byte through the hub');
    } finally { A.close(); H.close(); B.close(); }
  });

  test('replica custody: an ordinary caller with no positive context cannot promote valid-looking JSON', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    try {
      commitWindow(A);
      const entry = feedPage(A).entries.find((e) => e.stableKey === PROMPT_KEY);
      assert.ok(entry.authority.length > 0);
      // The EXACT genuine document, sent by a caller with no custody context and a 0 flag.
      const result = applyPage(B, [entry], { sourceInstanceId: 'box-1', context: null, originSchema: 0 });
      assert.equal(result.applied, 1, 'the TEXT still replicates (legacy compatibility)');
      assert.equal(custodyOf(B, PROMPT_KEY), '', 'and no authority is minted from the raw document');
      // A body/context-shaped forgery is refused by the closed normalizer too.
      assert.equal(replicaCustody.normalizeReplicaCustodyContext({ kind: 'owner' }), null);
      assert.equal(replicaCustody.normalizeReplicaCustodyContext({ kind: 'paired-ctm-service', peer_instance_id: '' }), null);
      assert.equal(replicaCustody.normalizeReplicaCustodyContext({ kind: 'paired-ctm-service', peer_instance_id: 'x', actor: 'owner' }), null);
      assert.equal(replicaCustody.normalizeOriginSchema('1'), 0, 'only the literal number 1 is positive');
      assert.equal(replicaCustody.normalizeOriginSchema(0), 0);
      assert.equal(replicaCustody.normalizeOriginSchema(1), 1);
      assert.equal(replicaCustody.derivePairedServiceCustody({ authenticated: false, source: 'machine-pool', scopes: new Set(['sync']), peerInstanceId: 'x' }), null);
      assert.equal(replicaCustody.derivePairedServiceCustody({ authenticated: true, source: 'loopback', scopes: new Set(['sync']), peerInstanceId: 'x' }), null);
      assert.equal(replicaCustody.derivePairedServiceCustody({ authenticated: true, source: 'machine-pool', scopes: new Set(['read']), peerInstanceId: 'x' }), null);
      assert.equal(replicaCustody.derivePairedServiceCustody({ authenticated: true, source: 'machine-pool', scopes: new Set(['sync']), peerInstanceId: '' }), null);
      assert.deepEqual(
        replicaCustody.derivePairedServiceCustody({ authenticated: true, source: 'machine-pool', scopes: ['sync'], peerInstanceId: 'box-9' }),
        { kind: 'paired-ctm-service', peer_instance_id: 'box-9' },
      );
      assert.equal(
        replicaCustody.derivePairedServiceCustody({ authenticated: true, source: 'machine-pool', scopes: new Set(['sync']), peer_instance_id: 'box-8' }).peer_instance_id,
        'box-8',
      );
    } finally { A.close(); B.close(); }
  });

  test('replica custody: tampered root, key, hash, revision or an oversized document ships as unknown', () => {
    const A = replicaWorld('box-1');
    const variants = {
      root: (json) => json.replace(`"ctm_session_id":"${SESSION}"`, '"ctm_session_id":"another-root"'),
      key: (json) => json.replace(`"stable_key":"${PROMPT_KEY}"`, '"stable_key":"sk-other"'),
      hash: (json) => json.replace(/"source_revision":"[0-9a-f]{64}"/, `"source_revision":"${'a'.repeat(64)}"`),
      revision: (json) => json.replace(/"binding_revision":"[0-9a-f]{64}"/, `"binding_revision":"${'b'.repeat(64)}"`),
      malformed: () => '{not json',
      oversize: () => JSON.stringify({ pad: 'x'.repeat(17000) }),
    };
    try {
      commitWindow(A);
      const genuine = rawCustody(A, PROMPT_KEY).authority_json;
      for (const [name, mutate] of Object.entries(variants)) {
        const value = mutate(genuine);
        assert.notEqual(value, genuine, `${name}: the fixture really changed the document`);
        A.prepare('UPDATE conversation_text_items_v2 SET authority_json = ? WHERE stable_key = ?').run(value, PROMPT_KEY);
        const entry = feedPage(A).entries.find((e) => e.stableKey === PROMPT_KEY);
        assert.equal(entry.authority, '', `${name}: the feed ships unknown, never a repaired copy`);
        A.prepare('UPDATE conversation_text_items_v2 SET authority_json = ? WHERE stable_key = ?').run(genuine, PROMPT_KEY);
      }
    } finally { A.close(); }
  });

  test('replica custody: a legacy same-text import clears a stale proof into an honest unknown', () => {
    const A = replicaWorld('box-1');
    const H = replicaWorld('hub');
    const legacy = replicaWorld('legacy-box');
    try {
      commitWindow(A);
      exchange(H, 'hub', A, 'box-1');
      assert.equal(JSON.parse(custodyOf(H, PROMPT_KEY)).state, 'proved', 'the hub first holds a real proof');
      const provedJson = custodyOf(H, PROMPT_KEY);

      // The SAME item (same stable key, byte-identical text) arrives from a LEGACY peer that speaks no
      // custody at all, at a position this hub has not seen yet.
      commitConversationBatchV2(legacy, {
        items: [replicaItem()],
        cursor: replicaCursor({ sourceId: 'js:session:legacy' }),
      });
      assert.equal(rawCustody(legacy, PROMPT_KEY).authority_json, '', 'the legacy peer holds no proof');
      const legacyEntry = feedPage(legacy).entries.find((e) => e.stableKey === PROMPT_KEY);
      assert.equal(legacyEntry.authority, '');
      const beforeClear = counts(H);
      const versionBefore = H.prepare('SELECT content_version FROM conversation_text_items_v2 WHERE stable_key = ?').get(PROMPT_KEY);
      applyPage(H, [legacyEntry], { sourceInstanceId: 'box-1', context: null, originSchema: 0 });
      const after = JSON.parse(custodyOf(H, PROMPT_KEY));
      assert.notEqual(custodyOf(H, PROMPT_KEY), provedJson);
      assert.equal(after.state, 'unknown', 'the stale proof is NOT preserved because the import omitted authority');
      assert.equal(after.reason, 'origin_absent');
      assert.equal(after.origin, null);
      assert.equal(after.binding_revision, null);
      assert.equal(after.binding.stable_key, PROMPT_KEY, 'the ACTUAL retained binding is kept');
      // The clearance is a REAL write: one outbox event for the key, no new item row and no invented
      // content revision (an authority-only change never touches content_version).
      const versionAfter = H.prepare('SELECT content_version FROM conversation_text_items_v2 WHERE stable_key = ?').get(PROMPT_KEY);
      assert.equal(Number(versionAfter.content_version), Number(versionBefore.content_version));
      assert.equal(counts(H).items, beforeClear.items, 'no second item row');
      assert.equal(counts(H).outbox, beforeClear.outbox + 1, 'exactly one outbox event for the clearance');
      // The shared reader accepts the honest unknown envelope back (canonical, not a repair).
      const reread = readStoredSourceAuthority(custodyOf(H, PROMPT_KEY), {
        stable_key: PROMPT_KEY, text: PROMPT_TEXT, ctm_session_id: SESSION,
      });
      assert.equal(reread.state, 'unknown');
      assert.notEqual(reread.binding, null);
      // A second identical legacy offer writes nothing further: the honest unknown is already stored.
      const settled = counts(H);
      applyPage(H, [legacyEntry], { sourceInstanceId: 'box-1', context: null, originSchema: 0 });
      assert.deepEqual(counts(H), settled, 'a second identical legacy offer writes nothing');
    } finally { A.close(); H.close(); legacy.close(); }
  });

  test('replica custody: replaying the identical page is a true zero-write', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    try {
      commitWindow(A);
      const page = feedPage(A);
      applyPage(B, page.entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      const settled = counts(B);
      const replay = applyPage(B, page.entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      assert.equal(replay.applied, 0, 'the vector guard covers the whole page');
      assert.deepEqual(counts(B), settled, 'no item, custody, outbox, clock or VV write');
    } finally { A.close(); B.close(); }
  });

  test('replica custody: a purge propagates as a tombstone and drops the receiver custody row', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    const { purgeConversationV2 } = require('../../lib/prompt-purge-v2');
    const EVENT_KEY = 'evt-replica-custody';
    try {
      // The purge selector is the ITEM's own recorded event key, so the fixture exercises the real
      // purge path (a real selector, a real tombstone, a real local seq) rather than an empty no-op.
      commitWindow(A, {
        items: [
          { ...replicaItem(), sourceEventKey: EVENT_KEY },
          replicaItem({
            stableKey: ANSWER_KEY, kind: 'assistant_final', text: ANSWER_TEXT, positionKey: '0002', provenance: '',
          }),
        ],
      });
      applyPage(B, feedPage(A).entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      assert.ok(rawCustody(B, PROMPT_KEY).authority_json.length > 0);
      const removed = purgeConversationV2(A, SESSION, [], [EVENT_KEY], 1_700_000_000_999);
      assert.ok(removed >= 1, `the purge really removed rows (got ${removed})`);
      assert.equal(rawCustody(A, PROMPT_KEY), null, 'the purged item is gone on A');
      const page = feedPage(A);
      const tomb = page.entries.find((e) => e.stableKey === PROMPT_KEY);
      assert.ok(tomb, 'the purge left an addressable clock row');
      assert.equal(tomb.deleted, 1);
      assert.equal(tomb.authority, '', 'a tombstone carries no authority');
      applyPage(B, page.entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      assert.equal(rawCustody(B, PROMPT_KEY), null, 'the row (and its custody) is gone on the receiver');
      assert.ok(counts(B).deletes >= 1, 'the delete feed row was recorded');
    } finally { A.close(); B.close(); }
  });

  test('replica custody: more than one sealed chunk is processed — never a convenient first 500', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    const TOTAL = 620;
    try {
      const items = [];
      for (let index = 0; index < TOTAL; index += 1) {
        items.push(replicaItem({
          stableKey: `sk-bulk-${String(index).padStart(4, '0')}`,
          turnId: `turn-bulk-${index}`,
          text: `bulk custody line ${index}`,
          positionKey: String(index).padStart(6, '0'),
        }));
      }
      commitConversationBatchV2(A, { items, cursor: replicaCursor({ sourceId: 'js:session:bulk' }) });
      const page = feedPage(A, { limit: 2000 });
      assert.equal(page.entries.length, TOTAL, 'all entries are offered');
      const result = applyPage(B, page.entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      assert.equal(result.applied, TOTAL);
      assert.equal(counts(B).items, TOTAL, 'every entry of the oversized group reached the receiver');
      const tail = B.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock WHERE stable_key = ?')
        .get(`sk-bulk-${String(TOTAL - 1).padStart(4, '0')}`);
      assert.equal(Number(tail.n), 1, 'the tail of the group is clocked too');
    } finally { A.close(); B.close(); }
  });

  test('replica custody: a mid-page failure rolls the WHOLE page back (items, clock, VV)', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    try {
      const items = [];
      for (let index = 0; index < 501; index += 1) {
        items.push(replicaItem({
          stableKey: `sk-roll-${String(index).padStart(4, '0')}`,
          turnId: `turn-roll-${index}`,
          text: `rollback line ${index}`,
          positionKey: String(index).padStart(6, '0'),
        }));
      }
      commitConversationBatchV2(A, { items, cursor: replicaCursor({ sourceId: 'js:session:roll' }) });
      const page = feedPage(A, { limit: 2000 });
      const before = counts(B);
      // The 501st entry belongs to the SECOND sealed chunk and is refused by the store's own digest
      // validation, so the first chunk must roll back with it.
      page.entries[500].item = { ...page.entries[500].item, sourceEventDigest: 'z'.repeat(64) };
      assert.throws(
        () => applyPage(B, page.entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 }),
        /sourceEventDigest/,
      );
      assert.deepEqual(counts(B), before, 'nothing of the page survived the failure');
    } finally { A.close(); B.close(); }
  });

  test('replica custody: an old-schema store negotiates 0 instead of being made to look current', () => {
    // A REAL store first — every legacy column, index, trigger and FTS wiring is exactly what the
    // store's own ensure builds — and then ONLY the v63 custody column is removed, which is the single
    // difference between a pre-v63 database and this one. (SQLite refuses to drop a column an index
    // still references, so the v63 window index goes first.) Nothing here weakens the production
    // ensure, the feed or the column probe: the feed must answer 0 for a store that really lacks the
    // column, and the store's OWN ensure is what adds it back.
    const old = replicaWorld('old-box');
    try {
      old.exec(`DROP INDEX IF EXISTS ${ORIGIN_WINDOW_INDEX}`);
      old.exec(`ALTER TABLE ${ITEMS_TABLE} DROP COLUMN ${AUTHORITY_COLUMN}`);
      old.exec(`ALTER TABLE ${ITEMS_TABLE} DROP COLUMN ${PEER_COLUMN}`);
      const columns = () => old.prepare(`PRAGMA table_info(${ITEMS_TABLE})`).all().map((c) => c.name);
      assert.equal(columns().includes(AUTHORITY_COLUMN), false, 'the fixture really is a pre-v63 store');
      assert.equal(columns().includes(PEER_COLUMN), false, 'BOTH additive v63 columns are absent');
      const page = feedPage(old);
      assert.equal(page.origin_schema, 0, 'no custody column on this store: the page says 0');
      assert.deepEqual(page.entries, []);
      // The store's own ensure is what adds the column — never a schema claim invented by the feed.
      assert.equal(columns().includes(AUTHORITY_COLUMN), true, 'the ensure owns the DDL');
      assert.equal(columns().includes(PEER_COLUMN), true, 'the SAME ensure adds the receipt column');
      assert.equal(feedPage(old).origin_schema, 1, 'once the store really has the column, it negotiates 1');
    } finally { old.close(); }
  });

  // ── the retained peer receipt ────────────────────────────────────────────────────────

  test('replica receipt: a two-hop relay proves at every receiver with NO local journal copied', () => {
    const A = replicaWorld('box-1');
    const H = replicaWorld('hub');
    const B = replicaWorld('box-2');
    try {
      commitWindow(A);
      const ownProof = scopeLookup(A);
      assert.deepEqual([ownProof.state, ownProof.basis], ['proved', 'journal'], 'A proves from its OWN journal');
      assert.equal(rawReceipt(A, PROMPT_KEY), '', 'a locally-authored proof carries no receipt');

      const pageA = feedPage(A);
      const entry = pageA.entries.find((e) => e.stableKey === PROMPT_KEY);
      assert.ok(entry.authority.length > 0);
      applyPage(H, pageA.entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      // The hub stored the receiver's OWN principal as the receipt, and never invented a local journal.
      assert.equal(rawReceipt(H, PROMPT_KEY), 'box-1');
      const onHub = scopeLookup(H);
      assert.deepEqual([onHub.state, onHub.basis, onHub.actor], ['proved', 'paired_journal', 'owner']);
      assert.equal(onHub.origin_id, ownProof.origin_id, 'the admitted snapshot names the actual journal row');
      assert.match(onHub.binding_revision, /^[0-9a-f]{64}$/);
      assert.equal(H.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_origins').get().n, 0, 'no local journal invented');
      assert.equal(onHub.source_provider_session_id, PROVIDER, 'the HISTORICAL provider comes from the admitted snapshot');

      const pageH = feedPage(H);
      assert.equal(pageH.entries.find((e) => e.stableKey === PROMPT_KEY).authority, entry.authority,
        'the document relays byte for byte; the receipt is never shipped');
      applyPage(B, pageH.entries, { sourceInstanceId: 'hub', context: pairedContext('hub'), originSchema: pageH.origin_schema });
      // Each hop derives its OWN receiver-side receipt: B's is the hop it actually authenticated.
      assert.equal(rawReceipt(B, PROMPT_KEY), 'hub');
      assert.deepEqual([scopeLookup(B).state, scopeLookup(B).basis], ['proved', 'paired_journal']);
      assert.equal(B.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_origins').get().n, 0);
    } finally { A.close(); H.close(); B.close(); }
  });

  test('replica receipt: a historical provider with no local alias qualifies ONLY with the attested receipt', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    // The receiver's CURRENT provider is a different lifetime and this store has no agent_sessions
    // mapping, so without the receipt the historical provider could never be proved locally.
    const current = { sessionId: SESSION, providerSessionId: 'provider-current-other' };
    try {
      commitWindow(A);
      applyPage(B, feedPage(A).entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      const paired = scopeLookup(B, current);
      assert.deepEqual([paired.state, paired.basis, paired.source_provider_session_id],
        ['proved', 'paired_journal', PROVIDER], 'the admitted binding IS the relationship, not a local mapping');
      B.prepare(`UPDATE ${ITEMS_TABLE} SET ${PEER_COLUMN} = '' WHERE stable_key = ?`).run(PROMPT_KEY);
      const unsealed = scopeLookup(B, current);
      assert.deepEqual([unsealed.state, unsealed.reason], ['unknown', 'origin_provider_unproved'],
        'without the receipt the historical provider must be proved locally — or refused');
      // ...and once the CALLER's own provider IS the historical one, a receipt-less row with no local
      // journal is still the historical origin_missing: a missing journal is never itself evidence.
      const local = scopeLookup(B, { sessionId: SESSION, providerSessionId: PROVIDER });
      assert.deepEqual([local.state, local.reason], ['unknown', 'origin_missing']);
      assert.equal(B.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_origins').get().n, 0, 'the journal really is absent');
    } finally { A.close(); B.close(); }
  });

  test('replica receipt: an unattested import (no context / legacy flag) writes neither column', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    const C = replicaWorld('box-3');
    try {
      commitWindow(A);
      const page = feedPage(A);
      applyPage(B, page.entries, { sourceInstanceId: 'box-1', context: null, originSchema: 0 });
      assert.deepEqual([custodyOf(B, PROMPT_KEY), rawReceipt(B, PROMPT_KEY)], ['', ''],
        'no positive context: the document is not promoted and no receipt is minted');
      assert.deepEqual([scopeLookup(B).state, scopeLookup(B).reason], ['unknown', 'source_custody_unreadable']);
      // A wire/JSON field can never choose the receipt: the receiver mints its OWN principal (or none).
      const cloned = { ...page.entries.find((e) => e.stableKey === PROMPT_KEY), custody_peer_instance_id: 'forged-box' };
      applyPage(C, [cloned], { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      assert.equal(rawReceipt(C, PROMPT_KEY), 'box-1', 'the receiver mints its OWN principal, never the wire field');
    } finally { A.close(); B.close(); C.close(); }
  });

  test('replica receipt: the write door stores it with the proof and clears it WITH the proof', () => {
    const A = replicaWorld('box-1');
    const B = replicaWorld('box-2');
    const legacy = replicaWorld('legacy-box');
    try {
      commitWindow(A);
      applyPage(B, feedPage(A).entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      const proved = custodyOf(B, PROMPT_KEY);
      assert.equal(rawReceipt(B, PROMPT_KEY), 'box-1');

      // A peer-only change: the SAME document, a different receiving principal. It is a real metadata
      // change — one corrected event, one clock seq — never a silent no-write.
      const before = counts(B);
      // The clock row is keyed by stable key and re-stamped by THIS batch at the local origin, so the
      // deterministic evidence that the metadata change rode the ordinary clock path is its own
      // `updated_at_ms` — not a seq comparison across two different origins (this row arrived by
      // replication, so its stored seq is the SENDER's).
      const clockStamp = () => B.prepare('SELECT updated_at_ms FROM conversation_item_clock WHERE stable_key = ?').get(PROMPT_KEY);
      const peerEntry = () => sealPromptOrigin({ stable_key: PROMPT_KEY, authority_json: proved, custody_peer_instance_id: 'box-9' });
      const peerOnly = commitConversationBatchV2(B, {
        items: [replicaItem()],
        cursor: replicaCursor({ sourceId: 'js:session:peer-only' }),
        originBindings: new Map([[PROMPT_KEY, peerEntry()]]),
        nowMs: 1_700_000_000_100,
      });
      assert.equal(peerOnly.result, 'corrected', 'a receipt replacement is a correction, not a no-op');
      assert.equal(custodyOf(B, PROMPT_KEY), proved, 'the document is byte-identical');
      assert.equal(rawReceipt(B, PROMPT_KEY), 'box-9');
      assert.equal(counts(B).outbox, before.outbox + 1, 'exactly one outbox event');
      assert.equal(Number(clockStamp().updated_at_ms), 1_700_000_000_100, 'the same clock path stamps the change');

      // An identical replay of that exact entry writes nothing at all.
      const settled = counts(B);
      const replay = commitConversationBatchV2(B, {
        items: [replicaItem()],
        cursor: replicaCursor({ sourceId: 'js:session:peer-only' }),
        originBindings: new Map([[PROMPT_KEY, peerEntry()]]),
        nowMs: 1_700_000_000_101,
      });
      assert.equal(replay.result, 'noop');
      assert.deepEqual(counts(B), settled, 'an identical receipt replay is a true zero-write');

      // The local binder path (a genuine sealed entry with NO receipt) explicitly clears a stale peer.
      const localOnly = commitConversationBatchV2(B, {
        items: [replicaItem()],
        cursor: replicaCursor({ sourceId: 'js:session:local-only' }),
        originBindings: genuineBindings(genuineJournalRow(B, { originId: 'o-local-binder' })),
        nowMs: 1_700_000_000_102,
      });
      assert.equal(localOnly.result, 'corrected');
      assert.equal(rawReceipt(B, PROMPT_KEY), '', 'an explicit local proof without a peer clears the old peer');

      // An UNSEALED copy of an otherwise perfect entry is refused WHOLE: no column is written at all.
      const forged = JSON.parse(JSON.stringify(proved));
      const preForged = [custodyOf(B, PROMPT_KEY), rawReceipt(B, PROMPT_KEY)];
      const refused = commitConversationBatchV2(B, {
        items: [replicaItem()],
        cursor: replicaCursor({ sourceId: 'js:session:peer-only' }),
        originBindings: new Map([[PROMPT_KEY,
          { stable_key: PROMPT_KEY, authority_json: forged, custody_peer_instance_id: 'box-evil' }]]),
        nowMs: 1_700_000_000_103,
      });
      assert.equal(refused.result, 'noop');
      assert.deepEqual([custodyOf(B, PROMPT_KEY), rawReceipt(B, PROMPT_KEY)], preForged, 'nothing was written');
      assert.notEqual(rawReceipt(B, PROMPT_KEY), 'box-evil', 'a cloned entry never chooses the receipt');

      // One bad entry refuses the WHOLE map — the good entry in the same map is not applied either.
      const other = 'sk-replica-other';
      commitConversationBatchV2(B, {
        items: [replicaItem({ stableKey: other, turnId: 'turn-other', text: 'another prompt', positionKey: '0009' })],
        cursor: replicaCursor({ sourceId: 'js:session:other' }),
        nowMs: 1_700_000_000_104,
      });
      const beforeMixed = counts(B);
      const mixedCursor = () => B.prepare(`
        SELECT provider, source_fingerprint, byte_offset, source_size, parser_version, accepted_digest
          FROM conversation_ingest_cursor_v2 WHERE source_id = ?
      `).get('js:session:peer-only');
      const cursorBeforeMixed = mixedCursor();
      const mixed = commitConversationBatchV2(B, {
        items: [
          replicaItem(),
          replicaItem({ stableKey: other, turnId: 'turn-other', text: 'another prompt', positionKey: '0009' }),
        ],
        cursor: replicaCursor({ sourceId: 'js:session:peer-only' }),
        originBindings: new Map([
          [PROMPT_KEY, sealPromptOrigin({ stable_key: PROMPT_KEY, authority_json: proved, custody_peer_instance_id: 'box-1' })],
          [other, { stable_key: other, authority_json: proved, custody_peer_instance_id: 'box-1' }],
        ]),
        nowMs: 1_700_000_000_105,
      });
      // A refused map supplies NO authority, but it is not a licence to skip the cursor: this batch
      // carries a different item set, so its accepted digest legally advances the cursor row it names
      // (the pre-existing `cursor_only` answer) while the authority columns stay exactly as they were.
      assert.equal(mixed.result, 'cursor_only');
      assert.equal(mixed.cursorChanges, 1, 'exactly the ordinary cursor advance, nothing else');
      assert.deepEqual(counts(B), beforeMixed, 'no item, custody, outbox, clock or VV write');
      assert.deepEqual([custodyOf(B, PROMPT_KEY), rawReceipt(B, PROMPT_KEY)], preForged,
        'the convenient subset of a partly-forged map is never applied');
      assert.equal(custodyOf(B, other), '', 'the good half of the map is refused with the bad half');
      const cursorAfterMixed = mixedCursor();
      assert.deepEqual(
        [cursorAfterMixed.provider, cursorAfterMixed.source_fingerprint,
          Number(cursorAfterMixed.byte_offset), Number(cursorAfterMixed.source_size), Number(cursorAfterMixed.parser_version)],
        ['claude', SOURCE_FINGERPRINT, 0, 4096, 1],
        'the cursor row keeps this batch position, provider and fingerprint',
      );
      assert.notDeepEqual(cursorAfterMixed.accepted_digest, cursorBeforeMixed.accepted_digest,
        'the digest advanced to the batch actually accepted');
      assert.ok(cursorAfterMixed.accepted_digest && cursorAfterMixed.accepted_digest.length > 0);

      // A legacy same-text import (no custody at all) clears the stale proof AND its receipt in ONE write.
      commitConversationBatchV2(B, {
        items: [replicaItem()],
        cursor: replicaCursor({ sourceId: 'js:session:restore' }),
        originBindings: new Map([[PROMPT_KEY,
          sealPromptOrigin({ stable_key: PROMPT_KEY, authority_json: proved, custody_peer_instance_id: 'box-1' })]]),
        nowMs: 1_700_000_000_106,
      });
      assert.equal(rawReceipt(B, PROMPT_KEY), 'box-1');
      commitConversationBatchV2(legacy, { items: [replicaItem()], cursor: replicaCursor({ sourceId: 'js:session:legacy' }) });
      const legacyEntry = feedPage(legacy).entries.find((e) => e.stableKey === PROMPT_KEY);
      const beforeClear = counts(B);
      const versionBefore = B.prepare('SELECT content_version FROM conversation_text_items_v2 WHERE stable_key = ?').get(PROMPT_KEY);
      applyPage(B, [legacyEntry], { sourceInstanceId: 'box-1', context: null, originSchema: 0 });
      assert.equal(JSON.parse(custodyOf(B, PROMPT_KEY)).state, 'unknown');
      assert.equal(rawReceipt(B, PROMPT_KEY), '', 'the receipt is cleared ATOMICALLY with the proof');
      assert.equal(counts(B).outbox, beforeClear.outbox + 1, 'exactly one outbox event for the clearance');
      assert.equal(
        Number(B.prepare('SELECT content_version FROM conversation_text_items_v2 WHERE stable_key = ?').get(PROMPT_KEY).content_version),
        Number(versionBefore.content_version), 'a metadata change never invents a content revision');
    } finally { A.close(); B.close(); legacy.close(); }
  });

  test('replica receipt: a local journal that contradicts the snapshot refuses BOTH bases', () => {
    const A = replicaWorld('box-1');
    const D = replicaWorld('box-4');
    try {
      commitWindow(A);
      applyPage(D, feedPage(A).entries, { sourceInstanceId: 'box-1', context: pairedContext('box-1'), originSchema: 1 });
      assert.equal(scopeLookup(D).state, 'proved', 'the paired proof stands on its own first');
      // The local store now binds this immutable key to ANOTHER journal origin: the receipt must never be
      // used to shortcut past the contradiction.
      const contradiction = (originId, epoch) => recordPromptOrigin(D, {
        origin_id: originId, ctm_session_id: SESSION, provider_session_id: PROVIDER, process_generation: 1,
        actor: 'owner', source: 'owner_ui', text_sha256: sourceTextSha256(PROMPT_TEXT),
        source_cursor: encodeSourceFence({
          v: 1, unit: 'byte', source_id: SOURCE_ID, source_fingerprint: SOURCE_FINGERPRINT, position: PROMPT_START,
        }),
        coverage_epoch: epoch, matched_stable_key: PROMPT_KEY, created_at_ms: 12,
      });
      contradiction('o-contradiction', 'epoch-contradiction');
      assert.deepEqual([scopeLookup(D).state, scopeLookup(D).reason], ['unknown', 'origin_rebound']);
      contradiction('o-contradiction-2', 'epoch-contradiction-2');
      assert.deepEqual([scopeLookup(D).state, scopeLookup(D).reason], ['unknown', 'source_key_authority_conflict']);
    } finally { A.close(); D.close(); }
  });
}

module.exports = {
  SESSION,
  PROVIDER,
  SOURCE_ID,
  SOURCE_FINGERPRINT,
  PROMPT_TEXT,
  ANSWER_TEXT,
  PROMPT_KEY,
  ANSWER_KEY,
  replicaWorld,
  genuineJournalRow,
  genuineBindings,
  replicaItem,
  replicaCursor,
  commitWindow,
  feedPage,
  applyPage,
  pairedContext,
  pairedAuth,
  rawCustody,
  rawReceipt,
  scopeLookup,
  counts,
  exchange,
  registerConversationReplicaCustodyContracts,
};
