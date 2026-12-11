'use strict';

// Usage-ledger backfill tests.
//
// Synthetic transcripts under os.tmpdir(); every store is closed and
// every temp dir removed in after(). The corpus walk is real fs, but only over temp
// dirs, never the user's ~/.claude or ~/.codex.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openUsageLedger } = require('../lib/usage-ledger/store');
const { createUsageIngestor, PARSER_VERSION } = require('../lib/usage-ledger/ingest');
const { listCorpusFiles, corpusFilePaths, CORPUS_PAGE_FILES, createBackfill } = require('../lib/usage-ledger/backfill');
const { normalizeRoots, MAX_LIVE_ROOTS } = require('../lib/usage-ledger/live');
const { createCodexFileParser, META_IDS_STATE_LIMIT } = require('../lib/usage-ledger/codex-parse');

// The fs ops the worker entrypoint injects (backfill.js has no fs of its own), real fs
// over temp dirs here.
const FS_OPS = {
  listDir(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isFile: e.isFile(), isDirectory: e.isDirectory() }));
    } catch (err) {
      return []; // expected: directory absent
    }
  },
  realpath(p) {
    try {
      return fs.realpathSync(p);
    } catch (err) {
      return null; // expected: root absent
    }
  },
};

const TMP_DIRS = [];
const STORES = [];

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

function open(dbPath, options) {
  const store = openUsageLedger(dbPath, options);
  STORES.push(store);
  return store;
}

after(() => {
  for (const store of STORES) {
    try {
      store.close();
    } catch {
      /* expected: a test may already have closed it to prove re-open behaviour */
    }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

function claudeUser(uuid, text, ts) {
  return { type: 'user', uuid, timestamp: ts, message: { role: 'user', content: text } };
}

function claudeAssistant({ id, requestId, ts, output = 5, text = 'ok' }) {
  return {
    type: 'assistant',
    requestId,
    timestamp: ts,
    message: {
      id,
      model: 'claude-opus-4-6',
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [{ type: 'text', text }],
    },
  };
}

// A synthetic Claude session directory: `<root>/<sid>.jsonl` plus optional subagent
// files. Returns { sid, main, subagentsDir }.
function writeClaudeSession(root, sid, calls) {
  const main = path.join(root, `${sid}.jsonl`);
  const lines = [];
  for (let i = 0; i < calls; i += 1) {
    lines.push(JSON.stringify(claudeAssistant({ id: `msg_${sid}_${i}`, requestId: `req_${sid}_${i}`, ts: '2026-10-12T00:00:01.000Z', output: 1 })));
  }
  fs.writeFileSync(main, `${lines.join('\n')}\n`);
  return { sid, main };
}

function countCalls(store) {
  return store.db.prepare('SELECT count(*) AS n FROM usage_calls').get().n;
}

function sumTokens(store) {
  return store.db.prepare('SELECT sum(input) AS input, sum(output) AS output FROM usage_calls').get();
}

// Drive the backfill to completion (bounded so a bug cannot loop forever).
function drain(backfill, cap = 100000) {
  let steps = 0;
  while (backfill.step()) {
    steps += 1;
    if (steps > cap) throw new Error(`backfill did not finish within ${cap} steps`);
  }
  return steps;
}

// ---------------------------------------------------------------------------------------------

test('listCorpusFiles finds Claude main/.bak/subagent/workflow files and Codex rollouts through a symlinked root, newest first', () => {
  const dir = makeDir('ul-bf-list-');
  const projects = path.join(dir, 'projects');
  const codexReal = path.join(dir, 'codex-real');
  const codexLink = path.join(dir, 'codex-link');

  const sid = 'aaaaaaaa-1111-2222-3333-444444444444';
  const sessionDir = path.join(projects, sid);
  const subagentsDir = path.join(sessionDir, 'subagents');
  const workflowDir = path.join(subagentsDir, 'workflows', 'wf-1');
  fs.mkdirSync(workflowDir, { recursive: true });

  const main = path.join(projects, `${sid}.jsonl`);
  const bak = path.join(projects, `${sid}.jsonl.bak`);
  const subagent = path.join(subagentsDir, 'agent-alpha.jsonl');
  const workflowAgent = path.join(workflowDir, 'agent-beta.jsonl');
  const ignoredTxt = path.join(projects, 'notes.txt');
  const memoryDir = path.join(projects, 'memory');
  const toolResultsDir = path.join(projects, 'tool-results');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(toolResultsDir, { recursive: true });
  // Distinct basenames so a "skipped" assertion cannot pass merely because a same-named
  // kept file exists elsewhere in the walk.
  const memoryFile = path.join(memoryDir, 'memory-only.jsonl');
  const toolResultFile = path.join(toolResultsDir, 'tool-result-only.jsonl');

  for (const file of [main, bak, subagent, workflowAgent, ignoredTxt, memoryFile, toolResultFile]) {
    fs.writeFileSync(file, `${JSON.stringify(claudeUser('u1', 'hi', '2026-10-12T00:00:00.000Z'))}\n`);
  }
  // An `agent-*.jsonl` OUTSIDE a `subagents/` dir: claudeFileIdentity rejects it.
  const notAnIdentity = path.join(projects, 'agent-orphan.jsonl');
  fs.writeFileSync(notAnIdentity, '{}\n');

  fs.mkdirSync(codexReal, { recursive: true });
  const rollout = path.join(codexReal, 'rollout-2026-10-12T00-00-00-abc.jsonl');
  const nonRollout = path.join(codexReal, 'session.jsonl');
  fs.writeFileSync(rollout, '{}\n');
  fs.writeFileSync(nonRollout, '{}\n');
  fs.symlinkSync(codexReal, codexLink);

  const found = listCorpusFiles({ claudeProjectsDir: projects, codexSessionsDir: codexLink }, FS_OPS);
  // The Codex walk resolves the symlinked root to its realpath (platform-dependent
  // prefix on macOS: /var -> /private/var), so compare by basename there.
  const names = new Set(found.map((f) => path.basename(f.path)));
  const has = (p) => names.has(path.basename(p));

  assert.ok(has(main), 'main transcript');
  assert.ok(has(bak), '.bak transcript');
  assert.ok(has(subagent), 'subagent transcript');
  assert.ok(has(workflowAgent), 'workflow subagent transcript');
  assert.ok(has(rollout), 'codex rollout through the symlinked root');
  assert.ok(!has(ignoredTxt), 'a non-.jsonl file is ignored');
  assert.ok(!has(memoryFile), 'a memory/ dir is skipped');
  assert.ok(!has(toolResultFile), 'a tool-results/ dir is skipped');
  assert.ok(!has(notAnIdentity), 'a basename claudeFileIdentity rejects is skipped');
  assert.ok(!has(nonRollout), 'a Codex file that is not rollout-*.jsonl is skipped');

  // Sorted by mtime descending.
  for (let i = 1; i < found.length; i += 1) {
    assert.ok(found[i - 1].mtimeMs >= found[i].mtimeMs, 'sorted newest first');
  }
  // Every entry carries a size.
  for (const f of found) assert.equal(typeof f.size, 'number');
});

test('a missing corpus root contributes nothing', () => {
  const dir = makeDir('ul-bf-missing-');
  assert.deepEqual(listCorpusFiles({ claudeProjectsDir: path.join(dir, 'nope'), codexSessionsDir: path.join(dir, 'nope2') }, FS_OPS), []);
});

test('a full run reaches done; files_done === files_total and totals equal a direct ingest', () => {
  const dir = makeDir('ul-bf-full-');
  const projects = path.join(dir, 'projects');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  writeClaudeSession(projects, 'bbbbbbbb-1111-2222-3333-444444444444', 3);
  writeClaudeSession(projects, 'cccccccc-1111-2222-3333-444444444444', 2);

  // A reference DB fed by ingestFile directly.
  const refStore = open(path.join(dir, 'ref.db'));
  const refIngestor = createUsageIngestor({ store: refStore });
  for (const f of listCorpusFiles({ claudeProjectsDir: projects, codexSessionsDir: codexDir }, FS_OPS)) {
    refIngestor.ingestFile(f.path);
  }

  const store = open(path.join(dir, 'usage.db'));
  const ingestor = createUsageIngestor({ store });
  const backfill = createBackfill({ ...FS_OPS, 
    store,
    ingestor,
    roots: { claudeProjectsDir: projects, codexSessionsDir: codexDir },
    parserVersion: PARSER_VERSION,
  });
  const runId = backfill.ensureRun('first-boot');
  assert.ok(Number.isInteger(runId), 'ensureRun returns a run id');

  drain(backfill);
  const status = backfill.status();
  assert.equal(status.status, 'done');
  assert.equal(status.filesDone, status.filesTotal);
  assert.equal(countCalls(store), countCalls(refStore), 'call count matches a direct ingest');
  assert.deepEqual(sumTokens(store), sumTokens(refStore), 'token sums match a direct ingest');
});

test('ensureRun is a no-op once a done run exists for this parser version', () => {
  const dir = makeDir('ul-bf-once-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  writeClaudeSession(projects, 'dddddddd-1111-2222-3333-444444444444', 1);

  const store = open(path.join(dir, 'usage.db'));
  const ingestor = createUsageIngestor({ store });
  const backfill = createBackfill({ ...FS_OPS,  store, ingestor, roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION });

  const first = backfill.ensureRun('first-boot');
  assert.ok(first);
  drain(backfill);
  assert.equal(backfill.ensureRun('first-boot'), null, 'a done run blocks a second auto run');
  // A forced run still starts (explicit request).
  const forced = backfill.ensureRun('manual', { force: true });
  assert.ok(forced);
});

test('a run resumes across a store re-open and equals an uninterrupted run', () => {
  const dir = makeDir('ul-bf-resume-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });

  // A ~2 MiB file, chunked at 64 KiB: several steps.
  const sid = 'eeeeeeee-1111-2222-3333-444444444444';
  const main = path.join(projects, `${sid}.jsonl`);
  const filler = 'z'.repeat(400);
  const target = 2 * 1024 * 1024;
  const lines = [];
  let bytes = 0;
  let seq = 0;
  while (bytes < target) {
    seq += 1;
    const line = JSON.stringify(claudeAssistant({ id: `msg_${seq}`, requestId: `req_${seq}`, ts: '2026-10-12T00:00:01.000Z', output: 1, text: `${filler}${seq}` }));
    lines.push(line);
    bytes += Buffer.byteLength(line) + 1;
  }
  fs.writeFileSync(main, `${lines.join('\n')}\n`);

  const reference = open(path.join(dir, 'ref.db'));
  createUsageIngestor({ store: reference }).ingestFile(main);

  // Run A: a fresh backfill interrupted after a few steps, then re-opened.
  const dbPath = path.join(dir, 'usage.db');
  let store = open(dbPath);
  let ingestor = createUsageIngestor({ store });
  const opts = { ...FS_OPS, store, ingestor, roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION, stepBytes: 64 * 1024 };
  let backfill = createBackfill(opts);
  backfill.ensureRun('first-boot');
  let steps = 0;
  while (backfill.step()) {
    steps += 1;
    if (steps >= 4) break;
  }
  assert.ok(steps >= 4, 'the 2 MiB file needs several bounded steps');

  // Simulate a restart: close, re-open the SAME db file, and build a new backfill.
  store.close();
  store = open(dbPath);
  ingestor = createUsageIngestor({ store });
  backfill = createBackfill({ ...FS_OPS,  store, ingestor, roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION, stepBytes: 64 * 1024 });
  assert.ok(store.activeRun(), 'the run row survived the re-open');
  drain(backfill);

  assert.equal(backfill.status().status, 'done');
  assert.equal(countCalls(store), countCalls(reference), 'resumed count(*) equals an uninterrupted run');
  assert.deepEqual(sumTokens(store), sumTokens(reference), 'resumed token sums equal an uninterrupted run');

  // An uninterrupted multi-step run credits the queue with the WHOLE file's calls, not
  // only its last slice.
  const fresh = open(path.join(dir, 'usage-fresh.db'));
  const freshBackfill = createBackfill({ ...FS_OPS, store: fresh, ingestor: createUsageIngestor({ store: fresh }), roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION, stepBytes: 64 * 1024 });
  freshBackfill.ensureRun('first-boot');
  drain(freshBackfill);
  assert.equal(freshBackfill.status().callsUpserted, countCalls(reference), 'calls_upserted sums every slice of a multi-step file');
});

test('shedding pauses the run and the queue is unchanged until it clears', () => {
  const dir = makeDir('ul-bf-shed-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  writeClaudeSession(projects, 'ffffffff-1111-2222-3333-444444444444', 1);
  writeClaudeSession(projects, 'ffffffff-2222-2222-3333-444444444444', 1);

  const store = open(path.join(dir, 'usage.db'));
  const ingestor = createUsageIngestor({ store });
  let shedding = false;
  const backfill = createBackfill({ ...FS_OPS,  store, ingestor, roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION, isShedding: () => shedding });
  const runId = backfill.ensureRun('first-boot');
  store.setRunStatus(runId, 'running');

  shedding = true;
  assert.equal(backfill.step(), false, 'a paused step makes no progress');
  assert.equal(backfill.status().status, 'paused', 'the run status becomes paused');
  const queued = store.nextQueued(runId, 100);
  assert.equal(queued.length, 2, 'the queue is unchanged while paused');
  assert.equal(countCalls(store), 0, 'no calls were upserted while paused');

  shedding = false;
  drain(backfill);
  assert.equal(backfill.status().status, 'done', 'the run proceeds once shedding clears');
  assert.equal(countCalls(store), 2);
});

test('a LIVE-claimed file is skipped with 0 calls and writes no usage_files row', () => {
  const dir = makeDir('ul-bf-claim-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const claimed = writeClaudeSession(projects, '12121212-1111-2222-3333-444444444444', 2);
  const free = writeClaudeSession(projects, '13131313-1111-2222-3333-444444444444', 2);

  const store = open(path.join(dir, 'usage.db'));
  const ingestor = createUsageIngestor({ store });
  const claimedSet = new Set([claimed.main]);
  const backfill = createBackfill({ ...FS_OPS, 
    store,
    ingestor,
    roots: { claudeProjectsDir: projects },
    parserVersion: PARSER_VERSION,
    isLiveClaimed: (p) => claimedSet.has(p),
  });
  const runId = backfill.ensureRun('first-boot');
  drain(backfill);

  assert.equal(store.getFile(claimed.main), null, 'the claimed file has no usage_files row');
  assert.equal(countCalls(store), 2, 'only the unclaimed file was ingested');
  const status = backfill.status();
  assert.equal(status.status, 'done');
  assert.equal(status.filesDone, 2, 'the claimed file still counts as done');
  void free;
  void runId;
});

test('a re-run over an unchanged corpus marks every file done with zero new calls', () => {
  const dir = makeDir('ul-bf-cheap-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  writeClaudeSession(projects, '14141414-1111-2222-3333-444444444444', 2);
  writeClaudeSession(projects, '15151515-1111-2222-3333-444444444444', 3);

  const store = open(path.join(dir, 'usage.db'));
  const ingestor = createUsageIngestor({ store });
  const roots = { claudeProjectsDir: projects };
  const first = createBackfill({ ...FS_OPS,  store, ingestor, roots, parserVersion: PARSER_VERSION });
  first.ensureRun('first-boot');
  drain(first);
  const callsAfterFirst = countCalls(store);

  const second = createBackfill({ ...FS_OPS,  store, ingestor, roots, parserVersion: PARSER_VERSION });
  second.ensureRun('manual', { force: true });
  drain(second);
  const status = second.status();
  assert.equal(status.status, 'done');
  assert.equal(status.callsUpserted, 0, 'an unchanged corpus upserts no new calls');
  assert.equal(countCalls(store), callsAfterFirst, 'facts are unchanged');
});

test('one bad file never stalls the run and the error is recorded', () => {
  const dir = makeDir('ul-bf-bad-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  writeClaudeSession(projects, '16161616-1111-2222-3333-444444444444', 1);
  writeClaudeSession(projects, '17171717-1111-2222-3333-444444444444', 1);
  writeClaudeSession(projects, '18181818-1111-2222-3333-444444444444', 1);

  const store = open(path.join(dir, 'usage.db'));
  const real = createUsageIngestor({ store });
  const bad = path.join(projects, '17171717-1111-2222-3333-444444444444.jsonl');
  const ingestor = {
    ingestFile(filePath, options) {
      if (filePath === bad) throw new Error('synthetic ingest failure');
      return real.ingestFile(filePath, options);
    },
  };
  const backfill = createBackfill({ ...FS_OPS,  store, ingestor, roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION });
  backfill.ensureRun('first-boot');
  drain(backfill);

  const status = backfill.status();
  assert.equal(status.status, 'done', 'the run completes despite the bad file');
  assert.equal(status.error, 'synthetic ingest failure', 'the error is recorded on the run');
  assert.equal(countCalls(store), 2, 'the good files were still ingested');
});

test('the run opens only the one usage.db path', () => {
  const dir = makeDir('ul-bf-onedb-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  writeClaudeSession(projects, '19191919-1111-2222-3333-444444444444', 2);

  const opened = [];
  const { loadSqliteDriver } = require('../lib/sqlite-driver');
  const Real = loadSqliteDriver({ source: 'test' });
  // A constructable wrapper (the store does `new Driver(...)`), recording every path.
  function Database(dbPath, options) {
    opened.push(dbPath);
    return new Real(dbPath, options);
  }

  const dbPath = path.join(dir, 'usage.db');
  const store = open(dbPath, { Database });
  const ingestor = createUsageIngestor({ store });
  const backfill = createBackfill({ ...FS_OPS,  store, ingestor, roots: { claudeProjectsDir: projects }, parserVersion: PARSER_VERSION });
  backfill.ensureRun('first-boot');
  drain(backfill);

  assert.deepEqual(opened, [dbPath], 'only usage.db was ever opened');
});


test('denied corpus directories and realpaths report incomplete scan while healthy files finish', () => {
  const dir = makeDir('ul-bf-denied-');
  const corpus = path.join(dir, 'corpus');
  const denied = path.join(corpus, 'denied');
  fs.mkdirSync(denied, { recursive: true });
  writeClaudeSession(corpus, 'healthy', 1);
  const store = open(path.join(dir, 'usage.db'));
  const job = createBackfill({ store, ingestor: createUsageIngestor({ store }), parserVersion: PARSER_VERSION,
    roots: { claudeProjectsDir: corpus, codexSessionsDir: 'denied-codex-root' },
    listDir(source) { if (source === denied) throw Object.assign(new Error('directory EACCES'), { code: 'EACCES' }); return FS_OPS.listDir(source); },
    realpath() { throw Object.assign(new Error('realpath EACCES'), { code: 'EACCES' }); },
  });
  assert.doesNotThrow(() => job.ensureRun('denied scan'));
  while (job.step()) { /* bounded fixture queue drains without killing writer */ }
  assert.equal(countCalls(store), 1);
  assert.equal(job.status().status, 'failed');
  assert.match(job.status().error, /scan incomplete:.*directory EACCES.*realpath EACCES/);
  assert.match(job.lastFailure().message, /EACCES/);
  assert.equal(store.activeRun(), null);
  assert.ok(store.getFile(path.join(corpus, 'healthy.jsonl')), 'writer remains usable');
});

test('queued source stat failure marks incomplete and does not stop healthy queued sources', () => {
  const dir = makeDir('ul-bf-stat-denied-');
  const corpus = path.join(dir, 'corpus');
  fs.mkdirSync(corpus);
  const bad = writeClaudeSession(corpus, 'denied', 1).main;
  const good = writeClaudeSession(corpus, 'healthy', 1).main;
  const store = open(path.join(dir, 'usage.db'));
  let scanning = true;
  const { statTranscriptSync } = require('../lib/transcript-source');
  const job = createBackfill({ store, ingestor: createUsageIngestor({ store }), parserVersion: PARSER_VERSION,
    roots: { claudeProjectsDir: corpus }, ...FS_OPS,
    statTranscript(source) { if (!scanning && source === bad) throw Object.assign(new Error('source EACCES'), { code: 'EACCES' }); return statTranscriptSync(source); },
  });
  job.ensureRun('stat denial');
  scanning = false;
  while (job.step()) { /* finite queue; denied source is reported and healthy continues */ }
  assert.equal(job.status().status, 'failed');
  assert.match(job.status().error, /scan incomplete: source EACCES/);
  assert.ok(store.getFile(good));
  assert.equal(countCalls(store), 1);
});

// ---- The input bounds -------------------------------------------------------

test('the live roots array is capped, the drop is logged once and the cap is well above real counts', () => {
  assert.ok(MAX_LIVE_ROOTS >= 1000, 'the cap sits well above any realistic live-session count');
  const warnings = [];
  const saved = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const over = Array.from({ length: MAX_LIVE_ROOTS + 3 }, (_, i) => ({ provider: 'claude', path: `/x/a-${i}.jsonl` }));
    const out = normalizeRoots(over);
    assert.equal(out.length, MAX_LIVE_ROOTS, 'the returned array is capped');
    assert.ok(out.every((r) => r.provider === 'claude' && typeof r.path === 'string'), 'entries keep the normalized shape');
    // The client re-posts the same set every 5 s; a repeat must not log again.
    normalizeRoots(over);
    const lines = warnings.filter((w) => w.includes('live roots capped'));
    assert.equal(lines.length, 1, 'exactly one cap line for a repeated over-cap set');
    assert.match(lines[0], new RegExp(`kept=${MAX_LIVE_ROOTS} dropped=3`));
    // An under-cap set is untouched and silent.
    const before = warnings.length;
    assert.equal(normalizeRoots([{ provider: 'claude', path: '/x/one.jsonl' }]).length, 1);
    assert.equal(warnings.length, before, 'no log under the cap');
  } finally {
    console.warn = saved;
  }
});

test('ensureRun inserts the corpus in bounded pages; every file is queued with a dense ord', () => {
  const dir = makeDir('ul-bf-page-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const N = 7;
  for (let i = 0; i < N; i += 1) writeClaudeSession(projects, `page-${i}`, 1);

  const store = open(path.join(dir, 'usage.db'));
  const warnings = [];
  const saved = console.warn;
  console.warn = (message) => warnings.push(String(message));
  let backfill;
  try {
    backfill = createBackfill({
      ...FS_OPS,
      store,
      ingestor: createUsageIngestor({ store }),
      roots: { claudeProjectsDir: projects },
      parserVersion: PARSER_VERSION,
      corpusPageFiles: 3,
    });
    backfill.ensureRun('first-boot');
  } finally {
    console.warn = saved;
  }

  const run = store.activeRun();
  const queued = store.nextQueued(run.run_id, 100);
  assert.equal(queued.length, N, 'every corpus file is queued');
  assert.deepEqual(queued.map((r) => r.ord), [0, 1, 2, 3, 4, 5, 6], 'ord is dense and ascending across pages');
  assert.equal(run.files_total, N, 'files_total is the whole corpus, not one page');
  const expected = new Set([...corpusFilePaths({ claudeProjectsDir: projects }, FS_OPS)]);
  assert.deepEqual(new Set(queued.map((r) => r.source_path)), expected, 'paging queues exactly the corpus paths');

  const line = warnings.find((w) => w.includes('backfill corpus inserted'));
  assert.match(line, /pages=3 files=7/);
  drain(backfill);
  assert.equal(backfill.status().status, 'done');
});

test('the run stays marked incomplete while the walk is going, and is cleared once it ends', () => {
  const dir = makeDir('ul-bf-marker-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(path.join(projects, '-p'), { recursive: true });
  writeClaudeSession(projects, 'marker', 1);

  const store = open(path.join(dir, 'usage.db'));
  // A worker that aborts mid-insert (the OOM this case exists for) leaves a run the next boot
  // must not read as a finished corpus: the marker is retired as 'failed' by step(), and
  // ensureRun starts a fresh scan for a run that is not 'done'.
  const seenErrors = [];
  const backfill = createBackfill({
    ...FS_OPS,
    listDir: (p) => { const run = store.activeRun(); seenErrors.push(run ? run.error : null); return FS_OPS.listDir(p); },
    store,
    ingestor: createUsageIngestor({ store }),
    roots: { claudeProjectsDir: projects },
    parserVersion: PARSER_VERSION,
  });
  backfill.ensureRun('first-boot');

  assert.equal(seenErrors.length > 0, true, 'the walk visits at least one directory');
  assert.equal(seenErrors[0], 'scan incomplete: corpus insert in progress', 'the run is marked incomplete during the insert');
  assert.equal(store.activeRun().error, null, 'the marker is cleared once the walk finished');
  drain(backfill);
  assert.equal(backfill.status().status, 'done');
});

test('a run left mid-insert is retired failed, and the next boot re-scans the whole corpus', () => {
  const dir = makeDir('ul-bf-resume-');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(path.join(projects, '-p'), { recursive: true });
  const a = writeClaudeSession(projects, 'resume-a', 1);
  writeClaudeSession(projects, 'resume-b', 1);

  const store = open(path.join(dir, 'usage.db'));
  // What a worker killed mid-insert leaves: the run row, one committed page, and the marker.
  const crashed = store.createRun({ parserVersion: PARSER_VERSION, reason: 'first-boot', files: [{ path: a.main, size: fs.statSync(a.main).size }] });
  store.setRunStatus(crashed, 'queued', { error: 'scan incomplete: corpus insert in progress' });

  const backfill = createBackfill({
    ...FS_OPS,
    store,
    ingestor: createUsageIngestor({ store }),
    roots: { claudeProjectsDir: projects },
    parserVersion: PARSER_VERSION,
  });
  drain(backfill);
  assert.equal(backfill.status().status, 'failed', 'the incomplete run is retired failed, never done');

  const next = backfill.ensureRun('first-boot');
  assert.notEqual(next, crashed, 'the next boot starts a fresh run');
  assert.equal(store.activeRun().files_total, 2, 'the fresh run queues the whole corpus, not the truncated page');
});

test('checkpoint meta_ids is capped; the oldest ids past the cap are dropped and counted', () => {
  const parser = createCodexFileParser({ state: {} });
  const total = META_IDS_STATE_LIMIT + 5;
  const id = (n) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  for (let i = 0; i < total; i += 1) {
    parser.line({ type: 'session_meta', payload: { session_id: 'sess', id: id(i) } }, i);
  }
  const out = parser.drain();
  assert.equal(out.state.meta_ids.length, META_IDS_STATE_LIMIT, 'the array is capped');
  assert.equal(out.state.meta_ids_dropped, 5, 'the five evicted ids are counted');
  assert.equal(out.state.meta_ids[0], id(5), 'the oldest ids are the ones dropped');
  assert.equal(out.state.meta_ids[out.state.meta_ids.length - 1], id(total - 1), 'the newest id is kept');
});
