'use strict';

// The boot backfill that fills agent_sessions.jsonl_path for Claude rows whose
// transcript already sits at the DERIVED path. Nothing else ever fills those rows — resume, the
// targeted import, the review transcript view and usage attribution all fail for them.
//
// These tests drive the REAL op (`linkDerivedClaudeTranscripts`) through a REAL db-owner worker
// thread against a REAL cloned DB (tests/helpers/temp-db.js), because the contract under test is
// the op's own selection predicate + verification + idempotency, not a stand-in for them. The
// fixture transcripts are written under a TEMP claudeConfigDir — never ~/.claude (the whole
// point is that the derived path is a prediction, so the test owns both sides of it).
//
// FIXTURE TOPOLOGY: `agent_sessions` is a CORE-domain table, so on a split/flipped clone its rows
// live in the `core.db` sibling, not in the clone's base file — the op reads them through
// db.getDomainDb('core'), and so must the fixture. The fixture resolves that sibling with the SAME
// module db.js's getDomainDb consults (lib/domain-db-paths.js) and ATTACHes it to the clone's base
// handle, the technique lib/domain-split-migration.js already uses on a base connection. That keeps
// this file in the UNIT tier: no `require('../db')` (the repo's unit tests deliberately never pull
// db.js in — see tests/domain-tagging-gate.test.js's "derived WITHOUT require('../db')" note), no
// better-sqlite3 connection of its own, and every temp dir mkdtemp'd under os.tmpdir().
// tools/tier-placement-lint.js classifies the file unit only while all of that holds.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const { deriveClaudeTranscriptPath } = require('../lib/resume-cwd');
const { extractFunctionSource } = require('./helpers/source-slice');
const tempDb = require('./helpers/temp-db');

const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
// The op's own payload contract: homeDir is only a fallback for a caller with no CLAUDE_CONFIG_DIR,
// so every fixture below passes both, exactly like server.js's boot call.
const FIXTURE_HOME = os.tmpdir();
const CORE_ALIAS = 'ctm_core_fixture';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs) {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup must never mask a test failure */ }
  }
}

function baseDbPath(dir) {
  return path.join(dir, 'task-manager.db');
}

// The qualified name of the table the OP will read: `core.db.agent_sessions` on a split clone
// (reached through the attached alias), the base file's own table when the split is off.
function fixtureCore(base, dir) {
  const basePath = baseDbPath(dir);
  const corePath = resolveDomainDbPath('core', basePath);
  if (path.resolve(corePath) === path.resolve(basePath)) return { table: 'agent_sessions', corePath };
  base.exec(`ATTACH DATABASE '${corePath.replace(/'/g, "''")}' AS ${CORE_ALIAS}`);
  return { table: `${CORE_ALIAS}.agent_sessions`, corePath };
}

// The derived path is computed with the SAME function the op uses, so a fixture can never
// "agree" with the op by hard-coding the encoding rule a second time.
function derivedPathFor(cwd, agentSessionId, claudeConfigDir) {
  return deriveClaudeTranscriptPath({ cwd, agentSessionId, homeDir: FIXTURE_HOME, claudeConfigDir });
}

// A real Claude transcript: the first record carries `sessionId` before any content (Claude Code
// writes it at byte 87 in practice; the verifier scans the first line for the key).
function writeTranscript(claudeConfigDir, cwd, agentSessionId, sessionIdInFile = agentSessionId) {
  const file = derivedPathFor(cwd, agentSessionId, claudeConfigDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', sessionId: sessionIdInFile, message: { role: 'user', content: 'fixture' } })}\n`);
  return file;
}

function insertRow(base, table, { id, cwd, provider = 'claude', jsonlPath = '', createdAt }) {
  base.prepare(
    `INSERT INTO ${table} (agent_session_id, provider, project_path, jsonl_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, provider, cwd, jsonlPath, createdAt, createdAt);
}

function rowOf(base, table, id) {
  return base.prepare(`SELECT agent_session_id, provider, jsonl_path, updated_at FROM ${table} WHERE agent_session_id = ?`).get(id);
}

function snapshot(base, table) {
  return JSON.stringify(base.prepare(`SELECT agent_session_id, provider, jsonl_path, updated_at FROM ${table} ORDER BY agent_session_id`).all());
}

// A sentinel updated_at makes a before/after snapshot comparison MEANINGFUL: every writer stamps
// `datetime('now')` at second granularity, so two passes inside the same second would compare equal
// even if the second pass really did UPDATE the rows. With the sentinel in place, any UPDATE shows.
const SENTINEL = '2000-01-01 00:00:00';

function stampSentinel(base, table) {
  base.prepare(`UPDATE ${table} SET updated_at = ?`).run(SENTINEL);
}

// The real op, through a real worker thread, on the DB the caller already has open. The test keeps
// its own connection for reads/writes: core.db is a WAL database, so a second connection sees the
// worker's committed rows without any restart dance.
async function runBackfill(dbPath, payload) {
  const worker = createDbOwnerWorkerClient({
    dbPath,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    return await worker.request('linkDerivedClaudeTranscripts', payload);
  } finally {
    await worker.close();
  }
}

test('links only the row whose derived transcript exists AND names that session (mismatch and absence are counted, never written)', async () => {
  const cwd = tempDir('ctm-transcript-link-cwd-');
  const claudeConfigDir = tempDir('ctm-transcript-link-conf-');
  try {
    await tempDb.withClonedDb(async (base, dir) => {
      const { table } = fixtureCore(base, dir);
      insertRow(base, table, { id: 'row-a', cwd, createdAt: '2026-01-01 00:00:03' });   // file present, own id
      insertRow(base, table, { id: 'row-b', cwd, createdAt: '2026-01-01 00:00:02' });   // file present, someone else's id
      insertRow(base, table, { id: 'row-c', cwd, createdAt: '2026-01-01 00:00:01' });   // no file at all
      writeTranscript(claudeConfigDir, cwd, 'row-a');
      writeTranscript(claudeConfigDir, cwd, 'row-b', 'row-someone-else');

      const result = await runBackfill(baseDbPath(dir), { limit: 500, homeDir: FIXTURE_HOME, claudeConfigDir });

      const { ms, ...counts } = result;
      assert.equal(typeof ms, 'number', 'ms is reported for the pass');
      assert.ok(ms >= 0, 'ms is non-negative');
      assert.deepEqual(counts, { checked: 3, linked: 1, missing: 1, mismatched: 1, unreadable: 0 });

      assert.equal(rowOf(base, table, 'row-a').jsonl_path, derivedPathFor(cwd, 'row-a', claudeConfigDir),
        'the linked row points at the DERIVED path — the file that was actually verified');
      assert.equal(rowOf(base, table, 'row-b').jsonl_path, '', 'a first-line sessionId of another session is a mismatch, never a link');
      assert.equal(rowOf(base, table, 'row-c').jsonl_path, '', 'a row with no transcript stays unlinked');
    });
  } finally {
    cleanup(cwd, claudeConfigDir);
  }
});

test('limit is honoured NEWEST FIRST, so a capped pass still links the rows that matter most', async () => {
  const cwd = tempDir('ctm-transcript-link-cwd-');
  const claudeConfigDir = tempDir('ctm-transcript-link-conf-');
  try {
    await tempDb.withClonedDb(async (base, dir) => {
      const { table } = fixtureCore(base, dir);
      // Four unlinked rows, distinct created_at: 04 (newest) .. 01 (oldest).
      insertRow(base, table, { id: 'row-new-1', cwd, createdAt: '2026-01-01 00:00:04' });
      insertRow(base, table, { id: 'row-new-2', cwd, createdAt: '2026-01-01 00:00:03' });
      insertRow(base, table, { id: 'row-old-1', cwd, createdAt: '2026-01-01 00:00:02' });
      insertRow(base, table, { id: 'row-old-2', cwd, createdAt: '2026-01-01 00:00:01' });
      // All four have a transcript, so a limit window that took the OLDEST two would show up as
      // "linked the two oldest, left the two newest empty" — the exact row set is asserted below.
      writeTranscript(claudeConfigDir, cwd, 'row-new-1');
      writeTranscript(claudeConfigDir, cwd, 'row-new-2');
      writeTranscript(claudeConfigDir, cwd, 'row-old-1');
      writeTranscript(claudeConfigDir, cwd, 'row-old-2');

      const result = await runBackfill(baseDbPath(dir), { limit: 2, homeDir: FIXTURE_HOME, claudeConfigDir });

      assert.equal(result.checked, 2, 'exactly `limit` rows were examined');
      assert.equal(result.linked, 2, 'the two examined rows were the two newest, and both linked');
      assert.equal(result.missing, 0, 'the two oldest were never examined, so nothing is reported missing');
      assert.equal(rowOf(base, table, 'row-new-1').jsonl_path, derivedPathFor(cwd, 'row-new-1', claudeConfigDir));
      assert.equal(rowOf(base, table, 'row-new-2').jsonl_path, derivedPathFor(cwd, 'row-new-2', claudeConfigDir));
      assert.equal(rowOf(base, table, 'row-old-1').jsonl_path, '', 'outside the limit window: untouched');
      assert.equal(rowOf(base, table, 'row-old-2').jsonl_path, '', 'outside the limit window: untouched');
    });
  } finally {
    cleanup(cwd, claudeConfigDir);
  }
});

test('the table is idempotent — a second pass links nothing and writes NOTHING', async () => {
  const cwd = tempDir('ctm-transcript-link-cwd-');
  const claudeConfigDir = tempDir('ctm-transcript-link-conf-');
  try {
    await tempDb.withClonedDb(async (base, dir) => {
      const { table } = fixtureCore(base, dir);
      insertRow(base, table, { id: 'row-a', cwd, createdAt: '2026-01-01 00:00:03' });
      insertRow(base, table, { id: 'row-b', cwd, createdAt: '2026-01-01 00:00:02' });
      insertRow(base, table, { id: 'row-c', cwd, createdAt: '2026-01-01 00:00:01' });
      writeTranscript(claudeConfigDir, cwd, 'row-a');
      writeTranscript(claudeConfigDir, cwd, 'row-b', 'row-someone-else');
      const payload = { limit: 500, homeDir: FIXTURE_HOME, claudeConfigDir };

      const first = await runBackfill(baseDbPath(dir), payload);
      assert.deepEqual({ ...first, ms: 0 }, { checked: 3, linked: 1, missing: 1, mismatched: 1, unreadable: 0, ms: 0 });
      const linkedPath = rowOf(base, table, 'row-a').jsonl_path;
      assert.equal(linkedPath, derivedPathFor(cwd, 'row-a', claudeConfigDir));

      stampSentinel(base, table);
      const before = snapshot(base, table);

      const second = await runBackfill(baseDbPath(dir), payload);

      // The linked row is out of the candidate set BY CONSTRUCTION (jsonl_path is no longer empty),
      // so the second pass only re-examines the two rows it could not link — and links neither.
      assert.equal(second.checked, 2, 'only the still-unlinked rows remain candidates');
      assert.deepEqual({ ...second, ms: 0 }, { checked: 2, linked: 0, missing: 1, mismatched: 1, unreadable: 0, ms: 0 });
      assert.equal(snapshot(base, table), before, 'not one row changed between the two snapshots');
      for (const id of ['row-a', 'row-b', 'row-c']) {
        assert.equal(rowOf(base, table, id).updated_at, SENTINEL,
          `${id}: updated_at still holds the pre-pass sentinel, i.e. the second pass issued no UPDATE`);
      }
      assert.equal(rowOf(base, table, 'row-a').jsonl_path, linkedPath, 'the first pass link survived untouched');
    });
  } finally {
    cleanup(cwd, claudeConfigDir);
  }
});

test('load: 500 unlinked rows / 250 files — first pass links exactly 250, second pass links 0 and writes nothing', async (t) => {
  const cwd = tempDir('ctm-transcript-link-cwd-');
  const claudeConfigDir = tempDir('ctm-transcript-link-conf-');
  try {
    await tempDb.withClonedDb(async (base, dir) => {
      const { table } = fixtureCore(base, dir);
      const ROWS = 500;
      const WITH_FILE = 250;
      const seed = base.transaction(() => {
        for (let i = 0; i < ROWS; i++) {
          // created_at descends with i, so rows 0..249 are the newest — and exactly those carry a
          // transcript. A limit bug or an oldest-first window therefore shows up as linked < 250.
          const minute = 30 - Math.floor(i / 60);
          const second = 59 - (i % 60);
          insertRow(base, table, { id: `row-load-${i}`, cwd, createdAt: `2026-01-01 00:${minute}:${second}` });
        }
      });
      seed();
      for (let i = 0; i < WITH_FILE; i++) writeTranscript(claudeConfigDir, cwd, `row-load-${i}`);
      const payload = { limit: 500, homeDir: FIXTURE_HOME, claudeConfigDir };

      const first = await runBackfill(baseDbPath(dir), payload);
      t.diagnostic(`first pass: checked=${first.checked} linked=${first.linked} missing=${first.missing} ms=${first.ms}`);
      assert.equal(first.checked, ROWS, 'the default limit covers the whole 500-row window');
      assert.equal(first.linked, WITH_FILE, 'exactly the rows with a verified transcript were linked');
      assert.equal(first.missing, ROWS - WITH_FILE, 'the rest are reported missing, not linked');

      stampSentinel(base, table);
      const before = snapshot(base, table);

      const second = await runBackfill(baseDbPath(dir), payload);
      t.diagnostic(`second pass: checked=${second.checked} linked=${second.linked} missing=${second.missing} ms=${second.ms}`);
      assert.equal(second.linked, 0, 'a second boot pass links nothing');
      assert.equal(snapshot(base, table), before, 'the second pass is a pure read: zero UPDATEs across all 500 rows');

      const linkedCount = base.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE COALESCE(jsonl_path, '') <> ''`).get().c;
      assert.equal(linkedCount, WITH_FILE);
    });
  } finally {
    cleanup(cwd, claudeConfigDir);
  }
});

test("non-Claude rows and already-linked rows are never selected, even when their transcript exists", async () => {
  const cwd = tempDir('ctm-transcript-link-cwd-');
  const claudeConfigDir = tempDir('ctm-transcript-link-conf-');
  try {
    await tempDb.withClonedDb(async (base, dir) => {
      const { table } = fixtureCore(base, dir);
      // A claude-only op must ignore a NON-claude provider even when the derived Claude path
      // happens to exist and match that row's id.
      insertRow(base, table, { id: 'row-codex', cwd, provider: 'codex', createdAt: '2026-01-01 00:00:04' });
      writeTranscript(claudeConfigDir, cwd, 'row-codex');
      // An already-linked Claude row: not a candidate either (jsonl_path <> '').
      const alreadyLinked = derivedPathFor(cwd, 'row-linked', claudeConfigDir);
      insertRow(base, table, { id: 'row-linked', cwd, jsonlPath: alreadyLinked, createdAt: '2026-01-01 00:00:03' });
      writeTranscript(claudeConfigDir, cwd, 'row-linked');
      // ...and one ordinary unlinked Claude row, so checked is not trivially 0.
      insertRow(base, table, { id: 'row-plain', cwd, createdAt: '2026-01-01 00:00:02' });
      writeTranscript(claudeConfigDir, cwd, 'row-plain');

      const result = await runBackfill(baseDbPath(dir), { limit: 500, homeDir: FIXTURE_HOME, claudeConfigDir });

      assert.equal(result.checked, 1, 'only the one unlinked Claude row is a candidate');
      assert.equal(result.linked, 1, 'and it is the one that got linked');
      assert.equal(rowOf(base, table, 'row-codex').jsonl_path, '', 'a non-claude provider row is never linked by this op');
      assert.equal(rowOf(base, table, 'row-linked').jsonl_path, alreadyLinked, 'an already-linked row is left exactly as it was');
      assert.equal(rowOf(base, table, 'row-plain').jsonl_path, derivedPathFor(cwd, 'row-plain', claudeConfigDir));
    });
  } finally {
    cleanup(cwd, claudeConfigDir);
  }
});

test('the backfill is dispatched exactly once, from _restoreSessionsAsync, and nowhere in the frozen boot sequence', () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const restore = extractFunctionSource(SERVER_SOURCE, '_restoreSessionsAsync', { sourcePath: serverPath }).text;
  assert.equal((restore.match(/void _linkDerivedClaudeTranscriptsOnce\(\)/g) || []).length, 1,
    'exactly one dispatch site in _restoreSessionsAsync');
  assert.equal(restore.includes("'linkDerivedClaudeTranscripts'"), false,
    'the op is reached through the module-scope helper, never spelled inline at the call site');
  // The restore-loop tests (tests/restore-loop-preamble.test.js and friends) evaluate this function
  // in a vm sandbox with a curated global list; the guard is what keeps a sandbox that does not
  // inject the helper from throwing ReferenceError instead of skipping the fire-and-forget pass.
  assert.match(restore, /typeof _linkDerivedClaudeTranscriptsOnce === 'function'/,
    'the call site reads no identifier the restore-loop sandbox does not inject');

  // A live defect: the pass was dispatched from the boot write burst, where the worker's
  // fail-fast statement lock made the op reject in ~1 s and the once-latch then skipped it for the
  // whole boot. It now sits in restoreNext's restore-complete branch, i.e. after the loop drained.
  const callIdx = restore.indexOf('void _linkDerivedClaudeTranscriptsOnce()');
  const shadowIdx = restore.indexOf("_resumeShadowAfterBoot('restore-complete')");
  assert.ok(shadowIdx >= 0, 'the restoreNext restore-complete branch is present');
  assert.ok(callIdx > shadowIdx,
    'dispatched after _resumeShadowAfterBoot(\'restore-complete\') — once the boot write burst is over');
  const recencyIdx = restore.indexOf('if (MEMDA_ACTIVITY_RECENCY_ENABLED)');
  assert.ok(recencyIdx >= 0 && callIdx > recencyIdx,
    'no longer dispatched from the boot-write-burst position (before the recency backfill)');

  // The one-shot latch lives with the helper at module scope, so a re-entrant restore cannot re-run
  // the pass and only a restart clears it (the pass is idempotent anyway).
  const once = extractFunctionSource(SERVER_SOURCE, '_linkDerivedClaudeTranscriptsOnce', { sourcePath: serverPath }).text;
  assert.match(once, /if \(_derivedTranscriptLinkBackfillStarted\) return;/,
    'the helper is the once-per-process latch');
  assert.match(once, /_runCtmDbWorkerOp\(\s*'linkDerivedClaudeTranscripts'/,
    'the helper is the only dispatcher, through the db-owner worker seam');

  // _runBootSequence is FROZEN (file-size lint): a boot-wedge-sensitive function must not gain the
  // dispatch line, so the call can never be moved into the critical path by a later refactor.
  const boot = extractFunctionSource(SERVER_SOURCE, '_runBootSequence', { sourcePath: serverPath }).text;
  assert.equal(boot.includes('linkDerivedClaudeTranscripts'), false,
    '_runBootSequence must not call the backfill');
});

// The helper's bounded re-arm, evaluated from the real server.js source in a vm sandbox
// (the pattern tests/restore-loop-preamble.test.js already uses for sliced server functions). Timers
// are captured, never fired, so the re-arm is asserted by firing the captured callback by hand.
const FIXTURE_CLAUDE_CONFIG_DIR = '/tmp/ctm-transcript-link-helper-fixture';

function buildHelperHarness(op) {
  const calls = [];
  const logs = [];
  const timers = [];
  const context = {
    module: { exports: null },
    console: {
      log: (...args) => logs.push(`log ${args.join(' ')}`),
      warn: (...args) => logs.push(`warn ${args.join(' ')}`),
      error: (...args) => logs.push(`error ${args.join(' ')}`),
    },
    // Captured, never scheduled: nothing here can fire on its own, and `unref` is recorded so the
    // "does not hold the process open" contract is asserted rather than assumed.
    setTimeout: (fn, ms) => {
      const timer = { fn, ms, unrefCalled: false, unref() { timer.unrefCalled = true; return timer; } };
      timers.push(timer);
      return timer;
    },
    os,
    serverConfig: { CLAUDE_CONFIG_DIR: FIXTURE_CLAUDE_CONFIG_DIR, HOME: os.tmpdir() },
    _runCtmDbWorkerOp: async (name, payload, options) => { calls.push({ name, payload, options }); return op(); },
    _derivedTranscriptLinkBackfillStarted: false,
  };
  vm.createContext(context);
  vm.runInContext(
    `${extractFunctionSource(SERVER_SOURCE, '_linkDerivedClaudeTranscriptsOnce', { sourcePath: path.join(__dirname, '..', 'server.js') }).text}\nmodule.exports = _linkDerivedClaudeTranscriptsOnce;`,
    context,
  );
  return { run: context.module.exports, calls, logs, timers, context };
}

const HELPER_OK = { checked: 3, linked: 1, missing: 1, mismatched: 1, unreadable: 0, ms: 7 };
const successLog = '[transcript-link] backfill checked=3 linked=1 missing=1 mismatched=1 unreadable=0 ms=7';
const writeLockBusy = () => Object.assign(new Error('SQLite write lock busy pid=1 label=transaction:immediate: /tmp/core.db.write-lock'), { code: 'SQLITE_WRITE_LOCK_BUSY' });

// The captured timer callback discards the helper's promise (it is `void`-ed in server.js, exactly
// like the fire-and-forget call site), so a test that fires it must flush the queued microtasks
// before asserting on what the second attempt logged.
function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('helper: a resolving op dispatches exactly once, logs the counts, and schedules no retry', async () => {
  const h = buildHelperHarness(() => HELPER_OK);
  await h.run();

  assert.equal(h.calls.length, 1, 'one dispatch');
  assert.equal(h.calls[0].name, 'linkDerivedClaudeTranscripts');
  // Spread, not a direct compare: the payload was built inside the vm context, and deepEqual
  // compares prototypes (the preamble harness carries a comment about the same trap).
  assert.deepEqual({ ...h.calls[0].payload }, { limit: 500, homeDir: os.homedir(), claudeConfigDir: FIXTURE_CLAUDE_CONFIG_DIR },
    'the payload is built from os.homedir()/serverConfig.CLAUDE_CONFIG_DIR, exactly like the call site');
  assert.deepEqual({ ...h.calls[0].options }, { timeoutMs: 60 * 1000 });
  assert.deepEqual(h.logs, [`log ${successLog}`], 'one success line, nothing else');
  assert.equal(h.timers.length, 0, 'a clean pass schedules no retry');
  assert.equal(h.context._derivedTranscriptLinkBackfillStarted, true, 'the latch is set');

  await h.run(); // re-entrant call: the latch is already set
  assert.equal(h.calls.length, 1, 'the latch makes a second boot call a no-op');
});

test('helper: a write-lock-busy rejection logs attempt 1/2 and re-arms ONCE for 60 s, and the retry can succeed', async () => {
  let attempt = 0;
  const h = buildHelperHarness(() => { attempt += 1; if (attempt === 1) throw writeLockBusy(); return HELPER_OK; });
  await h.run();

  assert.equal(h.calls.length, 1);
  assert.equal(h.timers.length, 1, 'exactly one re-arm is scheduled');
  assert.equal(h.timers[0].ms, 60000, 'the re-arm waits 60 s');
  assert.equal(h.timers[0].unrefCalled, true, 'the re-arm timer is unref\'d (boot is never held open by it)');
  assert.match(h.logs[0], /^warn \[transcript-link\] backfill deferred \(attempt 1\/2, retry in 60s\): SQLite write lock busy/);

  await h.timers[0].fn(); // the retry runs
  await flushMicrotasks();
  assert.equal(h.calls.length, 2, 'the re-arm dispatches the op a second time');
  assert.equal(h.timers.length, 1, 'and schedules nothing further');
  assert.equal(h.logs[1], `log ${successLog}`, 'the second attempt reports its counts');
});

test('helper: a second write-lock-busy rejection logs attempt 2/2 and gives up (no third timer)', async () => {
  const h = buildHelperHarness(() => { throw writeLockBusy(); });
  await h.run();
  await h.timers[0].fn();
  await flushMicrotasks();

  assert.equal(h.calls.length, 2, 'attempt 2 is the last dispatch');
  assert.equal(h.timers.length, 1, 'no third timer');
  assert.equal(h.logs.length, 2);
  assert.match(h.logs[1], /^warn \[transcript-link\] backfill deferred \(attempt 2\/2, giving up\): SQLite write lock busy/);
});

test('helper: a non-lock failure logs "backfill failed" once and never re-arms', async () => {
  const h = buildHelperHarness(() => { throw new Error('no such column: jsonl_path'); });
  await h.run();

  assert.equal(h.calls.length, 1);
  assert.equal(h.timers.length, 0, 'a non-lock error is not retried');
  assert.deepEqual(h.logs, ['warn [transcript-link] backfill failed: no such column: jsonl_path']);
});
