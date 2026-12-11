'use strict';

// GET /api/providers/login-state must take `status` from the CLI's own answer
// (account.signedIn) — never from the credential file stat, which is
// information only — and the Claude login command must be `claude auth login`.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ProviderLoginBroker,
  DEFAULT_PROVIDERS,
  _deriveStatus,
} = require('../lib/provider-login-broker');
const providersApi = require('../lib/api/providers');
const { dispatchApi } = require('../lib/api-router');

let root;
let seq = 0;

before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-provider-login-state-')); });
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function accountStatus(agentId, signedIn, extra = {}) {
  return {
    agentId,
    signedIn,
    email: extra.email || '',
    plan: extra.plan || '',
    authMethod: extra.authMethod || '',
    credential: { present: false, path: '', mtime: '' },
    reason: extra.reason || '',
    detail: extra.detail || '',
    checkedAt: '2026-10-18T00:00:00.000Z',
  };
}

function makeBroker({ claude = accountStatus('claude-code', null), codex = accountStatus('codex', null), env = {}, state = null } = {}) {
  const configDir = fs.mkdtempSync(path.join(root, `cfg-${++seq}-`));
  if (state) fs.writeFileSync(path.join(configDir, 'provider-login-state.json'), JSON.stringify(state));
  return new ProviderLoginBroker({
    configDir,
    env: { HOME: configDir, ...env },
    probeAll: async () => ({ 'claude-code': claude, codex }),
  });
}

function fakeRes() {
  const res = {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(chunk) { res.body = chunk || ''; },
  };
  return res;
}

describe('provider login state', () => {
  test('the Claude login command is the one that saves a credential', () => {
    assert.deepEqual(DEFAULT_PROVIDERS.claude.command, ['claude', 'auth', 'login']);
    assert.deepEqual(DEFAULT_PROVIDERS.codex.command, ['codex', 'login', '--device-auth']);
    // The agent whose CLI answers "signed in?" for each provider.
    assert.equal(DEFAULT_PROVIDERS.claude.agentId, 'claude-code');
    assert.equal(DEFAULT_PROVIDERS.codex.agentId, 'codex');
    assert.equal(DEFAULT_PROVIDERS.gws.agentId, null);
  });

  test('authenticated comes from account.signedIn, not from a credential file stat', async () => {
    // No credential file at all (the macOS Keychain case) — the probe still wins.
    const state = await makeBroker({ claude: accountStatus('claude-code', true, { email: 'a@b.test', plan: 'max' }) }).getState();
    assert.equal(state.providers.claude.status, 'authenticated');
    assert.equal(state.providers.claude.credential.present, false);
    assert.equal(state.providers.claude.account.signedIn, true);
    assert.equal(state.providers.claude.account.email, 'a@b.test');
  });

  test('a present credential file does not make a signed-out provider authenticated', async () => {
    const cred = path.join(root, 'codex-auth.json');
    fs.writeFileSync(cred, '{}');
    const broker = makeBroker({
      codex: accountStatus('codex', false),
      env: { CTM_PROVIDER_LOGIN_CODEX_CREDENTIAL_PATH: cred },
    });
    const state = await broker.getState();
    assert.equal(state.providers.codex.credential.present, true);
    assert.equal(state.providers.codex.status, 'not_authenticated');
  });

  test('an unknown login state is unknown, and defers to a running flow', async () => {
    const unknown = await makeBroker({
      claude: accountStatus('claude-code', null, { reason: 'probe_unavailable' }),
    }).getState();
    assert.equal(unknown.providers.claude.status, 'unknown');

    const flowBroker = makeBroker({
      claude: accountStatus('claude-code', null, { reason: 'probe_unavailable' }),
      codex: accountStatus('codex', false),
      state: {
        claude: { flow: { id: 'f1', status: 'awaiting_user', startedAt: '2026-10-18T00:00:00.000Z' } },
        codex: { flow: { id: 'f2', status: 'running', startedAt: '2026-10-18T00:00:00.000Z' } },
      },
    });
    const state = await flowBroker.getState();
    assert.equal(state.providers.claude.status, 'awaiting_user');
    assert.equal(state.providers.codex.status, 'running');
  });

  test('existing response keys stay (id/label/credential/flow) and account is additive', async () => {
    const state = await makeBroker({ claude: accountStatus('claude-code', true), codex: accountStatus('codex', true) }).getState();
    assert.equal(state.ok, true);
    for (const id of ['claude', 'codex', 'gws']) {
      const entry = state.providers[id];
      assert.equal(entry.id, id);
      assert.equal(typeof entry.label, 'string');
      assert.equal(typeof entry.credential.present, 'boolean');
      assert.ok('flow' in entry);
      assert.ok('account' in entry);
    }
    assert.equal(state.providers.claude.label, 'Claude Code');
  });

  test('gws has no agent CLI, so its routing map stays its truth', async () => {
    const configDir = fs.mkdtempSync(path.join(root, `cfg-${++seq}-`));
    const map = path.join(configDir, '.memda', 'data', 'gws-account-map.json');
    const broker = new ProviderLoginBroker({
      configDir,
      env: { HOME: configDir },
      probeAll: async () => ({}),
    });
    assert.equal((await broker.getState()).providers.gws.status, 'not_authenticated');
    fs.mkdirSync(path.dirname(map), { recursive: true });
    fs.writeFileSync(map, JSON.stringify({ version: 1, accounts: {} }));
    const state = await broker.getState();
    assert.equal(state.providers.gws.status, 'authenticated');
    assert.equal(state.providers.gws.account, null);
  });

  test('_deriveStatus is the single place the status contract lives', () => {
    const provider = { agentId: 'claude-code' };
    const flow = { status: 'running' };
    assert.equal(_deriveStatus(provider, { signedIn: true }, null, { present: false }, {}), 'authenticated');
    assert.equal(_deriveStatus(provider, { signedIn: true }, flow, { present: false }, {}), 'authenticated');
    assert.equal(_deriveStatus(provider, { signedIn: false }, null, { present: true }, {}), 'not_authenticated');
    assert.equal(_deriveStatus(provider, { signedIn: false }, flow, { present: true }, {}), 'running');
    assert.equal(_deriveStatus(provider, { signedIn: null }, null, { present: true }, {}), 'unknown');
    assert.equal(_deriveStatus({ agentId: null }, null, null, { present: true }, {}), 'authenticated');
  });

  test('GET /api/providers/login-state still answers 200 with a null-everything probe', async () => {
    const broker = makeBroker({
      claude: accountStatus('claude-code', null, { reason: 'cli_missing' }),
      codex: accountStatus('codex', null, { reason: 'cli_missing' }),
    });
    providersApi.configure({ providerLoginBroker: broker });
    providersApi.register();
    const res = fakeRes();
    const handled = await dispatchApi({ method: 'GET' }, res, new URL('http://127.0.0.1/api/providers/login-state'));
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.providers.claude.account.signedIn, null);
    assert.equal(body.providers.claude.account.reason, 'cli_missing');
    assert.equal(body.providers.claude.status, 'unknown');
    assert.equal(body.providers.codex.account.signedIn, null);
  });
});
