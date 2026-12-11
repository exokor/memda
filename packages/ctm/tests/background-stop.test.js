'use strict';

// Acceptance tests: the resolver + route half of the operator stop for ONE declared
// background shell.
//
// Seam fixtures: every ladder/route test injects `readRows`, `kill`, `sleep` and `graceMs`, so no
// test waits on a timer and none signals a real process. The real-process ladder (a TERM-ignoring
// group stopped through the real `ps` read and `process.kill`) is
// tests-integration/background-stop-ladder.test.js. The bytes here are the sample `ps` rows in the
// fixture.

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  PS_STOP_ARGS,
  parseStopRows,
  evalNeedle,
  resolveBackgroundTarget,
  stopBackgroundTask,
  handleStopRequest,
} = require('../lib/background-stop');

const AGENT_PID = 51583;
const AGENT_GROUP = 60000;
const OTHER_AGENT_PID = 77777;
const SHELL_PID = 44398;
const SECOND_SHELL_PID = 44512;
const START = 'Mon Oct 26 17:58:01 2026';
const LABEL = 'node tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit';

// The CLI's own background wrapper, in this shape: the snapshot preamble, then
// `eval '<command>'`, then the cwd marker.
const SNAPSHOT_PREFIX = '/bin/zsh -c source /Users/example-alice/.claude/shell-snapshots/snapshot-zsh-1793064926852-htydcp.sh 2>/dev/null || true && ';
function shellArgv(encodedCommand) {
  return `${SNAPSHOT_PREFIX}eval '${encodedCommand}' < /dev/null && pwd -P >| /tmp/claude-583c-cwd`;
}

function row(pid, ppid, pgid, startedAt, command) {
  return { pid, ppid, pgid, startedAt, command };
}

function agentRow(pid = AGENT_PID, pgid = pid) {
  return row(pid, 1, pgid, START, '/Users/example-alice/.local/bin/claude --continue');
}

// A declared shell: a group leader (pid === pgid) directly under the agent.
function declaredShell({ pid = SHELL_PID, ppid = AGENT_PID, pgid = pid, startedAt = START, label = LABEL } = {}) {
  return row(pid, ppid, pgid, startedAt, shellArgv(label));
}

function spyKill() {
  const calls = [];
  const kill = (...args) => { calls.push(args); };
  kill.calls = calls;
  return kill;
}

function spySleep() {
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  sleep.slept = slept;
  return sleep;
}

// A scripted `readRows`: the ladder reads in order — resolve, re-resolve, post-grace, post-KILL —
// and the last scripted value repeats, so a wrong read count shows up as a wrong kill count.
function scriptedReads(sequence) {
  let reads = 0;
  const readRows = async () => {
    const value = sequence[Math.min(reads, sequence.length - 1)];
    reads += 1;
    return value;
  };
  readRows.count = () => reads;
  return readRows;
}

function esrchError() {
  const error = new Error('kill ESRCH');
  error.code = 'ESRCH';
  return error;
}

// --- The ps read -----------------------------------------------------

// Sample `ps -axo pid=,ppid=,pgid=,lstart=,command=` rows.
// Row 3 is the one with an argv carrying spaces and single quotes.
const PS_SAMPLE = [
  '    1     0     1 Mon Oct 19 12:01:12 2026     /sbin/launchd',
  '  355     1   355 Mon Oct 19 12:03:23 2026     /usr/libexec/logd',
  "  650     1   650 Mon Oct 19 12:03:49 2026     /usr/bin/log stream --predicate subsystem == 'com.example.agent' --style syslog --color none",
].join('\n');

test('parseStopRows reads a real ps -axo sample, argv intact', () => {
  assert.deepEqual(parseStopRows(PS_SAMPLE), [
    { pid: 1, ppid: 0, pgid: 1, startedAt: 'Mon Oct 19 12:01:12 2026', command: '/sbin/launchd' },
    { pid: 355, ppid: 1, pgid: 355, startedAt: 'Mon Oct 19 12:03:23 2026', command: '/usr/libexec/logd' },
    {
      pid: 650,
      ppid: 1,
      pgid: 650,
      startedAt: 'Mon Oct 19 12:03:49 2026',
      command: "/usr/bin/log stream --predicate subsystem == 'com.example.agent' --style syslog --color none",
    },
  ]);
  assert.deepEqual(PS_STOP_ARGS, ['-axo', 'pid=,ppid=,pgid=,lstart=,command=']);
});

test('a blank or unparseable line is skipped, never mis-bound', () => {
  assert.deepEqual(parseStopRows('\n   \nnot a ps row\n'), []);
  assert.deepEqual(parseStopRows(''), []);
});

// --- Ambiguity -------------------------------------------------------

test('two group leaders carrying the label are ambiguous, nothing is signalled', async () => {
  const rows = [agentRow(), declaredShell({ pid: SHELL_PID }), declaredShell({ pid: SECOND_SHELL_PID })];
  const expected = {
    error: 'ambiguous',
    candidates: [
      { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START, argvHead: shellArgv(LABEL).slice(0, 200) },
      { pid: SECOND_SHELL_PID, pgid: SECOND_SHELL_PID, startedAt: START, argvHead: shellArgv(LABEL).slice(0, 200) },
    ],
  };
  assert.deepEqual(resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL }), expected);

  const kill = spyKill();
  const readRows = scriptedReads([rows]);
  const result = await stopBackgroundTask({ readRows, kill, agentPid: AGENT_PID, label: LABEL, graceMs: 0 });
  assert.deepEqual(result, expected);
  assert.deepEqual(kill.calls, []);
  assert.equal(readRows.count(), 1, 'a refusal on the first read must not read again');
});

// --- zero matches, foreign matches, non-leaders ---------------------

test('no matching descendant is task_process_not_found', async () => {
  const rows = [agentRow(), row(44400, AGENT_PID, 44400, START, shellArgv('sleep 900'))];
  assert.deepEqual(resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL }), { error: 'task_process_not_found' });
  const kill = spyKill();
  const result = await stopBackgroundTask({ readRows: async () => rows, kill, agentPid: AGENT_PID, label: LABEL });
  assert.deepEqual(result, { error: 'task_process_not_found' });
  assert.deepEqual(kill.calls, []);
});

test('a matching shell of ANOTHER session is ignored', async () => {
  // Same command text, another agent's child — the pgrep-style trap this avoids.
  const rows = [agentRow(), declaredShell({ pid: 90001, ppid: OTHER_AGENT_PID })];
  assert.deepEqual(resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL }), { error: 'task_process_not_found' });
});

test('a matching descendant that is not a group leader is ignored', async () => {
  // A subshell inside someone else's group: pid !== pgid, so signalling it would signal that group.
  const rows = [agentRow(), declaredShell({ pid: SHELL_PID, pgid: 40000 })];
  assert.deepEqual(resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL }), { error: 'task_process_not_found' });
});

test('only the leader among several matching descendants is the target', () => {
  const rows = [
    agentRow(),
    declaredShell({ pid: SHELL_PID }),
    declaredShell({ pid: 44399, pgid: SHELL_PID }), // the subshell the wrapper forks
  ];
  const resolved = resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL });
  assert.equal(resolved.target.pid, SHELL_PID);
  assert.equal(resolved.target.pgid, SHELL_PID);
});

// --- Identity between the two reads ----------------------------------

test('a changed startedAt between the two reads is identity_changed, nothing is signalled', async () => {
  const first = [agentRow(), declaredShell({ startedAt: START })];
  const observed = 'Mon Oct 26 18:02:59 2026';
  const second = [agentRow(), declaredShell({ startedAt: observed })];
  const kill = spyKill();
  const readRows = scriptedReads([first, second]);
  const result = await stopBackgroundTask({ readRows, kill, agentPid: AGENT_PID, label: LABEL, graceMs: 0 });
  assert.deepEqual(result, {
    error: 'identity_changed',
    expected: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START },
    observed: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: observed },
  });
  assert.deepEqual(kill.calls, []);
  assert.equal(readRows.count(), 2);
});

test('a changed pid between the two reads is identity_changed, nothing is signalled', async () => {
  const first = [agentRow(), declaredShell({ pid: SHELL_PID })];
  const second = [agentRow(), declaredShell({ pid: SECOND_SHELL_PID })];
  const kill = spyKill();
  const result = await stopBackgroundTask({
    readRows: scriptedReads([first, second]),
    kill,
    agentPid: AGENT_PID,
    label: LABEL,
    graceMs: 0,
  });
  assert.deepEqual(result, {
    error: 'identity_changed',
    expected: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START },
    observed: { pid: SECOND_SHELL_PID, pgid: SECOND_SHELL_PID, startedAt: START },
  });
  assert.deepEqual(kill.calls, []);
});

// --- `expect`: the chip's last view ------------------------------------

test('expect: a stale expect is identity_changed and never signals', async () => {
  const rows = [agentRow(), declaredShell()];
  const kill = spyKill();
  const readRows = scriptedReads([rows]);
  const expect = { pid: SHELL_PID, pgid: SHELL_PID, startedAt: 'Mon Oct 26 18:02:59 2026' };
  const result = await stopBackgroundTask({ readRows, kill, agentPid: AGENT_PID, label: LABEL, graceMs: 0, expect });
  assert.deepEqual(result, {
    error: 'identity_changed',
    expected: expect,
    observed: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START },
  });
  assert.deepEqual(kill.calls, []);
  assert.equal(readRows.count(), 1, 'a stale expect refuses before the second read');
});

test('expect: a matching expect (numeric strings included) proceeds', async () => {
  const rows = [agentRow(), declaredShell()];
  const kill = spyKill();
  const result = await stopBackgroundTask({
    readRows: scriptedReads([rows, rows, []]),
    kill,
    sleep: spySleep(),
    graceMs: 0,
    agentPid: AGENT_PID,
    label: LABEL,
    expect: { pid: String(SHELL_PID), pgid: String(SHELL_PID), startedAt: START },
  });
  assert.deepEqual(kill.calls, [[-SHELL_PID, 'SIGTERM']]);
  assert.deepEqual(result.signalled, ['SIGTERM']);
});

// --- The agent's own group ------------------------------------------

test('a candidate inside the agent group is target_is_agent, nothing is signalled', async () => {
  const rows = [agentRow(AGENT_PID, AGENT_GROUP), declaredShell({ pid: AGENT_GROUP, pgid: AGENT_GROUP })];
  assert.deepEqual(resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL }), { error: 'target_is_agent' });

  const kill = spyKill();
  const result = await stopBackgroundTask({ readRows: async () => rows, kill, agentPid: AGENT_PID, label: LABEL });
  assert.deepEqual(result, { error: 'target_is_agent' });
  assert.deepEqual(kill.calls, []);
});

test('the agent-group refusal outranks ambiguity', () => {
  const rows = [
    agentRow(AGENT_PID, AGENT_GROUP),
    declaredShell({ pid: AGENT_GROUP, pgid: AGENT_GROUP }),
    declaredShell({ pid: SHELL_PID }),
  ];
  assert.deepEqual(resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label: LABEL }), { error: 'target_is_agent' });
});

// --- The label's own bytes --------------------------------------------

test("a label containing a single quote matches the argv's '\"'\"' encoding", () => {
  const label = "cat > note.md <<'EOF'";
  assert.equal(evalNeedle(label), `eval 'cat > note.md <<'"'"'EOF'"'"'`);

  const argv = `/bin/zsh -c source /Users/example-alice/.claude/shell-snapshots/snapshot-zsh-1793064926852-htydcp.sh 2>/dev/null || true && eval 'cat > note.md <<'"'"'EOF'"'"'' < /dev/null && pwd -P >| /tmp/claude-583c-cwd`;
  const rows = [agentRow(), row(SHELL_PID, AGENT_PID, SHELL_PID, START, argv)];
  const resolved = resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label });
  assert.equal(resolved.target.pid, SHELL_PID);
  assert.equal(resolved.target.pgid, SHELL_PID);
  assert.equal(resolved.target.startedAt, START);
});

test('a label of exactly 160 chars matches a longer command by prefix', () => {
  const label = 'x'.repeat(160);
  assert.equal(label.length, 160);
  const longCommand = shellArgv('x'.repeat(2000));
  const rows = [agentRow(), row(SHELL_PID, AGENT_PID, SHELL_PID, START, longCommand)];
  const resolved = resolveBackgroundTarget(rows, { agentPid: AGENT_PID, label });
  assert.equal(resolved.target.pid, SHELL_PID);
  assert.equal(resolved.target.argvHead.length, 200, 'argvHead is the first 200 chars of the command');
  assert.equal(resolved.target.argvHead, longCommand.slice(0, 200));
});

// --- The ladder -------------------------------------------------------

test('rows gone after TERM end the ladder at SIGTERM', async () => {
  const alive = [agentRow(), declaredShell()];
  const kill = spyKill();
  const sleep = spySleep();
  const readRows = scriptedReads([alive, alive, []]);
  const result = await stopBackgroundTask({
    readRows,
    kill,
    sleep,
    graceMs: 8000,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(kill.calls, [[-SHELL_PID, 'SIGTERM']], 'no KILL when the group is gone');
  assert.deepEqual(sleep.slept, [8000], 'the grace is waited exactly once, before the post-TERM read');
  assert.equal(readRows.count(), 3, 'two identity reads, then one post-grace read');
  assert.deepEqual(result.signalled, ['SIGTERM']);
  assert.deepEqual(result.survivors, []);
  assert.equal(result.absent, false);
  assert.deepEqual(result.target, {
    pid: SHELL_PID,
    pgid: SHELL_PID,
    startedAt: START,
    argvHead: shellArgv(LABEL).slice(0, 200),
  });
});

test('rows still there after the grace escalate to SIGKILL', async () => {
  const alive = [agentRow(), declaredShell()];
  const kill = spyKill();
  const sleep = spySleep();
  const readRows = scriptedReads([alive, alive, alive, []]);
  const result = await stopBackgroundTask({
    readRows,
    kill,
    sleep,
    graceMs: 300,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(kill.calls, [[-SHELL_PID, 'SIGTERM'], [-SHELL_PID, 'SIGKILL']]);
  assert.deepEqual(sleep.slept, [300]);
  assert.equal(readRows.count(), 4, 'a post-KILL read decides survivors');
  assert.deepEqual(result.signalled, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(result.survivors, []);
});

test('rows surviving SIGKILL are reported as survivors with their comm', async () => {
  const group = [
    agentRow(),
    declaredShell(),
    row(SHELL_PID + 1, SHELL_PID, SHELL_PID, START, 'sleep 30'), // same group, not a leader: still a member
    row(44400, AGENT_PID, 44400, START, shellArgv('sleep 900')), // another group: not a survivor
  ];
  const result = await stopBackgroundTask({
    readRows: scriptedReads([group, group, group, group]),
    kill: spyKill(),
    sleep: spySleep(),
    graceMs: 300,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(result.signalled, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(result.survivors, [
    { pid: SHELL_PID, pgid: SHELL_PID, comm: 'zsh' },
    { pid: SHELL_PID + 1, pgid: SHELL_PID, comm: 'sleep' },
  ]);
});

test('ESRCH on TERM is an absent group — no KILL, no grace waited', async () => {
  const alive = [agentRow(), declaredShell()];
  const calls = [];
  const kill = (...args) => { calls.push(args); throw esrchError(); };
  const sleep = spySleep();
  const readRows = scriptedReads([alive, alive]);
  const result = await stopBackgroundTask({
    readRows,
    kill,
    sleep,
    graceMs: 8000,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(calls, [[-SHELL_PID, 'SIGTERM']], 'the ladder stops at the ESRCH');
  assert.deepEqual(sleep.slept, []);
  assert.equal(readRows.count(), 2);
  assert.deepEqual(result.signalled, []);
  assert.deepEqual(result.survivors, []);
  assert.equal(result.absent, true);
  assert.equal(result.error, undefined);
  assert.equal(result.target.pid, SHELL_PID);
});

test('ESRCH on the KILL keeps SIGTERM and still reports the re-read survivors', async () => {
  const alive = [agentRow(), declaredShell()];
  const calls = [];
  let delivered = 0;
  const kill = (...args) => {
    calls.push(args);
    delivered += 1;
    if (delivered === 2) throw esrchError();
  };
  const result = await stopBackgroundTask({
    readRows: scriptedReads([alive, alive, alive, []]),
    kill,
    sleep: spySleep(),
    graceMs: 300,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(calls, [[-SHELL_PID, 'SIGTERM'], [-SHELL_PID, 'SIGKILL']]);
  assert.deepEqual(result.signalled, ['SIGTERM'], 'an undelivered signal is not a signal');
  assert.deepEqual(result.survivors, []);
});

test('any other kill failure is signal_failed, reported before the response', async () => {
  const alive = [agentRow(), declaredShell()];
  const eperm = new Error('kill EPERM');
  eperm.code = 'EPERM';
  const result = await stopBackgroundTask({
    readRows: scriptedReads([alive, alive]),
    kill: () => { throw eperm; },
    sleep: spySleep(),
    graceMs: 0,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(result, {
    error: 'signal_failed',
    message: 'kill EPERM',
    target: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START, argvHead: shellArgv(LABEL).slice(0, 200) },
    signalled: [],
  });
});

test('the default grace is the lifecycle park grace, not a new constant', async () => {
  const { lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
  const alive = [agentRow(), declaredShell()];
  const sleep = spySleep();
  const result = await stopBackgroundTask({
    readRows: scriptedReads([alive, alive, []]),
    kill: spyKill(),
    sleep,
    agentPid: AGENT_PID,
    label: LABEL,
  });
  assert.deepEqual(sleep.slept, [lifecycleConfigFromEnv().parkTermGraceMs]);
  assert.equal(sleep.slept[0], 8000, 'the existing park grace constant (8 s), no new env read');
  assert.deepEqual(result.signalled, ['SIGTERM']);
});

// --- The route -------------------------------------------------------

const SHELL_ENTRY = { id: 'task-1', type: 'shell', label: LABEL, firstSeenAt: 1 };
const PARAMS = { '1': 'sess-1', '2': 'task-1' };
const REQUESTER_HEADER = 'alice pid=1234 tty=/dev/ttys001 session=sess-1';
const STOP_REQ = {
  headers: { 'x-ctm-restart-requester': REQUESTER_HEADER, 'user-agent': 'curl/8' },
  socket: { remoteAddress: '127.0.0.1' },
};

function sessionWith(entry, extra = {}) {
  return {
    id: 'sess-1',
    pid: AGENT_PID,
    ptyProcess: { pid: AGENT_PID },
    _statusLedger: { background: new Map(entry ? [[entry.id, entry]] : []) },
    ...extra,
  };
}

// Stub deps: the seams keep every route test off the clock and off real signals.
function stubDeps({ session = sessionWith(SHELL_ENTRY), body = {}, bodyError = null, overrides = {} } = {}) {
  const calls = { responses: [], diagnostics: [] };
  const deps = {
    getSession: () => session,
    sendJsonResponse: (res, status, payload) => { calls.responses.push({ status, payload }); },
    readJsonRequestBody: async () => {
      if (bodyError) throw bodyError;
      return body;
    },
    recordSessionDiagnostic: (id, kind, details) => { calls.diagnostics.push({ id, kind, details }); },
    graceMs: 0,
    sleep: async () => {},
    ...overrides,
  };
  return { deps, calls };
}

test('404 session_not_found, no diagnostic', async () => {
  const { deps, calls } = stubDeps({ session: null });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{ status: 404, payload: { error: 'session_not_found' } }]);
  assert.deepEqual(calls.diagnostics, []);
});

test('404 task_not_declared, no diagnostic', async () => {
  const { deps, calls } = stubDeps({ session: sessionWith(null) });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{ status: 404, payload: { error: 'task_not_declared' } }]);
  assert.deepEqual(calls.diagnostics, []);
});

test('409 not_a_shell for a declared non-shell entry, no diagnostic', async () => {
  const { deps, calls } = stubDeps({ session: sessionWith({ ...SHELL_ENTRY, type: 'task' }) });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{ status: 409, payload: { error: 'not_a_shell' } }]);
  assert.deepEqual(calls.diagnostics, []);
});

test('409 no_agent_process when the session has no plausible agent pid', async () => {
  const { deps, calls } = stubDeps({ session: sessionWith(SHELL_ENTRY, { pid: 1, ptyProcess: {} }) });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{ status: 409, payload: { error: 'no_agent_process' } }]);
  assert.deepEqual(calls.diagnostics, []);
});

test('400 invalid_id for a malformed percent-encoding, no diagnostic', async () => {
  const { deps, calls } = stubDeps({});
  await handleStopRequest(STOP_REQ, {}, { '1': '%E0%A4%A', '2': 'task-1' }, deps);
  assert.deepEqual(calls.responses, [{ status: 400, payload: { error: 'invalid_id' } }]);
  assert.deepEqual(calls.diagnostics, []);
});

test('400 invalid_body for an unreadable body, nothing signalled', async () => {
  const kill = spyKill();
  const rows = [agentRow(), declaredShell()];
  const { deps, calls } = stubDeps({
    bodyError: new SyntaxError('Unexpected token } in JSON'),
    overrides: { readRows: async () => rows, kill },
  });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{ status: 400, payload: { error: 'invalid_body' } }]);
  assert.deepEqual(kill.calls, []);
  assert.deepEqual(calls.diagnostics, []);
});

test('409 identity_changed for a stale expect, nothing signalled', async () => {
  const kill = spyKill();
  const rows = [agentRow(), declaredShell()];
  const { deps, calls } = stubDeps({
    body: { expect: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: 'Mon Oct 26 18:02:59 2026' } },
    overrides: { readRows: async () => rows, kill },
  });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{
    status: 409,
    payload: {
      error: 'identity_changed',
      expected: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: 'Mon Oct 26 18:02:59 2026' },
      observed: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START },
    },
  }]);
  assert.deepEqual(kill.calls, []);
  assert.equal(calls.diagnostics.length, 1);
  assert.equal(calls.diagnostics[0].details.error, 'identity_changed');
});

test('200 carries the ladder outcome, one diagnostic with the requester, auditId', async () => {
  const alive = [agentRow(), declaredShell()];
  const kill = spyKill();
  const session = sessionWith(SHELL_ENTRY);
  const { deps, calls } = stubDeps({
    session,
    // An ignored `signal` field proves the ladder is the only escalation left.
    body: { signal: 'SIGKILL' },
    overrides: {
      readRows: scriptedReads([alive, alive, []]),
      kill,
      recordSessionDiagnostic: (id, kind, details) => { calls.diagnostics.push({ id, kind, details }); return 'diag-row-1'; },
    },
  });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);

  assert.equal(calls.responses.length, 1);
  assert.equal(calls.responses[0].status, 200);
  assert.deepEqual(calls.responses[0].payload, {
    ok: true,
    taskId: 'task-1',
    target: { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START, argvHead: shellArgv(LABEL).slice(0, 200) },
    signalled: ['SIGTERM'],
    survivors: [],
    absent: false,
    auditId: 'diag-row-1',
  });
  assert.deepEqual(kill.calls, [[-SHELL_PID, 'SIGTERM']]);
  assert.deepEqual(calls.diagnostics, [{
    id: 'sess-1',
    kind: 'status-background-stopped',
    details: {
      taskId: 'task-1',
      label: LABEL,
      pid: SHELL_PID,
      pgid: SHELL_PID,
      startedAt: START,
      signalled: ['SIGTERM'],
      survivors: [],
      error: null,
      requester: {
        raw: REQUESTER_HEADER,
        user: 'alice',
        pid: 1234,
        tty: '/dev/ttys001',
        sessionId: 'sess-1',
        remoteAddress: '127.0.0.1',
        userAgent: 'curl/8',
      },
    },
  }]);
  // The CLI's next Stop removes the entry, not this route.
  assert.equal(session._statusLedger.background.get('task-1'), SHELL_ENTRY);
});

test('200 auditId is null when the diagnostic writer returns nothing', async () => {
  const alive = [agentRow(), declaredShell()];
  const { deps, calls } = stubDeps({
    overrides: { readRows: scriptedReads([alive, alive, []]), kill: spyKill() },
  });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.equal(calls.responses[0].status, 200);
  assert.equal(calls.responses[0].payload.auditId, null);
  assert.equal(calls.diagnostics.length, 1);
});

test('a resolver refusal is a 409 with its audit row and no signal', async () => {
  const rows = [agentRow(), declaredShell({ pid: SHELL_PID }), declaredShell({ pid: SECOND_SHELL_PID })];
  const kill = spyKill();
  const { deps, calls } = stubDeps({ overrides: { readRows: async () => rows, kill } });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);

  assert.deepEqual(calls.responses, [{
    status: 409,
    payload: {
      error: 'ambiguous',
      candidates: [
        { pid: SHELL_PID, pgid: SHELL_PID, startedAt: START, argvHead: shellArgv(LABEL).slice(0, 200) },
        { pid: SECOND_SHELL_PID, pgid: SECOND_SHELL_PID, startedAt: START, argvHead: shellArgv(LABEL).slice(0, 200) },
      ],
    },
  }]);
  assert.deepEqual(kill.calls, []);
  assert.deepEqual(calls.diagnostics, [{
    id: 'sess-1',
    kind: 'status-background-stopped',
    details: {
      taskId: 'task-1',
      label: LABEL,
      pid: null,
      pgid: null,
      startedAt: null,
      signalled: [],
      survivors: [],
      error: 'ambiguous',
      requester: {
        raw: REQUESTER_HEADER,
        user: 'alice',
        pid: 1234,
        tty: '/dev/ttys001',
        sessionId: 'sess-1',
        remoteAddress: '127.0.0.1',
        userAgent: 'curl/8',
      },
    },
  }]);
});

test('500 signal_failed is reported to the operator', async () => {
  const alive = [agentRow(), declaredShell()];
  const eperm = new Error('kill EPERM');
  eperm.code = 'EPERM';
  const { deps, calls } = stubDeps({
    overrides: { readRows: scriptedReads([alive, alive]), kill: () => { throw eperm; } },
  });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.deepEqual(calls.responses, [{ status: 500, payload: { error: 'signal_failed', message: 'kill EPERM' } }]);
  assert.equal(calls.diagnostics.length, 1);
  assert.equal(calls.diagnostics[0].details.error, 'signal_failed');
});

test('423 stop_in_progress while a stop for the same task is in flight', async () => {
  const alive = [agentRow(), declaredShell()];
  const kill = spyKill();
  let releaseRead;
  const firstRead = new Promise((resolve) => { releaseRead = resolve; });
  let started;
  const readStarted = new Promise((resolve) => { started = resolve; });
  let reads = 0;
  const readRows = () => {
    reads += 1;
    if (reads === 1) { started(); return firstRead; }
    if (reads === 2) return Promise.resolve(alive);
    return Promise.resolve([]);
  };
  const { deps, calls } = stubDeps({ overrides: { readRows, kill } });

  const inFlight = handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  await readStarted; // request A holds the key: it is inside the resolver now
  const second = stubDeps({ overrides: { readRows, kill } });
  await handleStopRequest(STOP_REQ, {}, PARAMS, second.deps);
  assert.deepEqual(second.calls.responses, [{ status: 423, payload: { error: 'stop_in_progress' } }]);
  assert.deepEqual(second.calls.diagnostics, []);

  releaseRead(alive);
  await inFlight;
  assert.equal(calls.responses.length, 1);
  assert.equal(calls.responses[0].status, 200);
  assert.deepEqual(kill.calls, [[-SHELL_PID, 'SIGTERM']]);

  // The key is released in `finally`, so the same task can be stopped again afterwards.
  const third = stubDeps({ overrides: { readRows: scriptedReads([alive, alive, []]), kill } });
  await handleStopRequest(STOP_REQ, {}, PARAMS, third.deps);
  assert.equal(third.calls.responses[0].status, 200);
});

test('an empty body is the normal click — no expect, TERM first', async () => {
  const alive = [agentRow(), declaredShell()];
  const kill = spyKill();
  const { deps, calls } = stubDeps({
    overrides: { readRows: scriptedReads([alive, alive, []]), kill },
  });
  await handleStopRequest(STOP_REQ, {}, PARAMS, deps);
  assert.equal(calls.responses[0].status, 200);
  assert.deepEqual(calls.responses[0].payload.signalled, ['SIGTERM']);
  assert.deepEqual(calls.responses[0].payload.survivors, []);
});
