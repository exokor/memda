'use strict';

// Proves ensureSchema()'s
// invariant-recovery rewind is rerunSafe-aware — a forced re-run (triggered by a
// missing SCHEMA_INVARIANTS column despite an advanced user_version, e.g. a
// Dropbox-sync desync) must NOT re-execute migrations 13/23/52 (destructive/
// non-idempotent on real data), even though it DOES re-execute every other
// pending migration in the forced range to restore the missing invariant.
//
// Fixture: a chat_messages edit-resend branch topology (parent_uuid fan-out —
// same shape as tests/chat-message-parent-uuid.test.js) and a conversation_events
// row carrying real payload_json content. Migration 23 (backfillChatMessageParents
// with overwrite:true) would re-chain EVERY chat_messages row in display order,
// destroying a genuine (non-linear) branch topology — that is exactly the
// "corrective re-derive" documented at brain.js's migration 23. This is the
// scenario rerunSafe:false exists to prevent.
//
// Never touches ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let brain;
let dataDirForBackups;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  dataDirForBackups = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-rerun-safety-datadir-'));
  process.env.MEMDA_DATA_DIR = dataDirForBackups;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(dataDirForBackups, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// (lint/test-hygiene.config.json): the file keeps exactly ONE initDb() call
// site, and it sits at module scope rather than inside a test()/it()/beforeEach()
// callback -- the same helper shape tests-integration/local-remote-state.test.js
// uses. Both callers go through it: buildFixture() below and the forced-re-run
// reopen in the forced-re-run case.
function initBrain(dbPath) {
  brain.initDb(dbPath);
}

function buildFixture(dbPath) {
  initBrain(dbPath);
  // Edit-resend branch topology: m1 root, m2 parents m1, m3 parents m2, then an
  // edit-resend of m3 (m4) that is a SIBLING of m3 under m2 — a genuine fan-out,
  // not the linear chain migration 23's re-derive would impose.
  brain.insertChatMessage({ id: 'm1', role: 'user', content: 'one', session_id: 's', channel: 'memda' });
  brain.insertChatMessage({ id: 'm2', role: 'assistant', content: 'ans one', session_id: 's', channel: 'memda' });
  brain.insertChatMessage({ id: 'm3', role: 'user', content: 'two', session_id: 's', channel: 'memda' });
  brain.insertChatMessage({ id: 'm4', role: 'user', content: 'two (edited)', session_id: 's', channel: 'memda', parent_uuid: 'm2' });

  const db = brain.getDb();
  db.prepare(`INSERT INTO conversation_sessions (id, title) VALUES ('cs1', 'fixture session')`).run();
  const payload = JSON.stringify({ generation: 3, reason: 'edit', turn_seq: 7 });
  db.prepare(`
    INSERT INTO conversation_events (id, session_id, session_seq, event_type, payload_json)
    VALUES ('ce1', 'cs1', 1, 'edit', ?)
  `).run(payload);
  return payload;
}

function branchTopologySnapshot() {
  return Object.fromEntries(
    brain.listChatMessages({ session_id: 's', channel: 'memda' }).map((r) => [r.id, r.parent_uuid])
  );
}

test('forced invariant-recovery re-run skips 13/23/52, preserves branch topology and payload_json', () => {
  const dir = tmpDir('memda-rerun-safety-');
  const dbPath = path.join(dir, 'brain.db');
  const originalConsoleWarn = console.warn;
  const warnCalls = [];
  try {
    const payload = buildFixture(dbPath);
    const before = branchTopologySnapshot();
    assert.deepEqual(before, { m1: null, m2: 'm1', m3: 'm2', m4: 'm2' }, 'fixture topology sanity check');

    brain.closeDb(true);

    // Simulate a Dropbox-sync-style desync: user_version still says the migration
    // ran, but the column it added is gone. This forces ensureSchema to rewind to
    // forceFromVersion=1, so the forced range (1..SCHEMA_VERSION) still includes
    // 13, 23, 52 and 58.
    //
    // migration 97 drops `tasks`, and migration 1's
    // task-ledger ALTER/CREATE-INDEX statements are now `_hasTable`-guarded (the
    // same shape migrations 89/91 use), so replaying the ladder from v1 on a
    // post-97 brain is a no-op for the dropped tables and the rewind completes.
    // Migration 1's surviving invariant column is `skills.config_values` — the
    // whole-ladder replay this drops it from is the strongest available exercise
    // of the recovery path.
    const Database = require('better-sqlite3');
    const raw = new Database(dbPath);
    try {
      raw.prepare('ALTER TABLE skills DROP COLUMN config_values').run();
    } finally {
      raw.close();
    }

    console.warn = (...args) => {
      warnCalls.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
      originalConsoleWarn.apply(console, args);
    };

    initBrain(dbPath); // triggers ensureSchema's forced re-run from v1

    // (b) skip log lines name 13, 23, 52, and 58 — the forced range (1..SCHEMA_VERSION)
    // includes all four (58 added to
    // NOT_RERUN_SAFE_MIGRATIONS for the conversation_artifact_provenance PK-arity rebuild).
    const skipLines = warnCalls.filter((line) => line.includes('skipping non-rerunSafe step'));
    for (const v of [13, 23, 52, 58]) {
      assert.ok(
        skipLines.some((line) => line.includes(`v${v}`)),
        `expected a skip log line for v${v}; got: ${JSON.stringify(skipLines)}`
      );
    }

    // (a) the missing invariant (skills.config_values) is recovered.
    const cols = brain.getDb().prepare('PRAGMA table_info(skills)').all().map((c) => c.name);
    assert.ok(cols.includes('config_values'), 'skills.config_values must be restored by the forced re-run');

    // (c) branch topology rows byte-identical.
    const after = branchTopologySnapshot();
    assert.deepEqual(after, before, 'branch topology (parent_uuid values) must survive the forced re-run untouched');

    // (d) payload_json value unchanged.
    const row = brain.getDb().prepare(`SELECT payload_json FROM conversation_events WHERE id = 'ce1'`).get();
    assert.equal(row.payload_json, payload, 'conversation_events.payload_json must survive the forced re-run untouched');
  } finally {
    console.warn = originalConsoleWarn;
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('both-ways: without the rerunSafe skip, migration 23 WOULD clobber the branch topology', () => {
  // Prove the skip is load-bearing: run the real migration 23 body (exported
  // test-only as brain.__testing.__wp2RunMigration23ForTest) directly against the same
  // fixture, bypassing the runner's rerunSafe gate entirely ("neuter the skip
  // locally"). If this assertion did NOT fail, the skip above would be
  // protecting nothing.
  const dir = tmpDir('memda-rerun-safety-neuter-');
  const dbPath = path.join(dir, 'brain.db');
  try {
    buildFixture(dbPath);
    const before = branchTopologySnapshot();

    brain.__testing.__wp2RunMigration23ForTest(brain.getDb());

    const after = branchTopologySnapshot();
    assert.notDeepEqual(after, before, 'migration 23 re-run without the rerunSafe skip must re-chain (clobber) the fan-out topology');
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
