'use strict';
const S = require('../state');
const createQueue = require('../parts/01-create-queue');
const assert = require('node:assert/strict');
const vm = require('node:vm');
// The ONE shared declaration of the Queue Builder draft-recovery globals a slicing harness needs.
const { createQpDraftRecoveryGlobals } = require('../../helpers/qp-draft-recovery-stubs');



S.test('state-sync capitulation only emits success telemetry after a successful resize', () => {
  const sends = [];
  let resizeSucceeded = false;
  const context = {
    Date,
    _frameGateV2Enabled: () => true,
    _runFrameGateMutation: (_session, _scope, mutation) => {
      mutation();
      return resizeSucceeded;
    },
    // The capitulation now adopts the mirror grid through
    // the shared all-or-nothing primitive, which applies the grid and returns the READ-BACK verdict --
    // never an unconditional true. Stubbed the same way here: this frame (120x40) is wider than the
    // session (80x24), so the real chokepoint accepts it and the two agree.
    _adoptTerminalGrid: (s, cols, rows) => {
      const c = Math.floor(Number(cols) || 0);
      const r = Math.floor(Number(rows) || 0);
      if (c < 1 || r < 1) return false;
      s.term.resize(c, r);
      return Number(s.term.cols) === c && Number(s.term.rows) === r;
    },
    _stateSyncShouldApplyColdMismatchedKeyframe: () => false,
    _markTerminalDimsMeasured() {},
    _maybeRecordStateSyncDimsSkipDiagnostic() {},
    _scheduleMirrorGridConvergeFit() {},
    _sendTerminalResizeIfChanged() {},
    send: (message) => sends.push(message),
    window: {
      StateSyncClient: {
        reassertDimsDecision: () => 'reassert',
        dimsReassertV2Decision: () => ({
          action: 'capitulate',
          diagnostic: 'state-sync-dims-capitulated',
          streak: 9,
        }),
      },
    },
  };
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.index, '_maybeReassertStateSyncDims')}
     this.reassert = _maybeReassertStateSyncDims;`,
    context,
  );
  const session = {
    _stateSyncDimsSkipStreak: 9,
    term: {
      cols: 80,
      rows: 24,
      // The chokepoint (public/index.html ~10687-10711) for an agent TUI: a NARROWER cols is refused
      // (the client keeps its own width) while rows always pass through. A no-op stub here would make
      // every adoption read back as "the grid never moved", which is the refusal case, not this.
      resize(c, r) {
        this.cols = Number(c) < Number(this.cols) ? this.cols : Number(c);
        this.rows = Number(r);
        return true;
      },
    },
  };
  const frame = { id: 'session-state-sync', cols: 120, rows: 40 };

  assert.equal(context.reassert(session, frame), false);
  assert.equal(session._stateSyncDimsSkipStreak, 0);
  assert.equal(sends.length, 0, 'a failed resize must not claim capitulation success');

  resizeSucceeded = true;
  session._stateSyncDimsSkipStreak = 9;
  assert.equal(context.reassert(session, frame), false);
  assert.equal(session._lastResizeSentCols, 120,
    'capitulation adopts the mirror width as the resize baseline');
  assert.equal(session._lastResizeSentRows, 40,
    'capitulation adopts the mirror height as the resize baseline');
  // The baseline is seeded from the grid xterm HOLDS after the adoption, so the
  // resize must really have landed. A no-op chokepoint stub would leave 80x24 here and make the two
  // assertions above describe a grid this client never held.
  assert.deepEqual({ cols: session.term.cols, rows: session.term.rows }, { cols: 120, rows: 40 },
    'the capitulation grid is the one the pane actually holds');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].event, 'state-sync-dims-capitulated');
  assert.equal(sends[0].id, 'session-state-sync');
});

S.test('hosted readiness sweep isolates render failures and continues every status fetch', async () => {
  const labels = [];
  const reports = [];
  let renders = 0;
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'client-error-readiness-owner', ownerGeneration: 19, isLoopback: false,
  };
  const fixture = createQueue.createReadinessLeaseFixture(() => auth, 'client-error-readiness-instance');
  const values = new Map();
  const access = fixture.runtime.createAccessFacade();
  const actions = createRootReadinessActions({
    getAccess: () => access,
    getToken: () => 'token',
    fetch: async (url) => {
      const pathname = new URL(url, fixture.location.origin).pathname;
      const labelsByPath = {
        '/api/instance/hosted-readiness': 'instance-hosted-readiness',
        '/api/memda/prompt-purge/legacy-migration': 'legacy-prompt-purge-migration',
        '/api/instance/workspace-bindings': 'instance-workspace-bindings',
        '/api/instance/local-edge/status': 'instance-local-edge-status',
        '/api/instance/security-status': 'instance-security-status',
      };
      const label = labelsByPath[pathname];
      labels.push(label);
      if (label === 'legacy-prompt-purge-migration') throw new Error('legacy status failed');
      return new Response(JSON.stringify({ label }), { status: 200 });
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: () => false,
    toast() {},
    safeRender(name, render) {
      try { return render(); } catch (error) {
        reports.push([`render:${name}`, error]);
        return undefined;
      }
    },
    report: (...args) => reports.push(args),
    reportTail: (scope) => (error) => reports.push([scope, error]),
    renderMenu() {
      renders += 1;
      if (renders === 1) throw new Error('badge render failed');
    },
    get: (name) => values.get(name),
    publish: (name, value) => values.set(name, value),
    clear: (name, expected) => {
      if (values.get(name) !== expected) return false;
      values.set(name, null);
      return true;
    },
    AbortController,
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    assert.equal(await actions.loadHostedReadinessStatus(), true);
    assert.deepEqual(labels, [
      'instance-hosted-readiness',
      'legacy-prompt-purge-migration',
      'instance-workspace-bindings',
      'instance-local-edge-status',
      'instance-security-status',
    ]);
    assert.ok(reports.some(([scope]) => scope === 'render:instance-profile-menu'));
    assert.ok(reports.some(([scope]) => scope === 'fetch:legacy-prompt-purge-migration'));
    assert.equal(values.get('securityStatus').label, 'instance-security-status');
  } finally {
    fixture.runtime.invalidate();
  }
});

S.test('legacy purge abandons a held preflight after the genuine private lease changes', async () => {
  const { webcrypto } = require('node:crypto');
  const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
  const { createRootPrivateStateRuntime } = require('../../../public/js/root-private-state-runtime');
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  const backing = new Map();
  const location = { origin: 'https://root-readiness.test' };
  const window = {
    crypto: webcrypto,
    location,
    localStorage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: (key) => backing.delete(key),
    },
  };
  let auth = {
    authenticated: true,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-owner-a',
    ownerGeneration: 1,
    isLoopback: false,
  };
  const identityResponse = () => {
    const identity = { instanceId: 'root-readiness-instance' };
    return new Response(JSON.stringify({ ok: true, auth, manifest: { ok: true, instanceId: identity.instanceId, identity } }), { status: 200 });
  };
  const scope = createPrivateStateScope({
    fetch: async (url) => {
      const pathname = new URL(url, location.origin).pathname;
      if (pathname === '/api/auth/identity') return identityResponse();
      throw new Error(`unexpected private-scope request: ${pathname}`);
    },
    location,
    crypto: webcrypto,
    storage: window.localStorage,
  });
  const runtime = createRootPrivateStateRuntime({
    window,
    desktopAccess: { getRawFetch: () => async (url) => scopeFetch(url) },
    scopeApi: { createPrivateStateScope: () => scope },
  });
  async function scopeFetch(url) {
    const pathname = new URL(url, location.origin).pathname;
    if (pathname === '/api/auth/identity') return identityResponse();
    throw new Error(`unexpected private-scope request: ${pathname}`);
  }

  let releasePreflightBody;
  let preflightBodyStarted;
  const bodyGate = new Promise((resolve) => { releasePreflightBody = resolve; });
  const bodyStarted = new Promise((resolve) => { preflightBodyStarted = resolve; });
  const effects = {
    oldBodyConsumed: 0,
    confirmations: 0,
    executes: 0,
    toasts: 0,
    renders: 0,
    stateChanges: 0,
  };
  const cache = new Map();
  const privateFetch = async (url, options) => {
    if (url.startsWith('/api/memda/prompt-purge/legacy-migration-intents?')) {
      const response = new Response(JSON.stringify({
        intent: 'intent-from-owner-a',
        impact: { families: 1, turns: 2, attempts: 3, deletionEvents: 4 },
      }), { status: 200 });
      const readJson = response.json.bind(response);
      response.json = async () => {
        preflightBodyStarted();
        await bodyGate;
        effects.oldBodyConsumed += 1;
        return readJson();
      };
      return response;
    }
    if (url.startsWith('/api/memda/prompt-purge/legacy-migration?')) {
      effects.executes += 1;
      assert.equal(options.headers['X-CTM-Legacy-Purge-Intent'], 'intent-from-owner-a');
      return new Response(JSON.stringify({ complete: true }), { status: 200 });
    }
    throw new Error(`unexpected legacy-purge request: ${url}`);
  };
  const state = { token: 'token-owner-a' };
  try {
    assert.ok(await runtime.prepare(), 'the guarded operation starts under a real prepared private lease');
    const access = runtime.createAccessFacade();
    const actions = createRootReadinessActions({
      getAccess: () => access,
      getToken: () => state.token,
      fetch: privateFetch,
      fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
      confirm: () => { effects.confirmations += 1; return true; },
      toast: () => { effects.toasts += 1; },
      safeRender: (_name, callback) => callback(),
      report() {},
      reportTail: () => () => {},
      renderMenu: () => { effects.renders += 1; },
      get: (name) => cache.get(name),
      publish: (name, value) => { effects.stateChanges += 1; cache.set(name, value); },
      clear: (name, expected) => {
        if (cache.get(name) !== expected) return false;
        cache.set(name, null);
        effects.stateChanges += 1;
        return true;
      },
      AbortController,
    });

    const operation = actions.migrateLegacyPromptHistory();
    await bodyStarted;
    runtime.invalidate();
    auth = {
      ...auth,
      ownerSessionId: 'root-readiness-owner-b',
      ownerGeneration: 2,
    };
    state.token = 'token-owner-b';
    assert.ok(await runtime.prepare(), 'the replacement owner gets a new genuine private lease');
    releasePreflightBody();
    await operation;

    assert.deepEqual(effects, {
      oldBodyConsumed: 1,
      confirmations: 0,
      executes: 0,
      toasts: 0,
      renders: 0,
      stateChanges: 0,
    },
      'the held body may finish reading, but its retired owner A continuation must not prompt, execute, toast, render, or publish state');
  } finally {
    releasePreflightBody?.();
    runtime.invalidate();
  }
});

S.test('hosted readiness drops its held response after the genuine private lease changes', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  let auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-status-a', ownerGeneration: 10, isLoopback: false,
  };
  const fixture = createQueue.createReadinessLeaseFixture(() => auth, 'root-readiness-status-instance');
  const state = { token: 'status-token-a' };
  const effects = { bodyConsumed: 0, confirmations: 0, executes: 0, toasts: 0, renders: 0, publications: 0 };
  const values = new Map();
  let releaseBody;
  let bodyStarted;
  const bodyGate = new Promise((resolve) => { releaseBody = resolve; });
  const started = new Promise((resolve) => { bodyStarted = resolve; });
  const requests = [];
  const access = fixture.runtime.createAccessFacade();
  const actions = createRootReadinessActions({
    getAccess: () => access,
    getToken: () => state.token,
    fetch: async (url) => {
      requests.push(url);
      const response = new Response(JSON.stringify({ label: 'owner-a-readiness' }), { status: 200 });
      const readJson = response.json.bind(response);
      response.json = async () => {
        bodyStarted();
        await bodyGate;
        effects.bodyConsumed += 1;
        return readJson();
      };
      return response;
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: () => { effects.confirmations += 1; return true; },
    toast: () => { effects.toasts += 1; },
    safeRender: (_name, render) => render(),
    report() {},
    reportTail: () => () => {},
    renderMenu: () => { effects.renders += 1; },
    get: (name) => values.get(name),
    publish: (name, value) => { values.set(name, value); effects.publications += 1; },
    clear: (name, expected) => {
      if (values.get(name) !== expected) return false;
      values.set(name, null);
      return true;
    },
    AbortController: null,
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    const operation = actions.loadHostedReadinessStatus();
    await started;
    fixture.runtime.invalidate();
    auth = { ...auth, ownerSessionId: 'root-readiness-status-b', ownerGeneration: 11 };
    state.token = 'status-token-b';
    assert.ok(await fixture.runtime.prepare());
    releaseBody();
    assert.equal(await operation, false);
    assert.deepEqual(requests, [
      '/api/instance/hosted-readiness?token=status-token-a',
    ]);
    assert.deepEqual(effects, {
      bodyConsumed: 1, confirmations: 0, executes: 0, toasts: 0, renders: 0, publications: 0,
    });
  } finally {
    releaseBody?.();
    fixture.runtime.invalidate();
  }
});

S.test('newer same-lease readiness chain wins when the older response settles last', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-order-owner', ownerGeneration: 12, isLoopback: false,
  };
  const fixture = createQueue.createReadinessLeaseFixture(() => auth, 'root-readiness-order-instance');
  const values = new Map();
  let markFirstBodyStarted;
  const firstBodyStarted = new Promise((resolve) => { markFirstBodyStarted = resolve; });
  let releaseFirstBody;
  const firstBodyGate = new Promise((resolve) => { releaseFirstBody = resolve; });
  let hostedRequests = 0;
  const access = fixture.runtime.createAccessFacade();
  const actions = createRootReadinessActions({
    getAccess: () => access,
    getToken: () => 'order-token',
    fetch: async (url) => {
      const pathname = new URL(url, fixture.location.origin).pathname;
      if (pathname === '/api/instance/hosted-readiness') {
        hostedRequests += 1;
        const label = hostedRequests === 1 ? 'older' : 'newer';
        const response = new Response(JSON.stringify({ label }), { status: 200 });
        if (hostedRequests === 1) {
          const readJson = response.json.bind(response);
          response.json = async () => {
            markFirstBodyStarted();
            await firstBodyGate;
            return readJson();
          };
        }
        return response;
      }
      const label = pathname === '/api/memda/prompt-purge/legacy-migration'
        ? 'legacy'
        : pathname.split('/').at(-1);
      return new Response(JSON.stringify({ label }), { status: 200 });
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: () => false,
    toast() {},
    safeRender: (_name, render) => render(),
    report() {},
    reportTail: () => () => {},
    renderMenu() {},
    get: (name) => values.get(name),
    publish: (name, value) => values.set(name, value),
    clear: (name, expected) => {
      if (values.get(name) !== expected) return false;
      values.set(name, null);
      return true;
    },
    AbortController,
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    const older = actions.loadHostedReadinessStatus();
    await firstBodyStarted;
    const newer = actions.loadHostedReadinessStatus();
    assert.equal(await newer, true);
    releaseFirstBody();
    assert.equal(await older, false);
    assert.equal(values.get('hostedReadiness').label, 'newer');
    assert.equal(values.get('workspaceBindings').label, 'workspace-bindings');
    assert.equal(values.get('localEdgeStatus').label, 'status');
    assert.equal(values.get('securityStatus').label, 'security-status');
  } finally {
    releaseFirstBody?.();
    fixture.runtime.invalidate();
  }
});

S.test('legacy purge preserves current confirmation, cancellation, intent, and fixture success', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-confirm-owner', ownerGeneration: 13, isLoopback: false,
  };
  const fixture = createQueue.createReadinessLeaseFixture(() => auth, 'root-readiness-confirm-instance');
  const values = new Map();
  const requests = [];
  const confirms = [];
  const toasts = [];
  let answer = false;
  const access = fixture.runtime.createAccessFacade();
  const actions = createRootReadinessActions({
    getAccess: () => access,
    getToken: () => 'fixture-token',
    fetch: async (url, options) => {
      requests.push({ url, options });
      const pathname = new URL(url, fixture.location.origin).pathname;
      if (pathname === '/api/memda/prompt-purge/legacy-migration-intents') {
        return new Response(JSON.stringify({
          intent: 'fixture-intent', impact: { families: 2, turns: 3, attempts: 5, deletionEvents: 7 },
        }), { status: 200 });
      }
      if (pathname === '/api/memda/prompt-purge/legacy-migration' && options.method === 'POST') {
        return new Response(JSON.stringify({ complete: true }), { status: 200 });
      }
      if (pathname === '/api/memda/prompt-purge/legacy-migration') {
        return new Response(JSON.stringify({ impact: { families: 0, ambiguousItems: 0 } }), { status: 200 });
      }
      throw new Error(`unexpected fixture-only readiness request: ${url}`);
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: (message) => { confirms.push(message); return answer; },
    toast: (...args) => { toasts.push(args); },
    safeRender: (_name, render) => render(),
    report() {},
    reportTail: () => () => {},
    renderMenu() {},
    get: (name) => values.get(name),
    publish: (name, value) => values.set(name, value),
    clear: (name, expected) => {
      if (values.get(name) !== expected) return false;
      values.set(name, null);
      return true;
    },
    AbortController,
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    assert.equal(await actions.migrateLegacyPromptHistory(), false, 'a declined confirmation cancels without executing');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/memda/prompt-purge/legacy-migration-intents?token=fixture-token');
    assert.equal(requests[0].options.method, 'POST');
    assert.deepEqual(requests[0].options.headers, { Accept: 'application/json' });
    assert.match(confirms[0], /2 prompt family\(s\), 3 turn\(s\), 5 response attempt\(s\), and 7 historical deletion event\(s\)/);

    answer = true;
    assert.equal(await actions.migrateLegacyPromptHistory(), true,
      'the fixture reports only the client continuation; it never performs a real purge');
    const execute = requests.find(({ url, options }) => (
      url === '/api/memda/prompt-purge/legacy-migration?token=fixture-token' && options.method === 'POST'
    ));
    assert.ok(execute);
    assert.deepEqual(execute.options.headers, {
      Accept: 'application/json',
      'X-CTM-Legacy-Purge-Intent': 'fixture-intent',
    });
    assert.equal(requests.at(-1).url, '/api/memda/prompt-purge/legacy-migration?token=fixture-token');
    assert.equal(requests.at(-1).options.method, undefined, 'the completion refresh remains a no-store GET');
    assert.deepEqual(toasts.map(([, options]) => options.type), ['success']);
    assert.equal(values.get('legacyMigration').impact.families, 0);
  } finally {
    fixture.runtime.invalidate();
  }
});

S.test('legacy purge re-verifies native identity after synchronous confirmation', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  let auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-confirm-switch-a', ownerGeneration: 14, isLoopback: false,
  };
  const fixture = createQueue.createReadinessLeaseFixture(() => auth, 'root-readiness-confirm-switch-instance');
  const requests = [];
  const toasts = [];
  const access = fixture.runtime.createAccessFacade();
  const actions = createRootReadinessActions({
    getAccess: () => access,
    getToken: () => 'confirm-switch-token',
    fetch: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({
        intent: 'owner-a-intent', impact: { families: 1, turns: 0, attempts: 0, deletionEvents: 0 },
      }), { status: 200 });
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: () => {
      auth = { ...auth, ownerSessionId: 'root-readiness-confirm-switch-b', ownerGeneration: 15 };
      return true;
    },
    toast: (...args) => { toasts.push(args); },
    safeRender: (_name, render) => render(),
    report() {},
    reportTail: () => () => {},
    renderMenu() {},
    get: () => null,
    publish() {},
    clear: () => false,
    AbortController,
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    assert.equal(await actions.migrateLegacyPromptHistory(), false);
    assert.equal(requests.length, 1, 'the changed identity prevents the irreversible execute request');
    assert.match(requests[0].url, /^\/api\/memda\/prompt-purge\/legacy-migration-intents\?/);
    assert.deepEqual(toasts, [], 'the retired operation does not report a stale completion or error');
  } finally {
    fixture.runtime.invalidate();
  }
});

S.test('readiness fails closed when the current facade cannot register lease retirement', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-no-disposer', ownerGeneration: 16, isLoopback: false,
  };
  const fixture = createQueue.createReadinessLeaseFixture(() => auth, 'root-readiness-no-disposer-instance');
  const genuine = fixture.runtime.createAccessFacade();
  const access = {
    capture: () => genuine.capture(),
    isCurrent: (lease) => genuine.isCurrent(lease),
    verifyCurrent: (lease) => genuine.verifyCurrent(lease),
    registerDisposer: () => undefined,
  };
  let requests = 0;
  const actions = createRootReadinessActions({
    getAccess: () => access,
    getToken: () => 'no-disposer-token',
    fetch: async () => {
      requests += 1;
      return new Response(JSON.stringify({ impact: {} }), { status: 200 });
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: () => false,
    toast() {},
    safeRender: (_name, render) => render(),
    report() {},
    reportTail: () => () => {},
    renderMenu() {},
    get() { return null; },
    publish() {},
    clear() { return false; },
    AbortController,
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    assert.equal(await actions.loadLegacyPromptPurgeMigrationStatus(), false);
    assert.equal(requests, 0, 'a lease without a confirmed retirement disposer cannot start private work');
  } finally {
    fixture.runtime.invalidate();
  }
});

S.test('retiring owner A cannot clear owner B state when both publish the same object', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  const authA = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'root-readiness-alias-a', ownerGeneration: 17, isLoopback: false,
  };
  const authB = { ...authA, ownerSessionId: 'root-readiness-alias-b', ownerGeneration: 18 };
  const fixtureA = createQueue.createReadinessLeaseFixture(() => authA, 'root-readiness-alias-instance');
  const fixtureB = createQueue.createReadinessLeaseFixture(() => authB, 'root-readiness-alias-instance');
  const sharedData = { impact: { families: 2 } };
  const cache = new Map();
  const calls = [];
  const values = [];
  let activeAccess;
  let activeToken = 'alias-token-a';
  let renders = 0;
  const actions = createRootReadinessActions({
    getAccess: () => activeAccess,
    getToken: () => activeToken,
    fetch: async (url) => {
      calls.push(url);
      const response = new Response(JSON.stringify(sharedData), { status: 200 });
      response.json = async () => sharedData;
      return response;
    },
    fetchJsonChecked: async () => { throw new Error('unexpected checked fetch'); },
    confirm: () => false,
    toast() {},
    safeRender: (_name, render) => render(),
    report() {},
    reportTail: () => () => {},
    renderMenu: () => { renders += 1; },
    get: (name) => cache.get(name),
    publish: (name, value) => { cache.set(name, value); values.push(value); },
    clear: (name, expected) => {
      if (cache.get(name) !== expected) return false;
      cache.set(name, null);
      return true;
    },
    AbortController,
  });

  try {
    assert.ok(await fixtureA.runtime.prepare());
    assert.ok(await fixtureB.runtime.prepare());
    activeAccess = fixtureA.runtime.createAccessFacade();
    assert.equal(await actions.loadLegacyPromptPurgeMigrationStatus(), true);
    activeAccess = fixtureB.runtime.createAccessFacade();
    activeToken = 'alias-token-b';
    assert.equal(await actions.loadLegacyPromptPurgeMigrationStatus(), true);
    const renderCountBeforeRetiringA = renders;
    assert.equal(cache.get('legacyMigration'), sharedData);

    fixtureA.runtime.invalidate();

    assert.equal(cache.get('legacyMigration'), sharedData,
      'owner A cleanup must not erase a value published by the current owner B');
    assert.equal(renders, renderCountBeforeRetiringA,
      'owner A cleanup must not render after owner B has taken over the shared slot');
    assert.equal(calls.length, 2);
  } finally {
    fixtureA.runtime.invalidate();
    fixtureB.runtime.invalidate();
  }
});

S.test('desktop and awaited mobile queue draft failures report exactly once', async t => {
  const desktopReports = [];
  const desktopOwners = createQueue.createQueueOwnerFixture();
  desktopOwners.sessions.set('session-desktop', { id: 'session-desktop' });
  await desktopOwners.prepare();
  t.after(() => desktopOwners.runtime.invalidate());
  const desktopContext = {
    // The recovery globals the sliced `saveQpDraft` now reaches for (one shared helper).
    ...createQpDraftRecoveryGlobals(),
    qpCurrentSession: 'session-desktop',
    qpItems: [],
    qpMode: 'manual',
    qpDraftSavePendingCounts: new Map(),
    qpDraftSaveChains: new Map(),
    qpDeferredDraftReloads: new Map(),
    qpDraftLastSavedSignatures: new Map(),
    qpEditingIdx: -1,
    qpDraftLoading: false,
    qpDraftLoadSeq: 1,
    qpDraftCanSave: () => true,
    qpPutQueueDraft: async () => { throw new Error('save unavailable'); },
    qpDraftFailureDetail() {},
    qpDraftStateFor: () => ({ lastGoodItems: null, lastGoodMode: 'manual', lastGoodAt: 0 }),
    qpCloneDraftItems: items => items,
    clearDegradedIndicator() {},
    qpEnsureItemsMetadata: (items) => items,
    qpSerializeQueueItemsForDraft: (items) => items,
    loadQpDraftForSession() {},
    state: { token: 'token', sessions: desktopOwners.sessions },
    fetch: async () => ({ ok: false, status: 500 }),
    console: { warn() {} },
    window: { ClientErrors: { report: (...args) => desktopReports.push(args) } },
    Date,
    JSON,
    Map,
    Math,
    Promise,
    Set,
    encodeURIComponent,
  };
  createQueue.installQueueLifetime(desktopContext, desktopOwners);
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.index, 'qpDraftSavePending')}
     ${createQueue.sliceFunction(S.index, 'saveQpDraft')}
     this.save = saveQpDraft;`,
    desktopContext,
  );
  await desktopContext.save();
  assert.equal(desktopReports.length, 1);
  assert.equal(desktopReports[0][0], 'queue-draft-save');
  assert.equal(desktopContext.qpDraftSavePendingCounts.size, 0);

  const mobileReports = [];
  const { webcrypto } = require('node:crypto');
  const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../../../public/m/private-state-runtime');
  const { createPrivateQueueActions } = require('../../../public/m/private-queue-actions');
  const origin = 'https://client-error-queue.test';
  const auth = { authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'client-error-queue-owner', ownerGeneration: 4, isLoopback: false };
  const backing = new Map();
  const storage = { getItem: (key) => backing.get(key) ?? null, setItem: (key, value) => backing.set(key, String(value)), removeItem: (key) => backing.delete(key) };
  const rawFetch = async (url) => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth,
      manifest: { ok: true, instanceId: 'client-error-queue-instance', identity: { instanceId: 'client-error-queue-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth }) };
  const runtime = createMobilePrivateStateRuntime({
    window: { location: { origin }, crypto: webcrypto, localStorage: storage },
    principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope,
  });
  const lease = await runtime.prepare();
  assert.ok(lease, 'queue actions require a genuinely prepared private scope');
  const pane = { open: true, sessionId: 'session-mobile', saving: false, items: [{ id: 'q1', text: 'keep this prompt private', status: 'pending' }] };
  const state = { queueBuilder: pane };
  const failure = new Error('mobile save failed');
  const actions = createPrivateQueueActions({
    getState: () => state,
    captureLease: () => lease,
    isLeaseCurrent: (candidate) => runtime.isCurrent(candidate),
    api: async () => { throw failure; },
    makeDraftPayload: (capturedPane) => ({ mode: 'manual', items: capturedPane.items }),
    setBusy: (captured, kind, busy) => { if (captured.pane === pane && kind === 'saving') pane.saving = busy; },
    setStatus(captured, text) { if (captured.pane === pane) pane.status = text; },
    errorMessage: () => 'failed',
    reportError: (...args) => mobileReports.push(args),
  });
  try {
    await assert.rejects(actions.saveDraft({ silent: false, requiresStepUp: false }), (err) => err === failure);
    assert.equal(mobileReports.length, 1);
    assert.equal(mobileReports[0][0], 'mobile:queue-draft-save');
    assert.equal(mobileReports[0][2].sessionId, 'session-mobile');
    assert.equal(pane.saving, false, 'the exact current queue pane releases its saving state after failure');
  } finally {
    runtime.invalidate();
  }
});

S.test('terminal mutation failures report, rethrow, and always restore mutation depth', () => {
  const reports = [];
  const context = {
    Date,
    Math,
    Number,
    Object,
    String,
    Array,
    ClientErrors: { report: (...args) => reports.push(args) },
    window: {},
  };
  context.window.ClientErrors = context.ClientErrors;
  vm.runInNewContext(`${createQueue.sliceClass(S.index, 'TerminalRenderController')}; this.Controller = TerminalRenderController;`, context);
  const controller = new context.Controller({}, 'session-terminal');
  const failure = new Error('atlas failed');

  assert.throws(
    () => controller.withTerminalMutation('term.clearTextureAtlas', () => { throw failure; }),
    (error) => error === failure,
  );
  assert.equal(controller.mutationDepth, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0], 'terminal-mutation:term.clearTextureAtlas');
  assert.equal(reports[0][2].sessionId, 'session-terminal');

  assert.throws(
    () => controller.withTerminalMutation('frame-gate:resize', () => { throw failure; }),
    (error) => error === failure,
  );
  assert.equal(controller.mutationDepth, 0);
  assert.equal(reports[1][0], 'frame-gate');
});

S.test('setup poll timeout text includes the last reported poll error', () => {
  const reports = [];
  const context = {
    window: { ClientErrors: { report: (...args) => reports.push(args) } },
  };
  vm.runInNewContext(
    `${createQueue.sliceFunction(S.setup, '_reportSetupPollError')}
     ${createQueue.sliceFunction(S.setup, '_setupPollTimeoutText')}
     ${createQueue.sliceFunction(S.setup, '_setupPollTimedOut')}
     this.report = _reportSetupPollError;
     this.timeoutText = _setupPollTimeoutText;
     this.timedOut = _setupPollTimedOut;`,
    context,
  );

  const lastError = context.report('google-add', new Error('proxy offline'));
  assert.equal(lastError, 'proxy offline');
  assert.match(context.timeoutText('Timed out - try again', lastError), /proxy offline/);
  assert.equal(context.timedOut(150, 150), false);
  assert.equal(context.timedOut(151, 150), true);
  assert.equal(reports[0][0], 'setup-poll:google-add');
});

S.test('client HANDLE and helper wiring remains explicit in browser-only sources', () => {
  const rootReadinessActions = require('../../../public/js/root-readiness-actions');
  const rootQueueBuilderLifetime = require('../../../public/js/root-queue-builder-lifetime');
  assert.equal(typeof rootReadinessActions.create, 'function');
  assert.equal(typeof rootQueueBuilderLifetime.createRootQueueBuilderLifetime, 'function');
  // applyStateSyncFrame's inline deps
  // object is replaced by _stateSyncFrameDeps (public/index.html), which StateSyncClient.
  // handleFrame is called with; same reportError -> ClientErrors.report wiring, new location.
  const stateSyncDeps = createQueue.sliceFunction(S.index, '_stateSyncFrameDeps');
  assert.match(stateSyncDeps, /reportError:.*ClientErrors\?\.report\?\./s);

  const capitulation = createQueue.between(S.index, "if (bounded.action === 'capitulate')", 's._stateSyncDimsSkipStreak = bounded.streak');
  assert.match(capitulation, /resizeSucceeded/);
  assert.match(capitulation, /if \(resizeSucceeded\) \{[^]*?send\(/);

  assert.doesNotMatch(S.index, /showedResumingOverlay/,
    'the retired activation overlay branch must not be restored for error reporting');

  const queueLoad = createQueue.sliceFunction(S.index, 'loadQpDraftForSession');
  assert.match(queueLoad, /qpFetchDraftWithRetry\(sessionId/);
  assert.match(queueLoad, /_handleQpDraftLoadFailure\(sessionId, seq/);
  assert.match(S.index, /class="error-state"/);
  assert.match(S.index, /window\.CTMRootQueueBuilderLifetime\.createRootQueueBuilderLifetime/);
  assert.match(S.index, /onCleanupError: phase => window\.ClientErrors\.report\('queue-builder-cleanup'/);

  assert.match(createQueue.sliceFunction(S.index, 'loadCachedAnalysis'), /fetchJsonChecked/);
  assert.match(createQueue.sliceFunction(S.index, 'loadCachedAnalysis'), /toast\(/);
  for (const name of ['loadInstanceManifestBadge', 'loadInstanceSyncStatus']) {
    assert.match(createQueue.sliceFunction(S.index, name), /fetchJsonChecked/, `${name} must report failed badge fetches`);
  }
  assert.match(createQueue.sliceFunction(S.index, 'loadHostedReadinessStatus'), /_getRootReadinessActions().*loadHostedReadinessStatus/);
  assert.match(createQueue.sliceFunction(S.index, 'loadLegacyPromptPurgeMigrationStatus'), /_getRootReadinessActions().*loadLegacyPromptPurgeMigrationStatus/);
  assert.match(createQueue.sliceFunction(S.index, '_getRootReadinessActions'), /fetchJsonChecked:.*ClientErrors.fetchJsonChecked/s);

  const prefs = createQueue.sliceFunction(S.index, 'applyRemotePrefs');
  assert.match(prefs, /ClientErrors\.safeRender\('renderTabs'/);
  assert.match(prefs, /ClientErrors\.safeRender\('renderSessionList'/);
  assert.match(prefs, /ClientErrors\.safeRender\('renderFilteredSessions'/);


  assert.equal(
    S.setup.match(/_setupPollTimedOut\(attempts, (?:150|300)\)/g)?.length,
    2,
    'each remaining OAuth poll loop must terminate even when every attempt throws',
  );
});

S.test('the client removes only redundant timer guards and routes named terminal mutations', () => {
  const ownedSources = [S.index, S.mobile, S.streamSource, S.setup, S.memda, S.memdaSession];
  const redundantTimerCatch = /try\s*\{[^{}\n]*clear(?:Timeout|Interval)\([^{}\n]*\);?[^{}\n]*\}\s*catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  for (const source of ownedSources) {
    assert.equal(source.match(redundantTimerCatch)?.length || 0, 0);
  }
  assert.doesNotMatch(S.index, /function _terminalActivationV2ClearGeometryResources/,
    'retired V2 geometry cleanup must not be reintroduced');
  assert.doesNotMatch(createQueue.sliceFunction(S.memdaSession, 'cancelFrame'), /catch/);

  const swallowedTerminalMutation = /try\s*\{\s*s\.term\.(?:reset|clear|clearTextureAtlas|resize|write)\([^}]*\)\s*;?\s*\}\s*catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  assert.equal(S.index.match(swallowedTerminalMutation)?.length || 0, 0);

  assert.match(S.streamSource, /catch \{\s*\/\* expected: matchMedia capability probe may be unavailable \*\/\s*\}/);
  assert.match(S.index, /expected: Web Audio capability may be unavailable/);
  assert.match(S.index, /expected: Notification capability may fail in this browser context/);
  assert.match(S.memdaSession, /expected: Notification API unavailable in this context/);
});

S.test('draft and beacon tails report without changing unload/resume nonthrow behavior', () => {
  const resumeBeacon = createQueue.sliceFunction(S.index, '_reportResumeBeacon');
  assert.match(resumeBeacon, /ClientErrors\.tail\('resume-beacon:' \+ metric\)/);
  assert.match(resumeBeacon, /ClientErrors\.report\('resume-beacon:' \+ metric/);

  const persistDraft = createQueue.sliceFunction(S.memdaSession, 'persistMemdaDraftNow');
  assert.match(persistDraft, /ClientErrors\.tail\('memda-draft-save'\)/);
  assert.match(persistDraft, /ClientErrors\.report\('memda-draft-save'/);

  const unloadDraft = createQueue.sliceFunction(S.memdaSession, '_flushMemdaDraftBeacon');
  assert.match(unloadDraft, /ClientErrors\.expected\('unload:memda-draft-beacon'\)/);
  assert.match(unloadDraft, /ClientErrors\.expected\('unload:memda-draft-keepalive'\)/);

  const queueSaveInvocations = [...S.mobile.matchAll(/saveMobileQueueDraft\(\{\s*report:\s*false,\s*origin(?::\s*[A-Za-z_$][\w$]*)?\s*\}\)/g)];
  const retiredQueueSave = /saveMobileQueueDraft\(\{\s*report:\s*false,\s*origin(?::\s*[A-Za-z_$][\w$]*)?\s*\}\)\.catch\(window\.ClientErrors\.tail\('mobile:queue-draft-save'\)\);/g;
  const queueCalls = [...S.mobile.matchAll(retiredQueueSave)];
  assert.ok(queueCalls.length > 0, 'background queue saves retire failures to the tagged client error tail');
  assert.equal(queueCalls.length, queueSaveInvocations.length,
    'every silent queue save invocation has a retired rejection handler');
});