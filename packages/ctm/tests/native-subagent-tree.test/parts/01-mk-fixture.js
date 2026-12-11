'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');



// Fixture roots are plain directories under the mkdtempSync(os.tmpdir()) root removed in after().
// (A nested mkdtempSync would classify this file integration-tier: tools/classify-test-tier.js only
// recognises a literal os.tmpdir()/mkdtempSync() first argument.)
function mkFixture(prefix) {
  S.fixtureSeq += 1;
  const dir = path.join(S.tmpDir, `${prefix}${S.fixtureSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeJsonl(filePath, lines) {
  fs.writeFileSync(filePath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
}

function writeMeta(filePath, meta) {
  fs.writeFileSync(filePath, JSON.stringify(meta));
}

function makeClaudeItemPair(subagentsDir, name, meta, transcriptLines, mtimeMs) {
  const jsonlPath = path.join(subagentsDir, `${name}.jsonl`);
  writeJsonl(jsonlPath, transcriptLines);
  writeMeta(path.join(subagentsDir, `${name}.meta.json`), meta);
  if (Number.isFinite(mtimeMs)) fs.utimesSync(jsonlPath, new Date(mtimeMs), new Date(mtimeMs));
  return jsonlPath;
}

function assistantLine(model) {
  return { type: 'assistant', message: { role: 'assistant', model, content: [] } };
}

function makeCodexDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE agent_sessions (${S.AGENT_SESSION_COLUMNS})`);
  S.openDbs.push(db);
  return db;
}

function insertAgentRow(db, row) {
  db.prepare(`INSERT INTO agent_sessions (${S.AGENT_SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.agent_session_id, row.ctm_session_id || '', row.provider || 'codex',
    row.parent_agent_session_id || '', row.thread_source || 'subagent',
    row.agent_nickname || '', row.agent_role || '', row.model || '', row.jsonl_path || '',
    row.modified_at || '2026-10-13T02:16:07.177Z',
  );
}

// ---------------------------------------------------------------------------------------------
// The Claude fixture inventory.

function buildClaudeTranscriptFixture() {
  const root = mkFixture('claude-');
  const sessionDir = path.join(root, 'S');
  const subagentsDir = path.join(sessionDir, 'subagents');
  const workflowsDir = path.join(subagentsDir, 'workflows', 'wf_1');
  fs.mkdirSync(workflowsDir, { recursive: true });
  const now = Date.now();
  const transcriptPath = path.join(root, 'S.jsonl');
  writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: 'lead' } }]);
  makeClaudeItemPair(subagentsDir, 'agent-aaa', { agentType: 'general-purpose', description: 'Desc A', requestShape: 'background' },
    [assistantLine('claude-sonnet-4')], now - 3000);
  makeClaudeItemPair(subagentsDir, 'agent-bbb', { name: 'Named B', description: 'Desc B', agentType: 'Explore', requestShape: 'foreground', toolUseId: 'toolu_B' },
    [assistantLine('claude-haiku-1'), assistantLine('claude-opus-2')], now - 2000);
  makeClaudeItemPair(subagentsDir, 'agent-ccc', { agentType: 'general-purpose', parentAgentId: 'aaa', spawnDepth: 2 },
    [assistantLine('claude-sonnet-4')], now - 1000);
  makeClaudeItemPair(workflowsDir, 'agent-wf1', { agentType: 'workflow-subagent' }, [], now - 4000);
  return { transcriptPath };
}

// ---------------------------------------------------------------------------------------------
// Window, cap and the resolved codex model.

function buildManyClaudeItems(count) {
  const root = mkFixture('claude-many-');
  const subagentsDir = path.join(root, 'S', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'S.jsonl'), '');
  const now = Date.now();
  for (let index = 0; index < count; index += 1) {
    makeClaudeItemPair(subagentsDir, `agent-m${String(index).padStart(3, '0')}`, { agentType: 'general-purpose' }, [], now - index * 1000);
  }
  return { transcriptPath: path.join(root, 'S.jsonl'), now };
}

// ---------------------------------------------------------------------------------------------
// The (path, size, mtimeMs) tail-derived memo.

// Swap transcript-source.readTranscriptTail for a counting wrapper. native-subagent-tree reads the
// property off the module object at call time, so mutating it here is observed by readTail.
function spyReadTranscriptTail() {
  const original = S.transcriptSource.readTranscriptTail;
  const state = { count: 0 };
  S.transcriptSource.readTranscriptTail = async (...args) => {
    state.count += 1;
    return original.apply(S.transcriptSource, args);
  };
  state.restore = () => { S.transcriptSource.readTranscriptTail = original; };
  return state;
}


// ---------------------------------------------------------------------------------------------
// Reader.
// PHASE A: these are the reader regressions. The page module is required LAZILY inside each test
// so this file still loads (and every pre-existing tree test still runs) while
// lib/native-subagent-review-page.js does not yet exist — a missing module fails these tests
// only, as RED evidence for the reader change.

function loadPageModule() {
  // eslint-disable-next-line global-require
  return require('../../../lib/native-subagent-review-page');
}

// A 32-byte+ process secret, matching the native-review-v1 HMAC contract.
function pageSecret(suffix) {
  return `native-review-v1-test-secret-${'x'.repeat(16)}-${suffix || 'a'}`;
}

// Instrument the injected fileOps seam: count opens/reads/bytes/close and record the largest
// single read request, so a test can prove the reader's per-call byte cap and its close discipline
// without touching real provider paths.
function instrumentFileOps(real, options = {}) {
  const calls = { open: 0, fstat: 0, read: 0, close: 0, bytes: 0, maxRead: 0, readsWhileCanceled: 0 };
  let canceled = false;
  const ops = {
    openSync: (p) => { calls.open += 1; return real.openSync(p); },
    fstatSync: (fd) => { calls.fstat += 1; return real.fstatSync(fd); },
    readSync: (fd, buffer, offset, length, position) => {
      if (canceled) calls.readsWhileCanceled += 1;
      calls.read += 1;
      calls.bytes += length;
      calls.maxRead = Math.max(calls.maxRead, length);
      if (options.hardCap && length > options.hardCap) {
        throw new Error(`readSync length ${length} exceeds the instrumented cap ${options.hardCap}`);
      }
      // An injected read hook can mutate the source between reads (replacement/rewrite/truncation).
      if (typeof options.onRead === 'function') options.onRead(calls);
      return real.readSync(fd, buffer, offset, length, position);
    },
    closeSync: (fd) => { calls.close += 1; return real.closeSync(fd); },
  };
  // Per-page accounting: a caller snapshots before a page and reads the delta after it.
  const snapshot = () => ({ ...calls });
  return { ops, calls, snapshot, markCanceled: () => { canceled = true; } };
}

function assertTypedError(err, expectedCodes) {
  assert.ok(err instanceof Error, 'a typed error is thrown');
  assert.equal(typeof err.code, 'string', `error carries a code (got ${JSON.stringify(err && err.code)})`);
  assert.ok(expectedCodes.includes(err.code), `code ${err.code} is one of ${expectedCodes.join('/')}`);
  // Only the error MESSAGE is public; Error.stack is a private field the reader may populate
  // normally, so leakage is checked in the message text alone.
  const message = String(err.message || '');
  assert.equal(message.includes('/Users/'), false, 'no absolute path in the typed error message');
  assert.equal(message.includes('.js:'), false, 'no source-file coordinates in the typed error message');
  assert.equal(/\n\s+at /.test(message), false, 'no stack frames leaked into the typed error message');
}

// A closed, server-internal review target. It is an already-resolved object fixture — the reader
// must never guess a source from the filesystem.
function claudeTarget(overrides = {}) {
  const id = overrides.id || 'agent-aaa';
  const item = {
    id, provider: 'claude', kind: 'general-purpose', label: 'Desc A',
    ...(overrides.item || {}),
  };
  return {
    leadId: overrides.leadId || 'lead-1',
    providerRoot: overrides.providerRoot || 'root-1',
    key: overrides.key || `claude:${id}`,
    item,
    transcriptPath: overrides.transcriptPath || '',
    provider: 'claude',
  };
}

// Page through the reader with a hard iteration bound. Returns the collected pages plus the joined
// message text, so a caller can assert reconstruction without re-implementing the reader.
async function readAllPages(target, options, { maxPages = 64 } = {}) {
  const { readNativeSubagentReviewPage } = loadPageModule();
  const pages = [];
  const texts = [];
  let cursor = options.cursor || '';
  let guard = 0;
  for (;;) {
    guard += 1;
    assert.ok(guard <= maxPages, `reader page loop terminated within ${maxPages} pages`);
    const page = await readNativeSubagentReviewPage(target, { ...options, cursor });
    pages.push(page);
    if (typeof options.onPage === 'function') options.onPage(page, pages.length);
    for (const message of page.messages || []) {
      if (typeof message.text !== 'string') continue;
      // Only decoded, semantic text is ever published, so the reconstruction is the plain
      // concatenation of every page's message text.
      texts.push(message.text);
    }
    if (page.nextCursor === null || page.nextCursor === undefined) break;
    assert.notEqual(page.nextCursor, cursor, 'a non-terminal page must advance the cursor');
    cursor = page.nextCursor;
  }
  return { pages, text: texts.join(''), lastPage: pages[pages.length - 1] };
}

// The coverage shape and its counts, summed across pages. Reading every page covers every byte of
// the pinned snapshot exactly once, so the totals are the snapshot's own record counts.
function coverageTotals(pages) {
  const total = { skippedRecords: 0, malformedRecords: 0 };
  for (const page of pages) {
    assert.ok(page.coverage && typeof page.coverage === 'object', 'every page carries coverage');
    assert.equal(typeof page.coverage.skippedRecords, 'number', 'coverage.skippedRecords is a number');
    assert.equal(typeof page.coverage.malformedRecords, 'number', 'coverage.malformedRecords is a number');
    assert.equal(typeof page.coverage.partialTail, 'boolean', 'coverage.partialTail is a boolean');
    assert.equal(typeof page.coverage.atSnapshotEnd, 'boolean', 'coverage.atSnapshotEnd is a boolean');
    assert.equal('rawFragments' in page.coverage, false, 'coverage.rawFragments is removed');
    total.skippedRecords += page.coverage.skippedRecords;
    total.malformedRecords += page.coverage.malformedRecords;
  }
  return total;
}

// (the meta-proof): page a target to the end and prove the invariant — the reader NEVER
// publishes a raw provider row, on any page. Every reader test walks its fixture through this helper,
// so reintroducing a raw push anywhere in the reader fails the whole reader suite.
async function readPagesExpectingNoRaw(target, options = {}, { maxPages = 400 } = {}) {
  const { pages, text, lastPage } = await readAllPages(target, options, { maxPages });
  for (const page of pages) {
    const wire = JSON.stringify(page);
    assert.equal(wire.includes('"kind":"raw"'), false, 'no raw row reaches the wire');
    for (const message of page.messages || []) {
      const md = message.metadata || {};
      assert.notEqual(md.kind, 'raw', 'metadata.kind is never raw');
      assert.equal('encoding' in md, false, 'the old encoding (raw/hex) field is gone');
      assert.equal('kindHint' in md, false, 'the old kindHint (raw/partial) field is gone');
      assert.equal('rawContinuation' in md, false, 'the old rawContinuation field is gone');
    }
    coverageTotals([page]);
  }
  return { pages, text, lastPage };
}

// Mint a cursor exactly as the reader does (native-review-v1), so a test can place the cursor INSIDE a
// skipped record (raw: true = skip mode) or forge an out-of-range emission index. The payload is
// scope-bound to the real file (identity + edge hashes), so it must be built from the file on disk.
function mintPageCursor({ target, secret, off, em = 0, raw = false, snapshotBytes }) {
  const stat = fs.statSync(target.transcriptPath);
  const eof = snapshotBytes === undefined ? stat.size : snapshotBytes;
  const readAt = (position, length) => {
    const fd = fs.openSync(target.transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(length);
      const n = fs.readSync(fd, buf, 0, length, position);
      return buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  };
  const head = readAt(0, Math.min(128, eof));
  const tail = eof > 128 ? readAt(Math.max(0, eof - 128), 128) : head;
  const hash = (buf) => crypto.createHash('sha256').update(buf).digest('base64url');
  const payload = {
    v: 'native-review-v1',
    lead: target.leadId,
    root: target.providerRoot,
    key: target.key,
    provider: target.provider,
    p: hash(String(target.transcriptPath)).slice(0, 32),
    d: String(stat.dev),
    i: String(stat.ino),
    m: Number(stat.mtimeMs) || 0,
    c: Number(stat.ctimeMs) || 0,
    eof,
    pre: hash(head).slice(0, 24),
    post: hash(tail).slice(0, 24),
    off,
    em,
    raw,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}

function codexTarget(overrides = {}) {
  const id = overrides.id || 'child-c';
  const item = {
    id, provider: 'codex', kind: 'worker', label: 'Child C',
    ...(overrides.item || {}),
  };
  return {
    leadId: overrides.leadId || 'lead-1',
    providerRoot: overrides.providerRoot || 'R',
    key: overrides.key || `codex:${id}`,
    item,
    transcriptPath: overrides.transcriptPath || '',
    provider: 'codex',
  };
}

// An in-memory read-only agent_sessions chain — selected child -> parent -> providerRoot.
function codexChainFixture() {
  const dir = mkFixture('np-codex-');
  const transcriptPath = path.join(dir, 'rollout-child-c.jsonl');
  writeJsonl(transcriptPath, [
    { type: 'session_meta', payload: { id: 'child-c' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'codex child prompt' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'codex child answer' }] } },
  ]);
  const db = makeCodexDb();
  insertAgentRow(db, { agent_session_id: 'R', parent_agent_session_id: '', provider: 'codex', thread_source: 'lead', jsonl_path: path.join(dir, 'rollout-R.jsonl'), modified_at: '2026-10-13T01:00:00.000Z' });
  insertAgentRow(db, { agent_session_id: 'P', parent_agent_session_id: 'R', provider: 'codex', jsonl_path: path.join(dir, 'rollout-P.jsonl'), modified_at: '2026-10-13T01:30:00.000Z' });
  insertAgentRow(db, { agent_session_id: 'child-c', parent_agent_session_id: 'P', provider: 'codex', jsonl_path: transcriptPath, modified_at: '2026-10-13T02:00:00.000Z' });
  return { dir, db, transcriptPath };
}

// ---------------------------------------------------------------------------------------------
// The ROUTED WORKER
// half of the reader. A worker target is its OWN provider root (leadId === providerRoot === item.id)
// and proves ownership from `worker_sessions` + exactly ONE `agent_sessions` row; native targets keep
// their ancestry walk unchanged.

function loadReviewApiModule() {
  // eslint-disable-next-line global-require
  return require('../../../lib/api/native-subagent-review');
}

// The two tables the worker ownership proof reads. `agent_sessions` uses the shared column list so a
// worker row is shaped exactly like a provider row.
function makeWorkerDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, agent TEXT, terminal_status TEXT)');
  db.exec(`CREATE TABLE agent_sessions (${S.AGENT_SESSION_COLUMNS})`);
  S.openDbs.push(db);
  return db;
}

function insertWorkerRow(db, id, agent, terminalStatus = '') {
  db.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, terminal_status) VALUES (?, ?, ?)')
    .run(id, agent, terminalStatus);
}

// The production resolver's deps bound to one handle — what lib/api/sessions.js binds to db.js's
// exports on the main thread.
function workerResolverDeps(db) {
  return {
    getWorkerSession: (id) => db.prepare('SELECT * FROM worker_sessions WHERE ctm_session_id = ?')
      .get(String(id || '')) || null,
    listWorkerTranscriptRows: (id, provider) => db.prepare(
      "SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id = ? AND provider = ? AND jsonl_path <> ''",
    ).all(String(id || ''), String(provider || '')),
  };
}

function workerTargetFor(db, workerId) {
  return loadReviewApiModule().resolveWorkerTranscriptTarget(workerId, workerResolverDeps(db));
}

// Real `codex exec` rollout lines: session_meta with originator 'codex_exec' / source 'exec',
// then flat response_item rows — message, reasoning, function_call and function_call_output linked by
// call_id. `padPairs` adds padded call/result pairs so the fixture spans several pages.
function codexExecRolloutLines({ id = 'w-codex', padPairs = 0, padBytes = 1900 } = {}) {
  const lines = [
    { timestamp: '2026-10-17T01:00:00.000Z', type: 'session_meta', payload: { id, originator: 'codex_exec', source: 'exec', cli_version: S.LATEST_QUALIFIED_CODEX_VERSION } },
    { timestamp: '2026-10-17T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'CODEX-WORKER-PROMPT' }] } },
    { timestamp: '2026-10-17T01:00:02.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'CODEX-WORKER-REASONING' }] } },
    {
      timestamp: '2026-10-17T01:00:03.000Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: 'CODEX-TOOL-CALL.md' }), call_id: 'call-1' },
    },
    { timestamp: '2026-10-17T01:00:04.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'CODEX-TOOL-RESULT' } },
    { timestamp: '2026-10-17T01:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'CODEX-WORKER-ANSWER' }] } },
  ];
  for (let i = 0; i < padPairs; i += 1) {
    const callId = `call-pad-${i}`;
    lines.push({
      timestamp: '2026-10-17T01:00:06.000Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: `pad-${i}.txt` }), call_id: callId },
    });
    lines.push({
      timestamp: '2026-10-17T01:00:06.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: callId, output: `pad-${i}-${'y'.repeat(padBytes)}` },
    });
  }
  return lines;
}

// A real `claude -p` worker transcript: user prompt, assistant text + tool_use, tool_result.
function claudeWorkerLines({ padRows = 0, padBytes = 1900 } = {}) {
  const lines = [
    { type: 'user', message: { role: 'user', content: 'CLAUDE-WORKER-PROMPT' }, uuid: 'u1', timestamp: '2026-10-17T02:00:00.000Z' },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'thinking', thinking: 'CLAUDE-WORKER-REASONING' },
          { type: 'text', text: 'CLAUDE-WORKER-ANSWER' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'CLAUDE-TOOL-CALL.md' } },
        ],
      },
      uuid: 'a1',
      timestamp: '2026-10-17T02:00:01.000Z',
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'CLAUDE-TOOL-RESULT' }] },
      uuid: 'r1',
      timestamp: '2026-10-17T02:00:02.000Z',
    },
  ];
  for (let i = 0; i < padRows; i += 1) {
    lines.push({
      type: 'assistant',
      message: { role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: `claude-pad-${i}-${'z'.repeat(padBytes)}` }] },
      uuid: `ap${i}`,
      timestamp: '2026-10-17T02:00:03.000Z',
    });
  }
  return lines;
}

function metadataKinds(pages) {
  const kinds = new Set();
  for (const page of pages) {
    for (const message of page.messages || []) {
      if (message.metadata && typeof message.metadata.kind === 'string') kinds.add(message.metadata.kind);
    }
  }
  return kinds;
}
exports.mkFixture = mkFixture;
exports.writeJsonl = writeJsonl;
exports.writeMeta = writeMeta;
exports.makeClaudeItemPair = makeClaudeItemPair;
exports.assistantLine = assistantLine;
exports.makeCodexDb = makeCodexDb;
exports.insertAgentRow = insertAgentRow;
exports.buildClaudeTranscriptFixture = buildClaudeTranscriptFixture;
exports.buildManyClaudeItems = buildManyClaudeItems;
exports.spyReadTranscriptTail = spyReadTranscriptTail;
exports.loadPageModule = loadPageModule;
exports.pageSecret = pageSecret;
exports.instrumentFileOps = instrumentFileOps;
exports.assertTypedError = assertTypedError;
exports.claudeTarget = claudeTarget;
exports.readAllPages = readAllPages;
exports.coverageTotals = coverageTotals;
exports.readPagesExpectingNoRaw = readPagesExpectingNoRaw;
exports.mintPageCursor = mintPageCursor;
exports.codexTarget = codexTarget;
exports.codexChainFixture = codexChainFixture;
exports.loadReviewApiModule = loadReviewApiModule;
exports.makeWorkerDb = makeWorkerDb;
exports.insertWorkerRow = insertWorkerRow;
exports.workerResolverDeps = workerResolverDeps;
exports.workerTargetFor = workerTargetFor;
exports.codexExecRolloutLines = codexExecRolloutLines;
exports.claudeWorkerLines = claudeWorkerLines;
exports.metadataKinds = metadataKinds;
