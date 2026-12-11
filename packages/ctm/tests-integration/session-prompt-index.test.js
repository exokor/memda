'use strict';

// Phase 1: the Queue Builder prompt-index compute (SELECT user rows + sort + exclusions +
// sha1 summary) runs on the read-pool worker (read-only connection) AND on main (fallback)
// via this shared module. Pins that it loads only user prompts, applies the exclusion rows,
// and that a read-only connection yields IDENTICAL output to the live connection (so moving
// it off-thread can't change the prompt list). Isolated temp DB — never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { computeUserPromptIndex } = require('../lib/session-prompt-index');
const { commitConversationBatchV2 } = require('../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');

function seedV2(d, sessionId, messages) {
  const sourceId = `test:${sessionId}`;
  return commitConversationBatchV2(d, {
    // Admission needs a provenance on user rows; a fixture message is
    // authored by the test, so an unstamped user row is the human's prompt.
    items: messagesToDurableItems(messages.map((message) => ({
      ...message,
      provenance: message.provenance || (message.role === 'user' ? 'human' : ''),
    })), {
      provider: 'claude',
      canonicalSessionId: sessionId,
      sourceId,
    }),
    cursor: {
      sourceId,
      provider: 'claude',
      sourceFingerprint: `fixture:${sessionId}`,
      byteOffset: messages.length,
      sourceSize: messages.length,
      parserVersion: 1,
    },
  });
}

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const tempDb = require('../tests/helpers/temp-db');

let dir;
let db;
const SID = 'prompt-1';

function sha256(t) { return crypto.createHash('sha256').update(String(t || '').replace(/\s+/g, ' ').trim()).digest('hex'); }

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-index-'));
  process.env.CTM_DATA_DIR = dir;
  db = require('../db');
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  assert.ok(db.getDbPath().startsWith(dir), `expected isolated DB, got ${db.getDbPath()}`);
  const d = db.getDb();
  seedV2(d, SID, [
    { role: 'user', text: 'first real prompt', timestamp: '2026-06-02T10:00:00Z', uuid: 'p1' },
    { role: 'assistant', text: 'an assistant answer (ignored)', timestamp: '2026-06-02T10:00:01Z', uuid: 'a1' },
    { role: 'user', text: 'second real prompt', timestamp: '2026-06-02T10:00:02Z', uuid: 'p2' },
    { role: 'user', text: 'excluded prompt', timestamp: '2026-06-02T10:00:03Z', uuid: 'p3' },
    { role: 'user', text: 'third real prompt', timestamp: '2026-06-02T10:00:04Z', uuid: 'p4' },
  ]);
});

after(() => {
  try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('loads only user prompts, in order, with a summary', () => {
  const { messages, summary, userPromptTailIdentityKeys } = computeUserPromptIndex(db.getDb(), { sourceIds: [SID] });
  assert.deepEqual(messages.map(m => m.text), ['first real prompt', 'second real prompt', 'excluded prompt', 'third real prompt']);
  assert.ok(messages.every(m => m.role === 'user'), 'assistant rows excluded');
  assert.equal(summary.userPromptCount, 4);
  assert.equal(summary.lastPromptPreview, 'third real prompt');
  assert.ok(summary.promptFingerprint, 'has a fingerprint');
  assert.equal(userPromptTailIdentityKeys.length, messages.length,
    'worker result carries bounded identities for durable user-tail dedupe');
  assert.equal(new Set(userPromptTailIdentityKeys).size, userPromptTailIdentityKeys.length);
});

test('applies exclusion rows (exact role+ts+hash and text-only)', () => {
  const exclusionRows = [{ role: 'user', text_hash: sha256('excluded prompt'), timestamp: '2026-06-02T10:00:03.000Z' }];
  const { messages, summary } = computeUserPromptIndex(db.getDb(), { sourceIds: [SID], exclusionRows });
  assert.deepEqual(messages.map(m => m.text), ['first real prompt', 'second real prompt', 'third real prompt'], 'excluded prompt dropped');
  assert.equal(summary.userPromptCount, 3);
});

test('a read-only connection yields IDENTICAL output to the live connection (off-thread parity)', () => {
  const exclusionRows = [{ role: 'user', text_hash: sha256('excluded prompt'), timestamp: '' }];
  const inputs = { sourceIds: [SID], exclusionRows, filterCodexSynthetic: false };
  const live = computeUserPromptIndex(db.getDb(), inputs);
  const Database = loadSqliteDriver({ source: 'test' });
  const ro = new Database(db.getDbPath(), { readonly: true, fileMustExist: true });
  try {
    ro.pragma('busy_timeout = 5000');
    const off = computeUserPromptIndex(ro, inputs);
    assert.deepEqual(off.messages.map(m => m.text), live.messages.map(m => m.text), 'same messages');
    assert.equal(off.summary.promptFingerprint, live.summary.promptFingerprint, 'same fingerprint');
  } finally {
    try { ro.close(); } catch {}
  }
});

test('empty / unknown session returns an empty result (not a throw)', () => {
  const r = computeUserPromptIndex(db.getDb(), { sourceIds: ['nope'] });
  assert.deepEqual(r.messages, []);
  assert.equal(r.summary.userPromptCount, 0);
  assert.equal(r.summary.cacheAvailable, false);
});

test('dedups re-imported copies by content+timestamp, even with fresh message_uuids', () => {
  // Dedup by (timestamp + text): a re-imported copy of a prompt carries a NEW
  // message_uuid (so uuid can't dedup them) but the SAME original timestamp, and the copies
  // collapse. Here S2 re-copies S1's two prompts under different uuids + adds one.
  const d = db.getDb();
  const S1 = 'resume-a';
  const S2 = 'resume-b';
  seedV2(d, S1, [
    { role: 'user', text: 'p one', timestamp: '2026-06-03T10:00:00Z', uuid: 'uuid-a1' },
    { role: 'user', text: 'p two', timestamp: '2026-06-03T10:00:01Z', uuid: 'uuid-a2' },
  ]);
  seedV2(d, S2, [
    { role: 'user', text: 'p one', timestamp: '2026-06-03T10:00:00Z', uuid: 'uuid-b1' },
    { role: 'user', text: 'p two', timestamp: '2026-06-03T10:00:01Z', uuid: 'uuid-b2' },
    { role: 'user', text: 'p three', timestamp: '2026-06-03T10:00:02Z', uuid: 'uuid-b3' },
  ]);
  const { messages, summary } = computeUserPromptIndex(d, { sourceIds: [S1, S2] });
  assert.deepEqual(messages.map(m => m.text), ['p one', 'p two', 'p three'], 'each prompt once, not 5');
  assert.equal(summary.userPromptCount, 3);
});

test('preserves a legitimately re-sent prompt (same text, different timestamp)', () => {
  const d = db.getDb();
  const S = 'repeat-1';
  seedV2(d, S, [
    { role: 'user', text: 'continue', timestamp: '2026-06-06T10:00:00Z', uuid: 'r-1' },
    { role: 'user', text: 'continue', timestamp: '2026-06-06T10:05:00Z', uuid: 'r-2' },
  ]);
  const { messages } = computeUserPromptIndex(d, { sourceIds: [S] });
  assert.deepEqual(messages.map(m => m.text), ['continue', 'continue'], 'distinct-timestamp repeats kept');
});

test('strips system-injected blocks and bounds length in the returned messages (client-visible preview)', () => {
  // The client keeps only the first meaningful line, after stripping <system-reminder>-style
  // blocks. We strip the same blocks server-side so the retained/shipped text is a bounded
  // preview instead of a multi-KB body — the OOM driver — while staying byte-identical to render.
  const d = db.getDb();
  const S = 'preview-1';
  const bulky = '<system-reminder>' + 'x'.repeat(50000) + '</system-reminder>\nactual user question here';
  seedV2(d, S, [
    { role: 'user', text: bulky, timestamp: '2026-06-04T10:00:00Z', uuid: 'pv-1' },
  ]);
  const { messages, summary } = computeUserPromptIndex(d, { sourceIds: [S] });
  assert.equal(messages.length, 1);
  assert.ok(messages[0].text.length < 500, `preview bounded, got ${messages[0].text.length} chars`);
  assert.ok(messages[0].text.includes('actual user question here'), 'kept the real prompt text');
  assert.ok(!/x{100}/.test(messages[0].text), 'dropped the 50KB system-reminder block');
  assert.ok(summary.promptFingerprint, 'fingerprint still computed (over full text)');
});

test('caps a pathological session at maxRows (most-recent kept) and flags capped', () => {
  const d = db.getDb();
  const S = 'huge-1';
  seedV2(d, S, Array.from({ length: 30 }, (_, i) => ({
    role: 'user',
    text: 'prompt ' + i,
    timestamp: '2026-06-05T10:00:' + String(i).padStart(2, '0') + 'Z',
    uuid: 'h-' + i,
  })));
  const { messages, capped, rowCount } = computeUserPromptIndex(d, { sourceIds: [S], maxRows: 10 });
  assert.equal(messages.length, 10, 'capped to maxRows');
  assert.equal(capped, true, 'capped flag set for logging');
  assert.equal(rowCount, 10);
  assert.equal(messages[messages.length - 1].text, 'prompt 29', 'keeps the newest prompt');
  assert.equal(messages[0].text, 'prompt 20', 'drops the oldest beyond the cap');
});

test('legacy fallback: reads session_messages when the row store is absent', () => {
  // Pre-row-store installs (and partially-migrated dev DBs) only have the legacy table. With
  // session_message_rows absent, the compute must transparently fall back to session_messages
  // (content/created_at columns) instead of throwing.
  const LID = 'legacy-1';
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prompt-legacy-'));
  const Database = loadSqliteDriver({ source: 'test' });
  const ld = new Database(path.join(isolated, 'legacy.db'));
  try {
    ld.exec(`CREATE TABLE session_messages (
      ctm_session_id TEXT, message_index INTEGER, role TEXT, content TEXT, created_at TEXT
    )`);
    const ins = ld.prepare('INSERT INTO session_messages (ctm_session_id, message_index, role, content, created_at) VALUES (?, ?, ?, ?, ?)');
    ins.run(LID, 0, 'user', 'legacy first', '2026-06-02T10:00:00Z');
    ins.run(LID, 1, 'assistant', 'ignored', '2026-06-02T10:00:01Z');
    ins.run(LID, 2, 'user', 'legacy second', '2026-06-02T10:00:02Z');
    const { messages, summary } = computeUserPromptIndex(ld, { sourceIds: [LID] });
    assert.deepEqual(messages.map(m => m.text), ['legacy first', 'legacy second'], 'fell back to legacy table');
    assert.equal(summary.userPromptCount, 2);
  } finally {
    try { ld.close(); } catch {}
    try { fs.rmSync(isolated, { recursive: true, force: true }); } catch {}
  }
});
