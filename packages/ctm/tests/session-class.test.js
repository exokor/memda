'use strict';
// One declared class per
// session. Pins the policy table, the class-at-birth stamping sites, and the removal of the superseded
// per-site `delegatedWorker` exemption.
const { test, describe, beforeEach, afterEach } = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');
const astWalk = require('acorn-walk');
const { createSessionWithOrigin } = require('../lib/session-create/worker-creation-policy');
const providerProcess = require('../lib/session-create/provider-process');
const { CLASS_POLICY, KILL_REASONS, isWorkerSession, sessionClassOf, sessionPolicy, killSessionProcess } = require('../lib/session-class');
// The genuine canonical park precondition predicate server.js requires at runtime.
const { matchesSessionModelParkPrecondition } = require('../lib/session-model-action-preconditions');
const { readLogicalSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
// Read each plan-bound module under its maintained logical identity, including server.js and
// the provider/delegate entries. The canonical helper leaves unsplit files as plain source reads.
const read = (...p) => readLogicalSource(path.join(root, ...p));
// File-size contracts measure the native file, separately from behavior's logical program.
const readPhysical = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
// apiAttachSession lives in lib/api/session-attach.js, where it reads its
// server.js bindings as `_deps.<name>`. Compose that module (seam prefix stripped) so the
// server-source pins below keep resolving against the moved body.
const readServerWithModules = () => [
  read('server.js'),
  read('lib', 'terminal-attach-geometry.js'),
  read('lib', 'api', 'session-attach.js'),
  // parkSession + its five private helpers live in lib/session-park.js.
  read('lib', 'session-park.js').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/"),
].join('\n').replace(/\b_deps\./g, '');
const CAPS = ['resumeReadiness', 'parkable', 'relaunchFromRestore', 'deferOnAbnormalExit', 'humanAttention', 'approvalPark'];

test('a worker has every capability false', () => {
  const p = sessionPolicy({ agentRole: 'worker' });
  assert.deepStrictEqual(Object.keys(p).sort(), [...CAPS].sort());
  for (const k of CAPS) assert.strictEqual(p[k], false, k);
  assert.strictEqual(sessionClassOf({ agentRole: 'worker' }), 'worker');
  assert.strictEqual(isWorkerSession({ agentRole: 'worker' }), true);
});

test('everything else (empty, null, undefined, lead) is interactive with every capability true', () => {
  for (const s of [{}, null, undefined, { agentRole: 'lead' }]) {
    const p = sessionPolicy(s);
    for (const k of CAPS) assert.strictEqual(p[k], true, `${JSON.stringify(s)} ${k}`);
    assert.strictEqual(sessionClassOf(s), 'interactive');
    assert.strictEqual(isWorkerSession(s), false);
  }
});

test('CLASS_POLICY and its members are frozen', () => {
  assert.ok(Object.isFrozen(CLASS_POLICY));
  assert.ok(Object.isFrozen(CLASS_POLICY.interactive));
  assert.ok(Object.isFrozen(CLASS_POLICY.worker));
});

test("delegate-worker.js and worker-continuation.js pass agentRole: 'worker' inside their createSession literal", async () => {
  for (const f of ['delegate-worker.js', 'worker-continuation.js']) {
    const src = read('lib', 'session-create', f);
    const tree = acorn.parse(src, { ecmaVersion: 'latest' });
    const calls = [];
    astWalk.simple(tree, { CallExpression(node) {
      const callee = node.callee;
      if (callee.type === 'MemberExpression' && !callee.computed
        && callee.property.name === 'createSessionWithOrigin') calls.push(node);
    } });
    assert.strictEqual(calls.length, 1, `${f} has one actual createSessionWithOrigin invocation`);
    const call = calls[0];
    const owner = call.callee.object;
    assert.ok(owner.type === 'CallExpression' && owner.callee.name === 'require'
      && owner.arguments.length === 1 && owner.arguments[0].value === './worker-creation-policy',
    `${f} invokes the canonical worker-creation helper`);
    assert.strictEqual(call.arguments.length, 2);
    const literal = call.arguments[1];
    assert.strictEqual(literal.type, 'ObjectExpression', `${f} passes its own explicit session literal`);
    const roles = literal.properties.filter((property) => property.type === 'Property'
      && !property.computed && (property.key.name || property.key.value) === 'agentRole');
    assert.strictEqual(roles.length, 1, `${f} has exactly one explicit worker role`);
    assert.ok(roles[0].value.type === 'Literal' && roles[0].value.value === 'worker',
      `${f} createSession literal carries agentRole: 'worker'`);
  }
  // Exercise the same canonical helper both producers call: the exact spec object must reach the
  // create function unchanged, and the created session must be returned unchanged.
  const spec = { id: 'class-at-birth', agentRole: 'worker' };
  const created = { id: spec.id };
  const forwarded = [];
  const result = await createSessionWithOrigin({ origin: null, deps: {
    createSession: async (actual) => { forwarded.push(actual); return created; },
  } }, spec);
  assert.deepStrictEqual(forwarded, [spec]);
  assert.strictEqual(forwarded[0], spec);
  assert.strictEqual(result, created);
});

test('(source pin): provider-process.js stamps msg.agentRole === worker into the session literal', () => {
  const src = read('lib', 'session-create', 'provider-process.js');
  assert.ok(src.includes("...(msg.agentRole === 'worker' ? { agentRole: 'worker' } : {})"));
});

test('response.js and delegate-worker.js stay within their 1500-line cap', () => {
  for (const f of ['response.js', 'delegate-worker.js']) {
    const lines = readPhysical('lib', 'session-create', f).split('\n').length - 1;
    assert.ok(lines <= 1500, `${f} has ${lines} lines`);
  }
});

test('(source pin): the resume-loading block is gated on sessionPolicy(session).resumeReadiness', () => {
  const src = read('lib', 'session-create', 'provider-process.js');
  assert.ok(/if \(isResumeLaunch && sessionPolicy\(session\)\.resumeReadiness && _resumeLoadingServerCore\(\{/.test(src));
});

test('the crash auto-restart guards read the class policy', () => {
  assert.ok(read('lib', 'session-create', 'response.js').includes('sessionPolicy(runtime.session).relaunchFromRestore && _shouldAutoRestartExitedSession('));
  assert.ok(readServerWithModules().includes('sessionPolicy(session).relaunchFromRestore && isCrash'));
});

test('no delegatedWorker option survives under lib/ or server.js', () => {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js') && fs.readFileSync(p, 'utf8').includes('delegatedWorker')) hits.push(p);
    }
  };
  walk(path.join(root, 'lib'));
  if (read('server.js').includes('delegatedWorker')) hits.push('server.js');
  assert.deepStrictEqual(hits, []);
});

// ---- Drive the real createProviderSession with an injected dependency getter ----
let calls;
let registry;
let created;

function makeDeps(overrides = {}) {
  const spy = (name, ret) => (...a) => { calls.push([name, ...a]); return typeof ret === 'function' ? ret(...a) : ret; };
  const base = {
    sessionInputAuthority: { observeProvider: () => {} },
    CODEX_RESUME_CWD_GUARD_ENABLED: false,
    RESUME_FIRSTBYTE_MS: 60_000,
    RESUME_LIFECYCLE_V2_ENABLED: true,
    _armResumeHardCeiling: spy('_armResumeHardCeiling'),
    _fireResumeFirstByteWatchdog: () => {},
    _fireResumeLoadingSafetyTimeout: () => {},
    _isAgentWorktreePath: () => false,
    _perfTracker: { runSyncProbed: (_n, fn) => fn() },
    _providerIdFromCmd: () => 'claude',
    _reportWorkerIpc: () => {},
    _resumeAttemptTracker: { begin: spy('tracker.begin', { attempt: 1 }) },
    _resumeLifecycleCoordinator: { begin: spy('coordinator.begin') },
    _resumeLoadingAgentEnabled: () => true,
    _resumeLoadingMaxMs: () => 600_000,
    _resumeLoadingServerCore: () => true,
    _retireResumeGenerationLocalState: () => {},
    _sessionMcpProfileSetting: () => '',
    _setSessionAttentionFields: () => {},
    _spawnSessionPty: () => ({ pid: 4242, onData() {}, onExit() {}, kill() {} }),
    _providerRunningHoldMsForSession: () => 0,
    _stateSyncCreateSubscriptionOptions: () => ({}),
    _resyncViewingForSession: () => {},
    _stripAgentWorktreePath: (p) => p,
    _subscribeStateSyncClient: () => {},
    _useSessionHostProcessForPty: () => true,
    _viewerArbitration: () => {},
    _detachOwnerMutation: async () => {},
    _prepareScrollbackForSession: () => {},
    _wsSend: () => {},
    broadcastSessionList: () => {},
    createPtyStartupReservation: () => ({}),
    normalizeAgentType: (t) => t,
    resolveResumeGeneration: (g) => Number(g) || 1,
    _attentionMarkerMs: (v, fallback) => (Number(v) > 0 ? Number(v) : fallback),
    createSessionWithStartupTaskWithRetry: () => Promise.resolve(true),
    crypto,
    dbModule: {},
    detectAgentType: () => 'claude',
    encodeClaudeProjectEntry: (c) => c,
    encodeProjectEntry: (c) => c,
    execFileCb: () => {},
    headlessWorker: { postMessage: () => {} },
    parseSessionStartMs: () => 0,
    path,
    recordSessionDiagnostic: () => {},
    restoreRuntime: { beginRestoreState: () => {} },
    _markRestoreInterruptionWaiting: () => {},
    seedClaudeModel: null,
    serverConfig: {},
    sessionEvents: { emit: () => {} },
    sessionHostManager: { isPooled: () => false },
    sessionRegistry: registry,
    statusHooks: { registerSession: () => {} },
    telemetry: { track: () => {} },
    claudeProjectDirForCwd: (c) => c,
    ...overrides,
  };
  return () => base;
}

function drive(msgExtra, depOverrides) {
  providerProcess.configure(makeDeps(depOverrides));
  const id = 'sess-' + crypto.randomUUID();
  const args = ['-p', '--resume', '11111111-2222-3333-4444-555555555555'];
  const state = {
    id, cmd: 'claude', args, cwd: '/work', cols: 80, rows: 24, env: {},
    createAgentType: 'claude', claudeResumeId: '11111111-2222-3333-4444-555555555555',
    isResumeLaunch: true, title: 't', label: 't', model_id: 'm', model_provider: 'p',
    existingTitle: null, hasExplicitClientTitle: false,
    preparedLaunchPlan: { cwdIsDirectory: false, generation: 1, resume: {} },
    ptyStartupAttempt: {}, restoreSeedSnapshot: null, restoreSeedPrepared: null,
    msg: { id, _isRestore: true, ...msgExtra }, ws: null,
    _launchParams: {},
  };
  const out = providerProcess.createProviderSession(state);
  assert.ok(out && out.session, 'createProviderSession returned a session');
  created.push(out.session);
  return out.session;
}

beforeEach(() => { calls = []; registry = new Map(); created = []; });
afterEach(() => {
  for (const s of created) {
    clearTimeout(s._resumeLoadingTimer); clearTimeout(s._resumeFirstByteWatchdogTimer);
    clearTimeout(s._resumeFirstFrameWatchdogTimer);
  }
});

test('msg.agentRole === worker is stamped on the session object at birth', () => {
  const s = drive({ agentRole: 'worker' }, { _resumeLoadingServerCore: () => { throw new Error('must not be consulted for a worker'); } });
  assert.strictEqual(s.agentRole, 'worker');
  assert.strictEqual(drive({}).agentRole, undefined);
});

test('a worker `-p --resume` create never enters resume readiness', () => {
  const s = drive({ agentRole: 'worker' });
  assert.ok(!s._resumeLoading, '_resumeLoading must stay falsy');
  const names = calls.map((c) => c[0]);
  assert.ok(!names.includes('coordinator.begin'), 'coordinator.begin must not run');
  assert.ok(!names.includes('_armResumeHardCeiling'), 'hard ceiling must not arm');
  assert.ok(!names.includes('tracker.begin'), 'resume attempt must not begin');
  for (const k of ['_resumeFirstByteWatchdogTimer', '_resumeLoadingTimer', '_resumeFirstFrameWatchdogTimer']) {
    assert.ok(!s[k], `${k} must not be armed`);
  }
});

test('(legacy v2-off path): a worker arms none of the legacy resume timers', () => {
  const s = drive({ agentRole: 'worker' }, { RESUME_LIFECYCLE_V2_ENABLED: false });
  assert.ok(!s._resumeLoading);
  assert.ok(!s._resumeFirstByteWatchdogTimer && !s._resumeLoadingTimer && !s._resumeFirstFrameWatchdogTimer);
});

test('the same create WITHOUT agentRole still enters resume readiness (unchanged)', () => {
  const s = drive({});
  assert.strictEqual(s._resumeLoading, true);
  const names = calls.map((c) => c[0]);
  assert.ok(names.includes('coordinator.begin'));
  assert.ok(names.includes('_armResumeHardCeiling'));
});

test('(legacy v2-off path): a non-worker still arms the legacy timers', () => {
  const s = drive({}, { RESUME_LIFECYCLE_V2_ENABLED: false });
  assert.strictEqual(s._resumeLoading, true);
  assert.ok(s._resumeLoadingTimer && s._resumeFirstByteWatchdogTimer);
});

// ---- One kill authority (killSessionProcess + KILL_REASONS) --------------------------------

const GUARD_REL = 'lib/session-create/worker-progress-guard.js';
const AUTHORITY_REL = 'lib/session-class.js';

/** Blank out // and block comments (string contents stay; a newline ends an unterminated ' or " string). */
function maskComments(src) {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') { out += n === undefined ? '' : n; i += 2; continue; }
      if (c === quote || (c === '\n' && quote !== '`')) quote = '';
      i += 1;
    } else if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (let k = i; k < stop; k += 1) out += src[k] === '\n' ? '\n' : ' ';
      i = stop;
    } else {
      if (c === "'" || c === '"' || c === '`') quote = c;
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Split `(<a>, <b>)` starting right after the open paren at `from`; returns [arg1, arg2] (trimmed) or null. */
function callArgs(masked, from) {
  const args = [];
  let depth = 0;
  let cur = '';
  let quote = '';
  for (let i = from; i < masked.length; i += 1) {
    const c = masked[i];
    if (quote) { cur += c; if (c === '\\') { cur += masked[i + 1] || ''; i += 1; } else if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; cur += c; continue; }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) { args.push(cur.trim()); return args; }
      depth -= 1;
    }
    if (c === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  return null;
}

/** Scan one source text; `rel` is its path relative to the CTM root. Returns [{rule, rel, line, text}]. */
function scanKillSource(rel, src) {
  const masked = maskComments(src);
  const findings = [];
  const lineOf = (idx) => masked.slice(0, idx).split('\n').length;
  const add = (rule, idx, text) => findings.push({ rule, rel, line: lineOf(idx), text });
  if (rel !== AUTHORITY_REL) {
    for (const m of masked.matchAll(/ptyProcess\??\.kill\??\.?\(/g)) add('E-1', m.index, m[0]);
  }
  for (const m of masked.matchAll(/(?<![\w$.])_?killSessionProcess\(/g)) {
    if (/function\s+$/.test(masked.slice(Math.max(0, m.index - 12), m.index))) continue; // the definition
    const args = callArgs(masked, m.index + m[0].length);
    const second = args && args.length > 1 ? args[1] : '';
    const lit = /^'([^'\\]*)'$|^"([^"\\]*)"$/.exec(second);
    if (lit) {
      const reason = lit[1] !== undefined ? lit[1] : lit[2];
      if (!Object.prototype.hasOwnProperty.call(KILL_REASONS, reason)) add('E-2', m.index, `unregistered reason '${reason}'`);
    } else if (rel !== GUARD_REL) {
      add('E-2', m.index, `non-literal reason '${second}' outside ${GUARD_REL}`);
    }
  }
  for (const m of masked.matchAll(/\bdelegatedWorker\b/g)) add('E-4', m.index, m[0]);
  return findings;
}

function listJs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listJs(full, out);
    else if (e.isFile() && e.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('one kill authority', () => {
  const mkSession = (extra = {}) => {
    const kill = { n: 0 };
    const s = { id: 'w1abcdefghij', ptyProcess: { kill() { kill.n += 1; } }, ...extra };
    return { s, kill };
  };

  test('a worker refuses a reason whose owner may not end workers; supervisor reasons kill it', (t) => {
    const warns = [];
    t.mock.method(console, 'warn', (...a) => { warns.push(a.join(' ')); });
    const { s: w, kill } = mkSession({ agentRole: 'worker' });
    assert.strictEqual(killSessionProcess(w, 'resume_lifecycle_terminated'), 'kill_refused');
    assert.strictEqual(kill.n, 0);
    assert.strictEqual(w._killReason, undefined);
    assert.strictEqual(warns.filter((x) => x.includes('[kill-refused]')).length, 1);
    assert.strictEqual(killSessionProcess(w, 'worker_deadline_exceeded'), '');
    assert.strictEqual(kill.n, 1);
    assert.strictEqual(w._killReason, 'worker_deadline_exceeded');
    assert.ok(warns.some((x) => x.includes('[worker-kill]')));
    assert.strictEqual(killSessionProcess(w, 'not_a_reason'), 'kill_refused');
    assert.strictEqual(kill.n, 1);
  });

  test('worker_lead_stop is owned by the lead, may end workers, and passes SIGTERM only when asked; other reasons call kill() with no argument', (t) => {
    t.mock.method(console, 'warn', () => {});
    assert.strictEqual(KILL_REASONS.worker_lead_stop.owner, 'lead');
    assert.deepStrictEqual([...KILL_REASONS.worker_lead_stop.classes], ['worker']);
    const calls = [];
    const w = { id: 'w1abcdefghij', agentRole: 'worker', ptyProcess: { kill(...args) { calls.push(args); } } };
    assert.strictEqual(killSessionProcess(w, 'worker_lead_stop', { signal: 'SIGTERM' }), '');
    assert.deepStrictEqual(calls[0], ['SIGTERM']);
    assert.strictEqual(w._killReason, 'worker_lead_stop');
    assert.strictEqual(killSessionProcess(w, 'worker_lead_stop'), '');
    assert.deepStrictEqual(calls[1], [], 'no signal asked: kill() with no argument');
    assert.strictEqual(killSessionProcess(w, 'worker_budget_stop'), '');
    assert.deepStrictEqual(calls[2], []);
    assert.strictEqual(killSessionProcess(w, 'worker_budget_stop', {}), '');
    assert.deepStrictEqual(calls[3], []);
    const i = { id: 'i1abcdefghij', ptyProcess: { kill(...args) { calls.push(args); } } };
    assert.strictEqual(killSessionProcess(i, 'user_close'), '');
    assert.deepStrictEqual(calls[4], []);
  });

  test('every resume-readiness reason is refused for a worker, every worker/shared reason is allowed', (t) => {
    t.mock.method(console, 'warn', () => {});
    for (const [reason, entry] of Object.entries(KILL_REASONS)) {
      const { s: w, kill } = mkSession({ agentRole: 'worker' });
      const out = killSessionProcess(w, reason);
      if (entry.classes.includes('worker')) { assert.strictEqual(out, '', reason); assert.strictEqual(kill.n, 1, reason); }
      else { assert.strictEqual(out, 'kill_refused', reason); assert.strictEqual(kill.n, 0, reason); }
    }
  });

  test('spawn_rollback kills both session classes (a PTY whose setup failed before a session existed)', (t) => {
    const warns = [];
    t.mock.method(console, 'warn', (...a) => { warns.push(a.join(' ')); });
    for (const extra of [{}, { agentRole: 'worker' }]) {
      const { s, kill } = mkSession(extra);
      assert.strictEqual(killSessionProcess(s, 'spawn_rollback'), '');
      assert.strictEqual(kill.n, 1);
      assert.strictEqual(s._killReason, 'spawn_rollback');
    }
    const { s: bare, kill } = mkSession();
    delete bare.agentRole;
    assert.strictEqual(killSessionProcess({ id: 'x', ptyProcess: bare.ptyProcess }, 'spawn_rollback'), '');
    assert.strictEqual(kill.n, 1);
    assert.ok(!warns.some((x) => x.includes('[kill-refused]') || x.includes('[kill-unregistered]')), JSON.stringify(warns));
  });

  test('an interactive session is killed without a worker or refusal log; an unknown reason is logged', (t) => {
    const warns = [];
    t.mock.method(console, 'warn', (...a) => { warns.push(a.join(' ')); });
    const { s, kill } = mkSession();
    assert.strictEqual(killSessionProcess(s, 'resume_no_frame'), '');
    assert.strictEqual(kill.n, 1);
    assert.strictEqual(s._killReason, 'resume_no_frame');
    assert.ok(!warns.some((x) => x.includes('[worker-kill]') || x.includes('[kill-refused]')), JSON.stringify(warns));
    assert.strictEqual(killSessionProcess(s, 'not_a_reason'), '');
    assert.strictEqual(kill.n, 2);
    assert.ok(warns.some((x) => x.includes('[kill-unregistered]')));
  });

  test('a missing session never throws and a throwing kill() reports kill_failed', (t) => {
    t.mock.method(console, 'warn', () => {});
    assert.doesNotThrow(() => killSessionProcess(null, 'user_close'));
    assert.doesNotThrow(() => killSessionProcess({}, 'user_close'));
    assert.strictEqual(killSessionProcess(null, 'user_close'), '');
    const bad = { id: 'x', ptyProcess: { kill() { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } } };
    assert.strictEqual(killSessionProcess(bad, 'user_close'), 'kill_failed');
    assert.strictEqual(bad._killReason, 'user_close');
  });

  test('meta: the scanner reports planted violations and ignores commented-out ones', () => {
    const rules = (rel, src) => scanKillSource(rel, src).map((f) => f.rule);
    assert.deepStrictEqual(rules('lib/x.js', 'function f(session) { session.ptyProcess.kill(); }'), ['E-1']);
    assert.deepStrictEqual(rules('lib/x.js', 'try { session.ptyProcess?.kill(); } catch {}'), ['E-1']);
    assert.deepStrictEqual(rules('lib/x.js', 'try { ptyProcess.kill?.(); } catch {}'), ['E-1']);
    assert.deepStrictEqual(rules('lib/x.js', 'try { ptyProcess?.kill?.(); } catch {}'), ['E-1']);
    assert.deepStrictEqual(rules('lib/x.js', "killSessionProcess(s, 'nope');"), ['E-2']);
    assert.deepStrictEqual(rules('server.js', "_killSessionProcess(session, 'nope');"), ['E-2']);
    assert.deepStrictEqual(rules('lib/x.js', 'killSessionProcess(s, reason);'), ['E-2']);
    assert.deepStrictEqual(rules(GUARD_REL, 'killSessionProcess(session, code);'), []);
    assert.deepStrictEqual(rules('lib/x.js', "killSessionProcess(s, 'user_close');"), []);
    assert.deepStrictEqual(rules('lib/x.js', "_killSessionProcess(get(a, b), 'ctm_shutdown');"), []);
    assert.deepStrictEqual(rules('lib/x.js', 'const delegatedWorker = true;'), ['E-4']);
    assert.deepStrictEqual(rules('lib/x.js', '// session.ptyProcess.kill();\n/* killSessionProcess(s, \'nope\') delegatedWorker */\nconst a = 1;'), []);
    assert.deepStrictEqual(rules(AUTHORITY_REL, 'session.ptyProcess.kill();'), []);
  });

  test('the kill-authority scanner rules pass on server.js and every lib/**/*.js (and the scan is not empty)', () => {
    const files = [path.join(root, 'server.js'), ...listJs(path.join(root, 'lib'))];
    const rels = files.map((f) => path.relative(root, f).split(path.sep).join('/'));
    assert.ok(rels.includes('server.js'), 'server.js must be scanned');
    assert.ok(rels.some((r) => r.startsWith('lib/session-create/')), 'lib/session-create/*.js must be scanned');
    const findings = [];
    files.forEach((f, i) => findings.push(...scanKillSource(rels[i], fs.readFileSync(f, 'utf8'))));
    assert.deepStrictEqual(findings, []);
    // The scan must actually see the real call sites it polices.
    const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* moved apiAttachSession */;
    assert.ok(/_killSessionProcess\(session, 'user_close'\)/.test(server));
  });

  test('killWorkerProcess no longer exists in server.js or lib', () => {
    const files = [path.join(root, 'server.js'), ...listJs(path.join(root, 'lib'))];
    const hits = files.filter((f) => /killWorkerProcess/.test(fs.readFileSync(f, 'utf8')));
    assert.deepStrictEqual(hits, []);
  });
});

describe('a worker is never parked, frozen or chosen as a cap victim', () => {
  // parkSession + its five private helpers live in lib/session-park.js, where they read server.js
  // bindings as `_deps.<name>`; append the module with that seam prefix stripped (the same
  // composition the other moved modules use) so the parkSession slice below still resolves
  // against the moved body. Every assertion is unchanged.
  const server = read('server.js')
    + '\n' + read('lib', 'session-park.js').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");
  const slice = (startMarker, endMarker) => {
    const a = server.indexOf(startMarker);
    assert.ok(a >= 0, `${startMarker} anchor`);
    const b = server.indexOf(endMarker, a);
    assert.ok(b > a, `${endMarker} anchor`);
    return server.slice(a, b + endMarker.length);
  };
  const kills = [];
  const baseSandbox = (sessionRows) => {
    const sessions = new Map(sessionRows.map(s => [s.id, s]));
    return {
      sessions,
      getSession: (id) => sessions.get(id),
      sessionPolicy,
      process: { kill: (...args) => { kills.push(args); } },
      _lifecycleJournalHost: () => ({}),
      createParkAttemptRecorder: () => () => false,
      _lifecycleConfig: { parkJournal: false },
      _lifecycleJournalGate: () => ({}),
      // parkSession validates a PRESENT source generation through the genuine canonical
      // predicate (the same module server.js requires, not a stand-in verifier). The canonical
      // runtime is explicitly null so the sandbox exercises the real omitted-precondition legacy
      // path -- and, for a PRESENT precondition, the helper's own fail-closed branch.
      matchesSessionModelParkPrecondition,
      _codingSessionModelRuntime: null,
    };
  };
  const workerSession = () => ({ id: 'w1', agentRole: 'worker', ptyProcess: { pid: 4242 } });
  const interactiveSession = () => ({ id: 'i1', ptyProcess: { pid: 4343 } });

  test('parkSession refuses a worker with session_not_parkable and sends no signal; interactive passes the guard', async () => {
    const guardLine = "if (!sessionPolicy(session).parkable) return finishParkAttempt({ ok: false, code: 'session_not_parkable', statusCode: 409 });";
    const src = slice('async function parkSession(', guardLine);
    const sandbox = baseSandbox([workerSession(), interactiveSession()]);
    vm.createContext(sandbox);
    vm.runInContext(`${src}\n return { ok: true, code: 'reached-decision-path' }; }\nthis.parkSession = parkSession;`, sandbox);
    kills.length = 0;
    const refused = await sandbox.parkSession('w1', { reason: 'cap' });
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.code, 'session_not_parkable');
    assert.strictEqual(refused.statusCode, 409);
    assert.deepStrictEqual(kills, []);
    assert.strictEqual((await sandbox.parkSession('i1', { reason: 'cap' })).code, 'reached-decision-path');
    assert.deepStrictEqual(kills, []);
    // A PRESENT precondition is validated by the genuine predicate: with no canonical owner to
    // match, an omitted/null or a well-formed generation is refused as park_owner_changed and no
    // signal is ever sent.
    for (const sourceGeneration of [null, 3]) {
      const refusedGeneration = await sandbox.parkSession('i1', { reason: 'cap', sourceGeneration });
      assert.strictEqual(refusedGeneration.ok, false, `sourceGeneration ${sourceGeneration} refused`);
      assert.strictEqual(refusedGeneration.code, 'park_owner_changed');
      assert.strictEqual(refusedGeneration.statusCode, 409);
    }
    assert.deepStrictEqual(kills, []);
  });

  test('_sessionLifecycleView carries the class policy parkable flag', () => {
    const view = slice('function _sessionLifecycleView(', '\n}\n');
    assert.ok(view.includes('parkable: sessionPolicy(session).parkable'));
  });

  test('session-lifecycle.js did not grow (file-size ceiling 911)', () => {
    assert.ok(readPhysical('lib', 'session-lifecycle.js').split('\n').length - 1 <= 911);
  });

  // The wake-slot background-preempt picker (_oldestBackgroundOriginLifecycleSession) went with the
  // live-session count limit: a wake reservation never needs a victim now, so there is no picker to pin.
  test('the removed count-limit victim pickers stay removed', () => {
    assert.equal(server.includes('function _oldestBackgroundOriginLifecycleSession('), false);
    assert.equal(server.includes('function _reclaimSpeculativeLifecycleSession('), false);
  });
});

describe('a worker exit is terminal and CTM never relaunches a worker', () => {
  const server = read('server.js');
  const slice = (startMarker, endMarker) => {
    const a = server.indexOf(startMarker);
    assert.ok(a >= 0, `${startMarker} anchor`);
    const b = server.indexOf(endMarker, a);
    assert.ok(b > a, `${endMarker} anchor`);
    return server.slice(a, b + endMarker.length);
  };

  test('_startDeferredRestoreSession refuses a worker placeholder, records worker-relaunch-refused and never reaches the attempt; interactive proceeds', async () => {
    const src = slice('function _startDeferredRestoreSession(session, opts = {}) {', '\n}\n');
    const diag = [];
    const attempts = [];
    const sandbox = {
      _ownerRecovery: { admissionResult: () => null },
      sessionPolicy,
      // The sliced function calls this helper (a lead-model switch owns its parked placeholder);
      // no switch owns the wake in this test, so it never blocks the path below.
      _leadModelSwitchBlocksWake: () => false,
      recordSessionDiagnostic: (id, ev, d) => diag.push([id, ev, d]),
      normalizeActivationSource: (s) => s,
      _promotePendingResumeStormAdmission: () => {},
      _claimLifecyclePrewarm: () => {}, _leadModelSwitchBlocksWake: () => false,
      _startDeferredRestoreSessionAttempt: (s) => { attempts.push(s.id); return Promise.resolve(true); },
    };
    vm.createContext(sandbox);
    vm.runInContext(`${src}\nthis.start = _startDeferredRestoreSession;`, sandbox);
    const worker = { id: 'w1', agentRole: 'worker', _restoreDeferred: true };
    assert.ok(!sandbox.start(worker, { source: 'queued-input' }), 'worker refused (falsy)');
    assert.deepStrictEqual(attempts, []);
    assert.strictEqual(JSON.stringify(diag), JSON.stringify([['w1', 'worker-relaunch-refused', { source: 'queued-input' }]]));
    const interactive = { id: 'i1', _restoreDeferred: true };
    assert.strictEqual(await sandbox.start(interactive, { source: 'queued-input' }), true);
    assert.deepStrictEqual(attempts, ['i1']);
    assert.strictEqual(diag.length, 1, 'no refusal diagnostic for the interactive session');
  });

  test('the auto-resume drain predicate and the prewarm candidate filter exclude a worker placeholder', () => {
    const src = slice('function _sessionEligibleForAutoResumeDrain(', '\n}\n');
    const sandbox = { sessionPolicy, _noteWakeSkip: () => {} };
    vm.createContext(sandbox);
    vm.runInContext(`${src}\nthis.eligible = _sessionEligibleForAutoResumeDrain;`, sandbox);
    assert.strictEqual(sandbox.eligible({ id: 'w1', agentRole: 'worker', _restoreDeferred: true }, () => false), false);
    assert.strictEqual(sandbox.eligible({ id: 'i1', _restoreDeferred: true }, () => false), true);
    const prewarm = slice('async function _prewarmLifecycleCandidatesOnConnect(', '\n}\n');
    assert.ok(prewarm.includes('sessionPolicy(session).relaunchFromRestore'));
  });

  test('both sessionExitPersistenceDecision call sites pass the class policy', () => {
    for (const [name, src] of [['server.js', server], ['response.js', read('lib', 'session-create', 'response.js')]]) {
      const calls = src.split('sessionExitPersistenceDecision({').slice(1).map((c) => c.slice(0, c.indexOf('});')));
      assert.strictEqual(calls.length, 1, `${name} has one call site`);
      assert.ok(/deferOnAbnormalExit: sessionPolicy\((runtime\.)?session\)\.deferOnAbnormalExit/.test(calls[0]), name);
    }
  });

  test('_reloadWorkerSessionMarkersAtBoot retires a lost worker instead of skipping it', () => {
    const fn = slice('function _reloadWorkerSessionMarkersAtBoot(', '\n}\n');
    assert.ok(!fn.includes('if (!session) continue;'));
    assert.ok(fn.includes('delegateWorker.retireLostWorker(row, { bootStartedAtMs: _serverStartedAt })'));
    assert.ok(fn.includes('session._restoreDeferred'));
  });

  test('_restoreSessionsAsync retires unadopted worker tasks after the early-adoption log line and refills the pending ids', () => {
    const fn = slice('async function _restoreSessionsAsync(', '_refreshLaunchReadiness()');
    const log = fn.indexOf('[restore] adopted ${_earlyAdopted.size}/');
    const retire = fn.indexOf('retireUnadoptedWorkerTasks(');
    assert.ok(log > 0 && retire > log, 'retire runs after the adoption log line');
    assert.ok(fn.slice(retire).includes('fillRestorePendingIds('));
    assert.ok(fn.includes('listWorkerStartupTaskIds()'));
  });

  test('the boot reconcile skips a live-here worker and the Memda backfill re-read keeps only known startup ids', () => {
    const fn = slice('async function _restoreSessionsAsync(', '_refreshLaunchReadiness()');
    assert.ok(fn.includes('isLiveHere:'), 'the unadopted-worker purge is given the live-here predicate');
    assert.ok(fn.includes("typeof s._workerToken === 'string' && s._workerToken"), 'the predicate is the same token fact as retireSurvivingWorker');
    assert.ok(server.includes('hiddenWorkerReconcile.keepKnownStartupTasks(_startupTasks, dbModule.listStartupTasks())'), 'the backfill re-read keeps only ids already in the pre-re-read list');
  });

  test('the adopted-path normal exit keeps a worker session row (deleteSession:false) so _exitCode survives', () => {
    assert.ok(server.includes("await _destroySession(id, 'process-teardown', { ...(isWorkerSessionObj(session) ? { deleteSession: false } : {}), expectSession: session })"), 'the adopted-path exit still keeps the worker row AND hands the fence its captured session');
  });

  test('the manual revive endpoint refuses a worker before reviving its startup task', () => {
    const fn = slice('async function apiSessionRevive(', '\n}\n');
    const guard = fn.indexOf('dbModule.getWorkerSession?.(sessionId)');
    assert.ok(guard > 0 && guard < fn.indexOf('dbModule.reviveStartupTask?.('), 'worker check precedes revive');
    assert.ok(fn.includes("error: 'worker_relaunch_refused'") && fn.includes('409'));
  });

  test('the boot reload passes the process start so a just-started worker is not stamped lost', () => {
    assert.ok(slice('function _reloadWorkerSessionMarkersAtBoot(', '\n}\n').includes('retireLostWorker(row, { bootStartedAtMs: _serverStartedAt })'));
  });

  test('file-size ceilings hold', () => {
    const n = (...p) => readPhysical(...p).split('\n').length - 1;
    assert.ok(n('lib', 'session-create', 'response.js') <= 1500);
    assert.ok(n('lib', 'session-create', 'delegate-worker.js') <= 1500);
    assert.ok(n('lib', 'resume-admission.js') <= 967);
  });
});

describe('no human-attention policy acts on a delegated worker', () => {
  // checkIdleNotify + its four private helpers live in lib/idle-notify.js, where they read server.js
  // bindings as `_deps.<name>`; append the module with that seam prefix stripped (the same
  // composition the other moved modules use) so the anchor below still resolves against the
  // moved body. Every assertion is unchanged.
  const server = read('server.js')
    + '\n' + read('lib', 'idle-notify.js').replace(/\b_deps\./g, '');
  const idleSrc = () => {
    const a = server.indexOf('function checkIdleNotify(');
    assert.ok(a >= 0, 'checkIdleNotify anchor');
    const b = server.indexOf('\n}\n', a);
    assert.ok(b > a);
    return server.slice(a, b + 3);
  };
  const mkSandbox = () => {
    const calls = { timers: 0, broadcasts: 0 };
    const sandbox = {
      _ownerRecovery: { admissionResult: () => null },
      sessionPolicy,
      idleNotifyState: new Map(),
      IDLE_NOTIFY_DELAY_MS: 5000,
      telemetryReceiver: { hasAuthoritativeSource: () => false },
      setTimeout: () => { calls.timers++; return {}; },
      clearTimeout: () => {},
      broadcastToAll: () => { calls.broadcasts++; },
    };
    vm.createContext(sandbox);
    vm.runInContext(`${idleSrc()}\nthis.check = checkIdleNotify;`, sandbox);
    return { sandbox, calls };
  };

  test('checkIdleNotify on a worker creates no idleNotifyState entry and schedules no timer or broadcast; interactive proceeds', () => {
    const prompt = 'Do you want to proceed?\n❯ 1. Yes\n  2. No';
    const w = mkSandbox();
    w.sandbox.check('w1', { id: 'w1', agentRole: 'worker' }, prompt);
    assert.strictEqual(w.sandbox.idleNotifyState.size, 0);
    assert.deepStrictEqual(w.calls, { timers: 0, broadcasts: 0 });
    const i = mkSandbox();
    try { i.sandbox.check('i1', { id: 'i1' }, prompt); } catch { /* expected: the sandbox lacks downstream server deps; only the state creation is asserted */ }
    assert.ok(i.sandbox.idleNotifyState.has('i1'), 'interactive session still enters the idle-notify state machine');
  });

  test('(source, weaker evidence): the first statement of checkIdleNotify is the humanAttention guard', () => {
    const body = idleSrc().split('\n').slice(1, 2).join('');
    assert.ok(body.includes('if (!sessionPolicy(session).humanAttention) return;'));
  });

  test('(source): the first statement of checkAutoApproval is the humanAttention guard; the hook route parks only on approvalPark', () => {
    const approvals = read('server', 'approvals.js');
    const at = approvals.indexOf('function checkAutoApproval(sessionId, session, data) {\n');
    assert.ok(at >= 0);
    assert.ok(approvals.slice(at).split('\n')[1].includes('if (!sessionPolicy(session).humanAttention) return;'));
    assert.ok(approvals.includes("require('../lib/session-class')"));
    const permissions = read('lib', 'api', 'permissions.js');
    assert.ok(permissions.includes('park: sessionPolicy(session).approvalPark ?'));
  });

  test('(source): the crashed and finished mobile-push handlers check humanAttention before dispatchMobileNotification', () => {
    for (const [anchor, push] of [["sessionEvents.on('session:crashed', ({ id, exitCode, signal }) => {", 'notifySessionCrashed'], ["sessionEvents.on('session:exited', ({ id, exitCode, signal, intentional }) => {", 'notifySessionFinished']]) {
      const a = server.indexOf(anchor);
      assert.ok(a >= 0, `${anchor} anchor`);
      const end = server.indexOf('\n});', a);
      const body = server.slice(a, end);
      const guard = body.indexOf('sessionPolicy(');
      assert.ok(guard > 0 && body.includes('.humanAttention) return;'), `${push} guard present`);
      assert.ok(guard < body.indexOf('dispatchMobileNotification('), `${push} guard precedes the push`);
      assert.ok(body.includes(push));
    }
    assert.ok(server.includes("sessionEvents.on('session:crashed', ({ id, exitCode, signal }) => {\n  if (!sessionPolicy(sessions.get(id)).humanAttention) return;"));
  });

  test('server/approvals.js stays within its file-size ceiling', () => {
    assert.ok(readPhysical('server', 'approvals.js').split('\n').length - 1 <= 1489);
  });
});
