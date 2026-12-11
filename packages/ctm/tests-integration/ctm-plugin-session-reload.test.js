'use strict';

// The boot sweep that queues
// one bare `/reload-plugins` per live local lead Claude session whose OS process argv lacks
// `--plugin-dir` (lib/ctm-plugin-session-reload.js).
//
//   One lead has --plugin-dir, one does not -> exactly one enqueue, for the one without, with
//          the expected payload
//   The same (pid, version) never enqueues twice; a different pid or version does
//   Worker / remote / codex / exited sessions enqueue nothing
//   A claude process that is a CHILD of the PTY pid (shell wrapper) is found through the ps tree
//   Null status, action 'skipped', enabled:false, empty version, no router, a throwing psTable
//   The ledger is atomic, prunes unlisted sessions, and a corrupt file reads as empty
//   Boot wiring: the sweep runs only after the managed-skills latch resolves, and a rejected
//          sweep is reported, never thrown
//
// Everything is driven through injected deps on a mkdtemp'd dataDir: no live session, no port,
// no real `ps`. The one production entry point exercised for real is the boot wiring in
// server/parts/01-ws-outbound.js, whose `S` keys are snapshotted and put back.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reload = require('../lib/ctm-plugin-session-reload');
const S = require('../server/state');
const wsOutbound = require('../server/parts/01-ws-outbound');
const runCtm = require('../server/parts/06-run-ctm');

const { hasPluginDir, claudeArgvUnder, isLocalLeadClaudeSession, sessionPid, sweepLiveSessionReloads } = reload;
const LEDGER_REL = ['ctm-plugin', 'session-reloads.json'];

const TMP_ROOTS = [];
function tempDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-plugin-reload-'));
  TMP_ROOTS.push(dir);
  return dir;
}
function ledgerFileIn(dataDir) {
  return path.join(dataDir, ...LEDGER_REL);
}
function readLedgerJson(dataDir) {
  return JSON.parse(fs.readFileSync(ledgerFileIn(dataDir), 'utf8'));
}
function psRow(pid, ppid, argv) {
  return `  ${pid} ${ppid} ${argv}`;
}

after(() => {
  for (const dir of TMP_ROOTS) fs.rmSync(dir, { recursive: true, force: true });
});

// --- pure-helper tables ---------------------------------------------------------------------

test('hasPluginDir: a real --plugin-dir token counts, --plugin-directory does not', () => {
  assert.equal(hasPluginDir('/Users/x/.local/bin/claude --plugin-dir /tmp/tree'), true);
  assert.equal(hasPluginDir('/Users/x/.local/bin/claude --plugin-dir=/tmp/tree'), true);
  assert.equal(hasPluginDir('claude --resume abc --plugin-dir'), true, 'token at argv end counts');
  assert.equal(hasPluginDir('claude --plugin-directory /tmp/tree'), false, 'a longer flag is not --plugin-dir');
  assert.equal(hasPluginDir('claude --plugin-dirs /tmp/tree'), false);
  assert.equal(hasPluginDir('claude --resume c0ffee01'), false);
  assert.equal(hasPluginDir('claude'), false);
  assert.equal(hasPluginDir(''), false);
  assert.equal(hasPluginDir(null), false);
  assert.equal(hasPluginDir(undefined), false);
});

test('claudeArgvUnder: finds a claude child under a shell pid, and only a real claude first token', () => {
  const psText = [
    psRow(400, 1, '/bin/zsh -c /Users/x/.local/bin/claude --resume abc'),
    psRow(401, 400, '/Users/x/.local/bin/claude --resume abc'),
    psRow(402, 401, 'node /Users/x/other-tool.js --plugin-dir /tmp/tree'),
    psRow(500, 401, 'grep claude'),
    '',
  ].join('\n');
  assert.equal(claudeArgvUnder(psText, 400), '/Users/x/.local/bin/claude --resume abc', 'the child under the shell pid');
  assert.equal(claudeArgvUnder(psText, 401), '/Users/x/.local/bin/claude --resume abc', 'the root itself when it is claude');
  assert.equal(claudeArgvUnder(psText, 402), null, 'a node process whose argv merely mentions claude is not the CLI');
  assert.equal(claudeArgvUnder(psText, 500), null, 'no claude below grep');
  assert.equal(claudeArgvUnder(psText, 999999), null, 'unknown root');
  assert.equal(claudeArgvUnder(psText, 0), null, 'no pid');
  assert.equal(claudeArgvUnder('', 400), null);
  assert.equal(claudeArgvUnder(psRow(4, 1, 'claude'), 4), 'claude', 'a bare `claude` argv');
});

// --- harness ------------------------------------------------------------------------------------

/** One session row as server-state.listSessions() would hand it over: a live local lead claude PTY. */
function sessionRow({ id, pid = 400, kind = 'claude', status = 'live', role = 'lead' }) {
  return { id, status, agentRole: role === 'worker' ? 'worker' : undefined, _adapter: kind, ptyProcess: { pid } };
}

const FAKE_S = (session) => (session && session._adapter) || 'unknown'; // the runtime-adapter function the boot call site hands in

function statusFor({ action = 'noop', version = '1.0.0+abc', enabled = undefined, flag = true } = {}) {
  const claudeUser = { action, reason: null, installedVersion: version };
  if (enabled !== undefined) claudeUser.enabled = enabled;
  return { enabled: flag, tree: { version }, codex: null, claudeUser, retired: { claude: [], codex: [] } };
}

function harness({ sessions = [], ps = '', status = statusFor(), router = 'default', dataDir = tempDataDir() } = {}) {
  const calls = [];
  const reports = [];
  const logs = [];
  const fakeRouter = router === 'default'
    ? { enqueue: async (args) => { calls.push(args); return calls.length; } }
    : router;
  const deps = {
    listSessions: () => sessions,
    isLocalLeadClaude: (session) => isLocalLeadClaudeSession(FAKE_S, session, { getMirrorSessionMachine: () => null }),
    pidOf: sessionPid,
    psTable: async () => ps,
    pluginStatus: () => status,
    router: fakeRouter,
    dataDir,
    log: (line) => logs.push(line),
    report: (error) => reports.push(error),
  };
  return { deps, calls, reports, logs, dataDir };
}


test('exactly one enqueue, for the session whose argv lacks --plugin-dir', async () => {
  const withFlag = sessionRow({ id: 'sess-with-flag', pid: 700 });
  const withoutFlag = sessionRow({ id: 'sess-stale', pid: 800 });
  const ps = [
    psRow(700, 1, '/Users/x/.local/bin/claude --plugin-dir /tmp/tree --resume aaa'),
    psRow(800, 1, '/Users/x/.local/bin/claude --resume bbb'),
    '',
  ].join('\n');
  const h = harness({ sessions: [withFlag, withoutFlag], ps });

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.queued, ['sess-stale']);
  assert.deepEqual(result.skipped, [{ id: 'sess-with-flag', reason: 'has_plugin_dir' }]);
  assert.equal(h.calls.length, 1, 'one enqueue, never one per candidate');
  assert.deepEqual(h.calls[0], {
    programId: 'ctm-plugin',
    target: 'sess-stale',
    kind: 'program.relay',
    payload: { text: '/reload-plugins', clientMessageId: 'ctm-plugin-reload:sess-stale:800:1.0.0+abc' },
  });
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /^\[ctm-plugin-reload\] queued 1 \(sessions: sess-stale\) skipped 1$/);
  const ledger = readLedgerJson(h.dataDir);
  assert.deepEqual(Object.keys(ledger), ['sess-stale']);
  assert.equal(ledger['sess-stale'].pid, 800);
  assert.equal(ledger['sess-stale'].version, '1.0.0+abc');
  assert.ok(Number.isFinite(ledger['sess-stale'].queuedAt), 'queuedAt is a timestamp');
});

test('the same (pid, version) is already_queued; a new pid or version re-enqueues', async () => {
  const session = sessionRow({ id: 'sess-1', pid: 800 });
  const ps = [psRow(800, 1, '/Users/x/.local/bin/claude --resume aaa'), psRow(900, 1, '/Users/x/.local/bin/claude --resume aaa'), ''].join('\n');

  const first = harness({ sessions: [session], ps });
  assert.deepEqual((await sweepLiveSessionReloads(first.deps)).queued, ['sess-1']);
  assert.equal(first.calls.length, 1);

  const second = harness({ sessions: [session], ps, dataDir: first.dataDir });
  const secondResult = await sweepLiveSessionReloads(second.deps);
  assert.deepEqual(secondResult.queued, []);
  assert.deepEqual(secondResult.skipped, [{ id: 'sess-1', reason: 'already_queued' }]);
  assert.equal(second.calls.length, 0);

  // A new version for the same process re-queues (the other key).
  const newVersion = harness({ sessions: [session], ps, dataDir: first.dataDir, status: statusFor({ version: '1.0.0+def' }) });
  assert.deepEqual((await sweepLiveSessionReloads(newVersion.deps)).queued, ['sess-1']);
  assert.equal(newVersion.calls.length, 1);

  // A respawned process (new pid) that still lacks --plugin-dir re-queues.
  session.ptyProcess = { pid: 900 };
  const respawned = harness({ sessions: [session], ps, dataDir: first.dataDir, status: statusFor({ version: '1.0.0+def' }) });
  assert.deepEqual((await sweepLiveSessionReloads(respawned.deps)).queued, ['sess-1']);
  assert.equal(respawned.calls.length, 1);
});


test('worker, remote, codex and exited sessions are not eligible', () => {
  const local = { getMirrorSessionMachine: () => null };
  const remote = { getMirrorSessionMachine: () => ({ machineInstanceId: 'box-1' }) };
  assert.equal(isLocalLeadClaudeSession(FAKE_S, sessionRow({ id: 'lead' }), local), true);
  assert.equal(isLocalLeadClaudeSession(FAKE_S, sessionRow({ id: 'worker', role: 'worker' }), local), false);
  assert.equal(isLocalLeadClaudeSession(FAKE_S, sessionRow({ id: 'remote' }), remote), false);
  assert.equal(isLocalLeadClaudeSession(FAKE_S, sessionRow({ id: 'codex', kind: 'codex' }), local), false);
  assert.equal(isLocalLeadClaudeSession(FAKE_S, sessionRow({ id: 'exited', status: 'exited' }), local), false);
  assert.equal(isLocalLeadClaudeSession(FAKE_S, sessionRow({ id: 'closed', status: 'closed' }), local), false);
  assert.equal(isLocalLeadClaudeSession(FAKE_S, { id: 'no-pty', _adapter: 'claude' }, local), false, 'no PTY is not live');
  assert.equal(isLocalLeadClaudeSession(FAKE_S, null, local), false);
  assert.equal(isLocalLeadClaudeSession(() => { throw new Error('boom'); }, sessionRow({ id: 'x' }), local), false);
});

test('a sweep over ineligible sessions enqueues nothing and never reads ps', async () => {
  const sessions = [
    sessionRow({ id: 'worker', role: 'worker' }),
    sessionRow({ id: 'codex', kind: 'codex' }),
    sessionRow({ id: 'exited', status: 'exited' }),
    { id: 'remote', status: 'live', _adapter: 'claude', ptyProcess: { pid: 999 } },
  ];
  let psReads = 0;
  const h = harness({ sessions });
  h.deps.psTable = async () => { psReads += 1; return `${psRow(400, 1, 'claude')}\n`; };
  h.deps.isLocalLeadClaude = (session) => isLocalLeadClaudeSession(
    FAKE_S, session, { getMirrorSessionMachine: (id) => (String(id) === 'remote' ? { machineInstanceId: 'box-1' } : null) },
  );

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.queued, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(h.calls.length, 0);
  assert.equal(psReads, 0, 'no candidate means no ps read at all');
});


test('the claude process under a shell wrapper is found through the ps tree', async () => {
  const session = sessionRow({ id: 'wrapped', pid: 400 });
  const ps = [
    psRow(400, 1, '/bin/zsh -c source /Users/x/.claude/shell-snapshots/snap.sh'),
    psRow(401, 400, '/Users/x/.local/bin/claude --resume c0ffee01'),
    '',
  ].join('\n');
  const h = harness({ sessions: [session], ps });

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.queued, ['wrapped']);
  assert.equal(h.calls[0].payload.clientMessageId, 'ctm-plugin-reload:wrapped:400:1.0.0+abc');
});

test('no claude process in the subtree is a reported skip, not a send', async () => {
  const session = sessionRow({ id: 'not-claude', pid: 400 });
  const h = harness({ sessions: [session], ps: `${psRow(400, 1, '/bin/zsh -c sleep 5')}\n` });

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.queued, []);
  assert.deepEqual(result.skipped, [{ id: 'not-claude', reason: 'no_claude_process' }]);
  assert.equal(h.calls.length, 0);
});

test('a session with no pid is skipped as no_pid', async () => {
  const session = sessionRow({ id: 'no-pid' });
  session.ptyProcess = {};
  const h = harness({ sessions: [session], ps: `${psRow(400, 1, 'claude')}\n` });

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.skipped, [{ id: 'no-pid', reason: 'no_pid' }]);
  assert.equal(h.calls.length, 0);
});


test('unusable lane outcomes refuse the whole sweep, with no send', async () => {
  const session = sessionRow({ id: 'sess-1' });
  const ps = `${psRow(400, 1, 'claude --resume aaa')}\n`;
  const cases = [
    { name: 'null status', status: null, reasons: ['plugin_disabled', 'lane_not_ready'] },
    { name: 'flag off', status: statusFor({ flag: false }), reasons: ['plugin_disabled'] },
    { name: 'action skipped', status: statusFor({ action: 'skipped' }), reasons: ['lane_not_ready'] },
    { name: 'row disabled', status: statusFor({ action: 'skipped', enabled: false }), reasons: ['lane_not_ready'] },
    { name: 'empty version', status: statusFor({ version: '' }), reasons: ['lane_not_ready'] },
    { name: 'no claudeUser', status: { enabled: true, claudeUser: null }, reasons: ['lane_not_ready'] },
  ];
  for (const item of cases) {
    const h = harness({ sessions: [session], ps, status: item.status });
    const result = await sweepLiveSessionReloads(h.deps);
    assert.deepEqual(result.queued, [], item.name);
    assert.ok(item.reasons.includes(result.reason), `${item.name}: got ${result.reason}`);
    assert.equal(h.calls.length, 0, `${item.name}: no send`);
    assert.equal(h.logs.length, 1, item.name);
    assert.equal(h.logs[0], `[ctm-plugin-reload] skipped (${result.reason})`, item.name);
  }
});

test('no router (CTM_SUPER_AGENT=0) is no_router, and no other work happens', async () => {
  const h = harness({ sessions: [sessionRow({ id: 'sess-1' })], ps: `${psRow(400, 1, 'claude')}\n`, router: null });
  const result = await sweepLiveSessionReloads(h.deps);
  assert.equal(result.reason, 'no_router');
  assert.deepEqual(result.queued, []);
  assert.equal(fs.existsSync(ledgerFileIn(h.dataDir)), false, 'a refused sweep writes no ledger');
});

test('a throwing psTable is ps_failed, reported once, and never thrown', async () => {
  const h = harness({ sessions: [sessionRow({ id: 'sess-1' })], ps: '' });
  h.deps.psTable = async () => { throw new Error('ps exploded'); };

  const result = await sweepLiveSessionReloads(h.deps);

  assert.equal(result.reason, 'ps_failed');
  assert.deepEqual(result.queued, []);
  assert.equal(h.reports.length, 1, 'reported exactly once');
  assert.match(String(h.reports[0].message), /ps exploded/);
  assert.equal(h.logs[0], '[ctm-plugin-reload] skipped (ps_failed)');
  assert.equal(h.calls.length, 0);
});


test('the ledger is written atomically and prunes sessions no longer listed', async () => {
  const dataDir = tempDataDir();
  fs.mkdirSync(path.join(dataDir, 'ctm-plugin'), { recursive: true });
  fs.writeFileSync(ledgerFileIn(dataDir), `${JSON.stringify({
    'gone-session': { pid: 1, version: '0', queuedAt: 1 },
    'still-here': { pid: 2, version: '0', queuedAt: 1 },
  }, null, 2)}\n`);

  const ps = `${psRow(400, 1, '/Users/x/.local/bin/claude --plugin-dir /tmp/tree')}\n`;
  const h = harness({ sessions: [sessionRow({ id: 'still-here', pid: 400 })], ps, dataDir });

  await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(readLedgerJson(dataDir), {
    'still-here': { pid: 2, version: '0', queuedAt: 1 },
  }, 'the unlisted entry is pruned and the listed one is left as it was');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'ctm-plugin')), ['session-reloads.json'], 'no temp file is left behind');
});

test('a corrupt ledger reads as empty and is reported', async () => {
  const dataDir = tempDataDir();
  fs.mkdirSync(path.join(dataDir, 'ctm-plugin'), { recursive: true });
  fs.writeFileSync(ledgerFileIn(dataDir), '{ this is not json');

  const ps = `${psRow(400, 1, '/Users/x/.local/bin/claude --resume aaa')}\n`;
  const h = harness({ sessions: [sessionRow({ id: 'sess-1', pid: 400 })], ps, dataDir });

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.queued, ['sess-1'], 'the sweep still runs');
  assert.equal(h.reports.length, 1, 'the corrupt ledger is reported');
  const rewritten = readLedgerJson(dataDir);
  assert.deepEqual(Object.keys(rewritten), ['sess-1']);
  assert.equal(rewritten['sess-1'].pid, 400);
  assert.equal(rewritten['sess-1'].version, '1.0.0+abc');
});

test('an unwritable ledger is reported, never thrown', async () => {
  const dataDir = tempDataDir();
  // A directory where the ledger file belongs: the atomic rename onto it cannot succeed.
  fs.mkdirSync(path.join(dataDir, 'ctm-plugin', 'session-reloads.json'), { recursive: true });

  const ps = `${psRow(400, 1, '/Users/x/.local/bin/claude --resume aaa')}\n`;
  const h = harness({ sessions: [sessionRow({ id: 'sess-1', pid: 400 })], ps, dataDir });

  const result = await sweepLiveSessionReloads(h.deps);

  assert.deepEqual(result.queued, ['sess-1'], 'the enqueue still happened');
  assert.ok(h.reports.length >= 1, 'the ledger fault is reported');
});

// --- the meta-test ------------------------------------------------------------------------------

test('meta-test: the router is the only side effect besides the ledger file', async () => {
  const dataDir = tempDataDir();
  const seenKeys = [];
  const session = sessionRow({ id: 'sess-1', pid: 400 });
  const calls = [];
  const deps = {
    listSessions: () => [session],
    isLocalLeadClaude: () => true,
    pidOf: sessionPid,
    psTable: async () => `${psRow(400, 1, '/Users/x/.local/bin/claude --resume aaa')}\n`,
    pluginStatus: () => statusFor(),
    router: { enqueue: async (args) => { calls.push(args); return 1; } },
    dataDir,
    log: () => {},
    report: () => {},
  };
  for (const key of Object.keys(deps)) seenKeys.push(key);

  await sweepLiveSessionReloads(deps);

  // No PTY writer is reachable from the deps at all: the only side effects are router.enqueue and the
  // ledger under the injected dataDir (CTM never writes to the PTY itself).
  for (const forbidden of ['write', 'writeToPty', 'send', 'submit', 'ptyProcess', 'pty', '_sendRemoteTerminalSubmission']) {
    assert.equal(seenKeys.includes(forbidden), false, `deps must expose no ${forbidden}`);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'ctm-plugin')).sort(), ['session-reloads.json']);
  assert.equal(fs.existsSync(path.join(dataDir, 'sessions')), false, 'no other file is written');
});

// --- The real boot wiring ----------------------------------------------------------------

const BOOT_KEYS = [
  '_shadowBootResumed', '_hasBootListenerBound', 'PORT', 'isPrimaryInstance', 'CONFIG_DIR',
  'scheduleClaudeHookPruneAtBoot', 'scheduleManagedSkillsRefreshAtBoot', '_codexInstallDeps',
  'agentBundleGc', 'agentBundleCodexInstall', '_agentAutoUpdate', 'errorSink', '_programEvents',
];
function snapshot(object, keys) {
  return keys.map((key) => ({ key, had: Object.prototype.hasOwnProperty.call(object, key), value: object[key] }));
}
function restore(object, entries) {
  for (const entry of entries) {
    if (entry.had) object[entry.key] = entry.value;
    else delete object[entry.key];
  }
}

/** Stub every boot dependency of _resumeShadowAfterBoot except the managed-skills latch and the sweep. */
function patchBoot({ latch, reports }) {
  const savedS = snapshot(S, BOOT_KEYS);
  const savedRunCtm = snapshot(runCtm, ['_startBootRepairsAfterServing']);
  const savedSweep = snapshot(reload, ['sweepLiveSessionReloads']);
  S._shadowBootResumed = true;
  S._hasBootListenerBound = true;
  S.PORT = 0;
  S.CONFIG_DIR = path.join(tempDataDir(), 'config');
  S.isPrimaryInstance = () => true;
  S.scheduleClaudeHookPruneAtBoot = () => {};
  S.scheduleManagedSkillsRefreshAtBoot = () => latch;
  S._codexInstallDeps = () => ({ isMcpConfigured: () => false });
  S.agentBundleGc = { scheduleCollectGarbage: () => {} };
  S.agentBundleCodexInstall = { scheduleCodexInstallForAllHubsAtBoot: () => {} };
  S._agentAutoUpdate = { start: () => {} };
  S.errorSink = { report: (scope, error) => reports.push({ scope, error }) };
  S._programEvents = { enqueue: async () => 1 };
  runCtm._startBootRepairsAfterServing = () => {};
  return () => {
    restore(S, savedS);
    restore(runCtm, savedRunCtm);
    restore(reload, savedSweep);
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('the sweep runs only after the managed-skills latch resolves', async () => {
  let release;
  const latch = new Promise((resolve) => { release = resolve; });
  const reports = [];
  const restored = patchBoot({ latch, reports });
  const swept = [];
  reload.sweepLiveSessionReloads = async (deps) => { swept.push(deps); return { queued: [], skipped: [] }; };
  try {
    wsOutbound._resumeShadowAfterBoot('test-latch');
    await flush();
    assert.equal(swept.length, 0, 'the sweep must wait for the plugin lane to settle');

    release();
    await flush();
    assert.equal(swept.length, 1, 'exactly one sweep per boot, once the latch resolves');
    // The deps are productionDeps(S): the live session table, the real ps probe and the real router.
    assert.equal(typeof swept[0].listSessions, 'function');
    assert.equal(typeof swept[0].psTable, 'function');
    assert.equal(typeof swept[0].pluginStatus, 'function');
    assert.equal(swept[0].router, S._programEvents);
    assert.equal(swept[0].dataDir, require('../lib/data-dir').getDataDir());
    assert.equal(typeof swept[0].report, 'function');
    assert.deepEqual(reports, [], 'a resolved sweep reports nothing here');
  } finally {
    restored();
  }
});

test('a rejected sweep is reported and never thrown at boot', async () => {
  const reports = [];
  const restored = patchBoot({ latch: Promise.resolve(), reports });
  reload.sweepLiveSessionReloads = async () => { throw new Error('sweep exploded'); };
  try {
    assert.doesNotThrow(() => wsOutbound._resumeShadowAfterBoot('test-reject'));
    await flush();
    await flush();
    assert.equal(reports.length, 1, 'the rejection reaches the error sink');
    assert.equal(reports[0].scope, 'ctm-plugin-session-reload');
    assert.match(String(reports[0].error.message), /sweep exploded/);
  } finally {
    restored();
  }
});

// Review fix: `S` exposes neither `listSessions` nor `_runtimeAdapterForSession`, so productionDeps must
// read the session table from server-state.js and take the adapter function from its caller -- an `S`
// lookup made every production sweep see zero sessions while every injected-deps test stayed green.
test('productionDeps reads sessions from server-state and the adapter from its caller, not from S', async () => {
  const { productionDeps } = require('../lib/ctm-plugin-session-reload');
  const state = require('../server-state');
  const row = { id: 'pd-lead', ptyProcess: { pid: 4242 }, status: 'running', _adapter: 'claude' };
  state.sessions.set(row.id, row);
  try {
    const deps = productionDeps({}, { runtimeAdapterFor: FAKE_S });
    assert.ok(deps.listSessions().some((s) => s.id === 'pd-lead'), 'listSessions must come from server-state');
    assert.equal(deps.isLocalLeadClaude(row), true, 'the caller-supplied adapter decides claude-ness');
    assert.equal(productionDeps({}).isLocalLeadClaude(row), false, 'no adapter function means not claude');
  } finally {
    state.sessions.delete(row.id);
  }
});

// Review fix: the drain coalesces every pending program.relay for one target into one
// submit. A `/reload-plugins` joined to another relay's text would reach the CLI as one pasted prompt,
// so a slash-command relay must be its own submit -- through the REAL router and store.
test('a slash-command relay is delivered alone, never joined to another relay', async () => {
  const Database = require('better-sqlite3');
  const { createProgramStore } = require('../lib/storage/program-store');
  const { createEventRouter } = require('../lib/program/events');
  const { createPoolWiring } = require('../lib/program/events-wiring');
  const db = new Database(':memory:');
  try {
    const store = createProgramStore({ getCoreDb: () => db });
    store.ensureOnce(db);
    const submits = [];
    const pool = createPoolWiring({
      db: () => db,
      poolEnabled: () => false,
      isLocalAlive: () => true,
      isLocalIdle: () => true,
      localSubmit: (req) => { submits.push(req.text); return { ok: true }; },
      sendToMachine: async () => ({ ok: false }),
      selfInstanceId: () => 'inst-self',
    });
    const at = Date.parse('2026-11-12T00:00:00.000Z');
    const router = createEventRouter({ store: (op, args) => store.mutate(op, args), db: () => db, ...pool, now: () => at });
    const add = (programId, text) => store.mutate('programEventEnqueue', {
      programId, targetCtmSessionId: 'sess-lead', kind: 'program.relay',
      payloadJson: JSON.stringify({ text }), nextRetryAtMs: at, createdAtMs: at,
    });
    add('prg-1', 'lane note one');
    add('ctm-plugin', '/reload-plugins');
    add('prg-1', 'lane note two');
    await router.drainOnce({});
    assert.deepEqual(submits, ['/reload-plugins', 'lane note one\n\nlane note two']);
  } finally {
    db.close();
  }
});
