'use strict';

// The `session-relink` job must adopt a compaction-forked
// successor even when it is not being written right now. Claude Code 2.1.330 /compact mints a NEW
// provider session file whose top-level sessionId is the new id and which names its predecessor only
// in a top-level `forkedFrom.sessionId` field. The 120 s freshness gate (a heuristic match is only
// trustworthy for the file currently being written) must be bypassed ONLY for that explicit link.
// Pattern: tests-integration/r4-6-relink-batched-stat.test.js.
//
// These are the repro cases: they fail on the base commit (freshness gate, then
// lineage refusal) and pass after the fix. The meta-test proves the gate still refuses a
// heuristic (no forkedFrom) and never spends a prefix read on a candidate born before the current file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { registerSessionJobs } = require('../lib/session-jobs');
const { Scheduler } = require('../lib/scheduler');
const { parseSessionDisplayMetadata } = require('../lib/session-display-metadata');
const { classifySessionStandup } = require('../lib/session-standup');

function mkProj() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relink-fork-'));
}

// A Claude JSONL whose first three rows carry no slug (the scanner walks past them), then a
// compact_boundary row and a user row carrying the top-level `forkedFrom.sessionId` link the
// provider writes on a compaction fork. `forkedFrom` is omitted for a root conversation.
function writeJsonl(dir, id, { forkedFrom = null, cwd, mtimeAgoMs = 0 } = {}) {
  const p = path.join(dir, `${id}.jsonl`);
  const rows = [
    { type: 'file-history-snapshot', sessionId: id, cwd },
    { type: 'summary', sessionId: id, cwd },
    { type: 'system', subtype: 'info', sessionId: id, cwd },
  ];
  const forkRow = { type: 'system', subtype: 'compact_boundary', sessionId: id, cwd, timestamp: new Date().toISOString() };
  if (forkedFrom) forkRow.forkedFrom = { sessionId: forkedFrom, messageUuid: `m-${id}` };
  rows.push(forkRow);
  const userRow = { type: 'user', sessionId: id, cwd, uuid: `u-${id}`, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } };
  if (forkedFrom) userRow.forkedFrom = { sessionId: forkedFrom, messageUuid: `m-${id}` };
  rows.push(userRow);
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  if (mtimeAgoMs > 0) { const t = new Date(Date.now() - mtimeAgoMs); fs.utimesSync(p, t, t); }
  return p;
}

function memDb(tabId, rootAgentId) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, slug TEXT, created_at TEXT
  );`);
  db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, slug, created_at) VALUES (?,?,?,?)')
    .run(rootAgentId, tabId, '', '2026-01-01T00:00:00Z');
  return db;
}

function makeHarness({ statFilesOffThread, sessionsEntries, db, upsertSessionImpl }) {
  const scheduler = new Scheduler();
  const sessions = new Map(sessionsEntries);
  const ownerMutations = [];
  const dbModule = {
    getDb: () => db,
    getDomainDb: () => db,
    updateStartupTaskClaudeSession: (...args) => { ownerMutations.push(['updateStartupTaskClaudeSession', args]); },
    // Mirror the real write: an agent_sessions row linking the new provider id to this tab, which is
    // what makes the next tick's `knownAgentIdsForTab` grow along the chain.
    upsertSession: upsertSessionImpl || ((id, fields) => {
      ownerMutations.push(['upsertSession', [id, fields]]);
      db.prepare('INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, slug, created_at) VALUES (?,?,?,?)')
        .run(fields.agentSessionId, id, '', new Date().toISOString());
    }),
    getSessionTitleNew: () => null,
    setSessionTitleNew: (...args) => { ownerMutations.push(['setSessionTitleNew', args]); },
  };
  registerSessionJobs(scheduler, {
    dbModule,
    parseSessionFile: () => ({}),
    getAllSessionFilesAsync: async () => [],
    encodeProjectEntry: () => '',
    decodeProjectEntry: () => '',
    sessions,
    broadcastSessionList: () => {},
    runAutoTitleGeneration: async () => {},
    healStartupTaskSessionIds: () => {},
    sessionIntegrity: { runIntegrityCheck: () => ({}) },
    getAllSessionFiles: () => [],
    telemetry: { track: () => {} },
    syncCodingSessionModels: () => {},
    statFilesOffThread,
    isRestoreInProgress: () => false,
    getServerStartedAt: () => Date.now() - 10 * 60 * 1000, // past both grace windows
  });
  return { scheduler, sessions, ownerMutations, job: scheduler._jobs.get('session-relink') };
}

// One batched off-thread stat backed by real fs.stat (async) — records call count + paths.
function recordingStatFiles(calls) {
  return async (paths) => {
    calls.push([...paths]);
    const m = new Map();
    for (const p of paths) {
      try {
        const st = await fs.promises.stat(p);
        m.set(p, { path: p, exists: true, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || 0 });
      } catch {
        m.set(p, { path: p, exists: false, size: 0, mtimeMs: 0, birthtimeMs: 0 });
      }
    }
    return m;
  };
}

function makeSession({ cwd, currentId, dir }) {
  return {
    cmd: 'claude', type: 'pty', cwd,
    createdAt: Date.now() - 60 * 60_000,
    _claudeSessionId: currentId, _claudeProjectDir: dir,
  };
}

test('a non-fresh compaction-forked successor relinks (repro)', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-a';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a1';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b1';
  const cwd = '/tmp/ac2a-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 5 * 60_000 });                       // current, quiet >60s
  writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 10 * 60_000 });   // non-fresh successor
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job, ownerMutations } = makeHarness({
    statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db,
  });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 1, 'the forked successor must relink despite being non-fresh');
  assert.equal(session._claudeSessionId, newId, 'in-memory session id moves to the successor');
  const upsert = ownerMutations.find(([name]) => name === 'upsertSession');
  assert.ok(upsert, 'relink persists through upsertSession');
  assert.equal(upsert[1][1].agentSessionId, newId);
  assert.equal(upsert[1][1].jsonlPath, path.join(dir, `${newId}.jsonl`));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a fresh forked successor also relinks', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-b';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a2';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b2';
  const cwd = '/tmp/ac2b-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 5 * 60_000 });
  writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 30_000 });       // fresh
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job } = makeHarness({ statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 1);
  assert.equal(session._claudeSessionId, newId);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('after relink the payload source follows the new file (jsonl_path + mtime)', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-c';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a3';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b3';
  const cwd = '/tmp/ac2c-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 5 * 60_000 });
  const newMtimeMs = Date.now() - 10 * 60_000;
  const newPath = writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 10 * 60_000 });
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job, ownerMutations } = makeHarness({
    statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db,
  });

  await job.descriptor.run();
  const upsert = ownerMutations.find(([name]) => name === 'upsertSession');
  assert.ok(upsert, 'relink writes the new jsonl_path + agent_session_id for the tab row');
  assert.equal(upsert[1][1].jsonlPath, newPath);

  // The narrowest function that derives `fileModifiedAt` from a row's jsonl path is
  // lib/session-display-metadata.js#parseSessionDisplayMetadata (fileStat.mtime -> modifiedAt /
  // fileModifiedAt). server/parts/44-session-payload.js#_activeSessionFileInfo feeds that value to
  // the session payload, and lib/session-standup.js#latestActivity (its `_private` export) turns it
  // into the phone's "Xh ago" label. With the row repointed, that value is the NEW file's mtime.
  const meta = await parseSessionDisplayMetadata(newPath, cwd, '', { db: null });
  assert.equal(meta.fileModifiedAt, new Date(newMtimeMs).toISOString(),
    'fileModifiedAt is derived from the new file, not the frozen pre-compaction file');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an import-created row for the successor with no live owner does not block relink', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-d';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a4';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b4';
  const cwd = '/tmp/ac2d-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 5 * 60_000 });
  writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 10 * 60_000 });
  const db = memDb(tab, oldId);
  // The import indexed the new file as its own untitled row: ctm_session_id == the new provider id,
  // and no live tab owns it.
  db.prepare('INSERT OR REPLACE INTO agent_sessions (agent_session_id, ctm_session_id, slug, created_at) VALUES (?,?,?,?)')
    .run(newId, newId, '', '2026-12-06T00:00:00Z');
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job } = makeHarness({ statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 1, 'an unowned import row for the successor is reclaimable, not a cross-tab block');
  assert.equal(session._claudeSessionId, newId);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a non-fresh candidate without forkedFrom is still skipped', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-e1';
  const curId = 'cccccccc-0000-4000-8000-0000000000c1';
  const candId = 'dddddddd-0000-4000-8000-0000000000d1';
  const cwd = '/tmp/ac2e-cwd';
  writeJsonl(dir, curId, { cwd, mtimeAgoMs: 5 * 60_000 });
  writeJsonl(dir, candId, { cwd, mtimeAgoMs: 10 * 60_000 }); // no forkedFrom, born after current
  const db = memDb(tab, curId);
  const session = makeSession({ cwd, currentId: curId, dir });
  const { job } = makeHarness({ statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 0, 'the freshness gate is unchanged for a heuristic candidate');
  assert.equal(session._claudeSessionId, curId);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a candidate born before the current file is never prefix-read', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-e2';
  const curId = 'cccccccc-0000-4000-8000-0000000000c2';
  const candId = 'dddddddd-0000-4000-8000-0000000000d2';
  const cwd = '/tmp/ac2e2-cwd';
  const curPath = writeJsonl(dir, curId, { cwd, mtimeAgoMs: 5 * 60_000 });
  const candPath = writeJsonl(dir, candId, { cwd, forkedFrom: curId, mtimeAgoMs: 10 * 60_000 });
  const db = memDb(tab, curId);
  const session = makeSession({ cwd, currentId: curId, dir });
  const base = Date.now();
  // Synthetic stat: the candidate is non-fresh AND born BEFORE the current file. It must
  // never be prefix-read (its content cannot be a successor of the current file).
  const statFilesOffThread = async (paths) => {
    const m = new Map();
    for (const p of paths) {
      if (p === curPath) m.set(p, { path: p, exists: true, size: 1, mtimeMs: base - 5 * 60_000, birthtimeMs: base });
      else if (p === candPath) m.set(p, { path: p, exists: true, size: 1, mtimeMs: base - 10 * 60_000, birthtimeMs: base - 60_000 });
      else m.set(p, { path: p, exists: true, size: 1, mtimeMs: base, birthtimeMs: base });
    }
    return m;
  };
  const { job } = makeHarness({ statFilesOffThread, sessionsEntries: [[tab, session]], db });

  const originalOpen = fs.promises.open;
  const opened = [];
  fs.promises.open = async (p, ...rest) => { opened.push(String(p)); return originalOpen(p, ...rest); };
  let result;
  try { result = await job.descriptor.run(); } finally { fs.promises.open = originalOpen; }

  assert.equal(result.relinked, 0);
  assert.equal(opened.filter((p) => p === candPath).length, 0, 'a pre-current candidate is never prefix-read');
  assert.equal(session._claudeSessionId, curId);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('chain A->B->C — after two ticks the tab is on C', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-f';
  const aId = 'aaaaaaaa-0000-4000-8000-0000000000f1';
  const bId = 'bbbbbbbb-0000-4000-8000-0000000000f2';
  const cId = 'cccccccc-0000-4000-8000-0000000000f3';
  const cwd = '/tmp/ac2f-cwd';
  writeJsonl(dir, aId, { cwd, mtimeAgoMs: 30 * 60_000 });
  writeJsonl(dir, bId, { cwd, forkedFrom: aId, mtimeAgoMs: 20 * 60_000 });
  writeJsonl(dir, cId, { cwd, forkedFrom: bId, mtimeAgoMs: 10 * 60_000 });
  const db = memDb(tab, aId);
  const session = makeSession({ cwd, currentId: aId, dir });
  const { job } = makeHarness({ statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db });

  await job.descriptor.run();
  assert.equal(session._claudeSessionId, bId, 'tick 1 adopts B (forked from the known A)');
  await job.descriptor.run();
  assert.equal(session._claudeSessionId, cId, 'tick 2 adopts C (forked from the now-known B)');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- The relink must carry the successor file's metadata with the repoint. ---

test('relink writes the successor file mtime + size onto the tab row (phone Status age source)', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-g';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a5';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b5';
  const cwd = '/tmp/ac4a-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 40 * 60_000 });                 // frozen pre-compaction file
  const newPath = writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 5 * 60_000 }); // non-fresh successor
  const st = fs.statSync(newPath);                                          // the exact mtime/size the stat map will read
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job, ownerMutations } = makeHarness({
    statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db,
  });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 1);

  const upsert = ownerMutations.find(([name]) => name === 'upsertSession');
  assert.ok(upsert, 'relink persists through upsertSession');
  const fields = upsert[1][1];
  assert.equal(fields.jsonlPath, newPath);
  // FAILS BEFORE FIX: the pre-fix relink wrote only agentSessionId + jsonlPath, so the row kept the
  // frozen old file's modified_at/file_size and the phone Status row rendered the old file's age.
  assert.equal(fields.modifiedAt, new Date(Math.round(st.mtimeMs)).toISOString(),
    'the relink writes the NEW file mtime, not the frozen pre-compaction one');
  assert.equal(fields.fileSize, st.size, 'the relink writes the NEW file size');

  // The phone Status row's age is classifySessionStandup(...).lastActivity — the MAX over
  // session.modifiedAt / fileModifiedAt / createdAt (lib/session-standup.js latestActivity). With the
  // row's modified_at now the new file's mtime, a tab created long before the fork renders the NEW
  // file's age, never createdAt.
  const card = classifySessionStandup(
    { id: tab, createdAt: session.createdAt, modifiedAt: fields.modifiedAt, fileModifiedAt: fields.modifiedAt },
    {}, Date.now(),
  );
  assert.equal(card.lastActivity, fields.modifiedAt);
  assert.ok(Date.parse(card.lastActivity) > session.createdAt, 'age anchor is newer than the tab createdAt');

  // The in-memory lightweight-payload cache still holds the pre-relink row; the relink overwrites it
  // with the successor's metadata so the very next payload does not wait out the 2 s TTL.
  assert.equal(session._fileInfoPayloadCache?.value?.modifiedAt, fields.modifiedAt);
  assert.equal(session._fileInfoPayloadCache?.value?.filePath, newPath);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a FRESH successor (no forkedFrom gate) also carries its mtime + size on relink', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-h';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a6';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b6';
  const cwd = '/tmp/ac4b-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 40 * 60_000 });
  const newPath = writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 30_000 }); // fresh → 120 s heuristic path
  const st = fs.statSync(newPath);
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job, ownerMutations } = makeHarness({
    statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db,
  });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 1, 'a fresh newer candidate relinks via the 120 s gate');
  const fields = ownerMutations.find(([name]) => name === 'upsertSession')[1][1];
  assert.equal(fields.fileSize, st.size, 'the fresh-path relink writes the new file size');
  assert.equal(fields.modifiedAt, new Date(Math.round(st.mtimeMs)).toISOString(), 'the fresh-path relink writes the new file mtime');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the phone Status age follows modifiedAt (the relinked value), not createdAt', () => {
  const createdAt = Date.parse('2026-11-01T00:00:00Z');
  const oldFileMtime = '2026-12-01T00:00:00Z';
  const newFileMtime = '2026-12-06T10:00:00Z';
  const now = Date.parse('2026-12-06T10:05:00Z');
  // Before the fix the row's modified_at still described the old file ⇒ the label pinned the old age.
  const before = classifySessionStandup({ id: 't', createdAt, modifiedAt: oldFileMtime, fileModifiedAt: oldFileMtime }, {}, now);
  const after = classifySessionStandup({ id: 't', createdAt, modifiedAt: newFileMtime, fileModifiedAt: newFileMtime }, {}, now);
  assert.equal(before.lastActivity, new Date(oldFileMtime).toISOString());
  assert.equal(after.lastActivity, new Date(newFileMtime).toISOString());
  assert.notEqual(before.lastActivity, after.lastActivity);
});

test('a cross-tab race on the relink upsert rolls back and writes no payload cache', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-i';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a7';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b7';
  const cwd = '/tmp/ac4d-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 40 * 60_000 });
  writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 5 * 60_000 });
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  const { job } = makeHarness({
    statFilesOffThread: recordingStatFiles([]), sessionsEntries: [[tab, session]], db,
    upsertSessionImpl: () => { const e = new Error('claimed'); e.code = 'E_CROSS_TAB_CLAIM'; e.existingCtmSessionId = 'other-tab'; throw e; },
  });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 0, 'a lost race does not count as a relink');
  assert.equal(session._claudeSessionId, oldId, 'the in-memory id is rolled back');
  assert.equal(session._fileInfoPayloadCache, undefined, 'no payload cache is written when the upsert did not commit');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a successor stat whose mtimeMs is not a finite number still relinks, and writes no derived timestamp', async () => {
  const dir = mkProj();
  const tab = 'ctm-fork-j';
  const oldId = 'aaaaaaaa-0000-4000-8000-0000000000a8';
  const newId = 'bbbbbbbb-0000-4000-8000-0000000000b8';
  const cwd = '/tmp/ac4e-cwd';
  writeJsonl(dir, oldId, { cwd, mtimeAgoMs: 40 * 60_000 });
  const newPath = writeJsonl(dir, newId, { cwd, forkedFrom: oldId, mtimeAgoMs: 5 * 60_000 });
  const db = memDb(tab, oldId);
  const session = makeSession({ cwd, currentId: oldId, dir });
  // The candidate stat crosses the off-thread boundary; a numeric STRING still wins the
  // `fstat.mtimeMs > newerMtime` comparison by coercion, so the guard — not the comparison — is what
  // keeps `new Date(Math.round(<non-number>)).toISOString()` from writing a bogus timestamp (and from
  // throwing Invalid time value out of the whole per-tab scan).
  const statFilesOffThread = async (paths) => {
    const inner = await recordingStatFiles([])(paths);
    inner.set(newPath, { ...inner.get(newPath), mtimeMs: String(Math.round(inner.get(newPath).mtimeMs)) });
    return inner;
  };
  const { job, ownerMutations } = makeHarness({ statFilesOffThread, sessionsEntries: [[tab, session]], db });

  const result = await job.descriptor.run();
  assert.equal(result.relinked, 1, 'the repoint still happens');
  const fields = ownerMutations.find(([name]) => name === 'upsertSession')[1][1];
  assert.equal(fields.agentSessionId, newId, 'the row still moves to the successor');
  assert.equal(fields.jsonlPath, newPath);
  assert.equal(fields.modifiedAt, undefined, 'no timestamp is derived from a non-numeric mtime');
  assert.equal(fields.fileSize, undefined);
  assert.equal(session._fileInfoPayloadCache, undefined, 'and no payload cache is primed from it');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
