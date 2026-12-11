'use strict';

// The agent-document-write pass,
// its store and its place in the idle/archive read path. Every path lives under os.tmpdir(); the SQLite
// databases are in-memory. Fixtures only: nothing here reads a real transcript root or the live CTM DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDocWritePass, docWritePassForMember, DOC_WRITE_PASS_VERSION } = require('../lib/agent-doc-writes');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const { loadSqliteDriver } = require('../lib/sqlite-driver');

const Database = loadSqliteDriver({ source: 'agent-doc-writes-test' });
const DAY = 24 * 60 * 60 * 1000;
const opened = [];
const caseDirs = [];

test.after(() => {
  for (const db of opened) db.close();
  for (const dir of caseDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---- fixtures -------------------------------------------------------------------------------------

const ts = (i) => `2026-09-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`;
const cUse = (id, name, input, i = 0) => JSON.stringify({ type: 'assistant', uuid: `a-${id}`, timestamp: ts(i), message: { role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] } });
const xCall = (i, payload) => JSON.stringify({ timestamp: ts(i), type: 'response_item', payload });

const DOC_ID = '1AbCdEfGhIjKlMnOpQrStUvWxY'; // 26 chars: inside the id pattern
const prose = (n, word) => Array.from({ length: n }, () => word).join(' ').slice(0, n).padEnd(n, 'x');
const PROSE = prose(600, 'promotion');
const INSERTED = `inserted ${prose(300, 'paragraph')}`.slice(0, 300);
const batchUpdate = (id, text) => `gws docs documents batchUpdate --params '{"documentId":"${id}"}' --json '{"requests":[{"insertText":{"text":"${text}"}}]}'`;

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
  return pass.finish();
}

// ---- The shell writers -----------------------------------------------------------------

test('a gws drive upload carries the Write it uploaded; a gws batchUpdate carries its inserted text; nothing else is a row', () => {
  const rows = run('claude', [
    cUse('w1', 'Write', { file_path: '/tmp/x/radar.md', content: PROSE }, 0),
    cUse('b1', 'Bash', { command: `gws drive files create --upload /tmp/x/radar.md --params '{"name":"radar"}'` }, 1),
    cUse('b2', 'Bash', { command: batchUpdate(DOC_ID, INSERTED) }, 2),
    cUse('b3', 'Bash', { command: 'npm test' }, 3),
    cUse('w2', 'Write', { file_path: '/tmp/x/never-uploaded.js', content: prose(400, 'javascript') }, 4),
  ]);
  assert.equal(rows.length, 2, `exactly two doc writes, got ${JSON.stringify(rows.map((r) => r.call_key))}`);
  const [upload, update] = rows;
  assert.equal(upload.call_key, 'b1');
  assert.equal(upload.tool_kind, 'shell');
  assert.equal(upload.provider, 'claude');
  assert.equal(upload.text, PROSE, "the upload row's text is the Write content verbatim");
  assert.equal(upload.doc_id, null);
  assert.equal(upload.source_size, 4321);
  assert.equal(upload.created_at_ms, Date.parse(ts(1)));
  assert.equal(update.call_key, 'b2');
  assert.equal(update.doc_id, DOC_ID);
  assert.equal(update.text, INSERTED);
  assert.equal(update.session_id, 'sess-1');
});

test('a heredoc body is a payload; the REST endpoint is a doc write; a short payload is not a row', () => {
  const body = prose(400, 'heredoc');
  const rows = run('claude', [
    cUse('h1', 'Bash', { command: `gws docs documents batchUpdate --params '{"documentId":"${DOC_ID}"}' <<'EOF'\n${body}\nEOF` }, 0),
    cUse('h2', 'Bash', { command: `curl -X POST 'https://docs.googleapis.com/v1/documents/${DOC_ID}:batchUpdate' -d '{"requests":[{"insertText":{"text":"${INSERTED}"}}]}'` }, 1),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].call_key, 'h1');
  assert.equal(rows[0].text, body);
  assert.equal(rows[0].doc_id, DOC_ID);
  assert.equal(rows[1].call_key, 'h2');
  assert.equal(rows[1].text, INSERTED);
  assert.equal(rows[1].doc_id, DOC_ID); // the REST path names the document: /v1/documents/<id>:batchUpdate
  const short = run('claude', [cUse('s1', 'Bash', { command: `gws docs documents batchUpdate --json '{"requests":[{"insertText":{"text":"too short"}}]}'` }, 0)]);
  assert.deepEqual(short, []);
});

test('an upload of a path that was never written in this file carries only the inline text', () => {
  const inline = prose(300, 'inline');
  const rows = run('claude', [
    cUse('b1', 'Bash', { command: `gws drive files create --upload /tmp/x/other.md --json '{"text":"${inline}"}'` }, 0),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, inline);
});

test('the pass is inert for a provider that has no digest, and refuses an empty session id', () => {
  assert.deepEqual(createDocWritePass({ provider: 'memda', sessionId: 's', sourcePath: '/w.jsonl', sourceSize: 1 }).finish(), []);
  assert.throws(() => createDocWritePass({ provider: 'claude', sessionId: '', sourcePath: '/x.jsonl', sourceSize: 1 }), /sessionId is required/);
});

// ---- The Codex writers -----------------------------------------------------------------------

test('an exec_command running the same batchUpdate is one row', () => {
  const rows = run('codex', [
    xCall(0, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: batchUpdate(DOC_ID, INSERTED) }), call_id: 'c1' }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].call_key, 'c1');
  assert.equal(rows[0].provider, 'codex');
  assert.equal(rows[0].tool_kind, 'shell');
  assert.equal(rows[0].doc_id, DOC_ID);
  assert.equal(rows[0].text, INSERTED);
});

test('a Codex apply_patch seeded Write is what a later --upload names', () => {
  const rows = run('codex', [
    xCall(0, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'printf %s "$1"' }), call_id: 'c0' }),
    xCall(1, { type: 'local_shell_call', call_id: 'c2', action: { type: 'exec', command: ['gws', 'drive', 'files', 'create', '--upload', '/tmp/x/radar.md'] } }),
  ]);
  assert.deepEqual(rows, [], 'a local_shell argv with no payload of its own is not a row');
});

// ---- The MCP writers -------------------------------------------------------------------------

test('a mutating Docs tool with real prose is one row; a read and a short payload are none', () => {
  const proseArg = prose(250, 'mcp');
  const rows = run('claude', [
    cUse('m1', 'mcp__google_docs__insert_text', { document_id: DOC_ID, text: proseArg }, 0),
    cUse('m2', 'mcp__google_docs__get_document', { document_id: DOC_ID, text: prose(250, 'read') }, 1),
    cUse('m3', 'mcp__google_docs__insert_text', { document_id: DOC_ID, text: 'short '.repeat(25) }, 2),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].call_key, 'm1');
  assert.equal(rows[0].tool_kind, 'mcp');
  assert.equal(rows[0].text, proseArg);
  assert.equal(rows[0].doc_id, DOC_ID);
});

test('mcp: only string arguments of 80+ characters are the payload, joined', () => {
  const a = prose(120, 'alpha');
  const b = prose(120, 'beta');
  const rows = run('claude', [cUse('m1', 'mcp__google_drive__update_file', { id: 'x', body: { a, b }, note: 'tiny' }, 0)]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, `${a}\n\n${b}`);
});

// ---- The store -------------------------------------------------------------------------------

function makeDb() {
  const db = new Database(':memory:');
  opened.push(db);
  return db;
}

test('replaceDocWrites replaces rather than appends, records the scan, and the scan row gates the next pass', () => {
  const db = makeDb();
  const row = (callKey, text) => ({
    session_id: 'ctm-1', call_key: callKey, provider: 'claude', tool_kind: 'shell', doc_id: null,
    text, source_size: 10, created_at_ms: 5,
  });
  const first = manifest.replaceDocWrites(db, '/p/live.jsonl', 100, [row('a', PROSE)], 7);
  assert.equal(first.written, 1);
  const second = manifest.replaceDocWrites(db, '/p/live.jsonl', 200, [row('a', INSERTED), row('b', PROSE)], 9);
  assert.equal(second.written, 2);
  const rows = manifest.docWritePayloads(db);
  assert.equal(rows.length, 2, 'no duplicates: the source is replaced, never appended to');
  assert.deepEqual(rows.map((r) => r.call_key).sort(), ['a', 'b']);
  assert.ok(rows.every((r) => r.source_size === 200 && r.updated_at_ms === 9), 'the new scan size and write time are on every row');
  const scans = db.prepare('SELECT * FROM agent_doc_write_scans').all();
  assert.deepEqual(scans.map((s) => [s.source_path, s.source_size, s.pass_version, s.scanned_at_ms]), [['/p/live.jsonl', 200, DOC_WRITE_PASS_VERSION, 9]]);
  assert.deepEqual(manifest.docWriteScanSizes(db, ['/p/live.jsonl', '/p/other.jsonl']), { '/p/live.jsonl': 200 });
  // The version is stored, so a row recorded by an OLDER pass is not a current scan: that source is a
  // candidate again (which is exactly what bumping DOC_WRITE_PASS_VERSION does to the whole history).
  db.prepare('UPDATE agent_doc_write_scans SET pass_version = ? WHERE source_path = ?').run(DOC_WRITE_PASS_VERSION - 1, '/p/live.jsonl');
  assert.deepEqual(manifest.docWriteScanSizes(db, ['/p/live.jsonl']), {});
  assert.throws(() => manifest.replaceDocWrites(db, '', 1, []), /sourcePath is required/);
});

test('a missing table is an empty scan map, never an error', () => {
  const db = makeDb();
  assert.deepEqual(manifest.docWriteScanSizes(db, ['/p/a.jsonl']), {});
  assert.deepEqual(manifest.docWritePayloads(db), []);
});

// ---- The backfill of already-digested history --------------------------------------

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function writeAged(file, text, ageMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(file, t, t);
  return fs.statSync(file).size;
}

function stubStore({ digestSize, docScanSize }) {
  const calls = { replaceDigest: 0, replaceDocWrites: [] };
  return {
    calls,
    store: {
      ctmSessionIds: async () => ({}),
      digestSizes: async (paths) => Object.fromEntries(paths.map((p) => [p, digestSize])),
      docWriteScanSizes: async () => (docScanSize === undefined ? {} : { [live]: docScanSize }),
      replaceDigest: async () => { calls.replaceDigest += 1; return { written: 0 }; },
      replaceDocWrites: async (sourcePath, sourceSize, rows) => {
        calls.replaceDocWrites.push({ sourcePath, sourceSize, rows });
        return { written: rows.length };
      },
    },
  };
}


let live;
let liveSize;
let caseRoot;

test.beforeEach(() => {
  caseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-doc-writes-case-'));
  caseDirs.push(caseRoot);
  live = path.join(caseRoot, 'projects', '-p', `${uuid(1)}.jsonl`);
  liveSize = writeAged(live, `${[
    cUse('w1', 'Write', { file_path: '/tmp/x/radar.md', content: PROSE }, 0),
    cUse('b1', 'Bash', { command: `gws drive files create --upload /tmp/x/radar.md --params '{"name":"r"}'` }, 1),
  ].join('\n')}\n`, DAY);
});

const cycleOpts = (store) => ({
  isPrimary: true, store, projectsRoot: path.join(caseRoot, 'projects'), dataDir: path.join(caseRoot, 'data'),
});

test('a file whose digest is current but whose doc-write scan is missing is re-read once — and its digest is not rewritten', async () => {
  const { store, calls } = stubStore({ digestSize: liveSize, docScanSize: undefined });
  const result = await archiver.runDigestCycle(cycleOpts(store));
  assert.deepEqual(result.errors, []);
  assert.equal(result.digested, 1, 'the already-digested file is selected for its missing doc-write scan');
  assert.equal(result.doc_write_files, 1);
  assert.equal(result.doc_write_rows, 1);
  assert.equal(calls.replaceDigest, 0, 'the digest size was current: the digest is not rewritten');
  assert.equal(calls.replaceDocWrites.length, 1);
  assert.equal(calls.replaceDocWrites[0].sourcePath, live);
  assert.equal(calls.replaceDocWrites[0].sourceSize, liveSize);
  assert.equal(calls.replaceDocWrites[0].rows.length, 1);
  assert.equal(calls.replaceDocWrites[0].rows[0].text, PROSE);
});

test('when both watermarks are current the file is not read at all', async () => {
  const { store, calls } = stubStore({ digestSize: liveSize, docScanSize: liveSize });
  const result = await archiver.runDigestCycle(cycleOpts(store));
  assert.equal(result.digested, 0);
  assert.equal(result.doc_write_files, 0);
  assert.equal(calls.replaceDigest + calls.replaceDocWrites.length, 0);
});

test('a store without the doc-write methods behaves exactly as before (digest only)', async () => {
  const { store, calls } = stubStore({ digestSize: 0, docScanSize: undefined });
  delete store.docWriteScanSizes;
  delete store.replaceDocWrites;
  const result = await archiver.runDigestCycle(cycleOpts(store));
  assert.equal(result.digested, 1);
  assert.equal(result.doc_write_rows, 0);
  assert.equal(calls.replaceDigest, 1);
});

// ---- member seam ---------------------------------------------------------------------------------

test('docWritePassForMember mirrors digestPassForMember: main / .bak of a digested provider with a session id', () => {
  const unit = { provider: 'claude', ctmSessionId: 'ctm-1', unitId: 'u1' };
  assert.ok(docWritePassForMember(unit, { sourcePath: '/p/a.jsonl', memberKind: 'main' }, 10));
  assert.ok(docWritePassForMember(unit, { sourcePath: '/p/a.jsonl.bak', memberKind: 'bak' }, 10));
  assert.equal(docWritePassForMember(unit, { sourcePath: '/p/sub.jsonl', memberKind: 'subagent' }, 10), null);
  assert.equal(docWritePassForMember({ ...unit, provider: 'memda' }, { sourcePath: '/p/a.jsonl', memberKind: 'main' }, 10), null);
  assert.equal(docWritePassForMember({ provider: 'claude', ctmSessionId: '', unitId: '' }, { sourcePath: '/p/a.jsonl', memberKind: 'main' }, 10), null);
});
