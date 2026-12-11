'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createReadPoolClient } = require('../lib/read-pool-client');
const { pickCheckpointMode } = require('../lib/wal-checkpoint-policy');
const { waitFor } = require('../../../tools/wait-for');

// The CTM_RUN_R3_WAL_SOAK opt-in gate is gone -- this
// soak now lives in the non-gating tests-slow/ bench lane. CTM_R3_WAL_SOAK_MS stays as
// a duration override, so a quick regression pass can shrink the soak (and a manual run
// with a raised CTM_TEST_FILE_TIMEOUT_MS can lengthen it).
// The default must FIT the lane: a tests-slow file gets 900 s (tools/lib-test-env.js
// TIER_FILE_TIMEOUT_MS), so the old 30-minute default was killed every run and the bench
// never produced a number. Ten minutes plus setup and the idle shrink stays inside it.
const SOAK_MS = Math.max(10_000, Number(process.env.CTM_R3_WAL_SOAK_MS) || 10 * 60 * 1000);
const RESTART_BYTES = 64 * 1024 * 1024;
const TRUNCATE_BYTES = 128 * 1024 * 1024;
const PREEMPTIVE_BYTES = 63 * 1024 * 1024;
const IDLE_BYTES = 16 * 1024 * 1024;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] || 0;
}

function walBytes(dbPath) {
  try { return fs.statSync(`${dbPath}-wal`).size; } catch { return 0; }
}

function initializeDb(dbPath) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.pragma(`journal_size_limit = ${RESTART_BYTES}`);
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT,
      meta TEXT,
      source_path TEXT NOT NULL DEFAULT '',
      byte_start INTEGER NOT NULL DEFAULT 0,
      byte_end INTEGER NOT NULL DEFAULT 0,
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE INDEX idx_session_message_rows_session_index
      ON session_message_rows(ctm_session_id, message_index);
    CREATE TABLE wal_soak_pages (
      id INTEGER PRIMARY KEY,
      generation INTEGER NOT NULL,
      payload BLOB NOT NULL
    );
  `);
  const insertMessage = db.prepare(`
    INSERT INTO session_message_rows
      (ctm_session_id, message_index, role, text, timestamp, meta)
    VALUES ('wal-soak', ?, ?, ?, ?, '{}')
  `);
  const insertPage = db.prepare('INSERT INTO wal_soak_pages (id, generation, payload) VALUES (?, 0, ?)');
  const payload = Buffer.alloc(64 * 1024, 0x61);
  db.transaction(() => {
    for (let index = 0; index < 100; index += 1) {
      insertMessage.run(index, index % 2 ? 'assistant' : 'user', `message-${index}`,
        `2026-07-16T10:00:${String(index % 60).padStart(2, '0')}.000Z`);
    }
    for (let index = 0; index < 128; index += 1) insertPage.run(index, payload);
  })();
  db.pragma('wal_checkpoint(TRUNCATE)');
  return db;
}

test('WAL stays bounded through a 10-minute soak with import writes and six readers', {
  timeout: SOAK_MS + 180_000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wal-soak-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = initializeDb(dbPath);
  // No requestTimeoutMs override: this soak is not testing the request deadline, and
  // the production default (30_000, lib/read-pool-client.js:98) is no shorter than the
  // 5_000 it used to shrink to, so a loaded host can no longer fail the run through
  // `assert.equal(queryFailures, 0)` when a pooled read is merely slow.
  const pool = createReadPoolClient({ size: 6 });
  const samples = [];
  let generation = 0;
  let queryFailures = 0;
  let checkpoints = 0;
  let truncateWithReaders = 0;
  let lastCheckpointAt = Date.now();
  const startedAt = Date.now();
  const update = db.prepare('UPDATE wal_soak_pages SET generation=?, payload=? WHERE id=?');

  try {
    while (Date.now() - startedAt < SOAK_MS) {
      const payload = Buffer.alloc(64 * 1024, generation & 0xff);
      update.run(generation, payload, generation % 128);
      generation += 1;

      const size = walBytes(dbPath);
      samples.push(size);
      const now = Date.now();
      const periodicDue = now - lastCheckpointAt >= 60_000;
      const mustReset = size >= PREEMPTIVE_BYTES;
      if (periodicDue || mustReset) {
        const reads = Array.from({ length: 6 }, () => pool.request('getSessionMessagesRecent', {
          dbPath, sessionId: 'wal-soak', limit: 50,
        }).catch((error) => { queryFailures += 1; return error; }));
        const policyMode = pickCheckpointMode({
          lastTruncateMs: lastCheckpointAt,
          now,
          truncateIntervalMs: mustReset ? 0 : 10 * 60_000,
          walBytes: size,
          restartBytes: mustReset ? PREEMPTIVE_BYTES : RESTART_BYTES,
          truncateBytes: TRUNCATE_BYTES,
        });
        const mode = mustReset && policyMode === 'RESTART' ? 'RESTART' : policyMode;
        if (mode !== 'PASSIVE') await pool.recycleReadonlyConnections(`wal-soak-${mode.toLowerCase()}`);
        const result = db.pragma(`wal_checkpoint(${mode})`)[0] || {};
        assert.equal(Number(result.busy || 0), 0, `${mode} checkpoint remained busy`);
        await Promise.all(reads);
        checkpoints += 1;
        lastCheckpointAt = Date.now();
      }

      if (generation % 10 === 0) {
        const reads = Array.from({ length: 6 }, () => pool.request('getSessionMessagesRecent', {
          dbPath, sessionId: 'wal-soak', limit: 50,
        }).catch(() => { queryFailures += 1; }));
        if (truncateWithReaders === 0) {
          await pool.recycleReadonlyConnections('wal-soak-active-truncate');
          const result = db.pragma('wal_checkpoint(TRUNCATE)')[0] || {};
          assert.equal(Number(result.busy || 0), 0, 'TRUNCATE did not complete with reader traffic active');
          truncateWithReaders += 1;
          checkpoints += 1;
          lastCheckpointAt = Date.now();
        }
        await Promise.all(reads);
      }
      // /* timing-keep: soak load-generator cadence; every verdict in this file reads WAL bytes or checkpoint counts, never elapsed time */
      await sleep(100);
    }

    await pool.recycleReadonlyConnections('wal-soak-idle-shrink');
    // EVENT, not a cadence: keep truncating until the WAL is back under the idle bound.
    // The wait's own per-file hang guard bounds a WAL that never shrinks, and the byte
    // assertion below still owns the verdict.
    await waitFor(() => {
      db.pragma('wal_checkpoint(TRUNCATE)');
      return walBytes(dbPath) <= IDLE_BYTES;
    }, { intervalMs: 100, label: 'idle WAL shrink' }).catch(() => { /* expected: the byte assertion below reports it */ });
    const idleSize = walBytes(dbPath);

    const p99 = percentile(samples, 0.99);
    assert.ok(p99 <= RESTART_BYTES, `WAL p99 ${p99} exceeded ${RESTART_BYTES}`);
    assert.ok(idleSize <= IDLE_BYTES, `idle WAL ${idleSize} did not shrink within two minutes`);
    assert.equal(queryFailures, 0, 'reader recycling caused query failures');
    assert.ok(truncateWithReaders >= 1, 'TRUNCATE was not exercised with reader traffic');
    assert.ok(checkpoints >= Math.max(1, Math.floor(SOAK_MS / 60_000)),
      `only ${checkpoints} checkpoints completed during ${SOAK_MS}ms`);
    console.log(JSON.stringify({ soakMs: Date.now() - startedAt, samples: samples.length,
      walP99Bytes: p99, walMaxBytes: Math.max(...samples), idleWalBytes: idleSize,
      checkpoints, readerQueries: Math.floor(generation / 10) * 6, queryFailures }));
  } finally {
    await pool.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
