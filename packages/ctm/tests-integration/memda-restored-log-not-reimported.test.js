'use strict';

// A Memda session log the archiver restored is the same bytes on a NEW inode. The import
// ledger fingerprints dev, ino and birth time, so without a restamp the next pass sees a different source and re-imports the
// log from byte 0 (a new import generation). restampMemdaHistorySourceSync is the function restoreUnit's restamp calls for a
// Memda main member; with it the next pass is a no-op and the import adds 0 rows.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureMemdaHistoryCutoverV2, getMemdaHistoryCutoverV2 } = require('../lib/memda-history-cutover-v2');
const { migrateMemdaHistorySessionV2 } = require('../lib/memda-history-migrator-v2');
const { restampMemdaHistorySourceSync } = require('../lib/memda-history-restamp');
const { restampIdentity } = require('../lib/transcript-manifest-store');

const SESSION = 's1';
const ROWS = [
  { type: 'session_meta', provider: 'memda', sessionId: SESSION, uuid: 'm0' },
  { type: 'user', provider: 'memda', uuid: 'u1', parentUuid: null, timestamp: '2026-09-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'hello there' }] } },
  { type: 'assistant', provider: 'memda', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-09-01T00:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'general kenobi' }] } },
];

async function importedFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-restamp-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  const file = path.join(dir, `memda-${SESSION}.jsonl`);
  fs.writeFileSync(file, `${ROWS.map((row) => JSON.stringify(row)).join('\n')}\n`);
  let tick = 0;
  const pass = () => migrateMemdaHistorySessionV2({
    db, sessionId: SESSION, sourceId: `memda:${SESSION}`, filePath: file, parserVersion: 1, owner: 'restamp-test', nowMs: 1_700_000_000_000 + (tick += 1) * 1000,
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 4; i += 1) await pass();
  } finally {
    console.error = quiet;
  }
  const items = () => db.prepare('SELECT count(*) AS c FROM conversation_text_items_v2').get().c;
  const generation = () => getMemdaHistoryCutoverV2(db, SESSION).importGeneration;
  return { db, file, pass, items, generation };
}

// What restoreUnit does to the file: the same bytes, written to a new inode.
function restoreInPlace(file) {
  fs.copyFileSync(file, `${file}.restoring`);
  fs.rmSync(file);
  fs.renameSync(`${file}.restoring`, file);
}

async function quietly(fn) {
  const original = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = original; }
}

test('control: without a restamp a restored log is re-imported from byte 0 (a new import generation)', async (t) => {
  const { file, pass, generation } = await importedFixture(t);
  assert.equal(generation(), 1);
  const before = fs.statSync(file).ino;
  restoreInPlace(file);
  assert.notEqual(fs.statSync(file).ino, before, 'the restore produced a new inode');
  const result = await quietly(pass);
  assert.equal(result.action, 'activate', 'the ledger re-imports the log');
  assert.equal(generation(), 2);
});

test('with the restamp a restored log is not re-imported: the next pass adds nothing and the generation holds', async (t) => {
  const { db, file, pass, items, generation } = await importedFixture(t);
  const rowsBefore = items();
  assert.equal(rowsBefore, 2);
  restoreInPlace(file);

  const stamped = restampMemdaHistorySourceSync(db, file);
  assert.deepEqual(stamped, { sessions: 1, cursors: 1, generations: 1 });

  const result = await quietly(pass);
  assert.equal(result.action, 'noop');
  assert.equal(generation(), 1, 'no new import generation');
  assert.equal(items(), rowsBefore, 'the import added 0 rows');

  // The restored log keeps growing as normal: the next append behaves exactly as it does for a log that was never archived.
  const grow = (target) => fs.appendFileSync(target, `${JSON.stringify({ type: 'user', provider: 'memda', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-09-01T00:00:03Z', message: { role: 'user', content: [{ type: 'text', text: 'one more' }] } })}\n`);
  grow(file);
  const appended = await quietly(pass);
  const reference = await importedFixture(t);
  grow(reference.file);
  const referenceAppended = await quietly(reference.pass);
  assert.deepEqual([appended.action, generation(), items()], [referenceAppended.action, reference.generation(), reference.items()]);
  assert.equal(items(), rowsBefore + 1);
});

test('a log whose size no longer matches the verified import is left for the normal re-import path', async (t) => {
  const { db, file } = await importedFixture(t);
  restoreInPlace(file);
  fs.appendFileSync(file, `${JSON.stringify({ type: 'user', provider: 'memda', uuid: 'u2', message: { role: 'user', content: [{ type: 'text', text: 'grown while archived?' }] } })}\n`);
  assert.deepEqual(restampMemdaHistorySourceSync(db, file), { sessions: 0, cursors: 0, generations: 0 });
});

test('a path no import row names restamps nothing', async (t) => {
  const { db, file } = await importedFixture(t);
  assert.deepEqual(restampMemdaHistorySourceSync(db, `${file}.other`), { sessions: 0, cursors: 0, generations: 0 });
});

test('end to end: a Memda main entry restamped through restampIdentity (what restoreUnit passes) holds the import generation', async (t) => {
  const { db, file, pass, items, generation } = await importedFixture(t);
  restoreInPlace(file);
  const st = fs.statSync(file);
  const out = restampIdentity(db, [{
    path: file, dev: String(st.dev), ino: String(st.ino), size: st.size, mtimeMs: st.mtimeMs,
    provider: 'memda', agentSessionId: `memda-${SESSION}`, memberKind: 'main',
  }]);
  assert.equal(out.memdaSessions, 1);
  const result = await quietly(pass);
  assert.equal(result.action, 'noop');
  assert.equal(generation(), 1);
  assert.equal(items(), 2);
});
