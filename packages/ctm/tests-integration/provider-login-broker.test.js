'use strict';

// The sign-in tab contract:
// "Sign in" on the Coding Agents card opens a REAL CTM terminal tab that runs the
// provider CLI's own login, and the card renders the flow it creates.
//
// These cases replaced the parser/hint-extraction tests here: the tab's argv and the
// flow record are the contract now, not scraped output. The browser half of the proof
// (on a `tools/dev.sh --fresh` instance with fake CLIs on PATH) is
// covered by the browser checks.
//
// THE TAB'S ARGV IS A LOGIN SHELL THAT `exec`s THE CLI, not the CLI as `cmd`:
//   1. the request asks for agent type `shell`, and prepareCreate derives the agent type
//      from `cmd` (lib/session-create/prepared.js -> detectAgentType), so a CLI `cmd`
//      would make this a claude/codex tab (hooks, resume row, model pin);
//   2. a `cmd` matching /(^|\/)claude(\s|$)/ makes lib/create/resolve-launch-params.js
//      append `--session-id <uuid>` and the approval hook append `--settings <json>`,
//      and the real CLI rejects both after a subcommand:
//        $ claude auth login --session-id 00000000-0000-0000-0000-000000000000
//        error: unknown option '--session-id'
//      so the literal `cmd = claude` form kills the login tab on its first frame.
// The exec line asserted below is the exact argv the CLI receives.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProviderLoginBroker, DEFAULT_PROVIDERS, normalizeLoginCode } = require('../lib/provider-login-broker');
const { browserShimPath, loginTabShell } = require('../lib/provider-login-tab');
const providersApi = require('../lib/api/providers');
const { dispatchApi } = require('../lib/api-router');

const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
const modelsTabSource = readFrontendSource('js/app/models-tab.js'); // static assertions only
let modelsTabProgram;

function loadModelsTabProgram(context) {
  const fixtures = { ...context };
  context.localStorage = context.localStorage || { getItem: () => null };
  runFrontendProgram(modelsTabProgram, context);
  Object.assign(context, fixtures); // original unit collaborators, after full program initialization
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let root = null;
test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-coding-agent-signin-'));
  modelsTabProgram = await captureFrontendProgram('js/app/models-tab.js');
});
test.after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

let seq = 0;
function tempDir(prefix) {
  return fs.mkdtempSync(path.join(root, `${prefix}-${++seq}-`));
}

// ── the login tab (broker + route) ─────────────────────────────────────────

// The hosted PTY adapter surface the broker uses: `onExit` (settle) and `onData`
// (capture). Both return a disposable subscription, like node-pty / the session host do.
function fakeSession(id) {
  const listeners = [];
  const dataListeners = new Set();
  return {
    id,
    listeners,
    _textTail: '',
    ptyProcess: {
      onExit(cb) {
        listeners.push(cb);
        return { dispose() { const at = listeners.indexOf(cb); if (at >= 0) listeners.splice(at, 1); } };
      },
      onData(cb) {
        dataListeners.add(cb);
        return { dispose() { dataListeners.delete(cb); } };
      },
    },
    emitData(chunk) { for (const cb of [...dataListeners]) cb(chunk); },
    dataListenerCount() { return dataListeners.size; },
  };
}

// The session-create dep is stubbed: nothing is ever spawned by this file.
function makeTabBroker(overrides = {}) {
  const configDir = tempDir('cfg');
  const created = [];
  const sessions = new Map();
  const invalidated = [];
  const broker = new ProviderLoginBroker({
    configDir,
    env: { HOME: configDir, SHELL: '/bin/zsh' },
    probeAll: async () => ({}),
    resolveCli: (bin) => `/opt/fake/bin/${bin}`,
    invalidateAccount: (agentId) => invalidated.push(agentId),
    createSession: async (msg) => {
      created.push(msg);
      const session = fakeSession(msg.id);
      sessions.set(msg.id, session);
      return session;
    },
    getSession: (id) => sessions.get(id) || null,
    ...overrides,
  });
  return { broker, created, sessions, invalidated, configDir };
}

// Mirrors CTM's own PTY exit handler (server.js): the fact is stamped on the session
// AND delivered to the subscribers.
function exitSession(session, exitCode) {
  for (const cb of session.listeners.slice()) cb({ exitCode, signal: undefined });
}

function fakeRes() {
  const res = {
    statusCode: null,
    body: '',
    writeHead(code) { res.statusCode = code; },
    end(chunk) { res.body = chunk || ''; },
  };
  return res;
}

test('POST opens a tab whose exec line is the CLI login, with the headless BROWSER shim', async () => {
  const { broker, created, configDir } = makeTabBroker();

  const result = await broker.start('claude');
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'claude');
  assert.match(result.sessionId, UUID_RE);
  assert.equal(result.flow.status, 'running');
  assert.equal(result.flow.sessionId, result.sessionId);
  assert.equal(result.flow.exitCode, null);

  assert.equal(created.length, 1);
  const msg = created[0];
  assert.equal(msg.id, result.sessionId);
  assert.equal(msg.cmd, '/bin/zsh');
  assert.deepEqual(msg.args, ['-l', '-c', "exec '/opt/fake/bin/claude' auth login"]);
  assert.equal(msg.title, 'Sign in: Claude Code');
  assert.equal(msg.cwd, configDir);
  assert.equal(msg.createCwd, false);
  assert.ok(path.isAbsolute(msg.env.BROWSER), 'the BROWSER shim path must be absolute');
  assert.equal(msg.env.BROWSER, browserShimPath());
  assert.equal(msg.env.HOME, configDir);
  assert.equal(msg.env.CTM_PROVIDER_LOGIN_PROVIDER, 'claude');
  assert.equal(msg.env.CTM_PROVIDER_LOGIN_URL_SINK, path.join(configDir, 'provider-login-urls.jsonl'));

  const codex = await broker.start('codex');
  assert.equal(codex.ok, true);
  assert.deepEqual(created[1].args, ['-l', '-c', "exec '/opt/fake/bin/codex' login --device-auth"]);
  assert.equal(created[1].title, 'Sign in: Codex');
  assert.equal(created[1].env.CTM_PROVIDER_LOGIN_PROVIDER, 'codex');
});

test('the login argv comes from DEFAULT_PROVIDERS.command — the CLI is never the tab command', () => {
  assert.deepEqual(DEFAULT_PROVIDERS.claude.command, ['claude', 'auth', 'login']);
  assert.deepEqual(DEFAULT_PROVIDERS.codex.command, ['codex', 'login', '--device-auth']);
  assert.deepEqual(DEFAULT_PROVIDERS.gws.command, []);
  assert.equal(DEFAULT_PROVIDERS.claude.agentId, 'claude-code');
  assert.equal(DEFAULT_PROVIDERS.codex.agentId, 'codex');
});

test('the sink is configurable and the login cwd defaults to the home directory', async () => {
  const fakeHome = tempDir('home');
  const sink = path.join(fakeHome, 'custom-sink.jsonl');
  const { broker, created } = makeTabBroker({
    env: { HOME: fakeHome, SHELL: '/bin/zsh', CTM_PROVIDER_LOGIN_URL_SINK: sink },
  });
  await broker.start('claude', { cwd: '/definitely/not/a/directory' });
  assert.equal(created[0].cwd, fakeHome);
  assert.equal(created[0].env.CTM_PROVIDER_LOGIN_URL_SINK, sink);

  const other = makeTabBroker({ env: { HOME: fakeHome, SHELL: '/bin/zsh' } });
  await other.broker.start('claude', { cwd: fs.realpathSync(os.tmpdir()) });
  assert.equal(other.created[0].cwd, fs.realpathSync(os.tmpdir()));
});

test('a second POST while the tab is alive is 409 provider_login_already_running', async () => {
  const { broker, created } = makeTabBroker();
  const first = await broker.start('claude');
  const second = await broker.start('claude');
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
  assert.equal(second.error, 'provider_login_already_running');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(created.length, 1, 'no second tab may be created while the first is alive');
});

test('exit 0 settles the flow completed and re-probes the agent', async () => {
  const { broker, sessions, invalidated } = makeTabBroker();
  const first = await broker.start('claude');
  exitSession(sessions.get(first.sessionId), 0);
  const state = await broker.getState();
  assert.equal(state.providers.claude.flow.status, 'completed');
  assert.equal(state.providers.claude.flow.exitCode, 0);
  assert.equal(state.providers.claude.flow.sessionId, first.sessionId);
  assert.ok(state.providers.claude.flow.exitedAt, 'the exit must be timestamped');
  assert.deepEqual(invalidated, ['claude-code']);
  // A settled flow no longer blocks a new tab.
  const next = await broker.start('claude');
  assert.equal(next.ok, true);
  assert.notEqual(next.sessionId, first.sessionId);
});

test('a non-zero exit settles the flow failed with its exit code', async () => {
  const { broker, sessions, invalidated } = makeTabBroker();
  const first = await broker.start('codex');
  exitSession(sessions.get(first.sessionId), 1);
  const state = await broker.getState();
  assert.equal(state.providers.codex.flow.status, 'failed');
  assert.equal(state.providers.codex.flow.exitCode, 1);
  assert.deepEqual(invalidated, ['codex']);
});

test('a tab that exits before the broker subscribes is still settled', async () => {
  const invalidated = [];
  const { broker } = makeTabBroker({
    invalidateAccount: (agentId) => invalidated.push(agentId),
    createSession: async (msg) => {
      const session = fakeSession(msg.id);
      session._exitCode = 0;
      session._exitSignal = null;
      return session;
    },
  });
  const result = await broker.start('claude');
  assert.equal(result.ok, true);
  const state = await broker.getState();
  assert.equal(state.providers.claude.flow.status, 'completed');
  assert.deepEqual(invalidated, ['claude-code']);
});

test('a create failure is a failed flow, never a silent success', async () => {
  const { broker } = makeTabBroker({ createSession: async () => { throw new Error('spawn refused'); } });
  const result = await broker.start('claude');
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(result.error, 'provider_login_failed');
  const state = await broker.getState();
  assert.equal(state.providers.claude.flow.status, 'failed');
  assert.match(state.providers.claude.flow.error, /spawn refused/);
});

test('an unknown provider is 404 and gws keeps its non-tab path', async () => {
  const { broker, created } = makeTabBroker();
  assert.equal((await broker.start('nope')).status, 404);
  const gws = await broker.start('gws');
  assert.equal(gws.status, 409);
  assert.equal(gws.error, 'provider_login_not_supported');
  assert.equal(created.length, 0, 'gws must not open a login tab');
});

test('the POST route takes the body cwd, answers the flow record, and 409s a live tab', async () => {
  const { broker, created, configDir } = makeTabBroker();
  providersApi.configure({
    providerLoginBroker: broker,
    readJsonRequestBody: async () => ({ cwd: configDir }),
  });
  providersApi.register();

  const res = fakeRes();
  const handled = await dispatchApi(
    { method: 'POST' },
    res,
    new URL('http://127.0.0.1/api/providers/claude/login'),
    { 1: 'claude' },
  );
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.provider, 'claude');
  assert.match(body.sessionId, UUID_RE);
  assert.equal(created[0].cwd, configDir);

  const conflict = fakeRes();
  await dispatchApi({ method: 'POST' }, conflict, new URL('http://127.0.0.1/api/providers/claude/login'), { 1: 'claude' });
  assert.equal(conflict.statusCode, 409);
  assert.equal(JSON.parse(conflict.body).error, 'provider_login_already_running');
});


test('a URL recorded BEFORE this flow started belongs to the previous attempt and never promotes it', async () => {
  const { broker, configDir } = makeTabBroker();
  const sink = path.join(configDir, 'provider-login-urls.jsonl');
  fs.writeFileSync(sink, JSON.stringify({ provider: 'claude', url: 'https://claude.ai/old', at: '2000-01-01T00:00:00.000Z' }) + '\n');
  const result = await broker.start('claude');
  assert.equal(result.ok, true);
  let state = await broker.getState();
  assert.equal(state.providers.claude.flow.status, 'running', 'a stale URL must not read as awaiting_user');
  assert.equal(state.providers.claude.flow.verificationUrl, '');
  // A URL recorded after the flow started is this flow's evidence.
  fs.appendFileSync(sink, JSON.stringify({ provider: 'claude', url: 'https://claude.ai/new', at: new Date(Date.now() + 1000).toISOString() }) + '\n');
  state = await broker.getState();
  assert.equal(state.providers.claude.flow.status, 'awaiting_user');
  assert.equal(state.providers.claude.flow.verificationUrl, 'https://claude.ai/new');
});

// ── the card (public/js/app/models-tab.js) ─────────────────────────────────

// Source extraction below is inspection only, for the unchanged host-independence
// assertion. Runtime helpers execute the complete captured models-tab response.
function functionSource(name) {
  const marker = `function ${name}(`;
  const start = modelsTabSource.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist in public/js/app/models-tab.js`);
  const bodyStart = modelsTabSource.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < modelsTabSource.length; i += 1) {
    if (modelsTabSource[i] === '{') depth += 1;
    if (modelsTabSource[i] === '}') {
      depth -= 1;
      if (depth === 0) return modelsTabSource.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

const SIGN_IN_FUNCTIONS = [
  '_modelsCodingAgentStatusFor',
  '_modelsProviderIdForPreset',
  '_modelsProviderLoginEntry',
  '_modelsCodingAgentAccountFor',
  '_modelsProviderLoginFlowFor',
  '_modelsProviderLoginFlowIsOpen',
  '_modelsCodingAgentAccountText',
  '_modelsCodingAgentAccountTitle',
  '_modelsCodingAgentAccountColor',
  '_modelsProviderLoginLoopbackHost',
  '_modelsProviderLoginUrl',
  '_modelsProviderLoginHintStyle',
  '_modelsProviderLoginButtonStyle',
  '_modelsProviderLoginErrorText',
  '_modelsProviderLoginCodeEntryHtml',
  // The machine scope fragment the POST/GET URLs append.
  '_modelsProviderLoginMachineScope',
  '_modelsProviderLoginActionsHtml',
  '_modelsProviderLoginSubmitCode',
  '_modelsProviderLoginCopyCode',
  '_modelsProviderLoginHasOpenFlow',
];

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cliReadyStatus(hooksInstalled = true) {
  return {
    available: { agents: { claude: { available: true, path: '/usr/local/bin/claude' } } },
    hooks: { agents: { 'claude-code': { installed: hooksInstalled } } },
  };
}

function account(signedIn, extra = {}) {
  return {
    agentId: 'claude-code',
    signedIn,
    email: extra.email || '',
    plan: extra.plan || '',
    authMethod: '',
    credential: { present: false, path: '', mtime: '' },
    reason: extra.reason || '',
    detail: extra.detail || '',
    checkedAt: '2026-10-18T00:00:00.000Z',
  };
}

// `host` is only ever read to prove the card is host-independent.
// `overrides` carries the per-test stubs (fetch, _modelsProviderLoginRefresh, toast,
// navigator) the code-entry helpers need.
function loadSignInHelpers({ agentStatus = cliReadyStatus(), login = null, host = '127.0.0.1:1', overrides = {} } = {}) {
  const context = {
    escHtml,
    URL,
    location: { host, href: `http://${host}/` },
    _modelsAgentStatus: agentStatus,
    _modelsAgentStatusLoading: false,
    _modelsProviderLogin: login,
    _MODELS_PROVIDER_LOGIN_OPEN_STATUSES: ['starting', 'running', 'awaiting_user'],
    setTimeout: () => 0,
    clearTimeout: () => {},
    _modelsRefreshAgentStatusUi: () => {},
    _modelsApiUrl: (p) => p,
    fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve(null) }),
    toast: () => {},
    ...overrides,
  };
  loadModelsTabProgram(context);
  return context;
}

const CLAUDE_PRESET = { id: 'claude-code', cli: 'claude', name: 'Claude Code' };
const CODEX_PRESET = { id: 'codex', cli: 'codex', name: 'Codex' };
const GEMINI_PRESET = { id: 'gemini-cli', cli: 'gemini', name: 'Gemini CLI' };

const loginPayload = (providers) => ({ ok: true, providers });

test('a signed-out agent reads "Sign in needed" and never "Ready"', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(false), flow: null } }),
  });
  const status = ctx._modelsCodingAgentStatusFor(CLAUDE_PRESET, ctx._modelsCodingAgentAccountFor(CLAUDE_PRESET));
  assert.equal(status.state, 'signin');
  assert.equal(status.label, 'Sign in needed');
  assert.equal(status.color, '#e0af68');
  assert.equal(status.signedIn, false);
  assert.notEqual(status.state, 'ready');
});

test('a signed-in agent is unchanged — still Ready when the CLI and hooks are there', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(true, { email: 'a@b.test', plan: 'max' }), flow: null } }),
  });
  const status = ctx._modelsCodingAgentStatusFor(CLAUDE_PRESET, ctx._modelsCodingAgentAccountFor(CLAUDE_PRESET));
  assert.equal(status.state, 'ready');
  assert.equal(status.label, 'Ready');
  assert.equal(status.signedIn, true);
});

test('an unknown probe (signedIn null) never blocks the state machine', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(null, { reason: 'probe_unavailable' }), flow: null } }),
  });
  const status = ctx._modelsCodingAgentStatusFor(CLAUDE_PRESET, ctx._modelsCodingAgentAccountFor(CLAUDE_PRESET));
  assert.equal(status.state, 'ready');
  assert.equal(status.signedIn, null);
  // ...and the reason travels with it, for the pill's title.
  assert.equal(status.accountReason, 'probe_unavailable');
});

test('sign-in sits between "Enable live status" and "Ready": missing hooks still win', () => {
  const ctx = loadSignInHelpers({
    agentStatus: cliReadyStatus(false),
    login: loginPayload({ claude: { id: 'claude', account: account(false), flow: null } }),
  });
  const status = ctx._modelsCodingAgentStatusFor(CLAUDE_PRESET, ctx._modelsCodingAgentAccountFor(CLAUDE_PRESET));
  assert.equal(status.state, 'needs-hooks');
});

// An unanswered probe is "Account: unknown". The probe's machine reason
// ('cli_missing', 'probe_unavailable', ...) is a diagnostic for the row's title,
// never the visible value.
test('the Account row reads email · plan, "Not signed in", or a plain "Unknown"', () => {
  const signedIn = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(true, { email: 'a@b.test', plan: 'max' }), flow: null } }),
  });
  assert.equal(signedIn._modelsCodingAgentAccountText(CLAUDE_PRESET), 'a@b.test · max');
  assert.equal(signedIn._modelsCodingAgentAccountTitle(CLAUDE_PRESET), '');

  const noPlan = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(true), flow: null } }),
  });
  assert.equal(noPlan._modelsCodingAgentAccountText(CLAUDE_PRESET), 'signed in');

  const signedOut = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(false), flow: null } }),
  });
  assert.equal(signedOut._modelsCodingAgentAccountText(CLAUDE_PRESET), 'Not signed in');
  assert.equal(signedOut._modelsCodingAgentAccountTitle(CLAUDE_PRESET), '');

  const unknown = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(null, { reason: 'cli_missing' }), flow: null } }),
  });
  assert.equal(unknown._modelsCodingAgentAccountText(CLAUDE_PRESET), 'Unknown');
  assert.equal(unknown._modelsCodingAgentAccountTitle(CLAUDE_PRESET), 'Login probe: cli_missing');

  // No payload at all (the fetch failed) is still honest, and never claims a login.
  const none = loadSignInHelpers({});
  assert.equal(none._modelsCodingAgentAccountText(CLAUDE_PRESET), 'Unknown');
  assert.equal(none._modelsCodingAgentAccountTitle(CLAUDE_PRESET), 'Login probe: unavailable');
});

test('only claude-code and codex get an Account row and sign-in actions', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(false), flow: null } }),
  });
  assert.equal(ctx._modelsProviderIdForPreset(GEMINI_PRESET), '');
  assert.equal(ctx._modelsProviderLoginActionsHtml(GEMINI_PRESET), '');
  assert.equal(ctx._modelsCodingAgentAccountFor(GEMINI_PRESET), null);
  // The card wires the row and the actions for exactly those two presets.
  assert.ok(/preset\.id === 'codex' \|\| preset\.id === 'claude-code'/.test(modelsTabSource));
  assert.ok(modelsTabSource.includes("_modelsProviderIdForPreset(preset) ? _modelsCodingAgentMeta('Account'"));
  assert.ok(modelsTabSource.includes('_modelsProviderLoginActionsHtml(preset)'));
});

test('signed out with no flow renders the Sign in button', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({ claude: { id: 'claude', account: account(false), flow: null } }),
  });
  const html = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET);
  assert.ok(html.includes('data-sign-in-agent="claude-code"'), html);
  assert.ok(html.includes('>Sign in<'), html);
  assert.equal(html.includes('data-show-sign-in-tab'), false);
});

test('an open flow renders the link, the code-entry fragment and the Show sign-in tab button', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({
      claude: {
        id: 'claude',
        account: account(false),
        flow: { id: 'f1', sessionId: 'sess-1', status: 'awaiting_user', verificationUrl: 'https://claude.ai/oauth?code=ABC', codeEntry: 'paste', exitCode: null },
      },
    }),
  });
  const html = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET);
  assert.ok(html.includes('href="https://claude.ai/oauth?code=ABC"'), html);
  assert.ok(html.includes('target="_blank"'), html);
  assert.ok(html.includes('rel="noopener"'), html);
  assert.ok(html.includes('>Open sign-in page<'), html);
  assert.ok(html.includes('data-sign-in-code '), html);
  assert.ok(html.includes('>Submit code<'), html);
  assert.ok(html.includes('data-show-sign-in-tab="sess-1"'), html);
  assert.ok(html.includes('>Show sign-in tab<'), html);
  // The misleading old hint ("Enter the code shown in the sign-in tab") is gone.
  assert.equal(modelsTabSource.includes('Enter the code shown in the sign-in tab'), false);
  // No second Sign in button while a tab is open.
  assert.equal(html.includes('data-sign-in-agent'), false);
});

test('a non-https verification URL never becomes an href', () => {
  for (const bad of ['javascript:alert(1)', 'http://claude.ai/oauth', 'not a url', '']) {
    const ctx = loadSignInHelpers({
      login: loginPayload({
        claude: { id: 'claude', account: account(false), flow: { id: 'f1', sessionId: 's1', status: 'running', verificationUrl: bad, exitCode: null } },
      }),
    });
    const html = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET);
    assert.equal(html.includes('data-open-sign-in-page'), false, `render no link for ${JSON.stringify(bad)}`);
    assert.equal(html.includes('href='), false, `no href at all for ${JSON.stringify(bad)}`);
    assert.ok(html.includes('data-show-sign-in-tab'), 'the tab button stays');
  }
});

test("a failed flow says so with its exit code and offers Sign in again", () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({
      claude: { id: 'claude', account: account(false), flow: { id: 'f1', sessionId: 's1', status: 'failed', verificationUrl: '', exitCode: 1 } },
    }),
  });
  const html = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET);
  assert.ok(html.includes('Sign-in failed (exit 1). Try again.'), html);
  assert.ok(html.includes('data-sign-in-agent="claude-code"'), html);
});

test('a completed flow renders no sign-in UI (the probe has the last word)', () => {
  const ctx = loadSignInHelpers({
    login: loginPayload({
      claude: { id: 'claude', account: account(true, { email: 'a@b.test' }), flow: { id: 'f1', sessionId: 's1', status: 'completed', verificationUrl: '', exitCode: 0 } },
    }),
  });
  assert.equal(ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET), '');
});

test('the same card markup on 127.0.0.1:1 and dev.localhost:1', () => {
  const payload = loginPayload({
    claude: { id: 'claude', account: account(false), flow: null },
    codex: {
      id: 'codex',
      account: account(null, { reason: 'probe_unavailable' }),
      flow: { id: 'f2', sessionId: 'sess-2', status: 'awaiting_user', verificationUrl: 'https://auth.openai.com/device', exitCode: null },
    },
  });
  const a = loadSignInHelpers({ login: payload, host: '127.0.0.1:1' });
  const b = loadSignInHelpers({ login: payload, host: 'dev.localhost:1' });
  assert.equal(
    a._modelsProviderLoginActionsHtml(CLAUDE_PRESET),
    b._modelsProviderLoginActionsHtml(CLAUDE_PRESET),
  );
  assert.equal(
    a._modelsProviderLoginActionsHtml(CODEX_PRESET),
    b._modelsProviderLoginActionsHtml(CODEX_PRESET),
  );
  // The status pill (label + title) is host-independent too.
  const pillA = a._modelsCodingAgentStatusFor(CODEX_PRESET, a._modelsCodingAgentAccountFor(CODEX_PRESET));
  const pillB = b._modelsCodingAgentStatusFor(CODEX_PRESET, b._modelsCodingAgentAccountFor(CODEX_PRESET));
  assert.deepEqual(
    { label: pillA.label, state: pillA.state, reason: pillA.accountReason },
    { label: pillB.label, state: pillB.state, reason: pillB.accountReason },
  );
  // And nothing in the slice reads the host in the first place.
  assert.equal(/location\.(host|hostname|origin)/.test(SIGN_IN_FUNCTIONS.map(functionSource).join('\n')), false);
});

test('the sign-in markup is inside renderModelsCodingAgentRoutes\' DOMPurify allowlist', () => {
  const renderAt = modelsTabSource.indexOf('function renderModelsCodingAgentRoutes');
  assert.notEqual(renderAt, -1);
  const sanitizeAt = modelsTabSource.indexOf('el.innerHTML = DOMPurify.sanitize(h, {', renderAt);
  assert.notEqual(sanitizeAt, -1);
  const sanitizeCall = modelsTabSource.slice(sanitizeAt, modelsTabSource.indexOf('});', sanitizeAt) + 3);
  const addAttr = (/ADD_ATTR:\s*\[([^\]]*)\]/.exec(sanitizeCall) || [])[1] || '';
  const attrs = addAttr.split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);

  const ctx = loadSignInHelpers({
    login: loginPayload({
      claude: { id: 'claude', account: account(false), flow: { id: 'f1', sessionId: 's1', status: 'awaiting_user', verificationUrl: 'https://claude.ai/x', exitCode: null } },
    }),
  });
  const html = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET)
    + ctx._modelsProviderLoginActionsHtml({ id: 'codex', cli: 'codex' });
  const emitted = new Set(Array.from(html.matchAll(/\s([a-z-]+[a-z])=/g)).map((m) => m[1]));
  for (const attr of ['data-open-sign-in-page', 'data-sign-in-hint', 'data-show-sign-in-tab', 'data-sign-in-agent', 'href', 'target', 'rel']) {
    assert.ok(attrs.includes(attr), attr + ' must be in the coding-agent-routes ADD_ATTR list');
  }
  for (const attr of emitted) {
    if (attr === 'style' || attr === 'type') continue;
    assert.ok(attrs.includes(attr), attr + ' emitted by the sign-in markup but missing from ADD_ATTR — DOMPurify would strip it');
  }
});

// ── The card's sign-in action area ─────────────────

const OPEN_FLOW_BASE = {
  id: 'f1',
  sessionId: '',
  status: 'awaiting_user',
  verificationUrl: 'https://claude.example.test/oauth/authorize?code=true',
  exitCode: null,
};

// The card's action area for a provider, as the polling render builds it.
function actionsFor(flow, preset = CLAUDE_PRESET) {
  const providerId = preset.id === 'codex' ? 'codex' : 'claude';
  const ctx = loadSignInHelpers({
    login: loginPayload({ [providerId]: { id: providerId, account: account(false), flow } }),
  });
  return ctx._modelsProviderLoginActionsHtml(preset);
}

function signInHint(html) {
  const m = /<span data-sign-in-hint[^>]*>([\s\S]*?)<\/span>/.exec(html);
  return m ? m[1] : null;
}

// The card's own DOMPurify allow-list, sliced out of the source (the browser
// sanitizer is the vendor bundle, so the names are proven against the call itself).
function codingAgentCardAddAttr() {
  const renderAt = modelsTabSource.indexOf('function renderModelsCodingAgentRoutes');
  assert.notEqual(renderAt, -1, 'renderModelsCodingAgentRoutes must exist');
  const sanitizeAt = modelsTabSource.indexOf('el.innerHTML = DOMPurify.sanitize(h, {', renderAt);
  assert.notEqual(sanitizeAt, -1);
  const sanitizeCall = modelsTabSource.slice(sanitizeAt, modelsTabSource.indexOf('});', sanitizeAt) + 3);
  const addAttr = (/ADD_ATTR:\s*\[([^\]]*)\]/.exec(sanitizeCall) || [])[1] || '';
  return addAttr.split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
}

test('the fragment follows flow.codeEntry — code box, code + Copy, or waiting', () => {
  const paste = actionsFor({ ...OPEN_FLOW_BASE, codeEntry: 'paste' });
  assert.ok(paste.includes('data-sign-in-code '), paste);
  assert.ok(paste.includes('type="text"'), paste);
  assert.ok(paste.includes('inputmode="text"'), paste);
  assert.ok(paste.includes('autocomplete="off"'), paste);
  assert.ok(paste.includes('spellcheck="false"'), paste);
  assert.ok(paste.includes('placeholder="Paste the code from the sign-in page"'), paste);
  assert.ok(paste.includes('data-sign-in-code-submit'), paste);
  assert.ok(paste.includes('>Submit code<'), paste);
  assert.ok(paste.includes('data-sign-in-error'), paste);
  assert.equal(paste.includes('data-sign-in-user-code'), false, paste);
  assert.equal(paste.includes('data-sign-in-copy-code'), false, paste);
  assert.equal(
    signInHint(paste),
    'After you sign in, the page shows a code. Paste it here (the page address works too).',
  );
  assert.equal(signInHint(paste).includes('tab'), false, 'the paste hint must never send the user to the tab');

  const browser = actionsFor({ ...OPEN_FLOW_BASE, codeEntry: 'browser', userCode: 'A12B-CD3EF' });
  assert.ok(browser.includes('<code data-sign-in-user-code'), browser);
  assert.ok(browser.includes('A12B-CD3EF</code>'), browser);
  assert.ok(browser.includes('data-sign-in-copy-code'), browser);
  assert.ok(browser.includes('>Copy code<'), browser);
  assert.equal(signInHint(browser), 'Enter this code on the sign-in page.');
  assert.equal(browser.includes('data-sign-in-code-submit'), false, browser);
  assert.equal(browser.includes('data-sign-in-error'), false, browser);

  const waiting = actionsFor({ ...OPEN_FLOW_BASE, codeEntry: '' });
  assert.equal(signInHint(waiting), 'Waiting for the sign-in page…');
  for (const attr of ['data-sign-in-user-code', 'data-sign-in-copy-code', 'data-sign-in-code-submit', 'data-sign-in-error']) {
    assert.equal(waiting.includes(attr), false, `${attr} must not render before the code entry is known`);
  }
  assert.equal(waiting.includes('<input'), false, waiting);
  // An undefined codeEntry (an older flow record) waits too, never guesses.
  assert.equal(signInHint(actionsFor({ ...OPEN_FLOW_BASE })), 'Waiting for the sign-in page…');

  // The link is rendered for every codeEntry, the tab button only for a local tab.
  for (const html of [paste, browser, waiting]) {
    assert.ok(html.includes('data-open-sign-in-page'), html);
    assert.equal(html.includes('data-show-sign-in-tab'), false, html);
  }
  assert.ok(actionsFor({ ...OPEN_FLOW_BASE, codeEntry: 'paste', sessionId: 'sess-9' }).includes('data-show-sign-in-tab="sess-9"'));
  // The same fragment on another host: nothing in it reads location.
  const otherHost = loadSignInHelpers({
    host: 'dev.localhost:1',
    login: loginPayload({ claude: { id: 'claude', account: account(false), flow: { ...OPEN_FLOW_BASE, codeEntry: 'paste' } } }),
  });
  assert.equal(otherHost._modelsProviderLoginActionsHtml(CLAUDE_PRESET), paste);
});

test('_modelsProviderLoginUrl refuses loopback — its own host and its redirect_uri', () => {
  const ctx = loadSignInHelpers({});
  const url = ctx._modelsProviderLoginUrl;

  assert.equal(url('http://localhost:49531/callback'), '');
  assert.equal(url('https://localhost:49531/callback'), '');
  assert.equal(url('https://127.0.0.1:49531/callback'), '');
  assert.equal(url('https://[::1]:49531/callback'), '');
  assert.equal(
    url('https://claude.example.test/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A49531%2Fcallback'),
    '',
  );
  assert.equal(
    url('https://claude.example.test/oauth/authorize?redirect_uri=https%3A%2F%2F127.0.0.1%3A49531%2Fcallback&state=x'),
    '',
  );
  // A public link, loopback nowhere in it, is returned unchanged.
  const good = 'https://claude.example.test/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.example.test%2Foauth%2Fcode%2Fcallback&state=x';
  assert.equal(url(good), good);
  assert.equal(url('javascript:alert(1)'), '');
  // A redirect_uri that is not a URL at all cannot make a public link loopback.
  assert.equal(url('https://claude.example.test/oauth/authorize?redirect_uri=not-a-url'), 'https://claude.example.test/oauth/authorize?redirect_uri=not-a-url');

  // The card renders no anchor (and no href at all) for a loopback verification URL.
  const html = actionsFor({ ...OPEN_FLOW_BASE, verificationUrl: 'https://localhost:49531/callback', codeEntry: 'paste' });
  assert.equal(html.includes('data-open-sign-in-page'), false, html);
  assert.equal(html.includes('href='), false, html);
  assert.ok(html.includes('data-sign-in-code-submit'), 'the code box still renders — only the link is refused');
});

test('every refusal id maps to its copy, and an unknown id still names itself', () => {
  const ctx = loadSignInHelpers({});
  const text = ctx._modelsProviderLoginErrorText;

  assert.equal(
    text('code_format_invalid'),
    "That doesn't look like a sign-in code. Paste the code, or the page address, from the sign-in page.",
  );
  assert.equal(text('code_state_mismatch'), 'That code is from a different sign-in. Use the link above and try again.');
  assert.equal(text('code_from_loopback_redirect'), 'That page came from a localhost link. Use the Open sign-in page link above.');
  assert.equal(text('login_tab_gone'), 'The sign-in tab closed. Start Sign in again.');
  assert.equal(text('provider_login_not_open'), 'The sign-in tab closed. Start Sign in again.');
  assert.equal(text('code_entry_not_supported'), 'This sign-in does not take a code here.');
  assert.equal(text('something_else'), 'Could not send the code (something_else).');
  assert.equal(text(undefined), 'Could not send the code ().');
});

test('Submit POSTs {code} to the provider route, clears on 200, and shows mapped copy on a refusal', async () => {
  const calls = [];
  const toasts = [];
  const refreshes = [];
  const okParts = { input: { value: 'fakecode-0123456789#Ab1' }, error: { textContent: 'stale' }, btn: { disabled: false } };
  const okCtx = loadSignInHelpers({
    overrides: {
      _modelsApiUrl: (p) => p + '?token=test-token',
      fetch: (url, opts) => {
        calls.push({ url, opts });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, provider: 'claude' }) });
      },
      toast: (msg) => toasts.push(msg),
      _modelsProviderLoginRefresh: () => { refreshes.push(1); return Promise.resolve(null); },
    },
  });

  await okCtx._modelsProviderLoginSubmitCode('claude', okParts.input, okParts.error, okParts.btn);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/providers/claude/login/code?token=test-token');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].opts.body, JSON.stringify({ code: 'fakecode-0123456789#Ab1' }));
  assert.equal(okParts.input.value, '');
  assert.equal(okParts.error.textContent, '');
  assert.equal(okParts.btn.disabled, true, 'the button stays disabled until the card re-renders');
  assert.deepEqual(toasts, ['Code sent to the sign-in tab']);
  assert.equal(refreshes.length, 1, 'the card refreshes its state after a successful submit');
  assert.equal(JSON.stringify(toasts).includes('fakecode-0123456789'), false, 'the code is never toasted');

  const badParts = { input: { value: 'fakecode-0123456789#Ab1' }, error: { textContent: '' }, btn: { disabled: false } };
  const badToasts = [];
  const badRefreshes = [];
  let disabledDuringRequest = null;
  const badCtx = loadSignInHelpers({
    overrides: {
      fetch: (url) => {
        disabledDuringRequest = badParts.btn.disabled;
        assert.equal(url, '/api/providers/claude/login/code');
        return Promise.resolve({
          ok: false,
          status: 400,
          json: () => Promise.resolve({ ok: false, status: 400, error: 'code_state_mismatch' }),
        });
      },
      toast: (msg) => badToasts.push(msg),
      _modelsProviderLoginRefresh: () => { badRefreshes.push(1); return Promise.resolve(null); },
    },
  });

  await badCtx._modelsProviderLoginSubmitCode('claude', badParts.input, badParts.error, badParts.btn);
  assert.equal(disabledDuringRequest, true, 'the button is disabled while the POST is in flight');
  assert.equal(badParts.error.textContent, 'That code is from a different sign-in. Use the link above and try again.');
  assert.equal(badParts.input.value, 'fakecode-0123456789#Ab1', 'a refusal keeps the pasted value for a retry');
  assert.equal(badParts.btn.disabled, false, 'a refusal re-enables the button');
  assert.deepEqual(badToasts, []);
  assert.deepEqual(badRefreshes, [], 'the card re-renders from the poll, not from a refusal');
  assert.equal(JSON.stringify(badParts.error).includes('fakecode-0123456789'), false, 'the code never reaches the DOM copy');

  // A request that never reached the server is a refusal too — never a rejection
  // escaping to the console, and never a button left disabled.
  const deadParts = { input: { value: 'fakecode-0123456789#Ab1' }, error: { textContent: '' }, btn: { disabled: false } };
  const deadCtx = loadSignInHelpers({
    overrides: { fetch: () => Promise.reject(new Error('offline')), _modelsProviderLoginRefresh: () => Promise.resolve(null) },
  });
  await deadCtx._modelsProviderLoginSubmitCode('claude', deadParts.input, deadParts.error, deadParts.btn);
  assert.equal(deadParts.error.textContent, 'Could not send the code (network_error).');
  assert.equal(deadParts.input.value, 'fakecode-0123456789#Ab1');
  assert.equal(deadParts.btn.disabled, false);

  // While the button is disabled (the POST is in flight, or the card has not
  // re-rendered yet) a second Enter is a no-op, never a second POST.
  const busyParts = { input: { value: 'fakecode-0123456789#Ab1' }, error: { textContent: 'kept' }, btn: { disabled: true } };
  const busyCalls = [];
  const busyCtx = loadSignInHelpers({
    overrides: {
      fetch: (url, opts) => { busyCalls.push({ url, opts }); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }); },
      _modelsProviderLoginRefresh: () => Promise.resolve(null),
    },
  });
  await busyCtx._modelsProviderLoginSubmitCode('claude', busyParts.input, busyParts.error, busyParts.btn);
  assert.deepEqual(busyCalls, [], 'a disabled submit button cannot post twice');
  assert.equal(busyParts.error.textContent, 'kept', 'an ignored submit leaves the shown copy alone');
});

test('the one-time code is HTML-escaped, and Copy never throws', async () => {
  const ctx = loadSignInHelpers({});
  const html = ctx._modelsProviderLoginCodeEntryHtml({ codeEntry: 'browser', userCode: '<img src=x onerror="boom">' });
  assert.equal(html.includes('<img'), false, html);
  assert.ok(html.includes('&lt;img src=x onerror=&quot;boom&quot;&gt;'), html);

  // Copy: success and failure are labels, never exceptions escaping the handler.
  const written = [];
  const okBtn = { textContent: 'Copy code' };
  const okCtx = loadSignInHelpers({
    overrides: { navigator: { clipboard: { writeText: (v) => { written.push(v); return Promise.resolve(); } } } },
  });
  okCtx._modelsProviderLoginCopyCode('A12B-CD3EF', okBtn);
  await Promise.resolve();
  assert.deepEqual(written, ['A12B-CD3EF']);
  assert.equal(okBtn.textContent, 'Copied');

  const failBtn = { textContent: 'Copy code' };
  const failCtx = loadSignInHelpers({
    overrides: { navigator: { clipboard: { writeText: () => Promise.reject(new Error('denied')) } } },
  });
  failCtx._modelsProviderLoginCopyCode('A12B-CD3EF', failBtn);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(failBtn.textContent, 'Copy failed');

  const goneBtn = { textContent: 'Copy code' };
  const goneCtx = loadSignInHelpers({ overrides: { navigator: {} } });
  goneCtx._modelsProviderLoginCopyCode('A12B-CD3EF', goneBtn);
  assert.equal(goneBtn.textContent, 'Copy failed', 'no clipboard at all is a failed copy, not a crash');
});

test('every attribute the code entry renders is in the card\'s ADD_ATTR allow-list', () => {
  const attrs = codingAgentCardAddAttr();
  const fragments = [
    actionsFor({ ...OPEN_FLOW_BASE, codeEntry: 'paste', sessionId: 'sess-1' }),
    actionsFor({ ...OPEN_FLOW_BASE, codeEntry: 'browser', userCode: 'A12B-CD3EF', sessionId: 'sess-1' }, CODEX_PRESET),
    actionsFor({ ...OPEN_FLOW_BASE, codeEntry: '' }),
  ];

  for (const name of [
    'data-sign-in-user-code', 'data-sign-in-copy-code', 'data-sign-in-code', 'data-sign-in-code-submit',
    'data-sign-in-error', 'inputmode', 'spellcheck', 'placeholder', 'autocomplete', 'type', 'value',
  ]) {
    assert.ok(attrs.includes(name), `${name} must be in the coding-agent-routes ADD_ATTR list`);
  }

  for (const html of fragments) {
    for (const [, attr] of html.matchAll(/\s([a-z-]+[a-z])=/g)) {
      assert.ok(attrs.includes(attr), `${attr} is emitted by the sign-in markup but missing from ADD_ATTR — DOMPurify would strip it`);
    }
  }

  // `input` is a DOMPurify default tag, so the card needs no ADD_TAGS for the box:
  // the vendor bundle's own html tag list (a dot-delimited string) carries it.
  const domPurifySource = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'vendor', 'dompurify-3.4.17.min.js'),
    'utf8',
  );
  const htmlTags = domPurifySource.split('`').find((s) => /^[a-z][a-z0-9.]*$/.test(s) && s.split('.').includes('input'));
  assert.ok(htmlTags, 'the vendor bundle must list its default HTML tags');
  assert.ok(htmlTags.split('.').includes('input'), 'input must be a DOMPurify default tag');
  assert.equal(/ADD_TAGS:[\s\S]{0,200}'input'/.test(modelsTabSource), false, 'input needs no ADD_TAGS entry');
});

// ── The poll repaints only on a visible change, and a
// legitimate repaint must not eat a sign-in draft ───────────────────────
//
// Measured in the browser: with a flow open, every 2 s tick of
// _modelsProviderLoginPoll rebuilt the Coding Agents section because the probe had
// re-stamped `account.checkedAt` — which the card never displays. Typing into
// [data-sign-in-code] lost the text and the focus each tick.
//
// Poll fixtures install the same collaborator overrides after the whole Script,
// so declaration instantiation cannot shadow a test's refresh stub.
function loadLoginPollHelpers({ overrides = {} } = {}) {
  const context = {
    // `checkedAt` starts empty exactly like the module's own `var` — the first poll
    // of a page life must paint, and the one after a fan-out must not.
    _modelsProviderLoginLastRenderKey: '',
    _modelsProviderLogin: null,
    // The per-machine payload cache the scoped refresh writes into.
    _modelsProviderLoginMachines: {},
    // Preserve the poll's own state and cadence in the unit fixture.
    _modelsProviderLoginPollTimer: null,
    _modelsProviderLoginPolling: false,
    _MODELS_PROVIDER_LOGIN_POLL_MS: 2000,
    // The stop condition reads this module constant (same value as loadSignInHelpers').
    _MODELS_PROVIDER_LOGIN_OPEN_STATUSES: ['starting', 'running', 'awaiting_user'],
    _modelsApiUrl: (p) => p,
    fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve(null) }),
    _modelsRefreshAgentStatusUi: () => {},
    document: { activeElement: null },
    setTimeout: () => 0,
    clearTimeout: () => {},
    ...overrides,
  };
  loadModelsTabProgram(context);
  return context;
}

// The provider half of a GET /api/providers/login-state answer (lib/provider-login-broker.js
// getState(): { id, status, account, credential, flow } per provider).
function loginEntry(providerId, { status = 'awaiting_user', account: acct = null, credential = null, flow = null } = {}) {
  return {
    id: providerId,
    status,
    account: acct || account(false),
    credential: credential || { present: false, path: '', mtime: '' },
    flow,
  };
}

test('the render key ignores the probe timestamp and moves on everything the card shows', () => {
  const ctx = loadLoginPollHelpers();
  const key = ctx._modelsProviderLoginRenderKey;
  const flow = { ...OPEN_FLOW_BASE, codeEntry: 'paste' };

  const withClaude = (mutate) => {
    const entry = loginEntry('claude', { status: 'awaiting_user', account: account(false), flow });
    return loginPayload({ claude: mutate(entry) || entry });
  };
  const baseKey = key(withClaude((e) => e));
  assert.ok(baseKey.length, 'a payload with providers must fingerprint to something');

  // The probe re-stamped its own timestamp and nothing else: same card, same key.
  const reprobed = withClaude((e) => ({ ...e, account: { ...e.account, checkedAt: '2026-10-18T00:00:02.000Z' } }));
  assert.equal(key(reprobed), baseKey);
  assert.notEqual(reprobed.providers.claude.account.checkedAt, withClaude((e) => e).providers.claude.account.checkedAt, 'the fixtures really do differ in checkedAt');

  // Everything the card renders moves the key.
  assert.notEqual(key(withClaude((e) => ({ ...e, flow: { ...e.flow, codeEntry: 'browser' } }))), baseKey, 'flow.codeEntry');
  assert.notEqual(key(withClaude((e) => ({ ...e, flow: { ...e.flow, status: 'completed' } }))), baseKey, 'flow.status');
  assert.notEqual(key(withClaude((e) => ({ ...e, flow: { ...e.flow, codeSubmittedAt: '2026-10-18T00:00:03.000Z' } }))), baseKey, 'flow.codeSubmittedAt');
  assert.notEqual(key(withClaude((e) => ({ ...e, account: { ...e.account, signedIn: true } }))), baseKey, 'account.signedIn');
  assert.notEqual(key(withClaude((e) => ({ ...e, status: 'ready' }))), baseKey, 'provider status');
  assert.notEqual(key(withClaude((e) => ({ ...e, credential: { present: true, path: '/home/example-user/.claude/.credentials.json', mtime: '2026-10-18T00:00:00.000Z' } }))), baseKey, 'credential');

  // Provider order is not part of the fingerprint; an absent/empty payload is stable.
  const claudeEntry = loginEntry('claude', { status: 'awaiting_user', account: account(false), flow });
  const codexEntry = loginEntry('codex', { status: 'ready', account: account(true) });
  assert.equal(
    key(loginPayload({ claude: claudeEntry, codex: codexEntry })),
    key(loginPayload({ codex: codexEntry, claude: claudeEntry })),
    'providers are compared by id, not by insertion order',
  );
  assert.equal(key(null), '');
  assert.equal(key({}), '');
  assert.equal(key({ providers: {} }), key({ providers: {} }));
});

test('the 2 s poll repaints on a visible change only, and the poll constant is unchanged', async () => {
  const repaints = [];
  const payloadWith = (checkedAt, flowOver = {}) => loginPayload({
    claude: loginEntry('claude', {
      status: 'awaiting_user',
      account: { ...account(false), checkedAt },
      flow: { ...OPEN_FLOW_BASE, codeEntry: 'paste', ...flowOver },
    }),
  });
  const answers = [
    payloadWith('2026-10-18T00:00:00.000Z'),
    payloadWith('2026-10-18T00:00:02.000Z'),
    payloadWith('2026-10-18T00:00:04.000Z', { codeSubmittedAt: '2026-10-18T00:00:04.000Z' }),
  ];
  let served = 0;
  const ctx = loadLoginPollHelpers({
    overrides: {
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(answers[served++]) }),
      _modelsRefreshAgentStatusUi: () => { repaints.push(1); },
    },
  });

  await ctx._modelsProviderLoginRefresh();
  assert.equal(repaints.length, 1, 'the first answer paints the card');
  await ctx._modelsProviderLoginRefresh();
  assert.equal(repaints.length, 1, 'a tick that only re-stamped account.checkedAt must not repaint');
  await ctx._modelsProviderLoginRefresh();
  assert.equal(repaints.length, 2, 'flow.codeSubmittedAt is a visible change — repaint');
  assert.equal(served, 3);
  assert.equal(ctx._modelsProviderLogin.providers.claude.flow.codeSubmittedAt, '2026-10-18T00:00:04.000Z');

  // A failed poll keeps the last payload and does not repaint for nothing either.
  const failed = loadLoginPollHelpers({
    overrides: { fetch: () => Promise.reject(new Error('offline')), _modelsRefreshAgentStatusUi: () => { repaints.push(1); } },
  });
  await failed._modelsProviderLoginRefresh();
  assert.equal(repaints.length, 2, 'a refused poll is not a repaint');

  // The 2 s cadence itself is untouched, and the fix introduces no timer of its own.
  assert.match(modelsTabSource, /var _MODELS_PROVIDER_LOGIN_POLL_MS = 2000;/);
  // The fix's own functions (the fingerprint + the draft keepers) + the machine
  // scope fragment. Spelled by name so a new slice-list entry cannot silently change what
  // "the fix" means here.
  const added = [
    '_modelsProviderLoginRenderKey',
    '_modelsProviderLoginMachineScope',
    '_modelsCodingAgentCaptureSignInDrafts',
    '_modelsCodingAgentRestoreSignInDrafts',
  ].map(functionSource).join('\n');
  assert.equal(/set(Timeout|Interval)/.test(added), false, 'the fix adds no timer');
});

// A minimal DOM: the real render calls _modelsCodingAgentCaptureSignInDrafts(el) right
// before `el.innerHTML =`, then _modelsCodingAgentRestoreSignInDrafts(el, drafts) after
// the bindings — so capture reads the OLD tree and restore writes the NEW one.
function fakeCodeBox(value) {
  return {
    value,
    selectionStart: null,
    selectionEnd: null,
    focusCalls: 0,
    range: null,
    focus() { this.focusCalls += 1; },
    setSelectionRange(start, end) { this.range = [start, end]; },
  };
}

function fakeCard(cardId, { code = null, error = null } = {}) {
  return {
    dataset: { codingAgentCard: cardId },
    querySelector(selector) {
      if (selector === '[data-sign-in-code]') return code;
      if (selector === '[data-sign-in-error]') return error;
      return null;
    },
  };
}

const fakeSection = (...cards) => ({ querySelectorAll: () => cards });

test('a rebuild keeps the sign-in draft — value, error, focus and caret — and drops it when the box is gone', () => {
  const ctx = loadLoginPollHelpers();

  const typedBox = fakeCodeBox('abc#def');
  typedBox.selectionStart = 3;
  typedBox.selectionEnd = 3;
  const errorSpan = { textContent: 'x' };
  ctx.document.activeElement = typedBox;
  const drafts = ctx._modelsCodingAgentCaptureSignInDrafts(fakeSection(fakeCard('claude-code', { code: typedBox, error: errorSpan })));
  // `{ ...drafts[0] }` re-homes the record in this realm: the vm context has its own
  // Object.prototype, so a strict deepEqual against a vm object would fail on identity.
  assert.deepEqual(drafts.length, 1);
  assert.deepEqual({ ...drafts[0] }, {
    cardId: 'claude-code',
    value: 'abc#def',
    selectionStart: 3,
    selectionEnd: 3,
    focused: true,
    error: 'x',
  });

  // The rebuild: a fresh, empty, unfocused box and error span.
  const freshBox = fakeCodeBox('');
  const freshError = { textContent: '' };
  ctx._modelsCodingAgentRestoreSignInDrafts(fakeSection(fakeCard('claude-code', { code: freshBox, error: freshError })), drafts);
  assert.equal(freshBox.value, 'abc#def', 'the draft survives the rebuild');
  assert.equal(freshError.textContent, 'x', 'so does the refusal the user was reading');
  assert.equal(freshBox.focusCalls, 1, 'focus comes back');
  assert.deepEqual([...freshBox.range], [3, 3], 'so does the caret');

  // The flow closed while the markup was rebuilt: no code box, nothing to restore.
  const staleBox = fakeCodeBox('');
  ctx._modelsCodingAgentRestoreSignInDrafts(fakeSection(fakeCard('claude-code', { code: null })), drafts);
  assert.equal(staleBox.value, '');
  assert.equal(staleBox.focusCalls, 0, 'a card with no code box is never focused');
  // ...and a card the markup no longer has at all drops its draft too.
  ctx._modelsCodingAgentRestoreSignInDrafts(fakeSection(fakeCard('codex')), drafts);

  // A box that was not focused is not focused by the restore.
  const quietBox = fakeCodeBox('draft');
  quietBox.selectionStart = 0;
  quietBox.selectionEnd = 0;
  ctx.document.activeElement = null;
  const quietDrafts = ctx._modelsCodingAgentCaptureSignInDrafts(fakeSection(fakeCard('codex', { code: quietBox })));
  assert.deepEqual({ ...quietDrafts[0] }, { cardId: 'codex', value: 'draft', selectionStart: 0, selectionEnd: 0, focused: false, error: null });
  const restoredBox = fakeCodeBox('');
  ctx._modelsCodingAgentRestoreSignInDrafts(fakeSection(fakeCard('codex', { code: restoredBox })), quietDrafts);
  assert.equal(restoredBox.value, 'draft');
  assert.equal(restoredBox.focusCalls, 0, 'an unfocused box stays unfocused');
  assert.equal(restoredBox.range, null, 'and its selection is never touched');

  // A missing/failed lookup is a no-op, never a throw.
  assert.equal(ctx._modelsCodingAgentCaptureSignInDrafts({ querySelectorAll: () => [] }).length, 0);
  ctx._modelsCodingAgentRestoreSignInDrafts({ querySelectorAll: () => [] }, drafts);
  ctx._modelsCodingAgentRestoreSignInDrafts(null, drafts);
  ctx._modelsCodingAgentRestoreSignInDrafts(fakeSection(fakeCard('claude-code')), null);

  // The render itself captures before the innerHTML swap and restores after the bindings.
  const renderAt = modelsTabSource.indexOf('function renderModelsCodingAgentRoutes');
  const captureAt = modelsTabSource.indexOf('_modelsCodingAgentCaptureSignInDrafts(el)', renderAt);
  const swapAt = modelsTabSource.indexOf('el.innerHTML = DOMPurify.sanitize(h, {', renderAt);
  const restoreAt = modelsTabSource.indexOf('_modelsCodingAgentRestoreSignInDrafts(el, signInDrafts)', renderAt);
  const ensurePollAt = modelsTabSource.indexOf('_modelsProviderLoginEnsurePoll()', renderAt);
  assert.ok(renderAt < captureAt && captureAt < swapAt, 'the draft is captured before the markup is swapped');
  assert.ok(swapAt < restoreAt && restoreAt < ensurePollAt, 'and restored after the innerHTML swap, before the poll resumes');
});

// ── The machine scope
//    ────────────────────────────────────────────────
//
// A card helper handed `{ machineId }` renders/reads THE BOX's sign-in truth through the hub's
// proxy, and the machine scoping is the ONLY difference: with no machineId every URL and every
// byte of markup is unchanged. That "unchanged" half is what keeps the AI Providers
// card (the calls with no opts) honest.

test('the machine scope fragment is empty for no machine and URL-safe otherwise', () => {
  const ctx = loadSignInHelpers({});
  const scope = ctx._modelsProviderLoginMachineScope;
  for (const empty of [undefined, null, '', '   ']) {
    assert.equal(scope(empty), '', `scope(${JSON.stringify(empty)}) must produce nothing`);
  }
  assert.equal(scope('box-1'), '&machine=box-1');
  assert.equal(scope('  box-1  '), '&machine=box-1', 'the id is trimmed');
  assert.equal(scope('a b/c&d'), '&machine=a%20b%2Fc%26d', 'the id is encoded, never concatenated raw');
  // It reads nothing global — the machine is always the argument.
  assert.equal(/location\.|machineQueryParam/.test(functionSource('_modelsProviderLoginMachineScope').replace(/\/\/[^\n]*/g, '')), false);
});

test('a machine-scoped block never offers "Show sign-in tab", and a machine with no open flow renders nothing', () => {
  const scope = { machineId: 'box-1' };
  const flow = { ...OPEN_FLOW_BASE, codeEntry: 'paste', sessionId: 'sess-9', verificationUrl: 'https://claude.ai/oauth/authorize' };
  const ctx = loadSignInHelpers({ login: loginPayload({ claude: { id: 'claude', account: account(false), flow } }) });

  // The card's own call site (no opts): unchanged, tab button included.
  const localHtml = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET);
  assert.ok(localHtml.includes('data-show-sign-in-tab="sess-9"'), localHtml);
  assert.ok(localHtml.includes('data-open-sign-in-page'), localHtml);

  // Machine-scoped, same flow: the link, the code entry and the hint — but never the tab
  // (The sign-in tab lives on the box; there is no local session to activate).
  const remoteHtml = ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET, flow, { machineId: 'box-1' });
  assert.ok(remoteHtml.includes('data-open-sign-in-page'), remoteHtml);
  assert.ok(remoteHtml.includes('data-sign-in-code '), remoteHtml);
  assert.ok(remoteHtml.includes('data-sign-in-code-submit'), remoteHtml);
  assert.ok(remoteHtml.includes('data-sign-in-error'), remoteHtml);
  assert.equal(remoteHtml.includes('data-show-sign-in-tab'), false, remoteHtml);
  assert.equal(
    remoteHtml,
    localHtml.replace(/<button type="button" data-show-sign-in-tab="[^"]*" style="[^"]*">Show sign-in tab<\/button>/, ''),
    'the machine-scoped block is the local block with the tab button removed',
  );

  // A machine-scoped block with NO open flow renders nothing at all: the Machines page owns
  // that row's own Sign in button (data-machine-sign-in), so a second one here would double
  // the affordance for the same box.
  assert.equal(ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET, null, scope), '');
  assert.equal(ctx._modelsProviderLoginActionsHtml(CLAUDE_PRESET, { status: 'failed', exitCode: 1 }, scope), '', 'a failed remote flow is the Machines page\'s copy to write');
  // The unscoped spellings are untouched: the card still offers its own Sign in.
  const signedOut = loadSignInHelpers({ login: loginPayload({ claude: { id: 'claude', account: account(false), flow: null } }) });
  assert.ok(signedOut._modelsProviderLoginActionsHtml(CLAUDE_PRESET).includes('data-sign-in-agent="claude-code"'), 'the card still offers its own Sign in');
  // The preset gate wins for every spelling.
  assert.equal(ctx._modelsProviderLoginActionsHtml(GEMINI_PRESET), '');
  assert.equal(ctx._modelsProviderLoginActionsHtml(GEMINI_PRESET, flow, scope), '');
});

test('the code POST and the poll name the machine, and a box\'s payload never becomes the card\'s own', async () => {
  const apiUrl = (p) => p + '?token=t';

  // 1. submitCode for a box: the code POST carries the machine.
  const codeCalls = [];
  const codeCtx = loadSignInHelpers({
    overrides: {
      _modelsApiUrl: apiUrl,
      fetch: (url, opts) => { codeCalls.push({ url, opts }); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }); },
      _modelsProviderLoginRefresh: () => Promise.resolve(null),
    },
  });
  await codeCtx._modelsProviderLoginSubmitCode('claude', { value: 'abc#def' }, null, null, { machineId: 'box-1' });
  assert.equal(codeCalls.length, 1);
  assert.equal(codeCalls[0].url, '/api/providers/claude/login/code?token=t&machine=box-1');
  assert.equal(codeCalls[0].opts.body, JSON.stringify({ code: 'abc#def' }), 'the code travels in the body, the machine in the query');

  // 2. the scoped read: the box's login-state, kept per machine, and the local card untouched.
  const fetches = [];
  const repaints = [];
  const painted = [];
  const boxPayload = loginPayload({ claude: loginEntry('claude', { status: 'awaiting_user', account: account(false), flow: { ...OPEN_FLOW_BASE, codeEntry: 'paste' } }) });
  const ctx = loadLoginPollHelpers({
    overrides: {
      _modelsApiUrl: apiUrl,
      fetch: (url) => { fetches.push(url); return Promise.resolve({ ok: true, json: () => Promise.resolve(boxPayload) }); },
      _modelsRefreshAgentStatusUi: () => { repaints.push(1); },
    },
  });
  await ctx._modelsProviderLoginRefresh({ machineId: 'box-1', onPayload: (p) => painted.push(p) });
  assert.equal(fetches[0], '/api/providers/login-state?token=t&machine=box-1');
  assert.equal(repaints.length, 0, 'reading a BOX never repaints THIS machine\'s card');
  assert.equal(ctx._modelsProviderLogin, null, 'and never becomes the card\'s own payload');
  assert.equal(ctx._modelsProviderLoginMachines['box-1'].providers.claude.flow.codeEntry, 'paste', 'the box payload is kept per machine');
  assert.equal(painted.length, 1, 'the caller is handed the box payload to paint its own row');
  assert.equal(painted[0].providers.claude.flow.codeEntry, 'paste');

  // 3. the unscoped read is unchanged (same URL, card repaint intact).
  await ctx._modelsProviderLoginRefresh();
  assert.equal(fetches[1], '/api/providers/login-state?token=t');
  assert.equal(repaints.length, 1);
  assert.equal(ctx._modelsProviderLogin.providers.claude.flow.codeEntry, 'paste');
  assert.equal(ctx._modelsProviderLoginLastRenderKey, ctx._modelsProviderLoginRenderKey(boxPayload));

  // 4. a refused scoped read keeps the box's last payload and paints nothing.
  const offline = loadLoginPollHelpers({
    overrides: {
      _modelsApiUrl: apiUrl,
      fetch: () => Promise.reject(new Error('offline')),
      _modelsRefreshAgentStatusUi: () => { repaints.push(1); },
    },
  });
  offline._modelsProviderLoginMachines['box-1'] = boxPayload;
  assert.equal(await offline._modelsProviderLoginRefresh({ machineId: 'box-1' }), boxPayload);
  assert.equal(repaints.length, 1, 'a refused box read paints nothing');
});

test('the machine-scoped poll shares the ONE 2 s timer and stops when THAT box has no open flow', async () => {
  const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
  const timers = [];
  const fetches = [];
  const queued = [];
  const ctx = loadLoginPollHelpers({
    overrides: {
      _modelsApiUrl: (p) => p + '?t=1',
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
      clearTimeout: () => {},
      fetch: (url) => { fetches.push(url); return Promise.resolve({ ok: true, json: () => Promise.resolve(queued.shift()) }); },
    },
  });

  ctx._modelsProviderLoginPoll({ machineId: 'box-1' });
  assert.equal(timers.length, 1, 'the scoped poll arms the same single timer');
  assert.equal(timers[0].ms, 2000, 'at the unchanged 2 s cadence');
  // A second call while the timer is armed does not add a second timer.
  ctx._modelsProviderLoginPoll({ machineId: 'box-1' });
  assert.equal(timers.length, 1);

  // Tick 1: the box is still signing in → the poll re-arms.
  queued.push(loginPayload({ claude: loginEntry('claude', { status: 'awaiting_user', account: account(false), flow: { ...OPEN_FLOW_BASE, codeEntry: 'paste' } }) }));
  timers[0].fn();
  await flush();
  assert.equal(fetches[0], '/api/providers/login-state?t=1&machine=box-1', 'the tick reads THAT box');
  assert.equal(timers.length, 2, 'an open flow on the box keeps the poll alive');

  // Tick 2: the box reports no open flow → the poll stops, no third timer.
  queued.push(loginPayload({ claude: loginEntry('claude', { status: 'ready', account: account(true), flow: null }) }));
  timers[1].fn();
  await flush();
  assert.equal(fetches.length, 2);
  assert.equal(timers.length, 2, 'a box with no open flow ends the poll');
  assert.equal(ctx._modelsProviderLoginPolling, false);
  assert.equal(ctx._modelsProviderLoginPollTimer, null);

  // The machine-scoped poll only ever reads the box — the card's own payload is never written.
  assert.equal(ctx._modelsProviderLogin, null);
  assert.equal(ctx._modelsProviderLoginMachines['box-1'].providers.claude.status, 'ready');
});

// ── State read (kept) ─────────────────────────────────────────────────

test('provider login broker reports credential files and browser-opened URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-login-'));
  const sink = path.join(dir, 'urls.jsonl');
  const codexCred = path.join(dir, 'codex-auth.json');
  fs.writeFileSync(codexCred, '{}');
  fs.writeFileSync(sink, JSON.stringify({
    provider: 'claude',
    url: 'https://login.example.com/device',
    at: '2026-07-08T00:00:00.000Z',
  }) + '\n');

  try {
    const broker = new ProviderLoginBroker({
      configDir: dir,
      env: {
        HOME: dir,
        CTM_PROVIDER_LOGIN_URL_SINK: sink,
        CTM_PROVIDER_LOGIN_CODEX_CREDENTIAL_PATH: codexCred,
      },
      // `status` now comes from the agent CLI's own answer, so a probe must
      // be injected — the credential file is reported as information only.
      probeAll: async () => ({
        'claude-code': { agentId: 'claude-code', signedIn: false },
        codex: { agentId: 'codex', signedIn: true },
      }),
    });
    const state = await broker.getState();
    assert.equal(state.providers.codex.status, 'authenticated');
    assert.equal(state.providers.codex.credential.present, true);
    assert.equal(state.providers.claude.status, 'awaiting_user');
    assert.equal(state.providers.claude.flow.status, 'awaiting_user');
    assert.equal(state.providers.claude.flow.verificationUrl, 'https://login.example.com/device');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gws provider follows MEMDA_INSTALL_ROOT (an install own routing map, not the primary one); MEMDA_DATA_DIR alone does not move it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-gws-inst-'));
  try {
    const instRoot = path.join(home, 'inst');
    const instData = path.join(instRoot, 'gws');
    fs.mkdirSync(instData, { recursive: true });
    fs.mkdirSync(path.join(home, '.memda', 'data'), { recursive: true });
    fs.writeFileSync(path.join(home, '.memda', 'data', 'gws-account-map.json'), JSON.stringify({ version: 1, accounts: {} }));
    const broker = new ProviderLoginBroker({ env: { HOME: home, MEMDA_INSTALL_ROOT: instRoot, MEMDA_DATA_DIR: path.join(instRoot, 'data') }, configDir: path.join(home, 'ctm') });
    assert.equal((await broker.getState()).providers.gws.status, 'not_authenticated', 'the primary map must not count');
    const migrated = new ProviderLoginBroker({ env: { HOME: home, MEMDA_DATA_DIR: path.join(home, 'migrated') }, configDir: path.join(home, 'ctm2') });
    assert.equal((await migrated.getState()).providers.gws.credential.path, '~/.memda/data/gws-account-map.json');
    fs.writeFileSync(path.join(instData, 'gws-account-map.json'), JSON.stringify({ version: 1, accounts: {} }));
    const state = await broker.getState();
    assert.equal(state.providers.gws.status, 'authenticated');
    assert.equal(state.providers.gws.credential.path, path.join(instData, 'gws-account-map.json'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── The login tab's own output is the link/code truth ────────────────

const CAPTURE_FIXTURES = path.join(__dirname, '..', 'tests', 'fixtures', 'provider-login-output');
const claudeOutput = fs.readFileSync(path.join(CAPTURE_FIXTURES, 'claude-2.1.309.txt'), 'utf8');

// The persisted record, read the way the card's route reads it (the state FILE, not the broker).
function persistedFlow(configDir, providerId) {
  const state = JSON.parse(fs.readFileSync(path.join(configDir, 'provider-login-state.json'), 'utf8'));
  return state[providerId].flow;
}

function chunks(text, count) {
  const size = Math.ceil(text.length / count);
  const parts = [];
  for (let at = 0; at < text.length; at += size) parts.push(text.slice(at, at + size));
  return parts;
}

function assertCapturedClaudeFlow(flow, expectedUrl) {
  assert.equal(flow.verificationUrl, expectedUrl);
  assert.equal(flow.verificationUrlSource, 'cli-print');
  assert.equal(flow.codeEntry, 'paste');
  assert.equal(flow.callbackPort, 49531, 'the shim echo line carries the loopback port');
  assert.equal(flow.status, 'awaiting_user');
  assert.equal(flow.state.length, 43);
  assert.ok(flow.verificationUrl.includes('/oauth/authorize?'));
  assert.equal(flow.verificationUrl.includes('localhost'), false, 'never the automatic URL');
}

const MANUAL_URL = claudeOutput
  .split('\n')
  .map((line) => (/https:\/\/\S+\/oauth\/authorize\?\S+/.exec(line) || [])[0])
  .find((url) => url && !url.includes('localhost'));

test('the flow carries what the tab printed — 20 chunks after start(), and seeded before attach (50 runs each)', async () => {
  assert.ok(MANUAL_URL, 'the fixture must carry the printed manual URL');
  const pieces = chunks(claudeOutput, 20);
  assert.equal(pieces.length, 20);

  for (let run = 0; run < 50; run += 1) {
    // Case 1: every byte arrives AFTER start() resolved (the capture is attached).
    const first = makeTabBroker();
    const started = await first.broker.start('claude');
    const session = first.sessions.get(started.sessionId);
    for (const piece of pieces) session.emitData(piece);
    assertCapturedClaudeFlow(persistedFlow(first.configDir, 'claude'), MANUAL_URL);

    // Case 2: the whole transcript is already in the flushed tail and NOTHING is emitted after.
    const second = makeTabBroker({
      createSession: async (msg) => {
        const late = fakeSession(msg.id);
        late._textTail = claudeOutput;
        second.sessions.set(msg.id, late);
        return late;
      },
    });
    const seeded = await second.broker.start('claude');
    assert.equal(second.sessions.get(seeded.sessionId).dataListenerCount(), 1, 'the capture subscribed');
    assertCapturedClaudeFlow(persistedFlow(second.configDir, 'claude'), MANUAL_URL);
  }
});

test('case 3: after the tab exits the capture is disposed and a late chunk changes nothing', async () => {
  const { broker, sessions, configDir } = makeTabBroker();
  const started = await broker.start('claude');
  const session = sessions.get(started.sessionId);
  for (const piece of chunks(claudeOutput, 20)) session.emitData(piece);
  assert.equal(broker.captures.size, 1, 'one capture per open flow');
  assertCapturedClaudeFlow(persistedFlow(configDir, 'claude'), MANUAL_URL);

  exitSession(session, 0);
  assert.equal(broker.captures.size, 0, 'settle disposes the capture');
  assert.equal(session.dataListenerCount(), 0);

  const settled = persistedFlow(configDir, 'claude');
  session.emitData(`${claudeOutput}\nhttps://claude.example.test/oauth/authorize?code=true&state=${'Z'.repeat(43)}\n`);
  const after = persistedFlow(configDir, 'claude');
  assert.equal(after.verificationUrl, settled.verificationUrl);
  assert.equal(after.state, settled.state);
  assert.equal(after.status, 'completed');
  assert.equal(after.exitCode, 0);
});

test('a Codex device transcript is captured too (URL + one-time code, "browser")', async () => {
  const { broker, sessions, configDir } = makeTabBroker();
  const codexOutput = fs.readFileSync(path.join(CAPTURE_FIXTURES, 'codex-0.164.0.txt'), 'utf8');
  const started = await broker.start('codex');
  for (const piece of chunks(codexOutput, 7)) sessions.get(started.sessionId).emitData(piece);
  const flow = persistedFlow(configDir, 'codex');
  assert.equal(flow.verificationUrl, 'https://auth.example.test/codex/device');
  assert.equal(flow.userCode, 'A12B-CD3EF');
  assert.equal(flow.codeEntry, 'browser');
  assert.equal(flow.status, 'awaiting_user');
  assert.equal(flow.callbackPort, null);
  assert.equal(flow.state, '');
});

test('CTM_PROVIDER_LOGIN_<ID>_CLI pins the CLI path the login tab execs', async () => {
  const fakeHome = tempDir('cli-override');
  const { broker, created } = makeTabBroker({
    env: { HOME: fakeHome, SHELL: '/bin/zsh', CTM_PROVIDER_LOGIN_CLAUDE_CLI: '/tmp/fake-claude' },
  });
  const result = await broker.start('claude');
  assert.equal(result.ok, true);
  assert.deepEqual(created[0].args, ['-l', '-c', "exec '/tmp/fake-claude' auth login"]);

  const codex = makeTabBroker({
    env: { HOME: fakeHome, SHELL: '/bin/zsh', CTM_PROVIDER_LOGIN_CODEX_CLI: '/tmp/fake-codex' },
  });
  await codex.broker.start('codex');
  assert.deepEqual(codex.created[0].args, ['-l', '-c', "exec '/tmp/fake-codex' login --device-auth"]);
});

test('a login tab host with no onData support is skipped, not fatal', async () => {
  const { broker } = makeTabBroker({
    createSession: async (msg) => {
      const session = fakeSession(msg.id);
      session.ptyProcess = { onExit: session.ptyProcess.onExit };
      return session;
    },
  });
  const result = await broker.start('claude');
  assert.equal(result.ok, true);
  assert.equal(broker.captures.size, 0);
});

test('gws provider checks the data-directory routing map', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-gws-'));
  try {
    const map = path.join(home, '.memda', 'data', 'gws-account-map.json');
    fs.mkdirSync(path.dirname(map), { recursive: true });
    const broker = new ProviderLoginBroker({ env: { HOME: home }, configDir: path.join(home, 'ctm') });
    assert.equal((await broker.getState()).providers.gws.status, 'not_authenticated');
    fs.writeFileSync(map, JSON.stringify({ version: 1, accounts: {} }));
    const state = await broker.getState();
    assert.equal(state.providers.gws.status, 'authenticated');
    assert.equal(state.providers.gws.credential.path, '~/.memda/data/gws-account-map.json');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── The code return ──────────────────────────────────
//
// submitCode() is the ONLY path that turns a user-pasted code into a PTY write:
// one write of `<code>#<state>\r` through the injected `writeToLoginTab`, never a keystroke
// replay, never a retry, never another session — and never a response/log/flow-record mention
// of the code. Every refusal below is asserted to leave the spy untouched.

const CODE = 'fakecode-0123456789';
const STATE = 'Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab2';
const CHALLENGE = 'Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab1-_Ab2';
// Example hosts only: lib/login-tripwire.js matches `claude.(com/cai|ai)/oauth`, so a real
// vendor URL must never appear in a fixture the test suite prints.
const AUTHORIZE_URL = 'https://claude.example.test/oauth/authorize?code=true'
  + '&client_id=00000000-0000-4000-8000-000000000000&response_type=code'
  + '&redirect_uri=https%3A%2F%2Fplatform.example.test%2Foauth%2Fcode%2Fcallback'
  + `&scope=user%3Aprofile&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=${STATE}`;
const CALLBACK_URL = `https://platform.example.test/oauth/code/callback?code=${CODE}&state=${STATE}`;
const LOOPBACK_URL = `http://localhost:49531/callback?code=${CODE}&state=${STATE}`;

function isIso(value) {
  return typeof value === 'string' && value !== '' && !Number.isNaN(Date.parse(value));
}

// A broker whose PTY write is a spy; `posted` is switchable so the `{ posted:false }` branch
// (the tab went away between the liveness check and the write) can be exercised.
function makeCodeBroker({ posted = true, ...overrides } = {}) {
  const writes = [];
  const built = makeTabBroker({
    writeToLoginTab: (session, data) => {
      writes.push({ session, data });
      return { posted, inputSeq: writes.length };
    },
    ...overrides,
  });
  return { ...built, writes };
}

// Opens a claude flow and feeds the tab's own printed output, so the flow is exactly what a
// user sees when the card offers the code box: codeEntry 'paste' and the CLI's state captured.
async function openPasteFlow(overrides = {}) {
  const built = makeCodeBroker(overrides);
  const started = await built.broker.start('claude');
  const session = built.sessions.get(started.sessionId);
  session.emitData(`If the browser didn't open, visit: ${AUTHORIZE_URL}\n`);
  const flow = persistedFlow(built.configDir, 'claude');
  assert.equal(flow.codeEntry, 'paste', 'the fixture output must put the flow in paste mode');
  assert.equal(flow.state, STATE);
  return { ...built, started, session };
}

test('normalizeLoginCode accepts code#state, the callback URL, and padded variants', () => {
  const fromPair = normalizeLoginCode(`${CODE}#${STATE}`);
  assert.deepEqual(fromPair, { code: CODE, state: STATE });
  assert.deepEqual(normalizeLoginCode(`  ${CODE}#${STATE}\n`), { code: CODE, state: STATE });
  assert.deepEqual(normalizeLoginCode(CALLBACK_URL), { code: CODE, state: STATE });
  assert.deepEqual(normalizeLoginCode(`\t${CALLBACK_URL}  `), { code: CODE, state: STATE });
});

test('every refused input is its own error id, and nothing else is accepted', () => {
  const cases = [
    ['', 'code_format_invalid'],
    ['   ', 'code_format_invalid'],
    ['no-separator-here', 'code_format_invalid'],
    // Shape A half missing / too short.
    [`${CODE}#`, 'code_format_invalid'],
    [`#${STATE}`, 'code_format_invalid'],
    ['short#is-not-long-enough', 'code_format_invalid'],
    // A shape-A character outside the URL-safe class.
    [`${CODE}#${'x'.repeat(43)}%`, 'code_format_invalid'],
    // A URL without both query params.
    [`https://platform.example.test/oauth/code/callback?code=${CODE}`, 'code_format_invalid'],
    [`https://platform.example.test/oauth/code/callback?state=${STATE}`, 'code_format_invalid'],
    [`https://platform.example.test/oauth/code/callback?code=&state=${STATE}`, 'code_format_invalid'],
    // Over the raw-input ceiling (4096 chars).
    [`${CODE}#${'a'.repeat(4096)}`, 'code_format_invalid'],
    // A loopback callback URL has its OWN refusal — its code is not exchangeable.
    [LOOPBACK_URL, 'code_from_loopback_redirect'],
    [`http://127.0.0.1:49531/callback?code=${CODE}&state=${STATE}`, 'code_from_loopback_redirect'],
    [`https://claude.example.test/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A49531%2Fcallback&state=${STATE}`, 'code_from_loopback_redirect'],
    // A non-http(s) scheme is never a callback URL.
    [`file:///tmp/x?code=${CODE}&state=${STATE}`, 'code_format_invalid'],
  ];
  for (const [input, error] of cases) {
    assert.deepEqual(normalizeLoginCode(input), { error }, JSON.stringify(input).slice(0, 80));
  }
  assert.deepEqual(normalizeLoginCode(null), { error: 'code_format_invalid' });
  assert.deepEqual(normalizeLoginCode(undefined), { error: 'code_format_invalid' });
});

test('no refusal path ever reaches writeToLoginTab', async () => {
  // 1. unknown provider
  const unknown = makeCodeBroker();
  const notFound = await unknown.broker.submitCode('gemini', { code: `${CODE}#${STATE}` });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.error, 'provider_not_found');
  assert.equal(unknown.writes.length, 0);

  // 2. no open flow at all
  const idle = makeCodeBroker();
  const notOpen = await idle.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(notOpen.status, 409);
  assert.equal(notOpen.error, 'provider_login_not_open');
  assert.equal(notOpen.provider, 'claude');
  assert.equal(idle.writes.length, 0);

  // 3. a SETTLED flow is not open either
  const settled = await openPasteFlow();
  exitSession(settled.session, 0);
  const afterExit = await settled.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(afterExit.status, 409);
  assert.equal(afterExit.error, 'provider_login_not_open');
  assert.equal(settled.writes.length, 0);

  // 4. the tab died while the flow still reads open -> login_tab_gone
  const deadTab = await openPasteFlow();
  deadTab.session._exitCode = 0;
  deadTab.session._exitSignal = null;
  const gone = await deadTab.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(gone.status, 409);
  assert.equal(gone.error, 'login_tab_gone');
  assert.equal(gone.sessionId, deadTab.started.sessionId);
  assert.equal(deadTab.writes.length, 0);

  // 5. codeEntry is not 'paste' (codex: the tab shows the code, the browser takes it)
  const codex = makeCodeBroker();
  const codexStart = await codex.broker.start('codex');
  codex.sessions.get(codexStart.sessionId).emitData(
    'https://auth.example.test/codex/device\nEnter this one-time code\n\n     A12B-CD3EF\n',
  );
  assert.equal(persistedFlow(codex.configDir, 'codex').codeEntry, 'browser');
  const wrongEntry = await codex.broker.submitCode('codex', { code: `${CODE}#${STATE}` });
  assert.equal(wrongEntry.status, 409);
  assert.equal(wrongEntry.error, 'code_entry_not_supported');
  assert.equal(wrongEntry.codeEntry, 'browser');
  assert.equal(codex.writes.length, 0);

  // 6. a flow whose output never named a URL is still not accepting a code
  const silent = makeCodeBroker();
  await silent.broker.start('claude');
  assert.equal(persistedFlow(silent.configDir, 'claude').codeEntry, '');
  const noEntry = await silent.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(noEntry.status, 409);
  assert.equal(noEntry.error, 'code_entry_not_supported');
  assert.equal(noEntry.codeEntry, '');
  assert.equal(silent.writes.length, 0);

  // 7. format + loopback refusals (the normaliser's ids, surfaced by the route)
  for (const [input, error] of [
    ['garbage', 'code_format_invalid'],
    [LOOPBACK_URL, 'code_from_loopback_redirect'],
  ]) {
    const built = await openPasteFlow();
    const result = await built.broker.submitCode('claude', { code: input });
    assert.equal(result.status, 400, input);
    assert.equal(result.error, error, input);
    assert.equal(built.writes.length, 0, input);
  }

  // 8. state mismatch — the flow stays open and usable
  const mismatch = await openPasteFlow();
  const bad = await mismatch.broker.submitCode('claude', { code: `${CODE}#wrongstate-0123456789` });
  assert.equal(bad.status, 400);
  assert.equal(bad.error, 'code_state_mismatch');
  assert.equal(mismatch.writes.length, 0);
  assert.equal(JSON.stringify(bad).includes(CODE), false, 'a refusal never echoes the code');
  assert.equal(persistedFlow(mismatch.configDir, 'claude').status, 'awaiting_user', 'a mismatch does not close the flow');
  // ...and the right code still goes through from the SAME flow.
  const right = await mismatch.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(right.status, 200);
  assert.equal(mismatch.writes.length, 1);
  assert.equal(mismatch.writes[0].data, `${CODE}#${STATE}\r`);

  // 9. no writeToLoginTab injected -> 503, never a silent success
  const unwired = await openPasteFlow({ writeToLoginTab: undefined });
  assert.equal(unwired.broker.writeToLoginTab, null);
  const unavailable = await unwired.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.error, 'provider_login_unavailable');
  assert.equal(JSON.stringify(unavailable).includes(CODE), false);

  // 10. the write itself reports failure -> 409 login_tab_gone
  const refused = await openPasteFlow({ posted: false });
  const refusedWrite = await refused.broker.submitCode('claude', { code: `${CODE}#${STATE}` });
  assert.equal(refusedWrite.status, 409);
  assert.equal(refusedWrite.error, 'login_tab_gone');
  assert.equal(refused.writes.length, 1, 'the post-check happens AFTER the one write');
  assert.equal(persistedFlow(refused.configDir, 'claude').codeSubmittedAt, '', 'a failed write is not a submission');
});

test('the three accepted shapes each write exactly CODE#STATE\\r once, into the flow tab', async () => {
  for (const input of [`${CODE}#${STATE}`, CALLBACK_URL, `  ${CALLBACK_URL}\n`]) {
    const built = await openPasteFlow();
    const result = await built.broker.submitCode('claude', { code: input });
    assert.equal(result.ok, true, input);
    assert.equal(result.status, 200, input);
    assert.equal(result.provider, 'claude', input);
    assert.equal(result.sessionId, built.started.sessionId, input);
    assert.equal(built.writes.length, 1, 'exactly one write');
    assert.equal(built.writes[0].data, `${CODE}#${STATE}\r`, 'byte-exact, one line');
    assert.equal(built.writes[0].session, built.session, 'the flow OWN tab, never another session');

    // The response carries the flow record (so the card can re-render) but never the code.
    assert.equal(JSON.stringify(result).includes(CODE), false, 'the code is never echoed');
    assert.equal(isIso(result.flow.codeSubmittedAt), true, 'the submission is timestamped');
    assert.equal(result.flow.sessionId, built.started.sessionId);

    // ...and the persisted record has the timestamp, and no code anywhere.
    const persisted = persistedFlow(built.configDir, 'claude');
    assert.equal(persisted.codeSubmittedAt, result.flow.codeSubmittedAt);
    assert.equal(JSON.stringify(persisted).includes(CODE), false);
    assert.equal(isIso(persisted.updatedAt), true);
    // The state is the CLI's own (captured) value — it is public, printed on the tab.
    assert.equal(persisted.state, STATE);
  }
});

// With SHELL unset (a service-launched CTM)
// the tab used a hard-coded /bin/zsh, absent on a default Ubuntu host, and exited 1 silently.
test('the login tab shell is SHELL, else the account login shell, else /bin/zsh', () => {
  assert.equal(loginTabShell({ SHELL: '/bin/fish' }, { userShell: () => '/bin/bash' }), '/bin/fish');
  assert.equal(loginTabShell({}, { userShell: () => '/bin/bash' }), '/bin/bash');
  assert.equal(loginTabShell({ SHELL: '  ' }, { userShell: () => '/usr/bin/zsh' }), '/usr/bin/zsh');
  assert.equal(loginTabShell({}, { userShell: () => { throw new Error('no passwd entry'); } }), '/bin/zsh');
  assert.equal(loginTabShell({}, { userShell: () => null }), '/bin/zsh');
});

// ── Login-tab adoption after a CTM restart
//
// After a CTM restart a login tab is ADOPTED — its PTY host survives — but the exit watcher
// (_watchLoginTab) and the output capture (_attachCapture) were attached only inside start()
// and lived in memory, so the persisted flow stayed `running` forever (measured live: stuck
// 5+ minutes after the CLI exited 0). Every login-state read must now reconcile the PERSISTED
// open flows against the live session registry: re-attach (idempotently), settle an exited
// tab, or settle a tab the restore can no longer find — the last one only AFTER the session
// restore has finished, so a boot-time read cannot mistake "not restored yet" for "gone".

const RESTORED_SESSION_ID = 'sess-restored-1';

// A persisted OPEN flow, written straight to the state file the way a restart leaves it.
function writePersistedFlow(configDir, providerId, flow) {
  const file = path.join(configDir, 'provider-login-state.json');
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  state[providerId] = { flow, status: flow.status };
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  return file;
}

function runningFlow(providerId, sessionId = RESTORED_SESSION_ID) {
  return {
    id: `${providerId}-persisted`,
    sessionId,
    status: 'running',
    verificationUrl: '',
    userCode: '',
    state: '',
    callbackPort: null,
    codeEntry: '',
    verificationUrlSource: '',
    startedAt: '2026-10-26T00:00:00.000Z',
    updatedAt: '2026-10-26T00:00:00.000Z',
    exitedAt: '',
    exitCode: null,
    signal: '',
    error: '',
    outputPreview: '',
    codeSubmittedAt: '',
  };
}

// The SECOND broker a restart leaves behind: same state directory, EMPTY in-memory maps, and
// only the (possibly adopted) session the registry still holds.
function makeRestoreBroker(configDir, { session = null, accounts = {}, sessionsRestored = true, invalidated = [] } = {}) {
  const broker = new ProviderLoginBroker({
    configDir,
    env: { HOME: configDir, SHELL: '/bin/zsh' },
    probeAll: async () => accounts,
    resolveCli: (bin) => `/opt/fake/bin/${bin}`,
    invalidateAccount: (agentId) => invalidated.push(agentId),
    getSession: () => session,
    sessionsRestored: () => sessionsRestored,
  });
  return { broker, invalidated };
}

test('a restarted broker re-attaches exactly one watcher and one capture, then settles the adopted tab', async () => {
  const configDir = tempDir('restore-meta');
  const session = fakeSession(RESTORED_SESSION_ID);
  writePersistedFlow(configDir, 'codex', runningFlow('codex'));
  const { broker, invalidated } = makeRestoreBroker(configDir, {
    session,
    accounts: { codex: { agentId: 'codex', signedIn: false } },
  });

  // A brand-new broker over a persisted running flow: nothing is attached yet.
  assert.equal(broker.subscriptions.size, 0);
  assert.equal(broker.captures.size, 0);
  assert.equal(session.listeners.length, 0);

  await broker.getState();
  assert.equal(session.listeners.length, 1, 'the exit watcher is re-attached');
  assert.equal(session.dataListenerCount(), 1, 'the output capture is re-attached');
  assert.equal(broker.subscriptions.size, 1);
  assert.equal(broker.captures.size, 1);

  // Idempotent: 50 more reads attach nothing more.
  for (let i = 0; i < 50; i += 1) await broker.getState();
  assert.equal(session.listeners.length, 1, 'a repeated read attaches no second watcher');
  assert.equal(session.dataListenerCount(), 1, 'a repeated read attaches no second capture');

  // The adopted tab exits 0: the NEXT login-state read reflects the settle.
  exitSession(session, 0);
  const state = await broker.getState();
  assert.equal(state.providers.codex.flow.status, 'completed');
  assert.equal(state.providers.codex.flow.exitCode, 0);
  assert.equal(state.providers.codex.flow.sessionId, RESTORED_SESSION_ID);
  assert.deepEqual(invalidated, ['codex']);
  assert.equal(broker.subscriptions.size, 0, 'the watcher is dropped on settle');
  assert.equal(broker.captures.size, 0, 'the capture is disposed on settle');
  assert.equal(session.dataListenerCount(), 0, 'the capture unsubscribed from the host');
});

test('a restored session that already exited settles from its own exit stamp', async () => {
  for (const [exitCode, status] of [[0, 'completed'], [1, 'failed']]) {
    const configDir = tempDir('restore-exit');
    const session = fakeSession(RESTORED_SESSION_ID);
    session._exitCode = exitCode;
    session._exitSignal = null;
    writePersistedFlow(configDir, 'codex', runningFlow('codex'));
    const { broker, invalidated } = makeRestoreBroker(configDir, { session, accounts: { codex: { signedIn: false } } });

    const state = await broker.getState();
    assert.equal(state.providers.codex.flow.status, status, `exit ${exitCode}`);
    assert.equal(state.providers.codex.flow.exitCode, exitCode);
    assert.equal(state.providers.codex.flow.sessionId, RESTORED_SESSION_ID);
    assert.equal(session.listeners.length, 0, 'an exited tab gets no watcher');
    assert.deepEqual(invalidated, ['codex']);
  }
});

test('an open flow whose tab the restore cannot find settles from the account probe', async () => {
  for (const [signedIn, status] of [[true, 'completed'], [false, 'failed']]) {
    const configDir = tempDir('restore-gone');
    writePersistedFlow(configDir, 'codex', runningFlow('codex'));
    const { broker, invalidated } = makeRestoreBroker(configDir, {
      session: null,
      accounts: { codex: { agentId: 'codex', signedIn } },
    });
    const state = await broker.getState();
    assert.equal(state.providers.codex.flow.status, status, `signedIn ${signedIn}`);
    assert.equal(state.providers.codex.flow.error, 'login_tab_gone');
    assert.equal(state.providers.codex.flow.exitCode, null);
    assert.equal(state.providers.codex.flow.exitedAt !== '', true, 'the settle is timestamped');
    assert.deepEqual(invalidated, ['codex']);
  }
});

test('before the restore finishes a missing tab is NOT a settle — the file is untouched', async () => {
  const configDir = tempDir('restore-pending');
  const file = writePersistedFlow(configDir, 'codex', runningFlow('codex'));
  const before = fs.readFileSync(file, 'utf8');
  const { broker, invalidated } = makeRestoreBroker(configDir, {
    session: null,
    accounts: { codex: { agentId: 'codex', signedIn: true } },
    sessionsRestored: false,
  });
  const state = await broker.getState();
  assert.equal(state.providers.codex.flow.status, 'running');
  assert.equal(state.providers.codex.flow.error, '');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'no state write at all');
  assert.deepEqual(invalidated, []);
});
