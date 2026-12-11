'use strict';

// the one-shot
// agent-title backfill and the explicit-id resume-echo repair.
// Integration tier: a real schema (temp-db clone: ctm_sessions + startup_tasks + agent_sessions
// + transcript tables), real fixture JSONL files under os.tmpdir(), and the REAL read-pool worker
// (spawned through lib/read-pool-client.js) — no wall clock, no timers.
// Live dev-instance measurements over a DB copy are not attempted here.
// Fixture transcripts are written with a title record ~30 KB from EOF so the ≤64 KiB tail window
// is what makes the record findable, and the
// >1 MB filler is what makes "never read the whole file" observable in the fs spy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { ensureTranscriptTables } = require('../lib/transcript-store');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { createBootJobs } = require('../server/boot');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const REAL_READ_POOL_WORKER = path.join(PROJECT_ROOT, 'workers', 'read-pool-worker.js');
const REPAIR_SCRIPT = path.join(PROJECT_ROOT, 'bin', 'repair-resume-echo-titles.js');
const MARKER = 'agent_title_backfill_v1';
const TAIL_BYTES = 64 * 1024;

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const line = (record) => `${JSON.stringify(record)}${'\n'}`;
const aiTitleLine = (agentId, title) => line({ type: 'ai-title', sessionId: agentId, aiTitle: title });
const customTitleLine = (agentId, title) => line({ type: 'custom-title', sessionId: agentId, customTitle: title });
const fillerLine = (agentId, size = 400) => line({
  type: 'assistant',
  sessionId: agentId,
  message: { role: 'assistant', content: [{ type: 'text', text: 'f'.repeat(size) }] },
});

// One real store per test: a cloned schema, its own fixture root, closed and removed on exit.
async function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-title-backfill-'));
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const db = dbModule.getDb();
    const core = dbModule.getDomainDb('core');
    ensureTranscriptTables(db, { skipFtsBackfill: true });
    return await fn({ dir, db, core, basePath: dbModule.getDbPath() });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: the store may already be closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A CTM-claimed row: ctm_sessions + startup_tasks + the agent_sessions ownership link.
function claim(core, { id, agentId, file, title = '', titleSource = '', titleStatus = '',
  titleStatusReason = '', userRenamed = 0, mirrorState = '', mirrorValue = '' }) {
  core.prepare(`INSERT INTO ctm_sessions (id, provider, title, title_source, title_status,
      title_status_reason, user_renamed, title_mirror_state, title_mirror_value)
      VALUES (?, 'claude', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, title, titleSource, titleStatus, titleStatusReason, userRenamed, mirrorState, mirrorValue);
  core.prepare('INSERT INTO startup_tasks (ctm_session_id, label) VALUES (?, ?)').run(id, title);
  core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path) VALUES (?, ?, ?)')
    .run(agentId, id, file);
}

const rowOf = (core, id) => core.prepare(
  `SELECT title, title_source, title_status, title_status_reason, user_renamed
     FROM ctm_sessions WHERE id = ?`,
).get(id);
const labelOf = (core, id) => core.prepare('SELECT label FROM startup_tasks WHERE ctm_session_id = ?').get(id)?.label;

// A >1 MB transcript whose title record starts exactly `titleFromEof` bytes before EOF.
function writeLargeTranscript(file, { agentId, title, titleFromEof = 30_000 }) {
  const parts = [];
  let written = 0;
  const filler = fillerLine(agentId, 4000);
  while (written < 1_200_000) { parts.push(filler); written += filler.length; }
  const titleLine = aiTitleLine(agentId, title);
  // Everything after the title line must be exactly `titleFromEof - titleLine.length` bytes, so
  // the title record's first byte sits `titleFromEof` bytes before EOF.
  const trailerLength = titleFromEof - titleLine.length;
  const padLength = trailerLength - fillerLine(agentId, 0).length;
  assert.ok(padLength > 0, 'fixture math: the title record must fit inside the 64 KiB tail window');
  const trailer = fillerLine(agentId, padLength);
  assert.equal(trailer.length, trailerLength, 'the pad must not change the record length');
  fs.writeFileSync(file, parts.join('') + titleLine + trailer);
  const size = fs.statSync(file).size;
  return { size, titleStart: size - titleFromEof, titleLength: titleLine.length - 1 };
}

// A worker that records every positional read (fd → path, length, position) to a JSONL file and
// then loads the REAL read-pool worker unmodified. This is what makes bound observable:
// the read happens in the worker's isolate, so a main-thread fs spy could not see it.
function writeSpyWorker(dir) {
  const spyPath = path.join(dir, 'spy-read-pool-worker.js');
  const readsPath = path.join(dir, 'reads.jsonl');
  fs.writeFileSync(readsPath, '');
  const source = [
    "'use strict';",
    "const fs = require('node:fs');",
    `const readsPath = ${JSON.stringify(readsPath)};`,
    'const openFiles = new Map();',
    'const openSync = fs.openSync;',
    'fs.openSync = function (file, ...rest) {',
    '  const fd = openSync.call(fs, file, ...rest);',
    '  try { openFiles.set(fd, String(file)); } catch { /* expected: fd bookkeeping is best effort */ }',
    '  return fd;',
    '};',
    'const readSync = fs.readSync;',
    'fs.readSync = function (fd, buffer, offset, length, position, ...rest) {',
    '  let file = null;',
    '  try { file = openFiles.get(fd) || null; } catch { /* expected: fd bookkeeping is best effort */ }',
    '  try {',
    "    fs.appendFileSync(readsPath, JSON.stringify({ file, length, position: Number(position) }) + '\\n');",
    '  } catch { /* expected: a failed spy write must never break the op under test */ }',
    '  return readSync.call(fs, fd, buffer, offset, length, position, ...rest);',
    '};',
    `require(${JSON.stringify(REAL_READ_POOL_WORKER)});`,
    '',
  ].join('\n');
  fs.writeFileSync(spyPath, source);
  return { spyPath, readsPath };
}

function readSpyLog(readsPath) {
  return fs.readFileSync(readsPath, 'utf8').split('\n').filter(Boolean).map((row) => JSON.parse(row));
}

// The boot job's own dependency-injection surface: a real dbModule and a real read pool.
function bootJobs(offthreadRead, overrides = {}) {
  return createBootJobs({
    installRoot: PROJECT_ROOT,
    dbModule,
    detachOwnerMutation: async (label, fn) => fn(),
    inRestoreStorm: () => false,
    offthreadRead,
    env: {},
    logger: { log() {}, warn() {}, error() {} },
    ...overrides,
  });
}

function poolOffthreadRead(pool, calls = []) {
  return ({ op, payload, timeoutMs, onSuccess, onFail }) => {
    calls.push(op);
    return pool.request(op, payload, timeoutMs ? { timeoutMs } : undefined).then(onSuccess, (error) => onFail(error));
  };
}

test('the backfill op reads at most 64 KiB per row, and finds a title record 30 KB from EOF', async () => {
  await withStore(async ({ core, dir, basePath }) => {
    const agentId = uuid(401);
    const file = path.join(dir, `${agentId}.jsonl`);
    const fixture = writeLargeTranscript(file, { agentId, title: 'Bound Agent Title', titleFromEof: 30_000 });
    assert.ok(fixture.size > 1_000_000, `fixture must be >1 MB, got ${fixture.size}`);
    claim(core, { id: 'ctm-bound', agentId, file, title: 'Resume: something else', titleSource: 'ai_title', titleStatus: 'generated' });

    const { spyPath, readsPath } = writeSpyWorker(dir);
    const pool = createReadPoolClient({ size: 1, workerPath: spyPath });
    await pool.start();
    try {
      const res = await pool.request('backfillAgentTitles', { dbPath: basePath, limit: 5 });
      const row = res.rows.find((r) => r.id === 'ctm-bound');
      assert.ok(row, `expected a candidate row, got ${JSON.stringify(res.rows)}`);
      assert.equal(row.aiTitle, 'Bound Agent Title', 'the title 30 KB from EOF must be found inside the tail window');
      assert.equal(row.tailBytes, TAIL_BYTES, 'the default tail window is the whole 64 KiB bound');
      assert.deepEqual(res.scannedIds, ['ctm-bound']);
    } finally {
      await pool.close();
    }

    const reads = readSpyLog(readsPath).filter((r) => r.file === file);
    assert.ok(reads.length >= 1, `expected at least one positional read of the fixture, got ${JSON.stringify(reads)}`);
    for (const read of reads) {
      assert.ok(read.length <= TAIL_BYTES, `read of ${read.length} B exceeds the 64 KiB per-row bound`);
      assert.ok(read.position >= 0, `read position must be a byte offset, got ${read.position}`);
    }
    const total = reads.reduce((sum, read) => sum + read.length, 0);
    assert.ok(total <= TAIL_BYTES, `total read ${total} B exceeds the 64 KiB per-row bound (a whole-file read would be ${fixture.size} B)`);
    const covers = reads.some((read) => read.position <= fixture.titleStart
      && read.position + read.length >= fixture.titleStart + fixture.titleLength);
    assert.ok(covers, 'no single read covered the title record — the fixture would pass even if the tail window were wrong');
  });
});

test('the boot job backfills once and the settings marker makes the second run a no-op', async () => {
  await withStore(async ({ core, dir, basePath }) => {
    const agentId = uuid(402);
    const file = path.join(dir, `${agentId}.jsonl`);
    fs.writeFileSync(file, [
      line({ type: 'user', sessionId: agentId, message: { role: 'user', content: [{ type: 'text', text: 'go' }] } }),
      aiTitleLine(agentId, 'Marker One Shot'),
    ].join(''));
    claim(core, { id: 'ctm-marker', agentId, file, title: 'Resume: the previous session', titleSource: 'ai_title', titleStatus: 'generated' });

    const calls = [];
    const pool = createReadPoolClient({ size: 1 });
    await pool.start();
    try {
      const jobs = bootJobs(poolOffthreadRead(pool, calls));
      const first = await jobs.runAgentTitleBackfill();
      assert.equal(first.applied, 1, `first run must apply the agent title, got ${JSON.stringify(first)}`);
      assert.equal(first.scanned, 1);
      assert.equal(rowOf(core, 'ctm-marker').title, 'Marker One Shot');
      assert.equal(rowOf(core, 'ctm-marker').title_source, 'provider_title');
      assert.equal(labelOf(core, 'ctm-marker'), 'Marker One Shot', 'the restore label follows the durable title');

      const marker = dbModule.getSetting(MARKER, '');
      assert.match(String(marker), /^\d{4}-\d{2}-\d{2}T/, `the run must leave an ISO marker, got ${JSON.stringify(marker)}`);

      const second = await jobs.runAgentTitleBackfill();
      assert.deepEqual(second, { skipped: 'done', marker });
      assert.equal(calls.filter((op) => op === 'backfillAgentTitles').length, 1, 'the second run must not touch the read pool');
    } finally {
      await pool.close();
    }
  });
});

test('the candidate page is Claude rows without an agent title, and the applier keeps tier 1 untouched', async () => {
  await withStore(async ({ core, dir, basePath }) => {
    const openAgent = uuid(403);
    const namedAgent = uuid(404);
    const openFile = path.join(dir, `${openAgent}.jsonl`);
    const namedFile = path.join(dir, `${namedAgent}.jsonl`);
    fs.writeFileSync(openFile, aiTitleLine(openAgent, 'Open Agent Title'));
    fs.writeFileSync(namedFile, aiTitleLine(namedAgent, 'Already Named'));
    claim(core, { id: 'ctm-open', agentId: openAgent, file: openFile, title: 'Resume: old', titleSource: 'ai_title', titleStatus: 'generated' });
    claim(core, { id: 'ctm-named', agentId: namedAgent, file: namedFile, title: 'Already Named', titleSource: 'provider_title', titleStatus: 'imported' });

    const pool = createReadPoolClient({ size: 1 });
    await pool.start();
    try {
      const res = await pool.request('backfillAgentTitles', { dbPath: basePath, limit: 20 });
      assert.deepEqual(res.rows.map((r) => r.id), ['ctm-open'], 'a row that already carries a provider title is not a candidate');
      assert.deepEqual(res.scannedIds, ['ctm-open'], 'the walk cursor only ever holds candidates');
    } finally {
      await pool.close();
    }

    // Tier 1 (user_renamed=1): the apply path must not rewrite it, whatever the transcript said.
    const kept = core.prepare(`INSERT INTO ctm_sessions (id, provider, title, title_source, title_status,
        user_renamed, title_mirror_state, title_mirror_value) VALUES ('ctm-tier1', 'claude', 'My Own Name',
        'user', 'generated', 1, 'mirrored', '')`).run();
    assert.equal(kept.changes, 1);
    const tier1 = dbModule.applyAgentTitleBackfillRows([{ id: 'ctm-tier1', aiTitle: 'Open Agent Title' }]);
    assert.equal(tier1.applied, 0);
    assert.deepEqual(tier1.reasons, { tier1: 1 });
    assert.equal(rowOf(core, 'ctm-tier1').title, 'My Own Name');

    // a custom-title equal to title_mirror_value is CTM's own echo, not the agent's name.
    const echoAgent = uuid(405);
    const echoFile = path.join(dir, `${echoAgent}.jsonl`);
    fs.writeFileSync(echoFile, customTitleLine(echoAgent, 'Echo Title') + aiTitleLine(echoAgent, 'Real Agent Name'));
    claim(core, { id: 'ctm-echo', agentId: echoAgent, file: echoFile, title: 'Resume: echo', titleSource: 'ai_title',
      titleStatus: 'generated', mirrorState: 'mirrored', mirrorValue: 'Echo Title' });
    const res2 = await (async () => {
      const pool2 = createReadPoolClient({ size: 1 });
      await pool2.start();
      try {
        return await pool2.request('backfillAgentTitles', { dbPath: basePath, ids: ['ctm-echo'], limit: 1 });
      } finally {
        await pool2.close();
      }
    })();
    assert.deepEqual(res2.rows.map((r) => ({ id: r.id, customTitle: r.customTitle, aiTitle: r.aiTitle })),
      [{ id: 'ctm-echo', customTitle: 'Echo Title', aiTitle: 'Real Agent Name' }]);
    const echo = dbModule.applyAgentTitleBackfillRows(res2.rows);
    assert.equal(echo.applied, 1);
    assert.deepEqual(echo.reasons, { provider_ai_title: 1 });
    assert.equal(rowOf(core, 'ctm-echo').title, 'Real Agent Name', 'the echoed custom-title must not win');
    assert.equal(labelOf(core, 'ctm-echo'), 'Real Agent Name');
  });
});

test('the op reads the row LATEST transcript, the same rule the display path uses', async () => {
  await withStore(async ({ core, dir, basePath }) => {
    const freshAgent = uuid(408);
    const staleAgent = uuid(409);
    const freshFile = path.join(dir, `${freshAgent}.jsonl`);
    const staleFile = path.join(dir, `${staleAgent}.jsonl`);
    fs.writeFileSync(freshFile, aiTitleLine(freshAgent, 'Fresh Continuation Title'));
    fs.writeFileSync(staleFile, aiTitleLine(staleAgent, 'Stale Parent Title'));
    claim(core, { id: 'ctm-stitched', agentId: freshAgent, file: freshFile, title: 'Resume: stitched', titleSource: 'ai_title', titleStatus: 'generated' });
    core.prepare("UPDATE agent_sessions SET modified_at = '2026-05-01T00:00:00.000Z' WHERE agent_session_id = ?").run(freshAgent);
    // a stitched compaction continuation adds a second agent_sessions row for the SAME ctm row.
    core.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, modified_at)
        VALUES (?, 'ctm-stitched', ?, '2001-01-01T00:00:00.000Z')`).run(staleAgent, staleFile);

    const pool = createReadPoolClient({ size: 1 });
    await pool.start();
    try {
      const res = await pool.request('backfillAgentTitles', { dbPath: basePath, ids: ['ctm-stitched'], limit: 1 });
      assert.equal(res.rows.length, 1);
      assert.equal(res.rows[0].jsonlPath, freshFile, 'the op must read the newest agent_sessions row');
      assert.equal(res.rows[0].aiTitle, 'Fresh Continuation Title');
    } finally {
      await pool.close();
    }

    const applied = dbModule.applyAgentTitleBackfillRows([
      { id: 'ctm-stitched', aiTitle: 'Fresh Continuation Title' },
    ]);
    assert.equal(applied.applied, 1);
    assert.equal(rowOf(core, 'ctm-stitched').title, 'Fresh Continuation Title');
  });
});

test('repair script: dry run prints before → after and writes nothing; --apply demotes and re-titles', async () => {
  await withStore(async ({ core, dir, basePath }) => {
    const agentId = uuid(406);
    const file = path.join(dir, `${agentId}.jsonl`);
    fs.writeFileSync(file, aiTitleLine(agentId, 'Repaired Agent Title'));
    const id = 'ctm-repair';
    claim(core, { id, agentId, file, title: 'Resume: the old session', titleSource: 'ai_title',
      titleStatus: 'generated', titleStatusReason: 'provider_ai_title', userRenamed: 1 });

    const run = (args) => spawnSync(process.execPath, [REPAIR_SCRIPT, ...args], { encoding: 'utf8' });

    const dry = run([id, '--db', basePath]);
    assert.equal(dry.status, 0, `dry run must exit 0: ${dry.stdout}${dry.stderr}`);
    const dryLine = JSON.parse(dry.stdout.split('\n').filter(Boolean)[0]);
    assert.equal(dryLine.dryRun, true);
    assert.equal(dryLine.before.title, 'Resume: the old session');
    assert.equal(dryLine.after.title, 'Repaired Agent Title', 'the dry run must print the real after-state');
    assert.equal(dryLine.after.title_source, 'provider_title');
    assert.equal(dryLine.title, 'Repaired Agent Title');
    assert.equal(rowOf(core, id).title, 'Resume: the old session', 'a dry run writes nothing');
    assert.equal(rowOf(core, id).user_renamed, 1, 'a dry run leaves tier 1 alone');
    assert.notEqual(rowOf(core, id).title_status_reason, 'demoted_resume_echo');

    // The id list is documentation, not code: a bare run has no ids and must refuse.
    const bare = run(['--db', basePath]);
    assert.equal(bare.status, 2, `a bare run must refuse: ${bare.stdout}${bare.stderr}`);
    assert.match(bare.stderr, /session id is required/);

    // The parent process wrote this row moments ago, so its -wal is fresh: --apply must refuse
    // without --force, and the documented escape hatch must work. Write once more through the
    // still-open handle and assert the precondition, so a topology where the sidecar went away
    // fails loudly here instead of silently turning the refusal assertion vacuous.
    const coreFile = core.name;
    core.prepare('UPDATE ctm_sessions SET title_status_reason = ? WHERE id = ?').run('provider_ai_title', id);
    const wal = fs.statSync(`${coreFile}-wal`);
    assert.ok(wal.size > 0, `fixture precondition: ${coreFile}-wal must be a non-empty writer sidecar just written (size ${wal.size})`);

    const refused = run([id, '--db', basePath, '--apply']);
    assert.equal(refused.status, 2, `--apply against a live-written db must refuse: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /LIVE database/);

    const applied = run([id, '--db', basePath, '--apply', '--force']);
    assert.equal(applied.status, 0, `--apply must exit 0: ${applied.stdout}${applied.stderr}`);
    const appliedLine = JSON.parse(applied.stdout.split('\n').filter(Boolean)[0]);
    assert.equal(appliedLine.dryRun, false);
    assert.equal(appliedLine.apply, 'agent');
    assert.equal(appliedLine.reason, 'provider_ai_title');
    const after = rowOf(core, id);
    assert.deepEqual(after, {
      title: 'Repaired Agent Title', title_source: 'provider_title', title_status: 'imported',
      title_status_reason: 'provider_ai_title', user_renamed: 0,
    });
    assert.equal(labelOf(core, id), 'Repaired Agent Title', 'the restore label follows the repaired title');
  });
});
