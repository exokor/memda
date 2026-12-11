'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const tempDb = require('../tests/helpers/temp-db');
// Drive the op directly so
// the yield signal can be raised before the call (a real worker is serial, so a concurrent urgent
// request races the op's own start). Same in-process harness shape as
// tests/recent-scan-orphan-rename.test.js.
const S = require('../workers/db-owner-worker/state');
const { _runOp } = require('../workers/db-owner-worker/parts/02-run-op');
const { getDbOwnerOpDeclaration } = require('../lib/db-owner-op-registry');
const { DB_OWNER_PAYLOAD_LIMITS, boundedPayloadArray } = require('../lib/db-owner-payload-limits');
const { createWorkSignal, shouldYieldToPending } = require('../lib/db-owner-work-signal');

test('conversation-v2-backed reconciliation can correct an inflated prompt count downward', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-count-truth-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  let worker;
  try {
    process.env.CTM_DATA_DIR = dir;
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    db.upsertSession('ctm-count', {
      agentSessionId: 'agent-count',
      provider: 'claude',
      userMsgCount: 9,
    });
    const rows = db.dbFor('conversation_text_items_v2');
    const insertItem = rows.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
      VALUES (?,?,?,?,?,X'01','claude',?)
    `);
    const insertPlacement = rows.prepare(`
      INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key)
      VALUES ('agent-count',?,?)
    `);
    insertItem.run('u1','agent-count','t1','user_prompt','one',1);
    insertItem.run('a1','agent-count','t1','assistant_final','answer',2);
    insertItem.run('u2','agent-count','t2','user_prompt','two',3);
    insertPlacement.run('u1','0001');
    insertPlacement.run('a1','0002');
    insertPlacement.run('u2','0003');

    worker = createDbOwnerWorkerClient({ dbPath: db.getDbPath(), requestTimeoutMs: 15_000 });
    const result = await worker.request('persistJsonlReconciliationBatch', {
      metadataUpdates: [{
        sessionId: 'agent-count',
        ctmSessionId: 'ctm-count',
        updateFileMetadata: false,
        reconcileCountFromRows: true,
      }],
    });

    assert.equal(result.countsReconciled, 1);
    const row = db.dbFor('agent_sessions').prepare(
      'SELECT user_msg_count FROM agent_sessions WHERE agent_session_id = ?',
    ).get('agent-count');
    assert.equal(row.user_msg_count, 2);
  } finally {
    try { if (worker) await worker.close({ timeoutMs: 2000 }); } catch {}
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------
// The jsonl-reconciliation
// op commits ONE transaction per session-id unit and yields to the urgent lane at a boundary instead of
// holding the core writer for the whole payload. The op is driven IN-PROCESS here so the yield signal
// can be raised BEFORE the call: a real worker is serial, so a concurrent urgent request would race the
// op's own start (same reason tests/recent-scan-orphan-rename.test.js drives _runOp directly).
test('persistJsonlReconciliationBatch commits per item, yields to urgent work, and redrives idempotently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-slice-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  let db;
  // Snapshot every S field the op path touches, so this file's other test (and any later file state)
  // is not left holding a closed handle or a raised signal.
  const savedS = {};
  for (const key of ['db', 'ready', 'getDbOwnerOpDeclaration', 'DB_OWNER_PAYLOAD_LIMITS', 'boundedPayloadArray', 'workSignal', 'shouldYieldToPending', 'DB_OWNER_OPS', 'activeSince']) {
    savedS[key] = S[key];
  }
  try {
    process.env.CTM_DATA_DIR = dir;
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule: db });

    // The op's own db surface + the real realm objects it resolves through S.
    S.db = db;
    S.ready = true;
    S.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;
    S.DB_OWNER_PAYLOAD_LIMITS = DB_OWNER_PAYLOAD_LIMITS;
    S.boundedPayloadArray = boundedPayloadArray;
    S.shouldYieldToPending = shouldYieldToPending;
    // The op reads its slice budget from S.DB_OWNER_OPS -- feed it the real registry declaration so
    // sliceMs (200) flows through the same path init/01.js wires in production.
    S.DB_OWNER_OPS = { persistJsonlReconciliationBatch: getDbOwnerOpDeclaration('persistJsonlReconciliationBatch') };

    const coreRows = () => db.dbFor('conversation_text_items_v2');
    const agentRows = () => db.dbFor('agent_sessions');

    // One session with an inflated stored count; one visible user_prompt row so the reconcile lands on 1.
    function seedSession(agentId, ctmId, inflatedCount) {
      db.upsertSession(ctmId, { agentSessionId: agentId, provider: 'claude', userMsgCount: inflatedCount });
      coreRows().prepare(`
        INSERT INTO conversation_text_items_v2
          (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
        VALUES (?,?,?,?,?,X'01','claude',?)
      `).run(`u-${agentId}`, agentId, 't1', 'user_prompt', 'one', 1);
      coreRows().prepare(
        'INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key) VALUES (?,?,?)',
      ).run(agentId, `u-${agentId}`, '0001');
    }
    function countOf(agentId) {
      return agentRows().prepare('SELECT user_msg_count AS n FROM agent_sessions WHERE agent_session_id = ?').get(agentId)?.n;
    }
    function reInflate(agentId, inflatedCount) {
      agentRows().prepare('UPDATE agent_sessions SET user_msg_count = ? WHERE agent_session_id = ?').run(inflatedCount, agentId);
    }
    // A metadata unit: no file-metadata write, just the (guarded) count reconcile -- one unit, one txn.
    function updateFor(agentId, ctmId) {
      return { sessionId: agentId, ctmSessionId: ctmId, updateFileMetadata: false, reconcileCountFromRows: true };
    }
    function raiseUrgent() {
      S.workSignal = createWorkSignal();
      S.workSignal.increment('urgent');
    }

    await t.test('an urgent request pending before the call makes the op apply exactly one unit and return the rest', async () => {
      const ids = [['wp4a-1', 'wp4a-ctm-1'], ['wp4a-2', 'wp4a-ctm-2'], ['wp4a-3', 'wp4a-ctm-3']];
      for (const [agentId, ctmId] of ids) seedSession(agentId, ctmId, 9);
      raiseUrgent();

      const result = await _runOp('persistJsonlReconciliationBatch', {
        metadataUpdates: ids.map(([agentId, ctmId]) => updateFor(agentId, ctmId)),
      });

      // HEAD applies the whole payload in one transaction and has no `done` field at all.
      assert.equal(result.done, false, 'a raised urgent lane must slice the batch');
      assert.equal(result.metadataUpdated, 1, 'exactly one metadata unit committed in this slice');
      assert.equal(result.countsReconciled, 1);
      assert.deepEqual(result.remaining.metadataUpdates.map((u) => u.sessionId), ['wp4a-2', 'wp4a-3'],
        'only the UNPROCESSED items come back');
      assert.deepEqual(result.remaining.upserts, []);
      assert.deepEqual(result.remaining.childIdentities, []);
      assert.deepEqual(result.remaining.orphanBakIds, []);
      assert.equal(countOf('wp4a-1'), 1, 'the first unit is committed');
      assert.equal(countOf('wp4a-2'), 9, 'no unit past the yield boundary is committed');
      assert.equal(countOf('wp4a-3'), 9);
      S.workSignal = null;
    });

    await t.test('redriving remaining to done equals the single unsliced call on the same input', async () => {
      const ids = [['wp4b-1', 'wp4b-ctm-1'], ['wp4b-2', 'wp4b-ctm-2'], ['wp4b-3', 'wp4b-ctm-3'], ['wp4b-4', 'wp4b-ctm-4']];
      for (const [agentId, ctmId] of ids) seedSession(agentId, ctmId, 9);

      // Reference: nothing pending -> the whole payload commits in one call (HEAD's shape).
      S.workSignal = null;
      const single = await _runOp('persistJsonlReconciliationBatch', {
        metadataUpdates: ids.map(([agentId, ctmId]) => updateFor(agentId, ctmId)),
      });
      assert.equal(single.done, true, 'no signal -> the batch completes');
      assert.equal(single.metadataUpdated, 4);
      const reference = ids.map(([agentId]) => countOf(agentId));
      assert.deepEqual(reference, [1, 1, 1, 1]);

      // Same input, urgent pending -> the caller's redrive loop drives it to the same state.
      for (const [agentId] of ids) reInflate(agentId, 9);
      raiseUrgent();
      let dispatches = 0;
      let applied = 0;
      let result = await _runOp('persistJsonlReconciliationBatch', {
        metadataUpdates: ids.map(([agentId, ctmId]) => updateFor(agentId, ctmId)),
      });
      dispatches += 1;
      applied += result.metadataUpdated;
      while (result.done === false) {
        result = await _runOp('persistJsonlReconciliationBatch', result.remaining);
        dispatches += 1;
        applied += result.metadataUpdated;
      }
      assert.equal(applied, 4, 'each item is applied exactly once across the redrive');
      assert.equal(dispatches, 4, 'one unit per slice while the urgent lane is non-empty');
      assert.deepEqual(ids.map(([agentId]) => countOf(agentId)), reference,
        'redriven final state must equal the single-call result');
      S.workSignal = null;
    });

    await t.test('replaying an already-applied slice is a no-op (idempotent, no cursor)', async () => {
      const ids = [['wp4c-1', 'wp4c-ctm-1'], ['wp4c-2', 'wp4c-ctm-2']];
      for (const [agentId, ctmId] of ids) seedSession(agentId, ctmId, 9);
      S.workSignal = null;
      const payload = { metadataUpdates: ids.map(([agentId, ctmId]) => updateFor(agentId, ctmId)) };

      // Reference state: one UNSLICED call on a fresh pair -- the exact state a correct op must reach.
      const refIds = [['wp4c-ref-1', 'wp4c-ref-ctm-1'], ['wp4c-ref-2', 'wp4c-ref-ctm-2']];
      for (const [agentId, ctmId] of refIds) seedSession(agentId, ctmId, 9);
      const reference = await _runOp('persistJsonlReconciliationBatch', {
        metadataUpdates: refIds.map(([agentId, ctmId]) => updateFor(agentId, ctmId)),
      });
      assert.equal(reference.done, true);
      const referenceState = refIds.map(([agentId]) => countOf(agentId));
      assert.deepEqual(referenceState, [1, 1]);

      const first = await _runOp('persistJsonlReconciliationBatch', payload);
      assert.equal(first.countsReconciled, 2, 'both units reconcile on the first pass');
      const snapshot = ids.map(([agentId]) => countOf(agentId));
      assert.deepEqual(snapshot, referenceState, 'a single call reaches the reference state');

      const replay = await _runOp('persistJsonlReconciliationBatch', payload);
      assert.equal(replay.done, true);
      assert.equal(replay.countsReconciled, 0, 'the guarded UPDATE changes nothing on replay');
      // A non-idempotent op (e.g. `user_msg_count = user_msg_count + 1`) would move this off the
      // reference; the state check is the property, not the count alone.
      assert.deepEqual(ids.map(([agentId]) => countOf(agentId)), referenceState,
        'replay leaves the state equal to the single-call reference');

      // A slice that was only PARTLY applied is equally replay-safe: raise urgent so the op yields
      // mid-flight, then re-send the WHOLE payload (what a crash between slices does) and confirm
      // convergence to the reference with zero extra changes.
      raiseUrgent();
      const partial = await _runOp('persistJsonlReconciliationBatch', payload);
      assert.equal(partial.done, false, 'urgent lane slices it mid-flight');
      assert.ok(partial.remaining.metadataUpdates.length > 0, 'a yield always carries a non-empty tail');
      S.workSignal = null;
      const replayedTail = await _runOp('persistJsonlReconciliationBatch', payload);
      assert.equal(replayedTail.done, true);
      assert.equal(replayedTail.countsReconciled, 0);
      assert.deepEqual(ids.map(([agentId]) => countOf(agentId)), referenceState,
        'replaying the whole payload converges to the single-call reference state');
    });

    // A yield inside one list must carry EVERY later list's items. The production
    // payload `{ upserts, childIdentities }` (lib/session-jobs.js flushUpserts) yields in `upserts`;
    // before the fix the op returned only the upsert tail and silently dropped the child identities,
    // which the caller then spliced out of its queue as if they had been written.
    await t.test('a yield inside one list carries every later list item (mixed upserts + child identities)', async () => {
      const upsertIds = [['wp4e-u1', 'wp4e-ctm-1'], ['wp4e-u2', 'wp4e-ctm-2'], ['wp4e-u3', 'wp4e-ctm-3']];
      const childIds = ['wp4e-c1', 'wp4e-c2'];
      raiseUrgent();

      const payload = {
        upserts: upsertIds.map(([agentId, ctmId], i) => ({
          id: ctmId, data: { agentSessionId: agentId, provider: 'claude', jsonlPath: `wp4e-upsert-${i + 1}` },
        })),
        childIdentities: childIds.map((id, i) => ({
          id, data: { provider: 'claude', jsonlPath: `wp4e-child-${i + 1}` },
        })),
      };

      const first = await _runOp('persistJsonlReconciliationBatch', payload);
      assert.equal(first.done, false, 'a raised urgent lane must slice the batch');
      assert.equal(first.upserted, 1, 'exactly one upsert committed in this slice');
      assert.equal(first.childIdentities, 0, 'no child identity committed before the yield');
      assert.deepEqual(first.remaining.upserts.map((u) => u.id), ['wp4e-ctm-2', 'wp4e-ctm-3'],
        'the unapplied upserts come back');
      assert.deepEqual(first.remaining.childIdentities.map((c) => c.id), childIds,
        'ALL child identities come back -- a yield in `upserts` must not drop the later list');

      // Redrive the returned tail to done and confirm every upsert AND child identity is in the DB.
      let result = first;
      let guard = 0;
      while (result.done === false && guard < 12) {
        result = await _runOp('persistJsonlReconciliationBatch', result.remaining);
        guard += 1;
      }
      assert.equal(result.done, true, 'the redrive reaches done');
      const written = (marker) => agentRows()
        .prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE jsonl_path = ?').get(marker).n;
      for (let i = 1; i <= 3; i += 1) assert.equal(written(`wp4e-upsert-${i}`), 1, `upsert ${i} written`);
      for (let i = 1; i <= 2; i += 1) assert.equal(written(`wp4e-child-${i}`), 1, `child identity ${i} written`);
      S.workSignal = null;
    });

    // The elapsed-slice path yields with NO lane signal at all -- the clock alone
    // must stop the op (a long op never holds the writer past its slice budget).
    await t.test('the elapsed sliceMs path yields with no urgent signal (injected clock)', async () => {
      const { applyReconciliationBatch } = require('../lib/jsonl-reconciliation-batch');
      const ids = [['wp4f-1', 'wp4f-ctm-1'], ['wp4f-2', 'wp4f-ctm-2'], ['wp4f-3', 'wp4f-ctm-3']];
      for (const [agentId, ctmId] of ids) seedSession(agentId, ctmId, 9);
      S.workSignal = null; // no urgent and no interactive work pending

      let clock = 0;
      const result = applyReconciliationBatch({
        handle: agentRows(),
        rowsHandle: coreRows(),
        payload: { metadataUpdates: ids.map(([agentId, ctmId]) => updateFor(agentId, ctmId)) },
        db,
        reapStubAgentRows: () => 0,
        shouldYield: () => false,
        sliceMs: 200,
        // startedAt = 0; every later read is 1000 ms past it, so the first unit exhausts the budget.
        now: () => { const t = clock; clock += 1000; return t; },
      });

      assert.equal(result.done, false, 'an elapsed slice budget must yield with no lane signal');
      assert.equal(result.metadataUpdated, 1, 'exactly one unit before the elapsed yield');
      assert.deepEqual(result.remaining.metadataUpdates.map((u) => u.sessionId), ['wp4f-2', 'wp4f-3'],
        'the unprocessed tail comes back');
    });

  } finally {
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    for (const [key, value] of Object.entries(savedS)) {
      if (value === undefined) delete S[key];
      else S[key] = value;
    }
    delete require.cache[require.resolve('../db')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A slow write-lock
// hold from this op must name WHICH unit kind held the core writer (metadata / upsert / child /
// orphan), so the 1.5-2.7 s unit is identified. The shared write-lock labels every transaction the
// same ('transaction') and derives `caller=` from the stack, so the dispatch goes through per-kind
// named functions (lib/jsonl-reconciliation-batch.js). This installs the REAL write-lock on a temp
// SQLite file and pins the caller hint for each of the four unit kinds. It needs no CTM db module and
// binds no port.
test('each reconciliation unit kind names itself in the write-lock caller hint', () => {
  const Database = require('better-sqlite3');
  const { installSqliteWriteLock, closeSqliteWriteLocksForTests } = require('@memda/shared/sqlite-write-lock');
  const { applyReconciliationBatch } = require('../lib/jsonl-reconciliation-batch');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recon-label-'));
  const dbPath = path.join(dir, 'core.db');
  const db = new Database(dbPath);
  const events = [];
  // The op's only db dependency is the upsert surface; the write-lock caller hint (captured on the
  // main thread because installSqliteWriteLock wires onEvent) is what this test pins.
  const dbStub = { upsertSession: () => {}, upsertAgentSessionIdentity: () => {} };
  const lastTxnCaller = () => [...events].reverse()
    .find((e) => e.label === 'transaction' && e.acquired !== false)?.callerHint || '';
  const call = (payload) => applyReconciliationBatch({
    handle: db, rowsHandle: db, payload, db: dbStub, reapStubAgentRows: () => 0,
  });
  try {
    db.exec(`
      CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT,
        file_size INTEGER DEFAULT 0, modified_at TEXT, updated_at TEXT, user_msg_count INTEGER DEFAULT 0);
      CREATE TABLE conversation_text_items_v2 (stable_key TEXT, session_id TEXT, kind TEXT);
      CREATE TABLE conversation_item_placement_v2 (session_id TEXT, stable_key TEXT, visible INTEGER DEFAULT 1, position_key TEXT);
    `);
    installSqliteWriteLock(db, dbPath, { onEvent: (ev) => events.push(ev) });

    events.length = 0;
    call({ metadataUpdates: [{ sessionId: 'm1', ctmSessionId: 'ctm-1', updateFileMetadata: false }] });
    assert.match(lastTxnCaller(), /reconMetadataUnit@jsonl-reconciliation-batch\.js/, 'metadata unit names itself');

    events.length = 0;
    call({ upserts: [{ id: 'u1', data: {} }] });
    assert.match(lastTxnCaller(), /reconUpsertUnit@jsonl-reconciliation-batch\.js/, 'upsert unit names itself');

    events.length = 0;
    call({ childIdentities: [{ id: 'c1', data: {} }] });
    assert.match(lastTxnCaller(), /reconChildUnit@jsonl-reconciliation-batch\.js/, 'child-identity unit names itself');

    events.length = 0;
    call({ orphanBakIds: ['ghost-1'] });
    assert.match(lastTxnCaller(), /reconOrphanUnit@jsonl-reconciliation-batch\.js/, 'orphan unit names itself');
  } finally {
    try { db.close(); } catch {}
    try { closeSqliteWriteLocksForTests(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
