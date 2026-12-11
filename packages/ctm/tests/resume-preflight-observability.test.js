'use strict';
// Resume-preflight observability. `_notifyResumePreflightFailure` must emit ONE correlated
// console.warn line and ONE `session_diagnostics` row (via recordSessionDiagnostic) for every
// blocked preflight — the interactive (ws present) and deferred/boot (ws=null) paths alike — so
// diagnosing a resume-block incident never again requires correlating an unrelated log line.
// Same vm-sandbox source-slice harness as tests/resume-restore-quarantine.test.js (see that
// file's header for why server.js can't be require()'d directly).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// SERVER_PATH is the split loader; the constants and functions sliced below live in the
// pre-split program it composes. SERVER_PATH stays the extractFunctionSource namespace hint.
const server = readLogicalSource('packages/ctm/server.js');

const WARN_RE = /^\[resume-preflight\] session=[0-9a-f]{8} agent=\S+ code=\S+ resumeId=(\S{8}|-) deterministic=(true|false) — /;

function loadNotifyApi({ diagnosticCalls }) {
  const ctx = {
    console,
    process: { env: {} },
    sessions: new Map(),
    _recordRuntimeSessionLifecycle() {},
    _wsSend: (ws, payload) => ws.send(payload),
    resumeBlockedWire: require('../lib/resume-blocked-wire').resumeBlockedWire,
    normalizeStoreTurns: require('../lib/resume-blocked-wire').normalizeStoreTurns,
    // The rung-wire builder moved out of server.js into lib/resume-blocked-wire.js; the
    // server now imports it, so the sandbox injects the real function instead of slicing
    // server.js (which no longer defines it).
    resumeBlockedRungWire: require('../lib/resume-blocked-wire').resumeBlockedRungWire,
    // markSessionResumeBlocked now writes its own `resume-blocked-set` diagnostic through this
    // one payload builder; the sandbox injects the real function.
    resumeBlockSetDetails: require('../lib/resume-blocked-wire').resumeBlockSetDetails,
    // `_resumeOriginFor` moved to lib/resume-origin-facts.js (it is the rule the record fields and
    // the transcripts route share); inject the real function instead of extracting it from server.js.
    resumeOriginFor: require('../lib/resume-origin-facts').resumeOriginFor,
    // The db-backed record fields (origin host + peer + transcript state) are covered against a real
    // cloned DB in tests-integration/coding-agent-models.test.js; this vm sandbox has no database at all, so
    // the merge is stubbed to its no-database result -- exactly what the real function returns here.
    resumeOriginRecordFields: (sessionId, info) => ({
      origin: (info && info.origin) || 'unknown',
      originHostname: String((info && info.originHostname) || ''),
      originIsPeer: (info && info.originIsPeer) === true,
      transcriptState: (info && info.transcriptState) || 'unknown',
    }),
    recordSessionDiagnostic: (sessionId, event, details) => {
      diagnosticCalls.push({ sessionId, event, details });
      return null;
    },
  };
  const combined = [
    'const _resumeBlockedSessions = new Map();',
    server.match(/const _DETERMINISTIC_PREFLIGHT_CODES = new Set\(\[[\s\S]*?\]\);/)[0],
    extractFunctionSource(server, '_resumeOriginForSession', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'clearSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'getSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, 'isSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_isDeterministicPreflightFailure', { kind: 'function', sourcePath: SERVER_PATH }).text,
    extractFunctionSource(server, '_notifyResumePreflightFailure', { kind: 'function', sourcePath: SERVER_PATH }).text,
    'this._api = { markSessionResumeBlocked, getSessionResumeBlocked, isSessionResumeBlocked, _notifyResumePreflightFailure };',
  ].join('\n');
  vm.runInNewContext(combined, ctx);
  return ctx._api;
}

function fakeWs() {
  const sent = [];
  return { sent, send: (raw) => sent.push(JSON.parse(raw)) };
}

function captureWarn() {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.join(' ')); };
  return { lines, restore: () => { console.warn = original; } };
}

test('_notifyResumePreflightFailure: ws path logs a correlated warn line and records one diagnostic row', () => {
  const diagnosticCalls = [];
  const api = loadNotifyApi({ diagnosticCalls });
  const ws = fakeWs();
  const capture = captureWarn();
  try {
    api._notifyResumePreflightFailure('a1b2c3d4-session', ws, 'codex', {
      ok: false, code: 'missing_codex_rollout', message: 'nope', resumeId: 'thread-1234abcd', deterministic: true,
    });
  } finally {
    capture.restore();
  }

  assert.strictEqual(capture.lines.length, 1);
  assert.match(capture.lines[0], WARN_RE);
  assert.ok(capture.lines[0].includes('agent=codex'));
  assert.ok(capture.lines[0].includes('code=missing_codex_rollout'));
  assert.ok(capture.lines[0].includes('resumeId=thread-1'));
  assert.ok(capture.lines[0].includes('deterministic=true'));

  // A deterministic preflight now also writes its own `resume-blocked-set` attribution
  // row from inside markSessionResumeBlocked, so exactly two rows — and the preflight row's own
  // content is asserted unchanged below.
  assert.strictEqual(diagnosticCalls.length, 2);
  assert.deepStrictEqual(diagnosticCalls.map((row) => row.event), ['resume-preflight-blocked', 'resume-blocked-set']);
  assert.deepStrictEqual(diagnosticCalls.find((row) => row.event === 'resume-blocked-set'), {
    sessionId: 'a1b2c3d4-session',
    event: 'resume-blocked-set',
    details: { site: 'preflight', code: 'missing_codex_rollout', deterministic: true, storeHuman: 0, rung: '' },
  });
  const call = diagnosticCalls.find((row) => row.event === 'resume-preflight-blocked');
  assert.strictEqual(call.sessionId, 'a1b2c3d4-session');
  assert.strictEqual(call.event, 'resume-preflight-blocked');
  assert.strictEqual(call.details.code, 'missing_codex_rollout');
  assert.strictEqual(call.details.resumeId, 'thread-1');
  assert.strictEqual(call.details.agentType, 'codex');
  assert.strictEqual(call.details.deterministic, true);
  assert.strictEqual(call.details.hasWs, true);
});

test('_notifyResumePreflightFailure: ws=null (boot/deferred path) still logs and records, with hasWs:false', () => {
  const diagnosticCalls = [];
  const api = loadNotifyApi({ diagnosticCalls });
  const capture = captureWarn();
  try {
    api._notifyResumePreflightFailure('deadbeef-boot123', null, 'claude', {
      ok: false, code: 'missing_claude_transcript', message: 'gone', resumeId: 'abcdef1234567890', deterministic: true,
    });
  } finally {
    capture.restore();
  }

  assert.strictEqual(capture.lines.length, 1);
  assert.match(capture.lines[0], WARN_RE);
  assert.ok(capture.lines[0].includes('agent=claude'));
  assert.ok(capture.lines[0].includes('code=missing_claude_transcript'));
  assert.ok(capture.lines[0].includes('resumeId=abcdef12'));
  assert.ok(capture.lines[0].includes('deterministic=true'));

  // The boot/deferred path is attributed too — the preflight row AND its block site.
  assert.strictEqual(diagnosticCalls.length, 2);
  assert.deepStrictEqual(diagnosticCalls.map((row) => row.event), ['resume-preflight-blocked', 'resume-blocked-set']);
  assert.deepStrictEqual(diagnosticCalls.find((row) => row.event === 'resume-blocked-set').details,
    { site: 'preflight', code: 'missing_claude_transcript', deterministic: true, storeHuman: 0, rung: '' });
  const call = diagnosticCalls.find((row) => row.event === 'resume-preflight-blocked');
  assert.strictEqual(call.sessionId, 'deadbeef-boot123');
  assert.strictEqual(call.event, 'resume-preflight-blocked');
  assert.strictEqual(call.details.hasWs, false);
  assert.strictEqual(call.details.deterministic, true);
});

test('_notifyResumePreflightFailure: a result with no resumeId logs resumeId=- and records resumeId:""', () => {
  const diagnosticCalls = [];
  const api = loadNotifyApi({ diagnosticCalls });
  const ws = fakeWs();
  const capture = captureWarn();
  try {
    api._notifyResumePreflightFailure('cafebabe-noresumeid', ws, 'claude', {
      ok: false, code: 'spawn_eagain', message: 'try again',
    });
  } finally {
    capture.restore();
  }

  assert.strictEqual(capture.lines.length, 1);
  assert.match(capture.lines[0], WARN_RE);
  assert.ok(capture.lines[0].includes('resumeId=-'));
  assert.ok(capture.lines[0].includes('deterministic=false'));

  assert.strictEqual(diagnosticCalls.length, 1);
  assert.strictEqual(diagnosticCalls[0].details.resumeId, '');
  assert.strictEqual(diagnosticCalls[0].details.deterministic, false);
  assert.strictEqual(diagnosticCalls[0].details.hasWs, true);
});

// ---- Every resume block names its site.
// Block-scoped so its harness names shadow, never collide with, the preflight harness above.
{
  //
  // The incident this instrument answers: a resume-blocked card was on screen and nothing in the ring
  // said where it came from — four sites set or replayed a block and wrote no row at all. So the test
  // has three jobs:
  //   1. A SOURCE SCAN: every `markSessionResumeBlocked(` call in the three files that can set a
  //      block must pass a site literal from the known set, and the scan must demonstrably bite (a
  //      synthetic two-argument call is reported). A new silent site therefore fails this test.
  //   2. BEHAVIOUR: the real `markSessionResumeBlocked` body (sliced out of server.js and run in
  //      a vm sandbox) writes exactly one `resume-blocked-set` diagnostic through `resumeBlockSetDetails`.
  //      The one site that never goes through it — the deferred-restore replay — is pinned by source.
  //   3. CLIENT: rendering a card and clicking a button produce the two `client-diag` frames the
  //      server stores as `client-resume-blocked-card` / `client-resume-blocked-action`.
  //
  // Same vm-sandbox source-slice harness as tests/resume-restore-quarantine.test.js and
  // tests/resume-blocked-overlay.test.js (see either file's header for why server.js and the dashboard
  // client cannot simply be require()'d).

  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const test = require('node:test');
  const vm = require('node:vm');

  const { extractFunctionSource } = require('./helpers/source-slice');
  const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
  const { normalizeStoreTurns, resumeBlockSetDetails } = require('../lib/resume-blocked-wire');
  const { resumeOriginFor } = require('../lib/resume-origin-facts');

  const ROOT = path.join(__dirname, '..');
  const SERVER_PATH = path.join(ROOT, 'server.js');
  const RESPONSE_PATH = path.join(ROOT, 'lib', 'session-create', 'response.js');
  const GATE_PATH = path.join(ROOT, 'lib', 'session-create', 'codex-native-provider-gate.js');
  const RUNTIME20_PATH = path.join(ROOT, 'public', 'js', 'terminal', 'runtime-20.js');

  // Every literal allowed as a block site. Adding a new site is fine — adding it HERE is the point.
  const SITES = new Set([
    'lifecycle-terminate', // server.js _terminateResumeLifecycle
    'preflight', // server.js _notifyResumePreflightFailure
    'attempt-block', // server.js _blockResumeAttempt
    'resume-retry-recheck', // server.js handleResumeRetry recheck
    'codex-thread-owned', // server.js _startDeferredRestoreSession
    'codex-provider-exit', // lib/session-create/response.js onPtyExit
    'response-defer', // lib/session-create/response.js exit-persistence defer
    'codex-provider-gate', // lib/session-create/codex-native-provider-gate.js
    'deferred-restore-replay', // server.js _startDeferredRestoreSession replay (diagnostic only)
  ]);

  // ---------------------------------------------------------------------------------------------
  // The scanner. Splits a call's argument list on TOP-LEVEL commas, skipping strings, template
  // literals and comments, so a multi-line object literal counts as one argument.
  // ---------------------------------------------------------------------------------------------

  function splitTopLevel(source, openParen) {
    const args = [];
    let start = openParen + 1;
    let depth = 0;
    for (let i = openParen + 1; i < source.length; i += 1) {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === '/' && next === '/') {
        const nl = source.indexOf('\n', i);
        if (nl < 0) break;
        i = nl;
        continue;
      }
      if (ch === '/' && next === '*') {
        const close = source.indexOf('*/', i + 2);
        if (close < 0) break;
        i = close + 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        for (i += 1; i < source.length; i += 1) {
          if (source[i] === '\\') { i += 1; continue; }
          if (source[i] === ch) break;
        }
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0 && ch === ')') { args.push(source.slice(start, i)); return args; }
        depth -= 1;
      } else if (ch === ',' && depth === 0) {
        args.push(source.slice(start, i));
        start = i + 1;
      }
    }
    return args;
  }

  // Every `markSessionResumeBlocked(...)` CALL in `source` — the definition and bare dependency
  // references (`markSessionResumeBlocked,` in a destructuring, `markSessionResumeBlocked:` in a deps
  // object, `typeof markSessionResumeBlocked`) are not calls and are skipped by requiring `(`.
  function blockCalls(source) {
    const needle = 'markSessionResumeBlocked(';
    const calls = [];
    let from = 0;
    for (;;) {
      const at = source.indexOf(needle, from);
      if (at < 0) break;
      from = at + needle.length;
      if (/function\s+$/.test(source.slice(Math.max(0, at - 64), at))) continue; // the definition
      calls.push({ line: source.slice(0, at).split('\n').length, args: splitTopLevel(source, at + needle.length - 1) });
    }
    return calls;
  }

  // A call is attributable only when its THIRD argument is a single-quoted literal from SITES.
  function blockCallViolations(source, label) {
    const violations = [];
    for (const call of blockCalls(source)) {
      const third = String(call.args[2] == null ? '' : call.args[2]).trim();
      const literal = /^'[^'\\]*'$/.test(third) ? third.slice(1, -1) : null;
      if (call.args.length !== 3 || !literal || !SITES.has(literal)) {
        violations.push(`${label}:${call.line} passes ${call.args.length} argument(s) [${call.args.map((a) => String(a).trim()).join(' | ')}]`);
      }
    }
    return violations;
  }

  function siteLiterals(source) {
    return blockCalls(source).map((call) => String(call.args[2] || '').trim().replace(/^'|'$/g, ''));
  }

  // SERVER_PATH is the split loader -- read the program it composes. The other files are
  // ordinary shard modules and stay plain reads.
  function read(file) {
    return file === SERVER_PATH ? readLogicalSource('packages/ctm/server.js') : fs.readFileSync(file, 'utf8');
  }

  // Frames are built inside the vm realm, so their prototypes differ from this realm's; compare plain data.
  function plain(value) { return JSON.parse(JSON.stringify(value)); }

  // ---------------------------------------------------------------------------------------------
  // resumeBlockSetDetails unit
  // ---------------------------------------------------------------------------------------------

  test('resumeBlockSetDetails carries site/code/deterministic/storeHuman/rung for a full record', () => {
    assert.deepEqual(
      resumeBlockSetDetails('preflight', { code: 'missing_codex_rollout', deterministic: true, storeTurns: { human: 3, total: 9, known: true }, resumeRung: 'restore' }),
      { site: 'preflight', code: 'missing_codex_rollout', deterministic: true, storeHuman: 3, rung: 'restore' },
    );
  });

  test('resumeBlockSetDetails never reads as attributed-or-populated when the inputs are missing', () => {
    const blank = { site: 'unspecified', code: '', deterministic: false, storeHuman: 0, rung: '' };
    assert.deepEqual(resumeBlockSetDetails(undefined, undefined), blank);
    assert.deepEqual(resumeBlockSetDetails(null, null), blank);
    assert.deepEqual(resumeBlockSetDetails('', {}), blank);
    // `deterministic` is exactly-true, never truthy — a string is not the record's flag.
    assert.equal(resumeBlockSetDetails('x', { deterministic: 'true' }).deterministic, false);
    assert.equal(resumeBlockSetDetails('x', { deterministic: 1 }).deterministic, false);
    // A non-numeric store/human is 0, never NaN (the diagnostic payload stays JSON-clean).
    assert.equal(resumeBlockSetDetails('x', { storeTurns: { human: 'many' } }).storeHuman, 0);
    assert.equal(Number.isNaN(resumeBlockSetDetails('x', { storeTurns: {} }).storeHuman), false);
  });

  // ---------------------------------------------------------------------------------------------
  // The source scan, and its own proof that it bites
  // ---------------------------------------------------------------------------------------------

  test('the scan bites — a two-argument call and an unknown literal are both reported', () => {
    const twoArg = 'function f() {\n  markSessionResumeBlocked(id, info);\n}\n';
    const found = blockCallViolations(twoArg, 'synthetic');
    assert.equal(found.length, 1, 'a synthetic two-argument call must be flagged');
    assert.match(found[0], /^synthetic:2 /);

    const wrongLiteral = "markSessionResumeBlocked(id, info, 'some-other-site');\n";
    assert.equal(blockCallViolations(wrongLiteral, 'synthetic').length, 1);

    const noLiteral = 'markSessionResumeBlocked(id, info, siteVariable);\n';
    assert.equal(blockCallViolations(noLiteral, 'synthetic').length, 1);

    // ...and the scanner still recognises a good one, including a multi-line object literal.
    const good = "markSessionResumeBlocked(id, {\n  code: 'x',\n}, 'preflight');\n";
    assert.deepEqual(blockCallViolations(good, 'synthetic'), []);

    // The definition and bare dependency references are not calls.
    assert.deepEqual(blockCalls('function markSessionResumeBlocked(sessionId, info = {}, site = "unspecified") {}\n'), []);
    assert.deepEqual(blockCalls('const { markSessionResumeBlocked, other } = runtime;\n'), []);
    assert.deepEqual(blockCalls('if (typeof markSessionResumeBlocked === "function") {}\n'), []);
  });

  test('every markSessionResumeBlocked call in the three block-setting files names its site', () => {
    const files = [
      [SERVER_PATH, 'server.js'],
      [RESPONSE_PATH, 'lib/session-create/response.js'],
      [GATE_PATH, 'lib/session-create/codex-native-provider-gate.js'],
    ];
    const violations = files.flatMap(([file, label]) => blockCallViolations(read(file), label));
    assert.deepEqual(violations, [], 'every block site must pass a site literal');
  });

  test('the eight call sites are the eight known sites, and no site silently disappeared', () => {
    const found = [
      ...siteLiterals(read(SERVER_PATH)),
      ...siteLiterals(read(RESPONSE_PATH)),
      ...siteLiterals(read(GATE_PATH)),
    ].sort();
    assert.deepEqual(found, [
      'attempt-block', 'codex-provider-exit', 'codex-provider-gate', 'codex-thread-owned',
      'lifecycle-terminate', 'preflight', 'response-defer', 'resume-retry-recheck',
    ]);
  });

  // ---------------------------------------------------------------------------------------------
  // The real markSessionResumeBlocked body, in a sandbox
  // ---------------------------------------------------------------------------------------------

  const server = read(SERVER_PATH);
  // The deterministic-code set is a module const shared by _isDeterministicPreflightFailure and markSessionResumeBlocked.
  const CODES_CONST = server.match(/const _DETERMINISTIC_PREFLIGHT_CODES = new Set\(\[[\s\S]*?\]\);/)[0];

  function loadBlockedApi(diagnosticCalls) {
    const ctx = {
      console,
      process: { env: {} },
      normalizeStoreTurns,
      resumeBlockSetDetails,
      resumeOriginFor,
      // The db-backed record fields (origin host + peer + transcript state) are covered against a real
      // cloned DB elsewhere; this sandbox has no database at all, so the merge is stubbed to exactly the
      // no-database result the real function returns here (same stub as resume-restore-quarantine.test.js).
      resumeOriginRecordFields: (sessionId, info) => ({
        origin: (info && info.origin) || 'unknown',
        originHostname: String((info && info.originHostname) || ''),
        originIsPeer: (info && info.originIsPeer) === true,
        transcriptState: (info && info.transcriptState) || 'unknown',
      }),
      recordSessionDiagnostic: (sessionId, event, details) => { diagnosticCalls.push({ sessionId, event, details }); return null; },
    };
    const combined = [
      'const _resumeBlockedSessions = new Map();',
      CODES_CONST,
      extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text,
      'this._api = { markSessionResumeBlocked };',
    ].join('\n');
    vm.runInNewContext(combined, ctx);
    return ctx._api;
  }

  test('the real markSessionResumeBlocked writes exactly one resume-blocked-set naming its site', () => {
    const calls = [];
    const api = loadBlockedApi(calls);
    const record = api.markSessionResumeBlocked('s-block', {
      code: 'missing_codex_rollout', deterministic: true, storeTurns: { human: 4, total: 12, known: true }, resumeRung: 'restore',
    }, 'preflight');
    assert.equal(record.code, 'missing_codex_rollout');
    assert.deepEqual(calls, [{
      sessionId: 's-block',
      event: 'resume-blocked-set',
      details: { site: 'preflight', code: 'missing_codex_rollout', deterministic: true, storeHuman: 4, rung: 'restore' },
    }]);
  });

  test('a call that forgets its site is recorded as unspecified, never silently missing', () => {
    const calls = [];
    const api = loadBlockedApi(calls);
    api.markSessionResumeBlocked('s-bare', { code: 'launch_watchdog' });
    assert.deepEqual(calls.map((call) => call.details.site), ['unspecified']);
    assert.deepEqual(calls[0].details, { site: 'unspecified', code: 'launch_watchdog', deterministic: false, storeHuman: 0, rung: '' });
  });

  test('an empty session id writes nothing at all (no orphan diagnostic)', () => {
    const calls = [];
    const api = loadBlockedApi(calls);
    assert.equal(api.markSessionResumeBlocked('', { code: 'x' }), null);
    assert.deepEqual(calls, []);
  });

  test('the source puts the diagnostic inside markSessionResumeBlocked, right after the record is stored', () => {
    const body = extractFunctionSource(server, 'markSessionResumeBlocked', { kind: 'function', sourcePath: SERVER_PATH }).text;
    const storedAt = body.indexOf('_resumeBlockedSessions.set(id, record);');
    const diagAt = body.indexOf("recordSessionDiagnostic(id, 'resume-blocked-set', resumeBlockSetDetails(site, record))");
    assert.ok(storedAt > 0, 'the record must still be stored');
    assert.ok(diagAt > storedAt, 'the diagnostic must be written for every stored block');
    assert.match(body, /function markSessionResumeBlocked\(sessionId, info = \{\}, site = 'unspecified'\)/);
  });

  test('the deferred-restore replay writes the same diagnostic itself, before the send', () => {
    // A later change moved the replay out of the quarantine
    // short-circuit into _replayDeferredResumeBlock so the short-circuit can first revalidate an
    // `agent_cli_not_found` block; a further change then gated that replay behind
    // _retryNonDeterministicBlock, so a NON-deterministic block on an explicit wake is cleared and
    // the caller continues instead of replaying. Every block that survives BOTH gates still replays
    // through _replayDeferredResumeBlock, and the replay keeps the diagnostic-before-send order.
    const caller = extractFunctionSource(server, '_startDeferredRestoreSessionNow', { kind: 'function', sourcePath: SERVER_PATH }).text;
    assert.match(caller, /const _blockedInfo = getSessionResumeBlocked\(task\.session_id\);\s*(?:\/\/[^\n]*\n\s*)*if \(_blockedInfo && !\(await agentCliUpdateWait\.revalidateAgentCliBlock\([^\n]*\)\)\) \{ if \(!_retryNonDeterministicBlock\(task, session, _blockedInfo, opts\)\) return _replayDeferredResumeBlock\(task, session, _blockedInfo\); \}/,
      'a stored block that survives revalidation (and is not retried as a non-deterministic block) must be replayed through _replayDeferredResumeBlock');
    const body = extractFunctionSource(server, '_replayDeferredResumeBlock', { kind: 'function', sourcePath: SERVER_PATH }).text;
    assert.match(body, /return false;\s*\}\s*$/, 'the replay must stay a refusal (returns false)');
    const diagAt = body.indexOf("recordSessionDiagnostic(task.session_id, 'resume-blocked-set', resumeBlockSetDetails('deferred-restore-replay', _blockedInfo))");
    const sendAt = body.indexOf('sendResumeBlockedToClients(session.clients, resumeBlockedWire(');
    assert.ok(sendAt > 0, 'the replay send must still be there');
    assert.ok(diagAt > 0, 'the silent replay must record its own site');
    assert.ok(diagAt < sendAt, 'the diagnostic must precede the send it attributes');
  });

  // ---------------------------------------------------------------------------------------------
  // Client renders and clicks record their own frames
  // ---------------------------------------------------------------------------------------------

  function makeEl(tag) {
    const el = {
      tagName: tag,
      className: '',
      textContent: '',
      children: [],
      parentNode: null,
      onclick: null,
      style: {},
      dataset: {},
      addEventListener() {},
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      insertBefore(child, before) {
        child.parentNode = this;
        const index = this.children.indexOf(before);
        if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
        this.parentNode = null;
      },
      setAttribute() {},
      querySelector(selector) {
        const cls = selector.replace(/^:scope > /, '').replace(/^\./, '');
        for (const child of this.children) {
          if (String(child.className || '').split(/\s+/).includes(cls)) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
    };
    el.classList = {
      add(...classes) {
        const values = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
        classes.forEach((value) => values.add(value));
        el.className = Array.from(values).join(' ');
      },
      remove(...classes) {
        const removed = new Set(classes);
        el.className = String(el.className || '').split(/\s+/).filter((value) => value && !removed.has(value)).join(' ');
      },
    };
    Object.defineProperty(el, 'firstChild', { get: () => el.children[0] || null });
    Object.defineProperty(el, 'innerHTML', {
      set(value) { if (value === '') el.children = []; },
      get() { return ''; },
    });
    return el;
  }

  // Loads the card painter out of runtime-20.js exactly the way
  // tests/resume-blocked-overlay.test.js does: the same generated dashboard-client tape for the
  // function bodies, the same RESUME_BLOCKED_COPY slice (now in runtime-22.js).
  function loadClient(sent, stubs) {
    const tape = readDashboardClientSource(ROOT);
    // RESUME_BLOCKED_COPY lives in runtime-22.js, which the composed dashboard source inlines.
    const copyStart = tape.indexOf('const RESUME_BLOCKED_COPY =');
    const copyEnd = tape.indexOf('\n};', copyStart) + 3;
    assert.ok(copyStart >= 0 && copyEnd > copyStart);
    const ctx = Object.assign({
      window: {},
      document: { createElement: makeEl },
      clearTimeout() {},
      setTimeout: () => 0,
      state: { sessions: new Map() },
      _clientAgentTypeForSession: () => 'claude',
      _clientAgentCaps: () => ({ label: 'Claude' }),
      _showLoadingOverlay() {},
      _ensureResumeLoadingOverlay() {},
      _projectSessionLifecycle(s) {
        if (s.container.querySelector('.snapshot-loading-overlay')) return;
        const shell = makeEl('div');
        shell.className = 'snapshot-loading-overlay';
        s.container.appendChild(shell);
      },
      _clearSessionLifecycle() {},
      _renderModelTokenBadgeInto() {},
      _tokenChipTitleSuffix() { return ''; },
      _recordClientCodexPendingNonRunning() {},
      _clearClientCodexPendingNonRunning() {},
      _startFreshSessionForResumeLoading() {},
      setSessionView() {},
      send: (message) => sent.push(message),
    }, stubs || {});
    vm.runInNewContext(
      tape.slice(copyStart, copyEnd)
        + [
          '_resumeClientSessionId', '_resumeBlockedAgentLabel', '_clearRestoreRetryNarration',
          '_enterResumingFromBlocked', '_retryBlockedResume', '_openBlockedResumeConversation',
          '_formatResumeBlockedBytes', '_resumeBlockedCopyForMsg',
          '_resumeStoreCompleteText', '_resumeBlockedIsMissingTranscript', '_resumeBlockedStoredLine',
          '_resumeCheckedRungWord', '_resumeCheckedLine', '_resumeBlockedFactsOf', '_resumeBlockedFactsChanged',
          '_resumeBlockedBodyWithStore', '_resumeBlockedNote', '_resumeBlockedFromStore', '_resumeBlockedRestore',
          '_resumeBlockedButton', '_resumeBlockedActionsFor', '_appendResumeBlockedActions', '_resumeRetryMessage',
          '_clearResumeCheckPending', '_checkBlockedResumeAgain', 'onResumeRetryNoop', '_resumeBlockedRailText',
          '_remountResumeBlockedCard', '_renderResumeBlockedOverlay',
          '_resumeBlockedSessionLabel', '_resumeBlockedSessionCwd', '_resumeBlockedFolder', '_resumeBlockedIdentity', '_resumeBlockedWhy', '_resumeBlockedDetailLines', '_renderResumeBlockedDetails', '_resumeBlockedLinkButton',
        ].map((name) => extractFunctionSource(tape, name, { kind: 'function' }).text).join('\n')
        + '\nthis.render=_renderResumeBlockedOverlay;',
      ctx,
    );
    return ctx;
  }

  test('the card painter lives in runtime-20.js and sends both client diagnostics', () => {
    const source = read(RUNTIME20_PATH);
    assert.match(source, /event: 'resume-blocked-card'/);
    assert.match(source, /event: 'resume-blocked-action'/);
    // The server stores these as `client-<event>` (lib/client-diag-handler.js), so the wire names must
    // be the bare, un-prefixed forms and must satisfy the server's own event-name pattern.
    for (const name of ['resume-blocked-card', 'resume-blocked-action']) {
      assert.match(name, /^[a-z0-9][a-z0-9_-]{0,39}$/);
    }
  });

  test('rendering a card records resume-blocked-card once, with the code, rung, store count and action list', () => {
    const sent = [];
    const ctx = loadClient(sent);
    const container = makeEl('div');
    const session = { _id: 'attr-1', container, term: { cols: 120, rows: 40 } };
    const msg = {
      code: 'resume_exit_loop', agentType: 'claude', attempts: 3,
      resumeRung: 'restore', storeTurns: { human: 2, total: 4, known: true },
    };
    assert.equal(ctx.render(session, msg), true);

    assert.deepEqual(plain(sent), [{
      type: 'client-diag',
      id: 'attr-1',
      event: 'resume-blocked-card',
      details: { code: 'resume_exit_loop', rung: 'restore', storeHuman: 2, actions: 'retry,fresh,conversation' },
    }]);

    // Once per render: the same card painted again records again (a remount is a second, real paint).
    assert.equal(ctx.render(session, msg), true);
    assert.equal(sent.length, 2);
    assert.deepEqual(plain(sent[1]), plain(sent[0]));
  });

  test('clicking Retry records resume-blocked-action BEFORE the action runs', () => {
    const sent = [];
    const ctx = loadClient(sent);
    const container = makeEl('div');
    const session = { _id: 'attr-2', container, term: { cols: 120, rows: 40 } };
    assert.equal(ctx.render(session, {
      code: 'resume_exit_loop', agentType: 'claude', attempts: 3,
      resumeRung: 'restore', storeTurns: { human: 2, total: 4, known: true },
    }), true);
    sent.length = 0;

    const actions = container.querySelector('.snapshot-loading-actions');
    assert.deepEqual(actions.children.map((button) => button.textContent), [
      'Retry now', 'Start fresh here', 'Open Conversation', // no store rebuild on a non-missing code
    ]);
    actions.children[0].onclick();

    assert.equal(sent.length, 2, 'one action diagnostic, then the action\'s own message');
    assert.deepEqual(plain(sent[0]), {
      type: 'client-diag',
      id: 'attr-2',
      event: 'resume-blocked-action',
      details: { action: 'retry', code: 'resume_exit_loop' },
    });
    assert.equal(sent[1].type, 'resume-retry');
    assert.equal(sent[1].id, 'attr-2');
  });

  test('a non-primary action is traced with its own id and the same code', () => {
    const sent = [];
    const ctx = loadClient(sent);
    const container = makeEl('div');
    const session = { _id: 'attr-3', container, term: { cols: 80, rows: 24 } };
    assert.equal(ctx.render(session, {
      code: 'missing_codex_rollout', agentType: 'codex', offerStoreFirst: true, storeTurns: { human: 1, total: 3, known: true },
    }), true);
    sent.length = 0;

    const actions = container.querySelector('.snapshot-loading-actions');
    assert.deepEqual(actions.children.map((button) => button.textContent), [
      // Two buttons + the Open Conversation link (rendered last) for an oversized Codex rollout.
      'Resume from stored history', 'Retry now', 'Open Conversation',
    ]);
    const retry = actions.children.find((button) => button.textContent === 'Retry now');
    retry.onclick();

    assert.equal(sent[0].type, 'client-diag');
    assert.equal(sent[0].event, 'resume-blocked-action');
    assert.deepEqual(plain(sent[0].details), { action: 'retry', code: 'missing_codex_rollout' });
    assert.equal(sent[1].type, 'resume-retry');
  });
}
