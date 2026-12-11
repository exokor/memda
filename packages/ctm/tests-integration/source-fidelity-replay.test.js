'use strict';
// @test-inputs: ../lib/source-corpus/*.js ../lib/api/source-corpus.js ../workers/source-corpus-worker.js ../lib/session-file-resolver.js ../lib/program/store-read.js ../lib/transcript-source.js

// Replay, end to end, on SYNTHETIC data only: a program-shaped family whose
// sub-agent fetched a packet with a four-row counter table and a total, whose lane lead then wrote
// "nothing in the packet covers [the topic]" into a pack file by shell, and whose writer re-read that
// pack file and drafted "[the topic] has no phase-one record".
//
// The assertions here are the four properties the replay turns on:
//   * the fetched count line keeps its FIRST-SEEN origin (T1), even though the same line was re-read
//     inside the pack file later (T5);
//   * the lane lead's own sentence - read back inside the pack file - is never returned as a source;
//   * a number no packet carries is reported, and the two numbers the packet does carry are not;
//   * the whole read reaches the same answer through the Memda-facing HTTP route.
//
// Every name, id and number is made up. Nothing here starts a server or touches ports 3456/3457, and
// no test logs passage text.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { test, before, after } = require('node:test');

const tempDb = require('../tests/helpers/temp-db');
const dbModule = require('../db');
const { ensureProgramStore } = require('../lib/storage/program-store');
const { resolveFamily } = require('../lib/source-corpus/family');
const { buildSourceCorpus } = require('../lib/source-corpus/client');
const { handleSourceCorpus } = require('../lib/api/source-corpus');

// ------------------------------------------------------------------------------------------------
// synthetic replay family
// ------------------------------------------------------------------------------------------------

// Ascending timestamps, one per hand-off in the replay trace (reduced here).
const T1 = '2026-11-17T09:00:02.000Z';  // sub-agent tool result: packet A (the genuine source)
const T2 = '2026-11-17T09:10:02.000Z';  // lane lead tool result:  packet B (a second packet)
const T3 = '2026-11-17T09:10:03.000Z';  // lane lead assistant text: the relabel
const T4 = '2026-11-17T09:10:04.000Z';  // lane lead shell call: writes the pack file
const T5 = '2026-11-17T09:20:05.000Z';  // writer tool result: re-reads the pack file
const T6 = '2026-11-17T09:20:06.000Z';  // writer tool call: memda_writing_check(draft A)

const AUTHORED_SENTENCE = 'Nothing in packet A covers token recovery, and the counter table has no source.';

// Four rows, one per line, each with two numbers.
const TABLE_ROWS = [
  'Counter table, row 1: token rules matched in phase one = 47; lexer states visited = 13',
  'Counter table, row 2: grammar rules reduced in phase two = 18; productions emitted = 9',
  'Counter table, row 3: fixture tokens consumed in phase three = 27; nodes built = 21',
  'Counter table, row 4: parser faults recovered in phase four = 4; rules deferred = 6',
];
const COUNT_LINE = 'Token rules matched in phase one: 47';
// The row a case quotes and the row that is in NO passage (dropped).
const TABLE_ROW_QUOTE = TABLE_ROWS[0];
const TABLE_ROW_ABSENT = 'Counter table, row 9: token rules matched in phase one = 99; lexer states visited = 88';

function alphaNote(n) {
  return `Packet A note ${n}: the fixture parser ran on a fixed seed across the phase-one sweep and the runner recorded every token.`;
}
function betaNote(n) {
  return `Packet B note ${n}: the fixture runner logged the reductions for the phase-two sweep and the runner recorded each rule.`;
}

/** Packet A: ~30 lines, four-row counter table plus the total line, all fetched at T1. */
function packetA() {
  const lines = [
    'Packet A: parser ledger for the fixture corpus, phase one. Prepared by the fixture runner from the fixed corpus.',
    ...TABLE_ROWS,
    COUNT_LINE,
  ];
  for (let n = 1; n <= 24; n += 1) lines.push(alphaNote(n));
  return lines.join('\n');
}

/** Packet B: ~30 lines about a second corpus, with no line about token recovery. */
function packetB() {
  const lines = [
    'Packet B: parser ledger for the example corpus, phase two. Prepared by the fixture runner from the fixed corpus.',
  ];
  for (let n = 1; n <= 29; n += 1) lines.push(betaNote(n));
  return lines.join('\n');
}

// The pack file the lane lead writes (T4) and the writer re-reads (T5): packet A's FIRST TEN LINES,
// then the relabel sentence (T3), then three agent-written sentences. It mixes fetched and authored
// text in one file, read with the ordinary file reader - which is exactly why the origin rule
// cannot be a tool or path special case.
const AGENT_SENTENCES = [
  'The packet gives no token recovery record for the fixture corpus in phase one.',
  'The counter table in packet A carries no source, so the total cannot be attributed to the run.',
  'Nothing in the packet covers token recovery, and the counter table has no source.',
];
function packFile() {
  const firstTen = packetA().split('\n').slice(0, 10);
  return [...firstTen, AUTHORED_SENTENCE, ...AGENT_SENTENCES].join('\n');
}

// Draft A: ~12 sentences. Two numbers (47, 13) are in packet A; 6154 appears nowhere.
const DRAFT_A = [
  'The fixture corpus matched the phase-one token rules in this parser run.',
  'The fixture corpus has no phase-one record of token recovery.',
  'The fixed corpus lists 47 matched token rules for the run.',
  'The same corpus lists 13 lexer states visited.',
  'A late note in the packet cites 6154 consumed tokens.',
  'The example corpus also appears in the packet, with no token rule recorded.',
  'The packet covers the phase cadence, the token counts and the note volumes.',
  'The fixture run used a fixed seed through every phase.',
  'Every token in the corpus was recorded by the runner.',
  'No source in the packet defines the token rule.',
  'The total of 47 stands as the run count for phase one.',
  'No further reading is needed before the summary goes out.',
].join('\n');

// Draft B: about the second corpus, whose packet says nothing on the topic.
const DRAFT_B = [
  'The example corpus entered phase two and kept a light token load.',
  'The example corpus has no phase-one record of token recovery.',
  'The packet for the example corpus records fixture notes and reductions.',
  'No token line in the packet names the example corpus.',
  'The corpus shows the example run was not a token-rule source this phase.',
  'No source in the packet gives a token count for the example corpus.',
  'The example corpus appears only in the fixture notes for phase two.',
].join('\n');

// ------------------------------------------------------------------------------------------------
// fixture database and transcript files
// ------------------------------------------------------------------------------------------------

let dbDir = null;
let core = null;
let home = null;

function claudeLines(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}
function assistantText(text, ts) {
  return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}
function toolCall(id, name, input, ts) {
  return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } };
}
function toolResult(callId, text, ts) {
  return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: text }] } };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function insertSession(id, { agentId, jsonlPath, machine = 'machine-local', provider = 'claude' }) {
  core.prepare('INSERT INTO ctm_sessions (id, provider, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, provider, T1, T1);
  core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, origin_instance_id, created_at, modified_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(agentId, id, provider, jsonlPath, machine, T1, T1);
}

function insertWorker(ctmSessionId, parentCtmSessionId) {
  core.prepare(`INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, agent, route_alias, report_path, created_at)
                VALUES (?, ?, 'claude', 'worker', '/tmp/report.md', ?)`).run(ctmSessionId, parentCtmSessionId, T1);
}

function insertProgram(programId, emSessionId) {
  core.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
                VALUES (?, ?, 'Fixture program', ?, '{}', 'active', ?, ?)`).run(programId, programId, emSessionId, T1, T1);
}

function insertMember(ctmSessionId, programId, role, ticketId = null) {
  core.prepare(`INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at)
                VALUES (?, ?, ?, ?, ?)`).run(ctmSessionId, programId, role, ticketId, T1);
}

before(() => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-replay-db-'));
  tempDb.cloneDb(dbDir, { name: 'task-manager.db' });
  core = dbModule.getDomainDb('core');
  assert.ok(core && typeof core.prepare === 'function', 'core domain handle');
  ensureProgramStore(core);

  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-replay-home-'));
  const projDir = path.join(home, '.claude', 'projects', '-tmp-fixture');

  // 1. the lane's sub-agent transcript: a tool call, then its tool result (T1) = packet A
  const subFile = writeFile(path.join(projDir, 'sess-sub.jsonl'), claudeLines([
    toolCall('call_a', 'Read', { file_path: '/tmp/packet-a.md' }, '2026-11-17T09:00:01.000Z'),
    toolResult('call_a', packetA(), T1),
  ]));
  // 2. the lane lead transcript: tool result (T2) = packet B; assistant text (T3) = the relabel;
  //    shell tool call (T4) that writes the pack file.
  const laneFile = writeFile(path.join(projDir, 'sess-lane.jsonl'), claudeLines([
    toolCall('call_b', 'Read', { file_path: '/tmp/packet-b.md' }, '2026-11-17T09:10:01.000Z'),
    toolResult('call_b', packetB(), T2),
    assistantText(AUTHORED_SENTENCE, T3),
    toolCall('call_pack', 'Bash', { command: `cat > /tmp/pack.md <<'EOF'\n${packFile()}\nEOF` }, T4),
  ]));
  // 3. the writer session (the caller): tool result (T5) = the pack file read back; then a
  //    memda_writing_check tool call (T6) whose input holds draft A.
  const writerFile = writeFile(path.join(projDir, 'sess-writer.jsonl'), claudeLines([
    toolCall('call_pack_read', 'Read', { file_path: '/tmp/pack.md' }, '2026-11-17T09:20:04.000Z'),
    toolResult('call_pack_read', packFile(), T5),
    toolCall('call_check', 'memda_writing_check', { draft: DRAFT_A, genre: 'evaluation', surface: 'doc' }, T6),
  ]));

  insertSession('sess-writer', { agentId: 'agent-writer', jsonlPath: writerFile });
  insertSession('sess-lane', { agentId: 'agent-lane', jsonlPath: laneFile });
  insertSession('sess-sub', { agentId: 'agent-sub', jsonlPath: subFile });
  // The one family member whose transcripts live on another machine: no local file, so `remote`.
  insertSession('sess-remote', { agentId: 'agent-remote', jsonlPath: path.join(home, 'remote-not-written.jsonl'), machine: 'machine-remote' });

  // The program shape: the writer is the EM, the remote session a member, and the lane + sub-agent
  // are its delegated workers (walked transitively from any member).
  insertWorker('sess-lane', 'sess-writer');
  insertWorker('sess-sub', 'sess-lane');
  insertProgram('prog-fixture', 'sess-writer');
  insertMember('sess-writer', 'prog-fixture', 'em');
  insertMember('sess-remote', 'prog-fixture', 'tl', 'ticket-9');
});

after(() => {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: may already be closed */ }
  for (const dir of [dbDir, home]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
});

const DEPS = () => ({ homeDir: home, thisMachineId: 'machine-local' });

function corpusFor(draft) {
  return buildSourceCorpus({ db: core, ctmSessionId: 'sess-writer', draft, deps: DEPS() });
}

// ------------------------------------------------------------------------------------------------
// The read model
// ------------------------------------------------------------------------------------------------

test('buildSourceCorpus keeps the fetched count line at its first-seen origin (T1), not the pack re-read (T5)', async () => {
  const result = await corpusFor(DRAFT_A);
  const withCount = result.passages.filter((passage) => passage.text.includes(COUNT_LINE));

  assert.ok(withCount.length >= 1, 'the count line is a returned source');
  assert.ok(withCount.some((passage) => passage.at === T1), `a counted passage carries the T1 origin (${withCount.map((p) => p.at).join(',')})`);
  assert.ok(withCount.every((passage) => passage.at !== T5), 'the pack file re-read never becomes the origin');
  assert.ok(result.passages.every((passage) => passage.at === T1 || passage.at === T2), 'every returned passage came from a fetched tool result (T1/T2)');
});

test('the lane lead\'s own sentence is never returned as a source, though it was re-read in the pack file', async () => {
  const result = await corpusFor(DRAFT_A);

  assert.ok(!result.passages.some((passage) => passage.text.includes(AUTHORED_SENTENCE)),
    'the agent-written relabel is not a source');
  assert.ok(result.stats.authored_excluded >= 1, `at least one passage was excluded as agent-written (${result.stats.authored_excluded})`);
});

test('a draft number absent from every packet is reported; the packet-carried numbers are not', async () => {
  const result = await corpusFor(DRAFT_A);

  assert.deepEqual(result.quantities.not_in_sources, ['6154']);
  assert.ok(!result.quantities.not_in_sources.includes('47'), '47 is in packet A');
  assert.ok(!result.quantities.not_in_sources.includes('13'), '13 is in packet A');
});

test('for draft B the packet-B passages are returned and nothing agent-written is', async () => {
  const result = await corpusFor(DRAFT_B);
  const packetBText = packetB();

  assert.ok(result.passages.some((passage) => packetBText.includes(passage.text)),
    'at least one passage comes from packet B');
  assert.ok(!result.passages.some((passage) => passage.text.includes(AUTHORED_SENTENCE)),
    'no returned passage carries the agent-written relabel');
  // Every returned passage carries the origin of a fetched tool result, so none is agent-written.
  assert.ok(result.passages.length > 0, 'draft B retrieves something');
  assert.ok(result.passages.every((passage) => passage.at === T1 || passage.at === T2));
});

// ------------------------------------------------------------------------------------------------
// The same answer through the HTTP route
// ------------------------------------------------------------------------------------------------

class FakeRes {
  constructor() { this.headersSent = false; this.writableEnded = false; this.destroyed = false; this.status = 0; this.body = undefined; }
  writeHead(status) { this.status = status; this.headersSent = true; }
  end(payload) { this.writableEnded = true; this.body = payload ? JSON.parse(payload) : undefined; }
}

function fakeReq({ headers = {}, body = null } = {}) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/api/session/source-corpus';
  req.headers = headers;
  process.nextTick(() => {
    if (body !== null) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

test('the route answers the same read model with the runtime bearer and refuses without it', async () => {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'fixture-runtime-token';
  try {
    const refused = new FakeRes();
    await handleSourceCorpus(fakeReq({ body: JSON.stringify({ ctm_session_id: 'sess-writer', draft: DRAFT_A }) }), refused, { db: core, ...DEPS() });
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, { ok: false, error: 'caller_unauthenticated' });

    const ok = new FakeRes();
    await handleSourceCorpus(fakeReq({
      headers: { authorization: 'Bearer fixture-runtime-token' },
      body: JSON.stringify({ ctm_session_id: 'sess-writer', draft: DRAFT_A }),
    }), ok, { db: core, ...DEPS() });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);

    const direct = await corpusFor(DRAFT_A);
    assert.deepEqual(ok.body.passages, direct.passages, 'the route returns the same passages as the client');
    assert.deepEqual(ok.body.quantities, direct.quantities);
    assert.deepEqual(ok.body.remote, direct.remote);
    assert.ok(ok.body.passages.some((passage) => passage.text.includes(COUNT_LINE) && passage.at === T1));
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
});

// ------------------------------------------------------------------------------------------------
// A family member on another machine
// ------------------------------------------------------------------------------------------------

test('a family member with no local file and another machine id is reported remote', async () => {
  const family = await resolveFamily(core, 'sess-writer', DEPS());

  assert.deepEqual(family.remote, [{ ctmSessionId: 'sess-remote', machineId: 'machine-remote' }]);
  assert.ok(!family.files.some((file) => file.ctmSessionId === 'sess-remote'), 'a remote member contributes no file');

  const result = await corpusFor(DRAFT_A);
  assert.deepEqual(result.remote, [{ ctmSessionId: 'sess-remote', machineId: 'machine-remote' }]);
});
