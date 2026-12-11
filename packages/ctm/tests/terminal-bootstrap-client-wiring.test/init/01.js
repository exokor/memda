// @test-inputs: ../../../public/index.html ../../../public/js/prompts.js ../../../public/js/terminal/runtime-12.js ../../../public/js/terminal/runtime-12-b.js ../../../public/js/index/
'use strict';
const S = require('../state');
const createRoot = require('../parts/01-create-root');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');







{ const __split_t = require('../../helpers/dashboard-client-source'); S.readDashboardClientSource = __split_t.readDashboardClientSource; }
{ const __split_t = require('../../../bin/dashboard-client-source'); S.functionSpans = __split_t.functionSpans; }
{ const __split_t = require('../../../../../tools/source-slice'); S.maskStringsAndComments = __split_t.maskStringsAndComments; }
S.PromptOutbox = require('../../../public/js/prompt-outbox');
S.PromptSubmissionClient = require('../../../public/js/prompt-submission-client');
S.PrivateStateScope = require('../../../public/js/private-state-scope');
S.RootPrivateStateRuntime = require('../../../public/js/root-private-state-runtime');
S.RootDraftLifetime = require('../../../public/js/root-draft-lifetime');
S.RootProfileActions = require('../../../public/js/root-profile-actions');
S.ConversationTurnCards = require('../../../public/js/conversation-turn-cards');
S.TerminalAttachmentDraft = require('../../../public/js/terminal-attachment-draft');
// The pre-clear beacon's new facts
// are produced by the real client module and forwarded by the real client-diag handler -- both
// required here (not sliced/stubbed) so the wiring tests exercise the actual production pair.
S.TerminalBootstrapClient = require('../../../public/js/terminal-bootstrap-client');
{ const __split_t = require('../../../lib/client-diag-handler'); S.createClientDiagHandler = __split_t.createClientDiagHandler; }
{ const __split_t = require('node:crypto'); S.webcrypto = __split_t.webcrypto; }

S.rawHtml = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'index.html'), 'utf8');
S.promptSource = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
S.runtime12Source = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-12.js'), 'utf8')
  + fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-12-b.js'), 'utf8');
S.html = S.readDashboardClientSource(path.join(S.__dirname, '..'));
S.openPromptWrapperSource = S.functionSpans(S.promptSource).find(span => span.name === 'openPrompt')?.text;
S.openPromptGenerationSource = S.functionSpans(S.promptSource).find(span => span.name === 'getOpenPromptGeneration')?.text;
assert.ok(S.openPromptWrapperSource, 'the actual PE.openPrompt wrapper is present in prompts.js');
assert.ok(S.openPromptGenerationSource, 'the actual PE open-generation getter is present in prompts.js');

test('Review overflow owner callbacks stop stale hydration after the shared renderer response', async () => {
  const previousDocument = global.document;
  const previousFetch = global.fetch;
  let current = true;
  let fetches = 0;
  let bodyParses = 0;
  let hydrated = 0;
  let verified = 0;
  let releaseResponse;
  const host = { querySelector: () => null, appendChild(node) { this.button = node; } };
  const element = { querySelector: () => host, isConnected: true, contains: () => true };
  global.document = { createElement: () => ({ addEventListener(_event, callback) { this.click = callback; } }) };
  global.fetch = async () => {
    fetches += 1;
    return new Promise(resolve => {
      releaseResponse = () => resolve({ ok: true, json: async () => { bodyParses += 1; return { message: { text: 'private stale body' } }; } });
    });
  };
  try {
    S.ConversationTurnCards.attachOverflowLoader(element, { contentOverflow: { sessionId: 'review-owner', messageIndex: 4 } }, {
      isCurrent: () => current,
      verifyCurrent: async () => { verified += 1; return current; },
      hydrate: () => { hydrated += 1; return true; },
    });
    const click = host.button.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetches, 1, 'the actual shared overflow renderer dispatches after owner verification');
    current = false;
    releaseResponse();
    await click;
    assert.equal(verified, 1);
    assert.equal(bodyParses, 0, 'a response for a retired owner is rejected before its body is parsed');
    assert.equal(hydrated, 0, 'a response for a retired owner cannot call Review hydration');
    assert.equal(host.button.textContent, 'Loading full content...', 'a detached stale control receives no failure-state write');
  } finally {
    global.document = previousDocument;
    global.fetch = previousFetch;
  }
});

test('legacy prompt purge error toast has a stable key only while the genuine root owner is current', async () => {
  const { create: createRootReadinessActions } = require('../../../public/js/root-readiness-actions');
  async function run({ retireDuringExecute }) {
    const fixture = createRoot.createRootRuntimeFixture();
    const lease = await fixture.runtime.prepare();
    assert.ok(lease, 'the helper runs under a genuine prepared root lease');
    const access = fixture.runtime.createAccessFacade();
    const toasts = [];
    const values = new Map();
    const actions = createRootReadinessActions({
      getAccess: () => access,
      getToken: () => 'fixture-token',
      fetch: async url => {
        if (url.startsWith('/api/memda/prompt-purge/legacy-migration-intents?')) {
          return { ok: true, json: async () => ({ absent: false, impact: {} }) };
        }
        if (url.startsWith('/api/memda/prompt-purge/legacy-migration?')) {
          if (retireDuringExecute) fixture.runtime.invalidate();
          throw new Error('fixture execute failure');
        }
        throw new Error(`unexpected readiness request: ${url}`);
      },
      confirm: () => true,
      toast: (message, options) => toasts.push({ message, options }),
      publish: (name, value) => values.set(name, value),
      clear: (name, expected) => values.get(name) === expected,
      get: name => values.get(name),
      safeRender() {}, renderMenu() {},
      report() {}, reportTail: () => () => {},
      AbortController,
    });
    await actions.migrateLegacyPromptHistory();
    if (!retireDuringExecute) fixture.runtime.invalidate();
    return toasts;
  }

  assert.deepEqual(await run({ retireDuringExecute: false }), [{
    message: 'fixture execute failure',
    options: { type: 'error', duration: 7000, key: 'legacy-prompt-purge-error' },
  }]);
  assert.deepEqual(await run({ retireDuringExecute: true }), [],
    'a retired root owner cannot publish its error toast');
});

test('Root profile switching lets a held earlier probe publish after a newer click (regression reproduction)', async () => {
  let releaseA;
  const heldA = new Promise(resolve => { releaseA = resolve; });
  const profiles = ['a', 'b'].map(id => ({ id, endpoint: `https://${id}.example.test`, expectedInstanceId: id }));
  const saved = [];
  const navigation = [];
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const access = fixture.runtime.createAccessFacade();
  const context = {
    _rootProfileActions: null,
    _loadClientProfiles: () => profiles,
    _primaryClientProfileEndpoint: profile => profile?.endpoint || '',
    _normalizeClientProfileEndpoints: profile => [{ url: profile.endpoint }],
    _probeClientProfileEndpoint: async endpoint => {
      if (endpoint === profiles[0].endpoint) await heldA;
      const id = endpoint.includes('a.example') ? 'a' : 'b';
      return { ok: true, endpoint, manifest: { instanceId: id } };
    },
    _profileWithProbeResult: profile => profile,
    _upsertClientProfile: profile => { saved.push(profile.id); profiles[profiles.findIndex(item => item.id === profile.id)] = profile; },
    hideInstanceProfileMenu() {}, toast() {},
    window: { CTMRootPrivateAccess: access, CTMRootProfileActions, confirm: () => true, location: {
      origin: 'https://current.example.test', pathname: '/path', search: '?keep=1', hash: '#section',
      assign: url => navigation.push(url),
    } },
  };
  const open = vm.runInNewContext(`let _rootProfileActions = null;\n${createRoot.functionSource('openClientProfile')}\nopenClientProfile`, context);
  const pendingA = open('a');
  await open('b');
  releaseA();
  await pendingA;
  assert.deepEqual(saved, ['b'], 'the stale A continuation must not overwrite the saved profile');
  assert.deepEqual(navigation, ['https://b.example.test/path?keep=1#section'], 'the latest click alone may navigate');
  fixture.runtime.invalidate();
});

test('delayed prompt hash route does not replace a newer prompt route', async () => {
  const h = createRoot.createPromptHashRouteHarness();
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&prompt=7001';
    h.handleHashRoute();
    assert.equal(h.timers[0].delay, 100, 'the extracted handler keeps its original route delay');

    h.location.hash = '#prompts&prompt=7102';
    h.handleHashRoute();
    h.timers[1].callback();
    h.timers[0].callback();

    assert.deepEqual(h.opened, [7102], 'the older route timer must not open A after B became the current URL');
    assert.equal(h.location.hash, '#prompts&prompt=7102');
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('delayed prompt hash route cannot cross a retired Root lease after re-preparation', async () => {
  const h = createRoot.createPromptHashRouteHarness();
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&prompt=7001';
    h.handleHashRoute();
    const originalDelay = h.timers[0].delay;

    h.fixture.runtime.invalidate();
    await h.fixture.runtime.prepare();
    h.timers[0].callback();

    assert.deepEqual(h.opened, [], 'A’s route continuation must retain its original Root lease');
    assert.equal(originalDelay, 100);
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('delayed prompt route opens its captured prompt once while its route and lease stay current', async () => {
  const h = createRoot.createPromptHashRouteHarness();
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&prompt=7001';
    h.handleHashRoute();
    assert.equal(h.getOpenPromptGeneration(), 0, 'initial route scheduling leaves PE open generation at zero');
    assert.equal(h.timers[0].delay, 100);
    h.timers[0].callback();
    assert.deepEqual(h.opened, [7001]);
    assert.equal(h.getOpenPromptGeneration(), 1);
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('hashless saved prompt restore retains the prompt requested when routing started', async () => {
  const h = createRoot.createPromptHashRouteHarness();
  try {
    await h.fixture.runtime.prepare();
    h.state._savedActiveNav = 'prompts';
    h.state._savedActivePrompt = 7001;
    h.location.hash = '';
    h.handleHashRoute();
    h.state._savedActivePrompt = 7102;
    h.timers[0].callback();
    assert.deepEqual(h.opened, [7001], 'saved prompt restore uses the originally requested ID');
    assert.equal(h.timers[0].delay, 200, 'the saved prompt restore delay remains unchanged');
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('saved prompt restore remains current when navTo normalizes a hashless route', async () => {
  const h = createRoot.createPromptHashRouteHarness();
  try {
    await h.fixture.runtime.prepare();
    h.state._savedActiveNav = 'prompts';
    h.state._savedActivePrompt = 7001;
    h.location.hash = '';
    h.handleHashRoute();
    assert.equal(h.location.hash, '#prompts', 'navTo writes the normalized hash before the callback is scheduled');
    assert.equal(h.timers[0].delay, 200);
    h.timers[0].callback();
    assert.deepEqual(h.opened, [7001], 'capturing the hash before navTo would suppress this current route');
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('delayed prompt view route dispatches its captured view after 100ms', async () => {
  const h = createRoot.createPromptHashRouteHarness();
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&view=library';
    h.handleHashRoute();
    assert.equal(h.timers[0].delay, 100);
    h.timers[0].callback();
    assert.deepEqual(h.views, ['library']);
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('pending newer PE.openPrompt supersedes an older route before its URL commits', async () => {
  let settleNewer;
  let currentPromptId = null;
  const heldNewer = new Promise(resolve => { settleNewer = resolve; });
  const h = createRoot.createPromptHashRouteHarness({
    openEditorPrompt(id, openSequence, getOpenSequence) {
      if (id === 7102) return heldNewer.then(() => {
        if (getOpenSequence() === openSequence) {
          currentPromptId = id;
          h.location.hash = '#prompts&prompt=7102';
        }
        return getOpenSequence() === openSequence;
      });
      return Promise.resolve(false);
    },
  });
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&prompt=7001';
    h.handleHashRoute();
    const oldRouteTimer = h.timers[0];

    const openingNewer = h.openPrompt(7102);
    assert.equal(h.getOpenPromptGeneration(), 1, 'the actual PE wrapper advances its existing sequence before awaiting the editor');
    assert.equal(h.location.hash, '#prompts&prompt=7001', 'the newer editor request has not committed its URL yet');

    oldRouteTimer.callback();
    const callsBeforeNewerCommit = h.lowerCalls.map(call => call.id);
    settleNewer();
    await openingNewer;

    assert.deepEqual(callsBeforeNewerCommit, [7102], 'the old route must not enter the editor while 7102 is pending');
    assert.equal(currentPromptId, 7102, 'the newest editor request settles as current');
    assert.equal(h.location.hash, '#prompts&prompt=7102', 'the newer request writes its URL only at result commit');
  } finally {
    settleNewer();
    h.fixture.runtime.invalidate();
  }
});

test('route scheduled before PE loads accepts the actual initial generation zero', async () => {
  const h = createRoot.createPromptHashRouteHarness({ promptEditorInitiallyLoaded: false });
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&prompt=7001';
    h.handleHashRoute();
    assert.equal(h.timers[0].delay, 100);
    assert.equal(h.getOpenPromptGeneration(), null);

    h.attachPromptEditor();
    assert.equal(h.getOpenPromptGeneration(), 0, 'the newly loaded actual PE namespace starts at generation zero');
    h.timers[0].callback();

    assert.deepEqual(h.opened, [7001]);
    assert.equal(h.getOpenPromptGeneration(), 1);
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('deferred prompt route fails closed if PE loads without the generation getter', async () => {
  const h = createRoot.createPromptHashRouteHarness({ promptEditorInitiallyLoaded: false });
  try {
    await h.fixture.runtime.prepare();
    h.location.hash = '#prompts&prompt=7001';
    h.handleHashRoute();
    h.attachPromptEditor({ includeGenerationGetter: false });
    assert.doesNotThrow(() => h.timers[0].callback());
    assert.deepEqual(h.lowerCalls, []);
    assert.deepEqual(h.opened, []);
  } finally {
    h.fixture.runtime.invalidate();
  }
});

test('Root profile actions require the actual current Root lease before probing', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  const profiles = [{ id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }] }];
  let probes = 0;
  const actions = S.RootProfileActions.create({
    getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => profiles,
    primaryEndpoint: profile => profile?.endpoint || '', normalizeEndpoints: profile => profile.endpoints,
    probeEndpoint: async () => { probes += 1; return { ok: true, endpoint: 'https://remote.example.test', manifest: { instanceId: 'remote' } }; },
    profileWithProbeResult: profile => profile, upsertProfile() {}, location: fixture.window.location,
    confirm: () => true, hideMenu() {}, toast() {},
  });
  assert.equal(await actions.open('remote'), false);
  assert.equal(probes, 0);
  fixture.runtime.invalidate();
});

test('Root profile actions stop a held probe after retirement and genuine re-preparation', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const profiles = [{ id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }] }];
  let releaseProbe;
  let enteredProbe;
  const probeEntered = new Promise(resolve => { enteredProbe = resolve; });
  const effects = { saved: 0, confirm: 0, navigated: 0 };
  const actions = S.RootProfileActions.create({
    getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => profiles,
    primaryEndpoint: profile => profile?.endpoint || '', normalizeEndpoints: profile => profile.endpoints,
    probeEndpoint: async () => { enteredProbe(); await new Promise(resolve => { releaseProbe = resolve; }); return { ok: false, endpoint: profiles[0].endpoint, error: 'offline' }; },
    profileWithProbeResult: profile => profile, upsertProfile: () => { effects.saved += 1; },
    location: { ...fixture.window.location, assign: () => { effects.navigated += 1; } },
    confirm: () => { effects.confirm += 1; return true; }, hideMenu() {}, toast() {},
  });
  const pending = actions.open('remote');
  await probeEntered;
  fixture.runtime.invalidate();
  await fixture.runtime.prepare();
  releaseProbe();
  assert.equal(await pending, false);
  assert.deepEqual(effects, { saved: 0, confirm: 0, navigated: 0 });
  fixture.runtime.invalidate();
});

test('Root profile actions stop when the resident profile is removed during a held probe', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const profiles = [{ id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }] }];
  let releaseProbe;
  let enteredProbe;
  const probeEntered = new Promise(resolve => { enteredProbe = resolve; });
  let prompts = 0;
  const actions = S.RootProfileActions.create({
    getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => profiles,
    primaryEndpoint: profile => profile?.endpoint || '', normalizeEndpoints: profile => profile.endpoints,
    probeEndpoint: async () => { enteredProbe(); await new Promise(resolve => { releaseProbe = resolve; }); return { ok: false, endpoint: profiles[0]?.endpoint, error: 'offline' }; },
    profileWithProbeResult: profile => profile, upsertProfile() {}, location: { ...fixture.window.location, assign() {} },
    confirm: () => { prompts += 1; return true; }, hideMenu() {}, toast() {},
  });
  const pending = actions.open('remote');
  await probeEntered;
  profiles.splice(0, 1);
  releaseProbe();
  assert.equal(await pending, false);
  assert.equal(prompts, 0, 'removed profiles do not receive a late unverified fallback prompt');
  fixture.runtime.invalidate();
});

test('Root profile actions stop after raw owner identity changes without an explicit re-prepare', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const profiles = [{ id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }], expectedInstanceId: 'remote' }];
  let releaseProbe;
  let enteredProbe;
  const probeEntered = new Promise(resolve => { enteredProbe = resolve; });
  let confirms = 0;
  let saves = 0;
  let navigations = 0;
  const actions = S.RootProfileActions.create({
    getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => profiles,
    primaryEndpoint: profile => profile?.endpoint || '', normalizeEndpoints: profile => profile.endpoints,
    probeEndpoint: async endpoint => { enteredProbe(); await new Promise(resolve => { releaseProbe = resolve; }); return { ok: true, endpoint, manifest: { instanceId: 'remote' } }; },
    profileWithProbeResult: profile => profile, upsertProfile: () => { saves += 1; },
    location: { ...fixture.window.location, assign: () => { navigations += 1; } },
    confirm: () => { confirms += 1; return true; }, hideMenu() {}, toast() {},
  });
  const pending = actions.open('remote');
  await probeEntered;
  fixture.owner.ownerSessionId = 'different-real-owner';
  fixture.owner.ownerGeneration = 10;
  releaseProbe();
  assert.equal(await pending, false);
  assert.deepEqual({ confirms, saves, navigations }, { confirms: 0, saves: 0, navigations: 0 });
  assert.equal(fixture.runtime.capture(), null, 'verifyCurrent detects and retires the raw identity change');
});

test('Root profile actions cancel a held probe when normalized resident profile data changes', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const profiles = [{ id: 'remote', name: 'before', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }] }];
  let releaseProbe;
  let enteredProbe;
  const probeEntered = new Promise(resolve => { enteredProbe = resolve; });
  let confirms = 0;
  let saves = 0;
  let navigations = 0;
  const actions = S.RootProfileActions.create({
    getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => profiles,
    primaryEndpoint: profile => profile?.endpoint || '', normalizeEndpoints: profile => profile.endpoints,
    probeEndpoint: async endpoint => { enteredProbe(); await new Promise(resolve => { releaseProbe = resolve; }); return { ok: true, endpoint, manifest: { instanceId: 'remote' } }; },
    profileWithProbeResult: profile => profile, upsertProfile: () => { saves += 1; },
    location: { ...fixture.window.location, assign: () => { navigations += 1; } },
    confirm: () => { confirms += 1; return true; }, hideMenu() {}, toast() {},
  });
  const pending = actions.open('remote');
  await probeEntered;
  profiles[0] = { ...profiles[0], name: 'changed' };
  releaseProbe();
  assert.equal(await pending, false);
  assert.deepEqual({ confirms, saves, navigations }, { confirms: 0, saves: 0, navigations: 0 });
  fixture.runtime.invalidate();
});

test('Root profile actions preserve mismatch and unverified confirmation choices', async t => {
  for (const allow of [false, true]) {
    await t.test(`instance mismatch ${allow ? 'accepts' : 'rejects'} through the original current lease`, async () => {
      const fixture = createRoot.createRootRuntimeFixture();
      await fixture.runtime.prepare();
      const profile = { id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }], expectedInstanceId: 'expected' };
      let saved = 0;
      const navigations = [];
      const actions = S.RootProfileActions.create({
        getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => [profile],
        primaryEndpoint: item => item?.endpoint || '', normalizeEndpoints: item => item.endpoints,
        probeEndpoint: async endpoint => ({ ok: true, endpoint, manifest: { instanceId: 'actual' } }),
        profileWithProbeResult: item => item, upsertProfile: item => { saved += 1; assert.equal(item.expectedInstanceId, 'actual'); },
        location: { ...fixture.window.location, assign: url => navigations.push(url) },
        confirm: message => { assert.match(message, /serves actual.*expected expected/); return allow; }, hideMenu() {}, toast() {},
      });
      assert.equal(await actions.open('remote'), allow);
      assert.equal(saved, allow ? 1 : 0);
      assert.equal(navigations.length, allow ? 1 : 0);
      fixture.runtime.invalidate();
    });
  }
  for (const allow of [false, true]) {
    await t.test(`unverified fallback ${allow ? 'accepts' : 'rejects'} through the original current lease`, async () => {
      const fixture = createRoot.createRootRuntimeFixture();
      await fixture.runtime.prepare();
      const profile = { id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }] };
      let confirmations = 0;
      const navigations = [];
      const actions = S.RootProfileActions.create({
        getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => [profile],
        primaryEndpoint: item => item?.endpoint || '', normalizeEndpoints: item => item.endpoints,
        probeEndpoint: async endpoint => ({ ok: false, endpoint, error: 'offline' }),
        profileWithProbeResult: item => item, upsertProfile() {},
        location: { ...fixture.window.location, assign: url => navigations.push(url) },
        confirm: message => { confirmations += 1; assert.match(message, /Open it anyway/); return allow; }, hideMenu() {}, toast() {},
      });
      assert.equal(await actions.open('remote'), allow);
      assert.equal(confirmations, 1);
      assert.equal(navigations.length, allow ? 1 : 0);
      fixture.runtime.invalidate();
    });
  }
});

test('Root profile actions keep current-endpoint no-op and ordered endpoint fallback', async t => {
  await t.test('current endpoint hides the menu without probing or navigating', async () => {
    const fixture = createRoot.createRootRuntimeFixture();
    await fixture.runtime.prepare();
    const profile = { id: 'current', endpoint: fixture.window.location.origin, endpoints: [{ url: fixture.window.location.origin }] };
    let probes = 0;
    let hides = 0;
    let navigations = 0;
    const actions = S.RootProfileActions.create({
      getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => [profile],
      primaryEndpoint: item => item?.endpoint || '', normalizeEndpoints: item => item.endpoints,
      probeEndpoint: async () => { probes += 1; return { ok: true }; }, profileWithProbeResult: item => item,
      upsertProfile() {}, location: { ...fixture.window.location, assign: () => { navigations += 1; } },
      confirm: () => true, hideMenu: () => { hides += 1; }, toast() {},
    });
    assert.equal(await actions.open('current'), false);
    assert.deepEqual({ probes, hides, navigations }, { probes: 0, hides: 1, navigations: 0 });
    fixture.runtime.invalidate();
  });
  await t.test('endpoint candidates remain sequential and use the first verified fallback', async () => {
    const fixture = createRoot.createRootRuntimeFixture();
    await fixture.runtime.prepare();
    const profile = { id: 'remote', endpoint: 'https://first.example.test', endpoints: [
      { url: 'https://first.example.test' }, { url: 'https://second.example.test' },
    ] };
    const tried = [];
    const navigations = [];
    const actions = S.RootProfileActions.create({
      getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => [profile],
      primaryEndpoint: item => item?.endpoint || '', normalizeEndpoints: item => item.endpoints,
      probeEndpoint: async endpoint => { tried.push(endpoint); return endpoint.includes('first.')
        ? { ok: false, endpoint, error: 'offline' }
        : { ok: true, endpoint, manifest: { instanceId: 'second' } }; },
      profileWithProbeResult: item => item, upsertProfile() {},
      location: { ...fixture.window.location, pathname: '/path', search: '?keep=1', hash: '#part', assign: url => navigations.push(url) },
      confirm: () => true, hideMenu() {}, toast() {},
    });
    assert.equal(await actions.open('remote'), true);
    assert.deepEqual(tried, ['https://first.example.test', 'https://second.example.test']);
    assert.deepEqual(navigations, ['https://second.example.test/path?keep=1#part']);
    fixture.runtime.invalidate();
  });
});

test('Root profile actions recheck authority after a synchronous confirmation', async () => {
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const profile = { id: 'remote', endpoint: 'https://remote.example.test', endpoints: [{ url: 'https://remote.example.test' }], expectedInstanceId: 'expected' };
  let saves = 0;
  let navigations = 0;
  const actions = S.RootProfileActions.create({
    getAccess: () => fixture.runtime.createAccessFacade(), loadProfiles: () => [profile],
    primaryEndpoint: item => item?.endpoint || '', normalizeEndpoints: item => item.endpoints,
    probeEndpoint: async endpoint => ({ ok: true, endpoint, manifest: { instanceId: 'actual' } }),
    profileWithProbeResult: item => item, upsertProfile: () => { saves += 1; },
    location: { ...fixture.window.location, assign: () => { navigations += 1; } },
    confirm: () => { fixture.runtime.invalidate(); return true; }, hideMenu() {}, toast() {},
  });
  assert.equal(await actions.open('remote'), false);
  assert.deepEqual({ saves, navigations }, { saves: 0, navigations: 0 });
});

test('Review overflow owner callbacks still hydrate the exact current card through the shared renderer', async () => {
  const previousDocument = global.document;
  const previousFetch = global.fetch;
  let hydratedText = '';
  const host = { querySelector: () => null, appendChild(node) { this.button = node; } };
  const element = { querySelector: () => host, isConnected: true, contains: () => true };
  global.document = { createElement: () => ({ addEventListener(_event, callback) { this.click = callback; } }) };
  global.fetch = async () => ({ ok: true, json: async () => ({ message: { text: 'current full content' } }) });
  try {
    S.ConversationTurnCards.attachOverflowLoader(element, { contentOverflow: { sessionId: 'review-current', messageIndex: 2 } }, {
      isCurrent: () => true,
      verifyCurrent: async () => true,
      hydrate: (text, record, row) => {
        assert.equal(record.contentOverflow.sessionId, 'review-current');
        assert.equal(row, element);
        hydratedText = text;
        return true;
      },
    });
    await host.button.click();
    assert.equal(hydratedText, 'current full content');
  } finally {
    global.document = previousDocument;
    global.fetch = previousFetch;
  }
});

test('Review multi-turn mounting resolves resident records with linear lookup work', async () => {
  const RootReviewActions = require('../../../public/js/root-review-actions');
  const fixture = createRoot.createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const count = 32;
  let turnIdReads = 0;
  const records = Array.from({ length: count }, (_, index) => {
    const record = { ordinal: index, prompt: null, entries: [] };
    Object.defineProperty(record, 'turnId', { get() { turnIdReads += 1; return `turn-${index}`; } });
    return record;
  });
  const state = { _reviewRequestCounter: 5, reviewingSessionId: 'review-many' };
  const container = {
    dataset: { sessionId: 'review-many', fetchId: 'review-many', projectEntry: 'project-many' },
    _reviewTurnList: [],
    querySelector: () => null,
    appendChild(fragment) { this.mounted = fragment.children; },
  };
  const document = {
    getElementById: () => container,
    createDocumentFragment: () => ({ children: [], appendChild(node) { this.children.push(node); } }),
  };
  const MR = {
    buildTurns: residentRecords => residentRecords.slice().reverse().map(record => ({ turnId: record.turnId })),
    createConversationTurn: turn => ({ turnId: turn.turnId }),
    attachTurnOverflowLoaders() {},
  };
  const actions = RootReviewActions.create({
    state, document, window: {}, console, MR,
    getAccess: () => fixture.runtime.createAccessFacade(),
    messagesUrl() {}, normalizePage() {}, reliableJsonFetch() {}, toggleToolMsgs() {},
    reviewPromptNavReset() {}, reviewSession() {}, findRecentSession() {}, renderPaneError() {},
    linkDocuments() {},
  });
  const mounted = actions.mountTurns(container, records, {}, false);
  assert.equal(mounted.length, count);
  assert.equal(container.mounted.length, count);
  assert.equal(turnIdReads, count * 3,
    'each resident id is read once during filtering, once building the lookup, and once in renderer mapping, independent of turn order');
});

test('actual Review load-older wrapper ignores held A response after genuine root B preparation', async () => {
  const harness = createRoot.createRootReviewPagingTestHarness();
  await harness.runtime.prepare();
  const residentA = { turnId: 'resident-A', ordinal: 1, prompt: null, entries: [] };
  harness.container._reviewTurnList = [residentA];
  harness.container._reviewCtx = { identity: 'same-review-context' };
  harness.actions.updateBar(harness.container, 'fetch-A', 'project-A', { olderCursor: 'cursor-A', hasOlder: true });
  const bar = harness.container.querySelector(':scope > .review-load-older');
  const listA = harness.container._reviewTurnList;
  const contextA = harness.container._reviewCtx;
  const cursorA = harness.container.dataset.olderCursor;
  const hasMoreA = harness.container.dataset.hasMore;
  const barTextA = bar.textContent;
  const pending = harness.wrappers.loadOlder('fetch-A', 'project-A');
  await harness.held.entered;

  harness.owner.ownerSessionId = 'root-review-owner-B';
  harness.owner.ownerGeneration += 1;
  harness.runtime.invalidate();
  const leaseB = await harness.runtime.prepare();
  assert.equal(harness.access.isCurrent(leaseB), true);
  harness.held.release();
  await pending;

  assert.equal(harness.messageFetches, 1, 'only A dispatched the held request');
  assert.equal(harness.state.reviewingSessionId, 'review-A');
  assert.equal(harness.state._reviewRequestCounter, 23);
  assert.strictEqual(harness.container._reviewTurnList, listA);
  assert.strictEqual(harness.container._reviewTurnList[0], residentA);
  assert.strictEqual(harness.container._reviewCtx, contextA);
  assert.equal(harness.container.dataset.olderCursor, cursorA);
  assert.equal(harness.container.dataset.hasMore, hasMoreA);
  assert.equal(bar.textContent, 'Loading older turns...', 'A finally cannot unlock or rewrite B’s retained bar');
  assert.equal(harness.effects.mounts, 0);
  assert.equal(harness.effects.markSeen, 0);
  assert.equal(harness.effects.probes, 0);
  assert.equal(harness.effects.links, 0);
  assert.equal(harness.effects.toggle, 0);
  assert.equal(harness.effects.navReset, 0);
  assert.equal(harness.effects.reload, 0);
  assert.equal(harness.effects.errors, 0);
  harness.runtime.invalidate();
});

test('actual Review elided wrapper ignores held A entries after genuine root B preparation', async () => {
  const harness = createRoot.createRootReviewPagingTestHarness();
  await harness.runtime.prepare();
  const residentA = { turnId: 'turn-A', ordinal: 4, prompt: null,
    entries: [{ kind: 'answer', stableKey: 'answer-A', text: 'resident answer', createdAtMs: 40 }],
    elided: { count: 1, entriesCursor: 'entries-A' } };
  harness.container._reviewTurnList = [residentA];
  harness.container._reviewCtx = { identity: 'same-review-context' };
  harness.actions.updateBar(harness.container, 'fetch-A', 'project-A', { olderCursor: '', hasOlder: false });
  const listA = harness.container._reviewTurnList;
  const row = { isConnected: true, disabled: true, textContent: 'Loading entries…',
    dataset: { turnId: 'turn-A', entriesCursor: 'entries-A' }, closest: () => ({ classList: { contains: () => false } }) };
  harness.container.attach(row);
  const beforeEntries = residentA.entries;
  const pending = harness.wrappers.expandElided(harness.container,
    { turnId: 'turn-A', entriesCursor: 'entries-A', row });
  await harness.held.entered;

  harness.owner.ownerSessionId = 'root-review-owner-B';
  harness.owner.ownerGeneration += 1;
  harness.runtime.invalidate();
  const leaseB = await harness.runtime.prepare();
  assert.equal(harness.access.isCurrent(leaseB), true);
  harness.held.release();
  await pending;

  assert.equal(harness.messageFetches, 1);
  assert.strictEqual(harness.container._reviewTurnList, listA);
  assert.strictEqual(harness.container._reviewTurnList[0], residentA);
  assert.strictEqual(residentA.entries, beforeEntries);
  assert.deepEqual(residentA.entries.map(entry => entry.stableKey), ['answer-A']);
  assert.strictEqual(harness.container._reviewTurnList[0].elided, residentA.elided);
  assert.equal(row.isConnected, true);
  assert.equal(row.disabled, true);
  assert.equal(row.textContent, 'Loading entries…');
  assert.equal(harness.effects.mounts, 0);
  assert.equal(harness.effects.markSeen, 0);
  assert.equal(harness.effects.probes, 0);
  assert.equal(harness.effects.links, 0);
  assert.equal(harness.effects.reload, 0);
  assert.equal(harness.effects.errors, 0);
  harness.runtime.invalidate();
});

test('root preparation blocked callback forwards the static error slot, not the phase string', () => {
  assert.match(S.html, /onPrepareBlocked:\s*\(snapshot, _phase, error\)\s*=>\s*_rootPrivateRuntime\.showBlockedStatus\(snapshot, error\)/);
});

test('root queue actions keep held response JSON inside the exact prepared lease and session object', async () => {
  const { createRootQueueActions } = require('../../../public/js/root-queue-actions');
  const fixture = createRoot.createRootRuntimeFixture();
  const runtime = fixture.runtime;
  const access = runtime.createAccessFacade();
  const sessions = new Map();
  const sessionA = {};
  sessions.set('same-queue-session', sessionA);
  let queueState = { sessionId: 'same-queue-session', revision: 9, status: 'running', mode: 'manual' };
  const published = [];
  const requests = [];
  let releaseJson;
  let jsonEntered;
  const entered = new Promise(resolve => { jsonEntered = resolve; });
  const actions = createRootQueueActions({
    access, sessions, getQueueState: () => queueState, getToken: () => 'captured-token',
    fetch: async (url, init) => {
      requests.push({ url, init });
      const response = new Response(JSON.stringify({ sessionId: 'same-queue-session', revision: 10, status: 'paused', mode: 'manual' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
      const originalJson = response.json.bind(response);
      response.json = async () => {
        jsonEntered();
        await new Promise(resolve => { releaseJson = resolve; });
        return originalJson();
      };
      return response;
    },
    applySnapshot: snapshot => {
      const currentRevision = Number(queueState?.revision || 0);
      if (Number(snapshot.revision) < currentRevision) return false;
      queueState = snapshot;
      return true;
    },
    publish: snapshot => published.push(snapshot),
  });

  await runtime.prepare();
  const pending = actions.queueAction('pause');
  await entered;
  runtime.invalidate();
  const sessionB = {};
  sessions.set('same-queue-session', sessionB);
  await runtime.prepare();
  queueState = { sessionId: 'same-queue-session', revision: 11, status: 'running', mode: 'auto' };
  releaseJson();

  assert.equal(await pending, false);
  assert.deepEqual(requests.map(request => request.url), ['/api/queues/same-queue-session/pause']);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer captured-token');
  assert.deepEqual(published, []);
  assert.equal(queueState.revision, 11);
  assert.equal(sessions.get('same-queue-session'), sessionB);
  runtime.invalidate();
});

test('root queue mode action captures the current mode target and ignores wrong-session responses', async () => {
  const { createRootQueueActions } = require('../../../public/js/root-queue-actions');
  const fixture = createRoot.createRootRuntimeFixture();
  const runtime = fixture.runtime;
  const session = {};
  const sessions = new Map([['queue-session', session]]);
  const requests = [];
  const errors = [];
  const queueState = { sessionId: 'queue-session', revision: 4, mode: 'auto', status: 'running' };
  const actions = createRootQueueActions({
    access: runtime.createAccessFacade(), sessions, getQueueState: () => queueState, getToken: () => 'owner-token',
    fetch: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ sessionId: 'other-session', revision: 5 }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    },
    applySnapshot: () => { assert.fail('wrong-session response must not be applied'); }, publish() {},
    onError: error => errors.push(error),
  });
  await runtime.prepare();
  assert.equal(await actions.toggleQueueMode(), false);
  assert.equal(requests[0].url, '/api/queues/queue-session/mode');
  assert.deepEqual(JSON.parse(requests[0].init.body), { mode: 'manual' });
  assert.equal(requests[0].init.headers.Authorization, 'Bearer owner-token');
  assert.deepEqual(errors, []);
  runtime.invalidate();
});

test('root queue actions verify the genuine lease before dispatch after raw owner identity changes', async () => {
  const { createRootQueueActions } = require('../../../public/js/root-queue-actions');
  const fixture = createRoot.createRootRuntimeFixture();
  const runtime = fixture.runtime;
  const sessions = new Map([['same-queue-session', {}]]);
  const posts = [];
  const queueState = { sessionId: 'same-queue-session', revision: 2, status: 'running', mode: 'auto' };
  const actions = createRootQueueActions({
    access: runtime.createAccessFacade(), sessions, getQueueState: () => queueState, getToken: () => 'captured-token',
    fetch: async (url, init) => {
      posts.push({ url, init });
      return new Response(JSON.stringify({ sessionId: 'same-queue-session', revision: 3, status: 'paused', mode: 'auto' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    },
    applySnapshot: () => assert.fail('an operation with a changed raw owner must not apply a response'),
    publish: () => assert.fail('an operation with a changed raw owner must not publish'),
  });
  await runtime.prepare();

  fixture.owner.ownerSessionId = 'different-real-owner';
  fixture.owner.ownerGeneration = 10;
  const results = await Promise.all([actions.queueAction('pause'), actions.toggleQueueMode()]);

  assert.deepEqual(results, [false, false]);
  assert.deepEqual(posts, [], 'raw /api/auth/me identity change is detected before either queue POST');
  assert.equal(runtime.capture(), null, 'verification retires the original prepared lease');
});

test('root queue action wiring loads its inert helper before use and clears status-bar state on retirement', () => {
  const tag = '<script src="js/root-queue-actions.js?v=__CTM_ASSET_EPOCH__"></script>';
  assert.equal((S.rawHtml.match(/<script src="js\/root-queue-actions\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/g) || []).length, 1);
  assert.ok(S.rawHtml.indexOf(tag) < S.rawHtml.indexOf('<script>\nconst CTM_SESSION_PROMPT_DROPDOWN_ENABLED'));
  assert.match(S.html, /function queueAction\(action\)\s*\{\s*return _rootQueueActions\.queueAction\(action\);/);
  assert.match(S.html, /function toggleQueueMode\(\)\s*\{\s*return _rootQueueActions\.toggleQueueMode\(\);/);
  assert.match(S.html, /function _clearRootPrivateRows\(\)[\s\S]*?queueState = null;[\s\S]*?queueExpanded = false;[\s\S]*?queueBar\.style\.display = 'none';/);
});

S.maskedFunctionCache = new Map();

test('masked function extraction preserves default object and callback parameters', async () => {
  const source = 'async function fixtureDefault(value = { count: 2 }, read = () => ({ count: 3 })) { return value.count + read().count; }\nfunction next() {}';
  const browser = {};
  vm.createContext(browser);
  vm.runInContext(createRoot.maskedFunctionSourceFrom(source, 'fixtureDefault') + '\nthis.run = fixtureDefault;', browser);
  assert.equal(await browser.run(), 5);
  const changed = source.replace('count: 2', 'count: 4');
  vm.runInContext(createRoot.maskedFunctionSourceFrom(changed, 'fixtureDefault') + '\nthis.run = fixtureDefault;', browser);
  assert.equal(await browser.run(), 7, 'a same-named function with different captured bytes cannot reuse old code');
  vm.runInContext(createRoot.maskedFunctionSourceFrom(source, 'fixtureDefault') + '\nthis.run = fixtureDefault;', browser);
  assert.equal(await browser.run(), 5);
});

test('root bootstrap catch uses A ownership after invalidation starts B', async () => {
  let runtime;
  let fallbackCalls = 0;
  let bPreparation;
  const fixture = createRoot.createRootRuntimeFixture({ bootstrap: {
    state: {},
    loadPrefs: async () => { throw new Error('prefs failed'); },
    showPrefsLoadError: () => {
      fallbackCalls += 1;
      runtime.invalidate();
      bPreparation = runtime.prepareForDesktopAccess();
      throw new Error('error affordance failed once');
    },
  } });
  runtime = fixture.runtime;
  const boot = runtime.startBootstrap();
  await boot.ready;
  assert.equal(await boot.prefs, null, 'the stale A fallback resolves without an undefined-capture rejection');
  const preparedB = await bPreparation;
  assert.equal(runtime.isPreparedCurrent(preparedB), true);
  assert.equal(fallbackCalls, 1, 'the A error is not reported again using B authority');
  runtime.invalidate();
});

test('current root bootstrap retains its error-affordance retry after the first presentation throws', async () => {
  let fallbackCalls = 0;
  const fixture = createRoot.createRootRuntimeFixture({ bootstrap: {
    state: {},
    loadPrefs: async () => { throw new Error('prefs failed'); },
    showPrefsLoadError: () => {
      fallbackCalls += 1;
      if (fallbackCalls === 1) throw new Error('first error presentation failed');
    },
  } });
  const boot = fixture.runtime.startBootstrap();
  const prepared = await boot.ready;
  assert.equal(await boot.prefs, null);
  assert.equal(fixture.runtime.isPreparedCurrent(prepared), true);
  assert.equal(fallbackCalls, 2, 'the existing current error-affordance fallback remains available');
  fixture.runtime.invalidate();
});

test('root bootstrap consumes a current synchronous connect continuation failure', async () => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  const fixture = createRoot.createRootRuntimeFixture({ bootstrap: {
    state: {}, loadPrefs: async () => {}, connect: () => { throw new Error('socket construction failed'); },
  } });
  try {
    const boot = fixture.runtime.startBootstrap();
    await boot.ready;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, [], 'the unobserved clientHealth.then child must not reject globally');
    fixture.runtime.invalidate();
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});