// @test-inputs: ../lib/read-pool-client.js ../lib/program/grants.js ../lib/storage/program-store.js ../lib/owner-evidence-rows.js ../lib/remote-relay-store.js ../workers/read-pool-worker.js
'use strict';

// With the READ POOL ACTIVE, a
// grant request whose quote is a verbatim row in the caller session's transcript and whose target is
// `{description:"~/.memda/config.json write"}` returns `state:'active'`.
//
// THE REGRESSION. A prior change made the read-only proxy refuse DDL. The owner-evidence read ran
// `getSubmissionText` -> `ensureRemoteRelaySchema` on that proxy, so EVERY read-pool `readOwnerEvidence`
// call threw `CTM_READONLY_HANDLE`, the grant matcher saw `evidence_unavailable`/`quote_not_found`, and
// the owner's own words were refused. The change routes the read through the ensure-free
// `getSubmissionTextReadonly`; the in-process proxy test pins that, and THIS test pins the production
// seam: the real read-pool CLIENT (worker thread, `read-pool-client.js`) reading the real file DB, whose
// evidence the real grant matcher then activates.
//
// Tier: integration — a real read-pool worker thread over a file-backed temp DB, the real program store
// (in-memory) and the real matcher. No HTTP server, no port, no `require('../db')`.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createReadPoolClient } = require('../lib/read-pool-client');
const grantsModule = require('../lib/program/grants');
const { createProgramStore } = require('../lib/storage/program-store');
const { ensureRemoteRelaySchema, submissionTextHash } = require('../lib/remote-relay-store');

const EM = 'sess-fa0c-em';
const TL = 'sess-fa0c-tl';
const QUOTE = 'please refresh the local cache now';
const DESCRIPTION = 'refresh the local cache';
const T0 = Date.now();

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fa0c-readpool-'));
}

/**
 * A fresh file DB carrying ONLY the two transcript tables `readRecentConversationItems` reads, with one
 * human `user_prompt` row: an example owner message. `ctm_remote_submissions` is deliberately ABSENT —
 * the reader's own "no such table -> []" is the honest empty ledger, so the row stands as the owner's.
 */
function seedTranscript(dbPath) {
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS conversation_text_items_v2 '
      + '(session_id TEXT, stable_key TEXT, kind TEXT, text TEXT, provenance TEXT, created_at_ms INTEGER)');
    db.exec('CREATE TABLE IF NOT EXISTS conversation_item_placement_v2 '
      + '(session_id TEXT, stable_key TEXT, visible INTEGER, position_key TEXT)');
    db.prepare('INSERT INTO conversation_text_items_v2 '
      + '(session_id, stable_key, kind, text, provenance, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
      .run(EM, 'sk-owner', 'user_prompt', QUOTE, 'human', T0 - 60_000);
    db.prepare('INSERT INTO conversation_item_placement_v2 '
      + '(session_id, stable_key, visible, position_key) VALUES (?, ?, ?, ?)')
      .run(EM, 'sk-owner', 1, '0001');
    // A CTM-delivered notice in the ledger window. It is NOT the owner's row (a long notice can neither
    // have produced nor have been typed as the short quote), so the notice leaves the owner's row standing.
    // Its presence is what makes this a REGRESSION test: on the earlier read path `mapSubmissionRows`
    // read the notice's full text through `getSubmissionText`, whose `ensureRemoteRelaySchema` DDL the
    // readonly proxy refused — so the whole evidence read threw (`evidence_unavailable`, grant pending).
    ensureRemoteRelaySchema(db);
    const notice = 'Program event: a push is ready. To answer, say "go refresh the local cache".';
    db.prepare('INSERT INTO ctm_remote_submissions '
      + '(message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json, attempts, created_at, updated_at) '
      + "VALUES (?, ?, '', 'session.send_message', ?, ?, 'accepted_by_terminal', '{}', 1, ?, ?)")
      .run('remote-v2:fa0c-notice', EM, submissionTextHash(notice), notice, T0 - 70_000, T0 - 70_000);
    db.prepare('INSERT INTO ctm_remote_submission_text (message_id, text, created_at) VALUES (?, ?, ?)')
      .run('remote-v2:fa0c-notice', notice, T0 - 70_000);
  } finally {
    db.close();
  }
}

/** One program with an EM and a TL, on the real program store (in-memory). */
function programWorld({ ownerEvidence }) {
  const db = new Database(':memory:');
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'fa0c', title: 'Fixture Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-12-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-12-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-12-05T00:00:00.000Z' });
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-12-05T00:00:00.000Z' });
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => Date.now(), ownerEvidence });
  return { db, programId, grants };
}

test('a quote in the caller transcript activates an `other` grant through the live read pool', async () => {
  const dir = tempDir();
  const dbPath = path.join(dir, 'task-manager.db');
  seedTranscript(dbPath);
  const pool = createReadPoolClient({ size: 1 });
  let world = null;
  try {
    const res = await pool.request('readOwnerEvidence', {
      dbPath, sessionId: EM, sinceMs: T0 - 3600_000, nowMs: T0 + 1000,
    });
    const evidence = res && res.value ? res.value : res;
    assert.ok(Array.isArray(evidence.transcriptRows), 'the read pool answers an evidence object');
    assert.ok(
      evidence.transcriptRows.some((row) => String(row.text).includes(DESCRIPTION)),
      'the read-pool read returned the owner transcript row (no CTM_READONLY_HANDLE on the live seam)',
    );

    world = programWorld({ ownerEvidence: async () => evidence });
    const out = await world.grants.requestGrant({
      programId: world.programId, emSessionId: EM, granteeSessionId: TL, action: 'other',
      target: { description: DESCRIPTION }, quote: QUOTE,
    });
    assert.equal(out.state, 'active', `the owner's own words must activate the grant: ${JSON.stringify(out)}`);
  } finally {
    await pool.close();
    if (world) world.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
