'use strict';
// @test-inputs: ../lib/source-corpus/*.js ../lib/transcript-source.js ../workers/source-corpus-worker.js ../lib/api/source-corpus.js ../lib/api/agent-memory.js ../lib/session-file-resolver.js ../lib/program/store-read.js ../lib/storage/program-store.js

// Integration
// tier: a fixture DB (core domain handle) plus transcript files under a temp HOME. Made-up names and
// ids only. Nothing here starts a server or touches ports 3456/3457.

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
const { scanCorpus, MAX_SCAN_BYTES } = require('../lib/source-corpus/scan');
const { runWorker, buildSourceCorpus } = require('../lib/source-corpus/client');
const { handleSourceCorpus, MAX_BODY_BYTES } = require('../lib/api/source-corpus');
const { DEFAULT_BUDGET_CHARS, terms, quantities, quantityForms } = require('../lib/source-corpus/text');

// ------------------------------------------------------------------------------------------------
// fixtures
// ------------------------------------------------------------------------------------------------

const TS = '2026-11-17T10:00:00.000Z';
let dbDir = null;
let core = null;
let home = null;

before(() => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-corpus-db-'));
  tempDb.cloneDb(dbDir, { name: 'task-manager.db' });
  core = dbModule.getDomainDb('core');
  assert.ok(core && typeof core.prepare === 'function', 'core domain handle');
  // The program store is ENSURE-ONLY: nothing calls it at boot.
  ensureProgramStore(core);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-corpus-home-'));
  // A known session row for the route tests (they inject the family and the scan, so no
  // transcript file is needed for it).
  insertSession('sess-route', { agentId: 'agent-route', jsonlPath: path.join(home, 'route-not-written.jsonl') });
});

after(() => {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: may already be closed */ }
  for (const dir of [dbDir, home]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
});

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-source-corpus-${label}-`));
}

function claudeLines(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function assistantText(text, ts = TS) {
  return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}
function toolCall(id, name, input, ts = TS) {
  return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } };
}
function toolResult(callId, text, ts = TS) {
  return { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: text }] } };
}

function fileEntry(filePath, content, { mtimeMs = 1000, provider = 'claude', kind = 'transcript', ctmSessionId = 'sess-x' } = {}) {
  return { path: filePath, provider, kind, ctmSessionId, mtimeMs, size: Buffer.byteLength(content) };
}

/** An `open` over an in-memory {path: content} map — the scan never touches the filesystem. */
function memOpen(contentByPath) {
  return function open(file) {
    return (async function* lines() {
      const content = contentByPath.get(file.path);
      if (content === undefined) {
        const error = new Error(`ENOENT: ${file.path}`);
        error.code = 'ENOENT';
        throw error;
      }
      for (const line of content.split('\n')) yield line;
    })();
  };
}

/** An `open` that reads the real files a resolveFamily fixture produced. */
function fsOpen() {
  return function open(file) {
    return (async function* lines() {
      const text = await fs.promises.readFile(file.path, 'utf8');
      for (const line of text.split('\n')) yield line;
    })();
  };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function insertSession(id, { agentId, jsonlPath, machine = 'machine-local', provider = 'claude' }) {
  core.prepare('INSERT INTO ctm_sessions (id, provider, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, provider, TS, TS);
  core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, origin_instance_id, created_at, modified_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(agentId, id, provider, jsonlPath, machine, TS, TS);
}

function insertWorker(ctmSessionId, parentCtmSessionId) {
  core.prepare(`INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, agent, route_alias, report_path, created_at)
                VALUES (?, ?, 'claude', 'worker', '/tmp/report.md', ?)`).run(ctmSessionId, parentCtmSessionId, TS);
}

function insertProgram(programId, emSessionId) {
  core.prepare(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
                VALUES (?, ?, 'Fixture program', ?, '{}', 'active', ?, ?)`).run(programId, programId, emSessionId, TS, TS);
}

function insertMember(ctmSessionId, programId, role, ticketId = null) {
  core.prepare(`INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at)
                VALUES (?, ?, ?, ?, ?)`).run(ctmSessionId, programId, role, ticketId, TS);
}

function insertLane(ticketId, programId, ctmSessionId) {
  core.prepare(`INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md,
                  repo_root, ctm_session_id, model_choice_json, created_at, updated_at)
                VALUES (?, ?, ?, 'Fixture lane', 'implementation', 'multi_wp', 'scope', 'source', '/tmp/repo', ?, '{}', ?, ?)`)
    .run(ticketId, programId, ticketId.toLowerCase(), ctmSessionId, TS, TS);
}

// ------------------------------------------------------------------------------------------------
// The family graph and remote members
// ------------------------------------------------------------------------------------------------

test('resolveFamily returns the lone session, and one program family from any member or worker id', async () => {
  const root = tmpDir('family');
  const projDir = path.join(root, '.claude', 'projects', '-tmp-fixture');
  const fileOf = (id) => writeFile(path.join(projDir, `${id}.jsonl`), claudeLines([assistantText(`transcript of ${id}`)]));
  const subFile = writeFile(path.join(projDir, 'sess-root', 'subagents', 'agent-aaa.jsonl'), claudeLines([assistantText('subagent row')]));

  const ids = ['sess-root', 'sess-peer', 'sess-lane', 'sess-worker', 'sess-laneworker', 'sess-lone', 'sess-remote'];
  const files = new Map();
  for (const id of ids) {
    const filePath = id === 'sess-remote' ? path.join(projDir, 'sess-remote-absent.jsonl') : fileOf(id);
    files.set(id, filePath);
    insertSession(id, { agentId: `agent-${id}`, jsonlPath: filePath, machine: id === 'sess-remote' ? 'machine-remote' : 'machine-local' });
  }
  insertWorker('sess-peer', 'sess-root');
  insertWorker('sess-worker', 'sess-peer');
  insertWorker('sess-laneworker', 'sess-lane');
  insertProgram('prog-fixture', 'sess-root');
  insertMember('sess-root', 'prog-fixture', 'em');
  insertMember('sess-peer', 'prog-fixture', 'tl', 'ticket-1');
  insertMember('sess-remote', 'prog-fixture', 'tl', 'ticket-2');
  insertLane('ticket-1', 'prog-fixture', 'sess-lane');

  const deps = { homeDir: root, thisMachineId: 'machine-local' };

  // A lone session: only itself, only its own transcript.
  const lone = await resolveFamily(core, 'sess-lone', deps);
  assert.deepEqual(lone.members.map((m) => m.ctmSessionId), ['sess-lone']);
  assert.deepEqual(lone.files.map((f) => f.path), [files.get('sess-lone')]);
  assert.deepEqual(lone.files.map((f) => f.kind), ['transcript']);
  assert.deepEqual(lone.remote, []);

  // Every local member: the lead and its worker reach the same family from either id.
  const localIds = ['sess-lane', 'sess-laneworker', 'sess-peer', 'sess-root', 'sess-worker'];
  const expected = [...localIds, 'sess-remote'].sort();
  const fromRoot = await resolveFamily(core, 'sess-root', deps);
  assert.deepEqual([...fromRoot.members.map((m) => m.ctmSessionId)].sort(), expected);
  const fromWorker = await resolveFamily(core, 'sess-worker', deps);
  assert.deepEqual([...fromWorker.members.map((m) => m.ctmSessionId)].sort(), expected);
  for (const family of [fromRoot, fromWorker]) {
    const paths = family.files.map((f) => f.path).sort();
    assert.deepEqual(paths, [...localIds.map((id) => files.get(id)), subFile].sort(), 'every local member transcript plus the root sub-agent');
    assert.ok(family.files.some((f) => f.kind === 'subagent' && f.path === subFile), 'sub-agent transcript is kind subagent');
  }

  // A member whose machine is not this one contributes no file and appears in remote.
  assert.deepEqual(fromRoot.remote, [{ ctmSessionId: 'sess-remote', machineId: 'machine-remote' }]);
  assert.ok(!fromRoot.files.some((f) => f.ctmSessionId === 'sess-remote'), 'a remote member contributes no file');
  assert.ok(!fromRoot.remote.some((r) => r.ctmSessionId === 'sess-root'), 'a member with local files is never remote');
});

test('a member with no local file on THIS machine is not reported remote', async () => {
  const root = tmpDir('family-local-missing');
  insertSession('sess-nofile', { agentId: 'agent-nofile', jsonlPath: path.join(root, 'never-written.jsonl'), machine: 'machine-local' });
  const family = await resolveFamily(core, 'sess-nofile', { homeDir: root, thisMachineId: 'machine-local' });
  assert.deepEqual(family.files, []);
  assert.deepEqual(family.remote, [], 'same machine means no cross-machine read to report');
});

// ------------------------------------------------------------------------------------------------
// Provenance
// ------------------------------------------------------------------------------------------------

const SRC = 'team alpha completed 12 reviews in the 2026 cycle';
const SRC_DRAFT = 'Team alpha completed 12 reviews in the 2026 cycle.';

test('the first tool result is fetched; the later re-read of text the model typed is excluded', async () => {
  const file = '/tmp/fixture/provenance.jsonl';
  const content = claudeLines([
    toolCall('call_read', 'Read', { file_path: '/tmp/packet.md' }, '2026-11-17T10:00:00.000Z'),
    toolResult('call_read', SRC, '2026-11-17T10:00:01.000Z'),
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: SRC }, '2026-11-17T10:00:02.000Z'),
    toolCall('call_reread', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:03.000Z'),
    toolResult('call_reread', `${SRC}\n(end of file)`, '2026-11-17T10:00:04.000Z'),
  ]);
  const result = await scanCorpus({ files: [fileEntry(file, content)], draft: SRC_DRAFT, open: memOpen(new Map([[file, content]])) });

  assert.equal(result.passages.length, 1, 'only the fetched copy is returned');
  assert.equal(result.passages[0].text, SRC);
  assert.equal(result.passages[0].id, 'F1');
  assert.equal(result.stats.authored_excluded, 1, 'the re-read copy is counted as authored');
});

test('the reverse order (model writes first, a tool returns it later) excludes the passage', async () => {
  const file = '/tmp/fixture/provenance-reverse.jsonl';
  const content = claudeLines([
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: SRC }, '2026-11-17T10:00:00.000Z'),
    toolCall('call_read', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:01.000Z'),
    toolResult('call_read', SRC, '2026-11-17T10:00:02.000Z'),
  ]);
  const result = await scanCorpus({ files: [fileEntry(file, content)], draft: SRC_DRAFT, open: memOpen(new Map([[file, content]])) });

  assert.deepEqual(result.passages, []);
  assert.equal(result.stats.authored_excluded, 1);
});

test('a passage re-read in a newer file keeps its earliest occurrence as the origin', async () => {
  const older = '/tmp/fixture/provenance-reread-older.jsonl';
  const newer = '/tmp/fixture/provenance-reread-newer.jsonl';
  // T1: the genuine source, in the OLDER file. T2: the model copies it into a tool-call input.
  const olderContent = claudeLines([
    toolCall('call_read', 'Read', { file_path: '/tmp/packet.md' }, '2026-11-17T10:00:01.000Z'),
    toolResult('call_read', SRC, '2026-11-17T10:00:02.000Z'),
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: SRC }, '2026-11-17T10:00:03.000Z'),
  ]);
  // T3: the same text re-read in the NEWER file, which the scan visits first.
  const newerContent = claudeLines([
    toolCall('call_reread', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:04.000Z'),
    toolResult('call_reread', SRC, '2026-11-17T10:00:05.000Z'),
  ]);
  const result = await scanCorpus({
    files: [fileEntry(newer, newerContent, { mtimeMs: 2000 }), fileEntry(older, olderContent, { mtimeMs: 1000 })],
    draft: SRC_DRAFT,
    open: memOpen(new Map([[older, olderContent], [newer, newerContent]])),
  });

  assert.equal(result.stats.candidates, 1, 'one passage text is one candidate, whatever the file');
  assert.equal(result.passages.length, 1, 'the genuine source is fetched, not excluded as authored');
  assert.equal(result.passages[0].text, SRC);
  assert.equal(result.passages[0].at, '2026-11-17T10:00:02.000Z', 'the origin is the earliest occurrence');
  assert.equal(result.stats.authored_excluded, 0);
});

// ------------------------------------------------------------------------------------------------
// Retrieval and the output budget
// ------------------------------------------------------------------------------------------------

test('with 2,000 filler passages the matching passage is returned, and one over budget is skipped', async () => {
  const FILLER = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore';
  const BIG_LINE = 'alpha beta gamma delta epsilon zeta eta theta '.repeat(12);
  const BIG = `${BIG_LINE}\n${BIG_LINE}`;
  const SMALL = 'alpha beta and nothing else here at all ok';
  assert.ok(BIG.length > 1000 && BIG.length <= 1440, `the over-budget passage is one passage: ${BIG.length}`);

  const entries = [];
  for (let i = 0; i < 2000; i += 1) entries.push(toolResult(`fill-${i}`, FILLER));
  entries.push(toolCall('call_big', 'Read', { file_path: '/tmp/big.txt' }));
  entries.push(toolResult('call_big', BIG));
  entries.push(toolCall('call_small', 'Read', { file_path: '/tmp/small.txt' }));
  entries.push(toolResult('call_small', SMALL));
  const file = '/tmp/fixture/budget.jsonl';
  const content = claudeLines(entries);

  const result = await scanCorpus({
    files: [fileEntry(file, content)], draft: 'alpha beta gamma delta epsilon.',
    budgetChars: 1000, open: memOpen(new Map([[file, content]])),
  });

  assert.ok(result.stats.tool_results >= 2002, `2,000 filler results plus the matches (${result.stats.tool_results})`);
  assert.equal(result.stats.candidates, 2, 'only the two passages sharing 2+ draft terms are candidates');
  assert.equal(result.passages.length, 1, 'the over-budget passage is skipped and the next best is used');
  assert.equal(result.passages[0].text, SMALL);
  assert.equal(result.stats.kept, 1);
});

// ------------------------------------------------------------------------------------------------
// Quantities
// ------------------------------------------------------------------------------------------------

test('not_in_sources lists an absent number and omits one seen only in a non-retrieved passage', async () => {
  const file = '/tmp/fixture/quantities.jsonl';
  const content = claudeLines([
    toolCall('call_in', 'Read', { file_path: '/tmp/ledger.md' }),
    toolResult('call_in', 'the report counted 12345 items in the ledger for this period'),
    toolCall('call_out', 'Read', { file_path: '/tmp/misc.md' }),
    // Shares exactly one draft term ("99") so it is scanned for quantities but is never a candidate.
    toolResult('call_out', '99 zzz qqq vvv www yyy uuu ttt sss rrr mmm nnn'),
  ]);
  const result = await scanCorpus({
    files: [fileEntry(file, content)],
    draft: 'The report counted 12345 items and 99 stray entries and 777 missing ones.',
    open: memOpen(new Map([[file, content]])),
  });

  assert.deepEqual(result.quantities.draft, ['12345', '99', '777']);
  assert.deepEqual(result.quantities.not_in_sources, ['777']);
  assert.ok(result.passages.some((p) => p.text.includes('12345')), 'the retrieved passage carries the found number');
});

test('a number the model wrote before a tool returned it is not a source', async () => {
  const LEDGER = 'the ledger rows total 4711 for this period and nothing else here';
  const DRAFT = 'The ledger rows total 4711 for this period.';

  // The model writes 4711 first (T1), a tool result returns it later (T2): not a source.
  const authoredFirst = '/tmp/fixture/authored-first.jsonl';
  const authoredContent = claudeLines([
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: LEDGER }, '2026-11-17T10:00:01.000Z'),
    toolCall('call_read', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:02.000Z'),
    toolResult('call_read', LEDGER, '2026-11-17T10:00:03.000Z'),
  ]);
  const authored = await scanCorpus({
    files: [fileEntry(authoredFirst, authoredContent)],
    draft: DRAFT,
    open: memOpen(new Map([[authoredFirst, authoredContent]])),
  });
  assert.deepEqual(authored.quantities.draft, ['4711']);
  assert.deepEqual(authored.quantities.not_in_sources, ['4711'], 'the model invented the number');

  // The reverse order (tool result at T1, the model's copy at T2): it IS a source.
  const fetchedFirst = '/tmp/fixture/fetched-first.jsonl';
  const fetchedContent = claudeLines([
    toolCall('call_read', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:01.000Z'),
    toolResult('call_read', LEDGER, '2026-11-17T10:00:02.000Z'),
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: LEDGER }, '2026-11-17T10:00:03.000Z'),
  ]);
  const fetched = await scanCorpus({
    files: [fileEntry(fetchedFirst, fetchedContent)],
    draft: DRAFT,
    open: memOpen(new Map([[fetchedFirst, fetchedContent]])),
  });
  assert.deepEqual(fetched.quantities.not_in_sources, [], 'the tool result came first');
});

// ------------------------------------------------------------------------------------------------
// Failure isolation and the deadline
// ------------------------------------------------------------------------------------------------

test('an unopenable file yields a source_unavailable gap and the scan continues', async () => {
  const good = '/tmp/fixture/isolation-good.jsonl';
  const bad = '/tmp/fixture/isolation-bad.jsonl';
  const content = claudeLines([
    toolCall('call_good', 'Read', { file_path: '/tmp/packet.md' }),
    toolResult('call_good', SRC),
  ]);
  const result = await scanCorpus({
    files: [fileEntry(good, content, { mtimeMs: 2000 }), fileEntry(bad, 'x'.repeat(100), { mtimeMs: 1000 })],
    draft: SRC_DRAFT,
    open: memOpen(new Map([[good, content]])),
  });

  assert.deepEqual(result.gaps.filter((g) => g.code === 'source_unavailable').map((g) => g.detail), [bad]);
  assert.equal(result.passages.length, 1, 'the readable file still contributes');
  assert.equal(result.passages[0].text, SRC);
});

test('a 1 ms deadline yields truncated_bytes and a partial result', async () => {
  const first = '/tmp/fixture/deadline-first.jsonl';
  const second = '/tmp/fixture/deadline-second.jsonl';
  const firstContent = claudeLines([toolCall('call_first', 'Read', { file_path: '/tmp/a.md' }), toolResult('call_first', SRC)]);
  const secondContent = claudeLines([toolCall('call_second', 'Read', { file_path: '/tmp/b.md' }), toolResult('call_second', SRC)]);
  // Deterministic clock: the first read seeds `started`; every later read is far past the deadline.
  let calls = 0;
  const now = () => (calls++ === 0 ? 1000 : 100000);

  const result = await scanCorpus({
    files: [fileEntry(first, firstContent, { mtimeMs: 2000 }), fileEntry(second, secondContent, { mtimeMs: 1000 })],
    draft: SRC_DRAFT,
    deadlineMs: 1,
    now,
    open: memOpen(new Map([[first, firstContent], [second, secondContent]])),
  });

  assert.ok(result.gaps.some((g) => g.code === 'truncated_bytes'), 'the deadline is reported');
  assert.ok(result.gaps.every((g) => g.code === 'truncated_bytes' || g.code === 'source_unavailable'));
  assert.equal(result.stats.files, 1, 'the scan stops between files');
  assert.equal(result.passages.length, 1, 'what was read is returned, not discarded');
  assert.equal(result.passages[0].text, SRC);
  assert.equal(result.quantities.not_in_sources.length, 0);
  assert.equal(typeof result.stats.scan_ms, 'number');
});

test('provenance runs to completion over the files read, even after the deadline', async () => {
  const first = '/tmp/fixture/prov-complete-first.jsonl';
  const second = '/tmp/fixture/prov-complete-second.jsonl';
  // The first file holds both the tool result AND the earlier model text that produced it.
  const firstContent = claudeLines([
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: SRC }, '2026-11-17T10:00:00.000Z'),
    toolCall('call_read', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:01.000Z'),
    toolResult('call_read', SRC, '2026-11-17T10:00:02.000Z'),
  ]);
  const secondContent = claudeLines([
    toolCall('call_second', 'Read', { file_path: '/tmp/b.md' }),
    toolResult('call_second', SRC),
  ]);
  // The clock expires after the first file: `started`, then the between-files check. Pass 2 must not
  // consult it again, or a short deadline would hand back text the agent wrote itself.
  let calls = 0;
  const now = () => (calls++ === 0 ? 1000 : 100000);

  const result = await scanCorpus({
    files: [fileEntry(first, firstContent, { mtimeMs: 2000 }), fileEntry(second, secondContent, { mtimeMs: 1000 })],
    draft: SRC_DRAFT,
    deadlineMs: 1,
    now,
    open: memOpen(new Map([[first, firstContent], [second, secondContent]])),
  });

  assert.equal(result.stats.files, 1, 'the deadline stops pass 1 between files');
  assert.ok(result.gaps.some((g) => g.code === 'truncated_bytes'), 'the deadline is reported');
  assert.equal(result.stats.provenance_files, 1, 'pass 2 re-reads exactly the files pass 1 read');
  assert.equal(result.stats.authored_excluded, 1, 'provenance still classifies the passage as authored');
  assert.deepEqual(result.passages, [], 'agent-written text is never returned as a source');
});

test('provenance is never cut short, so no file pass 1 read is skipped in pass 2', async () => {
  const first = '/tmp/fixture/prov2-first.jsonl';
  const second = '/tmp/fixture/prov2-second.jsonl';
  // The tool result is in the first file; the model's own copy of that text is in the second.
  const firstContent = claudeLines([
    toolCall('call_read', 'Read', { file_path: '/tmp/noted.md' }, '2026-11-17T10:00:02.000Z'),
    toolResult('call_read', SRC, '2026-11-17T10:00:03.000Z'),
  ]);
  const secondContent = claudeLines([
    toolCall('call_write', 'Write', { file_path: '/tmp/noted.md', content: SRC }, '2026-11-17T10:00:01.000Z'),
  ]);
  // Reads: started, pass 1's between-files check, scan_ms, provStart — all inside the deadline. Every
  // later read is far past it, which is exactly where a deadline shared with pass 2 used to stop.
  const readings = [1000, 1000, 1000, 1000];
  let calls = 0;
  const now = () => (calls < readings.length ? readings[calls++] : 1000000);

  const result = await scanCorpus({
    files: [fileEntry(first, firstContent, { mtimeMs: 2000 }), fileEntry(second, secondContent, { mtimeMs: 1000 })],
    draft: SRC_DRAFT,
    deadlineMs: 1000,
    now,
    open: memOpen(new Map([[first, firstContent], [second, secondContent]])),
  });

  assert.equal(result.stats.files, 2, 'pass 1 read both files inside the deadline');
  assert.equal(result.stats.provenance_files, 2, 'pass 2 re-read both, whatever the clock says');
  assert.deepEqual(result.gaps, [], 'nothing was truncated');
  assert.equal(result.stats.authored_excluded, 1, 'the model wrote this text in the second file');
  assert.deepEqual(result.passages, []);
});

test('the byte bound is reported as a truncated_bytes gap', async () => {
  const file = '/tmp/fixture/byte-bound-huge.jsonl';
  const result = await scanCorpus({
    files: [
      { path: '/tmp/fixture/over-bound.jsonl', provider: 'claude', kind: 'transcript', ctmSessionId: 's', mtimeMs: 2000, size: MAX_SCAN_BYTES },
      { path: file, provider: 'claude', kind: 'transcript', ctmSessionId: 's', mtimeMs: 1000, size: 1 },
    ],
    draft: SRC_DRAFT,
    open: memOpen(new Map()),
  });
  assert.equal(result.stats.files, 1);
  assert.match(result.gaps.map((g) => g.detail).join(' '), /1 file\(s\) past the .* scan bound/);
  assert.equal(result.stats.bytes, MAX_SCAN_BYTES);
});

// ------------------------------------------------------------------------------------------------
// Spilled tool results
// ------------------------------------------------------------------------------------------------

test('a file in <session>/tool-results/ contributes passages labelled spill', async () => {
  const root = tmpDir('spill');
  const projDir = path.join(root, '.claude', 'projects', '-tmp-fixture');
  const mainFile = writeFile(path.join(projDir, 'sess-spill.jsonl'), claudeLines([assistantText('main transcript row')]));
  const spillDir = path.join(projDir, 'sess-spill', 'tool-results');
  const spillFile = writeFile(path.join(spillDir, 'tool-result-1.txt'), `${SRC}\nand a second line of the spilled result\n`);
  insertSession('sess-spill', { agentId: 'agent-spill', jsonlPath: mainFile });

  const family = await resolveFamily(core, 'sess-spill', { homeDir: root, thisMachineId: 'machine-local' });
  const spillEntries = family.files.filter((f) => f.kind === 'spill');
  assert.deepEqual(spillEntries.map((f) => f.path), [spillFile]);
  assert.ok(spillEntries[0].size > 0 && spillEntries[0].ctmSessionId === 'sess-spill');

  const result = await scanCorpus({ files: family.files, draft: SRC_DRAFT, open: fsOpen() });
  assert.equal(result.passages.length, 1);
  assert.equal(result.passages[0].tool, 'spill');
  assert.ok(result.passages[0].text.includes(SRC));
  assert.equal(result.stats.tool_results, 1, 'a spill file is one tool result');
});

// ------------------------------------------------------------------------------------------------
// language-neutral retrieval. Invented Chinese text only; no real names or documents.
// ------------------------------------------------------------------------------------------------

// The one number the document states and the draft denies.
const ZH_COUNT = 4321;
const ZH_SENTENCE_DENIAL = `市场周报没有记录本周新增订单总数 ${ZH_COUNT} 笔。`;
const ZH_COUNT_LINE = `本周新增订单总数 ${ZH_COUNT} 笔，退货 12 笔。`;

/** A 40-line Chinese document: a generic ledger whose only distinctive line states the count. */
function chineseDoc() {
  const lines = ['市场周报：本季度运营数据汇总，由数据组整理。'];
  for (let i = 1; i <= 38; i += 1) lines.push(`明细第${i}行：客户咨询 ${i * 7} 次，服务记录已归档。`);
  lines.push(ZH_COUNT_LINE);
  return lines.join('\n');
}

test('a Chinese tool result retrieves the passage that states the count the draft denies', async () => {
  const root = tmpDir('zh');
  const projDir = path.join(root, '.claude', 'projects', '-tmp-fixture');
  const doc = chineseDoc();
  assert.equal(doc.split('\n').length, 40, 'the fixture document is 40 lines');
  const mainFile = writeFile(path.join(projDir, 'sess-zh.jsonl'), claudeLines([
    toolCall('call_doc', 'Read', { file_path: '/tmp/zh-report.md' }, TS),
    toolResult('call_doc', doc, '2026-11-17T10:00:01.000Z'),
  ]));
  insertSession('sess-zh', { agentId: 'agent-zh', jsonlPath: mainFile });

  const family = await resolveFamily(core, 'sess-zh', { homeDir: root, thisMachineId: 'machine-local' });
  const result = await scanCorpus({ files: family.files, draft: ZH_SENTENCE_DENIAL, open: fsOpen() });

  assert.ok(result.passages.length > 0, 'the Chinese document is retrieved');
  assert.ok(result.passages.some((passage) => passage.text.includes(ZH_COUNT_LINE)),
    'the passage carrying the stated count is returned for the sentence that denies it');
  assert.equal(result.stats.authored_excluded, 0, 'the tool result is a source, not agent text');
});

test('a Chinese sentence the agent wrote first and read back is excluded as authored', async () => {
  const root = tmpDir('zh-authored');
  const projDir = path.join(root, '.claude', 'projects', '-tmp-fixture');
  const doc = chineseDoc();
  // The agent writes the document itself (T0), then a tool reads it back (T1): the passage is the
  // agent's own text, and the provenance pass must say so — in Chinese exactly as in English.
  const mainFile = writeFile(path.join(projDir, 'sess-zh-authored.jsonl'), claudeLines([
    toolCall('call_write', 'Write', { file_path: '/tmp/zh-report.md', content: doc }, '2026-11-17T10:00:00.000Z'),
    toolCall('call_read', 'Read', { file_path: '/tmp/zh-report.md' }, '2026-11-17T10:00:01.000Z'),
    toolResult('call_read', doc, '2026-11-17T10:00:02.000Z'),
  ]));
  insertSession('sess-zh-authored', { agentId: 'agent-zh-authored', jsonlPath: mainFile });

  const family = await resolveFamily(core, 'sess-zh-authored', { homeDir: root, thisMachineId: 'machine-local' });
  const result = await scanCorpus({ files: family.files, draft: ZH_SENTENCE_DENIAL, open: fsOpen() });

  assert.ok(result.stats.authored_excluded >= 1, `the agent-written passage is excluded (${result.stats.authored_excluded})`);
  assert.ok(!result.passages.some((passage) => passage.text.includes(ZH_COUNT_LINE)),
    'agent-written text is never handed back as a source');
});

test('a real-sized file of JSON lines in an unknown shape is reported, not read as empty', async () => {
  const file = '/tmp/fixture/unknown-shape.jsonl';
  // Valid JSON, one object per line, in a shape lib/source-corpus/extract.js does not know.
  const content = Array.from({ length: 20 }, (_, i) => JSON.stringify({
    record_kind: 'session_note', sequence: i, body: 'x'.repeat(40),
  })).join('\n');
  assert.ok(Buffer.byteLength(content) >= 1024, `the fixture is >= 1 KB (${Buffer.byteLength(content)})`);

  const result = await scanCorpus({
    files: [fileEntry(file, content)],
    draft: SRC_DRAFT,
    open: memOpen(new Map([[file, content]])),
  });

  assert.deepEqual(result.passages, []);
  assert.ok(result.gaps.some((gap) => gap.code === 'source_unavailable' && gap.detail.includes('no readable transcript entries')),
    `an unreadable transcript is a named gap (${JSON.stringify(result.gaps)})`);
  assert.equal(result.stats.files, 1);
});

// ------------------------------------------------------------------------------------------------
// Value readings, combining marks and non-ASCII digits.
// ------------------------------------------------------------------------------------------------

test('number readings: a grouped literal also reads as a decimal, and 99.95 never matches 99.5', async () => {
  const EXPECTED = [
    ['12.5', [['12.5']]],
    ['12.7', [['12.7']]],
    ['3.14', [['3.14']]],
    ['99.95%', [['99.95']]],
    ['12,5', [['12.5']]],
    ['1,234.56', [['1234.56']]],
    ['1.234,56', [['1234.56']]],
    ['1 234 567', [['1234567']]],
    ['12.50', [['12.5']]],
    ['2026', [['2026']]],
    ['1.234', [['1234', '1.234']]],
    ['1,234', [['1234', '1.234']]],
    ['1.2.3', []],
  ];
  for (const [literal, readings] of EXPECTED) {
    assert.deepEqual(quantityForms(literal), readings, `quantityForms(${JSON.stringify(literal)})`);
  }
  const intersects = (a, b) => quantities(a).some((form) => quantities(b).includes(form));
  assert.equal(intersects('12.5', '12.7'), false, 'two different fractions are two different numbers');
  assert.equal(intersects('12,5', '12.5'), true, 'the same value written with , or . is one number');

  const draft = 'the draft reports 99.95 in the summary';
  const source = (text) => {
    const file = `/tmp/fixture/numbers-${Buffer.byteLength(text)}.jsonl`;
    const content = claudeLines([
      toolCall('call_num', 'Read', { file_path: '/tmp/table.md' }),
      toolResult('call_num', text),
    ]);
    return scanCorpus({ files: [fileEntry(file, content)], draft, open: memOpen(new Map([[file, content]])) });
  };

  const denies = await source('the source table lists a value of 99.5 for the summary period and nothing else');
  assert.ok(denies.quantities.not_in_sources.includes('99.95'),
    `a source that says 99.5 does not carry 99.95 (${JSON.stringify(denies.quantities)})`);

  const carries = await source('the source table lists a value of 99,95 for the summary period and nothing else');
  assert.equal(carries.quantities.not_in_sources.includes('99.95'), false,
    `a source that says 99,95 does carry 99.95 (${JSON.stringify(carries.quantities)})`);
});

test('a Hindi tool result retrieves the passage that states the count the draft denies', async () => {
  const COUNT = 4321;
  const DENIAL = 'मासिक रिपोर्ट में इस सप्ताह के कुल ऑर्डर दर्ज नहीं हैं।';
  const COUNT_LINE = `इस सप्ताह कुल ऑर्डर ${COUNT} दर्ज किए गए।`;
  assert.ok(terms(DENIAL).length >= 4, `the Hindi sentence yields at least 4 terms (${JSON.stringify(terms(DENIAL))})`);

  const lines = ['मासिक रिपोर्ट: इस अवधि के परिचालन आंकड़ों का सार, डेटा दल द्वारा तैयार।'];
  for (let i = 1; i <= 38; i += 1) lines.push(`विवरण पंक्ति ${i}: ग्राहक पूछताछ ${i * 7} बार दर्ज की गई।`);
  lines.push(COUNT_LINE);
  const doc = lines.join('\n');

  const root = tmpDir('hi');
  const projDir = path.join(root, '.claude', 'projects', '-tmp-fixture');
  const mainFile = writeFile(path.join(projDir, 'sess-hi.jsonl'), claudeLines([
    toolCall('call_hi', 'Read', { file_path: '/tmp/hi-report.md' }, TS),
    toolResult('call_hi', doc, '2026-11-17T10:00:01.000Z'),
  ]));
  insertSession('sess-hi', { agentId: 'agent-hi', jsonlPath: mainFile });

  const family = await resolveFamily(core, 'sess-hi', { homeDir: root, thisMachineId: 'machine-local' });
  const result = await scanCorpus({ files: family.files, draft: DENIAL, open: fsOpen() });

  assert.ok(result.passages.length > 0, 'the Hindi document is retrieved');
  assert.ok(result.passages.some((passage) => passage.text.includes(COUNT_LINE)),
    'the passage carrying the stated count is returned for the Hindi sentence that denies it');
  assert.equal(result.stats.authored_excluded, 0, 'the tool result is a source, not agent text');
});

test('a Devanagari-digit number in the source is the same retrieval term as its ASCII form', async () => {
  const SOURCE_LINE = 'स्रोत पत्रक में इस अवधि के लिए कुल योग ४३२१ दर्ज किया गया है।';
  const DRAFT = 'रिपोर्ट में कुल योग 4321 दर्ज नहीं है।';
  assert.ok(terms(SOURCE_LINE).includes('4321'), `the Devanagari number is the ASCII term (${JSON.stringify(terms(SOURCE_LINE))})`);

  const file = '/tmp/fixture/devanagari.jsonl';
  const content = claudeLines([
    toolCall('call_deva', 'Read', { file_path: '/tmp/deva.md' }),
    toolResult('call_deva', SOURCE_LINE, '2026-11-17T10:00:01.000Z'),
  ]);
  const result = await scanCorpus({ files: [fileEntry(file, content)], draft: DRAFT, open: memOpen(new Map([[file, content]])) });

  assert.ok(result.passages.some((passage) => passage.text.includes(SOURCE_LINE)),
    'the passage is retrieved by the shared term');
  assert.equal(result.quantities.not_in_sources.includes('4321'), false,
    `the number is not reported missing (${JSON.stringify(result.quantities)})`);
});

// ------------------------------------------------------------------------------------------------
// The scan runs off the main thread
// ------------------------------------------------------------------------------------------------

test('a 200 MB synthetic family scans in a worker thread without stalling the main thread', async () => {
  const dir = tmpDir('worker-scan');
  const bigFile = path.join(dir, 'huge.jsonl');
  const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore';
  const line = `${JSON.stringify(toolResult('call_huge', filler))}\n`;
  const chunk = line.repeat(Math.max(1, Math.ceil((1 << 20) / line.length)));
  const fd = fs.openSync(bigFile, 'w');
  try {
    for (let i = 0; i < 200; i += 1) fs.writeSync(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }
  const size = fs.statSync(bigFile).size;
  assert.ok(size >= 190 * 1024 * 1024, `synthetic family is ~200 MB (${size})`);

  // A 50 ms main-thread timer as a WORK COUNTER: 200 MB takes the worker seconds, so if any of the scan
  // ran on this thread the timer could not have fired more than ~5 times. A duration bound here would be
  // a test-timing ratchet site, and the count is the stronger statement anyway.
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 50);

  let result;
  try {
    result = await runWorker({
      files: [{ path: bigFile, provider: 'claude', kind: 'transcript', ctmSessionId: 'sess-huge', mtimeMs: Date.now(), size }],
      draft: 'alpha beta gamma delta epsilon',
    });
  } finally {
    clearInterval(ticker);
  }

  assert.equal(result.stats.bytes, size);
  assert.equal(result.stats.files, 1);
  assert.ok(ticks > 5, `the main-thread timer kept firing while the scan was in flight (${ticks} ticks)`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildSourceCorpus resolves the family on the main thread and returns the scan plus remote', async () => {
  const root = tmpDir('client');
  const projDir = path.join(root, '.claude', 'projects', '-tmp-fixture');
  const mainFile = writeFile(path.join(projDir, 'sess-client.jsonl'), claudeLines([
    toolCall('call_1', 'Read', { file_path: '/tmp/packet.md' }), toolResult('call_1', SRC),
  ]));
  insertSession('sess-client', { agentId: 'agent-client', jsonlPath: mainFile });

  const result = await buildSourceCorpus({
    db: core, ctmSessionId: 'sess-client', draft: SRC_DRAFT,
    deps: { homeDir: root, thisMachineId: 'machine-local' },
  });

  assert.equal(result.passages.length, 1);
  assert.equal(result.passages[0].text, SRC);
  assert.deepEqual(result.members.map((m) => m.ctmSessionId), ['sess-client']);
  assert.deepEqual(result.remote, []);
  assert.equal(result.stats.files, 1);
});

// ------------------------------------------------------------------------------------------------
// The route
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

test('the route refuses a request without the runtime bearer, exactly as its sibling routes do', async () => {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'fixture-runtime-token';
  try {
    const res = new FakeRes();
    await handleSourceCorpus(fakeReq({ body: JSON.stringify({ ctm_session_id: 'sess-route', draft: 'x' }) }), res, { db: core });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { ok: false, error: 'caller_unauthenticated' });

    const wrong = new FakeRes();
    await handleSourceCorpus(fakeReq({ headers: { authorization: 'Bearer nope' }, body: '{}' }), wrong, { db: core });
    assert.equal(wrong.status, 401);

    const ok = new FakeRes();
    await handleSourceCorpus(fakeReq({
      headers: { authorization: 'Bearer fixture-runtime-token' },
      body: JSON.stringify({ ctm_session_id: 'sess-route', draft: SRC_DRAFT }),
    }), ok, { db: core, resolveFamily: async () => ({ members: [], files: [], remote: [] }), scanFamily: async () => ({ passages: [], quantities: { draft: [], not_in_sources: [] }, stats: {}, gaps: [] }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true, passages: [], quantities: { draft: [], not_in_sources: [] }, stats: {}, gaps: [], remote: [] });
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
});

test('the route answers 400 without a draft and 404 for an unknown session', async () => {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'fixture-runtime-token';
  const auth = { authorization: 'Bearer fixture-runtime-token' };
  try {
    const missingDraft = new FakeRes();
    await handleSourceCorpus(fakeReq({ headers: auth, body: JSON.stringify({ ctm_session_id: 'sess-route' }) }), missingDraft, { db: core });
    assert.equal(missingDraft.status, 400);
    assert.deepEqual(missingDraft.body, { ok: false, code: 'draft_required' });

    const blankDraft = new FakeRes();
    await handleSourceCorpus(fakeReq({ headers: auth, body: JSON.stringify({ ctm_session_id: 'sess-route', draft: '   ' }) }), blankDraft, { db: core });
    assert.equal(blankDraft.status, 400);
    assert.equal(blankDraft.body.code, 'draft_required');

    const unknown = new FakeRes();
    await handleSourceCorpus(fakeReq({ headers: auth, body: JSON.stringify({ ctm_session_id: 'sess-nope', draft: 'a draft' }) }), unknown, { db: core });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { ok: false, code: 'session_not_found' });

    const malformed = new FakeRes();
    await handleSourceCorpus(fakeReq({ headers: auth, body: '{not json' }), malformed, { db: core });
    assert.equal(malformed.status, 400);

    const oversized = new FakeRes();
    await handleSourceCorpus(fakeReq({ headers: auth, body: JSON.stringify({ draft: 'x'.repeat(MAX_BODY_BYTES + 16) }) }), oversized, { db: core });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.body.error, 'body_too_large');
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
});

test('the route returns the read model for a known session (deps-injected scan)', async () => {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'fixture-runtime-token';
  try {
    const res = new FakeRes();
    await handleSourceCorpus(fakeReq({
      headers: { authorization: 'Bearer fixture-runtime-token' },
      body: JSON.stringify({ ctm_session_id: 'sess-route', draft: SRC_DRAFT, budget_chars: 1234 }),
    }), res, {
      db: core,
      resolveFamily: async () => ({ members: [{ ctmSessionId: 'sess-route', provider: 'claude', machineId: 'machine-local' }], files: [], remote: [{ ctmSessionId: 'sess-remote', machineId: 'machine-remote' }] }),
      scanFamily: async (family, options) => {
        assert.equal(options.budgetChars, 1234);
        assert.equal(options.draft, SRC_DRAFT);
        return { passages: [{ id: 'F1', at: TS, tool: 'Read /tmp/packet.md', text: SRC }], quantities: { draft: [], not_in_sources: [] }, stats: { files: 1, kept: 1 }, gaps: [] };
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.passages[0].text, SRC);
    assert.deepEqual(res.body.remote, [{ ctmSessionId: 'sess-remote', machineId: 'machine-remote' }]);
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
});

test('a failing scan is a typed degradation, never a hung response', async () => {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = 'fixture-runtime-token';
  try {
    const res = new FakeRes();
    await handleSourceCorpus(fakeReq({
      headers: { authorization: 'Bearer fixture-runtime-token' },
      body: JSON.stringify({ ctm_session_id: 'sess-route', draft: SRC_DRAFT }),
    }), res, { db: core, resolveFamily: async () => { throw new Error('boom'); } });
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { ok: false, code: 'corpus_unavailable' });
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
});

test('the route is registered beside the two memory routes and the module default budget is the pinned one', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'agent-memory.js'), 'utf8');
  assert.match(source, /'\/api\/session\/source-corpus'/);
  assert.match(source, /require\('\.\/source-corpus'\)\.handleSourceCorpus/);
  assert.equal(DEFAULT_BUDGET_CHARS, 60000);
});
