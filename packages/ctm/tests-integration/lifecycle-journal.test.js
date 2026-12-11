'use strict';

// Unit tests for the low-level JSONL line-appender/reader shared by
// memda-supervisor.js (memda-lifecycle-<tag>.jsonl) and server.js's boot
// sequence (ctm-lifecycle.jsonl). All paths are tmpdir-scoped — never the
// real ~/.memda.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { appendLifecycleLine, readLastLifecycleLine, DEFAULT_MAX_BYTES } = require('../lib/lifecycle-journal');
const sessionCloseJournal = require('../lib/session-close-journal');

test('appendLifecycleLine creates the directory and appends one JSON line per call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-journal-append-'));
  try {
    const filePath = path.join(dir, 'nested', 'memda-lifecycle-unit.jsonl');
    assert.equal(appendLifecycleLine(filePath, { event: 'spawn', pid: 1 }), true);
    assert.equal(appendLifecycleLine(filePath, { event: 'exit', pid: 1 }), true);

    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0], { event: 'spawn', pid: 1 });
    assert.deepEqual(lines[1], { event: 'exit', pid: 1 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appendLifecycleLine rotates to .1 (single rotation) once the file is at/over the size cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-journal-rotate-'));
  try {
    const filePath = path.join(dir, 'memda-lifecycle-unit.jsonl');
    fs.writeFileSync(filePath, 'x'.repeat(2048));
    fs.writeFileSync(`${filePath}.1`, 'stale-previous-generation');

    assert.equal(appendLifecycleLine(filePath, { event: 'spawn' }, { maxBytes: 1024 }), true);

    // The oversized file became `.1` (clobbering the stale one); a fresh file
    // holds only the new line.
    assert.equal(fs.readFileSync(`${filePath}.1`, 'utf8'), 'x'.repeat(2048));
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { event: 'spawn' });

    // A second rotation clobbers `.1` again rather than growing a `.2`.
    fs.writeFileSync(filePath, 'y'.repeat(2048));
    assert.equal(appendLifecycleLine(filePath, { event: 'exit' }, { maxBytes: 1024 }), true);
    assert.equal(fs.readFileSync(`${filePath}.1`, 'utf8'), 'y'.repeat(2048));
    assert.equal(fs.existsSync(`${filePath}.2`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appendLifecycleLine never throws on a write failure and returns false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-journal-fail-'));
  try {
    const filePath = path.join(dir, 'memda-lifecycle-unit.jsonl');
    const throwingFs = {
      mkdirSync() { throw new Error('boom: read-only filesystem'); },
      statSync: fs.statSync,
      unlinkSync: fs.unlinkSync,
      renameSync: fs.renameSync,
      appendFileSync: fs.appendFileSync,
    };
    assert.doesNotThrow(() => {
      const ok = appendLifecycleLine(filePath, { event: 'spawn' }, { fsModule: throwingFs });
      assert.equal(ok, false);
    });
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLastLifecycleLine returns the last complete JSON line, tolerating a bounded tail read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-journal-read-'));
  try {
    const filePath = path.join(dir, 'memda-lifecycle-unit.jsonl');
    fs.writeFileSync(filePath, [
      JSON.stringify({ event: 'spawn', pid: 1 }),
      JSON.stringify({ event: 'ready', pid: 1 }),
      JSON.stringify({ event: 'exit', pid: 1, exit_code: 9, signal: null }),
    ].join('\n') + '\n');

    const last = readLastLifecycleLine(filePath);
    assert.deepEqual(last, { event: 'exit', pid: 1, exit_code: 9, signal: null });

    // A tiny tailBytes still finds the last line as long as it fits.
    const lastTight = readLastLifecycleLine(filePath, { tailBytes: 64 });
    assert.deepEqual(lastTight, { event: 'exit', pid: 1, exit_code: 9, signal: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLastLifecycleLine returns null for a missing, empty, or unparseable file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-journal-read-missing-'));
  try {
    assert.equal(readLastLifecycleLine(path.join(dir, 'does-not-exist.jsonl')), null);

    const emptyPath = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(emptyPath, '');
    assert.equal(readLastLifecycleLine(emptyPath), null);

    const garbagePath = path.join(dir, 'garbage.jsonl');
    fs.writeFileSync(garbagePath, 'not json at all\n');
    assert.equal(readLastLifecycleLine(garbagePath), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DEFAULT_MAX_BYTES matches the 8 MiB single-rotation cap from the brief', () => {
  assert.equal(DEFAULT_MAX_BYTES, 8 * 1024 * 1024);
});

// --- session-close journal: the accepted-close record -----------------------
// The accepted-close record: exact bounded schema, server-observed actor classification, and a
// failure path that returns false through the shared primitive without ever throwing. Every path is
// tmpdir-scoped and the clock/filesystem are injected — no real ~/.memda write, no elapsed-time
// assertion.

/** Read the records one journal file holds. */
function readCloseRecords(filePath) {
  return fs.readFileSync(filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

test('a SOCKET close writes the exact bounded record with the server-resolved actor', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-socket-'));
  try {
    const journalPath = path.join(dir, 'nested', 'session-close-journal.jsonl');
    const ws = {
      clientId: 'browser-tab-7',
      socketGeneration: 4,
      auth: { authenticated: true, isLoopback: true, source: 'device-token', transport: 'ws', deviceId: 'dev-1', peerInstanceId: '' },
    };
    const ok = sessionCloseJournal.appendSessionCloseRecord(
      { sessionId: 'sess-1', reason: 'kill', source: 'handle-kill', ws },
      { journalPath, now: () => Date.parse('2026-11-02T00:02:42.287Z') },
    );
    assert.equal(ok, true);
    assert.deepEqual(readCloseRecords(journalPath), [{
      schema: 1,
      event: 'session-close-accepted',
      id: 'sess-1',
      at: '2026-11-02T00:02:42.287Z',
      reason: 'kill',
      source: 'handle-kill',
      triggerSource: 'handle-kill',
      actor: {
        kind: 'socket',
        authenticated: true,
        isLoopback: true,
        source: 'device-token',
        transport: 'ws',
        peerInstanceId: null,
        deviceId: 'dev-1',
        clientId: 'browser-tab-7',
        socketGeneration: 4,
      },
    }], 'the record is exactly the shape — no extra field rides along');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kind is peer for a peer socket and internal for ws=null, and a reach peer names its instance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-kind-'));
  try {
    const journalPath = path.join(dir, 'session-close-journal.jsonl');
    // isPeerSocket's three stamps: peerLink, the peer-control scope, and a reach principal.
    sessionCloseJournal.appendSessionCloseRecord(
      { sessionId: 'peer-by-link', source: 'program-close-em', ws: { peerLink: 'control', socketGeneration: '9' } },
      { journalPath },
    );
    sessionCloseJournal.appendSessionCloseRecord(
      { sessionId: 'peer-by-scope', ws: { auth: { scopes: new Set(['peer-control']) } } },
      { journalPath },
    );
    sessionCloseJournal.appendSessionCloseRecord(
      { sessionId: 'peer-by-reach', ws: { auth: { source: 'reach-grant', transport: 'reach', reachPeerInstanceId: 'box-b' } } },
      { journalPath },
    );
    sessionCloseJournal.appendSessionCloseRecord({ sessionId: 'internal-1', source: 'program-lane-close' }, { journalPath });

    const records = readCloseRecords(journalPath);
    assert.deepEqual(records.map((row) => row.actor.kind), ['peer', 'peer', 'peer', 'internal']);
    assert.equal(records[0].actor.socketGeneration, 9, 'a numeric string socket generation is kept as a number');
    assert.equal(records[0].actor.authenticated, null, 'a peer socket with no auth reads "unknown", never false');
    assert.equal(records[2].actor.peerInstanceId, 'box-b', 'a reach principal falls back to reachPeerInstanceId');
    assert.equal(records[3].source, 'program-lane-close', 'the static call-site label is preserved');
    assert.equal(records[3].triggerSource, 'program-lane-close',
      'a direct close defaults triggerSource to its own source');
    assert.deepEqual(records[3].actor, {
      kind: 'internal', authenticated: null, isLoopback: null, source: null, transport: null,
      peerInstanceId: null, deviceId: null, clientId: null, socketGeneration: null,
    }, 'ws=null is internal and claims nothing about a human');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized, non-scalar and secret-bearing extras are bounded or omitted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-spoof-'));
  try {
    const journalPath = path.join(dir, 'session-close-journal.jsonl');
    const ok = sessionCloseJournal.appendSessionCloseRecord({
      sessionId: `sess-${'x'.repeat(400)}`,
      reason: `r${'y'.repeat(400)}`,
      // A caller (or a future bug) handing the wire message through must change NOTHING.
      source: { spoofed: true },
      actor: { kind: 'peer' },
      msg: { source: 'attacker', reason: 'attacker', id: 'other-session' },
      headers: { authorization: 'Bearer super-secret' },
      body: { token: 'super-secret' },
      url: 'https://example.invalid/?token=super-secret',
      cwd: '/home/someone/private',
      title: 'a private session title',
      ws: {
        clientId: 'c'.repeat(400),
        socketGeneration: {},
        auth: {
          authenticated: true, isLoopback: false, source: 'device-token', transport: 'ws',
          deviceId: 'd'.repeat(400), peerInstanceId: 'p'.repeat(400),
          tokenLabel: 'super-secret-label', tokenHashPrefix: 'deadbeef',
          grantedPeerIds: new Set(['other-box']), scopes: new Set(['peer-control']),
          authorization: 'Bearer super-secret',
        },
      },
    }, { journalPath });
    assert.equal(ok, true);

    const raw = fs.readFileSync(journalPath, 'utf8');
    assert.equal(raw.includes('super-secret'), false, 'no credential, header or body text is serialized');
    assert.equal(raw.includes('private'), false, 'no cwd, url or title is serialized');
    assert.equal(raw.includes('grantedPeerIds'), false, 'auth is projected field by field, never spread');

    const [record] = readCloseRecords(journalPath);
    assert.equal(record.id.length, sessionCloseJournal.MAX_FIELD_CHARS, 'an oversized id is truncated');
    assert.equal(record.reason.length, sessionCloseJournal.MAX_FIELD_CHARS, 'an oversized reason is truncated');
    assert.equal(record.source, 'close-session-by-owner', 'a non-scalar source falls back to the module default');
    assert.equal(record.triggerSource, 'close-session-by-owner',
      'a non-scalar triggerSource is bounded the same way and defaults to the source');
    assert.equal(record.actor.clientId.length, sessionCloseJournal.MAX_FIELD_CHARS);
    assert.equal(record.actor.deviceId.length, sessionCloseJournal.MAX_FIELD_CHARS);
    assert.equal(record.actor.peerInstanceId.length, sessionCloseJournal.MAX_FIELD_CHARS);
    assert.equal(record.actor.socketGeneration, null, 'a non-numeric socket generation is omitted');
    assert.equal(record.actor.kind, 'peer', 'kind comes from the socket stamps, not from a handed-through field');
    assert.deepEqual(Object.keys(record).sort(), ['actor', 'at', 'event', 'id', 'reason', 'schema', 'source', 'triggerSource']);
    assert.deepEqual(Object.keys(record.actor).sort(), [
      'authenticated', 'clientId', 'deviceId', 'isLoopback', 'kind', 'peerInstanceId', 'socketGeneration',
      'source', 'transport',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a journal write failure returns false, never throws, and an unusable id writes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-fail-'));
  try {
    const journalPath = path.join(dir, 'session-close-journal.jsonl');
    const throwingFs = {
      mkdirSync() { throw new Error('boom: read-only filesystem'); },
      statSync: fs.statSync,
      unlinkSync: fs.unlinkSync,
      renameSync: fs.renameSync,
      appendFileSync: fs.appendFileSync,
    };
    let failed = null;
    assert.doesNotThrow(() => {
      failed = sessionCloseJournal.appendSessionCloseRecord({ sessionId: 'sess-1' }, { journalPath, fsModule: throwingFs });
    });
    assert.equal(failed, false, 'the failure is reported through the primitive, not thrown');
    assert.equal(fs.existsSync(journalPath), false);

    // No session id, no record (and never a throw from the argument shape itself).
    for (const args of [undefined, null, {}, { sessionId: '' }, { sessionId: '   ' }, { sessionId: 42 }]) {
      assert.equal(sessionCloseJournal.appendSessionCloseRecord(args, { journalPath }), false);
    }
    assert.equal(fs.existsSync(journalPath), false);
    // A clock that throws is "no reading", not a failed close.
    assert.equal(
      sessionCloseJournal.appendSessionCloseRecord({ sessionId: 'sess-1' }, { journalPath, now: () => { throw new Error('no clock'); } }),
      true,
    );
    assert.match(readCloseRecords(journalPath)[0].at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention goes through the shared primitive — an at-cap journal rotates to .1 and keeps one fresh line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-rotate-'));
  try {
    const journalPath = path.join(dir, 'session-close-journal.jsonl');
    fs.writeFileSync(journalPath, `${JSON.stringify({ schema: 1, event: 'session-close-accepted', id: 'old' })}\n`);
    const rotatedAway = fs.readFileSync(journalPath, 'utf8');
    // The primitive's own cap is 8 MiB (lib/lifecycle-journal.js, already tested above); reporting a
    // size at the cap through the injected fs drives the SAME rotation branch without an 8 MiB write.
    const atCapFs = {
      mkdirSync: fs.mkdirSync,
      statSync: () => ({ size: 8 * 1024 * 1024 }),
      unlinkSync: fs.unlinkSync,
      renameSync: fs.renameSync,
      appendFileSync: fs.appendFileSync,
    };
    assert.equal(
      sessionCloseJournal.appendSessionCloseRecord({ sessionId: 'sess-new' }, { journalPath, fsModule: atCapFs }),
      true,
    );
    assert.equal(fs.readFileSync(`${journalPath}.1`, 'utf8'), rotatedAway, 'the old journal became .1');
    const records = readCloseRecords(journalPath);
    assert.equal(records.length, 1);
    assert.equal(records[0].id, 'sess-new');
    assert.equal(fs.existsSync(`${journalPath}.2`), false, 'one rotation, exactly like the primitive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the default path is <data dir>/session-close-journal.jsonl', () => {
  assert.equal(sessionCloseJournal.JOURNAL_FILENAME, 'session-close-journal.jsonl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-default-'));
  const previous = process.env.CTM_DATA_DIR;
  try {
    process.env.CTM_DATA_DIR = dir;
    assert.equal(sessionCloseJournal.appendSessionCloseRecord({ sessionId: 'sess-default' }), true);
    assert.equal(fs.existsSync(path.join(dir, 'session-close-journal.jsonl')), true,
      'the canonical isolated data resolver supplies the path — no new flag');
  } finally {
    if (previous === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('source and triggerSource are recorded separately, and triggerSource defaults to source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-close-journal-trigger-'));
  try {
    const journalPath = path.join(dir, 'session-close-journal.jsonl');
    // A program cascade: the SESSION's own record keeps the immediate cascade label while
    // `triggerSource` still names the server pass that asked for the whole close (the review finding —
    // two ws=null callers must not collapse into the same `program-close-em` record).
    sessionCloseJournal.appendSessionCloseRecord(
      { sessionId: 'lane-1', reason: 'program_close_cascade', source: 'program-close-cascade', triggerSource: 'session-cleanup' },
      { journalPath },
    );
    sessionCloseJournal.appendSessionCloseRecord(
      { sessionId: 'em-1', reason: 'kill', source: 'program-close-em', triggerSource: 'session-cleanup' },
      { journalPath },
    );
    // An ordinary direct close passes no triggerSource, so it is byte-identical to its source.
    sessionCloseJournal.appendSessionCloseRecord({ sessionId: 'plain-1', source: 'session-cleanup' }, { journalPath });

    const records = readCloseRecords(journalPath);
    assert.deepEqual(records.map((row) => [row.source, row.triggerSource]), [
      ['program-close-cascade', 'session-cleanup'],
      ['program-close-em', 'session-cleanup'],
      ['session-cleanup', 'session-cleanup'],
    ], 'the cascade keeps its immediate label AND the original caller');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
