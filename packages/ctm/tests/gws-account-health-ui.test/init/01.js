'use strict';
// @test-inputs: ../../../public/js/setup.js
const S = require('../state');
const pfunctionSource = require('../parts/01-function-source');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CONNECTED_CACHE_KEY = 'ctm-setup-connected-services-v1';
const FLOW_CACHE_KEY = 'ctm-gws-auth-flows';









S.PrivateStateScope = require('../../../public/js/private-state-scope');
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.SetupPrivateServicesLifetime = require('../../../public/js/setup-private-services-lifetime');
{ const __split_t = require('../../helpers/source-slice'); S.extractFunctionSource = __split_t.extractFunctionSource; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }

S.setupPath = path.join(S.__dirname, '..', 'public', 'js', 'setup.js');
S.source = fs.readFileSync(S.setupPath, 'utf8');

S.context = {};
vm.runInNewContext(`${pfunctionSource.functionSource('_googleAccountHealth')}\nthis.health = _googleAccountHealth;`, S.context);

test('all eight health combinations use the aggregate contract', () => {
  for (const profileOk of [false, true]) {
    for (const apiOk of [false, true]) {
      for (const agentOk of [false, true]) {
        const result = S.context.health({ health: { profileOk, apiOk, agentOk } });
        assert.equal(result.connected, profileOk && apiOk !== false && agentOk);
      }
    }
  }
});

test('summary API state permits connected only when profile and agent are healthy', () => {
  assert.equal(S.context.health({ health: { profileOk: true, apiOk: null, agentOk: true } }).connected, true);
  assert.equal(S.context.health({ health: { profileOk: true, apiOk: null, agentOk: false } }).connected, false);
});

test('lifetime construction exposes the context currentness predicate without extra auth state', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-current-predicate', 40));
  const services = pfunctionSource.createConnectedServicesContext({ fixture });
  try {
    assert.ok(await fixture.runtime.prepare());
    const view = services.lifetime.begin('fixture-view');
    assert.ok(view);
    assert.equal(services.lifetime.isCurrent(view), true);
    services.lifetime.finish(view);
    assert.equal(services.lifetime.isCurrent(view), false);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('pre-health cached responses derive API truth from legacy service probes', () => {
  assert.equal(S.context.health({ tokenValid: true, apis: { gmail: true }, routerStatus: { agentOk: true } }).connected, true);
  assert.equal(S.context.health({ tokenValid: true, apis: { gmail: true, drive: false }, routerStatus: { agentOk: true } }).connected, false);
});



S.SESSION_CACHE_MAX_AGE_MS = 10 * 60 * 1000;

S.FixtureEventSource = class FixtureEventSource {
  constructor(url) { this.url = url; this.handlers = new Map(); this.closed = 0; }
  addEventListener(name, handler) { this.handlers.set(name, handler); }
  close() { this.closed += 1; }
};

test('loadConnectedServices does not publish owner A after the genuine Root lease changes to B', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-owner-A', 41));
  const flowA = {
    flowId: 'fixture-gws-flow-A', provider: 'google', email: 'fixture-a@example.test', profileId: 'fixture-profile-A',
    status: 'pending', updatedAt: '2026-10-01T00:00:00.000Z',
  };
  const flowBytesA = JSON.stringify({ [flowA.flowId]: flowA });
  const session = pfunctionSource.makeSessionStorage({ [FLOW_CACHE_KEY]: flowBytesA });
  fixture.window.sessionStorage = session.storage;
  const dataA = {
    fixtureMarker: 'fixture-owner-A-private-account',
    accounts: [pfunctionSource.healthyAccount(flowA.email, flowA.profileId)],
    slack: { connected: false },
    macosNative: null,
  };
  const requests = [];
  const renders = [];
  const body = pfunctionSource.heldResponseJson(dataA);
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    AbortController: null,
    fetch: async (url) => {
      requests.push(String(url));
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      if (new URL(url, fixture.window.location.origin).pathname === '/api/memda/gws/accounts') return body.response;
      throw new Error(`unexpected fixture-only GWS request: ${url}`);
    },
    render: (context, data) => renders.push({
      marker: data.fixtureMarker,
      ownerAtRender: fixture.access.isCurrent(fixture.access.capture()) ? fixture.getAuth().ownerSessionId : 'retired',
    }),
  });
  const leaseA = await fixture.runtime.prepare();
  assert.ok(leaseA && fixture.access.capture() === leaseA);
  const pendingA = services.lifetime.loadConnectedServices();

  try {
    await pfunctionSource.requireHeldBody(body, pendingA, 'actual loadConnectedServices must reach the held native response body');
    assert.equal(fixture.access.capture(), leaseA, 'no newer same-owner load replaces A');
    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-owner-B', 42);
    assert.equal(fixture.access.capture(), leaseB);
    body.release();
    const resultA = await pendingA;

    assert.equal(JSON.stringify(resultA).includes('fixture-owner-A-private-account'), false,
      'A data is not returned to the caller after B prepares');
    assert.deepEqual(renders, [], 'A does not render under B');
    const storageB = fixture.access.storageFor(leaseB);
    assert.equal(storageB.getItem(CONNECTED_CACHE_KEY), null, 'A data does not enter B scoped cache');
    assert.equal(storageB.getItem(FLOW_CACHE_KEY), null, 'A flow state does not enter B scoped storage');
    assert.equal(session.values.get(FLOW_CACHE_KEY), flowBytesA, 'the raw fixture A flow bytes are left untouched');
    assert.deepEqual(session.reads, [], 'the helper never reads the unscoped legacy sessionStorage key');
    assert.deepEqual(session.writes, [], 'the helper never writes the unscoped legacy sessionStorage key');
    assert.equal(requests.filter(url => url.endsWith('/api/memda/gws/accounts')).length, 1);
  } finally {
    body.release();
    await pendingA;
    fixture.runtime.invalidate();
  }
});

test('B does not adopt connected-service or OAuth-flow values from unscoped legacy sessionStorage', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-cache-owner-B', 43));
  const accountA = pfunctionSource.healthyAccount('fixture-cache-a@example.test', 'fixture-cache-profile-A');
  const dataA = {
    fixtureMarker: 'fixture-cache-owner-A-private-account',
    accounts: [accountA],
    slack: { connected: false },
    macosNative: null,
  };
  const flowA = {
    flowId: 'fixture-cache-flow-A', provider: 'google', email: accountA.email, profileId: accountA.profileId,
    status: 'pending', updatedAt: '2026-10-01T00:00:00.000Z',
  };
  const session = pfunctionSource.makeSessionStorage({
    [CONNECTED_CACHE_KEY]: JSON.stringify({ savedAt: Date.now(), data: dataA }),
    [FLOW_CACHE_KEY]: JSON.stringify({ [flowA.flowId]: flowA }),
  });
  fixture.window.sessionStorage = session.storage;
  const dataB = {
    fixtureMarker: 'fixture-owner-B-current-account',
    accounts: [pfunctionSource.healthyAccount('fixture-b@example.test', 'fixture-profile-B')],
    slack: { connected: false },
    macosNative: null,
  };
  const body = pfunctionSource.heldResponseJson(dataB);
  const renders = [];
  let services;
  services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async url => {
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      if (new URL(url, fixture.window.location.origin).pathname === '/api/memda/gws/accounts') return body.response;
      throw new Error(`unexpected fixture-only GWS request: ${url}`);
    },
    render: (renderContext, data) => {
      const account = data.accounts && data.accounts[0];
      const flow = account ? services.lifetime.latestFlow(renderContext, account) : null;
      renders.push({ marker: data.fixtureMarker, email: account && account.email, flowId: flow && flow.flowId });
    },
  });

  let pendingB = null;
  try {
    const leaseB = await fixture.runtime.prepare();
    assert.ok(leaseB && fixture.access.capture() === leaseB, 'the page is prepared under genuine owner B scope');
    pendingB = services.lifetime.loadConnectedServices();
    await pfunctionSource.requireHeldBody(body, pendingB, 'B must proceed to a current fetch after ignoring raw fixture A cache');

    assert.equal(fixture.access.storageFor(leaseB).getItem(CONNECTED_CACHE_KEY), null,
      'raw A cache bytes are not adopted into B scoped storage');
    assert.equal(renders.some(render => render.marker === dataA.fixtureMarker || render.flowId === flowA.flowId), false,
      'neither raw A account data nor its sessionStorage flow is rendered for B');
    assert.deepEqual(session.reads, [], 'B does not read old unscoped connected-service or flow keys');

    body.release();
    const resultB = await pendingB;
    assert.equal(resultB.fixtureMarker, dataB.fixtureMarker, 'the current private fetch still populates B');
    assert.equal(renders.at(-1).marker, dataB.fixtureMarker);
    assert.deepEqual(session.writes, [], 'connected-service and flow state stay in B scoped storage');
  } finally {
    body.release();
    if (pendingB) await pendingB;
    fixture.runtime.invalidate();
  }
});

test('connected-service scoped cache keeps its exact ten-minute lifetime', async () => {
  let now = 1000000;
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-cache-ttl-owner', 47));
  const savedAt = now;
  const oldData = { fixtureMarker: 'fixture-scoped-cache-data', accounts: [] };
  const currentData = { fixtureMarker: 'fixture-current-fetch-data', accounts: [] };
  const rendersAtLimit = [];
  const rendersExpired = [];

  try {
    const lease = await fixture.runtime.prepare();
    const privateStorage = fixture.access.storageFor(lease);
    privateStorage.setItem(CONNECTED_CACHE_KEY, JSON.stringify({ savedAt, data: oldData }));
    now += S.SESSION_CACHE_MAX_AGE_MS;
    const atLimit = pfunctionSource.createConnectedServicesContext({
      fixture,
      now: () => now,
      fetch: async () => { throw new Error('fixture refresh unavailable'); },
      render: (_context, data, options) => rendersAtLimit.push({ marker: data.fixtureMarker, options }),
    });
    assert.equal((await atLimit.lifetime.loadConnectedServices()).fixtureMarker, oldData.fixtureMarker,
      'the scoped cache remains usable at exactly ten minutes');
    assert.equal(rendersAtLimit[0].marker, oldData.fixtureMarker);
    assert.equal(rendersAtLimit[0].options.savedAt, savedAt);

    now += 1;
    const afterLimit = pfunctionSource.createConnectedServicesContext({
      fixture,
      now: () => now,
      fetch: async url => {
        if (String(url).includes('summary=1')) throw new Error('fixture summary unavailable');
        return new Response(JSON.stringify(currentData), { status: 200 });
      },
      render: (_context, data) => rendersExpired.push(data.fixtureMarker),
    });
    assert.equal((await afterLimit.lifetime.loadConnectedServices()).fixtureMarker, currentData.fixtureMarker);
    assert.equal(rendersExpired.includes(oldData.fixtureMarker), false,
      'the expired scoped value is not rendered after the TTL boundary');
    assert.equal(rendersExpired.at(-1), currentData.fixtureMarker);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('newer same-owner connected-service load wins over the held older response', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-same-owner', 48));
  const oldData = { fixtureMarker: 'fixture-old-load', accounts: [] };
  const newData = { fixtureMarker: 'fixture-new-load', accounts: [] };
  const oldBody = pfunctionSource.heldResponseJson(oldData);
  const renders = [];
  let fullRequests = 0;
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async url => {
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      fullRequests += 1;
      return fullRequests === 1 ? oldBody.response : new Response(JSON.stringify(newData), { status: 200 });
    },
    render: (_context, data) => renders.push(data.fixtureMarker),
  });
  let older = null;

  try {
    assert.ok(await fixture.runtime.prepare());
    older = services.lifetime.loadConnectedServices();
    await pfunctionSource.requireHeldBody(oldBody, older, 'the older same-owner request reaches native Response.json');
    const newer = services.lifetime.loadConnectedServices();
    assert.equal((await newer).fixtureMarker, newData.fixtureMarker);
    oldBody.release();
    assert.equal((await older).fixtureMarker, newData.fixtureMarker,
      'an obsolete operation returns only the newer same-owner cache value');
    assert.deepEqual(renders, [newData.fixtureMarker]);
  } finally {
    oldBody.release();
    if (older) await older;
    fixture.runtime.invalidate();
  }
});

test('a detached same-owner profile button cannot dispatch from an obsolete rendered view', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-detached-button', 49));
  const requests = [];
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ ok: true, flowId: 'fixture-detached-flow' }), { status: 200 });
    },
  });
  const buttonA = { textContent: 'Reconnect', disabled: false };
  const buttonB = { textContent: 'Reconnect', disabled: false };
  const container = { contains: node => node === buttonB };
  try {
    assert.ok(await fixture.runtime.prepare());
    const viewA = services.lifetime.begin('fixture-view');
    services.lifetime.trackView(viewA, { container });
    services.lifetime.bindControl(viewA, buttonA);
    const viewB = services.lifetime.begin('fixture-view');
    services.lifetime.trackView(viewB, { container, addBtn: buttonB });
    services.lifetime.bindControl(viewB, buttonB);

    assert.equal(await services.lifetime.reauthGoogleAccount(
      'fixture-a@example.test', 'fixture-profile-A', viewA, buttonA,
    ), false);
    assert.deepEqual(requests, [], 'a stale same-lease view cannot dispatch an action');
    services.lifetime.finish(viewA);
    services.lifetime.finish(viewB);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('overlapping poll ticks complete once and release the completed flow context', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-overlap-poll', 50));
  const pollBodies = [
    pfunctionSource.heldResponseJson({ flowId: 'fixture-overlap-flow', status: 'complete', email: 'fixture@example.test' }),
    pfunctionSource.heldResponseJson({ flowId: 'fixture-overlap-flow', status: 'complete', email: 'fixture@example.test' }),
  ];
  const requests = [];
  const toasts = [];
  class FixtureAbortController {
    constructor() { this.signal = { aborted: false }; }
    abort() { this.signal.aborted = true; }
  }
  let pollCount = 0;
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    AbortController: FixtureAbortController,
    fetch: async (url, options) => {
      requests.push({ url: String(url), options });
      if (url === '/api/memda/gws/accounts/add') return new Response(JSON.stringify({ ok: true, flowId: 'fixture-overlap-flow' }));
      if (String(url).includes('/api/memda/gws/accounts/poll/')) return pollBodies[pollCount++].response;
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      if (url === '/api/memda/gws/accounts') return new Response(JSON.stringify({ accounts: [] }));
      throw new Error(`unexpected fixture request: ${url}`);
    },
    setupToast: (...args) => toasts.push(args),
  });
  try {
    assert.ok(await fixture.runtime.prepare());
    const view = services.lifetime.begin('fixture-view');
    assert.equal(await services.lifetime.addGoogleAccount('fixture-profile', view), true);
    const callback = Array.from(services.intervals.values())[0]?.callback;
    assert.equal(typeof callback, 'function');
    const tickA = callback();
    const tickB = callback();
    await Promise.all([
      pfunctionSource.requireHeldBody(pollBodies[0], tickA, 'first overlapping poll reaches its held JSON body'),
      pfunctionSource.requireHeldBody(pollBodies[1], tickB, 'second overlapping poll reaches its held JSON body'),
    ]);
    pollBodies.forEach(body => body.release());
    await Promise.all([tickA, tickB]);

    const terminalToasts = toasts.filter(args => args[0] === 'Connected fixture@example.test');
    assert.equal(terminalToasts.length, 1, 'a terminal flow has one completion effect');
    const pollsAfterCompletion = requests.filter(request => request.url.includes('/poll/')).length;
    await callback();
    assert.equal(requests.filter(request => request.url.includes('/poll/')).length, pollsAfterCompletion,
      'the timer callback cannot dispatch again after terminal completion');
    assert.equal(services.intervals.size, 0);
    assert.equal(requests[0].options.signal.aborted, true, 'terminal completion releases and aborts the flow context');
  } finally {
    pollBodies.forEach(body => body.release());
    fixture.runtime.invalidate();
  }
});

test('the 300th add-flow poll timeout leaves the button enabled for retry', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-poll-timeout', 51));
  let pollCount = 0;
  const button = { textContent: '+ Add Google Account', disabled: false };
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async url => {
      if (url === '/api/memda/gws/accounts/add') return new Response(JSON.stringify({ ok: true, flowId: 'fixture-timeout-flow' }));
      if (String(url).includes('/api/memda/gws/accounts/poll/')) { pollCount += 1; return new Response(JSON.stringify({ status: 'pending' })); }
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      if (url === '/api/memda/gws/accounts') return new Response(JSON.stringify({ accounts: [] }));
      throw new Error(`unexpected fixture request: ${url}`);
    },
  });
  try {
    assert.ok(await fixture.runtime.prepare());
    const view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [button]);
    assert.equal(await services.lifetime.addGoogleAccount('fixture-profile', view, button), true);
    const callback = Array.from(services.intervals.values())[0]?.callback;
    for (let index = 0; index < 301; index += 1) await callback();
    assert.equal(pollCount, 301);
    assert.equal(button.disabled, false, 'timeout preserves retry affordance');
    assert.match(button.textContent, /Timed out — try again/);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('retiring owner A does not clear owner B view when both render the same object', async () => {
  const fixtureA = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-view-owner-A', 49));
  const fixtureB = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-view-owner-B', 50));
  const sharedData = { fixtureMarker: 'shared-fixture-account', accounts: [] };
  const container = { owner: null, value: null };
  const clearCalls = [];
  let activeAccess = fixtureA.access;
  let activeToken = 'fixture-view-token-A';
  let services;
  services = pfunctionSource.createConnectedServicesContext({
    fixture: fixtureA,
    getAccess: () => activeAccess,
    getToken: () => activeToken,
    fetch: async url => {
      if (String(url).includes('summary=1')) throw new Error('fixture summary unavailable');
      const response = new Response(JSON.stringify(sharedData), { status: 200 });
      response.json = async () => sharedData;
      return response;
    },
    render: (context, data) => {
      container.owner = context;
      container.value = data;
      services.lifetime.trackView(context, { container });
    },
    clearView: view => {
      clearCalls.push(view.context);
      view.container.value = null;
    },
  });

  try {
    assert.ok(await fixtureA.runtime.prepare());
    assert.ok(await fixtureB.runtime.prepare());
    activeAccess = fixtureA.access;
    activeToken = 'fixture-view-token-A';
    assert.equal((await services.lifetime.loadConnectedServices()).fixtureMarker, sharedData.fixtureMarker);
    const viewA = container.owner;

    activeAccess = fixtureB.access;
    activeToken = 'fixture-view-token-B';
    assert.equal((await services.lifetime.loadConnectedServices()).fixtureMarker, sharedData.fixtureMarker);
    const viewB = container.owner;
    assert.notEqual(viewA, viewB);
    assert.equal(container.value, sharedData);

    fixtureA.runtime.invalidate();

    assert.equal(container.owner, viewB);
    assert.equal(container.value, sharedData, 'A retirement cannot erase an aliased value rendered by B');
    assert.deepEqual(clearCalls, [], 'A retirement does not clear or rerender B’s shared container');
  } finally {
    fixtureA.runtime.invalidate();
    fixtureB.runtime.invalidate();
  }
});

test('old SSE owner cannot remember a flow or schedule refresh after B prepares', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-sse-owner-A', 51));
  let stream;
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    eventSource: class extends S.FixtureEventSource {
      constructor(url) { super(url); stream = this; }
    },
    fetch: async () => { throw new Error('unexpected fixture service fetch'); },
  });
  const timeoutsBefore = services.timeouts.size;

  try {
    const leaseA = await fixture.runtime.prepare();
    assert.equal(await services.lifetime.ensureStream(), true);
    assert.equal(stream.url, '/api/memda/gws/accounts/stream');
    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-sse-owner-B', 52);
    await stream.handlers.get('auth_flow')({ data: JSON.stringify({
      flowId: 'fixture-sse-flow-A', provider: 'google', email: 'fixture-a@example.test', status: 'complete',
    }) });

    assert.equal(stream.closed, 1, 'the captured A EventSource closes when A retires');
    assert.equal(services.timeouts.size, timeoutsBefore, 'the stale A event schedules no refresh timer');
    const storageB = fixture.access.storageFor(leaseB);
    assert.equal(storageB.getItem(FLOW_CACHE_KEY), null, 'the retired event does not write a flow into B storage');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('held owner A add-flow response cannot register a flow or start polling for B', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-add-owner-A', 54));
  const addBody = pfunctionSource.heldResponseJson({ ok: true, flowId: 'fixture-add-flow-A' });
  const requests = [];
  const toasts = [];
  const buttonA = { textContent: 'Add account', disabled: false };
  const buttonB = { textContent: 'Add account', disabled: false };
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    AbortController: null,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url === '/api/memda/gws/accounts/add') return addBody.response;
      throw new Error(`stale fixture flow must not dispatch another request: ${url}`);
    },
    setupToast: (...args) => toasts.push(args),
    toastOAuthNotice: (...args) => toasts.push(args),
  });
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  pfunctionSource.trackFixtureControls(services.lifetime, viewA, [buttonA]);
  const addA = services.lifetime.addGoogleAccount('fixture-profile-A', viewA, buttonA);

  try {
    await pfunctionSource.requireHeldBody(addBody, addA, 'actual addGoogleAccount must reach the returned native flow body');
    assert.deepEqual(requests.map(request => request.url), ['/api/memda/gws/accounts/add']);
    assert.equal(buttonA.disabled, true);
    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-add-owner-B', 55);
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [buttonB]);
    const buttonBSnapshot = { textContent: buttonB.textContent, disabled: buttonB.disabled };
    addBody.release();
    assert.equal(await addA, false);
    assert.deepEqual(requests.map(request => request.url), ['/api/memda/gws/accounts/add']);
    assert.deepEqual(toasts, [], 'A does not toast a flow returned after retirement');
    assert.equal(services.intervals.size, 0, 'A does not start the 2-second flow poll under B');
    assert.deepEqual(buttonBSnapshot, { textContent: 'Add account', disabled: false });
    assert.equal(fixture.access.storageFor(leaseB).getItem(FLOW_CACHE_KEY), null);
    services.lifetime.finish(viewB);
  } finally {
    addBody.release();
    await addA;
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});

test('current fixture add-flow keeps its 2-second poll and completion refresh', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-add-current-owner', 56));
  const requests = [];
  const toasts = [];
  const button = { textContent: 'Add account', disabled: false };
  const currentData = { accounts: [pfunctionSource.healthyAccount('fixture-current@example.test', 'fixture-profile-current')], slack: { connected: false } };
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url === '/api/memda/gws/accounts/add') {
        return new Response(JSON.stringify({ ok: true, flowId: 'fixture-current-flow' }), { status: 200 });
      }
      if (url === '/api/memda/gws/accounts/poll/fixture-current-flow') {
        return new Response(JSON.stringify({ flowId: 'fixture-current-flow', status: 'complete', email: 'fixture-current@example.test' }), { status: 200 });
      }
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      return new Response(JSON.stringify(currentData), { status: 200 });
    },
    setupToast: (...args) => toasts.push(args),
    toastOAuthNotice() {},
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    const view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [button]);
    assert.equal(await services.lifetime.addGoogleAccount('fixture-profile-current', view, button), true);
    const poll = Array.from(services.intervals.values())[0];
    assert.ok(poll);
    assert.equal(poll.ms, 2000);
    await poll.callback();
    assert.deepEqual(requests.map(request => request.url), [
      '/api/memda/gws/accounts/add',
      '/api/memda/gws/accounts/poll/fixture-current-flow',
      '/api/memda/gws/accounts?summary=1',
      '/api/memda/gws/accounts',
    ]);
    assert.deepEqual(toasts, [['Connected fixture-current@example.test']]);
    assert.deepEqual(button, { textContent: 'Add account', disabled: false });
    assert.equal(services.intervals.size, 0, 'completion clears the current fixture poll');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('held owner A reauth poll cannot toast, refresh or finalize B after replacement', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-reauth-owner-A', 57));
  const pollBody = pfunctionSource.heldResponseJson({
    flowId: 'fixture-reauth-flow-A', status: 'complete', email: 'fixture-a@example.test',
  });
  const requests = [];
  const toasts = [];
  const buttonA = { textContent: 'Reconnect', disabled: false };
  const buttonB = { textContent: 'Reconnect', disabled: false };
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url === '/api/memda/gws/accounts/reauth') {
        return new Response(JSON.stringify({ ok: true, flowId: 'fixture-reauth-flow-A' }), { status: 200 });
      }
      if (url === '/api/memda/gws/accounts/poll/fixture-reauth-flow-A') return pollBody.response;
      throw new Error(`A reauth must not dispatch after B prepares: ${url}`);
    },
    setupToast: (...args) => toasts.push(args),
  });
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  pfunctionSource.trackFixtureControls(services.lifetime, viewA, [buttonA]);
  const reauthA = services.lifetime.reauthGoogleAccount('fixture-a@example.test', 'fixture-profile-A', viewA, buttonA);

  try {
    assert.equal(await reauthA, true);
    assert.equal(requests[0].url, '/api/memda/gws/accounts/reauth');
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      email: 'fixture-a@example.test', profileId: 'fixture-profile-A',
    });
    const poll = Array.from(services.intervals.values())[0];
    assert.ok(poll);
    const pollOperation = poll.callback();
    await pfunctionSource.requireHeldBody(pollBody, pollOperation, 'reauth poll reaches the held native response body');

    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-reauth-owner-B', 58);
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [buttonB]);
    const toastsBeforeRelease = toasts.slice();
    const buttonBSnapshot = { textContent: buttonB.textContent, disabled: buttonB.disabled };
    const requestCountBeforeRelease = requests.length;
    pollBody.release();
    await pollOperation;

    assert.deepEqual(toasts, toastsBeforeRelease, 'the late A completion emits no result toast for B');
    assert.equal(requests.length, requestCountBeforeRelease, 'A completion does not fetch or refresh under B');
    assert.deepEqual(buttonB, buttonBSnapshot, 'A finalization cannot alter B replacement controls');
    assert.equal(services.intervals.size, 0, 'retirement cancels the owner A poll');
    assert.equal(fixture.access.storageFor(leaseB).getItem(FLOW_CACHE_KEY), null,
      'A completion never stores its flow under B');
    services.lifetime.finish(viewB);
  } finally {
    pollBody.release();
    fixture.runtime.invalidate();
  }
});

test('concurrent same-owner stream starts reuse the stream after gated verification', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-stream-race', 52));
  const rawAccess = fixture.access;
  let calls = 0;
  let bothResolve;
  let releaseResolve;
  const bothEntered = new Promise(resolve => { bothResolve = resolve; });
  const verifyGate = new Promise(resolve => { releaseResolve = resolve; });
  const access = {
    capture: () => rawAccess.capture(),
    isCurrent: lease => rawAccess.isCurrent(lease),
    verifyCurrent: async lease => {
      calls += 1;
      if (calls === 2) bothResolve();
      await verifyGate;
      return rawAccess.verifyCurrent(lease);
    },
    registerDisposer: (lease, dispose) => rawAccess.registerDisposer(lease, dispose),
    storageFor: lease => rawAccess.storageFor(lease),
  };
  const streams = [];
  class CountingEventSource extends S.FixtureEventSource {
    constructor(url) { super(url); streams.push(this); }
  }
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    getAccess: () => access,
    eventSource: CountingEventSource,
  });
  try {
    assert.ok(await fixture.runtime.prepare());
    const first = services.lifetime.ensureStream();
    const second = services.lifetime.ensureStream();
    await bothEntered;
    releaseResolve();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(streams.length, 1, 'same-owner concurrent stream starts keep one original-owner EventSource');
    fixture.runtime.invalidate();
    assert.equal(streams[0].closed, 1, 'the single retained stream closes at lease retirement');
  } finally {
    releaseResolve();
    fixture.runtime.invalidate();
  }
});

test('one lease registers one disposer and cleanup continues when reporters and resources throw', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-cleanup-owner', 53));
  const rawAccess = fixture.access;
  let registrations = 0;
  fixture.access = {
    capture: () => rawAccess.capture(),
    isCurrent: lease => rawAccess.isCurrent(lease),
    verifyCurrent: lease => rawAccess.verifyCurrent(lease),
    storageFor: lease => rawAccess.storageFor(lease),
    registerDisposer: (lease, dispose) => { registrations += 1; return rawAccess.registerDisposer(lease, dispose); },
  };
  let closeCalls = 0;
  let clearTimeoutCalls = 0;
  let reporterCalls = 0;
  const reporterValues = [];
  class ThrowingEventSource extends S.FixtureEventSource {
    close() { closeCalls += 1; throw new Error('fixture close failed'); }
  }
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    eventSource: ThrowingEventSource,
    clearTimeout: () => { clearTimeoutCalls += 1; throw new Error('fixture clear failed'); },
    onDisposeError: phase => {
      reporterCalls += 1;
      reporterValues.push(phase);
      throw new Error('fixture observer failed');
    },
  });

  try {
    assert.ok(await fixture.runtime.prepare());
    await services.lifetime.ensureStream();
    await services.lifetime.loadConnectedServices();
    assert.equal(registrations, 1, 'all operations share one retirement disposer for this lease');
    await services.lifetime.scheduleRefresh();
    fixture.runtime.invalidate();
    assert.equal(closeCalls, 1);
    assert.equal(clearTimeoutCalls, 1, 'a throwing stream close does not skip timer cleanup');
    assert.equal(reporterCalls, 2, 'reporter failures do not stop later cleanup');
    assert.deepEqual(reporterValues, ['resource-dispose', 'resource-dispose'],
      'cleanup diagnostics expose only bounded-category phase labels, never raw errors');
  } finally {
    fixture.runtime.invalidate();
  }
});

test('saveGoogleProfileSource silences owner A completion after genuine owner B prepares', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-save-owner-A', 44));
  const formA = pfunctionSource.saveForm('Fixture A source', 'fixture-config-A');
  const formB = pfunctionSource.saveForm('Fixture B source', 'fixture-config-B');
  const toasts = [];
  const requestRecords = [];
  const body = pfunctionSource.heldResponseJson({ profile: { label: 'Fixture A source' } });
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    fetch: async (url, options) => {
      requestRecords.push({ url, options });
      if (url === '/api/memda/gws/profiles/add') return body.response;
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      if (url === '/api/memda/gws/accounts') return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
      throw new Error(`unexpected fixture-only profile save request: ${url}`);
    },
    setupToast: (...args) => toasts.push(args),
  });
  const leaseA = await fixture.runtime.prepare();
  assert.ok(leaseA && fixture.access.capture() === leaseA);
  const viewA = services.lifetime.begin('fixture-view');
  pfunctionSource.trackFixtureControls(services.lifetime, viewA, [formA.saveButton]);
  const saveA = services.lifetime.saveGoogleProfileSource(viewA, formA.saveButton, {
    label: 'Fixture A source', configDir: 'fixture-config-A', binary: 'gws', keyringBackend: 'auto',
  });

  try {
    await pfunctionSource.requireHeldBody(body, saveA, 'actual saveGoogleProfileSource must reach the held POST response body');
    assert.deepEqual(requestRecords.map(record => record.url), ['/api/memda/gws/profiles/add']);
    assert.equal(requestRecords[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(requestRecords[0].options.body), {
      label: 'Fixture A source', configDir: 'fixture-config-A', binary: 'gws', keyringBackend: 'auto',
    });
    assert.deepEqual(formA.snapshot(), { textContent: 'Saving...', disabled: true });

    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-save-owner-B', 45);
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [formB.saveButton]);
    const formBSnapshot = formB.snapshot();
    const aWritesBeforeRelease = formA.writes.length;
    body.release();
    await saveA;

    assert.deepEqual(toasts, [], 'A does not toast success or failure after B prepares');
    assert.deepEqual(requestRecords.map(record => record.url), ['/api/memda/gws/profiles/add'],
      'A does not reload B connected-service state');
    assert.deepEqual(formB.snapshot(), formBSnapshot, 'A does not alter B replacement controls');
    assert.equal(formA.writes.length, aWritesBeforeRelease, 'A does not run stale button finalization');
    assert.equal(fixture.access.capture(), leaseB);
    services.lifetime.finish(viewB);
  } finally {
    body.release();
    await saveA;
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});

test('actual source-save wrapper rejects a detached same-owner control before reading the form', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-detached-save', 59));
  const oldForm = pfunctionSource.saveForm('Old source', 'old-config');
  const newForm = pfunctionSource.saveForm('Current source', 'current-config');
  const sourceDocument = pfunctionSource.createSourceFormDocument({
    label: 'Old source', configDir: 'old-config', binary: 'gws', keyringBackend: 'auto',
  });
  const requests = [];
  const toasts = [];
  const container = { contains: node => node === newForm.saveButton };
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    document: sourceDocument.document,
    fetch: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ profile: { label: 'Old source' } }), { status: 200 });
    },
    readProfileSourceForm: () => pfunctionSource.readSourceFormFixture(sourceDocument.document),
    setupToast: (...args) => toasts.push(args),
  });
  const saveThroughActualWrapper = pfunctionSource.sourceSlicedSaveWrapper(services, sourceDocument.document);
  try {
    assert.ok(await fixture.runtime.prepare());
    const viewA = services.lifetime.begin('fixture-view');
    services.lifetime.trackView(viewA, { container });
    services.lifetime.bindControl(viewA, oldForm.saveButton);
    const viewB = services.lifetime.begin('fixture-view');
    services.lifetime.trackView(viewB, { container });
    services.lifetime.bindControl(viewB, newForm.saveButton);

    assert.equal(await saveThroughActualWrapper(viewA, oldForm.saveButton), false);
    assert.deepEqual(sourceDocument.reads, [], 'the actual setup wrapper does not read current form controls before ownership is checked');
    assert.deepEqual(requests, [], 'obsolete action does not dispatch the private source mutation');
    assert.deepEqual(toasts, [], 'obsolete action has no user-visible completion effects');
    assert.deepEqual(newForm.snapshot(), { textContent: 'Save source', disabled: false });
    services.lifetime.finish(viewA);
    services.lifetime.finish(viewB);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('actual source-save wrapper rejects replaced Root identity before reading fields without B preparation', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-save-identity-A', 60));
  const sourceDocument = pfunctionSource.createSourceFormDocument({
    label: 'Fixture A source', configDir: 'fixture-a-config', binary: 'gws', keyringBackend: 'auto',
  });
  const buttonA = pfunctionSource.saveForm('Fixture A source', 'fixture-a-config').saveButton;
  const requests = [];
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    document: sourceDocument.document,
    fetch: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({ profile: { label: 'Fixture A source' } }), { status: 200 });
    },
    readProfileSourceForm: () => pfunctionSource.readSourceFormFixture(sourceDocument.document),
  });
  const saveThroughActualWrapper = pfunctionSource.sourceSlicedSaveWrapper(services, sourceDocument.document);
  try {
    const leaseA = await fixture.runtime.prepare();
    const viewA = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewA, [buttonA]);

    fixture.setAuth(pfunctionSource.ownerAuth('fixture-gws-save-identity-B', 61));
    assert.equal(await fixture.access.verifyCurrent(leaseA), false);
    assert.equal(fixture.access.capture(), null, 'the old lease retires and B is deliberately not prepared');

    assert.equal(await saveThroughActualWrapper(viewA, buttonA), false);
    assert.deepEqual(sourceDocument.reads, [], 'the old continuation cannot read replacement document fields');
    assert.deepEqual(requests, [], 'no source mutation is dispatched under an unprepared owner B');
    assert.equal(services.lifetime.isCurrent(viewA), false);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('current saveGoogleProfileSource keeps the fixture-only success flow', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-save-current-owner', 46));
  const form = pfunctionSource.saveForm('Current fixture source', 'current-fixture-config');
  const sourceDocument = pfunctionSource.createSourceFormDocument({
    label: ' Current fixture source ', configDir: ' current-fixture-config ', binary: '  ', keyringBackend: 'system',
  });
  const toasts = [];
  const requestRecords = [];
  const currentData = { accounts: [], slack: { connected: false }, macosNative: null };
  const services = pfunctionSource.createConnectedServicesContext({
    fixture,
    document: sourceDocument.document,
    readProfileSourceForm: () => pfunctionSource.readSourceFormFixture(sourceDocument.document),
    fetch: async (url, options) => {
      requestRecords.push({ url, options });
      if (url === '/api/memda/gws/profiles/add') {
        return new Response(JSON.stringify({ profile: { label: 'Current fixture source' } }), { status: 200 });
      }
      if (url.includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      return new Response(JSON.stringify(currentData), { status: 200 });
    },
    setupToast: (...args) => toasts.push(args),
  });
  const saveThroughActualWrapper = pfunctionSource.sourceSlicedSaveWrapper(services, sourceDocument.document);

  try {
    assert.ok(await fixture.runtime.prepare());
    const view = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, view, [form.saveButton]);
    const result = await saveThroughActualWrapper(view, form.saveButton);
    assert.equal(result, true);
    assert.deepEqual(sourceDocument.reads, [
      'setup-gws-profile-label', 'setup-gws-profile-config-dir',
      'setup-gws-profile-binary', 'setup-gws-profile-keyring',
    ], 'current action reads the fixture fields only after the lifetime accepts the original control');
    assert.deepEqual(requestRecords[0], {
      url: '/api/memda/gws/profiles/add',
      options: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Current fixture source', configDir: 'current-fixture-config', binary: 'gws', keyringBackend: 'system',
        }),
        signal: requestRecords[0].options.signal,
      },
    });
    assert.deepEqual(toasts, [['Saved Current fixture source']]);
    assert.ok(requestRecords.some(record => record.url === '/api/memda/gws/accounts'),
      'the current save refreshes the current fixture services result');
    assert.deepEqual(form.snapshot(), { textContent: 'Save source', disabled: false });
    services.lifetime.finish(view);
  } finally {
    fixture.runtime.invalidate();
  }
});

test('stale OAuth success cannot clear reused B form controls or publish completion', async () => {
  const fixture = pfunctionSource.createOwnerRuntime(pfunctionSource.ownerAuth('fixture-gws-oauth-owner-A', 62));
  const body = pfunctionSource.heldResponseJson({ profile: { label: 'Fixture A client' } });
  const ui = pfunctionSource.accountActionFixture({ fixture, fetch: async () => body.response });
  const services = ui.services;
  const leaseA = await fixture.runtime.prepare();
  const viewA = services.lifetime.begin('fixture-view');
  let saveA;

  try {
    saveA = ui.actions.saveGoogleOAuthClient();
    pfunctionSource.trackFixtureControls(services.lifetime, viewA, [ui.fields['setup-gws-client-save-btn']]);
    await pfunctionSource.requireHeldBody(body, saveA, 'actual OAuth handler reaches the held native response body');
    const mutationRequests = ui.calls.fetch.filter(([url]) => url === '/api/memda/gws/profiles/add');
    assert.deepEqual(mutationRequests.map(([url]) => url), ['/api/memda/gws/profiles/add']);
    const payload = JSON.parse(mutationRequests[0][1].body);
    assert.ok(payload.label === 'Fixture OAuth client'
      && payload.clientSecretJson === '{"type":"fixture-secret"}'
      && JSON.stringify(payload.suggestedDomains) === JSON.stringify(['example.test', 'fixture.test']),
    'OAuth mutation keeps the expected fixture-only payload');
    const leaseB = await pfunctionSource.replaceOwner(fixture, leaseA, 'fixture-gws-oauth-owner-B', 63);
    const buttonB = ui.fields['setup-gws-client-save-btn'];
    const secretB = ui.fields['setup-gws-client-json'];
    buttonB.textContent = 'B is saving';
    buttonB.disabled = true;
    const viewB = services.lifetime.begin('fixture-view');
    pfunctionSource.trackFixtureControls(services.lifetime, viewB, [buttonB]);
    secretB.value = '{"type":"fixture-B-secret"}';
    const buttonSnapshot = { textContent: buttonB.textContent, disabled: buttonB.disabled };
    body.release();
    await saveA;

    assert.deepEqual(ui.calls.toasts, [], 'retired A does not publish success');
    assert.deepEqual(ui.calls.serviceFetch, [], 'retired A does not reload connected services');
    assert.ok(secretB.value === '{"type":"fixture-B-secret"}', 'A does not clear the reused B secret field');
    assert.deepEqual({ textContent: buttonB.textContent, disabled: buttonB.disabled }, buttonSnapshot,
      'A does not finalize the reused B button');
    assert.equal(fixture.access.capture(), leaseB);
    services.lifetime.finish(viewB);
  } finally {
    body.release();
    if (saveA) await saveA;
    services.lifetime.finish(viewA);
    fixture.runtime.invalidate();
  }
});