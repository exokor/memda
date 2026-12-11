'use strict';
// Claude hook POSTs -> telemetry receiver -> typed ledger evidence.
// Uses the REAL wrapper (bin/claude-hook.js) to produce the POST body, the real receiver, and the real
// ledger; the only stand-in is the tiny broadcast callback that mirrors server.js's typed recording.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');

const receiver = require('../lib/telemetry-receiver');
const statusRuntime = require('../lib/session-status-runtime');

const HOOK = path.join(__dirname, '..', 'bin', 'claude-hook.js');

async function ownedBridge(route, stdinText, options = {}) {
  let received, failure, childResult, responseClosed;
  let stderr = '';
  const connectionClosures = [];
  const fail = (code, cause) => {
    failure ||= Object.assign(new Error(`hook fixture ${route}: ${code}${cause ? ': ' + cause.message : ''}`), { code, cause });
  };
  const srv = http.createServer((req, res) => {
    let raw = '';
    responseClosed = new Promise(resolve => res.once('close', resolve));
    req.on('error', error => fail('CTM_HOOK_FIXTURE_REQUEST', error));
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try { received = { path: req.url, raw, body: JSON.parse(raw) }; }
      catch (error) { fail('CTM_HOOK_FIXTURE_INVALID_JSON', error); }
      res.setHeader('Connection', 'close');
      res.end('{}');
    });
  });
  srv.on('connection', socket => connectionClosures.push(new Promise(resolve => socket.once('close', resolve))));
  options.onServer?.(srv);
  try {
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', resolve);
    });
    srv.on('error', error => fail('CTM_HOOK_FIXTURE_SERVER', error));
    childResult = await new Promise(resolve => {
      const child = (options.spawn || spawn)(process.execPath, [options.scriptPath || HOOK, String(srv.address().port), route], {
        cwd: options.cwd || process.cwd(),
        env: { ...process.env, ...options.env, CTM_SESSION_ID: 'sess-1' }, stdio: ['pipe', 'ignore', 'pipe'],
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
      child.on('error', error => fail('CTM_HOOK_FIXTURE_CHILD_ERROR', error));
      child.stdin.on('error', error => fail('CTM_HOOK_FIXTURE_STDIN', error));
      child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
      options.onChild?.(child);
      child.stdin.end(stdinText);
    });
    if (childResult.exitCode !== 0 || childResult.signal) fail('CTM_HOOK_FIXTURE_CHILD_EXIT');
    if (!received) fail('CTM_HOOK_FIXTURE_NO_POST');
    if (failure) {
      Object.assign(failure, { route, ...childResult, stderr });
      failure.message += ` (exit=${childResult.exitCode}, signal=${childResult.signal}, stderr=${JSON.stringify(stderr)})`;
      throw failure;
    }
    await responseClosed;
    return received;
  } finally {
    if (srv.listening) {
      const closed = new Promise((resolve, reject) => srv.close(error => error ? reject(error) : resolve()));
      srv.closeAllConnections();
      await closed;
    }
    await Promise.all(connectionClosures);
  }
}

async function wrapperBody(route, hook) {
  const { path: routePath, body } = await ownedBridge(route, JSON.stringify(hook));
  return { path: routePath, body };
}

function harness(providerId = 'claude-code', onHookObserved = null) {
  const session = { id: 'sess-1', type: 'pty', sessionToken: 'tok-1' };
  const sessions = new Map([[session.id, session]]);
  const diagnostics = [];
  const wire = [];
  receiver.init((msg) => {
    wire.push(JSON.stringify(msg));
    if (msg.type !== 'session.status') return;
    const ledger = statusRuntime.ensureLedger(session, {
      providerId,
      recordDiagnostic: (id, kind, payload) => diagnostics.push({ id, kind, payload }),
    });
    statusRuntime.recordTypedStatus(ledger, msg.ledger, msg.timestamp);
  }, () => sessions, null, null, null, undefined, onHookObserved);
  const verdict = () => session._statusLedger.verdict(Date.now());
  return { session, diagnostics, wire, verdict };
}

async function post(route, hook) {
  const { body } = await wrapperBody(route, hook);
  return receiver.hookClaude(route, body);
}

test('wrapper forwards notification_type, stop_reason, prompt_id and message length', async () => {
  const { path: p, body } = await wrapperBody('idle', {
    session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'permission_prompt',
    stop_reason: 'end_turn', prompt_id: 'p-9', last_assistant_message: 'hello',
  });
  assert.equal(p, '/hook/claude/idle');
  assert.equal(body.ctm_id, 'sess-1');
  assert.equal(body.notification_type, 'permission_prompt');
  assert.equal(body.stop_reason, 'end_turn');
  assert.equal(body.prompt_id, 'p-9');
  assert.equal(body.last_assistant_message_len, 5);
});

test('UserPromptSubmit opens an authoritative turn; Stop closes it on the same tick', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  assert.equal(h.verdict().status, 'running');
  assert.equal(h.verdict().reason, 'turn:hook-start');
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1', stop_reason: 'end_turn' });
  const v = h.verdict();
  assert.equal(v.status, 'idle');
  assert.equal(v.reason, 'idle:hook-stop');
  receiver.clear('sess-1');
});

test('SessionStart is not a turn start', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'SessionStart' });
  assert.equal(h.session._statusLedger, undefined, 'no evidence recorded, no ledger needed');
  receiver.clear('sess-1');
});

test('Notification idle_prompt closes; permission_prompt and agent_needs_input record a blocking wait', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.equal(h.verdict().status, 'needs_you');
  assert.equal(h.verdict().reason, 'waiting:approval');
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'idle_prompt' });
  assert.equal(h.verdict().status, 'idle');
  assert.equal(h.verdict().reason, 'idle:hook-idle');
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p2' });
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'agent_needs_input' });
  assert.equal(h.verdict().status, 'needs_you');
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification' }); // untyped legacy call = idle
  assert.equal(h.verdict().status, 'idle');
  receiver.clear('sess-1');
});

test('route waiting (installer matcher permission_prompt|agent_needs_input) is a blocking approval wait; route idle still types by notification_type', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('waiting', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.equal(h.verdict().status, 'needs_you');
  assert.equal(h.verdict().reason, 'waiting:approval');
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'idle_prompt' });
  assert.equal(h.verdict().status, 'idle');
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p2' });
  // Both paths agree: a permission_prompt arriving on the legacy idle route is the same wait.
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.equal(h.verdict().status, 'needs_you');
  receiver.clear('sess-1');
});

test('a duplicate Stop POST is idempotent: one transition, still idle', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1' });
  const rows = h.diagnostics.filter(d => d.kind === 'status-verdict').length;
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1' });
  assert.equal(h.verdict().status, 'idle');
  assert.equal(h.diagnostics.filter(d => d.kind === 'status-verdict').length, rows, 'no extra verdict row for the duplicate');
  receiver.clear('sess-1');
});

test('a late Stop for an earlier prompt does not close the new turn (prompt_id)', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1' });
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p2' });
  const late = await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1' });
  assert.equal(late.stale, true);
  assert.equal(h.verdict().status, 'running', 'p1 Stop arriving after p2 started is ignored');
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p2' });
  assert.equal(h.verdict().status, 'idle');
  receiver.clear('sess-1');
});

test('a Stop without a prompt_id still closes (older wrapper)', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop' });
  assert.equal(h.verdict().status, 'idle');
  receiver.clear('sess-1');
});

test('menu route is tool activity: it does NOT clear a permission wait; input with resolvesWait and a Stop release it', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.equal(h.verdict().status, 'needs_you');
  // The receiver reports menu traffic through onHookActivity; server.js records it as tool-class evidence. PreToolUse runs
  // BEFORE the permission prompt and a parallel subagent's tool hooks arrive while a prompt is up: it proves nothing.
  h.session._statusLedger.record('agent:tool-activity', { at: Date.now() + 1, source: 'hook-activity' });
  assert.equal(h.verdict().status, 'needs_you');
  h.session._statusLedger.record('user:input', { at: Date.now() + 2, source: 'terminal-input', meta: { resolvesWait: true } });
  assert.equal(h.verdict().status, 'running');
  await post('idle', { session_id: 'tok-1', hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.equal(h.verdict().status, 'needs_you');
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1' });
  assert.equal(h.verdict().status, 'idle');
  receiver.clear('sess-1');
});

test('the WS wire shape of session.status is unchanged (typed evidence is not serialized)', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  const msg = JSON.parse(h.wire[h.wire.length - 1]);
  assert.deepEqual(Object.keys(msg).sort(), ['id', 'source', 'timestamp', 'type', 'working']);
  assert.equal(msg.working, true);
  assert.equal(msg.source, 'hook');
  receiver.clear('sess-1');
});

test('approval-hook card records a blocking wait; PreToolUse (menu) does NOT release it; input with resolvesWait, the card decision path and a Stop do', async () => {
  const h = harness();
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  const ledger = h.session._statusLedger;
  const raise = (dt) => ledger.record('agent:waiting', { at: Date.now() + dt, source: 'approval-hook', meta: { kind: 'approval', blocking: true } });
  // _raiseHookApprovalCard's ledger record (server.js): AGENT_WAITING approval, blocking.
  raise(0);
  assert.equal(h.verdict().status, 'needs_you');
  assert.equal(h.verdict().reason, 'waiting:approval');
  // a PreToolUse hook (menu route -> tool-class evidence) is not proof the prompt was answered
  ledger.record('agent:tool-activity', { at: Date.now() + 1, source: 'hook-activity' });
  assert.equal(h.verdict().status, 'needs_you');
  // resolved by terminal input the server judged an answer (_inputMayResolveWaiting)
  ledger.record('user:input', { at: Date.now() + 3, source: 'terminal-input', meta: { resolvesWait: true } });
  assert.equal(h.verdict().status, 'running');
  // resolved by the card decision path: _clearWaitCard -> recordWaitCleared -> AGENT_WAIT_CLEARED
  raise(4);
  assert.equal(h.verdict().status, 'needs_you');
  ledger.record('agent:wait-cleared', { at: Date.now() + 5, source: 'reconcile-clear:test' });
  assert.equal(h.verdict().status, 'running');
  // resolved by a Stop
  raise(6);
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1' });
  assert.equal(h.verdict().status, 'idle');
  receiver.clear('sess-1');
});

test('server wiring: the approval-hook card and the restore-interrupted wait record ledger waits', () => {
  const src = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const card = src.slice(src.indexOf('function _raiseHookApprovalCard('), src.indexOf('function _raiseHookApprovalCard(') + 1800);
  assert.match(card, /_recordStatusEvidence\(session, STATUS_EVIDENCE\.AGENT_WAITING, [^\n]*'approval-hook', \{ kind: 'approval', blocking: true \}\)/);
  const restore = src.slice(src.indexOf('function _markRestoreInterruptionWaiting('), src.indexOf('function _markRestoreInterruptionWaiting(') + 1500);
  assert.match(restore, /_recordStatusEvidence\(session, STATUS_EVIDENCE\.AGENT_WAITING, now, 'restore-interrupted'/);
});

// OpenCode plugin POSTs -> hookOpencode -> typed evidence; the first hook event of a
// session earns it authority through the same seam server.js binds to markHookObserved.
function opencodeHarness() {
  const observed = [];
  const h = harness('opencode', (sess) => {
    observed.push(sess.id);
    statusRuntime.ensureLedger(sess, { providerId: 'opencode' }).setAuthoritative(true);
  });
  return { ...h, observed };
}
const ocPost = (route, extra = {}) => receiver.hookOpencode(route, { ctm_id: 'sess-1', session_id: 'oc-1', cwd: '/w', ...extra });

test('opencode start, waiting, resumed, stop in order read running, needs_you, running, idle', () => {
  const h = opencodeHarness();
  try {
    assert.deepEqual(ocPost('start'), { matched: true });
    assert.equal(h.verdict().status, 'running');
    ocPost('waiting');
    assert.equal(h.verdict().status, 'needs_you');
    assert.equal(h.verdict().reason, 'waiting:approval');
    ocPost('menu'); // tool activity does not release a blocking wait
    assert.equal(h.verdict().status, 'needs_you');
    ocPost('resumed');
    assert.equal(h.verdict().status, 'running');
    ocPost('stop');
    assert.equal(h.verdict().status, 'idle');
    assert.equal(h.verdict().reason, 'idle:hook-stop');
  } finally { receiver.clear('sess-1'); }
});

test('the first opencode hook event of a session (even route session) earns authority once; the wire shape stays unchanged', () => {
  const h = opencodeHarness();
  try {
    assert.equal(h.session._statusLedger, undefined);
    ocPost('session');
    assert.deepEqual(h.observed, ['sess-1']);
    assert.equal(h.session._statusLedger.policy.authoritative, true);
    assert.equal(h.wire.length, 0, 'the session route records no evidence');
    assert.equal(receiver.hasAuthoritativeSource('sess-1'), true);
    ocPost('start');
    assert.ok(h.wire.every((w) => !w.includes('"ledger"')));
  } finally { receiver.clear('sess-1'); }
});

test('opencode: an unknown route is no evidence, an unknown session does not match, and an unknown route never reads as a stop', () => {
  const h = opencodeHarness();
  try {
    ocPost('start');
    assert.deepEqual(ocPost('bogus'), { matched: true, unknown: true });
    assert.equal(h.verdict().status, 'running');
    assert.deepEqual(receiver.hookOpencode('start', { ctm_id: 'nope' }), { matched: false });
  } finally { receiver.clear('sess-1'); }
});

test('the plugin text is a valid ES module and, against a server that never answers, its hooks return within 50 ms', async () => {
  const { PLUGIN_SOURCE } = require('../lib/agent-hooks-opencode-plugin');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-oc-plugin-'));
  const file = path.join(dir, 'ctm-status.mjs');
  fs.writeFileSync(file, PLUGIN_SOURCE);
  const sockets = new Set();
  const srv = http.createServer(() => { /* never answers */ });
  srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    execFileSync(process.execPath, ['--check', file]); // parses as an ES module
    // A child process loads the file as a real ES module (no import() site in the test, no env writes here).
    const driver = `const m = await import(${JSON.stringify(require('node:url').pathToFileURL(file).href)});
      const hooks = await m.CtmStatusPlugin({ directory: '/w' });
      // The first fetch() in a process synchronously loads Node's HTTP client (measured 14-20 ms at
      // load 20, 0.12 ms for every later call), which under gate load alone crossed 50 ms. Pay that
      // one-time load outside the timed window: a hook that AWAITED its request would still take its
      // 1500 ms abort horizon here, so the bound keeps its meaning.
      fetch('http://127.0.0.1:' + process.env.CTM_PORT + '/warm', { signal: AbortSignal.timeout(1500) }).catch(() => {});
      const t0 = process.hrtime.bigint();
      await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'a' } } });
      await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'a', callID: 'c' }, { args: {} });
      console.log(Number(process.hrtime.bigint() - t0) / 1e6);
      process.exit(0);`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', driver], {
      env: { ...process.env, CTM_SESSION_ID: 'sess-1', CTM_PORT: String(srv.address().port) }, encoding: 'utf8', timeout: 10000,
    });
    const ms = Number(out.trim());
    assert.ok(ms < 50, `hooks took ${ms} ms`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Cursor bridge body -> hookCursor. The probe showed CTM_SESSION_ID is inherited, so ctm_id
// resolves the session; the conversation id resolves it through the captured session token otherwise.
function cursorHarness() {
  const observed = [];
  const h = harness('cursor', (sess) => {
    observed.push(sess.id);
    statusRuntime.ensureLedger(sess, { providerId: 'cursor' }).setAuthoritative(true);
  });
  return { ...h, observed };
}
const cuPost = (route, extra = {}) => receiver.hookCursor(route, { ctm_id: 'sess-1', conversation_id: 'cu-1', workspace_roots: ['/w'], ...extra });

test('cursor start, menu, stop read running, running, idle; the session route records no evidence but earns authority', () => {
  const h = cursorHarness();
  try {
    assert.deepEqual(cuPost('session'), { matched: true });
    assert.deepEqual(h.observed, ['sess-1']);
    assert.equal(h.wire.length, 0);
    assert.deepEqual(cuPost('start'), { matched: true });
    assert.equal(h.verdict().status, 'running');
    cuPost('menu');
    assert.equal(h.verdict().status, 'running');
    cuPost('stop');
    assert.equal(h.verdict().status, 'idle');
    assert.equal(h.verdict().reason, 'idle:hook-stop');
    assert.equal(receiver.hasAuthoritativeSource('sess-1'), true);
  } finally { receiver.clear('sess-1'); }
});

test('cursor: the conversation id resolves through the session token, an unknown session drops, an unknown route is no evidence', () => {
  const h = cursorHarness();
  try {
    assert.deepEqual(receiver.hookCursor('start', { ctm_id: '', conversation_id: 'tok-1' }), { matched: true });
    assert.equal(h.verdict().status, 'running');
    assert.deepEqual(cuPost('bogus'), { matched: true, unknown: true });
    assert.equal(h.verdict().status, 'running');
    assert.deepEqual(receiver.hookCursor('start', { ctm_id: 'nope', conversation_id: 'nope' }), { matched: false });
  } finally { receiver.clear('sess-1'); }
});

// ---- bridge body size, task-notification parser ----
{
const { parseTaskNotification } = require('../lib/claude-task-notification');
const ROUTE_OF = { SessionStart: 'start', UserPromptSubmit: 'start', Stop: 'stop' };

async function wrapperBody(route, hook) {
  const { body } = await ownedBridge(route, JSON.stringify(hook));
  return body;
}

function harness() {
  const session = { id: 'sess-1', type: 'pty', sessionToken: 'tok-1' };
  const sessions = new Map([[session.id, session]]);
  const diagnostics = [];
  const transitions = [];
  const wire = [];
  receiver.init((msg) => {
    wire.push(msg);
    if (msg.type !== 'session.status' && msg.type !== 'session.status-evidence') return;
    const ledger = statusRuntime.ensureLedger(session, {
      providerId: 'claude-code',
      recordDiagnostic: (id, kind, payload) => diagnostics.push({ id, kind, payload }),
      onTransition: (prev, next) => transitions.push({ from: prev && prev.status, to: next && next.status, reason: next && next.reason }),
    });
    statusRuntime.recordTypedStatus(ledger, msg.ledger, msg.timestamp, { session, recordDiagnostic: (id, kind, payload) => diagnostics.push({ id, kind, payload }) });
  }, () => sessions, null, null, null, undefined, null);
  return { session, diagnostics, transitions, wire, verdict: () => session._statusLedger.verdict(Date.now()) };
}

async function post(hook) {
  const route = ROUTE_OF[hook.hook_event_name];
  const body = await wrapperBody(route, hook);
  return receiver.hookClaude(route, body);
}

test('a stale Stop carrying a different background_tasks array changes neither the turn nor the set', async () => {
  const h = harness();
  try {
    const base = { session_id: 'tok-1' };
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
    await post({ ...base, hook_event_name: 'Stop', prompt_id: 'p1', background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'sleep 9' }] });
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p2' });
    const before = JSON.stringify(h.verdict().background.tasks);
    const statusWire = () => h.wire.filter((m) => m.type === 'session.status' || m.type === 'session.status-evidence').length;
    const wireBefore = statusWire();
    const res = await post({ ...base, hook_event_name: 'Stop', prompt_id: 'p0', background_tasks: [] });
    assert.equal(res.stale, true);
    assert.equal(statusWire(), wireBefore, 'a stale Stop broadcasts nothing');
    const v = h.verdict();
    assert.equal(v.reason, 'turn:hook-start');
    assert.equal(v.turnOpen, true);
    assert.equal(JSON.stringify(v.background.tasks), before);
  } finally { receiver.clear('sess-1'); }
});

test('SessionStart startup/resume clears a live set; compact and clear do not', async () => {
  for (const [source, cleared] of [['resume', true], ['startup', true], ['compact', false], ['clear', false]]) {
    const h = harness();
    try {
      const base = { session_id: 'tok-1' };
      await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
      await post({ ...base, hook_event_name: 'Stop', prompt_id: 'p1', background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] });
      assert.equal(h.verdict().reason, 'background:shell');
      await post({ ...base, hook_event_name: 'SessionStart', source });
      assert.equal(h.verdict().status, cleared ? 'idle' : 'running', source);
    } finally { receiver.clear('sess-1'); }
  }
});

test('a quoted task-notification removes nothing; a failed notification removes its task; an older bridge (raw payload only) works', async () => {
  const h = harness();
  try {
    const base = { session_id: 'tok-1' };
    const note = (id, status) => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`;
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
    await post({ ...base, hook_event_name: 'Stop', prompt_id: 'p1', background_tasks: [
      { id: 'b1', type: 'shell', status: 'running' }, { id: 'b2', type: 'shell', status: 'running' }, { id: 'b3', type: 'shell', status: 'running' }] });
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p2', prompt: `look at ${note('b1', 'completed')}` });
    assert.equal(h.verdict().background.count, 3);
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p3', prompt: note('b1', 'failed') });
    assert.equal(h.verdict().background.count, 2);
    await post({ ...base, hook_event_name: 'UserPromptSubmit', prompt_id: 'p4', prompt: note('b2', 'running') });
    assert.equal(h.verdict().background.count, 2, 'a non-end status removes nothing');
    receiver.hookClaude('start', { ctm_id: 'sess-1', payload: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt_id: 'p5', prompt: note('b2', 'killed') }) });
    assert.equal(h.verdict().background.count, 1);
  } finally { receiver.clear('sess-1'); }
});

test('a session.status-evidence message carries no enumerable ledger and is not a session.status', async () => {
  const h = harness();
  try {
    await post({ session_id: 'tok-1', hook_event_name: 'SessionStart', source: 'startup' });
    const ev = h.wire.find((m) => m.type === 'session.status-evidence');
    assert.ok(ev);
    assert.equal(JSON.stringify(ev).includes('ledger'), false);
  } finally { receiver.clear('sess-1'); }
});

async function runBridge(route, stdinText) {
  const { raw, body } = await ownedBridge(route, stdinText);
  return { raw, body };
}

test('a 300 KB last_assistant_message is not forwarded; typed background fields are', async () => {
  const tasks = [{ id: 'b1', type: 'shell', status: 'running', command: 'sleep 20' }];
  const { raw, body } = await runBridge('stop', JSON.stringify({
    session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1',
    last_assistant_message: 'x'.repeat(300 * 1024), background_tasks: tasks, session_crons: [],
  }));
  assert.ok(Buffer.byteLength(raw) < 100 * 1024, `body ${Buffer.byteLength(raw)} bytes`);
  assert.equal(body.last_assistant_message_len, 300 * 1024);
  assert.deepEqual(body.background_tasks, tasks);
  assert.deepEqual(body.session_crons, []);
  const inner = JSON.parse(body.payload);
  assert.equal(inner.last_assistant_message, undefined);
  assert.deepEqual(inner.background_tasks, tasks);
});

test('task_notification is typed and prompt is stripped from the payload; a quoted tag is not a notification', async () => {
  const prompt = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
  const a = await runBridge('start', JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt_id: 'p2', prompt }));
  assert.equal(a.body.prompt_head, prompt);
  assert.equal(a.body.task_notification, undefined);
  assert.equal(JSON.parse(a.body.payload).prompt, undefined);
  const b = await runBridge('start', JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: `see ${prompt}` }));
  assert.equal(b.body.task_notification, undefined);
  assert.equal(parseTaskNotification(b.body.prompt_head), undefined);
});

test('malformed stdin still posts and never throws', async () => {
  const { body } = await runBridge('stop', 'not json{');
  assert.equal(body.ctm_id, 'sess-1');
  assert.equal(body.background_tasks, undefined);
  assert.equal(body.payload, 'not json{');
});

const tnNote = (id, status) => `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`;

test('parseTaskNotification table', () => {
  const cases = [
    ['completed notification', tnNote('bclwtvsrk', 'completed'), { id: 'bclwtvsrk', status: 'completed' }],
    ['leading whitespace', `\n  ${tnNote('a1', 'failed')}`, { id: 'a1', status: 'failed' }],
    ['status with underscore', tnNote('a1', 'timed_out'), { id: 'a1', status: 'timed_out' }],
    ['user prompt quoting the tag mid-text', `please explain this: ${tnNote('a1', 'completed')}`, undefined],
    ['closing tag missing but id and status present', '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>', { id: 'a1', status: 'completed' }],
    ['missing id', '<task-notification>\n<status>completed</status>\n</task-notification>', undefined],
    ['missing status', '<task-notification>\n<task-id>a1</task-id>\n</task-notification>', undefined],
    ['empty id', '<task-notification><task-id></task-id><status>completed</status>', undefined],
    ['uppercase status rejected', tnNote('a1', 'Completed'), undefined],
    ['plain prompt', 'hello', undefined],
    ['non-string', { prompt: 1 }, undefined],
    ['undefined', undefined, undefined],
    ['null', null, undefined],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(parseTaskNotification(input), want, name);
});

}

test('bridge uses only bundled local helpers, resolves from another cwd, and bounds a 300 KB prompt', async () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const reqs = src.match(/require\([^)]*\)/g) || [];
  // `fs`/`path` joined the list (they name and stat the bounded.js wrapper); both are Node
  // builtins, so the hook still loads ONLY builtins plus bundled local helpers. runtime-goal-api joined
  // the list too: the memory broker
  // authenticates with the same runtime bearer resolver every other client uses, so the hook adds no new
  // secret surface. The landing watcher is
  // required lazily, only on the `landing-watch` route,
  // and the gate watcher the same way on its own `gate-watch` route, the inbox watcher the same
  // way on its `inbox-watch` route (a program fact is woken with a system notice, not a PTY paste
  // that reads as the owner's prompt),
  // and the edit-time lint watcher on its `lint-watch` route.
  // packages/shared/owner-sinks joined with the owner-publishing voice gate: the shared owner-sink
  // registry CTM decides with, bundled beside the hook like lead-work-class. agent-memory-hook-deadline
  // joined with the memory-recall deadline leaf:
  // a zero-require leaf holding the `start` route's outer cap, so it adds no import graph.
  // memory-context-tail joined with the injection-turn context tail:
  // another zero-require leaf (the
  // per-line turn helpers and constants moved verbatim out of this hook), reached by CTM's route and
  // the short-lived hook alike; create-memda's release surface ships all of packages/ctm/lib
  // (build-surface.js `ctmDirectories` names `lib`), so the hook still loads ONLY builtins plus
  // bundled local helpers. lead-work-policy joined it with the pattern-kill refusal: the rule is pure
  // and total (its one import is `node:path`), so the hook decides a name-selected kill before any
  // spawn without adding an import graph.
  assert.deepEqual(reqs, ["require('http')", "require('crypto')", "require('fs')", "require('path')", "require('../lib/env-flags')", "require('../lib/runtime-goal-api')", "require('../lib/agent-memory-hook-deadline')", "require('../lib/lead-work-policy')", "require('../lib/memory-context-tail')", "require('@memda/shared/lead-work-class')", "require('@memda/shared/owner-sinks')", "require('./plugin-hook')", "require('../lib/landing/rewake-watch')", "require('../lib/session-create/worker-watch')", "require('../lib/gate-watch')", "require('../lib/session-inbox-watch')", "require('../lib/lint-watch')"]);
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/env-flags.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../../shared/lead-work-class.js')), 'the shared classifier ships beside the hook');
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../../shared/owner-sinks.js')), 'the owner-sink classifier ships beside the hook');
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/runtime-goal-api.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/agent-memory-hook-deadline.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/lead-work-policy.js')), 'the pattern-kill rule leaf ships beside the hook');
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/memory-context-tail.js')), 'the context-tail leaf ships beside the hook (build-surface ctmDirectories includes lib)');
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/landing/rewake-watch.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/session-create/worker-watch.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/gate-watch.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/session-inbox-watch.js')));
  assert.ok(fs.existsSync(path.resolve(path.dirname(HOOK), '../lib/lint-watch.js')));
  // env-flags re-exports a shared core; read its target from env-flags itself, because the OSS export
  // rewrites that require path while a path literal here would keep naming the source-tree location.
  const envFlagsFile = path.resolve(path.dirname(HOOK), '../lib/env-flags.js');
  const coreRequest = (fs.readFileSync(envFlagsFile, 'utf8').match(/require\('([^']*env-flags-core)'\)/) || [])[1];
  assert.ok(coreRequest, 'lib/env-flags.js re-exports the env-flags core');
  assert.ok(fs.existsSync(`${path.resolve(path.dirname(envFlagsFile), coreRequest)}.js`), `${coreRequest} is bundled`);
  const { raw: body } = await ownedBridge('start', JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'y'.repeat(300 * 1024) }), {
    cwd: os.tmpdir(), env: { CTM_MODEL_PROCESS_GENERATION: '17' },
  });
  assert.ok(Buffer.byteLength(body) < 100 * 1024);
  assert.equal(JSON.parse(body).prompt_head.length, 1024);
  assert.equal(JSON.parse(body).process_generation, '17');
});

async function withOwnedBridgeScript(source, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-lifetime-'));
  const scriptPath = path.join(dir, 'child.cjs');
  fs.writeFileSync(scriptPath, source);
  try { return await run(scriptPath); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function observeBridgeResources(scriptPath) {
  const observed = { childClosed: false, serverClosed: false, connectionCount: 0 };
  return { observed, options: {
    scriptPath,
    onServer: server => {
      observed.server = server;
      server.once('close', () => { observed.serverClosed = true; });
      server.on('connection', socket => {
        observed.connectionCount++;
        socket.once('close', () => { observed.connectionCount--; });
      });
    },
    onChild: child => {
      observed.child = child;
      child.once('close', () => { observed.childClosed = true; });
    },
  } };
}

function assertBridgeClosed(observed) {
  assert.equal(observed.childClosed, true, 'the actual child close precedes fixture settlement');
  assert.equal(observed.child.stdin.destroyed, true);
  assert.equal(observed.child.stderr.destroyed, true);
  assert.equal(observed.serverClosed, true, 'server close callback/event precedes fixture settlement');
  assert.equal(observed.server.listening, false);
  assert.equal(observed.connectionCount, 0, 'all owned sockets have closed');
}

test('owned hook bridge rejects an exit-zero child with no POST and closes its listener', async () => {
  await withOwnedBridgeScript('process.stdin.resume();process.stdin.on("end",()=>{process.stderr.write("controlled no POST");process.exitCode=0;});', async scriptPath => {
    const { observed, options } = observeBridgeResources(scriptPath);
    await assert.rejects(ownedBridge('stop', '{}', options), error => {
      assert.equal(error.code, 'CTM_HOOK_FIXTURE_NO_POST');
      assert.equal(error.route, 'stop'); assert.equal(error.exitCode, 0); assert.equal(error.signal, null);
      assert.match(error.stderr, /controlled no POST/);
      return true;
    });
    assertBridgeClosed(observed);
  });
});

test('owned hook bridge does not bless a POST when its child exits nonzero or by signal', async () => {
  for (const mode of ['nonzero', 'signal']) {
    const ending = mode === 'nonzero' ? 'process.exitCode=7' : 'process.kill(process.pid,"SIGTERM")';
    const source = `const http=require('node:http');process.stdin.resume();process.stdin.on('end',()=>{
      const req=http.request({host:'127.0.0.1',port:Number(process.argv[2]),path:'/hook/claude/'+process.argv[3],method:'POST'},res=>{
        res.resume();res.on('end',()=>{${ending};});
      });req.on('error',error=>{console.error(error);process.exitCode=9;});req.end(JSON.stringify({ctm_id:'sess-1'}));
    });`;
    await withOwnedBridgeScript(source, async scriptPath => {
      const { observed, options } = observeBridgeResources(scriptPath);
      await assert.rejects(ownedBridge('start', '{}', options), error => {
        assert.equal(error.code, 'CTM_HOOK_FIXTURE_CHILD_EXIT');
        assert.equal(error.route, 'start');
        assert.equal(error.exitCode, mode === 'nonzero' ? 7 : null);
        assert.equal(error.signal, mode === 'signal' ? 'SIGTERM' : null);
        return true;
      });
      assertBridgeClosed(observed);
    });
  }
});

test('real hook bridge valid large and malformed inputs settle only after child and HTTP ownership close', async () => {
  const inputs = [JSON.stringify({ hook_event_name: 'Stop', prompt_id: 'p1' }),
    JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'z'.repeat(300 * 1024) }), 'not json{'];
  for (const input of inputs) {
    const { observed, options } = observeBridgeResources();
    const result = await ownedBridge('stop', input, options);
    assertBridgeClosed(observed);
    assert.equal(result.path, '/hook/claude/stop');
    assert.equal(result.body.ctm_id, 'sess-1');
    assert.deepEqual(JSON.parse(result.raw), result.body);
    if (input === 'not json{') assert.equal(result.body.payload, input);
    else if (input.includes('UserPromptSubmit')) assert.equal(result.body.prompt_head.length, 1024);
    else assert.equal(result.body.prompt_id, 'p1');
  }
});

test('owned hook bridge rejects invalid HTTP JSON without escaping or retaining its listener', async () => {
  const source = `const http=require('node:http');process.stdin.resume();process.stdin.on('end',()=>{
    const req=http.request({host:'127.0.0.1',port:Number(process.argv[2]),path:'/hook/claude/'+process.argv[3],method:'POST'},res=>res.resume());
    req.on('error',error=>{console.error(error);process.exitCode=9;});req.end('not json{');
  });`;
  await withOwnedBridgeScript(source, async scriptPath => {
    const { observed, options } = observeBridgeResources(scriptPath);
    await assert.rejects(ownedBridge('idle', '{}', options), { code: 'CTM_HOOK_FIXTURE_INVALID_JSON', route: 'idle', exitCode: 0 });
    assertBridgeClosed(observed);
  });
});

test('the real wrapper prints hook JSON only when CTM answers with notices, on PostToolUse and UserPromptSubmit', async () => {
  const run = (route, hook, response, { hang = false } = {}) => new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => { if (hang) return; res.setHeader('Connection', 'close'); res.end(response); });
    });
    srv.listen(0, '127.0.0.1', () => {
      const child = spawn(process.execPath, [HOOK, String(srv.address().port), route], { env: { ...process.env, CTM_SESSION_ID: 'lead-1' }, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('error', reject);
      child.on('close', (code) => { srv.closeAllConnections(); srv.close(() => resolve({ code, out })); });
      child.stdin.end(JSON.stringify(hook));
    });
  });
  const notices = JSON.stringify({ notices: [{ receipt_id: 'a', text: 'one' }, { receipt_id: 'b', text: 'two' }] });
  const post = await run('PostToolUse', { hook_event_name: 'PostToolUse' }, notices);
  assert.equal(post.code, 0);
  assert.deepEqual(JSON.parse(post.out), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'one\ntwo' } });
  const prompt = await run('start', { hook_event_name: 'UserPromptSubmit', prompt: 'x' }, notices);
  assert.equal(JSON.parse(prompt.out).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.equal((await run('start', { hook_event_name: 'SessionStart' }, notices)).out, '');
  assert.equal((await run('PostToolUse', { hook_event_name: 'PostToolUse' }, '{}')).out, '');
  assert.equal((await run('PostToolUse', { hook_event_name: 'PostToolUse' }, 'not json')).out, '');
  assert.equal((await run('Stop', { hook_event_name: 'Stop' }, notices)).out, '');
  const { formatHookOutput } = require('../bin/claude-hook.js');
  assert.equal(formatHookOutput('{"notices":[]}', 'PostToolUse'), '');
});

test('the real wrapper prints the Stop hook JSON when CTM answers with notices, and nothing for {"matched":true}', async () => {
  const run = (route, hook, response) => new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => { res.setHeader('Connection', 'close'); res.end(response); });
    });
    srv.listen(0, '127.0.0.1', () => {
      const child = spawn(process.execPath, [HOOK, String(srv.address().port), route], { env: { ...process.env, CTM_SESSION_ID: 'lead-1' }, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('error', reject);
      child.on('close', (code) => { srv.closeAllConnections(); srv.close(() => resolve({ code, out })); });
      child.stdin.end(JSON.stringify(hook));
    });
  });
  const nudgeText = 'Delegated worker w-1 is still working (1 live) and nothing pending will wake you when it finishes. Call memda_worker_wait to keep waiting, or memda_stop_worker if you no longer need it. If you are deliberately handing back to your user with the worker still running, say so and end your turn again.';
  const stop = await run('stop', { hook_event_name: 'Stop' }, JSON.stringify({ notices: [{ receipt_id: null, text: nudgeText }] }));
  assert.equal(stop.code, 0);
  assert.deepEqual(JSON.parse(stop.out), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: nudgeText } });
  assert.equal((await run('stop', { hook_event_name: 'Stop' }, '{"matched":true}')).out, '', 'an old server answer has no notices and prints nothing');
  assert.equal((await run('stop', { hook_event_name: 'Stop' }, '{"notices":[]}')).out, '');
});

// The notice is one line of evidence
// that names the task and the owner's own remedy; CTM never signals.
test('the rendered nudge names the task, its evidence, the declared deadline and the TaskStop remedy', () => {
  const now = 1_700_000_000_000;
  const M = 60_000;
  const plain = receiver.renderBackgroundNudge({
    id: 'b1', label: 'sleep 3600', type: 'shell', firstSeenAt: now - 31 * M, activeAt: now - 31 * M,
    quietForMs: 31 * M, outSize: 4096, outMtimeMs: now - 25 * M, nudgeCount: 0, deadlineMs: null,
  }, now);
  assert.equal(plain, 'Background task b1 has been quiet for 31 m (started 31 m ago; output 4096 bytes, last written 25 m ago; no CPU activity seen since): sleep 3600. It has no declared deadline. If it is no longer needed, run TaskStop b1. If it must keep running, say why in one line.');
  assert.match(plain, /TaskStop b1/);
  assert.ok(!plain.includes('\n'), 'the notice is one line');

  const bounded = receiver.renderBackgroundNudge({
    id: 'b2', label: 'node tools/bounded.js --deadline-ms 3600000 -- npm test', type: 'shell',
    firstSeenAt: now - 31 * M, activeAt: now - 31 * M, quietForMs: 31 * M, outSize: 0, outMtimeMs: 0, nudgeCount: 0, deadlineMs: 3_600_000,
  }, now);
  assert.equal(bounded, 'Background task b2 has been quiet for 31 m (started 31 m ago; output 0 bytes, last written never; no CPU activity seen since): node tools/bounded.js --deadline-ms 3600000 -- npm test. Its own deadline ends it in 29 m. If it is no longer needed, run TaskStop b2. If it must keep running, say why in one line.');

  // the deadline is parsed out of the label the launcher wrote, not supplied by the caller
  const ledger = new (require('../lib/session-status-ledger').SessionStatusLedger)({ sessionId: 's1', providerId: 'claude-code', now });
  ledger.record('agent:turn-end', { at: now, source: 'hook-stop', meta: { backgroundTasks: [{ id: 'k1', type: 'shell', status: 'running', command: 'node tools/bounded.js --deadline-ms 3600000 -- npm test' }] } });
  assert.equal(ledger.backgroundNudges(now + 30 * M)[0].deadlineMs, 3_600_000);

  // a label with newlines is folded so the notice stays one line
  const folded = receiver.renderBackgroundNudge({ id: 'b3', label: 'a\nb', type: 'shell', firstSeenAt: now, activeAt: now, quietForMs: 0, outSize: 0, outMtimeMs: 0, deadlineMs: null }, now);
  assert.ok(folded.includes(': a b.'));
  // a deadline that has already passed reads as no deadline
  const spent = receiver.renderBackgroundNudge({ id: 'b4', label: 'x', type: 'shell', firstSeenAt: now - 3 * 3_600_000, activeAt: now - 40 * M, quietForMs: 40 * M, outSize: 0, outMtimeMs: 0, deadlineMs: 3_600_000 }, now);
  assert.ok(spent.includes('It has no declared deadline.'));
});

// The CLI's own loop guard wins -- a Stop inside a continuation is never asked.
test('a Stop whose raw payload says stop_hook_active yields no nudge and leaves nudgeCount alone', async () => {
  const h = harness();
  const task = { id: 'b1', type: 'shell', status: 'running', command: 'sleep 3600' };
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1', background_tasks: [task] });
  const entry = h.session._statusLedger.background.get('b1');
  assert.ok(entry, 'the Stop declared the shell');
  entry.activeAt = Date.now() - 31 * 60 * 1000;
  entry.firstSeenAt = entry.activeAt;
  const answer = await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', stop_hook_active: true, background_tasks: [task] });
  assert.equal(answer.matched, true);
  assert.equal(answer.backgroundNudges, undefined, 'stop_hook_active suppresses the ask');
  assert.equal(h.session._statusLedger.background.get('b1').nudgeCount || 0, 0);
  receiver.clear('sess-1');
});

// The whole path, end to end -- real wrapper body, real receiver, real ledger, real wrapper stdout.
test('a quiet declared shell is asked about at the next Stop and the real wrapper prints the notice', async () => {
  const h = harness();
  const task = { id: 'b1', type: 'shell', status: 'running', command: 'sleep 3600' };
  await post('start', { session_id: 'tok-1', hook_event_name: 'UserPromptSubmit', prompt_id: 'p1' });
  await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', prompt_id: 'p1', background_tasks: [task] });
  // the test seam: back-date the entry instead of waiting on a clock
  const entry = h.session._statusLedger.background.get('b1');
  entry.activeAt = Date.now() - 31 * 60 * 1000;
  entry.firstSeenAt = entry.activeAt;
  const answer = await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', background_tasks: [task] });
  assert.equal(answer.matched, true);
  assert.equal(answer.backgroundNudges.length, 1);
  assert.equal(answer.backgroundNudges[0].id, 'b1', 'each ask names its task');
  assert.match(answer.backgroundNudges[0].text, /^Background task b1 has been quiet for 31 m \(started 31 m ago; output 0 bytes, last written never; no CPU activity seen since\): sleep 3600\. It has no declared deadline\. If it is no longer needed, run TaskStop b1\. If it must keep running, say why in one line\.$/);
  assert.equal(h.session._statusLedger.background.get('b1').nudgeCount, 1, 'the ask was recorded');
  // the same Stop again, still quiet, but its next rung is an hour away
  assert.equal((await post('stop', { session_id: 'tok-1', hook_event_name: 'Stop', background_tasks: [task] })).backgroundNudges, undefined);

  // and the real wrapper prints it: a Stop answered with notices becomes the hook's additionalContext
  const run = (route, hook, response) => new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => { res.setHeader('Connection', 'close'); res.end(response); });
    });
    srv.listen(0, '127.0.0.1', () => {
      const child = spawn(process.execPath, [HOOK, String(srv.address().port), route], { env: { ...process.env, CTM_SESSION_ID: 'sess-1' }, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('error', reject);
      child.on('close', (code) => { srv.closeAllConnections(); srv.close(() => resolve({ code, out })); });
      child.stdin.end(JSON.stringify(hook));
    });
  });
  const text = answer.backgroundNudges[0].text;
  const printed = await run('stop', { hook_event_name: 'Stop' }, JSON.stringify({ notices: [{ receipt_id: null, text }] }));
  assert.equal(printed.code, 0);
  assert.deepEqual(JSON.parse(printed.out), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: text } });
  receiver.clear('sess-1');
});

// The bridge
// itself -- not the server -- refuses an explicit background Bash launch that declares no lifetime, and
// prints the exact rewrite; every other case keeps the menu route's empty stdout. The real wrapper is
// spawned against a throwaway server that answers `{}`, exactly as the real-wrapper test above does.
const { backgroundDeadlineDenial } = require('../bin/claude-hook.js');
const { waitFor } = require('../../../tools/wait-for');

const BOUNDED_PATH = path.resolve(__dirname, '..', '..', '..', 'tools', 'bounded.js');
const DENY_REASON = 'Background Bash commands must declare their own lifetime. Re-run it as: node ' + BOUNDED_PATH
  + " --deadline-ms <N> -- <command>   (N = its honest worst case in ms, at most 86400000 = 24 h;"
  + " e.g. 5400000 for a commit gate; use -- sh -c '<…>' for a compound command)."
  + ' Foreground commands are not affected.';
const UNPARSEABLE = Symbol('unparseable stdin');

// One real-wrapper run per case. The server records every POST body; the wrapper always posts the menu
// route, so waiting for it (and closing the server) keeps the assertions independent of exit ordering.
async function runBridge(route, hook, { answer = '{}', bin = HOOK, expectPosts = 1, env = {} } = {}) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      requests.push({ path: req.url, raw, body: parsed });
      res.setHeader('Connection', 'close');
      res.end(answer);
    });
  });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  try {
    let out = '';
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bin, String(srv.address().port), route], {
        env: { ...process.env, CTM_SESSION_ID: 'sess-1', ...env }, stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', resolve);
      child.stdin.on('error', reject);
      child.stdin.end(hook === UNPARSEABLE ? 'not json{' : JSON.stringify(hook));
    });
    await waitFor(() => requests.length >= expectPosts, { label: `the ${route} POST reached the throwaway server` });
    return { code, out, received: requests[0], requests };
  } finally {
    srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
  }
}

const bgBash = (command, extra = {}) => ({
  hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, run_in_background: true, ...extra },
});

test('the real wrapper denies an unwrapped background Bash launch with the exact rewrite, and allows a wrapped one', async () => {
  const denied = await runBridge('menu', bgBash('npm test'));
  assert.equal(denied.code, 0);
  assert.equal(denied.out, JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON },
  }) + '\n', 'exactly one JSON line, and nothing else, on stdout');
  assert.ok(DENY_REASON.includes(BOUNDED_PATH), 'the reason names the absolute path of this checkout\'s bounded.js');
  assert.ok(DENY_REASON.includes('--deadline-ms <N> -- <command>'), 'the reason spells the whole rewrite');
  assert.ok(!DENY_REASON.includes('\n'));

  const wrapped = await runBridge('menu', bgBash('node ../bin/bounded.js --deadline-ms 600000 -- npm test'));
  assert.equal(wrapped.code, 0);
  assert.equal(wrapped.out, '', 'a wrapped background launch is allowed');

  // the recognised forms, through the pure function: relative, absolute, quoted, `=` and a leading shell step
  const allow = (command) => backgroundDeadlineDenial(bgBash(command), { boundedPath: BOUNDED_PATH, boundedExists: true });
  assert.equal(allow('node tools/bounded.js --deadline-ms 600000 -- npm test'), null);
  assert.equal(allow('node "/abs path/bin/bounded.js" --deadline-ms=600000 -- x'), null);
  assert.equal(allow('cd /tmp && node /x/bin/bounded.js --deadline-ms 5 -- y'), null);
  assert.equal(allow("node '/x/bin/bounded.js' --deadline-ms 1 -- y"), null);
});

test('only a background Bash call is gated: foreground, other tools and other events all print nothing', async () => {
  const foreground = await runBridge('menu', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.equal(foreground.out, '');
  const explicitFalse = await runBridge('menu', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: false } });
  assert.equal(explicitFalse.out, '');
  const stringTrue = await runBridge('menu', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: 'true' } });
  assert.equal(stringTrue.out, '', 'only a strict boolean true is an explicit launch');
  const otherTool = await runBridge('menu', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { command: 'npm test', run_in_background: true } });
  assert.equal(otherTool.out, '');
  const otherEvent = await runBridge('menu', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: true } });
  assert.equal(otherEvent.out, '', 'a PostToolUse cannot carry a permission decision');
  const stopEvent = await runBridge('stop', { hook_event_name: 'Stop', tool_name: 'Bash', tool_input: { command: 'npm test', run_in_background: true } });
  assert.equal(stopEvent.out, '', 'only the menu route is gated');
  const postRoute = await runBridge('PostToolUse', bgBash('npm test'));
  assert.equal(postRoute.out, '', 'only the menu route is gated');
  for (const exitCode of [foreground.code, explicitFalse.code, stringTrue.code, otherTool.code, otherEvent.code, stopEvent.code, postRoute.code]) {
    assert.equal(exitCode, 0);
  }

  // the pure function on a malformed hook is an allow, never a throw
  assert.equal(backgroundDeadlineDenial(null, { boundedPath: BOUNDED_PATH, boundedExists: true }), null);
  assert.equal(backgroundDeadlineDenial([], { boundedPath: BOUNDED_PATH, boundedExists: true }), null);
  assert.equal(backgroundDeadlineDenial(bgBash('npm test')), null, 'no boundedPath/boundedExists means no evidence of an install');
});

test('an install that ships no bounded.js fails open', async () => {
  const hook = bgBash('npm test');
  assert.equal(backgroundDeadlineDenial(hook, { boundedPath: BOUNDED_PATH, boundedExists: false }), null);
  assert.equal(backgroundDeadlineDenial(hook, { boundedPath: BOUNDED_PATH, boundedExists: undefined }), null);
  assert.equal(backgroundDeadlineDenial(hook, { boundedPath: BOUNDED_PATH, boundedExists: true }), DENY_REASON, 'the same call denies once the wrapper is there');
  assert.equal(fs.existsSync(BOUNDED_PATH), true, 'this checkout does ship the wrapper, so the fail-open case is the pure function only');
});

// The over-2h bounded.js lifetime rule:
const DURABLE_PATH = path.resolve(__dirname, '..', '..', '..', 'tools', 'durable-job.js');

test('a background bounded.js lifetime over 2 h is denied with the durable-job command; <= 2 h and a missing durable-job.js are not', async () => {
  const long = 'node tools/bounded.js --deadline-ms 14400000 -- bash tools/nightly-gate.sh';
  const reason = backgroundDeadlineDenial(bgBash(long), { boundedPath: BOUNDED_PATH, boundedExists: true, durablePath: DURABLE_PATH, durableExists: true });
  assert.ok(reason && reason.includes('durable-job.js start --name'), 'the reason names the durable-job start command');
  assert.ok(reason.includes('--deadline-ms 14400000'), 'the reason carries the declared deadline');
  assert.ok(reason.includes(DURABLE_PATH));
  const opts = { boundedPath: BOUNDED_PATH, boundedExists: true, durablePath: DURABLE_PATH, durableExists: true };
  assert.equal(backgroundDeadlineDenial(bgBash('node tools/bounded.js --deadline-ms 5400000 -- x'), opts), null);
  assert.equal(backgroundDeadlineDenial(bgBash('node tools/bounded.js --deadline-ms 7200000 -- x'), opts), null, 'exactly 2 h is still allowed');
  assert.equal(backgroundDeadlineDenial(bgBash('node tools/bounded.js --deadline-ms=7200001 -- x'), opts) !== null, true);
  assert.equal(backgroundDeadlineDenial(bgBash(long), { ...opts, durableExists: false }), null, 'fails open when durable-job.js is missing');
  assert.equal(backgroundDeadlineDenial(bgBash(long), { boundedPath: BOUNDED_PATH, boundedExists: true }), null);
  // end to end through the real wrapper
  const out = await runBridge('menu', bgBash(long));
  assert.equal(out.code, 0);
  assert.ok(JSON.parse(out.out).hookSpecificOutput.permissionDecisionReason.includes('durable-job.js start --name'));
  assert.equal((await runBridge('menu', bgBash('node tools/bounded.js --deadline-ms 5400000 -- x'))).out, '');
});

test('the menu POST still reaches CTM in the deny case, and the wrapper exits 0', async () => {
  const denied = await runBridge('menu', { ...bgBash('npm test'), session_id: 'tok-1', cwd: '/tmp' });
  assert.equal(denied.code, 0);
  assert.equal(denied.received.path, '/hook/claude/menu');
  assert.equal(denied.received.body.hook_event_name, 'PreToolUse');
  assert.equal(denied.received.body.tool_name, 'Bash');
  assert.equal(denied.received.body.ctm_id, 'sess-1');
  assert.match(denied.out, /"permissionDecision":"deny"/, 'the deny and the POST are one invocation, not an either/or');
});

test('unparseable stdin on the menu route prints nothing and exits 0', async () => {
  const broken = await runBridge('menu', UNPARSEABLE);
  assert.equal(broken.code, 0);
  assert.equal(broken.out, '');
  assert.equal(broken.received.body.hook_event_name, '', 'the raw payload still crosses as before');
});

// The bridge refuses a Bash
// call that LAUNCHES a hand-rolled busy-loop CPU burner — foreground or background — and names the one
// capped path (tools/deflake.sh … --load -> tools/host-load.js). Look-alikes that only MENTION the pattern
// (a search command's argument, a text writer's string, a heredoc) are not launches and stay allowed.
const { loadGeneratorDenial } = require('../bin/claude-hook.js');
const LOAD_DENY_REASON = 'Hand-rolled CPU load starves every session on this box. '
  + 'Use: bash tools/deflake.sh <test file> [n] --load — one burner per core, one load campaign per host, always stopped on exit.';

const fgBash = (command, extra = {}) => ({
  hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, ...extra },
});

test('every burner spelling is denied, foreground and background', async () => {
  const burners = [
    'node -e "for(;;){}"',
    "node -e 'while(true){}'",
    'node --eval "while(1){}"',
    'node ../bin/bounded.js --deadline-ms 1800000 -- node -e "for(;;){}"',
    'for i in $(seq 20); do setsid nohup node -e "for(;;){}" & done',
    'yes > /dev/null',
    'yes >> /dev/null',
    'stress --cpu 8',
    'stress-ng --cpu 8',
    'node tools/cpu-burn.js',
    'cd /tmp && sudo nohup node -e "for(;;){}"',
    'nice -n 5 stress --cpu 2',
    "bash -c 'yes > /dev/null'",
    'node tools/bounded.js --deadline-ms 1000 -- yes > /dev/null',
  ];
  for (const command of burners) {
    assert.equal(loadGeneratorDenial(fgBash(command)), LOAD_DENY_REASON, `foreground: ${command}`);
    assert.equal(loadGeneratorDenial(bgBash(command)), LOAD_DENY_REASON, `background: ${command}`);
  }
  // End to end through the real wrapper: the incident's exact wrapper command is refused, and the
  // menu POST still reaches CTM in the same invocation (the deny never swallows the report).
  const denied = await runBridge('menu', fgBash('node ../bin/bounded.js --deadline-ms 1800000 -- node -e "for(;;){}"'));
  assert.equal(denied.code, 0);
  assert.equal(denied.out, JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: LOAD_DENY_REASON },
  }) + '\n');
  assert.equal(denied.received.path, '/hook/claude/menu');
});

test('the sanctioned load path and mere mentions are allowed', async () => {
  const allowed = [
    'bash tools/deflake.sh tests/x.test.js 10 --load',
    'node tools/host-load.js --cpu 20',
    "grep -n 'for(;;)' public/index.html",
    'git grep "while(true)"',
    'rg \'node -e "for(;;)"\' public',
    "cat > /tmp/burn.test.js <<'EOF'\nnode -e \"for(;;){}\"\nEOF",
    'npm test',
    'node tools/bounded.js --deadline-ms 600000 -- npm test',
    'echo \'node -e "for(;;)"\' > /tmp/note.txt',
    'man stress',
    'echo yes > /dev/null',
    'cat tools/cpu-burn.js',
  ];
  for (const command of allowed) {
    assert.equal(loadGeneratorDenial(fgBash(command)), null, `allowed: ${command}`);
    assert.equal(loadGeneratorDenial(bgBash(command)), null, `allowed (background): ${command}`);
  }
  assert.equal((await runBridge('menu', fgBash('bash tools/deflake.sh tests/x.test.js 10 --load'))).out, '');
  assert.equal((await runBridge('menu', fgBash('grep -n \'for(;;)\' public/index.html'))).out, '');
});

test('the deny text names the serialized deflake command; other tools and events are not gated', () => {
  assert.ok(LOAD_DENY_REASON.includes('bash tools/deflake.sh <test file> [n] --load'), 'the reason names the capped command');
  assert.ok(!LOAD_DENY_REASON.includes('\n'), 'one line, so the hook JSON stays one line');
  assert.equal(loadGeneratorDenial(fgBash('node -e "for(;;){}"')), LOAD_DENY_REASON);
  assert.equal(loadGeneratorDenial({ ...fgBash('node -e "for(;;){}"'), tool_name: 'Read' }), null, 'only Bash is gated');
  assert.equal(loadGeneratorDenial({ ...fgBash('node -e "for(;;){}"'), hook_event_name: 'PostToolUse' }), null, 'only PreToolUse is gated');
  assert.equal(loadGeneratorDenial(fgBash('')), null);
  assert.equal(loadGeneratorDenial(fgBash('node -e "console.log(1)"')), null, 'a benign eval is not a burner');
  assert.equal(loadGeneratorDenial(null), null);
  assert.equal(loadGeneratorDenial([]), null);
  assert.equal(loadGeneratorDenial({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), null);
});

// The launch matcher above recognised only a
// JS busy loop inside `node -e`; a burner can also be (a) a SHELL no-op loop and (b) hidden in a
// script FILE run through `bounded.js … -- bash <file>`. These cases pin both, plus
// the script-file exemptions. Temp dirs are per-test and removed in `finally` (H-7: never in-tree).
const INCIDENT_BURNER = [
  '#!/bin/bash',
  'n=${1:-40}',
  'for i in $(seq 1 $n); do ( end=$((SECONDS+240)); while [ $SECONDS -lt $end ]; do :; done ) & done',
  'wait',
].join('\n');

test('a shell no-op busy loop is denied inline, looped and via bash -c', () => {
  const burners = [
    'for i in $(seq 1 50); do ( while true; do :; done ) & done',
    'while :; do :; done &',
    'until false; do :; done',
    'while true; do true; done',
    "bash -c 'while true; do true; done'",
    'node tools/bounded.js --deadline-ms 600000 -- bash -c "while :; do :; done"',
    'while true\ndo\n:\ndone',
  ];
  for (const command of burners) {
    assert.equal(loadGeneratorDenial(fgBash(command)), LOAD_DENY_REASON, `foreground: ${command}`);
    assert.equal(loadGeneratorDenial(bgBash(command)), LOAD_DENY_REASON, `background: ${command}`);
  }
});

test('a script file containing a burner is denied however the shell is asked to run it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-load-'));
  try {
    fs.writeFileSync(path.join(dir, 'busy.sh'), INCIDENT_BURNER);
    const abs = path.join(dir, 'busy.sh');
    for (const command of [
      'bash busy.sh 60',
      'node tools/bounded.js --deadline-ms 600000 -- bash busy.sh 200',
      './busy.sh',
      `bash ${abs}`,
      `sh ${abs} 5`,
    ]) {
      assert.equal(loadGeneratorDenial({ ...fgBash(command), cwd: dir }), LOAD_DENY_REASON, `denied: ${command}`);
    }
    // The heredoc that only WRITES the same body is not a launch.
    const write = `cat > busy.sh <<'EOF'\n${INCIDENT_BURNER}\nEOF`;
    assert.equal(loadGeneratorDenial({ ...fgBash(write), cwd: dir }), null, 'the heredoc write is allowed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('script inspection allows a normal script, a missing one, an oversized one, a deflake-only one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-load-ok-'));
  try {
    fs.writeFileSync(path.join(dir, 'ok.sh'),
      '#!/bin/bash\nwhile read -r l; do echo "$l"; done < f\nwhile kill -0 $p; do sleep 1; done\n');
    fs.writeFileSync(path.join(dir, 'deflake.sh'), '#!/bin/bash\nbash tools/deflake.sh tests/x.test.js 5 --load\n');
    fs.writeFileSync(path.join(dir, 'big.sh'), 'sleep 1\n'.repeat(40000)); // > 256 KiB, never read
    fs.writeFileSync(path.join(dir, 'commented.sh'), '#!/bin/bash\n# host-load.js starts cpu-burn.js; while true; do :; done\nsleep 1\n');
    // The real deflake runner names cpu-burn.js in its header comment: running it without --load stays allowed.
    const ctmRoot = path.resolve(__dirname, '..');
    assert.equal(loadGeneratorDenial({ ...fgBash('bash ../bin/deflake.sh tests/x.test.js 5'), cwd: ctmRoot }), null);
    for (const command of [
      'bash commented.sh',
      'bash ok.sh',
      './ok.sh',
      'bash missing.sh',
      'bash big.sh',
      'bash deflake.sh',
      "grep -n 'do :; done' x.sh",
      "grep -n 'while true; do :; done' x.sh",
    ]) {
      assert.equal(loadGeneratorDenial({ ...fgBash(command), cwd: dir }), null, `allowed: ${command}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Pattern-kill refusal (lib/lead-work-policy.js#patternKillDenial) at the two seams that SERVE it.
// These spawn a REAL hook bin, which is a spawn-server-entrypoint signal, so they cannot live in the
// unit tier; the pure deny/allow tables stay there. The rule is total and role-free: the throwaway
// server below answers `{}` ("no opinion"), so on the deny path only the seam's OWN verdict prints.
const policy = require('../lib/lead-work-policy');
const CODEX_HOOK = require.resolve('../bin/codex-lead-work-hook.js');

const pkBash = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const pkDenyWire = (reason) => `${JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
})}\n`;
// The exact shape the incident used: a pid list selected by NAME through a pipeline.
const PK_INCIDENT = `ps -eo pid,args | grep -E "bounded.js|wait-install13b.sh" | grep -v grep | awk '{print $1}' | xargs kill`;

test('the real Claude menu wrapper refuses the incident pattern-kill and still POSTs to CTM', async () => {
  const run = await runBridge('menu', pkBash(PK_INCIDENT));
  assert.equal(run.code, 0);
  assert.equal(run.out, pkDenyWire(policy.PATTERN_KILL_REASON), 'exactly one JSON line, and nothing else, on stdout');
  assert.equal(run.requests[0].path, '/hook/claude/menu', 'the deny and the POST are one invocation');
  assert.ok(JSON.stringify(JSON.parse(run.requests[0].raw)).includes('xargs'), 'the command itself still crosses the raw hook boundary');

  // An explicit pid on the same route prints nothing at all.
  const allowed = await runBridge('menu', pkBash('kill 4321'));
  assert.equal(allowed.code, 0);
  assert.equal(allowed.out, '');
});

test('the real Codex PreToolUse seam refuses a pattern kill with no CTM opinion', async () => {
  const codexEnv = { CODEX_THREAD_ID: 'pattern-kill-thread' };
  const denied = await runBridge('PreToolUse', pkBash('pkill -f bounded.js'), { bin: CODEX_HOOK, expectPosts: 0, env: codexEnv });
  assert.equal(denied.code, 0);
  assert.equal(denied.out, pkDenyWire(policy.PATTERN_KILL_REASON));
  assert.equal(denied.requests.length, 0, 'the rule needs no session map, no role and no tracker, so it is answered locally');

  // An explicit pid keeps the old conversation with CTM: it posts, and CTM's "no opinion" prints nothing.
  const allowed = await runBridge('PreToolUse', pkBash('kill 4321'), { bin: CODEX_HOOK, env: codexEnv });
  assert.equal(allowed.code, 0);
  assert.equal(allowed.out, '');
  assert.equal(allowed.requests.length, 1);
  assert.equal(allowed.requests[0].path, '/hook/codex/pre-tool-use');
});
