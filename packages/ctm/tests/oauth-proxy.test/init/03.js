'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const os = require('node:os');



S.describe('_readOauthFromEnv', () => {
  const saved = {};

  S.beforeEach(() => {
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  S.afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  S.it('returns sk-ant-oat- token from ANTHROPIC_API_KEY', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-oat01-fakeOAuthForTest';
    assert.equal(S.proxy._readOauthFromEnv(), 'sk-ant-oat01-fakeOAuthForTest');
  });

  S.it('returns sk-ant-oat- token from ANTHROPIC_AUTH_TOKEN', () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-oat-bearerFake';
    assert.equal(S.proxy._readOauthFromEnv(), 'sk-ant-oat-bearerFake');
  });

  S.it('skips regular sk-ant-api keys (not OAuth tokens)', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-realKey';
    assert.equal(S.proxy._readOauthFromEnv(), null);
  });

  S.it('returns null when no env tokens set', () => {
    assert.equal(S.proxy._readOauthFromEnv(), null);
  });

  S.it('prefers ANTHROPIC_API_KEY over ANTHROPIC_AUTH_TOKEN when both are oat-tokens', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-oat-fromApiKey';
    process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-oat-fromAuthToken';
    assert.equal(S.proxy._readOauthFromEnv(), 'sk-ant-oat-fromApiKey');
  });
});

S.describe('_readOauthToken (priority)', () => {
  const saved = {};

  S.beforeEach(() => {
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  S.afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  S.it('prefers env over keychain when env has an oat token', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-oat-fromEnv';
    const result = await S.proxy._readOauthToken();
    assert.equal(result.source, 'env');
    assert.equal(result.token, 'sk-ant-oat-fromEnv');
  });
});

// The keychain read picked the wrong item. `security
// find-generic-password -s "Claude Code-credentials" -w` (no -a) returns the
// FIRST match; this host has a stale acct `unknown` (mcpOAuth only, no
// claudeAiOauth) shadowing the live acct the Claude CLI refreshes. The old test
// here accepted `null` (and so passed while the proxy 502'd every request), so it
// is deleted; these cases pin the exact args and the parsed token via an injected
// fake execFile (never the real keychain — see lib/host-identity-access.js).
S.describe('_readOauthFromKeychain (account pinning)', () => {
  const darwinOnly = process.platform === 'darwin' ? S.it : S.it.skip;

  function fakeExecFile(stdout) {
    const calls = [];
    const execFile = (file, args, options, cb) => {
      calls.push({ file, args, options });
      cb(null, stdout);
    };
    return { execFile, calls };
  }

  darwinOnly('invokes security with -a <os.userInfo().username> and returns claudeAiOauth.accessToken', async () => {
    const { execFile, calls } = fakeExecFile(JSON.stringify({
      mcpOAuth: { auth: 'other-oauth-state' },
      claudeAiOauth: { accessToken: 'sk-ant-oat-keychain-token' },
    }));
    const tok = await S.proxy._readOauthFromKeychain({ execFile });
    assert.equal(tok, 'sk-ant-oat-keychain-token');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'security');
    assert.deepEqual(calls[0].args, [
      'find-generic-password', '-s', 'Claude Code-credentials', '-a', os.userInfo().username, '-w',
    ]);
  });

  darwinOnly('returns null for a stale blob with only mcpOAuth (no claudeAiOauth)', async () => {
    const { execFile, calls } = fakeExecFile(JSON.stringify({ mcpOAuth: { auth: 'other-oauth-state' } }));
    const tok = await S.proxy._readOauthFromKeychain({ execFile });
    assert.equal(tok, null);
    assert.equal(calls.length, 1, 'the -a-pinned read still ran (null is the parsed-blob verdict, not a skipped call)');
  });
});

S.describe('start', () => {
  let server;

  S.afterEach(() => {
    if (server) {
      server.close();
      server = null;
    }
  });

  S.it('binds to 127.0.0.1 on the given port', async () => {
    server = await S.proxy.start({ port: 0 }); // 0 = pick free port
    const addr = server.address();
    assert.equal(addr.address, '127.0.0.1');
    assert.ok(addr.port > 0);
  });

  S.it('responds to /_health with JSON status', async () => {
    server = await S.proxy.start({ port: 0 });
    const port = server.address().port;
    const resp = await S.testFetch(`http://127.0.0.1:${port}/_health`);
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.ok, true);
    assert.ok('oauth_token_present' in body);
    assert.ok('oauth_source' in body);
  });
});

// The probe response must carry a
// {code,address,port} breakdown per attempted address (never a bare opaque code) so
// a multi-address host's failing address is visible instead of only the
// happy-eyeballs AggregateError's first attempt.
S.describe('_describeProbeError formatting', () => {
  S.it('flattens a plain (non-Aggregate) connect error into a single-entry errors[]', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
      code: 'ECONNREFUSED', address: '127.0.0.1', port: 1,
    });
    const { code, errors } = S.proxy._describeProbeError(err);
    assert.equal(code, 'ECONNREFUSED');
    assert.equal(errors.length, 1);
    assert.deepEqual(errors[0], { code: 'ECONNREFUSED', address: '127.0.0.1', port: 1 });
  });

  S.it('expands err.errors[] (AggregateError shape) into one entry per attempted address', () => {
    const err = new Error('all attempts failed');
    err.code = 'EHOSTUNREACH';
    err.errors = [
      Object.assign(new Error('a'), { code: 'EHOSTUNREACH', address: '192.0.2.74', port: 8443 }),
      Object.assign(new Error('b'), { code: 'ENETUNREACH', address: 'fd00::1', port: 8443 }),
    ];
    const { code, errors } = S.proxy._describeProbeError(err);
    assert.equal(code, 'EHOSTUNREACH');
    assert.equal(errors.length, 2);
    assert.deepEqual(errors[0], { code: 'EHOSTUNREACH', address: '192.0.2.74', port: 8443 });
    assert.deepEqual(errors[1], { code: 'ENETUNREACH', address: 'fd00::1', port: 8443 });
  });

  S.it('never leaks a key/CA/header value even if one somehow ended up on the error object', () => {
    const err = Object.assign(new Error('boom'), { code: 'ECONNREFUSED', apiKey: 'sk-should-never-appear' });
    const { errors } = S.proxy._describeProbeError(err);
    assert.equal(JSON.stringify(errors).includes('sk-should-never-appear'), false);
  });
});

S.describe('GET /_admin/routes/:alias/probe (real server, real unreachable port)', () => {
  let server;
  const adminSecret = 'test-admin-secret';

  S.afterEach(() => {
    if (server) { server.close(); server = null; }
  });

  S.it('returns reachable:false with error/errors[]/ms for an unreachable upstream, and logs one line', async () => {
    server = await S.proxy.start({ port: 0, adminSecret });
    const port = server.address().port;
    // Port 1 on loopback is reserved (tcpmux) and never has a listener in CI/dev --
    // guaranteed ECONNREFUSED, no live network dependency.
    await S.testFetch(`http://127.0.0.1:${port}/_admin/routes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret },
      body: JSON.stringify({
        routes: [{
          id: 'test-route',
          type: 'anthropic',
          base_url: 'http://127.0.0.1:1/v1',
          upstream_apis: ['anthropic-messages'],
          headers: {},
          reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
        }],
      }),
    });

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    let resp;
    try {
      resp = await S.testFetch(`http://127.0.0.1:${port}/_admin/routes/test-route/probe?timeoutMs=1000`, {
        headers: { 'x-ctm-proxy-admin': adminSecret },
      });
    } finally {
      console.log = origLog;
    }
    const body = await resp.json();
    assert.equal(resp.status, 200);
    assert.equal(body.reachable, false);
    assert.ok(typeof body.error === 'string' && body.error.length > 0);
    assert.ok(Array.isArray(body.errors) && body.errors.length >= 1);
    assert.ok('code' in body.errors[0]);
    assert.ok(typeof body.ms === 'number');
    assert.ok(logs.some((l) => l.includes('[oauth-proxy] probe test-route unreachable in') && l.includes('ms:')));
  });

  S.it('the built-in anthropic-oauth alias is always reachable:true, skipped (nothing to probe)', async () => {
    server = await S.proxy.start({ port: 0, adminSecret });
    const port = server.address().port;
    const resp = await S.testFetch(`http://127.0.0.1:${port}/_admin/routes/anthropic-oauth/probe`, {
      headers: { 'x-ctm-proxy-admin': adminSecret },
    });
    const body = await resp.json();
    assert.equal(body.reachable, true);
    assert.equal(body.skipped, true);
  });
});

S.describe('oauth-proxy-supervisor', () => {
  S.it('reports running:false before start', async () => {
    const s = await S.supervisor.status();
    assert.equal(s.running, false);
    assert.equal(s.pid, null);
  });

  S.it('isRunning() reflects child state', () => {
    assert.equal(typeof S.supervisor.isRunning, 'function');
    // Without a started child, this is false.
    assert.equal(S.supervisor.isRunning(), false);
  });
});

// ── Lead tokens ──────────────────────────
S.describe('lead tokens (tokens.js)', () => {
  const LEAD = 'ctml_' + 'a'.repeat(32);
  const registration = (overrides = {}) => {
    const binding = { alias: 'r1', wireModelId: 'x', harness: 'claude-code', metadataRevision: 'a'.repeat(64) };
    return { token: LEAD, ctmSessionId: 's1', aliases: ['r1'], bindings: [binding], processGeneration: 1, ...overrides };
  };

  S.afterEach(() => S.workerTokens.resetTokens());

  S.it('identical registration is idempotent, and a revoked token refuses instead of being revived', () => {
    S.workerTokens.resetTokens();
    assert.deepEqual(S.workerTokens.registerLeadToken(registration()), { token: LEAD });
    assert.deepEqual(S.workerTokens.registerLeadToken(registration()), { token: LEAD });
    assert.deepEqual(S.workerTokens.authorize(LEAD, 'r1'), { ok: true });
    assert.equal(S.workerTokens.revokeWorkerToken(LEAD), true);
    assert.deepEqual(S.workerTokens.authorize(LEAD, 'r1'), { ok: false, reason: 'revoked' });
    // A revoked owner is a tombstone. Replaying its EXACT registration is refused with the
    // bounded code the native admin path maps to 409 -- it neither acknowledges a grant that does not
    // exist nor flips the tombstone back to live.
    assert.throws(() => S.workerTokens.registerLeadToken(registration()),
      (err) => err.code === 'lead_token_revoked',
      'an identical replay of a revoked token is refused with the bounded revocation code');
    assert.deepEqual(S.workerTokens.authorize(LEAD, 'r1'), { ok: false, reason: 'revoked' });
  });

  S.it('a revoked mTLS owner keeps its refusal through the pending-ticket entry and commit paths', () => {
    S.workerTokens.resetTokens();
    const fingerprint = 'ab'.repeat(32);
    const settingsRef = 'cd'.repeat(16);
    // No `kind` here: that is the admin BODY's discriminator, stripped by the handler before it calls the
    // registry (`validateLeadTokenRegistration` refuses any field outside its allowlist).
    const nativeRegistration = (token, overrides = {}) => ({ token, ctmSessionId: 'native-s1',
      aliases: ['anthropic-oauth'], bindings: [], processGeneration: 3, purpose: 'native-claude-passthrough',
      delegateScope: true, harness: 'claude-code', providerThreadId: 'native-thread-3',
      nativeTransport: 'mtls-v1', nativeCertFingerprint: fingerprint, nativeSettingsRef: settingsRef, ...overrides });
    const token = `ctml_${'e'.repeat(32)}`;
    assert.deepEqual(S.workerTokens.registerLeadToken(nativeRegistration(token)), { token });
    assert.equal(S.workerTokens.leadTokenForNativeCertificate(fingerprint), token);
    assert.equal(S.workerTokens.revokeWorkerToken(token), true);
    assert.equal(S.workerTokens.leadTokenForNativeCertificate(fingerprint), null, 'revoking releases the certificate');
    // Entry: no ticket is even opened for a revoked owner, so no listener is loaded and no port is bound.
    assert.throws(() => S.workerTokens.beginLeadTokenRegistration(nativeRegistration(token)),
      (err) => err.code === 'lead_token_revoked');
    assert.equal(S.workerTokens.pendingLeadRegistrationCount(), 0, 'a refused entry leaves no pending ticket');
    assert.equal(S.workerTokens.leadTokenForNativeCertificate(fingerprint), null,
      'and the refused replay never recreates the certificate index row');
    assert.deepEqual(S.workerTokens.authorize(token, 'anthropic-oauth'), { ok: false, reason: 'revoked' });

    // Commit: a revocation that lands while the ticket is in flight still cannot authorize. The ticket is
    // opened for a token that is not registered yet, the revoke fences the operation, and the commit
    // refuses with a bounded code -- nothing is granted and the tombstone is never re-created.
    const inFlight = `ctml_${'f'.repeat(32)}`;
    const inFlightFingerprint = 'ef'.repeat(32);
    const countBeforeTicket = S.workerTokens.tokenCount();
    const ticket = S.workerTokens.beginLeadTokenRegistration(
      nativeRegistration(inFlight, { nativeCertFingerprint: inFlightFingerprint }));
    assert.equal(S.workerTokens.revokeWorkerToken(inFlight), false, 'nothing live to revoke yet: the revoke is an operation fence');
    const committed = ticket.commit();
    assert.deepEqual(committed, { ok: false, code: S.workerTokens.LEAD_REGISTRATION_TICKET_CODES.INVALIDATED },
      'the fenced ticket refuses with its own bounded code, never a grant');
    assert.equal(S.workerTokens.tokenCount(), countBeforeTicket, 'a fenced commit grants nothing');
    assert.equal(S.workerTokens.leadTokenForNativeCertificate(inFlightFingerprint), null);
    assert.deepEqual(S.workerTokens.authorize(inFlight, 'anthropic-oauth'), { ok: false, reason: 'missing' });
  });

  S.it('a commit that finds the identity revoked refuses with the revoked code, not a generic refusal', () => {
    S.workerTokens.resetTokens();
    // A SYNTHETIC registry interleave, not a shipped handoff behaviour: the ticket is opened for an absent
    // token and a REVOKED row for the same identity appears while it is in flight, which is the only way
    // to reach the commit's revocation branch. The real admin DELETE cannot produce it -- `revokeWorkerToken`
    // fences pending tickets first, so that race answers `native_token_registration_invalidated` -- and the
    // successor's inherited-row path cannot either, because `exportAll()` filters revoked rows out. Both
    // routes are therefore defensive; this case pins the COMMIT's own code, which is what the native admin
    // path turns into a 409 rather than a 400.
    const token = `ctml_${'1'.repeat(32)}`;
    // No `kind` field: that is the admin BODY's discriminator, stripped by the handler before it calls
    // these functions (`validateLeadTokenRegistration` refuses any field outside its allowlist).
    const registration = { token, ctmSessionId: 'inherited-s', aliases: ['anthropic-oauth'],
      bindings: [], processGeneration: 4, purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', providerThreadId: 'inherited-thread',
      nativeTransport: 'mtls-v1', nativeCertFingerprint: '9a'.repeat(32), nativeSettingsRef: '9b'.repeat(16) };
    const ticket = S.workerTokens.beginLeadTokenRegistration(registration);
    const entry = S.workerTokens.validateLeadTokenRegistration(registration).entry;
    S.workerTokens.importAll([{ token, entry: { ...entry, aliases: [...entry.aliases], revoked: true } }]);
    assert.deepEqual(ticket.commit(), { ok: false, code: 'lead_token_revoked' });
    assert.equal(S.workerTokens.leadTokenForNativeCertificate('9a'.repeat(32)), null,
      'the revoked entry never authorizes on the native lane, even though the inherited row did index its fingerprint');
  });

  S.it('a lead token has no binding and rejects an unknown alias', () => {
    S.workerTokens.resetTokens();
    S.workerTokens.registerLeadToken(registration());
    assert.equal(S.workerTokens.workerBinding(LEAD), null);
    assert.deepEqual(S.workerTokens.authorize(LEAD, 'other'), { ok: false, reason: 'alias' });
    // A worker-shaped token is still rejected by the lead prefix regex path.
    assert.deepEqual(S.workerTokens.authorize('ctmw_' + 'b'.repeat(32), 'r1'), { ok: false, reason: 'missing' });
  });

  S.it('lead tokens authorize only the registered exact tuple and cannot be rebound', () => {
    S.workerTokens.resetTokens();
    const binding = { alias: 'deepseek-route', wireModelId: 'deepseek-v4', harness: 'codex-cli', metadataRevision: 'a'.repeat(64) };
    const registration = { token: LEAD, ctmSessionId: 's1', aliases: [binding.alias], processGeneration: 7, bindings: [binding] };
    assert.deepEqual(S.workerTokens.registerLeadToken(registration), { token: LEAD });

    const tuple = { ...binding, processGeneration: 7 };
    assert.deepEqual(S.workerTokens.authorizeLeadRequest(LEAD, tuple), { ok: true });
    for (const mismatch of [
      { ...tuple, wireModelId: 'gpt-5-codex' },
      { ...tuple, harness: 'claude-code' },
      { ...tuple, metadataRevision: 'b'.repeat(64) },
      { ...tuple, processGeneration: 8 },
      { ...tuple, ctmSessionId: 'other-session' },
    ]) {
      assert.deepEqual(S.workerTokens.authorizeLeadRequest(LEAD, mismatch), { ok: false, reason: 'binding' });
    }

    assert.throws(() => S.workerTokens.registerLeadToken({
      ...registration, processGeneration: 8,
    }), /conflict|rebind/i);
    assert.throws(() => S.workerTokens.registerLeadToken({
      ...registration, bindings: [{ ...binding, wireModelId: 'gpt-5-codex' }],
    }), /conflict|rebind/i);
    assert.throws(() => S.workerTokens.registerLeadToken({
      ...registration, bindings: [{ ...binding, harness: 'unknown-cli' }],
    }), /exact|tuple/i);
    assert.throws(() => S.workerTokens.registerLeadToken({
      ...registration, bindings: [{ ...binding, wireModelId: 'https://provider.invalid/model' }],
    }), /exact|tuple/i);
  });

  S.it('delegate scope requires a coherent primary harness while non-scoped mixed-harness tuples remain valid', () => {
    S.workerTokens.resetTokens();
    const claude = { alias: 'claude-route', wireModelId: 'claude-model', harness: 'claude-code', metadataRevision: 'a'.repeat(64) };
    const codex = { alias: 'codex-route', wireModelId: 'codex-model', harness: 'codex-cli', metadataRevision: 'b'.repeat(64) };
    const mixed = { token: LEAD, ctmSessionId: 'mixed-session', aliases: [claude.alias, codex.alias],
      bindings: [claude, codex], processGeneration: 4, purpose: 'routed-primary', delegateScope: false };
    assert.deepEqual(S.workerTokens.registerLeadToken(mixed), { token: LEAD });
    assert.equal(S.workerTokens.tokenEntry(LEAD).harness, undefined,
      'mixed exact tuples remain usable without inventing one top-level harness');
    assert.deepEqual(S.workerTokens.authorizeLeadRequest(LEAD, { ...claude, processGeneration: 4 }), { ok: true });
    assert.deepEqual(S.workerTokens.authorizeLeadRequest(LEAD, { ...codex, processGeneration: 4 }), { ok: true });
    assert.throws(() => S.workerTokens.registerLeadToken({ ...mixed, delegateScope: true }), /harness|scope/i,
      'delegate scope cannot span two client harnesses');
    assert.throws(() => S.workerTokens.registerLeadToken({ ...mixed, harness: 'claude-code' }), /harness/i,
      'a top-level harness cannot contradict any binding');
    assert.throws(() => S.workerTokens.registerLeadToken({ ...mixed, bindings: [claude, claude] }), /duplicate/i);

    S.workerTokens.resetTokens();
    const scoped = { ...mixed, aliases: [claude.alias], bindings: [claude], delegateScope: true };
    assert.deepEqual(S.workerTokens.registerLeadToken(scoped), { token: LEAD });
    assert.equal(S.workerTokens.tokenEntry(LEAD).harness, 'claude-code', 'an unambiguous scoped harness is derived');
  });

  S.it('native Claude token purpose is a fixed passthrough union and immutable on replay', () => {
    S.workerTokens.resetTokens();
    const native = { token: LEAD, ctmSessionId: 'native-session', aliases: ['anthropic-oauth'], bindings: [],
      processGeneration: 12, purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', providerThreadId: 'native-thread-12' };
    assert.deepEqual(S.workerTokens.registerLeadToken(native), { token: LEAD });
    assert.deepEqual(S.workerTokens.registerLeadToken(native), { token: LEAD }, 'exact replays are idempotent');
    assert.deepEqual(S.workerTokens.tokenEntry(LEAD), { ctmSessionId: 'native-session', kind: 'lead',
      aliases: ['anthropic-oauth'], purpose: 'native-claude-passthrough', delegateScope: true,
      processGeneration: 12, harness: 'claude-code', providerThreadId: 'native-thread-12' });
    assert.deepEqual(S.workerTokens.leadTokenBinding(LEAD), { ctmSessionId: 'native-session',
      aliases: ['anthropic-oauth'], bindings: [], processGeneration: 12,
      purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', providerThreadId: 'native-thread-12' });
    assert.deepEqual(S.workerTokens.authorizeNativeLeadRequest(LEAD, { alias: 'anthropic-oauth',
      harness: 'claude-code', processGeneration: 12, ctmSessionId: 'native-session', providerThreadId: 'native-thread-12' }), { ok: true });
    for (const mismatch of [
      { alias: 'other-route', harness: 'claude-code', processGeneration: 12 },
      { alias: 'anthropic-oauth', harness: 'codex-cli', processGeneration: 12 },
      { alias: 'anthropic-oauth', harness: 'claude-code', processGeneration: 13 },
      { alias: 'anthropic-oauth', harness: 'claude-code', processGeneration: 12, ctmSessionId: 'other-session' },
      { alias: 'anthropic-oauth', harness: 'claude-code', processGeneration: 12, providerThreadId: 'other-thread' },
    ]) assert.deepEqual(S.workerTokens.authorizeNativeLeadRequest(LEAD, mismatch), { ok: false, reason: 'binding' });
    assert.deepEqual(S.workerTokens.authorizeLeadRequest(LEAD, { alias: 'anthropic-oauth', wireModelId: 'model',
      harness: 'claude-code', metadataRevision: 'a'.repeat(64), processGeneration: 12 }),
    { ok: false, reason: 'purpose' }, 'native passthrough never receives fabricated deployment tuple authority');
    for (const invalid of [
      { ...native, purpose: 'unknown-purpose' },
      { ...native, aliases: ['other-route'] },
      { ...native, harness: 'codex-cli' },
      { ...native, providerThreadId: undefined },
      { ...native, providerThreadId: 'thread id with spaces' },
      { ...native, bindings: [{ alias: 'anthropic-oauth', wireModelId: 'model', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }] },
      { ...native, transitionId: 'transition-1' },
      { ...native, delegateScope: 'true' },
      { ...native, forgedPrimaryModel: 'model' },
    ]) assert.throws(() => S.workerTokens.registerLeadToken(invalid), TypeError);
    assert.throws(() => S.workerTokens.registerLeadToken({ ...native, delegateScope: false }), /conflict|rebind/i,
      'replay cannot silently remove or add delegate capability');
    assert.deepEqual(S.workerTokens.authorize(LEAD, 'anthropic-oauth'), { ok: true });
  });

  S.it('routed launch keeps a nullable unresolved provider thread without weakening its exact tuple', () => {
    S.workerTokens.resetTokens();
    const launchRegistration = { ...registration(), purpose: 'routed-primary', delegateScope: true,
      harness: 'claude-code', providerThreadId: null };
    assert.deepEqual(S.workerTokens.registerLeadToken(launchRegistration), { token: LEAD });
    assert.deepEqual(S.workerTokens.tokenEntry(LEAD), { ctmSessionId: 's1', kind: 'lead', aliases: ['r1'],
      purpose: 'routed-primary', delegateScope: true, processGeneration: 1, harness: 'claude-code' });
  });

  S.it('alias-only legacy lead registration refuses to grant arbitrary model access', () => {
    S.workerTokens.resetTokens();
    assert.throws(() => S.workerTokens.registerLeadToken({ token: LEAD, ctmSessionId: 's1', aliases: ['r1'], processGeneration: 1 }), /binding|tuple|deployment/i);
  });

  S.it('throws TypeError for a ctmw token, a wrong-length ctml token, empty aliases and a missing ctmSessionId', () => {
    const bad = [
      { token: 'ctmw_' + 'a'.repeat(32), ctmSessionId: 's1', aliases: ['r1'] },
      { token: 'ctml_' + 'a'.repeat(31), ctmSessionId: 's1', aliases: ['r1'] },
      { token: 'ctml_' + 'A'.repeat(32), ctmSessionId: 's1', aliases: ['r1'] },
      { token: LEAD, ctmSessionId: 's1', aliases: [] },
      { token: LEAD, ctmSessionId: 's1', aliases: [''] },
      { token: LEAD, ctmSessionId: '', aliases: ['r1'] },
      { token: LEAD, aliases: ['r1'] },
    ];
    for (const opts of bad) {
      assert.throws(() => S.workerTokens.registerLeadToken(opts), TypeError, JSON.stringify(opts));
    }
  });

  S.it('POST /_admin/tokens with kind:lead registers, and 400s a bad token', async (t) => {
    S.workerTokens.resetTokens();
    t.after(() => S.workerTokens.resetTokens());
    const adminSecret = 'lead-admin-secret';
    const server = await S.proxy.start({ port: 0, adminSecret });
    t.after(() => server.close());
    const post = (body) => S.testFetch(`http://127.0.0.1:${server.address().port}/_admin/tokens`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret }, body: JSON.stringify(body),
    });
    const ok = await post({ kind: 'lead', ...registration() });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { token: LEAD });
    assert.deepEqual(S.workerTokens.authorize(LEAD, 'r1'), { ok: true });
    const bad = await post({ kind: 'lead', token: 'not-a-token', ctmSessionId: 's1', aliases: ['r1'] });
    assert.equal(bad.status, 400);
    assert.ok('error' in await bad.json());
  });

  // ── The two rows that have no other authority ────────
  //
  // The successor is a DIFFERENT process, so the token registry and the per-token last-lead-model memory
  // can only reach it over IPC. What is asserted here is the whole contract those two functions owe: the
  // exported rows are plain JSON, they cover exactly the NON-REVOKED entries, and re-registering them
  // verbatim makes every authorization answer identical to what it was before.
  S.it('exportAll/importAll round-trips every non-revoked token, and authorization answers identically', () => {
    S.workerTokens.resetTokens();
    const worker = S.workerTokens.mintWorkerToken({ ctmSessionId: 'wp2-export-worker', aliases: ['r1'], ttlMs: 60000 });
    assert.match(worker, /^ctmw_[0-9a-f]{32}$/, 'mintWorkerToken returns the token itself');
    const lead = S.workerTokens.registerLeadToken({ token: LEAD, ctmSessionId: 'wp2-export-lead', aliases: ['r1'],
      bindings: [{ alias: 'r1', wireModelId: 'x', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
      processGeneration: 3, purpose: 'routed-primary', delegateScope: true, harness: 'claude-code' }).token;
    const revoked = S.workerTokens.mintWorkerToken({ ctmSessionId: 'wp2-export-revoked', aliases: ['r1'], ttlMs: 60000 });
    assert.equal(S.workerTokens.revokeWorkerToken(revoked), true);

    const leadTuple = { alias: 'r1', wireModelId: 'x', harness: 'claude-code',
      metadataRevision: 'a'.repeat(64), processGeneration: 3, ctmSessionId: 'wp2-export-lead' };
    const before = {
      worker: S.workerTokens.authorize(worker, 'r1'),
      workerOther: S.workerTokens.authorize(worker, 'other'),
      lead: S.workerTokens.authorizeLeadRequest(lead, leadTuple),
      leadOther: S.workerTokens.authorizeLeadRequest(lead, { ...leadTuple, ctmSessionId: 'somebody-else' }),
      workerEntry: S.workerTokens.tokenEntry(worker),
      leadEntry: S.workerTokens.tokenEntry(lead),
      binding: S.workerTokens.leadTokenBinding(lead),
    };
    assert.deepEqual(before.worker, { ok: true });
    assert.deepEqual(before.lead, { ok: true });

    const rows = S.workerTokens.exportAll();
    // Plain JSON: this array goes over an IPC channel with `serialization: 'json'`, and a Set or a
    // process-owned handle would arrive as `{}`.
    assert.equal(JSON.parse(JSON.stringify(rows)).length, rows.length);
    assert.deepEqual(rows.map((row) => row.token).sort(), [worker, lead].sort(),
      'exactly the live rows: the revoked worker is not exported');

    // A DIFFERENT registry: nothing was carried over in this process's own memory.
    S.workerTokens.resetTokens();
    assert.equal(S.workerTokens.tokenCount(), 0);
    assert.equal(S.workerTokens.importAll(rows), 2);
    assert.deepEqual(S.workerTokens.authorize(worker, 'r1'), before.worker);
    assert.deepEqual(S.workerTokens.authorize(worker, 'other'), before.workerOther);
    assert.deepEqual(S.workerTokens.authorizeLeadRequest(lead, leadTuple), before.lead);
    assert.deepEqual(S.workerTokens.authorizeLeadRequest(lead, { ...leadTuple, ctmSessionId: 'somebody-else' }), before.leadOther);
    assert.deepEqual(S.workerTokens.tokenEntry(worker), before.workerEntry);
    assert.deepEqual(S.workerTokens.tokenEntry(lead), before.leadEntry);
    assert.deepEqual(S.workerTokens.leadTokenBinding(lead), before.binding);
    // The revoked token really is gone, in both directions.
    assert.deepEqual(S.workerTokens.authorize(revoked, 'r1'), { ok: false, reason: 'missing' });
    // Idempotent: re-registering the same rows is a no-op, never a second identity.
    assert.equal(S.workerTokens.importAll(rows), 2);
    assert.equal(S.workerTokens.tokenCount(), 2);
  });

  S.it('exportLastLeadModel/importLastLeadModel round-trip the per-token memory', () => {
    const picks = require('../../../lib/model-proxy/lead-worker-picks');
    // The fallback now needs the session CLEARED, not merely pick-less -- this case
    // asserts the per-token MEMORY, so the session it reads through is marked cleared as intended.
    picks.setPicks([], { cleared: ['wp2-export-lead'] });
    picks.forgetToken(LEAD);
    picks.noteLeadModel(LEAD, 'vendor/remembered-model');
    // The alias itself is never remembered: it is not a model this lead chose.
    picks.noteLeadModel('ctml_' + 'b'.repeat(32), 'memda-worker');
    const rows = picks.exportLastLeadModel();
    assert.deepEqual(rows, [[LEAD, 'vendor/remembered-model']]);
    assert.equal(JSON.parse(JSON.stringify(rows)).length, 1, 'the rows survive a JSON channel');

    picks.forgetToken(LEAD);
    assert.equal(picks.lastLeadModel(LEAD), null);
    assert.equal(picks.importLastLeadModel(rows), 1);
    assert.equal(picks.lastLeadModel(LEAD), 'vendor/remembered-model');
    // The imported memory is what a `memda-worker` request resolves through when this session has no pick.
    assert.deepEqual(picks.resolveWorkerAlias({ token: LEAD, tokenEntry: { kind: 'lead', delegateScope: true,
      ctmSessionId: 'wp2-export-lead' }, tokenAlias: 'r1', model: 'memda-worker' }),
    { swapped: true, alias: 'r1', model: 'vendor/remembered-model', source: 'last_lead_model' });
    // Malformed rows are skipped, never thrown on: one unreadable pair must not cost the readable ones.
    assert.equal(picks.importLastLeadModel([null, [], [LEAD], [LEAD, ''], ['ctml_' + 'c'.repeat(32), 'other-model']]), 1);
    assert.equal(picks.lastLeadModel('ctml_' + 'c'.repeat(32)), 'other-model');
  });

  // ── The resolution census ─────────
  //
  // The leak was invisible because a `memda-worker` request with no pick resolves SILENTLY to the lead's
  // own model. Every resolution is now counted under the outcome it took, and a session that
  // CHANGES outcome writes one line -- so a leak window shows up as a run of `last_lead_model` instead of
  // as a cost nobody measured. The line names a session prefix and a generation, never a model or alias.
  S.it('each outcome is counted once per call, and one line per session whose outcome changed', () => {
    const picks = require('../../../lib/model-proxy/lead-worker-picks');
    const token = (c) => 'ctml_' + c.repeat(32);
    const entry = (ctmSessionId, overrides = {}) => ({ kind: 'lead', delegateScope: true, ctmSessionId,
      processGeneration: 3, harness: 'claude-code', ...overrides });
    const row = (ctmSessionId, overrides = {}) => ({ ctmSessionId, processGeneration: 3,
      harness: 'claude-code', revision: 1, alias: 'selected-route', model: 'selected-model',
      metadataRevision: 'a'.repeat(64), ...overrides });
    const cases = [
      // The picked session is resolved TWICE (the 5th call below repeats it): counted, never logged again.
      { session: 'wp0-pick-session', token: token('d'), outcome: 'pick', expected: 2 },
      // Same generation rule as the resolver: a pick for ANOTHER generation/harness is stale, never a pick.
      { session: 'wp0-stale-session', token: token('e'), outcome: 'stale_pick', expected: 1 },
      { session: 'wp0-fallback-session', token: token('f'), outcome: 'last_lead_model', expected: 1 },
      { session: 'wp0-unset-session', token: token('9'), outcome: 'subagent_pick_unset', expected: 1 },
    ];

    picks.resetResolutionCounts();
    picks.setPicks([]);
    for (const c of cases) picks.forgetToken(c.token);
    // `wp0-fallback-session` and `wp0-unset-session` both take the fallback path now, so BOTH are
    // marked cleared -- cleared with a remembered model resolves last_lead_model, cleared with none
    // resolves subagent_pick_unset, and an unmarked session would be subagent_pick_unavailable instead.
    picks.setPicks([row('wp0-pick-session'), row('wp0-stale-session', { processGeneration: 9 })],
      { cleared: ['wp0-fallback-session', 'wp0-unset-session'] });
    picks.noteLeadModel(token('f'), 'vendor/remembered-model');

    const lines = [];
    const realWrite = process.stderr.write;
    process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
    const resolved = [];
    try {
      for (const c of cases) {
        resolved.push(picks.resolveWorkerAlias({ token: c.token, tokenEntry: entry(c.session),
          tokenAlias: 'r1', model: 'memda-worker' }));
      }
      // The 5th call is identical to the first: the count moves, the line does not.
      resolved.push(picks.resolveWorkerAlias({ token: token('d'), tokenEntry: entry('wp0-pick-session'),
        tokenAlias: 'r1', model: 'memda-worker' }));
    } finally {
      process.stderr.write = realWrite;
    }

    // Counts; it changes no return value.
    assert.equal(resolved[0].source, 'pick');
    assert.deepEqual(resolved[1], { error: 'stale_pick' });
    assert.equal(resolved[2].source, 'last_lead_model');
    assert.deepEqual(resolved[3], { error: 'subagent_pick_unset' });

    const counts = picks.resolutionCounts();
    assert.equal(counts.length, 4, 'one row per session that resolved, and only those');
    const bySession = new Map(counts.map((r) => [r.ctmSessionId, r]));
    for (const c of cases) {
      const counted = bySession.get(c.session);
      assert.ok(counted, `a counter row exists for ${c.session}`);
      assert.equal(counted[c.outcome], c.expected,
        `${c.session} counted exactly ${c.expected} ${c.outcome} call(s)`);
      assert.equal(counted.lastSource, c.outcome);
      assert.ok(Number.isFinite(counted.lastAtMs) && counted.lastAtMs > 0, 'every row is timestamped');
    }
    assert.equal(bySession.get('wp0-stale-session').pick, 0, 'a stale pick is never counted as a pick');

    const resolveLines = lines.filter((line) => line.includes('[lead-worker-picks] resolve'));
    assert.equal(resolveLines.length, 4, `four lines for four sessions, none for the repeat:\n${lines.join('')}`);
    assert.deepEqual(resolveLines.map((line) => line.split('source=')[1].trim()).sort(),
      ['last_lead_model', 'pick', 'stale_pick', 'subagent_pick_unset']);
    assert.equal(resolveLines[0], '[lead-worker-picks] resolve session=wp0-pick gen=3 source=pick\n',
      'the line names the session prefix and the generation');
    for (const line of resolveLines) {
      // A routing census, never a record of what ran.
      assert.ok(!line.includes('selected-model') && !line.includes('selected-route'),
        'no model and no alias reaches the line');
      assert.ok(!line.includes('wp0-pick-session'), 'eight characters of the session id, never the whole id');
    }

    // The readback hands out copies: a caller cannot mutate the counters.
    counts[0].pick = 999;
    assert.notEqual(picks.resolutionCounts().find((r) => r.ctmSessionId === counts[0].ctmSessionId).pick, 999);

    picks.setPicks([]);
    picks.forgetToken(token('f'));
  });

  // ── The lead-model fallback is for an EXPLICITLY CLEARED pick ─
  //
  // The fallback fired whenever the table had no entry, which is also what a LOST table looks like
  // (handoff, restart) -- so a sub-agent ran on the lead's own expensive model with nothing recorded.
  // A session CTM did not clear is now REFUSED, retryably, and counted.
  S.it('no entry and not cleared is subagent_pick_unavailable, counted, and maps to a 503', () => {
    const picks = require('../../../lib/model-proxy/lead-worker-picks');
    const entry = (ctmSessionId) => ({ kind: 'lead', delegateScope: true, ctmSessionId,
      processGeneration: 3, harness: 'claude-code' });
    const token = (c) => 'ctml_' + c.repeat(32);

    picks.setPicks([], { cleared: [] });
    picks.forgetToken(token('a'));
    picks.noteLeadModel(token('a'), 'vendor/remembered-model');
    picks.resetResolutionCounts();

    // A remembered lead model is NOT enough on its own -- this is the whole change.
    assert.deepEqual(picks.resolveWorkerAlias({ token: token('a'), tokenEntry: entry('wp3-lost-session'),
      tokenAlias: 'r1', model: 'memda-worker' }), { error: 'subagent_pick_unavailable' });

    const counts = picks.resolutionCounts();
    assert.equal(counts.length, 1, 'one row, for the refused session');
    assert.equal(counts[0].ctmSessionId, 'wp3-lost-session');
    assert.equal(counts[0].subagent_pick_unavailable, 1, 'the refusal is counted under its own key');
    assert.equal(counts[0].last_lead_model, 0, 'the fallback is never counted for an uncleared session');
    assert.equal(counts[0].lastSource, 'subagent_pick_unavailable');

    // The HTTP mapping the proxy applies to that error: retryable 503 with the same code, while the two
    // pre-existing refusals keep their 409s.
    assert.deepEqual(picks.workerSwapErrorStatus('subagent_pick_unavailable'),
      { status: 503, code: 'subagent_pick_unavailable' });
    assert.deepEqual(picks.workerSwapErrorStatus('stale_pick'), { status: 409, code: 'subagent_pick_stale' });
    assert.deepEqual(picks.workerSwapErrorStatus('subagent_pick_unset'),
      { status: 409, code: 'subagent_pick_unset' });

    // And the SAME session, once cleared, takes the fallback exactly as before.
    picks.setPicks([], { cleared: ['wp3-lost-session'] });
    assert.deepEqual(picks.resolveWorkerAlias({ token: token('a'), tokenEntry: entry('wp3-lost-session'),
      tokenAlias: 'r1', model: 'memda-worker' }),
    { swapped: true, alias: 'r1', model: 'vendor/remembered-model', source: 'last_lead_model' });
    // Cleared with no remembered model is still `unset`, never the unavailable refusal.
    picks.forgetToken(token('a'));
    assert.deepEqual(picks.resolveWorkerAlias({ token: token('a'), tokenEntry: entry('wp3-lost-session'),
      tokenAlias: 'r1', model: 'memda-worker' }), { error: 'subagent_pick_unset' });
    // A cleared session with an entry still resolves the PICK: a mark never overrides a live entry.
    picks.setPicks([{ ctmSessionId: 'wp3-lost-session', processGeneration: 3, harness: 'claude-code',
      revision: 1, alias: 'selected-route', model: 'selected-model', metadataRevision: 'a'.repeat(64) }],
    { cleared: ['wp3-lost-session'] });
    assert.equal(picks.resolveWorkerAlias({ token: token('a'), tokenEntry: entry('wp3-lost-session'),
      tokenAlias: 'r1', model: 'memda-worker' }).source, 'pick');

    // The readback names the cleared sessions without naming a model.
    assert.deepEqual(picks.adminReadback().cleared, ['wp3-lost-session']);
    picks.setPicks([]);
    picks.resetResolutionCounts();
  });

  S.it('a malformed cleared leaves BOTH the pick table and the cleared set unchanged', () => {
    const picks = require('../../../lib/model-proxy/lead-worker-picks');
    const row = { ctmSessionId: 'wp3-kept-session', processGeneration: 3, harness: 'claude-code',
      revision: 1, alias: 'selected-route', model: 'selected-model', metadataRevision: 'a'.repeat(64) };
    const stored = { processGeneration: 3, harness: 'claude-code', revision: 1, alias: 'selected-route',
      model: 'selected-model', effort: undefined, metadataRevision: 'a'.repeat(64) };
    picks.setPicks([row], { cleared: ['wp3-cleared-kept'] });

    for (const bad of ['nope', { 0: 'x' }, 7, null, [''], [null], [7], ['ok', '']]) {
      assert.throws(() => picks.setPicks([], { cleared: bad }), TypeError, JSON.stringify(bad));
    }
    // A cleared array over the bounded entry count is refused too (4097 ids).
    const tooMany = Array.from({ length: 4097 }, (_, i) => `wp3-${i}`);
    assert.throws(() => picks.setPicks([], { cleared: tooMany }), TypeError);

    assert.deepEqual(picks.exportCleared(), ['wp3-cleared-kept'], 'the cleared set survived every refusal');
    assert.deepEqual(picks.getPick('wp3-kept-session'), stored, 'and so did the pick table');

    // Absent/undefined is an empty set, not a refusal: a push with no marks clears them.
    picks.setPicks([row]);
    assert.deepEqual(picks.exportCleared(), []);
    // importPicks applies marks that arrived with no table, without clearing the table it already holds.
    assert.equal(picks.importPicks([], ['wp3-imported-clear']), 0);
    assert.deepEqual(picks.exportCleared(), ['wp3-imported-clear']);
    assert.deepEqual(picks.getPick('wp3-kept-session'), stored, 'an empty carry never clears the table');
    picks.setPicks([]);
  });
});

// ── Supervisor lead-token registry + restart replay ──────────
S.describe('oauth-proxy-supervisor lead tokens (real child spawn)', () => {
  // Keep the injected route fetcher in place for the WHOLE process: a replay
  // kicked off by an auto-restart is un-awaited, so restoring the real fetcher
  // at a per-test after() can race a still-pending replay into the live Memda
  // feed on 3457. The runner gives each test file its own process, so leaving
  // the stub installed cannot leak into any other file.
  const { pickPortNumber } = require('../../helpers/server-fixture');
  const { waitFor } = require('../../../../../tools/wait-for');
  const LEAD_ALIAS = 'wplead1';
  const leadBinding = { alias: LEAD_ALIAS, wireModelId: 'x', harness: 'claude-code', metadataRevision: 'a'.repeat(64) };
  const leadRegistration = { bindings: [leadBinding], processGeneration: 1 };

  function stubRoutesFetcher() {
    S.proxySupervisor._internals._setRouteFetcherForTest(async () => ([{
      id: LEAD_ALIAS,
      type: 'anthropic',
      base_url: 'http://127.0.0.1:1/v1', // reserved port: never a listener -> upstream fails, but auth passes
      upstream_apis: ['anthropic-messages'],
      headers: {},
      reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    }]));
  }

  function authStatus(port, token, alias) {
    return S.testFetch(`http://127.0.0.1:${port}/r/${alias}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'x', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    }).then((r) => r.status, () => 0);
  }

  S.it('replays the same lead token across an unexpected SIGKILL and DEFERS (never drops) a second restart inside the window', async (t) => {
    S.workerTokens.resetTokens();
    S.proxySupervisor._internals._leadTokens.clear();
    // The crash ladder is module state: this case realises two failures, and a case that runs after it
    // must not inherit a partly-climbed ladder (start() would defer where it expects an immediate start).
    S.proxySupervisor._internals._resetForTest();
    stubRoutesFetcher();
    const port = await pickPortNumber();
    const stderrLines = [];
    const realStderrWrite = process.stderr.write;
    t.after(() => {
      process.stderr.write = realStderrWrite;
      S.proxySupervisor._internals._leadTokens.clear();
      S.proxySupervisor._internals._pendingLeadRevokes.clear();
      S.workerTokens.resetTokens();
      try { S.proxySupervisor.stop(); } catch { /* expected: already stopped at teardown */ }
    });

    const started = S.proxySupervisor.start({ port });
    assert.equal(started.ok, true);
    await waitFor(() => S.proxySupervisor.isRunning() === true, { label: 'proxy running' });
    await waitFor(() => S.proxySupervisor.waitForHealth({ port }), { label: 'proxy healthy' });

    const reg = await S.proxySupervisor.registerLeadToken({ ctmSessionId: 's1', aliases: [LEAD_ALIAS], ...leadRegistration, port });
    assert.equal(reg.ok, true);
    assert.match(reg.token, /^ctml_[0-9a-f]{32}$/);
    const token = reg.token;
    assert.equal(S.proxySupervisor.leadTokenCount(), 1);

    // Poison once routes are pushed so the request reaches auth (never 401).
    await waitFor(async () => (await authStatus(port, token, LEAD_ALIAS)) !== 401, { label: 'token authorizes' });

    // Start capturing stderr just before the crashes.
    process.stderr.write = (chunk) => { stderrLines.push(String(chunk)); return true; };

    const firstPid = (await S.proxySupervisor.status({ port })).pid;
    assert.equal(typeof firstPid, 'number');
    process.kill(firstPid, 'SIGKILL');
    await waitFor(async () => {
      const s = await S.proxySupervisor.status({ port });
      return s.running === true && s.pid !== firstPid;
    }, { label: 'auto-restarted' });
    await waitFor(async () => (await authStatus(port, token, LEAD_ALIAS)) !== 401, { label: 'replayed token authorizes' });

    // Second kill inside the back-off window: the restart is DEFERRED, never dropped.
    // The old behaviour -- one `model-proxy-restart-suppressed` line and the proxy left dead forever --
    // is exactly the outage this replaces.
    const secondPid = (await S.proxySupervisor.status({ port })).pid;
    assert.equal(typeof secondPid, 'number');
    process.kill(secondPid, 'SIGKILL');
    await waitFor(() => stderrLines.join('').includes('model-proxy-restart-deferred'), { label: 'deferral logged' });
    const logged = stderrLines.join('');
    assert.doesNotMatch(logged, /model-proxy-restart-suppressed/, 'the drop-and-forget line is gone');
    assert.match(logged, /\[oauth-proxy-supervisor\] model-proxy-restart-deferred delayMs=\d+ failures=\d+\n/);
    // Nothing was restarted yet -- the port is free and the retry is armed on its own timer.
    assert.equal(S.proxySupervisor.isRunning(), false);
    const deferred = await S.proxySupervisor.status({ port });
    assert.equal(deferred.running, false);
    assert.equal(deferred.deferred_restart_armed, true);
    assert.ok(deferred.restart_failures >= 2, 'the ladder counts this death');
    // t.after() stops the supervisor, which is what disarms the timer for the cases that follow.
  });

  // The spawn test: a REAL child, its own log FILE (proxy-instance-record's
  // oauth-proxy.log, which is where the proxy's stdout/stderr go), and the supervisor's own stderr.
  S.it('the child log and the supervisor log both name the pid they write about', async (t) => {
    const fs = require('node:fs');
    const { getDataDir } = require('../../../lib/data-dir');
    const { proxyLogPath } = require('../../../lib/model-proxy/proxy-instance-record');
    S.workerTokens.resetTokens();
    S.proxySupervisor._internals._leadTokens.clear();
    stubRoutesFetcher();
    const port = await pickPortNumber();
    const logPath = proxyLogPath(getDataDir());
    const stderrLines = [];
    const realStderrWrite = process.stderr.write;
    t.after(() => {
      process.stderr.write = realStderrWrite;
      S.proxySupervisor._internals._leadTokens.clear();
      try { S.proxySupervisor.stop(); } catch { /* expected: already stopped at teardown */ }
      // The module globals this case moved (the crash ladder, the armed retry) must not follow it.
      S.proxySupervisor._internals._resetForTest();
    });

    process.stderr.write = (chunk) => { stderrLines.push(String(chunk)); return true; };
    const started = S.proxySupervisor.start({ port }); // may decide async ('adopting', pid null)
    assert.equal(started.ok, true);
    await waitFor(() => S.proxySupervisor.waitForHealth({ port }), { label: 'proxy healthy' });
    const pid = S.proxySupervisor._internals._child && S.proxySupervisor._internals._child.pid;
    assert.equal(typeof pid, 'number');

    // The supervisor names the pid it spawned, exactly once.
    assert.deepEqual(
      stderrLines.join('').split('\n').filter((line) => line.includes('spawned proxy pid=')),
      [`[oauth-proxy-supervisor] spawned proxy pid=${pid}`],
    );

    // The answer /_health gives IS ours -- the pid inside it is the pid this supervisor owns.
    const health = await S.testFetch(`http://127.0.0.1:${port}/_health`).then((r) => r.json());
    assert.equal(health.pid, pid);
    assert.equal((await S.proxySupervisor.status({ port })).last_foreign_health_pid, null);

    // The child's own lifecycle line, read from the log FILE the supervisor bound its
    // stdout/stderr to -- `<ISO-8601 UTC> pid=<child pid> ` right after the bracket tag.
    const readLog = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n') : []);
    const listening = readLog().find((line) => line.includes(`listening on http://127.0.0.1:${port}`));
    assert.ok(listening, 'the child logged its listener');
    assert.match(listening, new RegExp(`^\\[oauth-proxy\\] \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z pid=${pid} listening on http://127\\.0\\.0\\.1:${port}$`));

    // exit-reason row + child-exit row: the deliberate stop is what makes both happen.
    assert.equal(S.proxySupervisor.stop().ok, true);
    await waitFor(() => readLog().some((line) => line.includes('exit reason=SIGTERM')), { label: 'SIGTERM exit logged' });
    const exited = readLog().find((line) => line.includes('exit reason=SIGTERM'));
    assert.match(exited, new RegExp(`^\\[model-proxy\\] \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z pid=${pid} exit reason=SIGTERM open_streams=\\d+$`));
    await waitFor(() => stderrLines.join('').includes('proxy child exited'), { label: 'child exit reported' });
    assert.deepEqual(
      stderrLines.join('').split('\n').filter((line) => line.includes('proxy child exited')),
      [`[oauth-proxy-supervisor] proxy child exited pid=${pid} code=143 signal=null`],
    );
  });

  S.it('fails closed on a revoke whose DELETE cannot land and reaps it on the next register', async (t) => {
    S.workerTokens.resetTokens();
    S.proxySupervisor._internals._leadTokens.clear();
    S.proxySupervisor._internals._pendingLeadRevokes.clear();
    stubRoutesFetcher();
    const port = await pickPortNumber();
    const deadPort = await pickPortNumber(); // leased then closed: nothing listening
    t.after(() => {
      S.proxySupervisor._internals._leadTokens.clear();
      S.proxySupervisor._internals._pendingLeadRevokes.clear();
      S.workerTokens.resetTokens();
      try { S.proxySupervisor.stop(); } catch { /* expected: already stopped at teardown */ }
    });

    S.proxySupervisor.start({ port });
    await waitFor(() => S.proxySupervisor.waitForHealth({ port }), { label: 'proxy healthy' });
    const reg = await S.proxySupervisor.registerLeadToken({ ctmSessionId: 's1', aliases: [LEAD_ALIAS], ...leadRegistration, port });
    assert.equal(reg.ok, true);
    const token = reg.token;
    await waitFor(async () => (await authStatus(port, token, LEAD_ALIAS)) !== 401, { label: 'token authorizes' });

    // The DELETE is pointed at a port with no listener while the real child is
    // still up: the proxy keeps authorizing, so the revoke must NOT report ok.
    const revoked = await S.proxySupervisor.revokeLeadToken(token, { port: deadPort });
    assert.deepEqual(revoked, { ok: false, reason: 'revoke_pending', error: revoked.error });
    assert.equal(typeof revoked.error, 'string');
    assert.equal(S.proxySupervisor._internals._pendingLeadRevokes.size, 1);
    // The proxy is still up and still authorizes the token -- the whole reason
    // the revoke must not report success.
    assert.notEqual(await authStatus(port, token, LEAD_ALIAS), 401);

    // The next registerLeadToken flushes the pending revoke against the real child.
    const reg2 = await S.proxySupervisor.registerLeadToken({ ctmSessionId: 's1', aliases: [LEAD_ALIAS], ...leadRegistration, port });
    assert.equal(reg2.ok, true);
    assert.equal(S.proxySupervisor._internals._pendingLeadRevokes.size, 0);
    const denied = await authStatus(port, token, LEAD_ALIAS);
    assert.equal(denied, 401);
    const body = await S.testFetch(`http://127.0.0.1:${port}/r/${LEAD_ALIAS}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'x', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    }).then((r) => r.text());
    assert.match(body, /token revoked/);
  });

  S.it('reports ok and leaves nothing pending when revoking while the proxy is stopped', async (t) => {
    S.workerTokens.resetTokens();
    S.proxySupervisor._internals._leadTokens.clear();
    S.proxySupervisor._internals._pendingLeadRevokes.clear();
    t.after(() => {
      S.proxySupervisor._internals._leadTokens.clear();
      S.proxySupervisor._internals._pendingLeadRevokes.clear();
      S.workerTokens.resetTokens();
    });

    const port = await pickPortNumber();
    try { S.proxySupervisor.stop(); } catch { /* expected: nothing running */ }
    assert.equal(S.proxySupervisor.isRunning(), false);

    const result = await S.proxySupervisor.revokeLeadToken('ctml_' + 'd'.repeat(32), { port });
    assert.deepEqual(result, { ok: true, proxyReached: false });
    assert.equal(S.proxySupervisor._internals._pendingLeadRevokes.size, 0);
  });

  S.it('adoptLeadToken with the proxy down starts the child and the token joins the replay registry', async (t) => {
    S.workerTokens.resetTokens();
    S.proxySupervisor._internals._leadTokens.clear();
    S.proxySupervisor._internals._pendingLeadRevokes.clear();
    stubRoutesFetcher();
    const port = await pickPortNumber();
    t.after(() => {
      S.proxySupervisor._internals._leadTokens.clear();
      S.proxySupervisor._internals._pendingLeadRevokes.clear();
      S.workerTokens.resetTokens();
      try { S.proxySupervisor.stop(); } catch { /* expected: already stopped at teardown */ }
    });
    try { S.proxySupervisor.stop(); } catch { /* expected: nothing running */ }
    assert.equal(S.proxySupervisor.isRunning(), false);
    assert.equal(S.proxySupervisor.leadTokenCount(), 0);

    const token = 'ctml_' + 'e'.repeat(32);
    const adopted = await S.proxySupervisor.adoptLeadToken({ token, ctmSessionId: 's6c', aliases: [LEAD_ALIAS], ...leadRegistration, port });
    assert.deepEqual(adopted, { ok: true });
    assert.equal(S.proxySupervisor.leadTokenCount(), 1, 'the token joins the replay registry');
    await waitFor(() => S.proxySupervisor.waitForHealth({ port }), { label: 'proxy healthy' });
    // start() replays the registry, so the adopted token authorizes against the fresh child.
    await waitFor(async () => (await authStatus(port, token, LEAD_ALIAS)) !== 401, { label: 'adopted token authorizes' });
  });

  S.it('adoption refuses legacy token rows without exact tuple and generation fields', async () => {
    S.proxySupervisor._internals._leadTokens.clear();
    const before = S.proxySupervisor.leadTokenCount();
    const result = await S.proxySupervisor.adoptLeadToken({ token: 'ctml_' + 'f'.repeat(32), ctmSessionId: 'legacy', aliases: [LEAD_ALIAS] });
    assert.deepEqual(result, { ok: false, reason: 'missing_exact_binding' });
    assert.equal(S.proxySupervisor.leadTokenCount(), before);
    assert.equal(S.proxySupervisor.isRunning(), false);
  });

  S.it('supervisor rejects invalid native thread and incoherent routed bindings before registry or child mutation', async () => {
    S.proxySupervisor._internals._leadTokens.clear();
    S.proxySupervisor._internals._pendingLeadRevokes.clear();
    try { S.proxySupervisor.stop(); } catch { /* expected: nothing running */ }
    const port = await pickPortNumber();
    const native = { ctmSessionId: 'native-owner', aliases: ['anthropic-oauth'], bindings: [],
      processGeneration: 5, purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', providerThreadId: 'bad native thread' };
    assert.deepEqual(await S.proxySupervisor.adoptLeadToken({ token: `ctml_${'6'.repeat(32)}`, ...native, port }),
      { ok: false, reason: 'invalid_binding' });
    const claude = { alias: 'claude-route', wireModelId: 'claude-model', harness: 'claude-code', metadataRevision: 'a'.repeat(64) };
    const codex = { alias: 'codex-route', wireModelId: 'codex-model', harness: 'codex-cli', metadataRevision: 'b'.repeat(64) };
    const routed = { ctmSessionId: 'mixed-owner', aliases: [claude.alias], processGeneration: 8,
      purpose: 'routed-primary', delegateScope: true, harness: 'codex-cli', providerThreadId: null };
    assert.deepEqual(await S.proxySupervisor.adoptLeadToken({ token: `ctml_${'7'.repeat(32)}`,
      ...routed, aliases: [claude.alias, codex.alias], bindings: [claude, codex], port }),
    { ok: false, reason: 'invalid_binding' }, 'scoped mixed harness cannot create ambiguous proxy ownership');
    assert.deepEqual(await S.proxySupervisor.adoptLeadToken({ token: `ctml_${'8'.repeat(32)}`,
      ...routed, aliases: [claude.alias], bindings: [claude, claude], harness: 'claude-code', port }),
    { ok: false, reason: 'invalid_binding' }, 'duplicate tuples are refused before entering replay state');
    assert.equal(S.proxySupervisor.leadTokenCount(), 0);
    assert.equal(S.proxySupervisor.isRunning(), false, 'invalid registrations have no child/admin side effect');
  });

  S.it('adoptLeadToken refuses a token that is not ctml_<32 hex> and never touches the registry', async () => {
    S.proxySupervisor._internals._leadTokens.clear();
    const before = S.proxySupervisor.leadTokenCount();
    const result = await S.proxySupervisor.adoptLeadToken({ token: 'not-a-lead-token', ctmSessionId: 's6c', aliases: [LEAD_ALIAS] });
    assert.deepEqual(result, { ok: false, reason: 'invalid_token' });
    assert.equal(S.proxySupervisor.leadTokenCount(), before, 'a refused token never joins the registry');
  });
});

S.it('a lead token authorizes only its bound alias against a real proxy server', async (t) => {
  S.workerTokens.resetTokens();
  t.after(() => S.workerTokens.resetTokens());
  const adminSecret = 'route-auth-admin-secret';
  const server = await S.proxy.start({ port: 0, adminSecret });
  t.after(() => server.close());
  const port = server.address().port;
  await S.testFetch(`http://127.0.0.1:${port}/_admin/routes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret },
    body: JSON.stringify({ routes: [
      { id: 'r1', type: 'anthropic', base_url: 'http://127.0.0.1:1/v1', upstream_apis: ['anthropic-messages'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} } },
      { id: 'r2', type: 'anthropic', base_url: 'http://127.0.0.1:1/v1', upstream_apis: ['anthropic-messages'], headers: {}, reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} } },
    ] }),
  });
  const token = 'ctml_' + 'c'.repeat(32);
  const reg = await S.testFetch(`http://127.0.0.1:${port}/_admin/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret },
    body: JSON.stringify({ kind: 'lead', token, ctmSessionId: 's1', aliases: ['r1'], bindings: [{ alias: 'r1', wireModelId: 'x', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }], processGeneration: 1 }),
  });
  assert.equal(reg.status, 200);
  const send = (alias) => S.testFetch(`http://127.0.0.1:${port}/r/${alias}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: 'x', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const ok = await send('r1');
  assert.notEqual(ok.status, 401);
  const denied = await send('r2');
  assert.equal(denied.status, 401);
  assert.match(await denied.text(), /token alias/);
});

// ── One log line tells the stop + delta shape ──
S.describe('finish= / delta_keys= log suffix', () => {
  S.it('(unit): _logProxyRequest renders finish= and delta_keys= on both chat-translate faces', (t) => {
    const logMock = t.mock.method(console, 'log', () => {});
    const last = () => logMock.mock.calls[logMock.mock.callCount() - 1].arguments[0];
    try {
      S.proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'anthropic', stream: 1, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), stop: 'end_turn', usage: {},
        finish: 'length', deltaKeys: ['content', 'reasoning_content'],
      });
      const anthropic = last();
      assert.ok(anthropic.includes('finish=length'), anthropic);
      assert.ok(anthropic.includes('delta_keys=content,reasoning_content'), anthropic);

      S.proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'responses', stream: 1, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), stop: 'max_tokens', usage: {},
        finish: 'length', deltaKeys: ['reasoning_content'],
      });
      const responses = last();
      assert.ok(responses.includes('finish=length'), responses);
      assert.ok(responses.includes('delta_keys=reasoning_content'), responses);

      // No finish on the telemetry (e.g. a non-stream request) -> no suffix at all.
      S.proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'anthropic', stream: 0, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), stop: 'end_turn', usage: {},
      });
      assert.equal(last().includes('finish='), false, last());

      // A stream that carried no finish_reason logs '-' (never a bare 'finish=').
      S.proxy._logProxyRequest('glm', 'glm-5.3', {
        face: 'responses', stream: 1, status: 200, tools: 0, effort: '-',
        startedAt: Date.now(), stop: 'stream_interrupted', usage: {},
        finish: '', deltaKeys: [],
      });
      assert.ok(last().includes('finish=-'), last());
      assert.ok(last().endsWith('delta_keys=-'), last());
    } finally {
      logMock.mock.restore();
    }
  });
});


S.describe('legacy passthrough header filter (the one lane that bypasses upstream-http)', () => {
  S.it('drops the CTM-internal namespace, the caller credentials and the framing headers, and keeps the rest', () => {
    const out = S.proxy.legacyCallerEgressHeaders({
      host: '127.0.0.1:3459', authorization: 'Bearer caller', 'x-api-key': 'caller-key',
      connection: 'keep-alive', 'content-length': '7',
      'x-ctm-proxy-admin': 'leaked-admin-secret', 'x-ctm-worker-generation': '4', 'X-CTM-Session': 's',
      'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31',
    });
    assert.deepEqual(Object.keys(out).sort(), ['anthropic-beta', 'anthropic-version', 'content-type']);
    for (const name of Object.keys(out)) assert.equal(name.toLowerCase().startsWith('x-ctm-'), false);
    for (const dropped of ['host', 'authorization', 'x-api-key', 'connection', 'content-length', 'x-ctm-proxy-admin']) {
      assert.equal(dropped in out, false, `${dropped} must not be forwarded`);
    }
  });

  S.it('joins an array-valued header into one comma-separated value and skips undefined ones', () => {
    const out = S.proxy.legacyCallerEgressHeaders({ 'x-multi': ['a', 'b'], 'x-none': undefined });
    assert.equal(out['x-multi'], 'a, b');
    assert.equal('x-none' in out, false);
  });
});

// ── The worker-lifecycle awake-budget handoff ──
// The pure mapping behind the proxy's budget-refusal branch: a locally enforced stop is a protocol
// refusal (400 invalid_request_error + its own stable code), never an authentication failure
// (403), and never a pattern over an upstream message.
S.describe('budget refusal mapping', () => {
  // The real local terminal stop kinds of request-budget. The expected subset is written out, so a
  // new STOP_KIND that nothing here classifies fails this test instead of silently answering 403.
  const LOCAL_TERMINAL_STOPS = [
    'model_output_limit_exhausted',
    'provider_output_budget',
    'provider_request_budget',
    'route_contract_failed',
    'worker_absolute_deadline_exceeded',
    'worker_budget_storage_error',
    'worker_clock_unavailable',
    'worker_deadline_exceeded',
    'worker_finalization_exhausted',
    'worker_lead_stop',
    'worker_output_allowance_incompatible',
  ];

  S.it('exactly the local terminal stop kinds answer 400 invalid_request_error, each with its own stable code', () => {
    assert.deepEqual(S.STOP_KINDS.filter((kind) => kind !== 'worker_token_lost').sort(), LOCAL_TERMINAL_STOPS,
      'every newly added local stop must receive an explicit protocol mapping');
    const mapped = S.STOP_KINDS.filter((kind) => S.budgetRefusalResponse(kind).status === 400);
    assert.deepEqual([...mapped].sort(), LOCAL_TERMINAL_STOPS, 'the 400 subset is exactly the local terminal stops');
    for (const code of mapped) {
      const refusal = S.budgetRefusalResponse(code);
      assert.deepEqual(Object.keys(refusal).sort(), ['code', 'message', 'status', 'type'], code);
      assert.equal(refusal.type, 'invalid_request_error', code);
      assert.equal(refusal.code, code, 'the machine reason is the stop kind, unchanged');
      assert.equal(typeof refusal.message, 'string', code);
      assert.ok(refusal.message.length > 0 && refusal.message.length <= 160, `${code}: a concise human message`);
      // The installed CLI renders error.message and never error.code, so the visible line must
      // still name the machine reason (the lead's cli-error probe prints "API Error: 400 <message>").
      assert.ok(refusal.message.includes(code), `${code}: the machine reason is visible on the wire`);
      // No credential or authentication wording may reach the CLI, and no upstream text is echoed.
      assert.doesNotMatch(refusal.message, /authenticat|unauthoriz|api[-_ ]?key|bearer/i, code);
    }
  });

  S.it('binding, endpoint-authorization, recovered-identity and unknown refusals keep today\'s exact 403', () => {
    for (const code of ['worker_token_binding_mismatch', 'worker_request_endpoint_denied', 'worker_token_lost',
      'budget_stopped', 'worker_not_a_real_stop_kind', 'a_code_this_build_does_not_know']) {
      assert.deepEqual(S.budgetRefusalResponse(code), { status: 403, type: code, code, message: code }, code);
    }
  });

  S.it('only an EXACT known code is promoted -- upstream text, near-misses and non-strings never become a 400', () => {
    // A message that merely mentions a stop kind is upstream text, not local evidence.
    for (const text of [
      'upstream said: provider_request_budget',
      'provider_request_budget (upstream 500)',
      'unexpected status 403 Forbidden: worker_deadline_exceeded',
      'Provider_Request_Budget',
      ' provider_request_budget',
      'provider_request_budget ',
      'worker_clock_unavailable: retry',
    ]) {
      assert.equal(S.budgetRefusalResponse(text).status, 403, text);
    }
    // A non-string is refused, and its value is never coerced into the response body.
    for (const value of [undefined, null, 0, 42, {}, { code: 'provider_request_budget' }, ['provider_request_budget'], Symbol('provider_request_budget')]) {
      assert.deepEqual(S.budgetRefusalResponse(value), { status: 403, type: '', code: '', message: '' });
    }
  });
});