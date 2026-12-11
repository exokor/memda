'use strict';

// One-shot repair for a
// cutover row whose VERIFIED proof belongs to a different file than the session's authority
// (`conversation_session_cutover_v2` row: state=migrating with a high generation and
// attempt_count and a verified_source_size that is the LEGACY file's exact byte size, while the
// much larger provider file that is the real authority never activated). Repair resets the row
// to a clean 'legacy' slate so the authority file starts a fresh generation from byte 0
// (parser_version untouched) the next time it is migrated. Wired as a one-shot check inside
// migrateMemdaHistorySessionV2's first pass per session per process — see
// lib/memda-history-migrator-v2.js's `_repairCheckedSessions` guard.
//
// Never touches ~/.memda/data or ports 3456/3457 — every fixture here is a fresh temp dir.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
  getMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const { repairMemdaHistoryCutoverSourceAuthority } = require('../lib/memda-history-cutover-repair');
const {
  migrateMemdaHistorySessionV2,
  fingerprintMemdaHistorySourceV2,
} = require('../lib/memda-history-migrator-v2');

function openDb(dbPath) {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  return db;
}

test('one-shot repair: a row verified against the LEGACY file resets so the LIVE authority file migrates to active', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-cutover-repair-'));
  const legacyPath = path.join(dir, 'c0de0028.jsonl');
  const livePath = path.join(dir, 'memda-c0de0028.jsonl');
  fs.writeFileSync(legacyPath, '{"type":"session_meta","provider":"memda","legacy":true}\n');
  fs.writeFileSync(livePath, '{"type":"session_meta","provider":"memda","legacy":false}\n');
  const db = openDb(path.join(dir, 'db.sqlite'));
  try {
    const sessionId = '5e5556b5-5e55-48ac-89fd-48cb174f4c82';
    const sourceId = `memda:${sessionId}`;
    const legacyFp = await fingerprintMemdaHistorySourceV2(legacyPath);
    const nowMs = 1_800_500_000_000;

    // Shape the row to the stalled case: 'migrating', a huge legacy generation
    // counter and attempt_count, and a VERIFIED proof that belongs to the legacy file even
    // though the row's import_* fields already reflect (mid-flight) live-file bytes.
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2
        (session_id, source_id, state, import_generation,
         import_source_fingerprint, import_source_size, import_byte_offset,
         import_parser_version, import_checkpoint_json,
         verified_source_fingerprint, verified_source_size, verified_parser_version,
         verified_visible_count, verified_visible_digest,
         attempt_count, next_retry_at_ms, last_error_code,
         lease_owner, lease_expires_at_ms, activated_at_ms, updated_at_ms, source_path)
      VALUES (?, ?, 'migrating', 216272,
              'live-partial-fingerprint-placeholder', 2097152, 2097152,
              1, '{}',
              ?, ?, 1,
              68, 'legacy-visible-digest',
              102, 0, 'checkpoint_too_large',
              '', 0, ?, ?, '')
    `).run(sessionId, sourceId, legacyFp.fingerprint, legacyFp.size, nowMs - 1000, nowMs);

    const before = getMemdaHistoryCutoverV2(db, sessionId);
    assert.equal(before.state, 'migrating');
    assert.equal(before.verifiedSourceFingerprint, legacyFp.fingerprint);
    assert.equal(before.attemptCount, 102);

    // Drive the LIVE (authority) file through the migrator. The first pass detects the
    // verified-proof mismatch, repairs the row (state -> 'legacy'), and the SAME pass (or a
    // following one) begins a fresh generation for the live file and carries it to EOF.
    let result = null;
    for (let pass = 0; pass < 5 && (!result || result.state !== 'active'); pass += 1) {
      // eslint-disable-next-line no-await-in-loop
      result = await migrateMemdaHistorySessionV2({
        db, sessionId, sourceId, filePath: livePath, parserVersion: 1,
        owner: 'repair-worker', nowMs: nowMs + 1000 + pass,
      });
    }

    assert.equal(result.state, 'active',
      `the authority file must reach active after the one-shot repair, last result: ${JSON.stringify(result)}`);
    const after = getMemdaHistoryCutoverV2(db, sessionId);
    assert.equal(after.state, 'active');
    assert.notEqual(after.verifiedSourceFingerprint, legacyFp.fingerprint,
      'verified proof must now describe the authority (live) file, not the legacy one');
    assert.ok(after.attemptCount <= 1,
      `a fresh generation must not inherit the legacy row's attempt_count, got ${after.attemptCount}`);
    assert.ok(after.importGeneration > 216272,
      'a genuinely fresh generation must be started, not a resumption of the corrupted one');

    // Idempotent: repairing again (a second boot-time pass, say) is a no-op now that the row
    // is already authoritative for the live file.
    const rerun = repairMemdaHistoryCutoverSourceAuthority(db, {
      sessionId, sourceId, authorityPath: after.sourcePath, nowMs: nowMs + 100_000,
    });
    assert.equal(rerun.repaired, false);
    assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active',
      'a no-op repair must never disturb an already-active, already-authoritative row');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repairMemdaHistoryCutoverSourceAuthority is idempotent and leaves an already-authoritative row untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-cutover-repair-idem-'));
  const db = openDb(path.join(dir, 'db.sqlite'));
  try {
    const sessionId = 'idempotent-session';
    const sourceId = `memda:${sessionId}`;
    const nowMs = 1_800_600_000_000;
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2
        (session_id, source_id, state, updated_at_ms, source_path)
      VALUES (?, ?, 'active', ?, ?)
    `).run(sessionId, sourceId, nowMs, '/authority/path.jsonl');

    const first = repairMemdaHistoryCutoverSourceAuthority(db, {
      sessionId, sourceId, authorityPath: '/authority/path.jsonl', nowMs: nowMs + 1,
    });
    assert.equal(first.repaired, false);
    assert.equal(first.reason, 'already_authoritative');
    assert.equal(getMemdaHistoryCutoverV2(db, sessionId).state, 'active');

    const second = repairMemdaHistoryCutoverSourceAuthority(db, {
      sessionId, sourceId, authorityPath: '/authority/path.jsonl', nowMs: nowMs + 2,
    });
    assert.equal(second.repaired, false);
    assert.equal(second.reason, 'already_authoritative');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repairMemdaHistoryCutoverSourceAuthority is a no-op on a missing row or a mismatched sourceId', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-cutover-repair-guard-'));
  const db = openDb(path.join(dir, 'db.sqlite'));
  try {
    const missing = repairMemdaHistoryCutoverSourceAuthority(db, {
      sessionId: 'never-existed', sourceId: 'memda:never-existed', authorityPath: '/a.jsonl',
    });
    assert.equal(missing.repaired, false);
    assert.equal(missing.reason, 'row_missing');

    const nowMs = 1_800_700_000_000;
    db.prepare(`
      INSERT INTO conversation_session_cutover_v2 (session_id, source_id, state, updated_at_ms)
      VALUES (?, ?, 'legacy', ?)
    `).run('owned-elsewhere', 'memda:owned-elsewhere-old', nowMs);
    const conflict = repairMemdaHistoryCutoverSourceAuthority(db, {
      sessionId: 'owned-elsewhere', sourceId: 'memda:owned-elsewhere-new', authorityPath: '/a.jsonl',
    });
    assert.equal(conflict.repaired, false);
    assert.equal(conflict.reason, 'source_id_mismatch');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
