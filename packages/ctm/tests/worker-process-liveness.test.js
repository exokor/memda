'use strict';
// ONE process-exit truth for workers. A handed-off PTY reports every exit as
// `{exitCode: null, exitSource: 'eof'}`, so nine hand-written `_exitCode == null` tests all called
// a killed worker "running". This file carries four
// evidence pins:
//   1. the predicate truth table -> test 'predicate truth table'
//   2. the single-definition scan + a fixture proving it fails -> test 'single-definition'
//   3. the meta-test: the nine reader sites agree               -> test 'meta'
//   4. exit recording + the one null-code log line              -> test 'recordSessionExit stamps ...'
// The behavioural replay of the incident lives in tests/worker-stop.test.js, the
// status/retention/repair pins in tests/delegate-worker-status-truth.test/ and
// tests/worker-retention.test/ -- each on its own suite's existing fakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const obs = require('../lib/session-create/worker-observability');
// Load the split entry first: it populates the shared state object this file reads next, exactly
// as the production parts do.
const delegateWorker = require('../lib/session-create/delegate-worker');
const split = require('../lib/session-create/delegate-worker/state');
const { stopWorkerSession } = require('../lib/session-create/worker-stop');
// The REAL resume producer,
// driven on the same live session object the REAL status producer reads.
const { createWorkerContinuation, RESUME_EXIT_WAIT_MS, exitInProgress } = require('../lib/session-create/worker-continuation');
// The real stream observer: a live worker with one assistant event reads `working` (the branch a
// report-bearing live worker falls through to), never a terminal word.
const { WorkerStreamObserver } = require('../lib/worker-turn-counter');

const ROOT = path.join(__dirname, '..');
const WORKER = 'ab12cd34-0000-4000-8000-000000000000';
const LEAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EXIT_EVENT = { exitCode: null, signal: null, exitSource: 'eof' };

// ── 1. the predicate truth table ────────────────────────────────────────────────
const COLD_PLACEHOLDER = { _restoreDeferred: true, pid: null, ptyProcess: null };
const TRUTH_TABLE = [
  { name: 'no session (null)', session: null, exited: false, running: false },
  { name: 'no session (undefined)', session: undefined, exited: false, running: false },
  { name: 'a plain object that never exited', session: {}, exited: false, running: true },
  { name: 'live: _exitCode null and nothing else', session: { agentRole: 'worker', ptyProcess: {}, _exitCode: null }, exited: false, running: true },
  { name: 'live: never stamped at all', session: { agentRole: 'worker', ptyProcess: {} }, exited: false, running: true },
  { name: 'exited 0', session: { agentRole: 'worker', _exitCode: 0 }, exited: true, running: false },
  { name: 'exited 143', session: { agentRole: 'worker', _exitCode: 143 }, exited: true, running: false },
  // The incident shape: a handed-off PTY reports a null code, and only the event says "exited".
  { name: 'exited with a NULL code (handed-off PTY)', session: { agentRole: 'worker', ptyProcess: {}, _exitCode: null, _exitSignal: null, _exitHostClosed: false, _processExited: true, _exitSource: 'eof' }, exited: true, running: false },
  { name: 'park/dsh _exited flag beside a null code', session: { agentRole: 'worker', _exitCode: null, _exited: true }, exited: true, running: false },
  { name: 'cold restore placeholder', session: COLD_PLACEHOLDER, exited: false, running: false },
  { name: 'cold restore placeholder that also exited', session: { ...COLD_PLACEHOLDER, _processExited: true }, exited: true, running: false },
];

test('predicate truth table: workerProcessExited / isWorkerProcessRunning', () => {
  for (const row of TRUTH_TABLE) {
    assert.equal(obs.workerProcessExited(row.session), row.exited, `workerProcessExited: ${row.name}`);
    assert.equal(obs.isWorkerProcessRunning(row.session), row.running, `isWorkerProcessRunning: ${row.name}`);
    // the two are exact complements once a session exists and the cold placeholder is out of the way
    if (row.session && !obs.isColdDeferredSession(row.session)) {
      assert.equal(row.running, !row.exited, `complement: ${row.name}`);
    }
  }
});

// ── 4. exit recording + the null-code log line ────────────────────────────
test('recordSessionExit stamps the code, the source and the exited flag, and logs exactly one null-code line', (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args.map((a) => String(a)).join(' ')); });

  const session = { id: WORKER, agentRole: 'worker', ptyProcess: {}, _exitCode: null };
  const returned = obs.recordSessionExit(session, { exitCode: EXIT_EVENT.exitCode, signal: EXIT_EVENT.signal, exitEvent: EXIT_EVENT });
  assert.equal(returned, session, 'the writer returns the same session (chainable)');
  assert.equal(session._exitCode, null);
  assert.equal(session._exitSignal, null);
  assert.equal(session._exitHostClosed, false);
  assert.equal(session._processExited, true);
  assert.equal(session._exitSource, 'eof');
  assert.equal(obs.isWorkerProcessRunning(session), false, 'the session is no longer running');
  assert.deepEqual(warns, ['[worker-exit] session=ab12cd34 code=null source=eof'], 'exactly one line');

  // A numeric code logs none.
  warns.length = 0;
  const coded = obs.recordSessionExit({ id: WORKER, agentRole: 'worker' }, { exitCode: 0, signal: null, exitEvent: { exitCode: 0, exitSource: 'exit' } });
  assert.equal(coded._exitCode, 0);
  assert.equal(coded._exitSource, 'exit');
  assert.deepEqual(warns, [], 'a numeric-code exit logs nothing');

  // A non-worker session with a null code logs none either (this predicate is worker-only noise).
  warns.length = 0;
  obs.recordSessionExit({ id: LEAD, agentRole: 'lead' }, { exitCode: null, exitEvent: EXIT_EVENT });
  assert.deepEqual(warns, [], 'a non-worker session never logs the worker-exit line');

  // Missing / empty event: the source is the empty string, the flag still lands, and the line
  // reads `source=none` (the shape the next incident's journal needs).
  warns.length = 0;
  const bare = obs.recordSessionExit({ id: WORKER, agentRole: 'worker' });
  assert.equal(bare._exitCode, undefined);
  assert.equal(bare._exitSignal, null);
  assert.equal(bare._exitHostClosed, false);
  assert.equal(bare._processExited, true);
  assert.equal(bare._exitSource, '');
  assert.deepEqual(warns, ['[worker-exit] session=ab12cd34 code=null source=none']);

  // hostClosed rides through (the worker_host_lost input).
  const host = obs.recordSessionExit({ id: WORKER, agentRole: 'worker' }, { exitCode: 1, exitEvent: { exitCode: 1, hostClosed: true, exitSource: 'exit' } });
  assert.equal(host._exitHostClosed, true);
  assert.equal(host._exitSignal, null);

  // Refuses nothing it cannot write, and never throws on a missing session.
  assert.equal(obs.recordSessionExit(null), null);
  assert.equal(obs.recordSessionExit(undefined, { exitCode: 0 }), undefined);
});

// ── 2. the single-definition scan ───────────────────────────────────────────────
const SCAN_DIRS = [
  path.join('lib', 'session-create'),
  path.join('lib', 'api', 'sessions'),
  path.join('server', 'parts'),
];
// The original writer census listed the adopted and create-path writers and missed the attached path's twin (lib/api/session-attach.js
// sits in `lib/api/`, not `lib/api/sessions/`), so it is named here explicitly rather than by widening
// a directory -- the scan then also fails on a raw liveness test this file would otherwise never see.
const SCAN_FILES = [path.join('lib', 'api', 'session-attach.js')];
// The one file allowed to spell the rule out.
const EXEMPT_FILE = path.join('lib', 'session-create', 'worker-observability.js');
// The escape hatch for a site that REPORTS the code rather than deciding liveness.
const MARKER = '/* exit-code report, not liveness */';
const RAW_EXIT_TEST = /_exitCode\s*(?:[!=]==?)\s*null/;

function listJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      listJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

// A simple line/block comment strip, quote-aware so `'a//b'` never eats the rest of a file.
// Every character of a comment becomes nothing but its newlines, so line numbers survive.
function stripComments(source) {
  let out = '';
  let state = 'code';
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    const n = source[i + 1];
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; i += 1; continue; }
      if (c === '/' && n === '*') { state = 'block'; i += 1; continue; }
      if (c === "'" || c === '"' || c === '`') state = c;
      out += c;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; }
      continue;
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; i += 1; continue; }
      if (c === '\n') out += c;
      continue;
    }
    // inside a string literal: keep everything, honour the escape
    if (c === '\\') { out += c + (n === undefined ? '' : n); i += 1; continue; }
    if (c === state) state = 'code';
    out += c;
  }
  return out;
}

// A violation = a raw `_exitCode` null comparison in CODE (not in a comment) on a line that does
// not carry the marker comment. Exported through this module scope so the fixture test can call it.
function scanSource(source, file) {
  const rawLines = source.split('\n');
  const codeLines = stripComments(source).split('\n');
  const violations = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (rawLines[i].includes(MARKER)) continue;
    if (!RAW_EXIT_TEST.test(codeLines[i] || '')) continue;
    violations.push({ file, line: i + 1, text: rawLines[i].trim() });
  }
  return violations;
}

function scanSources() {
  const files = SCAN_FILES.map((rel) => path.join(ROOT, rel));
  for (const dir of SCAN_DIRS) files.push(...listJsFiles(path.join(ROOT, dir)));
  const scanned = files.map((f) => ({ rel: path.relative(ROOT, f), source: fs.readFileSync(f, 'utf8') }));
  const violations = [];
  for (const { rel, source } of scanned) {
    if (rel === EXEMPT_FILE) continue;
    violations.push(...scanSource(source, rel));
  }
  const marked = [];
  for (const { rel, source } of scanned) {
    if (rel === EXEMPT_FILE) continue;
    for (const v of scanSource(source.split('\n').map((l) => l.replace(MARKER, '')).join('\n'), rel)) marked.push(v);
  }
  return { scanned, violations, marked };
}

test('single-definition: only worker-observability.js compares _exitCode with null', () => {
  const { scanned, violations, marked } = scanSources();
  assert.ok(scanned.length > 50, `the scan really walked the tree (${scanned.length} files)`);
  assert.deepEqual(
    violations,
    [],
    'a liveness site kept a hand-written _exitCode test: use isWorkerProcessRunning/workerProcessExited (or mark a REPORT line with the marker comment)',
  );
  // The escape hatch is exactly the two report lines -- never a way to hide a whole file.
  assert.deepEqual(
    marked.map((v) => v.file).sort(),
    [path.join('lib', 'session-create', 'delegate-worker', 'parts', '01-read-worker.js'), path.join('lib', 'session-create', 'delegate-worker', 'parts', '02-retire-worker.js')],
    'exactly 01-read-worker.js:665 and 02-retire-worker.js:366 carry the report marker',
  );
  assert.equal(marked.length, 2, 'the marker is on two lines, not two files');
  assert.ok(scanned.some((f) => f.rel === EXEMPT_FILE), 'the exempt file is in the scan set');
  // The attached path's shard is scanned by name (the original census missed it).
  assert.ok(scanned.some((f) => f.rel === path.join('lib', 'api', 'session-attach.js')), 'lib/api/session-attach.js is in the scan set');
  // …and the scan really reads its body, not an empty string: the same fixture property, on the real file.
  assert.ok(scanned.find((f) => f.rel === path.join('lib', 'api', 'session-attach.js')).source.includes('recordSessionExit'), 'the attached exit writer is in the scanned text');
});

test('the single-definition scan fails on a raw test and passes on the marker / a comment', () => {
  // the four comparison spellings
  for (const op of ['==', '===', '!=', '!==']) {
    assert.deepEqual(
      scanSource(`if (session._exitCode ${op} null) return 'running';\n`, 'fixture.js').map((v) => v.line),
      [1],
      `_exitCode ${op} null must fail`,
    );
  }
  // a whole line inside a comment is not code
  assert.deepEqual(scanSource('// `_exitCode == null` is not a liveness test\nconst x = 1;\n', 'fixture.js'), []);
  assert.deepEqual(scanSource('/* session._exitCode != null decides nothing */\nconst x = 1;\n', 'fixture.js'), []);
  // a trailing block comment is stripped too, so the marker -- matched on the RAW line -- is what exempts
  assert.deepEqual(scanSource('exitCode: s._exitCode == null ? null : Number(s._exitCode), /* exit-code report, not liveness */ exitSignal: s._exitSignal ?? null,\n', 'fixture.js'), []);
  // line numbers survive comment masking (a multi-line block comment keeps its newlines)
  assert.deepEqual(scanSource('/* one\ntwo */\nif (s._exitCode === null) {}\n', 'fixture.js').map((v) => v.line), [3]);
  // a `//` inside a string does not swallow the next line
  assert.deepEqual(scanSource("const u = 'a//b';\nif (s._exitCode !== null) {}\n", 'fixture.js').map((v) => v.line), [2]);
  // a marker on a DIFFERENT line does not exempt this one
  assert.deepEqual(scanSource('/* exit-code report, not liveness */\nif (s._exitCode == null) {}\n', 'fixture.js').map((v) => v.line), [2]);
  // and the report text proves what it found
  assert.equal(scanSource('if (s._exitCode == null) {}\n', 'fixture.js')[0].file, 'fixture.js');
});

// ── 3. the meta-test: the nine reader sites agree ─────────────────────────────────────────
test('meta: every liveness site agrees that a null-code exited worker is not running (all nine sites)', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const exited = {
    id: WORKER, agentRole: 'worker', _workerAlias: 'route-x',
    ptyProcess: { kill() { throw new Error('a process that already exited must never be signalled'); } },
    _exitCode: null, _exitSignal: null, _exitHostClosed: false, _processExited: true, _exitSource: 'eof',
  };
  const live = { id: WORKER, agentRole: 'worker', _exitCode: null, ptyProcess: {} };

  // The shared pair: the predicate module itself.
  assert.equal(obs.workerProcessExited(exited), true);
  assert.equal(obs.isWorkerProcessRunning(exited), false);
  assert.equal(obs.isWorkerProcessRunning(live), true);

  // The delegate-worker wiring (init/01.js, the shape isColdDeferredSession already used): the
  // parts' `S` carries the SAME functions, never a copy.
  assert.equal(split.workerProcessExited, obs.workerProcessExited);
  assert.equal(split.isWorkerProcessRunning, obs.isWorkerProcessRunning);
  assert.equal(split.isWorkerProcessRunning(exited), false);

  // probeCachedFileState: the file probe of an exited session is never cached on it.
  const readPresence = () => ({ reportPresent: false });
  obs.probeCachedFileState(exited, () => 1, readPresence);
  assert.equal(exited._workerFileProbe, undefined, 'an exited session never stores a file probe');
  const liveProbe = { id: WORKER, agentRole: 'worker', ptyProcess: {}, _exitCode: null };
  obs.probeCachedFileState(liveProbe, () => 1, readPresence);
  assert.deepEqual(liveProbe._workerFileProbe, { at: 1, reportPresent: false });

  // worker-boot-retire: an exited survivor is skipped before any probe, and never latched.
  assert.equal(await delegateWorker.retireSurvivingWorker(exited, { ctm_session_id: WORKER, generation: 1 }), 'skipped');
  assert.equal(exited._survivorRetired, undefined, 'the survivor latch is never set for an exited session');

  // worker-stop: the terminal-row branch reports process_stopped:false and never signals
  // (the session's own kill() throws, so any signal would fail this test loudly).
  const wdeps = {
    dbModule: {
      getWorkerSession: (id) => (id === WORKER ? { ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 2, terminal_at: '2026-11-19T17:58:00.000Z', terminal_status: 'report_ready', launch_json: '{}', runtime_json: '{}' } : null),
      updateWorkerSession: () => true,
    },
    getSession: (id) => (id === WORKER ? exited : { id: LEAD, cwd: '/tmp', cmd: 'claude' }),
    oauthProxySupervisor: { stopWorkerBudget: async () => ({ accepted: true }) },
  };
  const stopped = await stopWorkerSession(WORKER, { mode: 'now', parentAgentSessionId: LEAD }, wdeps, {
    resolveParent: (_deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }),
  });
  assert.equal(stopped.code, 'already_terminal');
  assert.equal(stopped.process_stopped, false, 'the stop verb agrees the process is not alive');

  // The other sites are driven behaviourally by their own suites (tests/worker-stop.test.js,
  // tests/delegate-worker-status-truth.test/init/03.js and
  // tests/worker-retention.test/init/03.js). What cannot be called from here is pinned
  // at the source: each site names the shared predicate, and none keeps its own test.
  const SITES = [
    ['lib/session-create/worker-continuation.js', /isWorkerProcessRunning\(liveSession\)/, 'resume gate'],
    ['lib/session-create/worker-stop.js', /isAlive\(session\)[\s\S]{0,80}isWorkerProcessRunning\(session\)/, 'stop liveness'],
    ['lib/session-create/delegate-worker/parts/01-read-worker.js', /const alive = S\.isWorkerProcessRunning\(session\)/, 'status alive'],
    ['lib/session-create/delegate-worker/parts/01-read-worker.js', /S\.workerProcessExited\(session\)/, 'exit replay'],
    ['lib/session-create/delegate-worker/parts/02-retire-worker.js', /S\.isWorkerProcessRunning\(session\)/, 'retention hide'],
    ['lib/session-create/delegate-worker/parts/02-retire-worker.js', /S\.workerProcessExited\(session\)/, 'read repair'],
    ['lib/session-create/worker-boot-retire.js', /workerProcessExited\(session\)/, 'boot survivor'],
    ['lib/api/sessions/parts/01-functions.js', /workerProcessExited\(currentWorker\)/, 'worker_terminal route'],
    ['server/parts/53-restore-task.js', /recordSessionExit\(session,/, 'adopted exit writer'],
    ['lib/session-create/response.js', /recordSessionExit\(runtime\.session,/, 'create-path exit writer'],
    ['lib/session-create/response.js', /runtime\.session\._processExited = true/, 'later create-path stamp'],
    ['lib/api/session-attach.js', /recordSessionExit\(session, \{ exitCode, signal, exitEvent \}\)/, 'attached-path exit writer'],
    ['lib/api/session-attach.js', /session\._processExited = true/, 'later attached-path stamp'],
  ];
  for (const [file, pattern, site] of SITES) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(source, pattern, `${site} must read the one predicate (${file})`);
    assert.deepEqual(
      scanSource(source, file),
      [],
      `${site} must not keep its own _exitCode test (${file})`,
    );
  }
});

// ── 5. the attached path's exit writer, driven for real (every exit-recording site) ──────────
// lib/api/session-attach.js is the twin of response.js's create path (the original census missed it):
// its onExit handler used to stamp `_exitCode`/`_exitSignal` and nothing else, so a handed-off PTY's
// null-code exit there left the worker reading as "running" to all nine readers. The REAL handler
// body is sliced out of the module and run with stubbed collaborators -- never a copy of the rule.
function buildAttachedOnPtyExit() {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'api', 'session-attach.js'), 'utf8');
  const start = src.indexOf('ptyProcess.onExit(async (exitEvent) => {');
  assert.ok(start > 0, 'the attached onExit handler moved -- update the slice markers');
  // Cut just before the handler's own `const isWorkerSession = ...`, i.e. after BOTH exit writers:
  // the record and the later unconditional stamp it mirrors from response.js.
  const endMarker = "        const isWorkerSession = session.agentRole === 'worker';";
  const endIdx = src.indexOf(endMarker, start);
  assert.ok(endIdx > start, 'the attached handler\'s later stamp moved -- update the slice markers');
  const slice = `${src.slice(start, endIdx)}      });\n`;
  // `flushOutput2`/`_flushSb2`/`attachedPtyDataHandler` are closure values of the real handler (declared
  // above the slice); `ptyProcess` is the object the handler is installed on. `require` never resolves:
  // the slice's only require is on the non-worker branch, which a tokenless worker never takes.
  const body = `let outputFlushTimer2 = null; let _sb2Timer = null;
    const flushOutput2 = () => {}; const _flushSb2 = () => {};
    const attachedPtyDataHandler = () => {};
    let exitHandler = null;
    const ptyProcess = { onExit: (fn) => { exitHandler = fn; } };
${slice}    return exitHandler;`;
  // A plain Function: the slice installs an ASYNC handler but does not itself await at the top level.
  // `recordSessionExit` is this module's OWN top-level binding (lib/api/session-attach.js is not a split
  // shard), so it arrives as a parameter -- the real writer, exactly the function production calls.
  return new Function('_deps', 'session', 'tabId', 'recordSessionExit', body);
}

function attachedDeps(overrides = {}) {
  return {
    sessionInputAuthority: { observeProvider: () => {} },
    _forceFlowResume: () => {},
    _executeGeometryRevokeGraceForSession: () => {},
    _isShuttingDown: false,
    oauthProxySupervisor: { revokeWorkerToken: async () => {} },
    delegateWorker: {
      releaseAdmissionOnExit: () => {},
      retireWorkerOnExit: () => {},
      releaseWorkerCredential: () => {},
    },
    ...overrides,
  };
}

test('attached-path exit writer: a null-code exit leaves the worker not running and logs ONE line', async (t) => {
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args.map((a) => String(a)).join(' ')); });

  const session = { id: WORKER, agentRole: 'worker', ptyProcess: {} };
  const handler = buildAttachedOnPtyExit()(attachedDeps(), session, WORKER, obs.recordSessionExit);
  assert.equal(typeof handler, 'function', 'the slice really installed an exit handler');
  await handler(EXIT_EVENT);

  assert.equal(obs.workerProcessExited(session), true, 'the attached path records the exit');
  assert.equal(session._exitCode, null);
  assert.equal(session._exitSignal, null);
  assert.equal(session._exitSource, 'eof');
  assert.equal(session._exitHostClosed, false);
  assert.equal(obs.isWorkerProcessRunning(session), false, 'the incident shape: the worker is not running');
  assert.deepEqual(warns, ['[worker-exit] session=ab12cd34 code=null source=eof'], 'one line per EXIT, not one per writer');

  // The early-return window (a shutdown-time exit) still recorded before it returned -- that is why
  // the record sits above `if (_deps._isShuttingDown) return;`.
  const duringShutdown = { id: WORKER, agentRole: 'worker', ptyProcess: {} };
  await buildAttachedOnPtyExit()(attachedDeps({ _isShuttingDown: true }), duringShutdown, WORKER, obs.recordSessionExit)(EXIT_EVENT);
  assert.equal(obs.isWorkerProcessRunning(duringShutdown), false, 'a shutdown-time exit is still an exit');
  assert.equal(duringShutdown._processExited, true);

  // A numeric-code exit on the same path records the code and logs nothing.
  warns.length = 0;
  const coded = { id: WORKER, agentRole: 'worker', ptyProcess: {} };
  await buildAttachedOnPtyExit()(attachedDeps(), coded, WORKER, obs.recordSessionExit)({ exitCode: 143, signal: null, exitSource: 'exit' });
  assert.equal(coded._exitCode, 143);
  assert.equal(obs.isWorkerProcessRunning(coded), false);
  assert.deepEqual(warns, [], 'a numeric-code exit logs no worker-exit line');

  // The same null code with NO exit event is still a live worker (the predicate is not a
  // null-code test).
  const live = { id: WORKER, agentRole: 'worker', ptyProcess: {} };
  assert.equal(obs.isWorkerProcessRunning(live), true);
});

// ── 6. a finished worker is resumable at once ───────────────────────────────────────
// The fixture is real-producer end to end: getWorkerStatus (the producer) and resumeWorkerSession
// (the gate) are the production functions; only the deps they read are fakes, exactly the shape
// tests/worker-stop.test.js uses for its continuation world.
const TERMINAL_STATUSES = ['report_ready', 'exited', 'failed'];
const REPORT_BODY = 'verdict noted\n\nlib/x.js:3 — the criterion is not met\n';

function writeReportFile(reportPath) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, REPORT_BODY);
}

// A genuinely LIVE worker: one assistant event, no terminal, no exit — `getWorkerStatus` reads it
// `working` and `isWorkerProcessRunning` is true.
function liveWorkerSession() {
  const observer = new WorkerStreamObserver({ agent: 'claude' });
  observer.feed(`${JSON.stringify({ type: 'assistant', message: { id: 'm1' } })}\n`);
  return { id: WORKER, agentRole: 'worker', _exitCode: null, ptyProcess: {}, _workerTurnCounter: observer };
}

function makeResumeWorld(t, { row = {}, session: sessionInit, resumeExitWaitMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpl-resume-'));
  t.after(() => { const s = session; if (s && s._progressGuard) s._progressGuard.stop(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, 'brief\n');
  const reportPath = path.join(dir, 'worker-reports', `${WORKER}.md`);
  let session = sessionInit || liveWorkerSession();
  let workerRow = {
    ctm_session_id: WORKER, parent_ctm_session_id: LEAD, generation: 1,
    agent: 'claude', route_alias: 'glm-route', model: 'glm-model',
    terminal_at: '', terminal_status: '',
    report_path: reportPath,
    launch_json: JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', workerProfile: 'legacy',
      route: 'glm-route', model: 'glm-model', briefPath, renderedBriefPath: briefPath,
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
    ...row,
  };
  const deps = {
    getDataDir: () => dir,
    dbModule: {
      getWorkerSession: (id) => (id === WORKER ? workerRow : null),
      getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title', agent_role: 'worker' }),
      updateWorkerSession: (_id, patch) => { workerRow = { ...workerRow, ...patch }; return true; },
    },
    getSession: (id) => (id === WORKER ? session : id === LEAD ? { id: LEAD, cwd: dir } : null),
    oauthProxySupervisor: { isRunning: () => true, mintWorkerToken: async () => 'fresh-token', revokeWorkerToken: async () => {} },
    oauthProxyPort: () => 3999,
    resolveTranscriptSource: async () => ({ state: 'plain' }),
    readTranscriptHead: async () => '{}',
    destroySession: async () => { session = null; return true; },
    createSession: async (options) => { session = { id: WORKER, ...options }; return session; },
  };
  const helpers = {
    resolveParent: (_deps, input) => ({ parent_ctm_session_id: input, parent_resolution: 'live' }),
    resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://proxy.invalid', workerCapabilities: [] }),
    waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
    reportPathForSession: () => reportPath,
    lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${WORKER}.last.md`),
    resolveWorkerLaunchParams: () => ({ cmd: 'claude', args: [], env: {} }),
    tokenTtlMs: 60000,
  };
  const continuation = createWorkerContinuation({
    getDeps: () => deps, admission: { admit: () => ({ ok: true }) }, helpers,
    ...(resumeExitWaitMs === undefined ? {} : { resumeExitWaitMs }),
  });
  return {
    dir, deps, helpers, reportPath,
    getRow: () => workerRow,
    getSession: () => session,
    status: () => delegateWorker.getWorkerStatus(WORKER),
    resume: (opts = {}) => continuation.resumeWorkerSession(WORKER, { message: 'carry on', clientMessageId: 'client-wpl-1', parentAgentSessionId: LEAD, ...opts }),
  };
}

test('a live worker with a report is NOT terminal, and the resume after its exit is accepted', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t);
  writeReportFile(w.reportPath);
  delegateWorker.configure(w.deps);

  // The invariant: a LIVE payload never carries a terminal status word.
  const live = w.status();
  assert.equal(live.report_present, true, 'the report file is still visible on a live worker');
  assert.equal(live.report_provisional, true, 'a report on a live process is interim');
  assert.ok(!TERMINAL_STATUSES.includes(live.status), `a live worker's status must not be terminal, got ${live.status}`);
  assert.equal(live.report_source, 'report', 'the report source is still selected while alive');
  assert.equal(live.report_citation_rows, 1, 'the citation count is still taken while alive');
  assert.equal(live.report_chars, REPORT_BODY.length, 'the char count is still taken while alive');

  // The general agreement invariant: a terminal status word ⇒ resume is not refused `worker_busy`.
  const whileLive = await w.resume();
  if (TERMINAL_STATUSES.includes(live.status)) {
    assert.notEqual(whileLive.code, 'worker_busy', 'a terminal status word must agree with a resumable worker');
  }

  // The process exits: the status word becomes terminal AND the very next resume is accepted.
  obs.recordSessionExit(w.getSession(), { exitCode: 0, exitEvent: { exitCode: 0, exitSource: 'exit' } });
  const exited = w.status();
  assert.equal(exited.status, 'report_ready');
  assert.equal(exited.report_present, true);
  assert.equal(exited.report_provisional, false, 'a final status is never provisional');
  const after = await w.resume();
  assert.equal(after.accepted, true, `an exited worker is resumable at once: ${JSON.stringify(after)}`);
  assert.notEqual(after.code, 'worker_busy');
});

test('for a live worker with a report the payload differs from the exited twin ONLY in status and report_provisional', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t);
  writeReportFile(w.reportPath);
  delegateWorker.configure(w.deps);
  const livePayload = w.status();

  // The exited TWIN is the SAME session object (same row, same report file, same deps): only
  // `_processExited` moves, which takes the report branch the BASE code always took. Its report_*
  // fields are therefore exactly the ones the base behaviour computed for the live worker, so
  // equality between the two payloads is "every other field is byte-identical".
  obs.recordSessionExit(w.getSession(), { exitCode: null, signal: null, exitEvent: { exitCode: null, exitSource: 'eof' } });
  const exitedPayload = w.status();
  assert.equal(exitedPayload.status, 'report_ready');

  const diff = [...new Set([...Object.keys(livePayload), ...Object.keys(exitedPayload)])]
    .filter((key) => JSON.stringify(livePayload[key]) !== JSON.stringify(exitedPayload[key]));
  assert.deepEqual(diff.sort(), ['report_provisional', 'status'], 'only the status word (and its alive-derived provisional flag) may move');
  assert.equal(livePayload.status, 'working');
  // The report fields, explicitly, as the base behaviour produced them.
  assert.deepEqual(
    {
      report_present: livePayload.report_present, report_provisional: livePayload.report_provisional,
      report_source: livePayload.report_source, report_superseded: livePayload.report_superseded,
      report_text: livePayload.report_text, report_citation_rows: livePayload.report_citation_rows,
      report_chars: livePayload.report_chars,
    },
    {
      report_present: true, report_provisional: true, report_source: 'report', report_superseded: null,
      report_text: '', report_citation_rows: 1, report_chars: REPORT_BODY.length,
    },
  );
});

test('an exited worker with a report still reads report_ready with the same fields', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t, { session: { id: WORKER, agentRole: 'worker', _exitCode: 0, ptyProcess: {}, _processExited: true, _exitSource: 'exit' } });
  writeReportFile(w.reportPath);
  delegateWorker.configure(w.deps);
  const status = w.status();
  assert.equal(status.status, 'report_ready');
  assert.equal(status.report_present, true);
  assert.equal(status.report_provisional, false);
  assert.equal(status.report_source, 'report');
  assert.equal(status.report_citation_rows, 1);
  assert.equal(status.report_chars, REPORT_BODY.length);
});

test('a stop already under way is waited out and the resume is accepted when the exit lands', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t);
  writeReportFile(w.reportPath);
  const session = w.getSession();
  session._killReason = 'worker_lead_stop'; // what killSessionProcess sets (lib/session-class.js:58)
  // The clock is FAKE (mock.timers + Date), so the wait is proved by the exit event and not by a
  // measured duration: nothing advances unless this test ticks, so a wait that ended on its own
  // timer -- or a sleep in place of the exit wait -- cannot produce the result below.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  setTimeout(() => {
    obs.recordSessionExit(session, { exitCode: null, signal: null, exitEvent: { exitCode: null, exitSource: 'eof' } });
  }, 200);

  const started = Date.now();
  const pending = w.resume();
  await new Promise((resolve) => setImmediate(resolve)); // the resume reaches its wait
  t.mock.timers.tick(200); // the exit lands
  const result = await pending;
  assert.equal(result.accepted, true, `stop-then-resume must be accepted: ${JSON.stringify(result)}`);
  assert.notEqual(result.code, 'worker_busy');
  assert.equal(Date.now() - started, 200, 'the wait returned ON the exit event, not on the 5000 ms bound');
});

test('an exit in progress that never lands is refused worker_busy with waited_ms == the bound', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t, { resumeExitWaitMs: 150 });
  writeReportFile(w.reportPath);
  w.getSession()._killReason = 'worker_lead_stop';
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  const started = Date.now();
  const pending = w.resume();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(150); // the bound expires with NO exit event
  const result = await pending;
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_busy');
  assert.equal(result.retryable, true);
  assert.equal(result.waited_ms, 150, 'waited_ms reports the bound the resume actually waited');
  assert.equal(Date.now() - started, 150, 'the wait was bounded, and it is the exit that can end it early');
});

test('a genuinely working worker is refused at once, with no waited_ms', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t); // no kill reason, no stop record, row not terminal, observer not terminal
  writeReportFile(w.reportPath);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  const started = Date.now();
  // No tick: a resume that waited here could never settle (its timer is the fake clock's), so the
  // refusal is proved immediate without a measured duration.
  const result = await w.resume();
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_busy');
  assert.equal(Object.hasOwn(result, 'waited_ms'), false, 'no wait happened, so no waited_ms');
  assert.equal(Date.now(), started, 'the refusal is immediate: the clock never advanced');
});

test('whenProcessExited resolves every waiter on one exit, true when already exited, false on timeout with nothing left behind', async () => {
  assert.equal(typeof obs.whenProcessExited, 'function', 'the one exit primitive is exported');
  assert.equal(RESUME_EXIT_WAIT_MS, 5000, 'the bound is DEFAULT_KILL_TIMEOUT_MS (3000) + 2000');

  const session = { id: WORKER, agentRole: 'worker', ptyProcess: {} };
  const waiters = [];
  for (let i = 0; i < 100; i += 1) waiters.push(obs.whenProcessExited(session, 5000));
  assert.equal(session._processExitWaiters.length, 100, 'every waiter registered on the one session');
  obs.recordSessionExit(session, { exitCode: 0, exitEvent: { exitCode: 0, exitSource: 'exit' } });
  assert.deepEqual(await Promise.all(waiters), new Array(100).fill(true), 'one exit resolves all 100');
  assert.equal(session._processExitWaiters, undefined, 'the waiter array is drained and deleted');

  // Already exited resolves true, synchronously on the next tick.
  assert.equal(await obs.whenProcessExited(session, 5000), true);

  // The timeout path: false, the waiter is removed, and the timer is UNREF'd -- it can never hold
  // the event loop open for a status wait. `hasRef()` is read on the timer the primitive itself
  // created (captured here), never on a process-wide timer count, which any earlier test can shift.
  const fresh = { id: WORKER, agentRole: 'worker', ptyProcess: {} };
  const realSetTimeout = globalThis.setTimeout;
  const created = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const timer = realSetTimeout(fn, ms, ...rest);
    created.push(timer);
    return timer;
  };
  let threw = null;
  try {
    const pending = obs.whenProcessExited(fresh, 20);
    assert.equal(fresh._processExitWaiters.length, 1, 'the waiter is registered while it waits');
    assert.equal(await pending, false, 'the timeout path resolves false');
  } catch (error) { threw = error; } finally { globalThis.setTimeout = realSetTimeout; }
  if (threw) throw threw;
  assert.equal(created.length, 1, 'the primitive armed exactly one timer');
  assert.equal(created[0].hasRef(), false, 'the timer is unref\'d: it never keeps the event loop open');
  assert.equal(fresh._processExitWaiters, undefined, 'the waiter is removed on timeout');
});

test('a terminal stamp written WHILE the resume waits is not lost — the resume re-reads the row it writes', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t);
  writeReportFile(w.reportPath);
  const session = w.getSession();
  session._killReason = 'worker_lead_stop'; // an exit is already under way, so the resume parks on the event
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  setTimeout(() => {
    // The exit handler runs DURING the wait and writes the row the way markWorkerTerminal does
    // (02-retire-worker.js:329 -> updateWorkerSession(..., { expectedGeneration })): a FRESH
    // runtime_json carrying this generation's terminal stamp. The resume's own write must not
    // resurrect the runtime it read before the wait and erase this.
    const live = JSON.parse(w.getRow().runtime_json);
    w.deps.dbModule.updateWorkerSession(WORKER, {
      terminal_at: new Date().toISOString(), terminal_status: 'report_ready',
      runtime_json: JSON.stringify({ ...live, event_receipts: [{ id: 'stamped-during-the-wait', state: 'terminal' }] }),
    });
    obs.recordSessionExit(session, { exitCode: null, signal: null, exitEvent: { exitCode: null, exitSource: 'eof' } });
  }, 200);

  const pending = w.resume();
  await new Promise((resolve) => setImmediate(resolve)); // the resume reaches its wait
  t.mock.timers.tick(200); // the exit (and its row write) lands
  const result = await pending;
  assert.equal(result.accepted, true, `the waited-out resume is accepted: ${JSON.stringify(result)}`);
  const written = JSON.parse(w.getRow().runtime_json);
  assert.ok(Array.isArray(written.event_receipts) && written.event_receipts.some((item) => item.id === 'stamped-during-the-wait'),
    `a stamp written during the wait must survive the resume's write, got ${JSON.stringify(written.event_receipts)}`);
  assert.equal(written.generation, 2, 'the resume still advanced the generation');
});

test('generation scope: a stop record left by an EARLIER generation is not an exit in progress', async (t) => {
  t.mock.method(console, 'warn', () => {});
  // Both writers stamp the generation they stopped and neither is cleared by a resume
  // (worker-stop.js:163,177 / model-proxy/request-budget.js:409), so a generation-1 record must not
  // make a WORKING generation-2 worker look mid-exit.
  const working = liveWorkerSession();
  const stale = { leadStop: { type: 'stop', kind: 'worker_lead_stop', generation: 1, mode: 'now' }, requestBudget: { stop: { type: 'stop', generation: 1, kind: 'budget_exhausted' } } };
  assert.equal(exitInProgress(working, stale, false, 2), false, 'a stale-generation stop record is not an exit in progress');
  assert.equal(exitInProgress(working, { leadStop: { generation: 2 } }, false, 2), true, 'the SAME record of this generation still is');
  assert.equal(exitInProgress(working, { requestBudget: { stop: { generation: 2 } } }, false, 2), true, 'and so is the budget stop of this generation');
  assert.equal(exitInProgress(working, { requestBudget: { stop: { generation: 2 } } }, false, 3), false, 'a budget stop of the PREVIOUS generation is not');

  const w = makeResumeWorld(t, {
    row: { generation: 2, runtime_json: JSON.stringify({ generation: 2, ...stale }) },
  });
  writeReportFile(w.reportPath);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const started = Date.now();
  // No tick: a resume that waited here could never settle (its timer is the fake clock's), so the
  // immediate refusal is proved without a measured duration.
  const result = await w.resume();
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_busy');
  assert.equal(Object.hasOwn(result, 'waited_ms'), false, 'no wait happened, so no waited_ms');
  assert.equal(Date.now(), started, 'the refusal is immediate: the clock never advanced');
});

test('generation scope: a stop record OF the current generation is still waited out', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const w = makeResumeWorld(t, {
    row: { generation: 2, runtime_json: JSON.stringify({ generation: 2, leadStop: { type: 'stop', kind: 'worker_lead_stop', generation: 2, mode: 'now' } }) },
  });
  writeReportFile(w.reportPath);
  const session = w.getSession();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  setTimeout(() => {
    obs.recordSessionExit(session, { exitCode: null, signal: null, exitEvent: { exitCode: null, exitSource: 'eof' } });
  }, 200);

  const started = Date.now();
  const pending = w.resume();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(200);
  const result = await pending;
  assert.equal(result.accepted, true, `this generation's own stop record still waits: ${JSON.stringify(result)}`);
  assert.equal(Date.now() - started, 200, 'the wait returned ON the exit event, not on the bound');
});

