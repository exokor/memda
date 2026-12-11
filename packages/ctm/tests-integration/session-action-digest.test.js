'use strict';

// The per-turn action digest,
// built by a whole-file pass (the archiver's compress pass, or an idle-file read). Integration tier: real SQLite
// (one in-memory database holds the manifest, the digest and the importer's tables), the real importer for turn ids,
// real zstd. Every path lives under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureTranscriptTables, ingestJsonlFile } = require('../lib/transcript-store');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const transcriptSource = require('../lib/transcript-source');
const { runTranscriptGuard } = require('../lib/transcript-archive-client');
const { createDigestPass, KINDS } = require('../lib/session-action-digest');
const { digestFile } = require('../lib/transcript-digest-runner');

const Database = loadSqliteDriver({ source: 'session-action-digest-test' });
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const opened = [];
const savedEnv = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
let scratch;
let projectsRoot;
let dataDir;
let codexDir;
let trashRoot;

test.before(() => {
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-action-digest-'));
});
test.after(() => {
  if (savedEnv === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = savedEnv;
  transcriptSource.setDefaultManifestSource({});
  for (const db of opened) db.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});
test.beforeEach(() => {
  const root = fs.mkdtempSync(path.join(scratch, 'case-'));
  projectsRoot = path.join(root, 'projects');
  dataDir = path.join(root, 'data');
  codexDir = path.join(root, 'codex-home', 'sessions');
  trashRoot = path.join(root, 'trash');
  for (const dir of [projectsRoot, dataDir, codexDir, trashRoot]) fs.mkdirSync(dir, { recursive: true });
});

function makeStore() {
  const db = new Database(':memory:');
  opened.push(db);
  ensureSessionDurabilitySchema(db);
  ensureTranscriptTables(db, { skipFtsBackfill: true });
  ensureConversationStoreV2(db);
  db.exec('CREATE TABLE IF NOT EXISTS agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
  return {
    db,
    store: {
      readRows: async (paths) => manifest.readRows(db, paths),
      ctmSessionIds: async (ids) => manifest.ctmSessionIds(db, ids),
      listByState: async (query) => manifest.listByState(db, query),
      rowsForUnit: async (unitId) => manifest.rowsForUnit(db, unitId),
      importCursors: async (paths) => manifest.importCursors(db, paths),
      applyArchive: async (change) => manifest.applyArchiveRows(db, change),
      replaceDigest: async (sourcePath, rows) => manifest.replaceDigest(db, sourcePath, rows),
      digestRows: async (sessionId, turnIds) => manifest.digestRows(db, sessionId, turnIds),
      digestSizes: async (paths) => manifest.digestSizes(db, paths),
    },
  };
}

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ts = (i) => `2026-09-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`;
const digestRowsOf = (db) => db.prepare('SELECT * FROM session_action_digest ORDER BY source_path, turn_id').all();
const stable = (rows) => rows.map(({ updated_at_ms: _ignored, ...rest }) => rest);

// ---- fixtures ---------------------------------------------------------------------------------------------------
const cUser = (id, text, i) => JSON.stringify({ type: 'user', uuid: id, timestamp: ts(i), message: { role: 'user', content: [{ type: 'text', text }] } });
const cUse = (id, name, input, i) => JSON.stringify({ type: 'assistant', uuid: `a-${id}`, timestamp: ts(i), message: { role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] } });
const cRes = (id, i, { error = false, text = 'ok' } = {}) => JSON.stringify({ type: 'user', uuid: `r-${id}`, timestamp: ts(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: error }] } });
const cText = (id, text, i) => JSON.stringify({ type: 'assistant', uuid: `t-${id}`, timestamp: ts(i), message: { role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }] } });

const xEvent = (i, type, payload) => JSON.stringify({ timestamp: ts(i), type, payload });
const xUser = (text, i) => xEvent(i, 'event_msg', { type: 'user_message', message: text });
const xCall = (i, payload) => xEvent(i, 'response_item', payload);
const xEnd = (i, id, code) => xEvent(i, 'event_msg', { type: 'exec_command_end', call_id: id, exit_code: code });

function feed(pass, text) {
  let off = 0;
  for (const line of text.split('\n')) {
    if (line) pass.onLine(Buffer.from(line), off);
    off += Buffer.byteLength(line) + 1;
  }
}
function run(provider, lines, sessionId = 'sess-1') {
  const pass = createDigestPass({ provider, sessionId, sourcePath: `/x/${provider}.jsonl`, sourceSize: 1234 });
  feed(pass, `${lines.join('\n')}\n`);
  return pass.finish();
}
const docOf = (row) => JSON.parse(row.digest_json);

// ---- kinds, pairing, patch counts -------------------------------------------------------------------------------

test('Claude: one call per kind is classified, results pair by tool_use_id, errors and exit codes are recorded', () => {
  const calls = [
    ['Bash', { command: 'npm test -- foo' }], ['Read', { file_path: '/a/r.js' }], ['Edit', { file_path: '/a/e.js', old_string: 'x\ny', new_string: 'a\nb\nc' }],
    ['Grep', { pattern: 'needle', path: '/a' }], ['WebFetch', { url: 'https://example.test' }], ['mcp__srv__tool', { q: 1 }],
    ['Task', { description: 'explore things' }], ['TodoWrite', { todos: [] }],
  ];
  const lines = [cUser('u1', 'first prompt', 0)];
  calls.forEach(([name, input], i) => lines.push(cUse(`toolu_${i}`, name, input, i + 1), cRes(`toolu_${i}`, i + 1, { error: i === 0, text: i === 0 ? 'Exit code 2\nboom' : 'ok' })));
  lines.push(cUse('toolu_w', 'Write', { file_path: '/a/w.js', content: 'l1\nl2\nl3' }, 20), cRes('toolu_w', 21));
  const rows = run('claude', lines);
  assert.equal(rows.length, 1);
  const doc = docOf(rows[0]);
  assert.deepEqual(doc.calls, { shell: 1, read: 1, edit: 2, search: 1, web: 1, mcp: 1, agent: 1, other: 1 });
  assert.deepEqual(Object.keys(doc.calls), KINDS);
  assert.equal(rows[0].calls_total, 9);
  assert.equal(rows[0].errors_total, 1);
  assert.deepEqual(doc.failed, [{ cmd: 'npm test -- foo', exit: 2 }]);
  assert.deepEqual(doc.lastTest, { cmd: 'npm test -- foo', status: 'error' });
  assert.deepEqual(doc.edited, [{ path: '/a/e.js', n: 1, add: 3, rem: 2 }, { path: '/a/w.js', n: 1, add: 3, rem: 0 }]);
  assert.deepEqual(doc.agents, ['explore things']);
  assert.ok(rows[0].output_bytes > 0);
});

test('Codex: one call per kind is classified; apply_patch counts add/rem per file; exit codes come from exec_command_end', () => {
  const lines = [
    xUser('first codex prompt', 0),
    xCall(1, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'node --test tests/x.test.js' }), call_id: 'c1' }),
    xCall(2, { type: 'function_call_output', call_id: 'c1', output: 'fail' }),
    xEnd(3, 'c1', 1),
    xCall(4, { type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: '/a/i.png' }), call_id: 'c2' }),
    xCall(5, { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: /a/p.js\n+one\n+two\n-gone\n*** Add File: /a/q.js\n+new\n*** End Patch', call_id: 'c3' }),
    xCall(6, { type: 'function_call', name: 'tool_search', arguments: '{"query":"q"}', call_id: 'c4' }),
    xCall(7, { type: 'web_search_call', id: 'ws1', action: { type: 'search', query: 'q' } }),
    xCall(8, { type: 'function_call', name: 'mcp__srv__tool', arguments: '{}', call_id: 'c5' }),
    xCall(9, { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ task_name: 'worker_one' }), call_id: 'c6' }),
    xCall(10, { type: 'function_call', name: 'update_plan', arguments: '{}', call_id: 'c7' }),
    xCall(11, { type: 'local_shell_call', call_id: 'c8', action: { type: 'exec', command: ['ls', '-la'] } }),
    xCall(12, { type: 'function_call_output', call_id: 'never-called', output: 'stray' }),
  ];
  const rows = run('codex', lines);
  assert.equal(rows.length, 1);
  const doc = docOf(rows[0]);
  assert.deepEqual(doc.calls, { shell: 2, read: 1, edit: 1, search: 1, web: 1, mcp: 1, agent: 1, other: 2 }); // other: update_plan + the orphan result
  assert.deepEqual(doc.edited, [{ path: '/a/p.js', n: 1, add: 2, rem: 1 }, { path: '/a/q.js', n: 1, add: 1, rem: 0 }]);
  assert.deepEqual(doc.failed, [{ cmd: 'node --test tests/x.test.js', exit: 1 }]);
  assert.deepEqual(doc.lastTest, { cmd: 'node --test tests/x.test.js', status: 'error' });
  assert.deepEqual(doc.agents, ['worker_one']);
  assert.equal(rows[0].calls_total, 10);
});

test('calls before the first human prompt go to setup; each prompt starts a turn; Memda gets no digest', () => {
  const rows = run('claude', [
    cUse('t0', 'Bash', { command: 'ls' }, 0), cRes('t0', 1),
    cUser('u1', 'hello there', 2), cUse('t1', 'Read', { file_path: '/a' }, 3), cRes('t1', 4),
    cUser('u2', 'second prompt', 5), cUse('t2', 'Read', { file_path: '/b' }, 6), cUse('t3', 'Read', { file_path: '/c' }, 7),
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].turn_id, 'setup');
  assert.deepEqual(rows.map((r) => r.calls_total), [1, 1, 2]);
  assert.ok(rows[1].turn_id !== rows[2].turn_id && /^[0-9a-f]{64}$/.test(rows[1].turn_id));
  assert.deepEqual(createDigestPass({ provider: 'memda', sessionId: 's', sourcePath: '/w.jsonl', sourceSize: 1 }).finish(), []);
});

// ---- Turn ids are the store's ---------------------------------------------------------------------------

function importedIds(db, sessionId) {
  return new Set(db.prepare('SELECT turn_id FROM conversation_turn_index_v2 WHERE session_id = ?').all(sessionId).map((r) => r.turn_id));
}

test('(Claude): every digest row turn_id is a conversation_turn_index_v2 id of the imported session, or setup', () => {
  const { db } = makeStore();
  const id = uuid(1);
  const file = path.join(projectsRoot, '-p', `${id}.jsonl`);
  const lines = [cUse('t0', 'Bash', { command: 'pwd' }, 0), cRes('t0', 1)];
  for (let n = 0; n < 4; n += 1) {
    lines.push(cUser(`u${n}`, `question number ${n} please`, 10 + n * 4), cUse(`a${n}`, 'Edit', { file_path: `/w/f${n}.js`, old_string: 'a', new_string: 'b\nc' }, 11 + n * 4),
      cRes(`a${n}`, 12 + n * 4), cText(`x${n}`, `answer ${n}`, 13 + n * 4));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  ingestJsonlFile(db, { filePath: file, provider: 'claude', agentSessionId: id, ctmSessionId: 'ctm-1' });
  const pass = createDigestPass({ provider: 'claude', sessionId: 'ctm-1', sourcePath: file, sourceSize: fs.statSync(file).size });
  feed(pass, fs.readFileSync(file, 'utf8'));
  const rows = pass.finish();
  const known = importedIds(db, 'ctm-1');
  assert.ok(known.size >= 4, 'the importer minted the turns');
  const real = rows.filter((r) => r.turn_id !== 'setup');
  assert.equal(real.length, 4);
  for (const row of rows) assert.ok(row.turn_id === 'setup' || known.has(row.turn_id), `turn ${row.turn_id} is in the index`);
});

test('(Codex): the same holds for a rollout imported through the real path', () => {
  const { db } = makeStore();
  const id = uuid(2);
  const file = path.join(codexDir, '2026', '09', '01', `rollout-2026-09-01T10-00-00-${id}.jsonl`);
  const lines = [xEvent(0, 'session_meta', { id, cwd: '/w' })];
  for (let n = 0; n < 3; n += 1) {
    lines.push(xUser(`codex question ${n} please`, 1 + n * 4),
      xCall(2 + n * 4, { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `echo ${n}` }), call_id: `c${n}` }),
      xCall(3 + n * 4, { type: 'function_call_output', call_id: `c${n}`, output: 'out' }), xEnd(3 + n * 4, `c${n}`, 0),
      xCall(4 + n * 4, { type: 'message', role: 'assistant', id: `m${n}`, content: [{ type: 'output_text', text: `codex answer ${n}` }] }));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  ingestJsonlFile(db, { filePath: file, provider: 'codex', agentSessionId: id, ctmSessionId: 'ctm-2' });
  const pass = createDigestPass({ provider: 'codex', sessionId: 'ctm-2', sourcePath: file, sourceSize: fs.statSync(file).size });
  feed(pass, fs.readFileSync(file, 'utf8'));
  const rows = pass.finish();
  const known = importedIds(db, 'ctm-2');
  assert.ok(known.size >= 3);
  assert.equal(rows.filter((r) => r.turn_id !== 'setup').length, 3);
  for (const row of rows) assert.ok(row.turn_id === 'setup' || known.has(row.turn_id), `turn ${row.turn_id} is in the index`);
});

// ---- Replacement semantics ---------------------------------------------------------------------

const liveLines = () => {
  const lines = [];
  for (let n = 0; n < 3; n += 1) {
    lines.push(cUser(`u${n}`, `prompt ${n} here`, n * 4));
    for (let k = 0; k <= n; k += 1) lines.push(cUse(`t${n}-${k}`, 'Edit', { file_path: `/w/${n}.js`, old_string: 'a', new_string: 'b' }, n * 4 + 1), cRes(`t${n}-${k}`, n * 4 + 2));
  }
  return lines;
};
const passRows = (file, text, sessionId = 'ctm-x') => {
  const pass = createDigestPass({ provider: 'claude', sessionId, sourcePath: file, sourceSize: Buffer.byteLength(text) });
  feed(pass, text);
  return pass.finish();
};

test('running the pass twice leaves identical rows', () => {
  const { db } = makeStore();
  const text = `${liveLines().join('\n')}\n`;
  manifest.replaceDigest(db, '/p/live.jsonl', passRows('/p/live.jsonl', text), 1);
  const first = stable(digestRowsOf(db));
  manifest.replaceDigest(db, '/p/live.jsonl', passRows('/p/live.jsonl', text), 2);
  assert.deepEqual(stable(digestRowsOf(db)), first);
  assert.equal(first.length, 3);
});

test('a .bak that is a byte prefix of the live file changes no row counts, in either order', () => {
  const live = `${liveLines().join('\n')}\n`;
  const all = liveLines();
  const bak = `${all.slice(0, 6).join('\n')}\n`; // prompts 0 and 1 (partially), a strict prefix of the live bytes
  assert.ok(live.startsWith(bak));
  const baseline = (() => {
    const { db } = makeStore();
    manifest.replaceDigest(db, '/p/live.jsonl', passRows('/p/live.jsonl', live), 1);
    return digestRowsOf(db).map((r) => [r.turn_id, r.calls_total, r.errors_total, r.digest_json, r.source_path]);
  })();
  for (const order of [['live', 'bak'], ['bak', 'live']]) {
    const { db } = makeStore();
    for (const which of order) {
      const file = `/p/${which}.jsonl`;
      manifest.replaceDigest(db, file, passRows(file, which === 'live' ? live : bak), 1);
    }
    const got = digestRowsOf(db).map((r) => [r.turn_id, r.calls_total, r.errors_total, r.digest_json, r.source_path]);
    assert.deepEqual(got.map((r) => r.slice(0, 4)), baseline.map((r) => r.slice(0, 4)), `counts unchanged (${order.join(' then ')})`);
    assert.ok(got.every((r) => r[4] === '/p/live.jsonl'), 'the live member owns every turn it reports');
  }
});

test('the row with more calls wins across members, even when it comes from the shorter .bak', () => {
  const { db } = makeStore();
  const richBak = `${[cUser('u0', 'prompt 0 here', 0), cUse('a', 'Read', {}, 1), cUse('b', 'Read', {}, 2), cUse('c', 'Read', {}, 3)].join('\n')}\n`;
  const poorLive = `${[cUser('u0', 'prompt 0 here', 0), cUse('a', 'Read', {}, 1)].join('\n')}\n`; // e.g. after an in-place compaction
  manifest.replaceDigest(db, '/p/live.jsonl', passRows('/p/live.jsonl', poorLive), 1);
  manifest.replaceDigest(db, '/p/live.jsonl.bak', passRows('/p/live.jsonl.bak', richBak), 2);
  const rows = digestRowsOf(db).filter((r) => r.turn_id !== 'setup');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].calls_total, 3);
  assert.equal(rows[0].source_path, '/p/live.jsonl.bak');
});

// ---- The size cap ---------------------------------------------------------------------------------------

test('a turn with 500 edited paths, 3 long failed commands and 5 long agent labels stays under 4,096 bytes', () => {
  const { db } = makeStore();
  const lines = [cUser('u1', 'edit everything', 0)];
  for (let i = 0; i < 500; i += 1) {
    lines.push(cUse(`e${i}`, 'Edit', { file_path: `/very/long/${'d'.repeat(300)}/file-${String(i).padStart(3, '0')}.js`, old_string: 'a', new_string: 'b' }, 1), cRes(`e${i}`, 1));
  }
  for (let i = 0; i < 4; i += 1) lines.push(cUse(`f${i}`, 'Bash', { command: `npm run ${'x'.repeat(400)} ${i}` }, 2), cRes(`f${i}`, 2, { error: true, text: 'Exit code 3' }));
  for (let i = 0; i < 8; i += 1) lines.push(cUse(`g${i}`, 'Task', { description: `agent ${i} ${'y'.repeat(300)}` }, 3));
  lines.push(cUse('tt', 'Bash', { command: `node --test ${'z'.repeat(400)}` }, 4));
  const text = `${lines.join('\n')}\n`;
  const rows = passRows('/p/big.jsonl', text);
  const big = rows.find((r) => r.turn_id !== 'setup');
  assert.ok(Buffer.byteLength(big.digest_json) <= 4096, `digest_json is ${Buffer.byteLength(big.digest_json)} bytes`);
  const doc = JSON.parse(big.digest_json);
  assert.ok(doc.edited.length >= 1 && doc.edited.length <= 20);
  assert.ok(doc.edited.every((e) => e.path.length <= 160));
  assert.ok(doc.failed.length <= 3 && doc.agents.length <= 5);
  manifest.replaceDigest(db, '/p/big.jsonl', rows, 1); // the CHECK constraint accepts it
  assert.equal(digestRowsOf(db).length, rows.length);
  // The plain caps, before any shrinking, stay within the documented shape.
  const small = passRows('/p/small.jsonl', `${[cUser('u1', 'edit', 0), ...Array.from({ length: 30 }, (_, i) => cUse(`s${i}`, 'Edit', { file_path: `/a/${i}.js` }, 1))].join('\n')}\n`);
  assert.equal(JSON.parse(small.find((r) => r.turn_id !== 'setup').digest_json).edited.length, 20);
});

// ---- the idle pass, the archive pass, the worker op -------------------------------------------------------------

function writeAged(file, text, ageMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const t = (NOW - ageMs) / 1000;
  fs.utimesSync(file, t, t);
}

test('the idle pass digests an idle Claude file found on disk (no manifest row) and a Codex rollout once, then again only when the size changes', async () => {
  const env = makeStore();
  const id = uuid(3);
  const live = path.join(projectsRoot, '-p', `${id}.jsonl`);
  const liveText = `${liveLines().join('\n')}\n`;
  writeAged(live, liveText, DAY);
  const cid = uuid(4);
  const rollout = path.join(codexDir, '2026', '09', '01', `rollout-2026-09-01T10-00-00-${cid}.jsonl`);
  const codexText = `${[xUser('codex prompt here', 0), xCall(1, { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'c1' })].join('\n')}\n`;
  writeAged(rollout, codexText, DAY);
  env.db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run(id, 'ctm-3');
  const opts = { isPrimary: true, store: env.store, projectsRoot, dataDir, codexSessionsDir: codexDir };

  const first = await archiver.runDigestCycle(opts);
  assert.deepEqual(first.errors, []);
  assert.equal(first.digested, 2);
  const rows = digestRowsOf(env.db);
  assert.equal(rows.filter((r) => r.source_path === live).length, 3);
  assert.ok(rows.filter((r) => r.source_path === live).every((r) => r.session_id === 'ctm-3' && r.source_size === Buffer.byteLength(liveText)));
  assert.ok(rows.some((r) => r.source_path === rollout && r.session_id === cid), 'an unknown Codex thread keys on its own id');

  const again = await archiver.runDigestCycle(opts);
  assert.equal(again.digested, 0, 'same size, nothing to do');

  fs.appendFileSync(live, `${cUser('u9', 'one more prompt', 40)}\n${cUse('z', 'Read', {}, 41)}\n`);
  const t = (NOW - DAY) / 1000;
  fs.utimesSync(live, t, t);
  const grown = await archiver.runDigestCycle(opts);
  assert.equal(grown.digested, 1);
  assert.equal(digestRowsOf(env.db).filter((r) => r.source_path === live).length, 4);

  const fresh = makeStore();
  assert.equal((await archiver.runDigestCycle({ isPrimary: false, store: fresh.store, projectsRoot, dataDir })).skipped, 'not_primary');
});

test('a 0-byte Claude main file is digested once and is no longer a stale candidate', async () => {
  const env = makeStore();
  const live = path.join(projectsRoot, '-p', `${uuid(9)}.jsonl`);
  writeAged(live, '', DAY);
  const first = await archiver.runDigestCycle({ isPrimary: true, store: env.store, projectsRoot, dataDir });
  assert.deepEqual(first.errors, []);
  assert.equal(first.digested, 1);
  const rows = digestRowsOf(env.db).filter((r) => r.source_path === live);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source_size, 0);
  assert.equal((await archiver.runDigestCycle({ isPrimary: true, store: env.store, projectsRoot, dataDir })).digested, 0);
});

test('a file modified in the last 15 minutes is not digested yet', async () => {
  const env = makeStore();
  const id = uuid(5);
  const live = path.join(projectsRoot, '-p', `${id}.jsonl`);
  writeAged(live, `${liveLines().join('\n')}\n`, 60 * 1000);
  assert.equal((await archiver.runDigestCycle({ isPrimary: true, store: env.store, projectsRoot, dataDir })).digested, 0);
});

test('archiving a unit writes its digest in the same pass; the rows equal an idle-pass digest of the same bytes', async () => {
  const env = makeStore();
  const id = uuid(6);
  const project = path.join(projectsRoot, '-p');
  const live = path.join(project, `${id}.jsonl`);
  writeAged(live, `${liveLines().join('\n')}\n`, 9 * DAY);
  env.db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)').run(id, 'ctm-6');
  ingestJsonlFile(env.db, { filePath: live, provider: 'claude', agentSessionId: id, ctmSessionId: 'ctm-6' });
  await digestFile(env.store, { sourcePath: live, provider: 'claude', sessionId: 'ctm-6' });
  const viaIdle = stable(digestRowsOf(env.db));
  env.db.prepare('DELETE FROM session_action_digest').run();

  const result = await archiver.archiveUnit({ unitId: id, provider: 'claude', ctmSessionId: 'ctm-6', members: [{ sourcePath: live, memberKind: 'main' }] },
    { isPrimary: true, store: env.store, projectsRoot, dataDir, trashRoot, codexSessionsDir: codexDir, minBytes: 0, reserveBytes: 0 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.skipped, '');
  assert.equal(result.archived, 1);
  assert.deepEqual(stable(digestRowsOf(env.db)), viaIdle);
  assert.ok(viaIdle.length >= 3);
  // The original stays in place (never removed) and digests to the same rows.
  assert.equal(fs.existsSync(live), true, 'the original stays');
  transcriptSource.setDefaultManifestSource({ db: () => env.db });
  try {
    const pass = await digestFile(env.store, { sourcePath: live, provider: 'claude', sessionId: 'ctm-6' });
    assert.equal(pass.rows, viaIdle.length);
  } finally {
    transcriptSource.setDefaultManifestSource({});
  }
  assert.deepEqual(stable(digestRowsOf(env.db)), viaIdle);
});

test('a digest write failure aborts the member: the original stays, nothing is archived', async () => {
  const env = makeStore();
  const id = uuid(7);
  const live = path.join(projectsRoot, '-p', `${id}.jsonl`);
  writeAged(live, `${liveLines().join('\n')}\n`, 9 * DAY);
  ingestJsonlFile(env.db, { filePath: live, provider: 'claude', agentSessionId: id, ctmSessionId: id });
  const broken = { ...env.store, replaceDigest: async () => { throw Object.assign(new Error('boom'), { code: 'SQLITE_BUSY' }); } };
  const result = await archiver.archiveUnit({ unitId: id, provider: 'claude', ctmSessionId: '', members: [{ sourcePath: live, memberKind: 'main' }] },
    { isPrimary: true, store: broken, projectsRoot, dataDir, trashRoot, codexSessionsDir: codexDir, minBytes: 0, reserveBytes: 0 });
  assert.equal(result.archived, 0);
  assert.ok(result.errors.some((e) => e.code === 'SQLITE_BUSY'));
  assert.ok(fs.existsSync(live));
  assert.equal(env.db.prepare('SELECT state FROM source_archive_manifest WHERE source_path = ?').get(live), undefined, 'the intent row is removed');
});

test('the Claude digest cursor resumes across runs, one project per call at a limit of one file', async () => {
  const env = makeStore();
  const a = path.join(projectsRoot, '-a', `${uuid(11)}.jsonl`);
  const b = path.join(projectsRoot, '-b', `${uuid(12)}.jsonl`);
  for (const f of [a, b]) writeAged(f, `${liveLines().join('\n')}\n`, DAY);
  const opts = { isPrimary: true, store: env.store, projectsRoot, dataDir, scanLimit: 1 };
  const first = await archiver.runDigestCycle(opts);
  assert.equal(first.digested, 1);
  assert.equal(first.nextClaudeDigestAfter, '-a');
  assert.equal(digestRowsOf(env.db).filter((r) => r.source_path === a).length > 0, true);
  const second = await archiver.runDigestCycle({ ...opts, claudeDigestAfter: first.nextClaudeDigestAfter });
  assert.equal(second.digested, 1);
  assert.equal(digestRowsOf(env.db).filter((r) => r.source_path === b).length > 0, true);
  const third = await archiver.runDigestCycle({ ...opts, claudeDigestAfter: second.nextClaudeDigestAfter });
  assert.equal(third.digested, 0);
  assert.equal(third.nextClaudeDigestAfter, '');
});

test('the archive worker runs the digest op off-thread through the injected store', async () => {
  const env = makeStore();
  const id = uuid(8);
  const live = path.join(projectsRoot, '-p', `${id}.jsonl`);
  writeAged(live, `${liveLines().join('\n')}\n`, DAY);
  const out = await runTranscriptGuard('digest', { isPrimary: true, projectsRoot, dataDir, codexSessionsDir: codexDir }, { store: env.store, timeoutMs: 60000 });
  assert.deepEqual(out.errors, []);
  assert.equal(out.digested, 1);
  assert.equal(digestRowsOf(env.db).filter((r) => r.source_path === live).length, 3);
});

// ---- Encapsulation --------------------------------------------------------------------------------------

test('nothing under public/ names the table (only buildResumeContext reads it)', () => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && fs.readFileSync(full).includes('session_action_digest')) hits.push(full);
    }
  };
  walk(path.join(__dirname, '..', 'public'));
  assert.deepEqual(hits, []);
});

// ---- the digest line carry is bounded ---------------------------------------------------------------------------

// Stream-write ONE oversized but trigger-shaped line, never holding it as a JS string: the
// digest pass would otherwise `_parseLine` the whole thing. Returned file size includes the
// trailing newline.
function writeGiantLine(file, totalBytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w');
  try {
    const prefix = '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Bash"},"';
    fs.writeSync(fd, prefix);
    const chunk = Buffer.alloc(1024 * 1024, 0x78); // 'x'
    let written = Buffer.byteLength(prefix);
    while (written + chunk.length <= totalBytes) { fs.writeSync(fd, chunk); written += chunk.length; }
    if (written < totalBytes) { fs.writeSync(fd, Buffer.alloc(totalBytes - written, 0x78)); }
    fs.writeSync(fd, '\n');
  } finally {
    fs.closeSync(fd);
  }
  return fs.statSync(file).size;
}

test('a 64 MiB single line is dropped by the carry cap, never buffered whole (peak heap growth < 16 MiB)', async () => {
  const env = makeStore();
  const big = path.join(projectsRoot, '-big', `${uuid(99)}.jsonl`);
  const size = writeGiantLine(big, 64 * 1024 * 1024);

  const before = process.memoryUsage().heapUsed;
  let peak = before;
  const sampler = setInterval(() => { const m = process.memoryUsage().heapUsed; if (m > peak) peak = m; }, 5);
  let result;
  try {
    result = await digestFile(env.store, { sourcePath: big, provider: 'claude', sessionId: 'ctm-big' });
  } finally {
    clearInterval(sampler);
  }
  const after = process.memoryUsage().heapUsed;

  assert.equal(result.size, size, 'the whole file was read');
  assert.equal(result.linesDropped, 1, 'the oversize line is dropped, not delivered');
  assert.ok(peak - before < 16 * 1024 * 1024, `peak heap growth ${((peak - before) / 1048576).toFixed(1)} MiB must be < 16 MiB`);
  assert.ok(after - before < 16 * 1024 * 1024, `settled heap growth ${((after - before) / 1048576).toFixed(1)} MiB must be < 16 MiB`);
  assert.equal(fs.existsSync(big), true, 'the source is never modified');
});

test('_feedLines bounds the carry and counts every dropped oversize line', async () => {
  const { _feedLines } = require('../lib/transcript-digest-runner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-feedlines-'));
  try {
    const file = path.join(dir, 'mixed.jsonl');
    const small = Buffer.from('{"ok":1}');
    const oversize = Buffer.alloc(64, 0x78);
    // small \n oversize \n small(no newline)
    fs.writeFileSync(file, Buffer.concat([small, Buffer.from('\n'), oversize, Buffer.from('\n'), small]));
    const seen = [];
    const read = await _feedLines(transcriptSource.createTranscriptReadStream(file), (line, start) => seen.push({ line: line.toString(), start }), { maxLineBytes: 16 });
    assert.equal(read.linesDropped, 1, 'the 64-byte line over a 16-byte cap is dropped');
    assert.deepEqual(seen.map((s) => s.line), ['{"ok":1}', '{"ok":1}'], 'only the under-cap lines are delivered');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
