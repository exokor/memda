'use strict';

// Paginated single-hop from rows (workers/read-pool-worker.js buildSessionMessagesPageResponseFromRows).
// The original design spec is not reproduced here.
//
// Conversation-view: v23 dropped session_message_rows and db.js refuses its DDL.
// This file originally golden-compared the single-hop op against a "legacy two-hop" composition
// (getSessionMessagesArray -> buildSessionMessagesPaginatedResponse) and an integer-offset
// row-cursor replay contract, both keyed to session_message_rows -- a premise now moot, not
// merely broken: lib/session-messages-page.js's reads only ever hit conversation_text_items_v2
// (see _useV2History), so there is no legacy path left to be byte-identical to, and no
// offset-based row page left to replay a cursor against (v2 pages by turn-id/position_key
// cursor, not row offset). Those 18 tests, and the fixture/helpers that only fed them
// (legacyTwoHopBytes, singleHopBytes, _carriesCodex, the SKEW_SID/CODEX_SID/EXCL_SID rows, the
// V2_SID legacy sidecar row), were DELETED outright rather than test.todo()'d. The 6 tests below
// (stale-cursor/epoch short-circuits that never read real row content, plus the v2-source test)
// are unaffected and still pass; see the sibling retirement in
// tests-integration/session-messages-page.test.js.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');

let tmpDir = '';
let dbPath = '';
let pool = null;
const SID = 'sess-rows';
const V2_SID = 'sess-v2-source';
// v2-only fixtures for the two applyExclusions branches
// (lib/session-messages-projection.js ~75-108) on the v3 single-hop path -- see v3PageBytes.
const CODEX_V2_SID = 'sess-v2-codex';
const EXCL_V2_SID = 'sess-v2-excl';

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-page-rows-'));
  dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ctm_session_id TEXT NOT NULL,
    message_index INTEGER NOT NULL,
    order_key TEXT NOT NULL DEFAULT '',
    message_uuid TEXT NOT NULL DEFAULT '',
    role TEXT, text TEXT, timestamp TEXT, meta TEXT,
    source_path TEXT DEFAULT '', byte_start INTEGER DEFAULT 0, byte_end INTEGER DEFAULT 0,
    UNIQUE(ctm_session_id, message_index)
  );
  CREATE TABLE conversation_projection_state (
    ctm_session_id TEXT PRIMARY KEY,
    projection_epoch INTEGER NOT NULL DEFAULT 0,
    ordering_epoch INTEGER NOT NULL DEFAULT 0
  );`);
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  const ins = db.prepare('INSERT INTO session_message_rows (ctm_session_id, message_index, role, text, timestamp, meta) VALUES (?,?,?,?,?,?)');
  // Large enough to cross several framed-transfer frames on the legacy array hop.
  let idx = 0;
  for (let turn = 0; turn < 150; turn++) {
    const hh = String(Math.floor(turn / 60)).padStart(2, '0');
    const mm = String(turn % 60).padStart(2, '0');
    ins.run(SID, idx++, 'user', `question ${turn}: ${'q'.repeat(512)}`, `2026-01-01T${hh}:${mm}:00Z`, null);
    ins.run(SID, idx++, 'assistant', `answer ${turn}: ${'a'.repeat(2048)}`, `2026-01-01T${hh}:${mm}:01Z`, null);
  }
  db.prepare(`INSERT INTO conversation_projection_state
    (ctm_session_id, projection_epoch, ordering_epoch) VALUES (?, 3, 0)`).run(SID);
  ins.run(V2_SID, 0, 'user', 'v2 prompt', '2026-05-01T00:00:00Z', null);
  ins.run(V2_SID, 1, 'assistant', 'v2 final', '2026-05-01T00:00:01Z', null);
  db.prepare(`INSERT INTO conversation_projection_state
    (ctm_session_id, projection_epoch, ordering_epoch) VALUES (?, 7, 0)`).run(V2_SID);
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: 'v2-prompt', sessionId: V2_SID, turnId: 'turn-v2',
        kind: 'user_prompt', provenance: 'human', text: 'v2 prompt', provider: 'memda', model: 'fixture',
        createdAtMs: Date.parse('2026-05-01T00:00:00Z'), positionKey: 'pos-000001',
      },
      {
        stableKey: 'v2-final', sessionId: V2_SID, turnId: 'turn-v2',
        kind: 'assistant_final', text: 'v2 final', provider: 'memda', model: 'fixture',
        createdAtMs: Date.parse('2026-05-01T00:00:01Z'), positionKey: 'pos-000002',
      },
    ],
    cursor: {
      sourceId: `memda:${V2_SID}`, provider: 'memda', sourceFingerprint: 'v2-source',
      byteOffset: 10, sourceSize: 10, parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: V2_SID,
    nowMs: Date.parse('2026-05-01T00:00:02Z'),
  });
  db.prepare(`INSERT INTO conversation_session_cutover_v2 (
    session_id,source_id,state,import_generation,
    verified_source_fingerprint,verified_source_size,verified_parser_version,
    verified_visible_count,verified_visible_digest,updated_at_ms,activated_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    V2_SID, `memda:${V2_SID}`, 'active', 1,
    'v2-source', 10, 2, 2, 'proof', Date.now(), Date.now(),
  );
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: 'codex-real', sessionId: CODEX_V2_SID, turnId: 'turn-codex',
        kind: 'user_prompt', provenance: 'human', text: 'real question', provider: 'codex', model: 'fixture',
        createdAtMs: Date.parse('2026-06-01T00:00:00Z'), positionKey: 'pos-000001',
      },
      {
        stableKey: 'codex-synthetic', sessionId: CODEX_V2_SID, turnId: 'turn-codex',
        kind: 'user_prompt', provenance: 'human',
        text: '<environment_context>synthetic</environment_context>', provider: 'codex', model: 'fixture',
        createdAtMs: Date.parse('2026-06-01T00:00:01Z'), positionKey: 'pos-000002',
      },
      {
        stableKey: 'codex-answer', sessionId: CODEX_V2_SID, turnId: 'turn-codex',
        kind: 'assistant_final', text: 'codex answer', provider: 'codex', model: 'fixture',
        createdAtMs: Date.parse('2026-06-01T00:00:02Z'), positionKey: 'pos-000003',
      },
    ],
    cursor: {
      sourceId: `codex:${CODEX_V2_SID}`, provider: 'codex', sourceFingerprint: 'codex-v2-source',
      byteOffset: 10, sourceSize: 10, parserVersion: 2,
    },
    nowMs: Date.parse('2026-06-01T00:00:03Z'),
  });
  commitConversationBatchV2(db, {
    items: [
      { stableKey: 'excl-a-user', sessionId: EXCL_V2_SID, turnId: 'turn-a', kind: 'user_prompt',
        provenance: 'human', text: 'keep A', provider: 'claude', model: 'fixture',
        createdAtMs: Date.parse('2026-04-01T00:00:00Z'), positionKey: 'pos-000001' },
      { stableKey: 'excl-a-reply', sessionId: EXCL_V2_SID, turnId: 'turn-a', kind: 'assistant_final',
        text: 'reply A', provider: 'claude', model: 'fixture',
        createdAtMs: Date.parse('2026-04-01T00:00:01Z'), positionKey: 'pos-000002' },
      { stableKey: 'excl-b-user', sessionId: EXCL_V2_SID, turnId: 'turn-b', kind: 'user_prompt',
        provenance: 'human', text: 'SECRET', provider: 'claude', model: 'fixture',
        createdAtMs: Date.parse('2026-04-01T00:00:02Z'), positionKey: 'pos-000003' },
      { stableKey: 'excl-b-reply', sessionId: EXCL_V2_SID, turnId: 'turn-b', kind: 'assistant_final',
        text: 'reply B', provider: 'claude', model: 'fixture',
        createdAtMs: Date.parse('2026-04-01T00:00:03Z'), positionKey: 'pos-000004' },
    ],
    cursor: {
      sourceId: `claude:${EXCL_V2_SID}`, provider: 'claude', sourceFingerprint: 'excl-v2-source',
      byteOffset: 10, sourceSize: 10, parserVersion: 2,
    },
    nowMs: Date.parse('2026-04-01T00:00:04Z'),
  });
  db.close();
  pool = createReadPoolClient({ size: 2, requestTimeoutMs: 15000 });
  await pool.start();
});

after(async () => {
  if (pool) await pool.close();
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
});

async function boundedRowPageBytes(sessionId, {
  offset = 0, limit = 200, mode = 'messages', cursorContext = null, exactRange = false,
  protocolTestDropField = '', responseTargetBytes = 0,
  preferRichProjection = false, expectedRowCount,
} = {}) {
  return pool.request('buildSessionMessagesPageResponseFromRows', {
    dbPath, rowSourceId: sessionId, streamEvents: [], skipStreamTail: false,
    exclusionRows: [], filterCodexSyntheticBase: false, imageManifests: null,
    extra: {}, publicIdentity: cursorContext?.identity || null,
    cursorContext, offset, limit, mode, exactRange, compactConversation: false,
    protocolTestDropField, responseTargetBytes, preferRichProjection, expectedRowCount,
  });
}

// the v3 (contractVersion:3) single-hop worker page -- conversation-page-v3.js
// buildConversationPageV3, called via this same 'buildSessionMessagesPageResponseFromRows' op --
// is the one lib/session-messages-projection.js's applyExclusions (~75-108, via _projectRows)
// actually runs for a v2 session. The deleted golden tests were the only fixtures exercising
// codex-synthetic filtering and exclusion-row application, and both were on the legacy two-hop/
// contractVersion:2 path, not this one. `npm run test:changed` grep found no other coverage of
// either on the v3/v2 path (buildConversationPageV3, _projectRows, or applyExclusions called with
// a v2 fixture), so both are ported below as ONE test each, on a v2 fixture, using this same op.
async function v3PageBytes(sessionId, { exclusionRows = [], filterCodexSynthetic = false, limit = 50 } = {}) {
  return pool.request('buildSessionMessagesPageResponseFromRows', {
    dbPath, sessionId, rowSourceId: sessionId, streamEvents: [], skipStreamTail: false,
    exclusionRows, filterCodexSyntheticBase: filterCodexSynthetic, imageManifests: null,
    extra: {}, publicIdentity: null, offset: 0, limit, mode: 'messages',
    contractVersion: 3, compactConversation: false,
  });
}

test('out-of-range turn coordinates return a typed stale sentinel', async () => {
  const result = await boundedRowPageBytes(SID, {
    offset: 999, limit: 10, mode: 'turns', exactRange: true,
    cursorContext: {
      sessionId: 'request-session', canonicalSessionId: SID,
      identity: `${SID}:projection-3`, generation: 3,
    },
  });
  assert.deepEqual(result, { empty: true, staleCursor: true });
});

test('partially out-of-range exact message and turn coordinates are stale', async () => {
  const cursorContext = {
    sessionId: 'request-session', canonicalSessionId: SID,
    identity: `${SID}:projection-3`, generation: 3,
  };
  assert.deepEqual(await boundedRowPageBytes(SID, {
    offset: 299, limit: 2, mode: 'messages', exactRange: true, cursorContext,
  }), { empty: true, staleCursor: true });
  assert.deepEqual(await boundedRowPageBytes(SID, {
    offset: 149, limit: 2, mode: 'turns', exactRange: true, cursorContext,
  }), { empty: true, staleCursor: true });
});

test('worker rejects a page when the projection epoch advanced after route preflight', async () => {
  const result = await boundedRowPageBytes(SID, {
    offset: 20,
    limit: 10,
    mode: 'messages',
    exactRange: true,
    cursorContext: {
      sessionId: 'request-session',
      canonicalSessionId: SID,
      identity: `${SID}:projection-2`,
      generation: 2,
    },
  });
  assert.deepEqual(result, { empty: true, staleCursor: true, staleField: 'generation' });
});

test('v2 page is not rejected by an unrelated structured-row projection epoch', async () => {
  const result = await boundedRowPageBytes(V2_SID, {
    offset: 0,
    limit: 20,
    mode: 'messages',
    preferRichProjection: true,
    expectedRowCount: 2,
    cursorContext: {
      sessionId: V2_SID,
      canonicalSessionId: V2_SID,
      identity: `${V2_SID}:projection-1`,
      generation: 1,
    },
  });
  assert.ok(result.__resultBuffer, 'the v2 source must not be fenced by session_message_rows epoch');
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  assert.deepEqual(body.messages.map((message) => message.text), ['v2 prompt', 'v2 final']);
});

test('source guard: canonical pages use one row hop and never revive the legacy cache ladder', () => {
  // apiSessionMessages moved to lib/api/session-messages.js; read server.js plus that
  // module (deps prefix stripped) and bound the slice at the module's next declaration.
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
    + require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'session-messages.js')))
      .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
  const start = source.indexOf('async function apiSessionMessages(');
  const end = source.indexOf('\nasync function _computePromptMessagesFromFreshestSource', start);
  assert.ok(start >= 0 && end > start, 'session messages route is discoverable');
  const handler = source.slice(start, end);
  assert.match(handler, /_buildSessionMessagesPageResponseFromRowsOffThread/);
  assert.match(handler, /pendingConversationEnvelope/);
  assert.match(handler, /row_import_pending/);
  assert.doesNotMatch(handler, /sendMessages|staleCacheDetails|transcriptRefresh|parseSessionFiles/);
  assert.doesNotMatch(handler, /tailMessages/);
  assert.match(handler, /streamEvents:\s*\[\]/,
    'authoritative serving passes an explicitly empty live tail');
});

// (ported from the deleted "codex-provider rows" golden test): proves
// applyExclusions' codex-synthetic branch runs on the v3 single-hop path for a v2 fixture.
test('v3 single-hop: codex-synthetic user text is filtered when filterCodexSynthetic is set', async () => {
  const result = await v3PageBytes(CODEX_V2_SID, { filterCodexSynthetic: true });
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  const texts = body.records.map((record) => record.text);
  assert.ok(texts.includes('real question'), 'a genuine human prompt survives');
  assert.ok(texts.includes('codex answer'), 'the assistant reply survives');
  assert.ok(!texts.some((text) => /environment_context/.test(String(text || ''))),
    'the codex synthetic user-context row is filtered out');
});

// (ported from the deleted "exclusion rows pass through
// identically" test): proves applyExclusions' exclusionRows branch runs on the v3 single-hop
// path for a v2 fixture.
test('v3 single-hop: exclusionRows removes the matching row and nothing else', async () => {
  const crypto = require('node:crypto');
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const hash = crypto.createHash('sha256').update(norm('SECRET')).digest('hex');
  const exclusionRows = [{ role: 'user', text_hash: hash, timestamp: '' }];
  const result = await v3PageBytes(EXCL_V2_SID, { exclusionRows });
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  const texts = body.records.map((record) => record.text);
  assert.ok(!texts.includes('SECRET'), 'the excluded message is gone');
  assert.deepEqual(texts.sort(), ['keep A', 'reply A', 'reply B'].sort(),
    'every non-excluded message still survives');
});
