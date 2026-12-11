'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createErrorSink } = require('../lib/error-sink');

const ROOT = path.resolve(__dirname, '..');
const { readLogicalSource } = require('../tests/helpers/source-slice');
// After the split server.js is an 82-line loader; read the reconstructed
// pre-split program so the function slicing and the source assertions see the real code.
const source = (file) => (file === 'server.js'
  ? readLogicalSource('packages/ctm/server.js')
  : fs.readFileSync(path.join(ROOT, file), 'utf8'));

function sliceFunction(text, name) {
  const start = text.search(new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`));
  if (start < 0) throw new Error(`Missing function ${name}`);
  const openParen = text.indexOf('(', start);
  let parenDepth = 0;
  let bodyStart = -1;
  for (let index = openParen; index < text.length; index += 1) {
    if (text[index] === '(') parenDepth += 1;
    else if (text[index] === ')' && --parenDepth === 0) {
      bodyStart = text.indexOf('{', index);
      break;
    }
  }
  const brace = bodyStart;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = brace; index < text.length; index += 1) {
    const ch = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}' && --depth === 0) return text.slice(start, index + 1);
  }
  throw new Error(`Unterminated function ${name}`);
}

function loadServerFunctions(names, context = {}) {
  const server = source('server.js');
  const sandbox = { Promise, setTimeout, ...context };
  vm.runInNewContext(
    `${names.map(name => sliceFunction(server, name)).join('\n')}
     this.loaded = { ${names.join(', ')} };`,
    sandbox,
  );
  return sandbox.loaded;
}

test('adopts the live worktree while exposing a failed persistence write', async () => {
  const { _applyWorktreeAdoption } = loadServerFunctions(['_applyWorktreeAdoption']);
  const session = {};
  const reports = [];
  let invalidated = false;
  let broadcast = false;

  const result = await _applyWorktreeAdoption(session, {
    sessionId: 'session-1',
    branch: 'feature',
    worktreePath: '/tmp/feature',
  }, {
    persist: async () => { throw new Error('database write failed'); },
    report(scope, error, details) { reports.push({ scope, error, details }); },
    invalidate() { invalidated = true; },
    broadcast() { broadcast = true; },
  });

  assert.equal(result.persisted, false);
  assert.equal(session.branch, 'feature');
  assert.equal(session.worktree_path, '/tmp/feature');
  assert.equal(invalidated, true);
  assert.equal(broadcast, true);
  assert.deepEqual(reports.map(item => item.scope), ['worktree-adopt:persist']);
});

test('terminal input waits for a bounded suppression-release retry before pending bytes write', async () => {
  const {
    _releaseRestoreReplayHeadlessSuppressionWithRetry,
    _queueRestoreReplaySuppressedInput,
    _clearRestoreSuppressionInputBackstop,
    _prepareRestoreReplaySuppressionForInput,
  } = loadServerFunctions([
    '_releaseRestoreReplayHeadlessSuppressionWithRetry',
    '_queueRestoreReplaySuppressedInput',
    '_clearRestoreSuppressionInputBackstop',
    '_staticInputLaneResult',
    '_prepareRestoreReplaySuppressionForInput',
  ], {
    remoteTerminalTarget: require('../lib/remote-terminal-target'),
  });
  const session = {
    _restoreReplayHeadlessSuppressed: true,
    _restoreSuppressionPendingInputs: ['older'],
  };
  let attempts = 0;
  const writes = [];

  const released = await _prepareRestoreReplaySuppressionForInput(session, 'session-1', 'newer', {
    releaseWithRetry: (...args) => _releaseRestoreReplayHeadlessSuppressionWithRetry(...args, {
      attempts: 3,
      delayMs: 0,
      sleep: async () => {},
      release() {
        attempts += 1;
        if (attempts < 3) return false;
        session._restoreReplayHeadlessSuppressed = false;
        return true;
      },
    }),
    queueInput: _queueRestoreReplaySuppressedInput,
    write(data) { writes.push(data); },
  });

  assert.equal(released, true);
  assert.equal(attempts, 3);
  assert.deepEqual(writes, ['older']);
  assert.deepEqual(session._restoreSuppressionPendingInputs, []);
});

test('restore-suppression pending input force-delivers after the 2s backstop', async () => {
  const { _armRestoreSuppressionInputBackstop } = loadServerFunctions(
    ['_armRestoreSuppressionInputBackstop'],
    {
      INPUT_READY_GATE_ENABLED: true,
      resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
      evaluateResumeGateInput: (data) => ({
        action: 'deliver', data, droppedMouse: 0, droppedControl: 0,
      }),
      _resumePromptNavigationDigits: () => undefined,
    },
  );
  const session = {
    _restoreReplayHeadlessSuppressed: true,
    _restoreSuppressionPendingInputs: ['held'],
  };
  let fire;
  let delayMs = 0;
  const writes = [];
  const reports = [];
  _armRestoreSuppressionInputBackstop(session, 'session-1', {
    setTimer(fn, delay) {
      fire = fn;
      delayMs = delay;
      return { unref() {} };
    },
    releaseWithRetry: async () => false,
    write(data) { writes.push(data); },
    report(type, detail) { reports.push({ type, detail }); },
  });
  assert.equal(delayMs, 2000);
  await fire();
  assert.deepEqual(writes, ['held']);
  assert.equal(reports[0].type, 'restore-suppression-input-backstop');
  assert.equal(reports[0].detail.released, false);
  assert.deepEqual(session._restoreSuppressionPendingInputs, []);
});

test('await and report every diagnostic flush rejection', async () => {
  const { _runDiagnosticFlushSteps } = loadServerFunctions(['_runDiagnosticFlushSteps']);
  const reports = [];
  let completed = false;

  const failures = await _runDiagnosticFlushSteps([
    { scope: 'coalescer', run: () => { throw new Error('sync flush failed'); } },
    { scope: 'diagnostics', run: async () => { throw new Error('async flush failed'); } },
    { scope: 'approvals', run: async () => { completed = true; } },
  ], {
    prefix: 'shutdown-diagnostics',
    report(scope, error, details) { reports.push({ scope, error, details }); },
  });

  assert.equal(completed, true);
  assert.equal(failures, 2);
  assert.deepEqual(reports.map(item => item.scope), [
    'shutdown-diagnostics:coalescer',
    'shutdown-diagnostics:diagnostics',
  ]);
});

test('fatal shutdown emits every failed step despite global throttling and never rejects', async () => {
  const { _runFatalShutdownSteps } = loadServerFunctions(['_runFatalShutdownSteps']);
  const lines = [];
  const exits = [];
  const sink = createErrorSink({
    name: 'fatal-test',
    logger: { warn() {}, error(line) { lines.push(line); } },
    minLogIntervalMs: 60_000,
    now: () => 1_000,
  });
  const fail = label => async () => { throw new Error(`${label} failed`); };

  await assert.doesNotReject(() => _runFatalShutdownSteps({
    code: 17,
    idleAnalysisShutdown: Promise.resolve({ timedOut: false }),
    flushDiagnostics: fail('diagnostics'),
    flushRequestGuard: fail('request guard'),
    drainOwnerWrites: fail('owner drain'),
    checkpointWal: fail('checkpoint'),
    closeDb: fail('close'),
    report: sink.report,
    exit(code) { exits.push(code); },
  }));

  assert.equal(lines.length, 5);
  assert.deepEqual(exits, [17]);
});

test('observes asynchronous startup diagnostic rejection with the exact sink scope', async () => {
  const { _observeStartupTaskDiagnostic } = loadServerFunctions(['_observeStartupTaskDiagnostic']);
  const reports = [];

  await _observeStartupTaskDiagnostic(
    Promise.reject(Object.assign(new Error('diagnostic write failed'), { code: 'SQLITE_IOERR_WRITE' })),
    'session-1',
    (scope, error, details) => reports.push({ scope, error, details }),
  );

  assert.equal(reports.length, 1);
  assert.equal(reports[0].scope, 'startup-task-write-failed:diagnostic');
  assert.equal(reports[0].details.sessionId, 'session-1');
});

test('fails closed when chmod of the local token cache fails', () => {
  const config = require('../lib/server-config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-config-'));
  const cache = path.join(dir, 'config.json');
  const originalChmod = fs.chmodSync;
  const reports = [];
  config.setErrorSink({ report: (scope, error, details) => reports.push({ scope, error, details }) });
  try {
    fs.chmodSync = () => { throw Object.assign(new Error('chmod denied'), { code: 'EPERM' }); };
    assert.equal(config._persistLocalCache(cache, { token: 'secret' }), false);
    assert.equal(fs.existsSync(cache), false);
    assert.deepEqual(reports.map((item) => item.scope), ['token-cache:chmod']);
    assert.equal(reports[0].details.severity, 'error');
  } finally {
    fs.chmodSync = originalChmod;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reports pidfile failures and has one diagnostic failure boundary', () => {
  const supervisor = source('lib/memda-supervisor.js');
  const server = source('server.js');

  assert.match(supervisor, /supervision:pidfile-write/);
  assert.match(supervisor, /errorSink = createErrorSink/);
  assert.match(server, /createMemdaSupervisor\(\{[\s\S]{0,500}errorSink,/);
  const publicDiagnostic = server.slice(
    server.indexOf('\nfunction recordSessionDiagnostic('),
    server.indexOf('\nfunction _inputSourceLabel('),
  );
  assert.doesNotMatch(publicDiagnostic, /try\s*\{/);
  assert.equal((server.match(/errorSink\.report\('diag-write-failed'/g) || []).length, 1);
});

test('reports a pidfile write failure without aborting the spawned supervisor', () => {
  const { EventEmitter } = require('node:events');
  const { createMemdaSupervisor } = require('../lib/memda-supervisor');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-pidfile-'));
  const reports = [];
  const child = new EventEmitter();
  child.pid = 4242;
  child.unref = () => {};
  const supervisor = createMemdaSupervisor({
    ctmDir: ROOT,
    configDir: path.join(dir, 'missing', 'config'),
    crashLogPath: path.join(dir, 'crash.log'),
    memdaPort: 4901,
    instanceTag: 'pidfile-test',
    spawnProcess: () => child,
    processOps: {
      pid: process.pid,
      kill() {},
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
    },
    errorSink: {
      report(scope, error) {
        reports.push({ scope, error });
      },
    },
    mcpMonitorIntervalMs: 0,
  });

  try {
    assert.equal(supervisor.spawnMemda('test'), 4242);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].scope, 'supervision:pidfile-write');
  } finally {
    supervisor.stopMcpReadinessMonitor();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('route contracts and server health snapshot remain wired', () => {
  const prompts = source('api-prompts.js');
  // The PUT /api/settings implementation moved out of api-prompts.js into lib/api/settings-write.js
  // (semantic ownership, after a merge pushed api-prompts.js over its size ceiling), so the two
  // shapes below are read from the module that OWNS them...
  const settingsWriter = source('lib/api/settings-write.js');
  const reviews = source('api-reviews.js');
  const server = source('server.js');
  const health = source('lib/api/health.js');

  assert.equal((prompts.match(/degraded: true/g) || []).length >= 7, true);
  assert.match(settingsWriter, /withSqliteBusyRetry\(async \(\) =>/);
  assert.match(settingsWriter, /classifySqliteError\(e\) === 'sqlite_busy'/);
  // ...and api-prompts.js must still be WIRED to that module (require + the thin wrapper the route
  // dispatches to), or the two shapes alone could pass from a file no route ever reaches.
  assert.match(prompts, /const settingsWrite = require\('\.\/lib\/api\/settings-write'\);/);
  assert.match(prompts, /return settingsWrite\.handlePutSettings\(req, res, \{/);
  assert.match(prompts, /m === 'PUT'\) return handlePutSettings\(req, res\);/);
  assert.match(prompts, /GET \/api\/prompts'[\s\S]{0,100}error/);
  assert.match(prompts, /POST \/api\/conversations\/import:file/);
  assert.match(prompts, /fallback: 'heuristic'/);
  assert.match(reviews, /\.catch\(e => reviewRouteError/);
  assert.doesNotMatch(reviews, /\.catch\(e => jsonResponse\(res, (?:400|500)/);
  assert.match(health, /errors: _deps\.errorSink\.snapshot\(\)/);
  assert.match(server, /offthread-read:\$\{op\}:unavailable/);
});

// ---- model-management: the setup routes never write the Memda default into .env or process.env ----

// Top-level handlers end where the next column-0 declaration starts (a brace scan trips on regex literals).
function sliceServerFunction(text, name) {
  const start = text.search(new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm'));
  assert.ok(start >= 0, `server.js is missing ${name}`);
  const next = text.slice(start + 1).search(/^(?:async\s+)?function\s|^const\s|^let\s/m);
  return text.slice(start, start + 1 + next);
}

// apiSetupTestKey/DetectKey/Save live in lib/api/setup.js (verbatim moves behind a
// `_deps` seam), so the harness context doubles as `_deps` there. apiSetupSetDefault /
// apiSetupSaveProvider moved on again (verbatim, same seam) to
// lib/api/setup-wizard-handlers.js, so that module is the last candidate.
const SETUP_MODULE = 'lib/api/setup-wizard-handlers.js';

// A moved body keeps its CALLS TO SIBLING DECLARATIONS bare (only the `_deps.`-injected identifiers
// were rebased, the move-only rule), so a handler sliced out on its own dies with
// "resolveCredentialRequest is not defined" as soon as that helper lands in the module beside it
// (a past move-only refactor). Slice those siblings into the same sandbox, and bind the module's own imports;
// `_deps` still comes from the harness context, exactly as the handler's own `_deps.` reads do.
const SETUP_MODULE_HELPERS = ['resolveCredentialRequest', '_detectDeps'];
function setupModuleImports() {
  const detect = require('../lib/setup-credential-detect');
  return {
    adoptDetectedCredential: detect.adoptDetectedCredential,
    rememberDetectedKey: detect.rememberDetectedKey,
    maskKey: detect.maskKey,
    DETECTED_CREDENTIAL_TOKEN: detect.DETECTED_CREDENTIAL_TOKEN,
    isValidAuthMethod: require('@memda/shared/plugin-host').isValidAuthMethod,
  };
}

function loadSetupRoute(name, context) {
  const decl = new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm');
  const rel = ['server.js', 'lib/api/setup.js', SETUP_MODULE].find((file) => decl.test(source(file)));
  const src = source(rel);
  const sandbox = { Promise, JSON, URL, ...context, _deps: context };
  let helpers = '';
  if (rel === SETUP_MODULE) {
    Object.assign(sandbox, setupModuleImports());
    helpers = `${SETUP_MODULE_HELPERS.map((helper) => {
      assert.ok(new RegExp(`^(?:async\\s+)?function\\s+${helper}\\s*\\(`, 'm').test(src), `${SETUP_MODULE} is missing ${helper}`);
      return sliceServerFunction(src, helper);
    }).join('\n')}\n`;
  }
  vm.runInNewContext(`${helpers}${sliceServerFunction(src, name)}\nthis.loaded = ${name};`, sandbox);
  return sandbox.loaded;
}

function routeHarness(tmpDir) {
  const overrides = [];
  const envAssigned = {};
  const processStub = { env: new Proxy({}, { set(t, k, v) { envAssigned[k] = v; t[k] = v; return true; } }) };
  const response = {};
  const done = new Promise((resolve) => {
    response.writeHead = (status) => { response.status = status; };
    response.end = (text) => { response.body = text ? JSON.parse(text) : null; resolve(response); };
  });
  return {
    overrides, envAssigned, response, done,
    context: {
      // handlers resolve the repo .env as <__dirname>/../.env; point that at a temp dir
      __dirname: path.join(tmpDir, 'ctm'),
      path: path, fs: fs, process: processStub, console,
      serverConfig: { override(n, v) { overrides.push(n); }, ANTHROPIC_API_KEY: 'sk-test' },
      atomicWriteFileSync: fs.writeFileSync,
      sanitizeSetupProviderType: (v) => String(v || '').toLowerCase(),
      SETUP_PROVIDER_TYPES: ['anthropic', 'openai'],
      SETUP_PROVIDER_NAMES: { anthropic: 'Anthropic' },
      SETUP_PROVIDER_ENV_KEYS: { anthropic: 'ANTHROPIC_API_KEY' },
      setupProviderTypeList: () => 'anthropic, openai',
      setupProviderAnswers: { providerSaveBody: (w) => ({ ok: true, owner_write: w.owner_write }) },
      setup: { clearSetupCache() {} },
      memdaSupervisor: { restartQuiet() {} },
      oauthProxySupervisor: { start() {}, stop() {}, isRunning: () => false, pushRoutesNow: () => Promise.resolve() },
      memdaOwnerWrite: async () => ({ owner_write: 'memda-api', default_provider: 'openai', default_model: 'gpt-x' }),
      getMemdaDefaultModelSelection: async () => ({ model_id: '', model_provider: '' }),
      resolveSetupDefaultSelection: ({ model }) => ({ ok: true, requestedModel: model || '', targetModel: model || 'gpt-x' }),
      getMemdaStatusData: async () => ({ memda_provider: 'anthropic', memda_model: 'stored-model' }),
      MODEL_PROBE_ORDER: ['probe-a', 'probe-b'],
      probeModel: async () => ({ model: 'probe-a' }),
    },
  };
}

function postBody(json) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => { req.emit('data', JSON.stringify(json)); req.emit('end'); });
  return req;
}

test('set-default, save-provider and test-key leave .env byte-identical and never assign MEMDA_MODEL / MEMDA_PROVIDER', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ac2d-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'ctm'));
    const envFile = path.join(tmpDir, '.env');
    const original = 'ANTHROPIC_API_KEY=sk-existing\nMEMDA_MODEL=stale-env-model\nMEMDA_PROVIDER=stale-env-provider\n';
    fs.writeFileSync(envFile, original);

    const cases = [
      ['apiSetupSetDefault', () => postBody({ type: 'openai', model: 'gpt-x' }), new URL('http://x/api/setup/set-default')],
      ['apiSetupSaveProvider', () => postBody({ type: 'openai', model: 'gpt-x', set_default: true }), new URL('http://x/api/setup/save-provider')],
      ['apiSetupTestKey', () => null, new URL('http://x/api/setup/test-key?provider=anthropic')],
    ];
    for (const [name, makeReq, url] of cases) {
      const h = routeHarness(tmpDir);
      const route = loadSetupRoute(name, h.context);
      await route(makeReq(), { writeHead: h.response.writeHead, end: h.response.end }, url);
      const response = await h.done;
      assert.equal(response.status, 200, `${name} status ${JSON.stringify(response.body)}`);
      assert.equal(fs.readFileSync(envFile, 'utf8'), original, `${name} must not touch .env`);
      assert.deepEqual(Object.keys(h.envAssigned).filter((k) => /^MEMDA_(MODEL|PROVIDER)$/.test(k)), [], `${name} must not assign process.env`);
      assert.deepEqual(h.overrides.filter((n) => /^MEMDA_(MODEL|PROVIDER)$/.test(n)), [], `${name} must not override MEMDA_MODEL/MEMDA_PROVIDER`);
      if (name === 'apiSetupTestKey') assert.deepEqual(response.body, { ok: true, model: 'probe-a' }, 'test-key returns the probed model in JSON only, first probe is MODEL_PROBE_ORDER[0]');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
