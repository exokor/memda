// Regression test: the Codex index projection's upsertSession call
// (server.js `_projectParsedCodexMetadata`, ~line 25214) used to pass
//   ownerCtmSessionId && ownerCtmSessionId !== agentSessionId ? { allowReclaim: true } : undefined
// — INVERTED polarity: it granted reclaim to a genuinely foreign owner and denied it to a
// self-linked row, so a self-linked import surfaced `E_CROSS_TAB_CLAIM` logged as "Codex
// index update failed". The fix replaced the call's third argument with the extracted pure
// helper `_codexIndexReclaimOptions(coreDb, agentSessionId, ownerCtmSessionId,
// liveCtmSessionIds)` = `reclaimOptionsFor(classifyCodexThreadOwner(coreDb, {
// agentSessionId, requestingCtmSessionId: ownerCtmSessionId, liveCtmSessionIds }))`.
//
// server.js has NO `module.exports` at all (verified: `grep -c module.exports server.js`
// is 0 repo-wide, and no existing test anywhere requires '../server') — it is a
// non-requireable entrypoint script, so neither `_projectParsedCodexMetadata` nor even the
// extracted `_codexIndexReclaimOptions` wrapper can be driven from a test process without
// booting the real server. Per the documented fallback, this test instead drives
// the EXACT composition `_codexIndexReclaimOptions` performs — `reclaimOptionsFor(
// classifyCodexThreadOwner(...))` — against a real on-disk core DB, then feeds the result
// into the real `db.upsertSession` (the actual enforcement point the projection calls),
// so the assertions cover both the decision AND its real effect on the agent_sessions row.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { classifyCodexThreadOwner, reclaimOptionsFor } = require('../lib/codex-thread-ownership');

// Mirrors server.js's extracted `_codexIndexReclaimOptions` byte-for-byte.
function codexIndexReclaimOptions(coreDb, agentSessionId, ownerCtmSessionId, liveCtmSessionIds) {
  return reclaimOptionsFor(classifyCodexThreadOwner(coreDb, {
    agentSessionId,
    requestingCtmSessionId: ownerCtmSessionId,
    liveCtmSessionIds,
  }));
}

function setup(existingDataDir) {
  const dataDir = existingDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-index-reclaim-'));
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');
  db.initDb();
  return { dataDir, db };
}

function teardown({ dataDir, db }) {
  try { db.closeDb(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.CTM_DATA_DIR;
}

test('a self-linked import row is reclaimed onto the resolved owning tab, no E_CROSS_TAB_CLAIM', () => {
  const ctx = setup();
  const { db } = ctx;
  try {
    const coreDb = db.getDomainDb('core');
    const tabT = 'tab-t-reclaim-0000-0000-000000000001';
    const threadA = 'A0000000-reclaim-4000-8000-00000000000A';

    // Real tab T: a ctm_sessions row + startup task, no agent link yet.
    db.upsertSession(tabT, { provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'Tab T' });
    db.addStartupTask(tabT, 'Tab T', 'codex', [], '/tmp', null, 'pty', null);

    // Standalone-import self-link: row A points ctm_session_id back at itself, no startup task.
    db.upsertSession(threadA, {
      agentSessionId: threadA, provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'standalone import',
    });

    // The projection resolved T as the owning tab for this rollout (per
    // _resolveCodexOwnerCtmSessionId's live-tab fallback for a self-linked row).
    const reclaimOptions = codexIndexReclaimOptions(coreDb, threadA, tabT, [tabT]);
    assert.deepStrictEqual(reclaimOptions, { allowReclaim: true });

    assert.doesNotThrow(() => {
      db.upsertSession(tabT, {
        agentSessionId: threadA, provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'Tab T',
      }, reclaimOptions);
    });

    const row = coreDb.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(threadA);
    assert.strictEqual(row.ctm_session_id, tabT, 'the self-linked row must now be owned by T, not itself');
  } finally {
    teardown(ctx);
  }
});

test('a row genuinely owned by another live tab is NOT re-pointed and still throws E_CROSS_TAB_CLAIM', () => {
  const ctx = setup();
  const { db } = ctx;
  try {
    const coreDb = db.getDomainDb('core');
    const tabT = 'tab-t-reclaim-0000-0000-000000000002';
    const tabT2 = 'tab-t2-reclaim-0000-0000-00000000002';
    const threadA = 'A0000000-reclaim-4000-8000-00000000000B';

    db.upsertSession(tabT, { provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'Tab T' });
    db.addStartupTask(tabT, 'Tab T', 'codex', [], '/tmp', null, 'pty', null);

    // Tab T2 is real and already owns thread A (its own startup task + agent link).
    db.upsertSession(tabT2, { provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'Tab T2' });
    db.addStartupTask(tabT2, 'Tab T2', 'codex', [], '/tmp', null, 'pty', null);
    db.upsertSession(tabT2, { agentSessionId: threadA, provider: 'codex', cwd: '/tmp', projectPath: '/tmp' });

    // T's scan of its own project dir finds A's rollout too; the projection would attempt
    // to attribute it to T. This must be classified as owned_by_other and blocked.
    const reclaimOptions = codexIndexReclaimOptions(coreDb, threadA, tabT, [tabT, tabT2]);
    assert.strictEqual(reclaimOptions, undefined);

    assert.throws(() => {
      db.upsertSession(tabT, {
        agentSessionId: threadA, provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'Tab T',
      }, reclaimOptions);
    }, (err) => err.code === 'E_CROSS_TAB_CLAIM');

    const row = coreDb.prepare('SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?').get(threadA);
    assert.strictEqual(row.ctm_session_id, tabT2, 'ownership must remain with T2, unchanged');
  } finally {
    teardown(ctx);
  }
});

// ---------------------------------------------------------------------------------------------
// The conversation self-link adoption work: the boot sweep (db.js), the
// dry-run-first CLI (bin/conversation-adopt-self-links.js), the audit finding and the
// diagnostics predicate. Folded into this file because the tests-integration file-count ceiling
// is full; each test boots its own tmp CTM_DATA_DIR through setup()/teardown() above.
// ---------------------------------------------------------------------------------------------

const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { transcriptCursorSourceId } = require('../lib/transcript-source-identity');
const {
  listSelfLinkedConversationPartitions,
  adoptSelfLinkedConversationPartition,
} = require('../lib/conversation-self-link-adoption');
const { readConversationIntegrityAuditSummary } = require('../lib/conversation-integrity-audit');

const ADOPT_CLI = path.join(__dirname, '..', 'bin', 'conversation-adopt-self-links.js');
const SWEEP_THREAD = 'thread-x';
const SWEEP_OWNER = 'ctm-x';

function sweepItem(n, kind = 'assistant_final') {
  return {
    stableKey: `${SWEEP_THREAD}:${n}`, sessionId: SWEEP_THREAD, turnId: `${SWEEP_THREAD}-turn-1`, kind,
    text: `text ${n}`, provider: 'codex', model: null, createdAtMs: 1_000 + n,
    positionKey: String(n).padStart(4, '0'), provenance: kind === 'user_prompt' ? 'human' : '',
  };
}

// The sweep only adopts a candidate whose rollout still exists (the boot import replays from it).
const SWEEP_SOURCE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sweep-src-'));
process.on('exit', () => { try { fs.rmSync(SWEEP_SOURCE_DIR, { recursive: true, force: true }); } catch (e) { void e; /* expected: best-effort tmp cleanup */ } });
const SWEEP_SOURCE = path.join(SWEEP_SOURCE_DIR, 'rollout.jsonl');
fs.writeFileSync(SWEEP_SOURCE, '{}\n');

function seedSweepPartition(db, jsonlPath = SWEEP_SOURCE) {
  const sourceId = transcriptCursorSourceId('codex', SWEEP_THREAD, `/x/${SWEEP_THREAD}.jsonl`);
  commitConversationBatchV2(db.getDb(), {
    items: [sweepItem(1, 'user_prompt'), sweepItem(2), sweepItem(3)],
    cursor: { sourceId, provider: 'codex', sourceFingerprint: 'fp', byteOffset: 100, sourceSize: 100, parserVersion: 1 },
    nowMs: 2_000,
  });
  db.upsertSession(SWEEP_OWNER, {
    agentSessionId: SWEEP_THREAD, provider: 'codex', cwd: '/tmp', projectPath: '/tmp', title: 'owner',
  });
  db.getDomainDb('core').prepare('UPDATE agent_sessions SET jsonl_path = ? WHERE agent_session_id = ?')
    .run(jsonlPath, SWEEP_THREAD);
  return sourceId;
}

const sweepV2Rows = (handle, sessionId) => handle.prepare(
  'SELECT (SELECT COUNT(*) FROM conversation_item_placement_v2 WHERE session_id=?) + '
  + '(SELECT COUNT(*) FROM conversation_text_items_v2 WHERE session_id=?) AS n',
).get(sessionId, sessionId).n;
const sweepCursorCount = (handle, sourceId) => handle.prepare(
  'SELECT COUNT(*) AS n FROM conversation_ingest_cursor_v2 WHERE source_id=?',
).get(sourceId).n;
const sweepSha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const runAdoptCli = (...args) => spawnSync(process.execPath, [ADOPT_CLI, ...args], { encoding: 'utf8' });

function sweepCloseTruncating(ctx) {
  ctx.db.getDb().pragma('wal_checkpoint(TRUNCATE)');
  ctx.db.closeDb({ checkpointMode: 'TRUNCATE' });
}

test('audit: a seeded self-link partition is a self_link_partition finding until it is adopted', () => {
  const ctx = setup();
  try {
    const { db } = ctx;
    const sourceId = seedSweepPartition(db);
    const core = db.getDomainDb('core');
    const before = readConversationIntegrityAuditSummary(db.getDb(), { coreDb: core });
    assert.deepEqual(before.selfLinkPartitionFindings, [
      { code: 'self_link_partition', ctm_session_id: SWEEP_OWNER, agent_session_id: SWEEP_THREAD, severity: 'error' },
    ]);
    assert.equal(before.status, 'degraded');

    // server.js _conversationFreshnessDiagnostics maps this exact expression (server.js
    // exports nothing, so the function itself is not exercised; the mapped expression is).
    const alias = listSelfLinkedConversationPartitions(db.getDb(), core, { limit: 100 })
      .map((p) => ({ agentSessionId: p.agentSessionId, ownerCtmSessionId: p.ownerCtmSessionId, rowCount: p.placements }));
    assert.deepEqual(alias, [{ agentSessionId: SWEEP_THREAD, ownerCtmSessionId: SWEEP_OWNER, rowCount: 3 }]);

    const r = adoptSelfLinkedConversationPartition(db.getDb(), {
      agentSessionId: SWEEP_THREAD, ownerCtmSessionId: SWEEP_OWNER, provider: 'codex', log: () => {},
    });
    assert.equal(r.adopted, true);
    assert.equal(sweepCursorCount(db.getDb(), sourceId), 0);
    const after = readConversationIntegrityAuditSummary(db.getDb(), { coreDb: core });
    assert.deepEqual(after.selfLinkPartitionFindings, []);
  } finally {
    teardown(ctx);
  }
});

test('boot sweep: initDb adopts the partition and its cursors and logs the count', () => {
  const ctx = setup();
  try {
    const sourceId = seedSweepPartition(ctx.db);
    assert.equal(sweepV2Rows(ctx.db.getDb(), SWEEP_THREAD) > 0, true);
    sweepCloseTruncating(ctx);

    const lines = [];
    const realLog = console.log;
    console.log = (...a) => { lines.push(a.join(' ')); };
    try {
      ctx.db = setup(ctx.dataDir).db; // reboot over the same data dir: the boot sweep runs
    } finally {
      console.log = realLog;
    }
    assert.equal(sweepV2Rows(ctx.db.getDb(), SWEEP_THREAD), 0, 'no v2 rows remain under the thread id');
    assert.equal(sweepCursorCount(ctx.db.getDb(), sourceId), 0, 'the codex:<thread> cursor is gone');
    assert.ok(lines.some((l) => l.includes('[db] adopted self-linked conversation partitions: 1/1')),
      `boot log line missing; saw: ${lines.filter((l) => l.includes('adopt')).join(' | ')}`);
  } finally {
    teardown(ctx);
  }
});

test('CLI: dry run changes nothing, a live-looking -wal refuses --apply, --apply adopts', () => {
  const ctx = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-self-link-cli-'));
  try {
    seedSweepPartition(ctx.db);
    const dbFile = ctx.db.getDb().name;
    const coreFile = ctx.db.getDomainDb('core').name;
    sweepCloseTruncating(ctx);
    const copyDb = path.join(dir, 'task-manager.db');
    fs.copyFileSync(dbFile, copyDb);
    let copyCore = copyDb;
    if (path.resolve(coreFile) !== path.resolve(dbFile)) {
      copyCore = path.join(dir, 'core.db');
      fs.copyFileSync(coreFile, copyCore);
    }
    const before = { db: sweepSha(copyDb), core: sweepSha(copyCore) };

    const dry = runAdoptCli('--db', copyDb, '--core', copyCore);
    assert.equal(dry.status, 0, dry.stderr);
    const parts = dry.stdout.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => !l.summary);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].action, 'would-adopt');
    assert.equal(parts[0].agentSessionId, SWEEP_THREAD);
    assert.equal(parts[0].ownerCtmSessionId, SWEEP_OWNER);
    assert.deepEqual({ db: sweepSha(copyDb), core: sweepSha(copyCore) }, before, 'dry run left both files byte-identical');

    // A candidate whose rollout is gone is reported, never adopted.
    const Db = require('better-sqlite3');
    const gone = new Db(copyCore);
    gone.prepare('UPDATE agent_sessions SET jsonl_path = ? WHERE agent_session_id = ?').run('/nonexistent/rollout.jsonl', SWEEP_THREAD);
    gone.close();
    const missing = runAdoptCli('--db', copyDb, '--core', copyCore);
    assert.equal(missing.status, 0, missing.stderr);
    const missingLine = missing.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((l) => !l.summary);
    assert.equal(missingLine.action, 'skip:source-missing');
    assert.equal(missingLine.sourcePresent, false);
    const restore = new Db(copyCore);
    restore.prepare('UPDATE agent_sessions SET jsonl_path = ? WHERE agent_session_id = ?').run(SWEEP_SOURCE, SWEEP_THREAD);
    restore.close();
    before.db = sweepSha(copyDb);

    // A fresh, non-empty -wal sidecar makes the file look live: --apply refuses (exit 2).
    fs.writeFileSync(`${copyDb}-wal`, 'x');
    const refused = runAdoptCli('--db', copyDb, '--core', copyCore, '--apply');
    assert.equal(refused.status, 2, refused.stderr);
    fs.rmSync(`${copyDb}-wal`);
    assert.equal(sweepSha(copyDb), before.db, 'a refused --apply changed nothing');

    const applied = runAdoptCli('--db', copyDb, '--core', copyCore, '--apply');
    assert.equal(applied.status, 0, applied.stderr);
    const appliedParts = applied.stdout.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => !l.summary);
    assert.equal(appliedParts[0].action, 'adopted');
    const Database = require('better-sqlite3');
    const check = new Database(copyDb, { readonly: true });
    try {
      assert.equal(sweepV2Rows(check, SWEEP_THREAD), 0);
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    teardown(ctx);
  }
});
