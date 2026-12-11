'use strict';

// lib/memda-transcript.js's appendRecord used to run existsSync + statSync +
// appendFileSync synchronously on the main thread for every stream part (server.js's
// _appendMemdaPart, called once per memda-progress event). Fix: a per-file serialized async
// appender (fs.promises.appendFile chained in strict FIFO order per file), with the offset
// computed synchronously from a cached size so the external contract -- appendRecord/
// appendPart/appendUserMessage/appendAssistantMessage return a plain
// {filePath, offset, bytes, record, uuid} object SYNCHRONOUSLY, not a Promise -- is
// unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const memdaTranscript = require('../lib/memda-transcript');
// @test-inputs: ../server.js ../server/

function memdaMainFunction(name, deps) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(text, name).text;
  assert.equal(typeof body, 'string');
  return new Function(...Object.keys(deps), body + `\nreturn ${name};`)(...Object.values(deps));
}

test('main Memda incomplete append receipt requests metadata refresh without synchronous source IO or guessed sizes', async () => {
  const calls = [];
  let sourceCalls = 0;
  const run = memdaMainFunction('_recordMemdaTranscriptAppend', {
    memdaActivityRecency: require('../lib/memda-activity-recency'), broadcastToAll: () => {},
    transcriptSource: { statTranscriptOrThrowSync: () => { sourceCalls += 1; return { size: 999 }; } },
    _refreshMemdaSessionIndex: async (...args) => { calls.push(args); },
  });
  const session = { id: 'w', type: 'memda', jsonlPath: '/w.jsonl', _memdaTranscriptFileSize: 12, _memdaTranscriptModifiedAt: 'old' };
  const receipt = { filePath: '/w.jsonl', record: { type: 'memda_part', timestamp: '2026-10-01T00:00:00Z' } };
  assert.equal(run(session, receipt), receipt);
  assert.equal(sourceCalls, 0);
  assert.equal(session._memdaTranscriptFileSize, 12);
  assert.equal(session._memdaTranscriptModifiedAt, 'old');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], session);
  run(session, { ...receipt, offset: 12, bytes: 20 });
  assert.equal(session._memdaTranscriptFileSize, 32);
  assert.equal(calls.length, 1, 'exact append offsets need no stat refresh');
});

function memdaIndexHarness({ session, owner = session, read, write, upsert } = {}) {
  const sessions = new Map();
  if (owner) sessions.set(session.id, owner);
  const calls = [];
  const errors = [];
  const run = memdaMainFunction('_refreshMemdaSessionIndex', {
    sessions, getSession: (id) => sessions.get(id), HOSTNAME: 'test-host',
    // Sibling helper of the extracted function in the composed server source (31-resolve-memda):
    // the `new Function` wrapper receives only the free variables named in this object, so the
    // `agentSessionId` mint its fallback reaches for must be supplied. In tools the pair is the
    // identity, so this is exactly the old `memda-<id>` literal (packages/shared/session-id.js).
    _memdaAgentSessionId: (id) => `memda-${id}`,
    _mainTranscriptReads: { statPaths: async (paths) => { calls.push(['stat', paths]); return read ? read(paths) : new Map([[session.jsonlPath, { exists: true, state: 'plain', size: 90, mtimeMs: 1000.6 }]]); } },
    _runCtmDbWorkerOp: async (op, payload) => { calls.push(['metadata', op, payload]); if (write) await write(payload); },
    dbModule: { upsertSession: async (id, payload) => { calls.push(['upsert', id, payload]); if (upsert) await upsert(payload); } },
    transcriptSource: { statTranscriptOrThrow: async () => { assert.fail('source reads belong in read pool'); } },
    console: { error: (...args) => errors.push(args) },
  });
  return { run, sessions, calls, errors };
}

test('main Memda metadata-only refresh preserves durable counts/title and publishes only after owner completion', async () => {
  const session = { id: 'w', type: 'memda', jsonlPath: '/w.jsonl', agentSessionId: 'agent-w', chatSessionId: 'chat-w', title: 'User title', userMsgCount: 7, firstMessage: 'First', _memdaTranscriptFileSize: 12 };
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = memdaIndexHarness({ session, write: async () => pending });
  const request = h.run(session);
  try {
    assert.equal(h.calls.length, 1, 'metadata-only mode starts a worker stat immediately');
    await Promise.resolve(); await Promise.resolve();
    assert.equal(session._memdaTranscriptFileSize, 12);
    release();
    await request;
    const write = h.calls.find((c) => c[0] === 'metadata');
    assert.deepEqual(write.slice(1), ['updateAgentSessionFileMetadata', { sessionId: 'agent-w', fileSize: 90, modifiedAt: new Date(1001).toISOString() }]);
    assert.equal(h.calls.some((c) => c[0] === 'upsert'), false);
    assert.equal(session._memdaTranscriptFileSize, 90);
    assert.equal(session.title, 'User title');
    assert.equal(session.userMsgCount, 7);
    assert.equal(session.firstMessage, 'First');
  } finally { release(); await request; }
});

test('main Memda index refresh rejects stale identity/path/map owners before write and before publication', async () => {
  for (const mutate of [
    (session) => { session.jsonlPath = '/other.jsonl'; },
    (session) => { session.agentSessionId = 'other-agent'; },
    (session) => { session.chatSessionId = 'other-chat'; },
    (session) => { session._memdaTranscriptRevision = 1; },
    (session, sessions) => { sessions.delete(session.id); },
    (session, sessions) => { sessions.set(session.id, { ...session }); },
  ]) {
    const session = { id: 'w', type: 'memda', jsonlPath: '/w.jsonl', agentSessionId: 'a', chatSessionId: 'c', _memdaTranscriptFileSize: 12 };
    let release;
    const result = new Promise((resolve) => { release = resolve; });
    const h = memdaIndexHarness({ session, read: () => result });
    const request = h.run(session);
    try {
      assert.equal(h.calls.length, 1);
      mutate(session, h.sessions);
      release(new Map([['/w.jsonl', { exists: true, state: 'plain', size: 90, mtimeMs: 1000 }]]));
      await request;
      assert.equal(h.calls.length, 1, 'stale worker metadata cannot initiate a DB write');
      assert.equal(session._memdaTranscriptFileSize, 12);
    } finally { release(null); await request; }
  }
  const session = { id: 'w', type: 'memda', jsonlPath: '/w.jsonl', _memdaTranscriptFileSize: 12 };
  const h = memdaIndexHarness({ session, write: async () => { h.sessions.set('w', { ...session }); } });
  await h.run(session);
  assert.equal(session._memdaTranscriptFileSize, 12, 'owner replacement during DB await cannot publish into an old object');
  const absent = memdaIndexHarness({ session, owner: null });
  await absent.run(session);
  assert.equal(session._memdaTranscriptFileSize, 90, 'a not-yet-registered object can remain absent through a valid completion');
  const revisionSession = { id: 'revision', type: 'memda', jsonlPath: '/revision.jsonl', _memdaTranscriptRevision: 1, _memdaTranscriptFileSize: 12 };
  const revised = memdaIndexHarness({ session: revisionSession, write: async () => {
    revisionSession._memdaTranscriptRevision += 1;
    revisionSession._memdaTranscriptFileSize = 130; // a concurrent exact receipt advanced the existing counter
  } });
  await revised.run(revisionSession);
  assert.equal(revisionSession._memdaTranscriptFileSize, 130, 'an append during owner completion fences off stale metadata publication');
});

test('main Memda full-history refresh retains upsert fields and unavailable/missing stats leave old metadata', async () => {
  const session = { id: 'w', type: 'memda', jsonlPath: '/w.jsonl', cwd: '/work', title: 'Title', userRenamed: true, model_id: 'model', _memdaTranscriptFileSize: 12 };
  const h = memdaIndexHarness({ session });
  await h.run(session, [{ role: 'user', content: 'First' }, { role: 'assistant', content: 'Answer' }, { role: 'user', content: 'Second' }]);
  const payload = h.calls.find((c) => c[0] === 'upsert')?.[2];
  assert.ok(payload, 'valid full-history metadata must reach the existing upsert');
  assert.equal(payload.userMsgCount, 2);
  assert.equal(payload.firstMessage, 'First');
  assert.equal(payload.title, 'Title');
  assert.equal(payload.titleStatus, 'user_renamed');
  assert.equal(payload.agentSessionId, 'memda-w');
  for (const result of [null, new Map([['/w.jsonl', { exists: false, state: 'missing' }]]), new Map([['/w.jsonl', { exists: false, state: 'error' }]])]) {
    session._memdaTranscriptFileSize = 12;
    const unavailable = memdaIndexHarness({ session, read: () => result });
    await unavailable.run(session);
    assert.equal(session._memdaTranscriptFileSize, 12);
    assert.equal(unavailable.calls.some((c) => c[0] !== 'stat'), false);
    assert.equal(unavailable.errors.length, 1);
  }
});

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('async append: appendRecord returns synchronously (not a Promise)', async () => {
  const dir = tmpDir('ctm-memda-append-sync-return-');
  try {
    const filePath = path.join(dir, 's.jsonl');
    const result = memdaTranscript.appendRecord(filePath, { type: 'x', uuid: 'u1' });
    assert.equal(typeof result.then, 'undefined', 'must not be a Promise/thenable');
    assert.equal(result.offset, 0);
    assert.equal(result.filePath, filePath);
    assert.equal(result.uuid, 'u1');
    await memdaTranscript.flushAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async append: 1,000 records across 4 files preserve strict per-file order and byte-exact content vs a sync baseline', async () => {
  const dir = tmpDir('ctm-memda-append-order-');
  try {
    const FILES = 4;
    const RECORDS_PER_FILE = 250; // 1,000 total across 4 files
    const asyncPaths = [];
    const syncPaths = [];
    const expectedPerFile = [];

    for (let f = 0; f < FILES; f++) {
      asyncPaths.push(path.join(dir, `async-${f}.jsonl`));
      syncPaths.push(path.join(dir, `sync-${f}.jsonl`));
      expectedPerFile.push([]);
    }

    // Interleave enqueues across all 4 files (never wait for one file's chain before
    // starting the next) to actually exercise per-file FIFO ordering under concurrency.
    for (let i = 0; i < RECORDS_PER_FILE; i++) {
      for (let f = 0; f < FILES; f++) {
        const record = { type: 'memda_part', uuid: `f${f}-r${i}`, seq: i };
        const asyncResult = memdaTranscript.appendRecord(asyncPaths[f], record);
        assert.equal(asyncResult.offset, expectedPerFile[f].reduce((n, r) => n + r.bytes, 0),
          `file ${f} record ${i}: offset must equal the cumulative bytes reserved so far`);
        expectedPerFile[f].push(asyncResult);
      }
    }

    await memdaTranscript.flushAll();

    for (let f = 0; f < FILES; f++) {
      // Sync baseline, built AFTER the async run completes (order/content should match
      // regardless of when the baseline itself is written).
      for (let i = 0; i < RECORDS_PER_FILE; i++) {
        fs.appendFileSync(syncPaths[f], JSON.stringify({ type: 'memda_part', uuid: `f${f}-r${i}`, seq: i }) + '\n', 'utf8');
      }
      const asyncContent = fs.readFileSync(asyncPaths[f], 'utf8');
      const syncContent = fs.readFileSync(syncPaths[f], 'utf8');
      assert.equal(asyncContent, syncContent, `file ${f}: async output must be byte-identical to the sync baseline`);
      const lines = asyncContent.trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(lines.map((l) => l.seq), Array.from({ length: RECORDS_PER_FILE }, (_, i) => i),
        `file ${f}: records must land in enqueue order, not interleaved with other files`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async append: cachedSize offsets match the real file size at every point', async () => {
  const dir = tmpDir('ctm-memda-append-cachedsize-');
  try {
    const filePath = path.join(dir, 's.jsonl');
    let cumulativeBytes = 0;
    for (let i = 0; i < 20; i++) {
      const result = memdaTranscript.appendRecord(filePath, { type: 'memda_part', uuid: `r${i}` });
      assert.equal(result.offset, cumulativeBytes);
      cumulativeBytes += result.bytes;
      assert.equal(memdaTranscript._internal.getCachedSize(filePath), cumulativeBytes,
        'cachedSize must be updated synchronously at enqueue time, before the write lands');
    }
    await memdaTranscript.flushAll();
    const stat = fs.statSync(filePath);
    assert.equal(stat.size, cumulativeBytes, 'once flushed, real file size must equal the tracked cachedSize');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async append: seeds cachedSize from the real (non-zero) size of a pre-existing file on first touch', async () => {
  const dir = tmpDir('ctm-memda-append-seed-');
  try {
    const filePath = path.join(dir, 's.jsonl');
    const preexisting = JSON.stringify({ type: 'session_meta', uuid: 'meta' }) + '\n';
    fs.writeFileSync(filePath, preexisting, 'utf8');
    memdaTranscript._internal.clearAppendState(filePath); // simulate a fresh process touching this path
    const result = memdaTranscript.appendRecord(filePath, { type: 'memda_part', uuid: 'r0' });
    assert.equal(result.offset, Buffer.byteLength(preexisting), 'offset must account for the pre-existing bytes on disk');
    await memdaTranscript.flushAll();
    const stat = fs.statSync(filePath);
    assert.equal(stat.size, Buffer.byteLength(preexisting) + result.bytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async append: flushAll drains all pending writes across every file', async () => {
  const dir = tmpDir('ctm-memda-append-flush-');
  try {
    const paths = [path.join(dir, 'a.jsonl'), path.join(dir, 'b.jsonl'), path.join(dir, 'c.jsonl')];
    for (const p of paths) {
      for (let i = 0; i < 10; i++) memdaTranscript.appendRecord(p, { type: 'memda_part', uuid: `${p}-${i}` });
    }
    await memdaTranscript.flushAll();
    for (const p of paths) {
      const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
      assert.equal(lines.length, 10);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('async append: an injected write failure is reported and does not break the chain for subsequent appends', async () => {
  const dir = tmpDir('ctm-memda-append-failure-');
  try {
    const filePath = path.join(dir, 's.jsonl');
    // First append succeeds and creates the file/queue.
    memdaTranscript.appendRecord(filePath, { type: 'memda_part', uuid: 'ok-1' });
    await memdaTranscript.flushAll();

    // Delete the containing directory so the NEXT queued fs.promises.appendFile rejects.
    const missingDir = path.join(dir, 'now-missing');
    fs.mkdirSync(missingDir);
    const missingPath = path.join(missingDir, 's.jsonl');
    memdaTranscript.appendRecord(missingPath, { type: 'memda_part', uuid: 'fail-1' });
    fs.rmSync(missingDir, { recursive: true, force: true });

    const originalConsoleError = console.error;
    const errors = [];
    console.error = (...args) => { errors.push(args.join(' ')); };
    try {
      await memdaTranscript.flushAll();
    } finally {
      console.error = originalConsoleError;
    }
    assert.ok(errors.some((line) => line.includes('[memda-transcript]')), 'the failure must be reported with the module prefix');

    // The chain for a DIFFERENT file must be completely unaffected.
    const otherPath = path.join(dir, 'other.jsonl');
    memdaTranscript.appendRecord(otherPath, { type: 'memda_part', uuid: 'still-works' });
    await memdaTranscript.flushAll();
    const rows = fs.readFileSync(otherPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].uuid, 'still-works');

    // And a SUBSEQUENT append to the SAME (now again valid) path must also still run.
    fs.mkdirSync(missingDir);
    memdaTranscript.appendRecord(missingPath, { type: 'memda_part', uuid: 'recovered' });
    await memdaTranscript.flushAll();
    const recoveredRows = fs.readFileSync(missingPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(recoveredRows[recoveredRows.length - 1].uuid, 'recovered');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flag CTM_TRANSCRIPT_ASYNC_APPEND=0 uses the synchronous append path (byte-identical body)', () => {
  process.env.CTM_TRANSCRIPT_ASYNC_APPEND = '0';
  const dir = tmpDir('ctm-memda-append-syncflag-');
  try {
    const filePath = path.join(dir, 's.jsonl');
    const result = memdaTranscript.appendRecord(filePath, { type: 'memda_part', uuid: 'r0' });
    // No flushAll() awaited -- if the write were async, this read would race it. The old
    // synchronous appendFileSync path guarantees the byte is already on disk here.
    const rows = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].uuid, 'r0');
    assert.equal(result.offset, 0);
  } finally {
    delete process.env.CTM_TRANSCRIPT_ASYNC_APPEND;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
