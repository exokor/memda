'use strict';
const S = require('../state');
const pfunctionSource = require('../parts/01-function-source');
const test = require('node:test');
const assert = require('node:assert/strict');
const MCP_SESSION_CACHE_KEY = 'ctm-setup-mcp-integrations-v1';



test('stale OAuth body rejection cannot clear reused B controls or publish an error', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-oauth-reject-A', 64));
  const body = pfunctionSource.heldResponseJson({});
  const originalJson = body.response.json.bind(body.response);
  body.response.json = async () => { await originalJson(); throw new Error('fixture body rejection'); };
  const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => body.response });
  const services = ui.services;
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  let saveA;

  try {
    saveA = ui.actions.saveGoogleOAuthClient();
    pfunctionSource.trackFixtureControls(services.lifetime, viewA, [ui.fields['setup-gws-client-save-btn']]);
    await pfunctionSource.requireHeldBody(body, saveA, 'actual OAuth handler reaches the rejected held body');
    await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-oauth-reject-B', 65);
    const buttonB = ui.fields['setup-gws-client-save-btn'];
    const secretB = ui.fields['setup-gws-client-json'];
    buttonB.textContent = 'B pending';
    buttonB.disabled = true;
    secretB.value = '{"type":"fixture-B-secret"}';
    body.release();
    await saveA;
    assert.deepEqual(ui.calls.toasts, [], 'retired A does not publish the caught body error');
    assert.deepEqual(ui.calls.serviceFetch, []);
    assert.ok(secretB.value === '{"type":"fixture-B-secret"}', 'A does not clear the reused B secret field');
    assert.deepEqual({ textContent: buttonB.textContent, disabled: buttonB.disabled }, { textContent: 'B pending', disabled: true });
  } finally {
    body.release();
    if (saveA) await saveA;
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});

for (const actionName of ['removeGoogleAccount', 'setDefaultGoogleAccount']) {
  test(`stale ${actionName} body completion cannot publish or reload for B`, async () => {
    const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth(`fixture-gws-${actionName}-A`, 66));
    const body = pfunctionSource.heldResponseJson({ ok: true });
    const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => body.response });
    const services = ui.services;
    const leaseA = await fixture.runtime.prepare();
    const viewA = services.lifetime.begin('fixture-view');
    let operation;

    try {
      operation = ui.actions[actionName]('fixture-account@example.test', 'fixture-profile-A');
      await pfunctionSource.requireHeldBody(body, operation, `actual ${actionName} reaches its held native response body`);
      await pfunctionSource.replaceOwner(fixture, leaseA, `fixture-gws-${actionName}-B`, 67);
      body.release();
      await operation;
      assert.deepEqual(ui.calls.toasts, [], 'retired A does not publish a completion toast');
      assert.deepEqual(ui.calls.serviceFetch, [], 'retired A does not reload B connected services');
      assert.deepEqual(ui.calls.fetch.filter(([url]) => url === (actionName === 'removeGoogleAccount'
        ? '/api/memda/gws/accounts/remove' : '/api/memda/gws/accounts/default')).map(([url]) => url), [actionName === 'removeGoogleAccount'
        ? '/api/memda/gws/accounts/remove' : '/api/memda/gws/accounts/default']);
    } finally {
      body.release();
      if (operation) await operation;
      services.lifetime.finish(viewA);
      fixture.runtime.invalidate();
    }
  });
}

test('current owner account actions preserve mutation payloads and OAuth control cleanup', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-actions-current', 68));
  const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => new Response(JSON.stringify({ ok: true, profile: { label: 'Fixture OAuth client' } }), { status: 200 }) });
  const services = ui.services;
  let view;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [ui.fields['setup-gws-client-save-btn']]);
    await ui.actions.saveGoogleOAuthClient();
    const oauthRequest = ui.calls.fetch.find(([url]) => url === '/api/memda/gws/profiles/add');
    const oauthPayload = JSON.parse(oauthRequest[1].body);
    assert.ok(oauthRequest[0] === '/api/memda/gws/profiles/add'
      && oauthRequest[1].method === 'POST'
      && oauthRequest[1].headers['Content-Type'] === 'application/json'
      && oauthPayload.label === 'Fixture OAuth client'
      && oauthPayload.clientSecretJson === '{"type":"fixture-secret"}'
      && JSON.stringify(oauthPayload.suggestedDomains) === JSON.stringify(['example.test', 'fixture.test']),
    'OAuth endpoint, method, content type, and payload values remain exact');
    assert.ok(ui.fields['setup-gws-client-json'].value === '', 'current action clears its owned secret field');
    assert.deepEqual(ui.fields['setup-gws-client-save-btn'], { textContent: 'Save OAuth client', disabled: false });
    assert.deepEqual(ui.calls.toasts, [['Saved Fixture OAuth client']]);
    assert.ok(ui.calls.serviceFetch.some(([url]) => url === '/api/memda/gws/accounts'));
    const fullAccountReads = () => ui.calls.serviceFetch.filter(([url]) => url === '/api/memda/gws/accounts').length;
    await S.waitFor(() => fullAccountReads() === 1,
      { label: 'current fixture OAuth full account read' });

    await ui.actions.removeGoogleAccount('fixture-account@example.test', 'fixture-profile');
    await S.waitFor(() => fullAccountReads() === 2,
      { label: 'current fixture remove full account read' });
    await ui.actions.setDefaultGoogleAccount('fixture-account@example.test', 'fixture-profile');
    await S.waitFor(() => fullAccountReads() === 3,
      { label: 'current fixture default full account read' });
    assert.deepEqual(ui.calls.fetch.filter(([url]) => url === '/api/memda/gws/accounts/remove' || url === '/api/memda/gws/accounts/default')
      .map(([url, options]) => [url, options.method, JSON.parse(options.body)]), [
      ['/api/memda/gws/accounts/remove', 'POST', { email: 'fixture-account@example.test', profileId: 'fixture-profile' }],
      ['/api/memda/gws/accounts/default', 'POST', { email: 'fixture-account@example.test', profileId: 'fixture-profile' }],
    ]);
    assert.deepEqual(ui.calls.toasts.slice(1), [
      ['Removed fixture-account@example.test'], ['fixture-account@example.test set as source primary'],
    ]);
    assert.equal(fullAccountReads(), 3, 'each successful action performs exactly one full accounts reload');
    assert.equal(ui.calls.serviceRenders.length, 5,
      'the lifetime helper renders cached and fresh data on the later reloads');
  } finally {
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('current OAuth save completes successfully when its same-owner reload replaces the original form nodes', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-oauth-current-view-replacement', 100));
  let replacementView = null;
  let replacementSecret = null;
  let replacementButton = null;
  const ui = pfunctionSource.accountActionFixture({
    fixture,
    fetch: async () => new Response(JSON.stringify({ profile: { label: 'Fixture OAuth client' } }), { status: 200 }),
    onServiceRender: ({ fields, services }) => {
      replacementButton = { textContent: 'B current form', disabled: true };
      replacementSecret = { value: '{"type":"fixture-same-owner-B-secret"}' };
      const replacementFields = {
        'setup-gws-client-save-btn': replacementButton,
        'setup-gws-client-label': { value: 'Fixture B client' },
        'setup-gws-client-domains': { value: 'b.example.test' },
        'setup-gws-client-json': replacementSecret,
      };
      Object.assign(fields, replacementFields);
      replacementView = services.lifetime.begin('fixture-view');
      assert.ok(replacementView, 'same-owner reload creates a genuine current view');
      pfunctionSource.trackFixtureControls(services.lifetime, replacementView, Object.values(replacementFields));
      return true;
    },
  });
  const services = ui.services;
  let originalView;
  let result;

  try {
    assert.ok(await fixture.runtime.prepare());
    originalView = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, originalView, [ui.fields['setup-gws-client-save-btn']]);
    result = await ui.actions.saveGoogleOAuthClient();

    assert.equal(ui.calls.serviceRenders.length, 1, 'successful OAuth save completes its connected-services reload');
    assert.ok(replacementView?.current(), 'replacement controls belong to the still-current original Root owner');
    assert.equal(result, true, 'same-owner DOM replacement does not turn a successful save into failure');
    assert.deepEqual(replacementButton, { textContent: 'B current form', disabled: true },
      'A finalization does not change the replacement button');
    assert.ok(replacementSecret.value === '{"type":"fixture-same-owner-B-secret"}',
      'A cleanup does not clear the replacement secret field');
  } finally {
    services.lifetime.finish(replacementView);
    services.lifetime.finish(originalView);
    fixture.runtime.invalidate();
  }
});

test('current OAuth client server error publishes its error and cleans only its owned controls', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-actions-error-owner', 71));
  const ui = pfunctionSource.accountActionFixture({
    fixture,
    fetch: async () => new Response(JSON.stringify({ error: 'Fixture OAuth save failed' }), { status: 200 }),
  });
  const services = ui.services;
  let view;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    const button = ui.fields['setup-gws-client-save-btn'];
    pfunctionSource.trackFixtureControls(services.lifetime, view, [button]);
    assert.equal(await ui.actions.saveGoogleOAuthClient(), false);
    assert.deepEqual(ui.calls.toasts, [['Fixture OAuth save failed', 'error']]);
    assert.deepEqual({ textContent: button.textContent, disabled: button.disabled },
      { textContent: 'Save OAuth client', disabled: false });
    assert.ok(ui.fields['setup-gws-client-json'].value === '', 'current error clears its owned secret field');
    assert.equal(ui.calls.serviceFetch.length, 0, 'server error does not reload connected services');
  } finally {
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('cancelled account removal confirms without dispatching a mutation', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-remove-cancel-owner', 72));
  const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => { throw new Error('unexpected cancelled remove fetch'); }, confirm: () => false });
  const services = ui.services;
  let view;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    assert.equal(await ui.actions.removeGoogleAccount('fixture-account@example.test', 'fixture-profile'), false);
    assert.deepEqual(ui.calls.confirms, [[
      'Remove Google account fixture-account@example.test?\n\nThis removes stored credentials. Synced memories are kept.',
    ]]);
    assert.deepEqual(ui.calls.fetch, []);
    assert.deepEqual(ui.calls.toasts, []);
  } finally {
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('newer same-owner OAuth action owns reused controls over an older held completion', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-oauth-generation-owner', 73));
  const bodyA = pfunctionSource.heldResponseJson({ profile: { label: 'Fixture A client' } });
  let mutationCount = 0;
  const ui = pfunctionSource.accountActionFixture({
    fixture,
    fetch: async () => {
      mutationCount++;
      return mutationCount === 1
        ? bodyA.response
        : new Response(JSON.stringify({ profile: { label: 'Fixture B client' } }), { status: 200 });
    },
  });
  const services = ui.services;
  let view;
  let saveA;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    const button = ui.fields['setup-gws-client-save-btn'];
    pfunctionSource.trackFixtureControls(services.lifetime, view, [button]);
    saveA = ui.actions.saveGoogleOAuthClient();
    await pfunctionSource.requireHeldBody(bodyA, saveA, 'older same-owner OAuth action reaches its held response body');

    button.textContent = 'B action ready';
    ui.fields['setup-gws-client-label'].value = 'Fixture B client';
    ui.fields['setup-gws-client-domains'].value = 'b.example.test';
    ui.fields['setup-gws-client-json'].value = '{"type":"fixture-B-secret"}';
    const saveB = ui.actions.saveGoogleOAuthClient();
    await saveB;
    assert.deepEqual(ui.calls.toasts, [['Saved Fixture B client']]);
    assert.deepEqual({ textContent: button.textContent, disabled: button.disabled },
      { textContent: 'B action ready', disabled: false });
    assert.ok(ui.fields['setup-gws-client-json'].value === '', 'newer action clears its owned secret field');
    await S.waitFor(() => ui.calls.serviceRenders.length === 1,
      { label: 'newer same-owner OAuth refresh renders' });

    bodyA.release();
    assert.equal(await saveA, false);
    assert.deepEqual(ui.calls.toasts, [['Saved Fixture B client']], 'older generation cannot publish a late toast');
    assert.equal(ui.calls.serviceRenders.length, 1, 'older generation cannot reload connected services');
    assert.deepEqual({ textContent: button.textContent, disabled: button.disabled },
      { textContent: 'B action ready', disabled: false });
    assert.ok(ui.fields['setup-gws-client-json'].value === '', 'older generation cannot alter the cleared B secret');
  } finally {
    bodyA.release();
    if (saveA) await saveA;
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('older OAuth cleanup preserves the newer same-value secret while its genuine owner verification is held', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-oauth-held-verify-owner', 76));
  const bodyA = pfunctionSource.heldResponseJson({ profile: { label: 'Fixture A client' } });
  let mutationCount = 0;
  const ui = pfunctionSource.accountActionFixture({
    fixture,
    fetch: async () => {
      mutationCount++;
      return mutationCount === 1
        ? bodyA.response
        : new Response(JSON.stringify({ profile: { label: 'Fixture B client' } }), { status: 200 });
    },
  });
  const services = ui.services;
  const secret = ui.fields['setup-gws-client-json'];
  const intendedSecret = secret.value;
  const documentReads = new Map();
  const nativeGetElementById = ui.document.getElementById;
  ui.document.getElementById = id => {
    documentReads.set(id, (documentReads.get(id) || 0) + 1);
    return nativeGetElementById(id);
  };
  const nativeResponseJson = Response.prototype.json;
  let holdNextJson = false;
  let markVerificationEntered;
  let releaseVerification;
  const verificationEntered = new Promise(resolve => { markVerificationEntered = resolve; });
  const verificationGate = new Promise(resolve => { releaseVerification = resolve; });
  let view;
  let saveA;
  let saveB;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    const button = ui.fields['setup-gws-client-save-btn'];
    pfunctionSource.trackFixtureControls(services.lifetime, view, [button]);
    saveA = ui.actions.saveGoogleOAuthClient();
    await pfunctionSource.requireHeldBody(bodyA, saveA, 'older OAuth mutation reaches its held native response body');

    Response.prototype.json = function heldGenuineVerificationRead(...args) {
      if (!holdNextJson) return nativeResponseJson.apply(this, args);
      holdNextJson = false;
      markVerificationEntered();
      return verificationGate.then(() => nativeResponseJson.apply(this, args));
    };
    holdNextJson = true;
    saveB = ui.actions.saveGoogleOAuthClient();
    await verificationEntered;
    const formReadCounts = ['setup-gws-client-save-btn', 'setup-gws-client-label', 'setup-gws-client-domains']
      .map(id => documentReads.get(id) || 0);

    bodyA.release();
    assert.equal(await saveA, false);
    assert.deepEqual(['setup-gws-client-save-btn', 'setup-gws-client-label', 'setup-gws-client-domains']
      .map(id => documentReads.get(id) || 0), formReadCounts,
    'newer action remains paused inside genuine Root verification before form capture');
    assert.ok(secret.value === intendedSecret,
      'older cleanup preserves B’s same-value secret while B is paused before form capture');

    releaseVerification();
    await saveB;
    const mutationPosts = ui.calls.fetch.filter(([url]) => url === '/api/memda/gws/profiles/add');
    assert.equal(mutationPosts.length, 2, 'both original and newer OAuth actions dispatch exactly one POST');
    const newerPayload = JSON.parse(mutationPosts[1][1].body);
    assert.ok(newerPayload.clientSecretJson === intendedSecret,
      'the second POST carries the newer action’s intended same-value secret');
    assert.deepEqual(ui.calls.toasts, [['Saved Fixture B client']]);
  } finally {
    Response.prototype.json = nativeResponseJson;
    bodyA.release();
    releaseVerification();
    if (saveA) await saveA;
    if (saveB) await saveB;
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('OAuth form getter that retires the owner before dispatch sends no mutation', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-oauth-form-getter-A', 74));
  const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => { throw new Error('unexpected stale OAuth mutation'); } });
  const services = ui.services;
  const secret = ui.fields['setup-gws-client-json'];
  const originalValue = secret.value;
  let retired = false;
  Object.defineProperty(secret, 'value', {
    configurable: true,
    get() {
      if (!retired) {
        retired = true;
        fixture.setAuth(pfunctionSource.ownerAuth('fixture-gws-oauth-form-getter-B', 75));
      }
      return originalValue;
    },
    set() {},
  });
  let view;

  try {
    const leaseA = await fixture.runtime.prepare();
    assert.ok(leaseA);
    view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [ui.fields['setup-gws-client-save-btn']]);
    assert.equal(await ui.actions.saveGoogleOAuthClient(), false);
    assert.equal(retired, true);
    assert.deepEqual(ui.calls.fetch, [], 'post-read verification prevents the mutation dispatch');
    assert.deepEqual(ui.calls.toasts, []);
    assert.deepEqual({
      textContent: ui.fields['setup-gws-client-save-btn'].textContent,
      disabled: ui.fields['setup-gws-client-save-btn'].disabled,
    }, { textContent: 'Save OAuth client', disabled: false });
  } finally {
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('raw owner auth change before account-action dispatch leaves lease installed but sends no mutation', async () => {
  for (const actionName of ['saveGoogleOAuthClient', 'removeGoogleAccount', 'setDefaultGoogleAccount']) {
    const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth(`fixture-gws-pre-dispatch-${actionName}-A`, 69));
    const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) });
    const services = ui.services;
    let view;

    try {
      const preparedLease = await fixture.runtime.prepare();
      assert.ok(preparedLease);
      view = services.lifetime.begin('fixture-view');
      fixture.setAuth(pfunctionSource.ownerAuth(`fixture-gws-pre-dispatch-${actionName}-B`, 70));
      assert.equal(fixture.access.capture(), preparedLease, 'raw auth mutation alone leaves the prepared lease installed');
      await ui.actions[actionName]('fixture-account@example.test', 'fixture-profile');
      assert.deepEqual(ui.calls.fetch, [], 'a changed raw auth identity dispatches no mutation before verification');
    } finally {
      services.lifetime.finish(view);
      fixture.runtime.invalidate();
    }
  }
});



test('stale MCP integration load cannot replace B cache, session storage, renderer, or controls', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-load-owner-A', 81));
  const bodyA = pfunctionSource.heldResponseJson(pfunctionSource.mcpFixtureData('fixture-mcp-owner-A'));
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async url => {
    assert.equal(url, '/api/memda/mcp/integrations');
    return bodyA.response;
  } });
  const services = ui.services;
  const cacheA = pfunctionSource.mcpFixtureData('fixture-mcp-cache-A');
  ui.sandbox._mcpIntegrationsCache = cacheA;
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  pfunctionSource.trackFixtureControls(services.lifetime, viewA, [ui.fields['setup-mcp-test-btn']]);
  let loadA;

  try {
    loadA = ui.actions.loadMcpIntegrations();
    await pfunctionSource.requireHeldBody(bodyA, loadA, 'actual MCP loader reaches its held native integrations body');
    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-mcp-load-owner-B', 82);
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [ui.fields['setup-mcp-test-btn']]);
    const cacheB = pfunctionSource.mcpFixtureData('fixture-mcp-cache-B');
    ui.sandbox._mcpIntegrationsCache = cacheB;
    ui.sandbox.writeSessionCache(MCP_SESSION_CACHE_KEY, cacheB);
    ui.fields['setup-mcp-integrations'].marker = 'fixture-mcp-container-B';
    ui.fields['setup-mcp-test-btn'].textContent = 'B test state';
    ui.fields['setup-mcp-test-btn'].disabled = true;
    const markerSnapshot = pfunctionSource.mcpControlSnapshot(ui);
    const renderCount = ui.calls.renders.length;
    const writeCount = ui.calls.controlWrites.length;

    bodyA.release();
    await loadA;
    const cachedSession = JSON.parse(ui.sessionValues.get(MCP_SESSION_CACHE_KEY));
    assert.ok(ui.sandbox._mcpIntegrationsCache.fixtureMarker === 'fixture-mcp-cache-B',
      'retired A does not replace B memory cache');
    assert.ok(cachedSession.data.fixtureMarker === 'fixture-mcp-cache-B',
      'retired A does not replace B raw session cache');
    assert.equal(ui.calls.renders.length, renderCount, 'retired A does not invoke the renderer');
    assert.equal(ui.calls.controlWrites.length, writeCount, 'retired A does not mutate B controls');
    assert.deepEqual(pfunctionSource.mcpControlSnapshot(ui), markerSnapshot);
    assert.equal(fixture.access.capture(), leaseB);
    services.lifetime.finish(viewB);
  } finally {
    bodyA.release();
    if (loadA) await loadA;
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});

test('MCP loader does not adopt or display legacy raw session cache for a new owner', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-legacy-cache-owner', 83));
  const body = pfunctionSource.heldResponseJson(pfunctionSource.mcpFixtureData('fixture-mcp-fresh-B'));
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async () => body.response });
  const legacyA = pfunctionSource.mcpFixtureData('fixture-mcp-legacy-A');
  ui.session.setItem(MCP_SESSION_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data: legacyA }));
  const services = ui.services;
  let load;

  try {
    assert.ok(await fixture.runtime.prepare());
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [ui.fields['setup-mcp-test-btn']]);
    load = ui.actions.loadMcpIntegrations();
    await pfunctionSource.requireHeldBody(body, load, 'actual MCP loader reaches fresh B body after legacy cache lookup');
    assert.equal(ui.calls.renders.length, 0, 'B does not display legacy raw A cache while fresh B data is pending');
    assert.equal(ui.sandbox._mcpIntegrationsCache, null, 'B does not adopt legacy raw A cache into memory');
    body.release();
    await load;
    assert.equal(ui.calls.renders.length, 1);
    assert.ok(ui.calls.renders[0].data.fixtureMarker === 'fixture-mcp-fresh-B');
  } finally {
    body.release();
    if (load) await load;
    fixture.runtime.invalidate();
  }
});

test('stale MCP connection completion cannot alter a reused B button or result node', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-test-owner-A', 84));
  const bodyA = pfunctionSource.heldResponseJson({ data: { ok: true, toolCount: 4 } });
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async url => {
    assert.equal(url, '/api/memda/mcp/test');
    return bodyA.response;
  } });
  const services = ui.services;
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  pfunctionSource.trackFixtureControls(services.lifetime, viewA, [ui.fields['setup-mcp-test-btn'], ui.fields['setup-mcp-test-result']]);
  let testA;

  try {
    testA = ui.actions.testMcpConnection();
    await pfunctionSource.requireHeldBody(bodyA, testA, 'actual MCP connection test reaches its held native response body');
    await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-mcp-test-owner-B', 85);
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [ui.fields['setup-mcp-test-btn'], ui.fields['setup-mcp-test-result']]);
    ui.fields['setup-mcp-test-btn'].textContent = 'B connection state';
    ui.fields['setup-mcp-test-btn'].disabled = true;
    ui.fields['setup-mcp-test-result'].className = 'fixture-b-result';
    ui.fields['setup-mcp-test-result'].style.display = 'block';
    ui.fields['setup-mcp-test-result'].textContent = 'Fixture B result';
    const snapshot = pfunctionSource.mcpControlSnapshot(ui);
    const writeCount = ui.calls.controlWrites.length;
    bodyA.release();
    await testA;
    assert.equal(ui.calls.controlWrites.length, writeCount, 'retired A performs no late node writes');
    assert.deepEqual(pfunctionSource.mcpControlSnapshot(ui), snapshot);
    services.lifetime.finish(viewB);
  } finally {
    bodyA.release();
    if (testA) await testA;
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});

test('stale MCP repair completion cannot toast, reload, or finalize B controls', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-repair-owner-A', 86));
  const bodyA = pfunctionSource.heldResponseJson({ ok: true, results: [] });
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async url => {
    if (url === '/api/memda/mcp/inject') return bodyA.response;
    if (url === '/api/memda/mcp/integrations') return new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-stale-reload')), { status: 200 });
    throw new Error(`unexpected stale MCP request: ${url}`);
  } });
  const services = ui.services;
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  pfunctionSource.trackFixtureControls(services.lifetime, viewA, [ui.fields['setup-mcp-fix-btn']]);
  let repairA;

  try {
    repairA = ui.actions.fixMcpConfigs();
    await pfunctionSource.requireHeldBody(bodyA, repairA, 'actual MCP repair reaches its held native POST body');
    await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-mcp-repair-owner-B', 87);
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [ui.fields['setup-mcp-fix-btn']]);
    ui.fields['setup-mcp-fix-btn'].textContent = 'B repair state';
    ui.fields['setup-mcp-fix-btn'].disabled = true;
    const snapshot = pfunctionSource.mcpControlSnapshot(ui);
    const writes = ui.calls.controlWrites.length;
    const toasts = ui.calls.toasts.length;
    bodyA.release();
    await repairA;
    assert.equal(ui.calls.toasts.length, toasts, 'retired A does not publish a repair toast');
    assert.deepEqual(ui.calls.fetch.map(([url]) => url), ['/api/memda/mcp/inject'],
      'retired A does not start an integrations reload');
    assert.equal(ui.calls.controlWrites.length, writes, 'retired A does not finalize B repair controls');
    assert.deepEqual(pfunctionSource.mcpControlSnapshot(ui), snapshot);
    services.lifetime.finish(viewB);
  } finally {
    bodyA.release();
    if (repairA) await repairA;
    await Promise.all(ui.calls.pendingReloads);
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});

test('current-owner MCP loader, connection test, and repair preserve positive behavior', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-positive-owner', 88));
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async url => {
    if (url === '/api/memda/mcp/integrations') {
      return new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-current')), { status: 200 });
    }
    if (url === '/api/memda/mcp/test') {
      return new Response(JSON.stringify({ data: { ok: true, toolCount: 4 } }), { status: 200 });
    }
    if (url === '/api/memda/mcp/inject') {
      return new Response(JSON.stringify({ ok: true, results: [] }), { status: 200 });
    }
    throw new Error(`unexpected current MCP fixture request: ${url}`);
  } });
  const services = ui.services;
  let view;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [
      ui.fields['setup-mcp-test-btn'], ui.fields['setup-mcp-test-result'], ui.fields['setup-mcp-fix-btn'],
    ]);
    await ui.actions.loadMcpIntegrations();
    assert.equal(ui.calls.renders.length, 1);
    assert.ok(ui.calls.renders[0].data.fixtureMarker === 'fixture-mcp-current');

    await ui.actions.testMcpConnection();
    assert.equal(ui.fields['setup-mcp-test-result'].className, 'test-result ok');
    assert.equal(ui.fields['setup-mcp-test-result'].style.display, 'block');
    assert.equal(ui.fields['setup-mcp-test-result'].textContent,
      '✓ Memda MCP endpoint is reachable with 4 tools.');
    assert.equal(ui.fields['setup-mcp-test-btn'].disabled, false);
    assert.equal(ui.fields['setup-mcp-test-btn'].textContent, 'Test Connection');

    await ui.actions.fixMcpConfigs();
    await S.waitFor(() => ui.calls.fetch.filter(([url]) => url === '/api/memda/mcp/integrations').length === 2,
      { label: 'current MCP repair integrations refresh dispatch' });
    await S.waitFor(() => ui.calls.renders.length >= 2,
      { label: 'current MCP repair integrations refresh render' });
    assert.deepEqual(ui.calls.fetch.filter(([url]) => url === '/api/memda/mcp/inject').map(([, options]) => ({
      method: options.method,
      body: options.body,
    })), [{ method: 'POST', body: undefined }]);
    assert.deepEqual(ui.calls.toasts, [['MCP configs updated']]);
    assert.equal(ui.fields['setup-mcp-fix-btn'].disabled, false);
    assert.equal(ui.fields['setup-mcp-fix-btn'].textContent, 'Repair Configs');
  } finally {
    await Promise.all(ui.calls.pendingReloads);
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('current MCP integration data is cached under the captured Root-scoped MCP key', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-scoped-cache-owner', 91));
  const fresh = pfunctionSource.mcpFixtureData('fixture-mcp-scoped-current');
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async () => new Response(JSON.stringify(fresh), { status: 200 }) });
  let load;

  try {
    const lease = await fixture.runtime.prepare();
    assert.ok(lease);
    load = ui.actions.loadMcpIntegrations();
    await load;
    assert.ok(ui.calls.renders.some(entry => entry.data.fixtureMarker === 'fixture-mcp-scoped-current'),
      'fresh owner data reaches the actual renderer');
    const ownerStorage = fixture.access.storageFor(lease);
    const scopedEntry = ownerStorage.getItem(MCP_SESSION_CACHE_KEY);
    assert.ok(typeof scopedEntry === 'string' && scopedEntry.length > 0,
      'MCP loader writes its cache into storage owned by the captured Root lease');
    const parsed = JSON.parse(scopedEntry);
    assert.ok(parsed.data?.fixtureMarker === 'fixture-mcp-scoped-current',
      'the Root-scoped MCP key contains the fresh response data');
  } finally {
    if (load) await load;
    fixture.runtime.invalidate();
  }
});

test('MCP scoped cache enforces the ten-minute age bound and serves valid cache after fetch failure', async () => {
  const expiredFixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-expired-cache-owner', 92));
  const expiredUi = pfunctionSource.createMcpSourceFixture({ fixture: expiredFixture, fetch: async () => {
    return new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-fresh-after-expiry')), { status: 200 });
  } });
  let expiredLoad;

  try {
    const lease = await expiredFixture.runtime.prepare();
    assert.ok(lease);
    const storage = expiredFixture.access.storageFor(lease);
    storage.setItem(MCP_SESSION_CACHE_KEY, JSON.stringify({
      savedAt: Date.now() - 600001, data: pfunctionSource.mcpFixtureData('fixture-mcp-expired'),
    }));
    expiredLoad = expiredUi.actions.loadMcpIntegrations();
    await expiredLoad;
    assert.equal(expiredUi.calls.renders.length, 1);
    assert.ok(expiredUi.calls.renders[0].data.fixtureMarker === 'fixture-mcp-fresh-after-expiry',
      'expired scoped data is not rendered when fresh data arrives');
  } finally {
    if (expiredLoad) await expiredLoad;
    expiredFixture.runtime.invalidate();
  }

  const fallbackFixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-valid-cache-fallback', 93));
  const fallbackUi = pfunctionSource.createMcpSourceFixture({ fixture: fallbackFixture, fetch: async () => {
    throw new Error('fixture integration refresh unavailable');
  } });
  let fallbackLoad;

  try {
    const lease = await fallbackFixture.runtime.prepare();
    assert.ok(lease);
    const cached = pfunctionSource.mcpFixtureData('fixture-mcp-valid-scoped-cache');
    fallbackFixture.access.storageFor(lease).setItem(MCP_SESSION_CACHE_KEY, JSON.stringify({
      savedAt: Date.now(), data: cached,
    }));
    fallbackLoad = fallbackUi.actions.loadMcpIntegrations();
    await fallbackLoad;
    assert.equal(fallbackUi.calls.renders.length, 1);
    assert.ok(fallbackUi.calls.renders[0].data.fixtureMarker === 'fixture-mcp-valid-scoped-cache');
    assert.equal(fallbackUi.calls.renders[0].options.refreshing, true);
    const visibleText = pfunctionSource.mcpRenderedText(fallbackUi.fields['setup-mcp-integrations']);
    assert.ok(visibleText.includes('fixture-mcp-valid-scoped-cache'),
      'current fetch failure keeps the cached row visible after the refresh note');
    assert.equal(visibleText.includes('Could not load integrations.'), false,
      'valid cached fallback does not render the load error');
  } finally {
    if (fallbackLoad) await fallbackLoad;
    fallbackFixture.runtime.invalidate();
  }
});

test('MCP memory cache expires while a held refresh body is pending and cannot hide its current error', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-memory-ttl-owner', 98));
  let injectedNow = 50000;
  let integrationsRequests = 0;
  const heldFailure = pfunctionSource.heldResponseJson({ fixtureMarker: 'fixture-mcp-expired-refresh-error' });
  const originalJson = heldFailure.response.json.bind(heldFailure.response);
  heldFailure.response.json = async () => {
    await originalJson();
    throw new Error('fixture MCP refresh failed after expiry');
  };
  const ui = pfunctionSource.createMcpSourceFixture({
    fixture,
    now: () => injectedNow,
    fetch: async url => {
      assert.equal(url, '/api/memda/mcp/integrations');
      integrationsRequests++;
      if (integrationsRequests === 1) {
        return new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-memory-ttl-row')), { status: 200 });
      }
      return heldFailure.response;
    },
  });
  const services = ui.services;
  let view;
  let initialLoad;
  let refreshLoad;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [ui.fields['setup-mcp-test-btn']]);
    initialLoad = ui.actions.loadMcpIntegrations();
    await initialLoad;
    assert.ok(pfunctionSource.mcpRenderedText(ui.fields['setup-mcp-integrations']).includes('fixture-mcp-memory-ttl-row'));

    refreshLoad = ui.actions.loadMcpIntegrations();
    await pfunctionSource.requireHeldBody(heldFailure, refreshLoad,
      'the second actual integration request enters native Response.json while the owner cache is fresh');
    injectedNow += 600001;
    heldFailure.release();
    await refreshLoad;

    const renderedText = pfunctionSource.mcpRenderedText(ui.fields['setup-mcp-integrations']);
    assert.ok(renderedText.includes('Could not load integrations.'),
      'expired in-memory cache does not suppress the current integration-load error');
    assert.equal(renderedText.includes('fixture-mcp-memory-ttl-row'), false,
      'expired in-memory data is removed from the current owner view');
    assert.equal(ui.fields['setup-mcp-test-btn'].disabled, false,
      'current load-error rendering restores the current test button');
  } finally {
    heldFailure.release();
    if (initialLoad) await initialLoad;
    if (refreshLoad) await refreshLoad;
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('MCP load does not reuse an already-expired in-memory row before its fresh body settles', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-memory-read-ttl-owner', 99));
  let injectedNow = 80000;
  let integrationsRequests = 0;
  const heldFailure = pfunctionSource.heldResponseJson({ fixtureMarker: 'fixture-mcp-expired-memory-error' });
  const originalJson = heldFailure.response.json.bind(heldFailure.response);
  heldFailure.response.json = async () => {
    await originalJson();
    throw new Error('fixture MCP refresh unavailable');
  };
  const ui = pfunctionSource.createMcpSourceFixture({
    fixture,
    now: () => injectedNow,
    fetch: async url => {
      assert.equal(url, '/api/memda/mcp/integrations');
      integrationsRequests++;
      return integrationsRequests === 1
        ? new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-expired-memory-row')), { status: 200 })
        : heldFailure.response;
    },
  });
  const services = ui.services;
  let view;
  let initialLoad;
  let expiredLoad;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [ui.fields['setup-mcp-test-btn']]);
    initialLoad = ui.actions.loadMcpIntegrations();
    await initialLoad;
    const initialRenderCount = ui.calls.renders.length;
    assert.equal(initialRenderCount, 1);
    injectedNow += 600001;

    expiredLoad = ui.actions.loadMcpIntegrations();
    await pfunctionSource.requireHeldBody(heldFailure, expiredLoad,
      'expired memory-cache check starts the second fresh request and holds its native body');
    assert.equal(ui.calls.renders.length, initialRenderCount,
      'the second load does not render an expired in-memory row as a refresh');
    assert.equal(ui.calls.renders.some(entry => entry.options?.refreshing === true), false,
      'no expired in-memory cache is published while fresh data is pending');

    heldFailure.release();
    await expiredLoad;
    const visibleText = pfunctionSource.mcpRenderedText(ui.fields['setup-mcp-integrations']);
    assert.ok(visibleText.includes('Could not load integrations.'),
      'after the request fails, the current loader publishes its error instead of the expired fallback');
    assert.equal(visibleText.includes('fixture-mcp-expired-memory-row'), false);
  } finally {
    heldFailure.release();
    if (initialLoad) await initialLoad;
    if (expiredLoad) await expiredLoad;
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('MCP current errors preserve result and repair feedback without AbortController', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-current-errors', 94));
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, AbortControllerImpl: null, fetch: async url => {
    if (url === '/api/memda/mcp/test') throw new Error('fixture connection unavailable');
    if (url === '/api/memda/mcp/inject') {
      return new Response(JSON.stringify({ ok: false, error: 'Fixture repair denied' }), { status: 200 });
    }
    throw new Error(`unexpected MCP current-error request: ${url}`);
  } });
  const services = ui.services;
  let view;

  try {
    assert.ok(await fixture.runtime.prepare());
    view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [
      ui.fields['setup-mcp-test-btn'], ui.fields['setup-mcp-test-result'], ui.fields['setup-mcp-fix-btn'],
    ]);
    await ui.actions.testMcpConnection();
    assert.equal(ui.fields['setup-mcp-test-result'].className, 'test-result fail');
    assert.equal(ui.fields['setup-mcp-test-result'].textContent, '✕ Connection failed: fixture connection unavailable');
    assert.equal(ui.fields['setup-mcp-test-btn'].disabled, false);
    assert.equal(ui.calls.fetch[0][1]?.signal, undefined, 'requests work when AbortController is unavailable');

    await ui.actions.fixMcpConfigs();
    assert.deepEqual(ui.calls.toasts, [['Fixture repair denied', 'error']]);
    assert.equal(ui.fields['setup-mcp-fix-btn'].disabled, false);
    assert.equal(ui.fields['setup-mcp-fix-btn'].textContent, 'Repair Configs');
  } finally {
    await Promise.all(ui.calls.pendingReloads);
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('MCP renderer stops publishing to replacement controls after reentrant node replacement', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-render-reentrant-A', 95));
  const replacementButton = { textContent: 'B test button', disabled: true };
  const replacementFixButton = { textContent: 'B fix button', disabled: true, style: { display: 'block' } };
  let reentered = false;
  const ui = pfunctionSource.createMcpSourceFixture({
    fixture,
    fetch: async () => new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-render-A')), { status: 200 }),
    onContainerReplace(fields) {
      if (reentered) return;
      reentered = true;
      fields['setup-mcp-test-btn'] = replacementButton;
      fields['setup-mcp-fix-btn'] = replacementFixButton;
    },
  });
  let load;

  try {
    assert.ok(await fixture.runtime.prepare());
    load = ui.actions.loadMcpIntegrations();
    await load;
    assert.equal(reentered, true);
    assert.deepEqual(replacementButton, { textContent: 'B test button', disabled: true },
      'renderer does not enable a replacement test button after node identity changes');
    assert.deepEqual(replacementFixButton, { textContent: 'B fix button', disabled: true, style: { display: 'block' } },
      'renderer does not alter a replacement repair control');
  } finally {
    if (load) await load;
    fixture.runtime.invalidate();
  }
});

test('raw auth replacement before MCP repair dispatch expects no mutation POST', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-repair-pre-dispatch-A', 89));
  const ui = pfunctionSource.createMcpSourceFixture({ fixture, fetch: async () => new Response(JSON.stringify({ ok: true, results: [] }), { status: 200 }) });
  const services = ui.services;
  let view;

  try {
    const preparedLease = await fixture.runtime.prepare();
    assert.ok(preparedLease);
    view = services.lifetime.begin('fixture-view');
    fixture.setAuth(pfunctionSource.ownerAuth('fixture-mcp-repair-pre-dispatch-B', 90));
    assert.equal(fixture.access.capture(), preparedLease,
      'raw auth replacement alone leaves the original prepared lease installed before dispatch');
    await ui.actions.fixMcpConfigs();
    assert.deepEqual(ui.calls.fetch.filter(([url]) => url === '/api/memda/mcp/inject'), [],
      'changed raw auth identity dispatches no MCP repair POST before verification');
  } finally {
    services.lifetime.finish(view);
    fixture.runtime.invalidate();
  }
});

test('MCP renderer does not publish after genuine same-owner control ownership changes', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-mcp-render-ownership-A', 96));
  let ui;
  let newerContext = null;
  let writesAfterNewerClaim = -1;
  ui = pfunctionSource.createMcpSourceFixture({
    fixture,
    fetch: async () => new Response(JSON.stringify(pfunctionSource.mcpFixtureData('fixture-mcp-render-owner-A')), { status: 200 }),
    onContainerReplace(fields) {
      if (newerContext) return;
      const button = fields['setup-mcp-test-btn'];
      newerContext = ui.services.lifetime.begin('mcpTest');
      assert.ok(newerContext, 'same-owner B receives a genuine lifetime context');
      assert.equal(ui.services.lifetime.bindControl(newerContext, button), true,
        'B claims the exact same original test button');
      button.textContent = 'B owns this button';
      button.disabled = true;
      writesAfterNewerClaim = ui.calls.controlWrites.length;
    },
  });
  const services = ui.services;

  try {
    assert.ok(await fixture.runtime.prepare());
    await ui.actions.loadMcpIntegrations();
    const button = ui.fields['setup-mcp-test-btn'];
    assert.ok(newerContext?.current(), 'the newer same-Root control owner remains current');
    assert.equal(button.textContent, 'B owns this button');
    assert.equal(button.disabled, true, 'renderer A does not enable B’s same-node control');
    assert.deepEqual(ui.calls.controlWrites.slice(writesAfterNewerClaim)
      .filter(([id]) => id === 'setup-mcp-test-btn'), [],
    'renderer A performs no later writes after controlOwners transfers to B');
  } finally {
    services.lifetime.finish(newerContext);
    fixture.runtime.invalidate();
  }
});