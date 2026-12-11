'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const binding = require('../lib/session-workspace-binding');
const {
  resolveSessionWorkspaceBinding,
  sessionForWorkspaceBinding,
} = binding;
const db = require('../db');
const { cloneDb } = require('../tests/helpers/temp-db');
const WebSocket = require('ws');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

function brokerReservedPorts(raw = process.env.CTM_TEST_RESERVED_PORTS || '') {
  const value = String(raw || '').trim();
  if (!value) return [];

  const entries = value.split(',').map((entry) => entry.trim());
  const invalidAuthority = () => new Error('CTM_TEST_RESERVED_PORTS has invalid broker-port authority');
  if (entries.some((entry) => !/^\d+$/.test(entry))) throw invalidAuthority();

  const ports = entries.map(Number);
  if (ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535 || port === 3456 || port === 3457)) {
    throw invalidAuthority();
  }
  return ports;
}

function assertBrokerLeasedPort(port) {
  const leasedPorts = brokerReservedPorts();
  port = Number(port);
  assert.ok(Number.isInteger(port) && leasedPorts.includes(port),
    `expected broker-leased port identity (port ${Number.isInteger(port) ? port : 0}; broker ports ${leasedPorts.join(',')})`);
}

let workspacePortPromise = null;

function getWorkspacePort() {
  if (!workspacePortPromise) {
    assert.ok(brokerReservedPorts().length > 0,
      'expected broker-leased port identity (no valid broker ports)');
    workspacePortPromise = pickPortNumber().then((port) => {
      assertBrokerLeasedPort(port);
      return port;
    });
  }
  return workspacePortPromise;
}

async function startWorkspaceServer(options) {
  // The file's three server lifetimes are sequential; preserve its single broker lease.
  const port = await getWorkspacePort();
  return startServer({ ...options, port });
}

test('broker port authority parser rejects malformed exports with a fixed error', () => {
  assert.deepEqual(brokerReservedPorts(' 42256, 42320 '), [42256, 42320]);
  assert.deepEqual(brokerReservedPorts(''), []);

  const malformedAuthorities = ['42256,bad', '70000', '0', '-1', '2.5', '42256,', '3456', '3457'];
  for (const [index, raw] of malformedAuthorities.entries()) {
    assert.throws(() => brokerReservedPorts(raw),
      (error) => error instanceof Error && error.message === 'CTM_TEST_RESERVED_PORTS has invalid broker-port authority',
      `malformed broker authority case ${index} must use a fixed error`);
  }
});

// --- Native Codex rollout fixture ("Native wire shape") ------------
// Real temporary Git topology: primary `repo` on main, linked `a` on branch-a (one
// tracked dirty file) and a NESTED linked worktree `b` inside `a` on branch-b (two
// tracked dirty files) — the nested-executor shape the live evidence records.
// Counts are tracked-only, so the nested `.worktrees/` directory (untracked in A)
// never changes A's count.
function buildNativeGitFixture(root) {
  const repo = path.join(root, 'repo');
  const a = path.join(root, 'a');
  const b = path.join(a, '.worktrees', 'nested-b');
  const git = (args, cwd = repo) => execFileSync('git', args, { cwd, env: sanitizedGitEnv(), stdio: 'pipe' });
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'core.hooksPath', path.join(root, 'empty-hooks')]);
  fs.writeFileSync(path.join(repo, 'first.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'second.txt'), 'base\n');
  git(['add', 'first.txt', 'second.txt']);
  git(['commit', '-qm', 'fixture']);
  git(['worktree', 'add', '-qb', 'branch-a', a]);
  git(['worktree', 'add', '-qb', 'branch-b', b]);
  fs.writeFileSync(path.join(a, 'first.txt'), 'changed a\n');
  fs.writeFileSync(path.join(b, 'first.txt'), 'changed b\n');
  fs.writeFileSync(path.join(b, 'second.txt'), 'changed b\n');
  // The native executor cwd is a nested directory inside the checkout, never the root.
  for (const dir of [a, b]) fs.mkdirSync(path.join(dir, 'ctm'));
  return { repo, a, b };
}

// The fixture runner's basename contains "codex" so production classifies the session as
// Codex. It ignores resume arguments entirely: production resolves the provider thread from
// argv (a real resume launch shape) while this script only publishes the canonical rollout
// the provider would own. It never truncates an existing rollout, so a relaunched runner
// preserves the same transcript/thread across restarts.
function nativeRunnerSource({ threadId, rolloutDir, rolloutPath, cwd }) {
  return `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const threadId = ${JSON.stringify(threadId)};
const rolloutDir = ${JSON.stringify(rolloutDir)};
const rolloutPath = ${JSON.stringify(rolloutPath)};
const startedAt = ${JSON.stringify(new Date().toISOString())};
fs.mkdirSync(rolloutDir, { recursive: true, mode: 0o700 });
if (!fs.existsSync(rolloutPath)) {
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({ type: 'session_meta', timestamp: startedAt, payload: { id: threadId, cwd: ${JSON.stringify(cwd)}, timestamp: startedAt, model: 'gpt-5.5', originator: 'codex-tui' } }),
    JSON.stringify({ type: 'event_msg', timestamp: startedAt, payload: { type: 'user_message', message: 'native rollout fixture prompt', turn_id: 'turn-fixture' } }),
  ].join('\\n') + '\\n', 'utf8');
}
process.stdout.write('NATIVE_READY\\r\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', () => {});
setInterval(() => {}, 60000);
`;
}

// One native completed-item record, exactly the observed wire shape. `command`/output are
// never evidence: a command string that names another checkout must not move the selection.
function nativeCompletionRecord({
  threadId,
  worktreePath,
  subdir = 'ctm',
  itemId,
  status = 'completed',
  exitCode = 0,
  source = 'unified_exec_startup',
  cwdUri,
  command,
}) {
  const completedAtMs = Date.now();
  return {
    type: 'event_msg',
    timestamp: new Date(completedAtMs).toISOString(),
    payload: {
      type: 'item_completed',
      thread_id: threadId,
      turn_id: `turn-${itemId}`,
      started_at_ms: completedAtMs - 1000,
      completed_at_ms: completedAtMs,
      item: {
        type: 'CommandExecution',
        id: itemId,
        cwd: cwdUri || pathToFileURL(path.join(worktreePath, subdir)).href,
        ...(command ? { command, parsed_cmd: [] } : {}),
        source,
        status,
        exit_code: exitCode,
      },
    },
  };
}

// Append one complete record, reporting the byte span the provider assigned to it. `sourceSeq`
// is that byte position — never an arrival/render sequence.
function appendNativeLine(filePath, value, { terminate = true } = {}) {
  const byteStart = fs.statSync(filePath).size;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const line = terminate ? `${text}\n` : text;
  fs.appendFileSync(filePath, line, 'utf8');
  return { byteStart, byteEnd: byteStart + Buffer.byteLength(line, 'utf8') };
}

// Deterministic append/wait: the production stream diagnostic drains the linked canonical
// rollout and reports its byte cursor, so a test never has to sleep to know the record was
// consumed.
async function nativeStreamProgress(url, sessionId) {
  const response = await testFetch(`${url}/api/diagnostics/test/session-stream-progress?sessionId=${encodeURIComponent(sessionId)}`);
  assert.equal(response.status, 200, 'production session-stream progress diagnostic is required for native ingress proof');
  return (await response.json())?.progress || null;
}

async function appendNativeAndDrain(url, sessionId, rolloutPath, record, options) {
  const span = appendNativeLine(rolloutPath, record, options);
  const size = fs.statSync(rolloutPath).size;
  await waitFor(async () => Number((await nativeStreamProgress(url, sessionId))?.cursor || 0) >= size, {
    label: `native record drained to ${size} bytes`,
  });
  return span;
}

// Production must link the canonical rollout this session owns before any record is written.
function waitForNativeLink(url, sessionId, rolloutPath) {
  const expected = path.basename(rolloutPath);
  return waitFor(async () => (await nativeStreamProgress(url, sessionId))?.file === expected, {
    label: 'production linked the canonical native rollout to the CTM session',
  });
}

// Read-only durable owner state (never db.initDb): the same table the production runtime and
// the browser acceptance check read.
function readDurableWorkspaceState(dataDir, sessionId) {
  const dbPath = require('../lib/domain-db-paths')
    .resolveTableDbPath('session_workspace_activity', path.join(dataDir, 'task-manager.db'));
  const handle = new (require('better-sqlite3'))(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = handle.prepare('SELECT session_epoch, state_json FROM session_workspace_activity WHERE session_id = ?').get(sessionId);
    return row ? { sessionEpoch: Number(row.session_epoch), state: JSON.parse(row.state_json) } : null;
  } finally {
    handle.close();
  }
}

async function waitForDurableWorkspaceState(dataDir, sessionId, predicate, label) {
  let last = null;
  await waitFor(() => {
    try { last = readDurableWorkspaceState(dataDir, sessionId); } catch { last = null; }
    return !!last && predicate(last);
  }, { label });
  return last;
}

function nativeRequestList(ws) { ws.send(JSON.stringify({ type: 'list' })); }

async function observeNativeWorkspace(fixture, dir, branch, dirty, label) {
  const expectedPath = fs.realpathSync(dir);
  // Wait for REAL native activity, never for the configured launch fallback. A `configured`
  // selection already carries the launch checkout (path/branch/counts/fresh snapshot from the
  // boot-time refresh), so a path-only predicate would pass before the async native owner
  // commit and then fail on the evidence assertions. Require the native evidence fields and a
  // matching fresh snapshot belonging to the accepted executor workspace.
  await waitFor(() => {
    nativeRequestList(fixture.ws);
    const tracking = fixture.latestRow()?.workspaceTracking;
    const selection = tracking?.selection;
    const git = tracking?.git;
    return selection?.path === expectedPath
      && selection.evidence === 'executor-cwd'
      && selection.phase === 'execution-completed'
      && selection.ordering === 'completion-observed'
      && git?.freshness === 'fresh'
      && git?.checkoutProvenance === 'current-snapshot'
      && git?.checkout?.branch === branch
      && git?.tracked?.dirtyPaths === dirty;
  }, { label: `${label} (native executor-cwd activity with a matching fresh snapshot)` });
  const row = fixture.latestRow();
  assert.equal(row.workspaceTracking.selection.evidence, 'executor-cwd');
  assert.equal(row.workspaceTracking.selection.ordering, 'completion-observed');
  assert.equal(row.workspaceTracking.selection.phase, 'execution-completed');
  assert.equal(row.workspaceTracking.git.checkoutProvenance, 'current-snapshot');
  assert.equal(row.workspaceTracking.selection.path, expectedPath);
  assert.equal(row.workspaceBinding.worktreePath, expectedPath);
  assert.equal(row.workspaceBinding.branch, branch);
  assert.equal(row.worktreeStatus.branch, branch);
  assert.equal(row.worktreeStatus.trackedDirtyFiles, dirty);
  assert.equal(row.cwd, fixture.launchCwd, 'launch cwd stays the configured checkout');
  assert.equal(row.worktree_path, fixture.launchWorktreePath, 'launch worktree stays the configured checkout');
  assert.equal(row.meta?.workspaceTracking, undefined, 'wire projection has no extra meta nesting');
  return row;
}

// Boot the real server with an isolated HOME whose canonical Codex sessions root exists before
// boot (so the production rollout watcher attaches to the day directory) and a real Codex-style
// resume launch whose argv names the fixture thread.
async function bootNativeFixture(root) {
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const runnerDir = path.join(root, 'bin');
  const { a, b } = buildNativeGitFixture(root);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(runnerDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const startedAt = new Date();
  const dateParts = startedAt.toISOString().slice(0, 10).split('-');
  const sessionsDir = path.join(home, '.codex', 'sessions');
  const rolloutDir = path.join(sessionsDir, dateParts[0], dateParts[1], dateParts[2]);
  fs.mkdirSync(rolloutDir, { recursive: true, mode: 0o700 });
  const threadId = randomUUID();
  const rolloutStamp = startedAt.toISOString().replace(/\..*$/, '').replace(/:/g, '-');
  const rolloutPath = path.join(rolloutDir, `rollout-${rolloutStamp}-${threadId}.jsonl`);
  const runner = path.join(runnerDir, 'codex-native-runner');
  fs.writeFileSync(runner, nativeRunnerSource({ threadId, rolloutDir, rolloutPath, cwd: a }), 'utf8');
  fs.chmodSync(runner, 0o755);
  let server;
  const frames = [];
  let latest = null;
  const id = randomUUID();
  let ws = null;
  try {
    server = await startWorkspaceServer({
      dataDir,
      env: (port) => ({
        HOME: home,
        CODEX_HOME: path.join(home, '.codex'),
        CTM_CODEX_SESSIONS_DIR: sessionsDir,
        CTM_TEST_DIAGNOSTICS: '1',
        DEV_CTM_PORT: String(port),
      }),
    });
    assertBrokerLeasedPort(server.port);
    ws = new WebSocket(server.url.replace('http://', 'ws://'));
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      if (frame.type === 'sessions') latest = frame.sessions?.find((row) => row.id === id);
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await waitFor(() => frames.find((frame) => frame.type === 'hello'), { label: 'native fixture hello' });
    const hello = frames.find((frame) => frame.type === 'hello');
    ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: hello.terminalProtocol,
      assetEpoch: hello.appVersion?.assetEpoch || '', surface: 'workspace-tracking-native-fixture' }));
    ws.send(JSON.stringify({ type: 'create', id, cmd: runner, args: ['resume', threadId], cwd: a, cols: 80, rows: 24 }));
    await waitFor(() => frames.find((frame) => frame.type === 'created' && frame.id === id), { label: 'native fixture session' });
    nativeRequestList(ws);
    await waitFor(() => latest, { label: 'native fixture row' });
    const fixture = {
      server, ws, frames, id, threadId, rolloutPath, rolloutDir, a, b, dataDir, home,
      launchCwd: latest.cwd, launchWorktreePath: latest.worktree_path,
      latestRow: () => latest,
    };
    await waitFor(() => fs.existsSync(rolloutPath), { label: 'canonical rollout written by the fixture runner' });
    await waitForNativeLink(server.url, id, rolloutPath);
    return fixture;
  } catch (error) {
    if (server) error.message += `\nfixture server: ${server.getLog().slice(-2500)}`;
    try { ws?.close(); } catch { /* expected: the socket may already be closed */ }
    if (server) {
      try { await server.stop(); } catch { /* expected: stop is idempotent */ }
    }
    throw error;
  }
}

async function stopNativeFixture(fixture) {
  if (!fixture) return;
  try { fixture.ws.close(); } catch { /* expected: the socket may already be closed */ }
  try { await fixture.server.stop(); } catch { /* expected: stop is idempotent */ }
}

async function nativeFailureDiagnostics(fixture) {
  if (!fixture) return { row: null, diagnostics: null, log: 'not started' };
  let diagnostics = null;
  try {
    const response = await testFetch(`${fixture.server.url}/api/diagnostics/session-diagnostics?session=${fixture.id}`);
    diagnostics = await response.json();
  } catch { /* expected: the fixture server may already be gone */ }
  return { row: fixture.latestRow()?.workspaceTracking || null, diagnostics, log: fixture.server.getLog().slice(-2500) };
}

test('trusts the live main checkout over a stale recorded branch (no nag)', () => {
  // cwd verifies as the main worktree on `main`; the recorded session.branch is stale.
  // Silently track the live truth (main → no chip), never warn.
  const binding = resolveSessionWorkspaceBinding({
    id: 's1',
    cwd: '/repo',
    branch: 'phone-remote-access',
    worktree_path: null,
  }, {
    worktrees: [{ path: '/repo', branch: 'main', isMain: true, state: 'primary' }],
  });

  assert.equal(binding.status, 'bound');
  assert.equal(binding.branch, 'main');
  assert.equal(binding.displayBranch, '');
  assert.equal(binding.hidesRuntimeBranch, false);
  assert.equal(binding.mismatchReason, '');
});

test('real hook ingress publishes A to B to A with matching worktree counts and preserved launch cwd', async () => {
  const root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'cwt-'));
  const repo = path.join(root, 'repo'); const a = path.join(root, 'a'); const b = path.join(root, 'b');
  fs.mkdirSync(repo);
  const git = args => execFileSync('git', args, { cwd: repo, env: sanitizedGitEnv(), stdio: 'pipe' });
  let server; let ws; let latest;
  try {
    git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'Test User']);
    git(['config', 'user.email', 'test@example.com']); git(['config', 'core.hooksPath', path.join(root, 'empty-hooks')]);
    fs.writeFileSync(path.join(repo, 'first.txt'), 'base\n'); fs.writeFileSync(path.join(repo, 'second.txt'), 'base\n');
    git(['add', 'first.txt', 'second.txt']); git(['commit', '-qm', 'fixture']);
    git(['worktree', 'add', '-qb', 'branch-a', a]); git(['worktree', 'add', '-qb', 'branch-b', b]);
    fs.writeFileSync(path.join(a, 'first.txt'), 'changed a\n');
    fs.writeFileSync(path.join(b, 'first.txt'), 'changed b\n'); fs.writeFileSync(path.join(b, 'second.txt'), 'changed b\n');
    const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir);
    server = await startWorkspaceServer({ dataDir });
    assertBrokerLeasedPort(server.port);
    ws = new WebSocket(server.url.replace('http://', 'ws://'));
    const frames = [];
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw)); frames.push(frame);
      if (frame.type === 'sessions') latest = frame.sessions?.find(row => row.id === id);
    });
    const id = randomUUID();
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await waitFor(() => frames.find(frame => frame.type === 'hello'), { label: 'tracking fixture hello' });
    const hello = frames.find(frame => frame.type === 'hello');
    ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: hello.terminalProtocol,
      assetEpoch: hello.appVersion?.assetEpoch || '', surface: 'workspace-tracking-fixture' }));
    ws.send(JSON.stringify({ type: 'create', id, cmd: process.execPath, args: ['-e', 'process.stdin.resume()'], cwd: a, cols: 80, rows: 24 }));
    await waitFor(() => frames.find(frame => frame.type === 'created' && frame.id === id), { label: 'tracking fixture session' });
    ws.send(JSON.stringify({ type: 'list' }));
    await waitFor(() => latest, { label: 'tracking fixture row' });
    const launchCwd = latest.cwd;
    const launchWorktreePath = latest.runtime_worktree_path;
    async function postAndObserve(dir, toolId, branch, dirty) {
      const response = await testFetch(server.url + '/hook/claude/PostToolUse', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ctm_id: id, session_id: id, tool_use_id: toolId, tool_name: 'Read',
          cwd: a, tool_input: { file_path: path.join(dir, 'first.txt') } }),
      });
      assert.equal(response.status, 200);
      await waitFor(() => {
        // A bare WS test client has no visible-viewer claim; request the list
        // explicitly, as the real client does when recovering in background.
        ws.send(JSON.stringify({ type: 'list' }));
        return latest?.workspaceTracking?.selection?.path === fs.realpathSync(dir)
          && latest.workspaceTracking.git?.freshness === 'fresh';
      }, { label: 'latest workspace ' + branch });
      assert.equal(latest.workspaceTracking.git.checkout.branch, branch);
      assert.equal(latest.workspaceTracking.git.tracked.dirtyPaths, dirty);
      assert.equal(latest.worktreeStatus.trackedDirtyFiles, dirty);
      assert.equal(latest.workspaceBinding.worktreePath, fs.realpathSync(dir));
      assert.equal(latest.cwd, launchCwd);
      assert.equal(latest.worktree_path, launchWorktreePath);
      assert.equal(latest.meta?.workspaceTracking, undefined, 'wire projection has no extra meta nesting');
    }
    await postAndObserve(a, 'read-a', 'branch-a', 1);
    await postAndObserve(b, 'read-b', 'branch-b', 2);
    await postAndObserve(a, 'read-a-again', 'branch-a', 1);
    assert.deepEqual(latest.workspaceTracking.history.slice(0, 2).map(entry => entry.path), [fs.realpathSync(a), fs.realpathSync(b)]);
  } catch (error) {
    const diagnostics = server ? await (await testFetch(server.url + '/api/diagnostics/session-diagnostics?event=workspace-tracking-unavailable')).json() : null;
    error.message += '\nlast workspace row: ' + JSON.stringify(latest?.workspaceTracking)
      + '\ntracking diagnostics: ' + JSON.stringify(diagnostics)
      + '\nfixture server: ' + (server?.getLog().slice(-2500) || 'not started');
    throw error;
  } finally {
    if (ws) ws.close();
    if (server) await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native Codex completions select A to B to A with real counts, and refused records move nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-binding-'));
  let fixture = null;
  try {
    fixture = await bootNativeFixture(root);
    const { a, b } = fixture;

    // The A completion's cwd is the checkout. Its command text names B; commands are never
    // branch evidence, so the selection must follow cwd alone.
    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId,
      worktreePath: a,
      itemId: `exec-${randomUUID()}`,
      command: ['/bin/zsh', '-c', `cd ${b} && pwd`],
    }));
    await observeNativeWorkspace(fixture, a, 'branch-a', 1, 'native executor A selected');
    const afterA = await waitForDurableWorkspaceState(fixture.dataDir, fixture.id,
      (row) => row.state.selection?.path === fs.realpathSync(a)
        && row.state.selection?.evidence === 'executor-cwd', 'durable native selection A');
    assert.equal(afterA.state.schemaVersion, 2);
    assert.ok(afterA.state.selection.workspaceIncarnation.startsWith('v2:'),
      'durable workspace identity is the reboot-stable v2 incarnation');

    // Refused records: a remote scheme, a non-local file host, a record from an UNMAPPED
    // thread (it can never be claimed as this tab), a declined item and an interaction-only
    // source. Each is fully consumed by the stream (cursor reaches EOF) and must move nothing.
    const refusals = [
      ['remote scheme', nativeCompletionRecord({ threadId: fixture.threadId, worktreePath: b, itemId: `exec-${randomUUID()}`, cwdUri: 'https://example.com/repo' })],
      ['non-local host', nativeCompletionRecord({ threadId: fixture.threadId, worktreePath: b, itemId: `exec-${randomUUID()}`, cwdUri: 'file://remote-host/tmp/repo' })],
      ['unmapped thread', nativeCompletionRecord({ threadId: randomUUID(), worktreePath: b, itemId: `exec-${randomUUID()}` })],
      ['declined item', nativeCompletionRecord({ threadId: fixture.threadId, worktreePath: b, itemId: `exec-${randomUUID()}`, status: 'declined' })],
      ['interaction-only source', nativeCompletionRecord({ threadId: fixture.threadId, worktreePath: b, itemId: `exec-${randomUUID()}`, source: 'unified_exec_interaction' })],
    ];
    for (const [, record] of refusals) {
      await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, record);
    }
    nativeRequestList(fixture.ws);
    await waitFor(() => {
      const selection = fixture.latestRow()?.workspaceTracking?.selection;
      return selection?.path === fs.realpathSync(a) && selection.evidence === 'executor-cwd'
        && selection.phase === 'execution-completed';
    }, {
      label: 'refused native records cannot move the native A selection',
    });

    const bSpan = await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: b, itemId: `exec-${randomUUID()}`,
    }));
    await observeNativeWorkspace(fixture, b, 'branch-b', 2, 'native executor B selected');
    const afterB = await waitForDurableWorkspaceState(fixture.dataDir, fixture.id,
      (row) => row.state.selection?.path === fs.realpathSync(b)
        && row.state.selection?.evidence === 'executor-cwd', 'durable native selection B');
    // Refused records produce no activity at all: one accepted completion advances the durable
    // sequence by exactly one.
    assert.equal(afterB.state.nextActivitySeq, afterA.state.nextActivitySeq + 1,
      'refused native records consume no durable activity sequence');
    assert.ok(Object.values(afterB.state.sourceCursors).some((cursor) => cursor.seq === bSpan.byteStart),
      'durable source cursor is the accepted native byte position, not a render sequence');

    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: a, itemId: `exec-${randomUUID()}`,
    }));
    await observeNativeWorkspace(fixture, a, 'branch-a', 1, 'native executor back to A');
    assert.deepEqual(fixture.latestRow().workspaceTracking.history.slice(0, 2).map((entry) => entry.path),
      [fs.realpathSync(a), fs.realpathSync(b)]);
  } catch (error) {
    const diagnostics = await nativeFailureDiagnostics(fixture);
    error.message += `\nlast workspace row: ${JSON.stringify(diagnostics.row)}`
      + `\ntracking diagnostics: ${JSON.stringify(diagnostics.diagnostics)}`
      + `\nfixture server: ${diagnostics.log}`;
    throw error;
  } finally {
    await stopNativeFixture(fixture);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('atomic native rollout replacement and partial-LF delivery stay fenced to the owner-bound generation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-native-replace-'));
  let fixture = null;
  try {
    fixture = await bootNativeFixture(root);
    const { a, b } = fixture;
    const execA = `exec-${randomUUID()}`;

    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: a, itemId: execA,
    }));
    await observeNativeWorkspace(fixture, a, 'branch-a', 1, 'native executor A selected');

    // Partial LF delivery. JsonlTailer's cursor is the PHYSICAL read position: it advances over
    // partial bytes, and only ACTIVITY records wait for the terminating LF. The GET diagnostic
    // endpoint cannot report active:false: it fires requestDiagnosticRead (unawaited) and then
    // returns getReadProgress, so every GET starts a new read synchronously (_beginReadProgress
    // sets active:true) before its snapshot. Synchronize instead on the completed PHYSICAL
    // byte-read signal — more cumulative chunksProcessed than before, and a cursor that has
    // reached the WHOLE observed file including the partial bytes (not completedAt milliseconds,
    // which can be equal within one tick). Then assert no native activity was produced.
    const seqBeforePartial = (await waitForDurableWorkspaceState(fixture.dataDir, fixture.id,
      (row) => row.state.selection?.path === fs.realpathSync(a)
        && row.state.selection?.evidence === 'executor-cwd',
      'durable native selection A before the partial line')).state.nextActivitySeq;
    const readBeforePartial = await nativeStreamProgress(fixture.server.url, fixture.id);
    const chunksBeforePartial = Number(readBeforePartial?.chunksProcessed || 0);
    appendNativeLine(fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: b, itemId: `exec-${randomUUID()}`,
    }), { terminate: false });
    const partialSize = fs.statSync(fixture.rolloutPath).size;
    await waitFor(async () => {
      const progress = await nativeStreamProgress(fixture.server.url, fixture.id);
      return Number(progress?.chunksProcessed || 0) > chunksBeforePartial
        && Number(progress?.cursor) === partialSize;
    }, { label: 'a completed physical byte-read over the incomplete native line' });
    const partialProgress = await nativeStreamProgress(fixture.server.url, fixture.id);
    assert.equal(Number(partialProgress.cursor), partialSize,
      'the physical native cursor covers the whole observed file, partial bytes included');
    nativeRequestList(fixture.ws);
    await waitFor(() => {
      const selection = fixture.latestRow()?.workspaceTracking?.selection;
      return selection?.path === fs.realpathSync(a) && selection.evidence === 'executor-cwd'
        && selection.phase === 'execution-completed';
    }, {
      label: 'an unterminated native record cannot move the native A selection',
    });
    // The terminating LF completes exactly ONE activity for this record: the partial delivery
    // produced none.
    fs.appendFileSync(fixture.rolloutPath, '\n', 'utf8');
    const completedSize = fs.statSync(fixture.rolloutPath).size;
    await waitFor(async () => Number((await nativeStreamProgress(fixture.server.url, fixture.id))?.cursor || 0) >= completedSize, {
      label: 'the terminating LF completes the native record',
    });
    await observeNativeWorkspace(fixture, b, 'branch-b', 2, 'the completed native record selected B');
    const afterPartial = await waitForDurableWorkspaceState(fixture.dataDir, fixture.id,
      (row) => row.state.selection?.path === fs.realpathSync(b)
        && row.state.selection?.evidence === 'executor-cwd', 'durable native selection B after the completed record');
    assert.equal(afterPartial.state.nextActivitySeq, seqBeforePartial + 1,
      'one completed native record produces exactly one durable activity, never one per partial read');

    // Atomic replacement of the canonical path: identical bytes, a NEW inode. The owner-bound
    // generation must accept the replacement's next valid completion.
    const beforeReplace = fs.statSync(fixture.rolloutPath).ino;
    const replacement = `${fixture.rolloutPath}.replace`;
    fs.writeFileSync(replacement, fs.readFileSync(fixture.rolloutPath, 'utf8'), 'utf8');
    fs.renameSync(replacement, fixture.rolloutPath);
    assert.notEqual(fs.statSync(fixture.rolloutPath).ino, beforeReplace,
      'the canonical rollout file was replaced by a new inode at the same path');
    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: a, itemId: `exec-${randomUUID()}`,
    }));
    await observeNativeWorkspace(fixture, a, 'branch-a', 1, 'the replacement inode accepts its next completion');
    const bExec = `exec-${randomUUID()}`;
    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: b, itemId: bExec,
    }));
    await observeNativeWorkspace(fixture, b, 'branch-b', 2, 'native executor B selected after replacement');

    const beforeReplay = await waitForDurableWorkspaceState(fixture.dataDir, fixture.id,
      (row) => row.state.selection?.path === fs.realpathSync(b)
        && row.state.selection?.evidence === 'executor-cwd', 'durable native selection before replay');
    // A replayed completion already accepted from the retired file generation is consumed by the
    // stream (its cursor reaches EOF) but must not move the selection or advance the durable
    // activity sequence; a genuinely new A completion must still replace B.
    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: a, itemId: bExec,
    }));
    await appendNativeAndDrain(fixture.server.url, fixture.id, fixture.rolloutPath, nativeCompletionRecord({
      threadId: fixture.threadId, worktreePath: a, itemId: `exec-${randomUUID()}`,
    }));
    await observeNativeWorkspace(fixture, a, 'branch-a', 1, 'a new A completion still replaces B');
    const afterReplay = await waitForDurableWorkspaceState(fixture.dataDir, fixture.id,
      (row) => row.state.selection?.path === fs.realpathSync(a)
        && row.state.selection?.evidence === 'executor-cwd', 'durable native selection after replay');
    assert.equal(afterReplay.state.nextActivitySeq, beforeReplay.state.nextActivitySeq + 1,
      'a replayed native completion is fenced and consumes no durable activity sequence');
  } catch (error) {
    const diagnostics = await nativeFailureDiagnostics(fixture);
    error.message += `\nlast workspace row: ${JSON.stringify(diagnostics.row)}`
      + `\ntracking diagnostics: ${JSON.stringify(diagnostics.diagnostics)}`
      + `\nfixture server: ${diagnostics.log}`;
    throw error;
  } finally {
    await stopNativeFixture(fixture);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uses linked session worktree identity over root runtime cwd', () => {
  const binding = resolveSessionWorkspaceBinding({
    id: 'memda-coding',
    cwd: '/repo',
    branch: 'main',
    worktree_path: null,
  }, {
    identity: {
      ctm: { id: 'memda-coding', project_path: '/repo/.claude/worktrees/memda-coding', cwd: '/repo/.claude/worktrees/memda-coding' },
      agents: [
        { project_path: '/repo', git_branch: 'main' },
        { project_path: '/repo/.claude/worktrees/memda-coding', git_branch: 'memda-coding' },
      ],
    },
    worktrees: [
      { path: '/repo', branch: 'main', isMain: true, state: 'primary' },
      { path: '/repo/.claude/worktrees/memda-coding', branch: 'memda-coding', isMain: false, state: 'clean' },
    ],
  });

  assert.equal(binding.status, 'bound');
  assert.equal(binding.branch, 'memda-coding');
  assert.equal(binding.displayBranch, 'memda-coding');
  assert.equal(binding.worktreePath, '/repo/.claude/worktrees/memda-coding');
  assert.equal(binding.source, 'ctm.project_path');

  const boundSession = sessionForWorkspaceBinding({ cwd: '/repo', branch: 'main' }, binding);
  assert.equal(boundSession.cwd, '/repo/.claude/worktrees/memda-coding');
  assert.equal(boundSession.worktree_path, '/repo/.claude/worktrees/memda-coding');
  assert.equal(boundSession.branch, 'memda-coding');
});

test('confirmed runtime cwd overrides stale durable worktree identity', () => {
  const binding = resolveSessionWorkspaceBinding({
    id: 'moved-session',
    cwd: '/repo',
    branch: 'db-lock',
    worktree_path: '/repo/.claude/worktrees/db-lock',
    _runtimeWorkContext: {
      cwd: '/repo/.claude/worktrees/recovery',
      source: 'update-session-cwd',
      confidence: 'current',
      observedAt: 1770000000000,
    },
  }, {
    identity: {
      ctm: { id: 'moved-session', project_path: '/repo/.claude/worktrees/db-lock', cwd: '/repo/.claude/worktrees/db-lock', git_branch: 'db-lock' },
      agents: [
        { project_path: '/repo/.claude/worktrees/db-lock', git_branch: 'db-lock' },
      ],
    },
    worktrees: [
      { path: '/repo', branch: 'main', isMain: true, state: 'primary' },
      { path: '/repo/.claude/worktrees/db-lock', branch: 'db-lock', isMain: false, state: 'clean' },
      { path: '/repo/.claude/worktrees/recovery', branch: 'recovery', isMain: false, state: 'clean' },
    ],
  });

  assert.equal(binding.status, 'bound');
  assert.equal(binding.branch, 'recovery');
  assert.equal(binding.displayBranch, 'recovery');
  assert.equal(binding.worktreePath, '/repo/.claude/worktrees/recovery');
  assert.equal(binding.source, 'runtime.current_cwd');
  assert.equal(binding.confidence, 'verified-current');
  assert.equal(binding.currentRuntime, true);
  assert.equal(binding.runtimeContextSource, 'update-session-cwd');
  assert.equal(binding.runtimeContextObservedAt, 1770000000000);
  // Adapted to the live worktree it moved into — display the live branch, no warning.
  assert.equal(binding.hidesRuntimeBranch, false);
  assert.equal(binding.mismatchReason, '');
});

test('confirmed runtime main cwd overrides stale non-main identity', () => {
  const binding = resolveSessionWorkspaceBinding({
    id: 'main-now',
    cwd: '/repo',
    branch: 'db-lock',
    worktree_path: '/repo/.claude/worktrees/db-lock',
    _runtimeWorkContext: {
      cwd: '/repo',
      branch: 'main',
      source: 'branch-refresh',
      confidence: 'verified',
      observedAt: 1770000001000,
    },
  }, {
    identity: {
      ctm: { id: 'main-now', project_path: '/repo/.claude/worktrees/db-lock', cwd: '/repo/.claude/worktrees/db-lock', git_branch: 'db-lock' },
      agents: [
        { project_path: '/repo/.claude/worktrees/db-lock', git_branch: 'db-lock' },
      ],
    },
    worktrees: [
      { path: '/repo', branch: 'main', isMain: true, state: 'primary' },
      { path: '/repo/.claude/worktrees/db-lock', branch: 'db-lock', isMain: false, state: 'clean' },
    ],
  });

  assert.equal(binding.status, 'bound');
  assert.equal(binding.branch, 'main');
  assert.equal(binding.displayBranch, '');
  assert.equal(binding.worktreePath, '/repo');
  assert.equal(binding.source, 'runtime.current_cwd');
  assert.equal(binding.confidence, 'verified-current');
  assert.equal(binding.currentRuntime, true);
  assert.equal(binding.runtimeContextSource, 'branch-refresh');
  assert.equal(binding.hidesRuntimeBranch, false);
  assert.equal(binding.mismatchReason, '');
});

test('reflects the live runtime branch when durable metadata points at multiple worktrees', () => {
  // Can't uniquely bind a directory, but we still reflect the session's recorded branch
  // (here 'main' → no chip) instead of nagging with "branch?".
  const binding = resolveSessionWorkspaceBinding({
    id: 'ambiguous',
    cwd: '/repo',
    branch: 'main',
  }, {
    identity: {
      ctm: { id: 'ambiguous', project_path: '/repo/.claude/worktrees/feature-a', cwd: '/repo/.claude/worktrees/feature-a' },
      agents: [
        { project_path: '/repo/.claude/worktrees/feature-b', git_branch: 'feature-b' },
      ],
    },
    worktrees: [
      { path: '/repo/.claude/worktrees/feature-a', branch: 'feature-a', isMain: false },
      { path: '/repo/.claude/worktrees/feature-b', branch: 'feature-b', isMain: false },
    ],
  });

  assert.equal(binding.status, 'reflected');
  assert.equal(binding.displayBranch, '');
  assert.equal(binding.hidesRuntimeBranch, false);
  assert.equal(binding.mismatchReason, 'multiple_verified_worktree_candidates');
});

test('reflects a bare branch with no registered worktree (just show it, mutate nothing)', () => {
  // Agent switched to a brand-new branch in a dir CTM cannot map to a worktree.
  const binding = resolveSessionWorkspaceBinding({
    id: 'bare',
    cwd: '/somewhere/else',
    branch: 'experiment',
    worktree_path: null,
  }, {
    worktrees: [{ path: '/repo', branch: 'main', isMain: true, state: 'primary' }],
  });

  assert.equal(binding.status, 'reflected');
  assert.equal(binding.branch, 'experiment');
  assert.equal(binding.displayBranch, 'experiment');
  assert.equal(binding.hidesRuntimeBranch, false);
  assert.equal(binding.mismatchReason, '');
});

test('shows the feature branch when the primary checkout itself is on it', () => {
  // git worktree list reports the primary worktree's live HEAD as a feature branch.
  const binding = resolveSessionWorkspaceBinding({
    id: 'primary-feature',
    cwd: '/repo',
    branch: 'main',
    worktree_path: null,
  }, {
    worktrees: [{ path: '/repo', branch: 'hotfix', isMain: true, state: 'primary' }],
  });

  assert.equal(binding.branch, 'hotfix');
  assert.equal(binding.displayBranch, 'hotfix');
  assert.equal(binding.hidesRuntimeBranch, false);
});

test('memoizes realpath so a session-list broadcast does not re-lstat every worktree path', () => {
  // Regression for the typing-freeze CPU profile: `lstat` was the #1 non-idle main-thread
  // frame, ~95% attributed to safeRealpath. findWorktreeByPath realpaths every worktree and
  // re-realpaths the same candidate per worktree, per candidate, per session — so resolving N
  // sessions against M worktrees fired O(N*M) realpathSync calls (each an lstat-per-component
  // on a slow CloudStorage path). The cache must collapse repeats to one realpathSync per
  // distinct path while returning byte-identical results.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wsbind-'));
  try {
    const repo = path.join(root, 'repo');
    const wtA = path.join(repo, '.claude', 'worktrees', 'feature-a');
    const wtB = path.join(repo, '.claude', 'worktrees', 'feature-b');
    for (const d of [repo, wtA, wtB]) fs.mkdirSync(d, { recursive: true });

    let realCalls = 0;
    const origRealpath = fs.realpathSync;
    fs.realpathSync = (p, ...rest) => { realCalls += 1; return origRealpath(p, ...rest); };
    try {
      binding._clearRealpathCache();
      const worktrees = [
        { path: repo, branch: 'main', isMain: true, state: 'primary' },
        { path: wtA, branch: 'feature-a', isMain: false },
        { path: wtB, branch: 'feature-b', isMain: false },
      ];
      const resolveOne = () => resolveSessionWorkspaceBinding(
        { id: 's', cwd: wtA, branch: 'feature-a', worktree_path: wtA },
        { worktrees },
      );

      const first = resolveOne();
      const afterFirst = realCalls;
      assert.ok(afterFirst > 0, 'first resolve performs realpathSync');

      // Simulate the broadcast: the same worktrees resolved across many sessions. With the
      // cache warm (≤ TTL), no further realpathSync should be issued for these stable paths.
      for (let i = 0; i < 20; i += 1) resolveOne();
      assert.equal(realCalls, afterFirst, 'cached realpath — no extra lstat storm across the broadcast');

      // Byte-identical binding result with the cache vs without.
      binding._clearRealpathCache();
      const fresh = resolveOne();
      assert.equal(fresh.worktreePath, first.worktreePath);
      assert.equal(fresh.branch, first.branch);
      assert.equal(fresh.status, first.status);
    } finally {
      fs.realpathSync = origRealpath;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    binding._clearRealpathCache();
  }
});

test('memoizes normalizePath so the broadcast does not re-run normalizeString per call', () => {
  // Sibling to the realpath memo. A later freeze profile showed normalizeString (the scan inside
  // path.normalize/resolve) as the single largest non-idle frame — LARGER than the realpath cost —
  // because safeRealpath calls normalizePath on EVERY invocation before it checks its own cache, so
  // the realpath memo left the normalization storm untouched. normalizePath is a pure function of
  // its input for absolute paths, so it must collapse repeats to one path.normalize per distinct
  // input while staying byte-identical.
  const { normalizePath } = binding;
  binding._clearRealpathCache();

  let normCalls = 0;
  const origNormalize = path.normalize;
  path.normalize = (p) => { normCalls += 1; return origNormalize(p); };
  try {
    const input = '/Users/example-x/ws/project/.claude/worktrees/../worktrees/feature/./sub';
    const first = normalizePath(input);
    assert.equal(normCalls, 1, 'first call runs path.normalize');
    assert.ok(first.length > 0);

    for (let i = 0; i < 50; i += 1) {
      assert.equal(normalizePath(input), first, 'cached result is byte-identical');
    }
    assert.equal(normCalls, 1, 'no further path.normalize across the broadcast — the storm is collapsed');

    // A relative input must NOT be cached (it resolves against process.cwd()), so it re-runs.
    normCalls = 0;
    normalizePath('rel/dir'); normalizePath('rel/dir');
    assert.equal(normCalls, 2, 'relative inputs are cwd-dependent and deliberately uncached');

    // Clearing the cache forces a fresh normalize, and the answer is unchanged.
    normCalls = 0;
    binding._clearRealpathCache();
    assert.equal(normalizePath(input), first);
    assert.equal(normCalls, 1, 'clear resets the normalize memo');
  } finally {
    path.normalize = origNormalize;
    binding._clearRealpathCache();
  }
});

test('persists session workspace selection across a reopened cloned database and fences the old epoch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-workspace-activity-'));
  try {
    cloneDb(root, { name: 'activity.db', dbModule: db });
    const started = db.beginSessionWorkspaceEpoch('session-activity');
    assert.equal(started.sessionEpoch, 1);
    const applied = db.applySessionWorkspaceActivity({
      eventId: 'event-1', sessionId: 'session-activity', sessionEpoch: started.sessionEpoch,
      actorId: 'foreground', actorRole: 'foreground', sourceId: 'provider', sourceEpoch: 'resume', sourceSeq: 1,
      activitySeq: 1, workspace: { key: 'repo-a', path: '/repo/a', incarnation: 'repo-a-1' },
      evidenceKind: 'executor-cwd', orderingKind: 'source-start', observedAt: '2026-10-07T00:00:00.000Z', phase: 'execution-start',
    });
    assert.equal(applied.accepted, true);
    const corePath = db.getDomainDb('core').name;
    db.closeDb();
    const reopened = new (require('better-sqlite3'))(corePath);
    const store = require('../lib/storage/session-workspace-activity-store').createSessionWorkspaceActivityStore(() => reopened);
    try {
    assert.equal(store.readSessionWorkspaceTracking('session-activity').selection.workspaceKey, 'repo-a');
    const restarted = store.beginSessionWorkspaceEpoch('session-activity');
    assert.equal(restarted.sessionEpoch, 2);
    assert.equal(restarted.selection.workspaceKey, 'repo-a');
    assert.equal(store.applySessionWorkspaceActivity({ ...applied.state.selection, eventId: 'old-epoch', sessionId: 'session-activity', sessionEpoch: 1, actorId: 'foreground', actorRole: 'foreground', sourceId: 'provider', sourceEpoch: 'resume', sourceSeq: 2, activitySeq: 2, workspace: { key: 'repo-b', path: '/repo/b', incarnation: 'repo-b-1' }, evidenceKind: 'executor-cwd', orderingKind: 'source-start', observedAt: '2026-10-07T00:00:01.000Z', phase: 'execution-start' }).reason, 'stale_session_epoch');
    } finally { reopened.close(); }
  } finally {
    db.closeDb();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
