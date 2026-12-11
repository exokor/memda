'use strict';

// The doc SNAPSHOT half of the agent-doc-write pass — the text a Doc write (or a later
// read-back of the same Doc) showed the agent, recorded against the doc id. The fixtures are
// invented: an invented 44-character doc id, invented paragraph text, in-memory SQLite. Nothing
// here reads a real transcript root or the live CTM DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDocWritePass, DOC_WRITE_PASS_VERSION } = require('../lib/agent-doc-writes');
const manifest = require('../lib/transcript-manifest-store');
const { loadSqliteDriver } = require('../lib/sqlite-driver');

const Database = loadSqliteDriver({ source: 'agent-doc-snapshots-test' });
const opened = [];
const caseDirs = [];

test.after(() => {
  for (const db of opened) db.close();
  for (const dir of caseDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---- fixtures -------------------------------------------------------------------------------------

const ts = (i) => `2026-09-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`;
// The production shape: the id is 44 characters and the command names a VARIABLE, not a `documentId` field.
const DOC = '1AbCdEfGhIjKlMnOpQrStUvWxYz'.padEnd(44, 'q');
const para = (n, word) => `${word} ${String(n).repeat(20)} ${word}`.padEnd(120, 'e');
const P1 = para(1, 'Alpha');
const P2 = para(2, 'Beta');
const P3 = para(3, 'Gamma');
const P2_EDITED = `${P2.slice(0, 20)}OhNoTheOwnerChangedThis${P2.slice(43)}`;
const DOC_TEXT = `Garden notes\n${P1}\n${P2}\n${P3}`;
const DOC_TEXT_EDITED = `${DOC_TEXT.replace(P2, P2_EDITED)}`;

const cUse = (id, name, input, i = 0) => JSON.stringify({ type: 'assistant', uuid: `a-${id}`, timestamp: ts(i), message: { role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] } });
const cResult = (id, content, i = 0) => JSON.stringify({ type: 'user', uuid: `r-${id}`, timestamp: ts(i), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content }] } });
const xCall = (i, payload) => JSON.stringify({ timestamp: ts(i), type: 'response_item', payload });

// The command an agent ran in production: a python heredoc whose argv list is `'gws','docs','documents',...`
// and whose doc id lives in a variable — DOC_WRITE_CMD_RE saw neither whitespace nor a `documentId` value.
const writeCmd = (text) => [
  "python3 - <<'PY'",
  'from gws import cli',
  `DOC = '${DOC}'`,
  `body = ${JSON.stringify(text)}`,
  "cli('gws','docs','documents','batchUpdate', params={'documentId':DOC},",
  "    json={'requests':[{'insertText':{'text':body}}]})",
  'PY',
].join('\n');
const readCmd = () => [
  "python3 - <<'PY'",
  'from gws import cli',
  `DOC = '${DOC}'`,
  "print(cli('gws','docs','documents','get', params={'documentId':DOC}))",
  'PY',
].join('\n');

function feed(pass, lines) {
  let off = 0;
  for (const line of lines) {
    pass.onLine(Buffer.from(line), off);
    off += Buffer.byteLength(line) + 1;
  }
}
function run(provider, lines, sessionId = 'sess-1') {
  const pass = createDocWritePass({ provider, sessionId, sourcePath: `/x/${provider}.jsonl`, sourceSize: 4321 });
  feed(pass, lines);
  return { rows: pass.finish(), snapshots: pass.snapshots() };
}

// ---- A write snapshot and the later read-back of the same doc ---------------------------------

test('the write call yields a payload row AND a write snapshot; the later read yields a read snapshot', () => {
  const { rows, snapshots } = run('claude', [
    cUse('t1', 'Bash', { command: writeCmd(DOC_TEXT) }, 0),
    cResult('t1', DOC_TEXT, 1),
    cUse('t2', 'Bash', { command: readCmd() }, 20),
    cResult('t2', DOC_TEXT_EDITED, 21),
  ]);
  assert.equal(DOC.length, 44, 'the fixture id is the 44-character shape the spec names');
  // (a) the argv-list command is now a doc-write call: one payload row, with the id from `DOC='...'`
  assert.equal(rows.length, 1, `exactly one payload row, got ${JSON.stringify(rows.map((r) => r.call_key))}`);
  assert.equal(rows[0].call_key, 't1');
  assert.equal(rows[0].doc_id, DOC);
  assert.equal(rows[0].tool_kind, 'shell');
  assert.ok(rows[0].text.includes(P3), "the row's payload is the text the heredoc would have written");
  // (b) both tool_results are snapshots of the same doc
  assert.equal(snapshots.length, 2, `one write + one read snapshot, got ${JSON.stringify(snapshots.map((s) => s.kind))}`);
  const [write, read] = snapshots;
  assert.deepEqual(snapshots.map((s) => s.kind), ['write', 'read']);
  assert.deepEqual(snapshots.map((s) => s.call_key), ['t1', 't2']);
  assert.deepEqual(snapshots.map((s) => s.doc_id), [DOC, DOC]);
  assert.equal(write.text, DOC_TEXT);
  assert.equal(read.text, DOC_TEXT_EDITED, 'the read snapshot carries what the owner changed');
  assert.notEqual(write.text, read.text);
  assert.equal(write.session_id, 'sess-1');
  assert.equal(write.provider, 'claude');
  assert.equal(write.source_size, 4321);
  assert.equal(write.at_ms, Date.parse(ts(1)));
  assert.equal(read.at_ms, Date.parse(ts(21)));
});

test('a tool_result whose content is an array of text blocks is joined', () => {
  const { snapshots } = run('claude', [
    cUse('t1', 'Bash', { command: writeCmd(DOC_TEXT) }, 0),
    cResult('t1', [{ type: 'text', text: P1 }, { type: 'text', text: P2 }, { type: 'text', text: P3 }], 1),
  ]);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].text, [P1, P2, P3].join('\n'));
});

test('a Codex call_output keyed by call_id is a snapshot too', () => {
  const { rows, snapshots } = run('codex', [
    xCall(0, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: writeCmd(DOC_TEXT) }), call_id: 'c1' }),
    xCall(1, { type: 'function_call_output', call_id: 'c1', output: DOC_TEXT_EDITED }),
  ]);
  assert.equal(rows.length, 1, 'the argv-list cmd is a payload row on the Codex side as well');
  assert.equal(rows[0].doc_id, DOC);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].kind, 'write');
  assert.equal(snapshots[0].doc_id, DOC);
  assert.equal(snapshots[0].text, DOC_TEXT_EDITED);
  assert.equal(snapshots[0].at_ms, Date.parse(ts(1)));
});

test('an MCP read of a doc is a read snapshot; an MCP insert is a write snapshot', () => {
  const { snapshots } = run('claude', [
    cUse('m1', 'mcp__google_docs__get_document', { document_id: DOC }, 0),
    cResult('m1', DOC_TEXT, 1),
    cUse('m2', 'mcp__google_docs__insert_text', { document_id: DOC, text: P2 }, 2),
    cResult('m2', DOC_TEXT_EDITED, 3),
  ]);
  assert.deepEqual(snapshots.map((s) => [s.call_key, s.kind, s.doc_id]), [
    ['m1', 'read', DOC], ['m2', 'write', DOC],
  ]);
});

// ---- doc id fallbacks ------------------------------------------------------------------------------

test('the id comes from `DOC=\'<id>\'`, and from a bare quoted token only inside a Docs-shaped call', () => {
  const fromVar = run('claude', [
    cUse('v1', 'Bash', { command: readCmd() }, 0),
    cResult('v1', DOC_TEXT, 1),
  ]);
  assert.deepEqual(fromVar.snapshots.map((s) => s.doc_id), [DOC]);
  // No `documentId` field at all: a 40-50 character quoted token inside a command that names docs.
  const literal = `python3 docs/dump.py '${DOC}' > /tmp/out.txt`;
  const fromQuoted = run('claude', [
    cUse('q1', 'Bash', { command: literal }, 0),
    cResult('q1', DOC_TEXT, 1),
  ]);
  assert.deepEqual(fromQuoted.snapshots.map((s) => s.doc_id), [DOC]);
});

// ---- What yields nothing --------------------------------------------------------------------

test('a result for a call with no doc id yields nothing; a result shorter than 200 characters yields nothing', () => {
  const noId = run('claude', [
    cUse('n1', 'Bash', { command: 'npm test' }, 0),
    cResult('n1', DOC_TEXT, 1),
  ]);
  assert.deepEqual(noId.snapshots, [], 'the call named no document: its result is not a snapshot');
  const short = run('claude', [
    cUse('s1', 'Bash', { command: readCmd() }, 0),
    cResult('s1', 'ok', 1),
  ]);
  assert.deepEqual(short.snapshots, [], 'an ack line is not a document body');
  const untracked = run('claude', [
    cResult('never-called', DOC_TEXT, 1),
  ]);
  assert.deepEqual(untracked.snapshots, [], 'a result whose call this file never showed is not a snapshot');
});

test('a snapshot text longer than the table limit is bounded to 200000 characters', () => {
  const huge = `start ${'z'.repeat(250000)} end`;
  const { snapshots } = run('claude', [
    cUse('h1', 'Bash', { command: readCmd() }, 0),
    cResult('h1', huge, 1),
  ]);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].text.length, 200000);
  assert.ok(!snapshots[0].text.includes(' end'));
});

// ---- pass version ----------------------------------------------------------------------------------

test('DOC_WRITE_PASS_VERSION is 2 — the snapshot rules make history re-scan once', () => {
  assert.equal(DOC_WRITE_PASS_VERSION, 2);
});

// ---- The store round-trip -------------------------------------------------------------------

function makeDb() {
  const db = new Database(':memory:');
  opened.push(db);
  return db;
}

const snapshotRow = (callKey, kind, text, atMs) => ({
  session_id: 'ctm-1', call_key: callKey, provider: 'claude', doc_id: DOC, kind, text, source_size: 10, at_ms: atMs,
});

test('replaceDocWrites writes the snapshots of that source and listDocSnapshots returns them in doc order', () => {
  const db = makeDb();
  const other = '2ZzYyXxWwVvUuTtSsRrQqPpOoNnMmLlKkJjIiHhGg';
  const first = manifest.replaceDocWrites(db, '/p/live.jsonl', 100, [], [
    snapshotRow('b', 'read', DOC_TEXT, 200),
    snapshotRow('a', 'write', DOC_TEXT, 100),
    { ...snapshotRow('c', 'write', DOC_TEXT_EDITED, 50), doc_id: other },
  ], 7);
  assert.equal(first.written, 0, 'no payload rows: the snapshots are written on their own');
  assert.deepEqual(manifest.listDocSnapshots(db).map((r) => [r.doc_id === DOC ? 'doc' : 'other', r.call_key, r.kind, r.at_ms]), [
    ['doc', 'a', 'write', 100],
    ['doc', 'b', 'read', 200],
    ['other', 'c', 'write', 50],
  ]);
  assert.deepEqual(manifest.listDocSnapshots(db, { sinceMs: 150 }).map((r) => r.call_key), ['b']);
  assert.deepEqual(manifest.listDocSnapshots(db, { limit: 1 }).map((r) => r.call_key), ['a']);
  assert.equal(manifest.listDocSnapshots(db, { sinceMs: 5000 }).length, 0);

  // A second replace of the SAME source replaces its snapshots: no duplicate keys, no stale row.
  manifest.replaceDocWrites(db, '/p/live.jsonl', 200, [], [snapshotRow('a', 'read', DOC_TEXT_EDITED, 300)], 9);
  const after = manifest.listDocSnapshots(db);
  assert.equal(after.length, 1, 'the source is replaced, never appended to');
  assert.deepEqual([after[0].call_key, after[0].kind, after[0].text, after[0].at_ms], ['a', 'read', DOC_TEXT_EDITED, 300]);
  assert.throws(() => manifest.replaceDocWrites(db, '', 1, [], []), /sourcePath is required/);
});

test('a missing snapshots table is an empty list, never an error', () => {
  const db = makeDb();
  assert.deepEqual(manifest.listDocSnapshots(db), []);
  assert.deepEqual(manifest.listDocSnapshots(db, { sinceMs: 1, limit: 10 }), []);
});

test('the write path and the snapshot path share one transaction and one scan watermark', () => {
  const db = makeDb();
  const row = {
    session_id: 'ctm-1', call_key: 'p', provider: 'claude', tool_kind: 'shell', doc_id: DOC,
    text: P1.repeat(4), source_size: 10, created_at_ms: 5,
  };
  manifest.replaceDocWrites(db, '/p/live.jsonl', 300, [row], [snapshotRow('p', 'write', DOC_TEXT, 42)], 11);
  assert.equal(manifest.docWritePayloads(db).length, 1);
  assert.equal(manifest.listDocSnapshots(db).length, 1);
  assert.deepEqual(manifest.docWriteScanSizes(db, ['/p/live.jsonl']), { '/p/live.jsonl': 300 });
  const scans = db.prepare('SELECT pass_version FROM agent_doc_write_scans').all();
  assert.deepEqual(scans, [{ pass_version: DOC_WRITE_PASS_VERSION }]);
});

// ---- the digest runner passes the snapshots through --------------------------------------------------

test('digestFile hands the snapshot rows of the same read to replaceDocWrites', async () => {
  const { digestFile } = require('../lib/transcript-digest-runner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-doc-snapshots-runner-'));
  caseDirs.push(dir);
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, `${[
    cUse('t1', 'Bash', { command: writeCmd(DOC_TEXT) }, 0),
    cResult('t1', DOC_TEXT, 1),
    cUse('t2', 'Bash', { command: readCmd() }, 2),
    cResult('t2', DOC_TEXT_EDITED, 3),
  ].join('\n')}\n`);
  const calls = [];
  const store = {
    replaceDigest: async () => ({ written: 0 }),
    replaceDocWrites: async (sourcePath, sourceSize, rows, snapshots) => {
      calls.push({ sourcePath, sourceSize, rows, snapshots });
      return { written: rows.length };
    },
  };
  const done = await digestFile(store, { sourcePath: file, provider: 'claude', sessionId: 'ctm-9' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sourcePath, file);
  assert.equal(calls[0].rows.length, 1, 'the write payload row of the same read');
  assert.equal(done.docSnapshots, 2);
  assert.deepEqual(calls[0].snapshots.map((s) => [s.call_key, s.kind, s.doc_id]), [['t1', 'write', DOC], ['t2', 'read', DOC]]);
});
