'use strict';
// @test-inputs: ../**/*.js
//
// The runtime walk below (`walk(ROOT)`, ROOT = this CTM project directory) enumerates
// every `.js` file of the project except node_modules/.git and reads each one's source, so the whole
// project is this test's input. The declaration is what the impact graph turns into read edges
// (tools/test-impact-graph.js#expandDeclaredInputEdges), so changing any project source file selects
// this boundary scan -- without it the walk is invisible to the graph and the test is never selected.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { stripComments } = require('../../../tools/lib/lint-mask');
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '../..');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

// The agent project's physical directory, from the layout table ('memda' in this tree,
// 'packages/agent' in the OSS export -- tools/lib-repo-layout.js#projectDirs). Spelled through
// NAME_TO_PROJECT so the id is not a second hardcoded layout name.
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')] || '';

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The two detectors this contract has always used, VERBATIM, plus the same two edges as the layout
// spells them today. All of them run over COMMENT-STRIPPED source via the root tools/lib/lint-mask
// `stripComments` -- comments are blanked while source offsets and string literals survive.
// Deliberately NOT `maskNonCode`, which would also erase the string literals these regexes key on.
// On incoming main, lib/agent-memory-broker.js names `packages/agent/brain/agent-memory-recall.js` in two
// comments PRECISELY to say it must never be imported; raw-source scanning read those words as the
// forbidden edge (v47 false positive). The layout-derived pair is what keeps the contract true in a
// tree whose agent project is a different directory; the directory is escaped because it is matched
// inside a RegExp.
const MEMDA_BRAIN_DETECTORS = Object.freeze([
  /require\([^)]*['"]memda['"][^)]*['"]brain['"][^)]*\)/,
  /memda[\\/]+brain/,
  ...(AGENT_DIR ? [
    new RegExp(`require\\([^)]*['"]${escapeRegExp(AGENT_DIR)}['"][^)]*['"]brain['"][^)]*\\)`),
    new RegExp(`${escapeRegExp(AGENT_DIR)}[\\\\/]+brain`),
  ] : []),
]);

// An ABSOLUTE system data directory is a runtime path, never a source specifier: lib/hosted-primary-
// runtime.js defaults the hosted brain data dir to '/var/lib/memda/brain', which the OSS export's brand
// rename spells '/var/lib/memda/brain' -- and the bare `<agent>/brain` detector then read the renamed
// data dir as an import (memda-oss r47 false positive). Such a literal is blanked (its quotes kept)
// before the detectors run; a require of the agent's brain module is a relative or joined specifier,
// which this never touches.
const SYSTEM_DATA_DIR_LITERAL = /(['"`])\/var\/[^'"`\n]*\1/g;

/** True when `source`'s CODE (comments removed, literals kept) imports the agent project's brain DB. */
function importsMemdaBrain(source) {
  const code = stripComments(source).replace(SYSTEM_DATA_DIR_LITERAL, '$1$1');
  return MEMDA_BRAIN_DETECTORS.some((detector) => detector.test(code));
}

test('the brain boundary scan ignores comments and still detects actual module loads', () => {
  assert.equal(importsMemdaBrain(`// Do not import ${AGENT_DIR}/brain/agent-memory-recall.js`), false);
  assert.equal(importsMemdaBrain(`/* require("../${AGENT_DIR}/brain") */`), false);
  assert.equal(importsMemdaBrain(`require("../${AGENT_DIR}/brain")`), true);
  assert.equal(importsMemdaBrain(`require(path.join(root, ${JSON.stringify(AGENT_DIR)}, "brain"))`), true);
});


test('CTM production code does not import Memda brain DB directly', () => {
  const offenders = walk(ROOT)
    .filter((file) => !/^tests(?:-integration|-e2e)?\//.test(rel(file)))
    .filter((file) => importsMemdaBrain(fs.readFileSync(file, 'utf8')))
    .map(rel);

  assert.deepEqual(offenders, []);
});

test('the Memda brain import scanner reads code, not comments', () => {
  assert.ok(AGENT_DIR, 'the layout table resolves the agent project directory');
  // Comments that only NAME the forbidden edge stay invisible: a line comment, a block comment and
  // an ordinary memda-client import are all legitimate in CTM production source. Every fixture is
  // built from the canonical directory, so this one test proves the scanner under THIS tree's layout
  // and under the export's.
  assert.equal(importsMemdaBrain([
    `// the producer copies its literals; deliberately NOT an import of ${AGENT_DIR}/brain/agent-memory-recall.js`,
    `/* never require("${AGENT_DIR}/brain") from CTM -- that edge is a cycle */`,
    "const memdaClient = require('../../../tools/lib/api/memda-client');",
  ].join('\n')), false);
  assert.equal(importsMemdaBrain("const memdaClient = require('../../lib/api/memda-client');"), false);

  // Real edges are still detected: a literal require, a path.join whose two segments are separate
  // string arguments (a `)` inside the require never hides it), and a bare source path string.
  assert.equal(importsMemdaBrain(`const recall = require('../${AGENT_DIR}/brain');`), true);
  assert.equal(importsMemdaBrain(`const recall = require(path.join(__dirname, '..', '${AGENT_DIR}', 'brain'));`), true);
  assert.equal(importsMemdaBrain(`const RECALL_PATH = '../${AGENT_DIR}/brain';`), true);

  // An absolute system data dir is not an import, in either brand spelling: the export renames
  // `memda` in this literal exactly as it renames the detectors (memda-oss r47:
  // lib/hosted-primary-runtime.js '/var/lib/memda/brain'). A real edge next to it is still found.
  // (The first fixture is lib/hosted-primary-runtime.js's own default, which the export spells
  // '/var/lib/memda/brain'; the second puts the agent directory itself in the data-dir position.)
  assert.equal(importsMemdaBrain("const dir = env.DATA_DIR || '/var/lib/memda/brain';"), false);
  assert.equal(importsMemdaBrain(`const dir = env.DATA_DIR || "/var/lib/${AGENT_DIR}/brain";`), false);
  assert.equal(importsMemdaBrain(`const dir = '/var/lib/${AGENT_DIR}/brain'; const r = require('../${AGENT_DIR}/brain');`), true);
});

test('CTM model routes proxy to Memda instead of loading model-admin locally', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const bridge = fs.readFileSync(path.join(ROOT, 'lib', 'api', 'memda-bridge.js'), 'utf8');
  assert.doesNotMatch(server, /handleModelAdminApi/);
  assert.doesNotMatch(server, /handleLocalModelReadApi/);
  assert.match(bridge, /prefix:\s*'\/api\/models'/);
  assert.match(bridge, /_deps\.memdaClient\.proxyHttp\(req, res,/);
  assert.match(server, /MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM/);
  assert.match(server, /MEMDA_OWNER_API_REQUIRED/);
});

test('process-role guards block cross-owner SQLite DB module loads', () => {
  const brainPath = path.join(REPO_ROOT, 'packages', 'agent', 'brain.js');
  const ctmDbPath = path.join(ROOT, 'db.js');

  // NODE_OPTIONS rides tests/env-guard.js into every spawned child, and that guard
  // deliberately STRIPS CTM_PROCESS_ROLE / MEMDA_PROCESS_ROLE from every child it
  // touches (its own comment: "the suite IS the CTM owner, not a foreign host") --
  // which erases the exact role this test is setting to provoke the guard, so the
  // guard under test never sees a foreign role and exits 0. Strip NODE_OPTIONS so
  // env-guard.js never runs in these two children and the role set below survives.
  const { NODE_OPTIONS: _unusedNodeOptions, ...envBase } = process.env;
  const ctmLoadsBrain = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(brainPath)})`], {
    env: {
      ...envBase,
      CTM_PROCESS_ROLE: 'ctm-server',
      MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM: '',
    },
    encoding: 'utf8',
  });
  assert.notEqual(ctmLoadsBrain.status, 0);
  assert.match(`${ctmLoadsBrain.stdout}\n${ctmLoadsBrain.stderr}`, /SQLITE_OWNER_VIOLATION|Memda brain DB/);

  const memdaLoadsCtmDb = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(ctmDbPath)})`], {
    env: {
      ...envBase,
      MEMDA_PROCESS_ROLE: 'memda-daemon',
      CTM_ALLOW_EMBEDDED_TASK_DB_IN_MEMDA: '',
    },
    encoding: 'utf8',
  });
  assert.notEqual(memdaLoadsCtmDb.status, 0);
  assert.match(`${memdaLoadsCtmDb.stdout}\n${memdaLoadsCtmDb.stderr}`, /SQLITE_OWNER_VIOLATION|CTM task-manager DB/);
});

test('deprecated CTM data-prep worker entrypoints stay deleted', () => {
  for (const name of [
    'scrollback-worker.js',
    'harvest-worker.js',
    'conversation-import-worker.js',
    'session-integrity-worker.js',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, 'workers', name)), false, name);
  }
});

test('CTM has one DB owner and one constrained read-only backup worker entrypoint', () => {
  const worker = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/workers/db-owner-worker.js');
  assert.match(worker, /require\(['"]\.\.\/db['"]\)/);
  assert.match(worker, /appendScrollbackBatch/);
  assert.match(worker, /prepareScrollbackForSession/);
  assert.match(worker, /runIncrementalConversationImport/);
  assert.match(worker, /importConversationSources/);
  assert.match(worker, /runIncrementalLifecycleRefresh/);
  assert.match(worker, /backfillSessionMessagesAsync/);
  assert.match(worker, /saveImage/);
  assert.match(worker, /retireStartupTask/);
  assert.match(worker, /heartbeatStartupTasks/);

  const otherDbWorkerImports = walk(path.join(ROOT, 'workers'))
    .filter((file) => rel(file) !== 'workers/db-owner-worker.js')
    .filter((file) => /require\([^)]*['"]\.\.\/db['"][^)]*\)/.test(fs.readFileSync(file, 'utf8')))
    .map(rel);
  assert.deepEqual(otherDbWorkerImports, ['workers/online-backup-worker.js']);

  const backupWorker = fs.readFileSync(path.join(ROOT, 'workers', 'online-backup-worker.js'), 'utf8');
  assert.match(backupWorker, /createBackupFromPath/);
  assert.doesNotMatch(backupWorker, /\b(?:connectDb|initDb|getDb|runDbOwnerMutationAction)\b/);
});

test('CTM DB module applies shared SQLite storage policy before opening', () => {
  const dbModule = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'db.js')));
  assert.match(dbModule, /shared[\\/]+sqlite-storage-policy/);
  assert.match(dbModule, /enforceSqliteStoragePolicy/);
  assert.match(dbModule, /shared[\\/]+sqlite-write-lock/);
  assert.match(dbModule, /installSqliteWriteLock/);
  assert.match(dbModule, /shared[\\/]+sqlite-owner-write-queue/);
  assert.match(dbModule, /enqueueOwnerWrite/);
  assert.match(dbModule, /_checkStoragePolicy\(dbPath\);\s*\n\s*ensureSqliteDriverReady/);
  assert.match(dbModule, /function _storagePolicyEnvForCurrentThread\(\) {\s*\n\s*return process\.env;\s*\n\s*}/);
  assert.doesNotMatch(dbModule, /CTM_SQLITE_STORAGE_POLICY:\s*'error'/);
  assert.match(dbModule, /currentDbPath = dbPath/);
  assert.match(dbModule, /currentDbPath = null/);
  assert.match(dbModule, /getStorageRisk/);
});

test('CTM server routes hot/background DB work through DB owner worker with queue fallback', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const dbModule = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'db.js')));
  assert.match(server, /createDbOwnerWorkerClient/);
  // Scrollback is no longer a DB-owner-worker op: it is purely a visual repaint
  // cache, persisted to a LOCAL per-session snapshot file (the live headless xterm
  // holds the buffer). This removed the last high-frequency per-session DB-lock
  // writer. So server.js must NOT route appendScrollbackBatch through the worker,
  // and must use the snapshot store instead.
  assert.doesNotMatch(server, /_runCtmDbWorkerOp\('appendScrollbackBatch'/);
  assert.match(server, /createScrollbackSnapshotStore|scrollback-snapshot-store/);
  assert.match(server, /_runCtmDbWorkerOp\('prepareScrollbackForSession'/);
  // Session creation moved to lib/session-create/provider-process.js; the deferred
  // scrollback inspection is pinned wherever the spawn path lives now.
  const providerProcess = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'session-create', 'provider-process.js')));
  assert.match(server + providerProcess, /deferInspect:\s*true/);
  assert.doesNotMatch(server, /dbModule\.inspectScrollbackForSession/,
    'new and restored sessions must both defer scrollback inspection to the owner worker');
  assert.match(server, /_runCtmDbWorkerCooperativeSlice\(capability, 'runIncrementalConversationImport'/);
  assert.doesNotMatch(server, /_runCtmDbWorkerOp\('runIncrementalConversationImport'/);
  assert.match(server, /_runCtmDbWorkerOp\('importConversationSources'/);
  assert.match(server, /_runCtmDbWorkerOp\('runIncrementalLifecycleRefresh'/);
  assert.doesNotMatch(server, /_runCtmDbWorkerOp\('runSessionIntegrity'/);
  assert.match(server, /_runReadPoolOp\('sessionIntegrityDetect'/);
  // The scheduler extraction (lib/session-jobs.js) now dispatches this job via
  // `await deps.runSessionIntegrity()` instead of server.js chaining `.then` directly;
  // server.js's own job is to wire the reference through registerSessionJobs().
  assert.match(server, /runSessionIntegrity:\s*runSessionIntegrityOnDbOwner/);
  assert.match(fs.readFileSync(path.join(ROOT, 'lib', 'session-jobs.js'), 'utf8'), /await deps\.runSessionIntegrity\(\)/);
  // auditRelink dispatches through _offthreadRead, not _runReadPoolOp -- the two are
  // deliberately distinct read-dispatch choke points (server.js's own comment above
  // _domainRouteReadPayload: "_offthreadRead does NOT go through _runReadPoolOp").
  assert.match(server, /op:\s*'auditRelink'/);
  assert.match(server, /_offthreadRead\(\{[\s\S]{0,120}op:\s*'auditRelink'/);
  assert.doesNotMatch(server, /sessionIntegrity\.runIntegrityCheck\(\{\s*db: dbModule\.getDb\(\)/);
  assert.doesNotMatch(server, /auditRelink\(\{ db: dbModule\.getDb\(\) \}\)/);
  assert.match(server, /_runCtmDbWorkerOp\('backfillSessionMessagesAsync'/);
  // Normal image uploads use the filesystem-first media store: the buffer never
  // enters the owner worker, and journal projection is a later tiny mutation.
  // saveImageDecoupled remains only as the explicit write-behind kill-switch path.
  assert.match(server, /createMediaStore/);
  assert.match(server, /return store\.saveImage\(/);
  const { buildMediaStoreOptions } = require('../lib/media-store-options');
  const projections = [];
  const options = buildMediaStoreOptions({
    registry: {},
    runDbWorkerOp: (...args) => { projections.push(args); return 'owner-result'; },
  });
  const ordinary = { kind: 'image-row', journalId: 'ordinary' };
  const urgent = { kind: 'terminal-draft-request-cancel', journalId: 'urgent', projectionPriority: 'urgent' };
  assert.equal(options.projectEntry(ordinary), 'owner-result');
  assert.equal(options.projectEntry(urgent), 'owner-result');
  assert.equal(options.projectEntry(ordinary, { urgent: true }), 'owner-result');
  assert.deepEqual(projections, [
    ['runDbMutation', { action: 'applyMediaJournalEntry', args: [ordinary] },
      { priority: 'low', requestClass: 'background', timeoutMs: 30_000 }],
    ['runDbMutation', { action: 'applyMediaJournalEntry', args: [urgent] },
      { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10_000 }],
    ['runDbMutation', { action: 'applyMediaJournalEntry', args: [{ ...ordinary, projectionPriority: 'urgent' }] },
      { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10_000 }],
  ]);
  // The media store is also
  // wired with the read-pool dispatcher, so its draft-create cancellation lookup reads on a WAL
  // reader instead of the serial write queue.
  assert.match(server, /prepareMainMediaStore\(\{[^}]*createStore:\s*createMediaStore,[^}]*runDbWorkerOp:\s*_runCtmDbWorkerOp,[^}]*runReadPoolOp:\s*\(op, payload, options\) => _runReadPoolOp\(op, payload, options\),/);
  assert.match(fs.readFileSync(path.join(ROOT, 'lib', 'media-store-options.js'), 'utf8'),
    /createStore\(buildMediaStoreOptions\(\{/);
  assert.match(server, /dbModule\.saveImageDecoupled\(/);
  assert.doesNotMatch(server, /_runCtmDbWorkerOp\('saveImage'/);
  assert.match(dbModule, /enqueueOwnerWrite\('saveImage'/);
  assert.match(server, /_runCtmDbWorkerOp\('retireStartupTask'/);
  // Heartbeat still routes to the worker, but as a best-effort op (drops on a
  // wedged worker instead of a main-thread fallback freeze — see circuit breaker).
  assert.match(server, /_runBestEffortWorkerOpOrDrop\('heartbeatStartupTasks'/);
  assert.match(server, /dbModule\.drainOwnerWrites\(\{ timeoutMs \}\)/);
  assert.doesNotMatch(server, /new SerialTaskQueue\('ctm-db-owner'\)/);
});

test('CTM server does not raw-warm live SQLite database files', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.doesNotMatch(server, /require\([^)]*db-warmup/);
  assert.doesNotMatch(server, /warmDbFiles\s*\(/);
  assert.doesNotMatch(server, /_startDbWarmup/);
  assert.doesNotMatch(server, /_dbWarming/);
  assert.equal(fs.existsSync(path.join(ROOT, 'lib', 'db-warmup.js')), false);
});

test('CTM setup copies live task DB through SQLite backup API only', () => {
  // shard S15: apiSetupSaveDirs moved VERBATIM to lib/api/setup-wizard-handlers.js behind the
  // `_deps` seam, so the setup copy site is read from server.js plus that module with the seam
  // prefix stripped (S3/S6 precedent).
  const server = `${require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')}\n${fs.readFileSync(path.join(ROOT, 'lib', 'api', 'setup-wizard-handlers.js'), 'utf8').replace(/\b_deps\./g, '')}`;
  const dbModule = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'db.js')));
  assert.match(server, /dbModule\.copyLiveDatabaseTo\(dst\)/);
  assert.doesNotMatch(server, /fs\.copyFileSync\(src,\s*dst\)/);
  assert.match(dbModule, /async function copyLiveDatabaseTo\(destPath\)/);
  assert.match(dbModule, /await db\.backup\(tmpPath\)/);
  assert.doesNotMatch(dbModule, /fs\.copyFileSync\([^)]*currentDbPath/);
});

test('CTM checkpoint worker failures do not silently fall back to main process', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(server, /checkpoint \${mode} skipped after worker failure/);
  assert.match(server, /checkpoint \${mode} failed; not falling back in-process/);
  assert.doesNotMatch(server, /failed; falling back in-process/);
});

test('CTM DB worker storage policy matches the main process default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-Dropbox-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const code = `
    const db = require(${JSON.stringify(path.join(ROOT, 'db.js'))});
    try {
      db.initDb(${JSON.stringify(dbPath)});
      const risk = db.getStorageRisk();
      db.closeDb({ checkpointMode: 'NONE' });
      console.log('__CTM_RESULT__' + JSON.stringify({ ok: true, mode: risk && risk.mode, blocked: risk && risk.blocked }));
    } catch (err) {
      console.log('__CTM_RESULT__' + JSON.stringify({ ok: false, code: err && err.code, error: err && err.message }));
      process.exitCode = 1;
    }
  `;
  try {
    const child = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env },
      encoding: 'utf8',
    });
    const output = `${child.stdout || ''}\n${child.stderr || ''}`;
    const line = String(child.stdout || '').split(/\r?\n/).find((entry) => entry.startsWith('__CTM_RESULT__'));
    assert.equal(child.status, 0, output);
    assert.ok(line, output);
    const message = JSON.parse(line.slice('__CTM_RESULT__'.length));
    assert.deepEqual(message, { ok: true, mode: 'warn', blocked: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
