'use strict';

// @test-inputs: ../lib/owner-evidence-rows.js ../lib/api/session-asks.js ../lib/api/programs.js ../lib/main-db-census.js ../lib/read-pool-client.js ../lib/read-pool-op-registry.js ../workers/read-pool-worker.js ../lib/program/transcript-recent.js ../lib/remote-relay-store.js ../lib/conversation-store-v2.js ../../shared/conversation-provenance.js ../lib/api/programs/ ../workers/read-pool-worker/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createReadPoolClient } = require('../lib/read-pool-client');

test('readSessionDiagnostics returns bounded parsed history from a readonly worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-diagnostics-read-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)',
  );
  insert.run('s-1', 'old', JSON.stringify({ value: 1 }), '2026-01-01T00:00:00Z');
  insert.run('s-1', 'new', JSON.stringify({ value: 2 }), '2026-01-02T00:00:00Z');
  insert.run('s-2', 'other', '{}', '2026-01-03T00:00:00Z');
  db.close();

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10_000 });
  try {
    await pool.start();
    const result = await pool.request('readSessionDiagnostics', {
      dbPath,
      sessionId: 's-1',
      limit: 1,
    });
    assert.deepEqual(result.diagnostics, [{
      id: 2,
      session_id: 's-1',
      event: 'new',
      created_at: '2026-01-02T00:00:00Z',
      value: 2,
    }]);
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readResumeReadyHistory returns recent rows for one agent without a main-thread read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-ready-history-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      event TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)',
  );
  insert.run('s-1', 'resume-ready', JSON.stringify({ agentType: 'codex', durationMs: 11_500, fileSize: 3_800_000_000 }), '2099-01-01T00:00:00Z');
  insert.run('s-2', 'resume-ready', JSON.stringify({ agentType: 'claude', durationMs: 80_000, fileSize: 3_800_000_000 }), '2099-01-01T00:00:01Z');
  insert.run('s-3', 'resume-attempt', JSON.stringify({ agentType: 'codex', durationMs: 99_000, fileSize: 3_800_000_000 }), '2099-01-01T00:00:02Z');
  insert.run('s-4', 'resume-ready', JSON.stringify({ agentType: 'codex', durationMs: 9_000, fileSize: 1_500_000_000 }), '2099-01-01T00:00:03Z');
  insert.run('s-bad', 'resume-ready', '{', '2099-01-01T00:00:04Z');
  for (let index = 0; index < 260; index += 1) {
    insert.run(
      `claude-${index}`,
      'resume-ready',
      JSON.stringify({ agentType: 'claude', durationMs: 70_000, fileSize: 2_000_000_000 }),
      `2099-01-02T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}Z`,
    );
  }
  db.close();

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10_000 });
  try {
    await pool.start();
    const result = await pool.request('readResumeReadyHistory', {
      dbPath,
      agentType: 'codex',
      limit: 50,
      since: '2026-01-01T00:00:00Z',
    });
    assert.deepEqual(result.history, [
      { agentType: 'codex', durationMs: 9_000, fileSize: 1_500_000_000, at: '2099-01-01T00:00:03Z' },
      { agentType: 'codex', durationMs: 11_500, fileSize: 3_800_000_000, at: '2099-01-01T00:00:00Z' },
    ]);
  } finally {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Folded from the owner-evidence read-pool test by the fleet-sync merge into the main branch:
// both sides sat at the tests-integration file-count ceiling (819), so the merge folds instead of raising it.
require('node:test').describe('owner-evidence-read-pool', () => {
  // The owner-words evidence read must not touch the main DB handle inside a request.
  //
  // The failure this covers: every HTTP request runs inside
  // `main-db-census.runInRequestZone`, and on a primary the guard THROWS
  // (`CTM_MAIN_DB_REQUEST_FORBIDDEN`) on any main-handle read. `productionOwnerEvidence` read the
  // transcript (throw SWALLOWED by its own catch) and the ledger (deliberately NOT caught) on that
  // handle, so `memda_landing_owner_merge` answered 503 `evidence_unavailable` on every primary even
  // though the owner's typed words were in the DB.
  //
  // Tier: unit. A real cloned task-manager.db (tests/helpers/temp-db.js) and a REAL read-pool client
  // (lib/read-pool-client.js) — no port is opened and no CTM server is spawned. The request zone is the
  // production one (lib/main-db-census.js), armed in throw mode by this process's default
  // (`DEV_CTM_PORT` unset, so REQUEST_MODE === 'throw').
  //
  // The pool path is asserted end to end (the op is declared in lib/read-pool-op-registry.js); the
  // The red-first test reproduces the pre-fix refusal on the same handles.

  const assert = require('node:assert/strict');
  const test = require('node:test');

  const { withClonedDb } = require('../tests/helpers/temp-db');
  const dbModule = require('../db');
  const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
  const { ensureRemoteRelaySchema, upsertRemoteSubmission } = require('../lib/remote-relay-store');
  const { collectOwnerEvidence, emptyOwnerEvidence } = require('../lib/owner-evidence-rows');
  const { createReadPoolClient, requestOnActiveReadPool } = require('../lib/read-pool-client');
  const census = require('../lib/main-db-census');
  const sessionAsksApi = require('../lib/api/session-asks');
  const programsApi = require('../lib/api/programs');

  const EM = 'sess-em-owner-evidence';
  const HUMAN_TEXT = 'merge it, owner';
  const OWNER_QUOTE = 'merge it';
  const SINCE_ISO = new Date(Date.now() - 7_200_000).toISOString();

  function seedTranscriptRow(db, { stableKey, kind, text, provenance, positionKey, atMs }) {
    db.prepare(`INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
         source_event_digest, provider_message_digest, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', ?)`)
      .run(stableKey, EM, 'turn_1', kind, text, Buffer.alloc(32), provenance, 'claude', atMs);
    db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)')
      .run(EM, stableKey, positionKey);
  }

  /** Seed one human row + one CTM-typed ledger row into the cloned DB; returns the writable handle. */
  function seedEvidence(db) {
    ensureConversationStoreV2(db);
    ensureRemoteRelaySchema(db);
    const nowMs = Date.now();
    seedTranscriptRow(db, {
      stableKey: 'sk_human', kind: 'user_prompt', text: HUMAN_TEXT, provenance: 'human', positionKey: '0001', atMs: nowMs - 1000,
    });
    // A v2 row with NO provenance stamp still classifies (the `classifyUserProvenance` fallback).
    db.prepare(`INSERT INTO conversation_text_items_v2
        (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
         source_event_digest, provider_message_digest, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, '', 'claude', NULL, '', '', ?)`)
      .run('sk_unstamped', EM, 'turn_1', 'context_note', 'stampless note', Buffer.alloc(32), nowMs - 500);
    db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)')
      .run(EM, 'sk_unstamped', '0002');
    upsertRemoteSubmission(db, {
      messageId: 'msg_1', sessionId: EM, messageType: 'session.send_message', text: OWNER_QUOTE, status: 'accepted_by_terminal',
    }, nowMs - 500);
    return db;
  }

  test('collectOwnerEvidence maps v2 user rows + the ledger through one handle (provenance fallback included)', async () => {
    await withClonedDb(async () => {
      const db = seedEvidence(dbModule.getDb());
      const evidence = collectOwnerEvidence(
        { transcriptDb: db, ledgerDb: db, programDb: db },
        { sessionId: EM, sinceMs: 0 },
      );
      assert.deepEqual(evidence.transcriptRows.map((row) => row.row_ref), ['sk_unstamped', 'sk_human']);
      assert.deepEqual(evidence.transcriptRows.map((row) => row.provenance), ['human', 'human'],
        'a row with no stored provenance is classified, never counted as agent text');
      assert.equal(evidence.transcriptRows[1].text, HUMAN_TEXT);
      assert.equal(evidence.transcriptRows[1].row_ref, 'sk_human');
      assert.equal(evidence.programmaticSubmissions.length, 1);
      assert.equal(evidence.programmaticSubmissions[0].text, OWNER_QUOTE);
      assert.equal(evidence.programmaticSubmissions[0].preview, OWNER_QUOTE);
      assert.deepEqual(evidence.readyTargets, [], 'no programId → no READY targets');
    });
  });

  test('collectOwnerEvidence: a missing ledger TABLE is [], any other ledger fault propagates (fail closed)', async () => {
    await withClonedDb(async () => {
      const db = dbModule.getDb();
      ensureConversationStoreV2(db);
      // No ensureRemoteRelaySchema(): ctm_remote_submissions does not exist yet → the reader's own
      // "no such table → []" is an honest empty list.
      const missing = collectOwnerEvidence({ transcriptDb: db, ledgerDb: db, programDb: null }, { sessionId: EM, sinceMs: 0 });
      assert.deepEqual(missing.programmaticSubmissions, []);
      // Any OTHER fault is the anti-forgery gate failing: it must not be swallowed into "no submission".
      const hostile = {
        prepare() { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); },
      };
      assert.throws(() => collectOwnerEvidence({ transcriptDb: null, ledgerDb: hostile, programDb: null }, { sessionId: EM, sinceMs: 0 }),
        /database is locked/);
      // …and an unreadable TRANSCRIPT is empty evidence, never a throw.
      const transcriptHostile = {
        prepare() { throw Object.assign(new Error('no such table: conversation_text_items_v2'), { code: 'SQLITE_ERROR' }); },
      };
      assert.deepEqual(
        collectOwnerEvidence({ transcriptDb: transcriptHostile, ledgerDb: null, programDb: null }, { sessionId: EM, sinceMs: 0 }),
        emptyOwnerEvidence(),
      );
      assert.deepEqual(collectOwnerEvidence({}, { sessionId: '' }), emptyOwnerEvidence(), 'no session id → no evidence');
    });
  });

  test('productionOwnerEvidence reads IN PROCESS when the pool was never started (the unit/standalone path)', async () => {
    await withClonedDb(async () => {
      seedEvidence(dbModule.getDb());
      // The positive control for the fallback: no read pool is active in this process yet.
      await assert.rejects(requestOnActiveReadPool('ping', {}), (error) => error.code === 'CTM_READ_POOL_INACTIVE');
      const evidence = await sessionAsksApi.productionOwnerEvidence({ dbModule }, EM, SINCE_ISO);
      assert.deepEqual(evidence.transcriptRows.map((row) => row.row_ref), ['sk_unstamped', 'sk_human']);
      assert.equal(evidence.programmaticSubmissions.length, 1);
      assert.deepEqual(evidence.transcriptRows[1].row_ref, 'sk_human', 'the owner\'s own v2 row is the evidence');
      assert.equal(await sessionAsksApi.productionOwnerEvidence({ dbModule }, '', '').then((e) => e.transcriptRows.length), 0);
      assert.equal(await sessionAsksApi.productionOwnerEvidence({}, EM, '').then((e) => e.transcriptRows.length), 0);
    });
  });

  test('a rejecting pool read PROPAGATES (the caller answers evidence_unavailable with that cause)', async () => {
    await withClonedDb(async () => {
      seedEvidence(dbModule.getDb());
      const rejection = Object.assign(new Error('read-pool request timed out'), { code: 'CTM_READ_POOL_TIMEOUT' });
      await assert.rejects(
        sessionAsksApi.productionOwnerEvidence(
          { dbModule, offthreadRead: async () => { throw rejection; } },
          EM, SINCE_ISO,
        ),
        (error) => error.code === 'CTM_READ_POOL_TIMEOUT',
        'an unread evidence source is never an approval: the fault reaches the caller',
      );
    });
  });

  test('red-first: the pre-fix read body inside a throw-mode request zone is refused by the guard — that refusal IS the 503', async () => {
    await withClonedDb(async () => {
      seedEvidence(dbModule.getDb());
      const before = census.getRequestGuard({ reset: true });
      assert.equal(before.mode, 'throw', `the request guard must be in throw mode for this test (mode=${before.mode})`);
      // The pre-fix body, verbatim: the same handles productionOwnerEvidence used to read through, run
      // inside the zone every HTTP request runs in. The transcript read swallows the throw; the LEDGER
      // read is deliberately not caught, so the guard's error escapes to the route → 503.
      const refused = await census.runInRequestZone(
        { method: 'POST', pathname: '/api/landing/owner-merge' },
        () => {
          try {
            return { ok: true, evidence: collectOwnerEvidence({
              transcriptDb: dbModule.dbFor('conversation_text_items_v2'),
              ledgerDb: dbModule.dbFor('ctm_remote_submissions'),
              programDb: dbModule.getDb(),
            }, { sessionId: EM, sinceMs: 0 }) };
          } catch (error) { return { ok: false, code: error && error.code, message: error && error.message }; }
        },
      );
      assert.equal(refused.ok, false, 'the main handle is refused inside the request zone (this is the bug)');
      assert.equal(refused.code, 'CTM_MAIN_DB_REQUEST_FORBIDDEN');
      assert.match(String(refused.message), /forbidden in request zone/);
      const guard = census.getRequestGuard();
      assert.ok(guard.throws >= 1, 'the guard counted the refusal');
      assert.ok(guard.recent.some((entry) => entry.pathname === '/api/landing/owner-merge'));
      census.getRequestGuard({ reset: true });
    });
  });

  test('productionOwnerEvidence inside a throw-mode request zone returns rows, with no main-handle read', async () => {
    await withClonedDb(async () => {
      seedEvidence(dbModule.getDb());
      const pool = createReadPoolClient({ size: 1 });
      await pool.start();
      try {
        assert.equal(typeof dbModule.getDbPath(), 'string');
        const before = census.getRequestGuard({ reset: true });
        assert.equal(before.mode, 'throw', `the request guard must be in throw mode for this test (mode=${before.mode})`);
        const evidence = await census.runInRequestZone(
          { method: 'POST', pathname: '/api/landing/owner-merge' },
          () => sessionAsksApi.productionOwnerEvidence({ dbModule }, EM, SINCE_ISO),
        );
        // The read really happened, off the main handle: the seeded owner row and the CTM-typed row.
        assert.deepEqual(evidence.transcriptRows.map((row) => row.row_ref), ['sk_unstamped', 'sk_human']);
        assert.equal(evidence.programmaticSubmissions.length, 1);
        const guard = census.getRequestGuard();
        assert.equal(guard.throws, 0, `no main-DB read may happen in the request zone: ${JSON.stringify(guard.recent)}`);
        assert.deepEqual(guard.recent.filter((entry) => entry.pathname === '/api/landing/owner-merge'), []);
      } finally {
        await pool.close();
        census.getRequestGuard({ reset: true });
      }
    });
  });
});
