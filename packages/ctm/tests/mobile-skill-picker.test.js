'use strict';
// @test-inputs: ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/fleet-settings-view.js ../public/js/machine-access-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const codingSessionModelPresentation = require('../public/js/coding-session-model-presentation');

// The two classic scripts public/m/index.html loads before /m/app.js, run into the phone's own
// vm sandbox so a bare-global call (machineLoadLine, sparklineSvg, window.CtmPhoneMachines) resolves
// exactly as it does in the page.
const MACHINE_POOL_SHARED_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
const MACHINE_POOL_HUB_BRIDGE_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
const MACHINE_PHONE_PAGE_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'm', 'machines.js'), 'utf8');

function loadMobileHelpers(globals = {}) {
  const appPath = path.join(__dirname, '..', 'public', 'm', 'app.js');
  const elements = new Map();
  const makeElement = (id) => ({
    id,
    textContent: '',
    className: '',
    dataset: {},
    isContentEditable: id === 'detail-input',
    classList: {
      contains: () => false,
      toggle() {},
    },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    // The stale line is an EXTRA CHILD of #status-head and the age ticker
    // reads `[data-age-ms]` spans through its own root — both need only these three.
    appendChild(child) { this.children = this.children || []; this.children.push(child); },
    removeChild(child) { if (this.children) this.children = this.children.filter((c) => c !== child); },
    remove() {},
    addEventListener() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; },
    setAttribute() {},
    removeAttribute() {},
  });
  for (const id of ['detail-input', 'composer-status', 'detail-view', 'status-content', 'status-head', 'status-body', 'app-main']) {
    elements.set(id, makeElement(id));
  }
  const privateStateScope = require('../public/js/private-state-scope');
  const context = {
    console,
    CTMBoxFilter: require('../public/m/box-filter'), // the page loads box-filter.js before app.js
    // public/m/index.html loads phone-blocked-state.js before app.js, and app.js reads it off
    // the bare global (`globalThis.CTMPhoneBlockedState.MISSING_AUTH_CODES` / `.RECONNECTING_COPY` /
    // `.noteActionAuthRefusal`), so it is a vm GLOBAL here, not a `window.` property.
    CTMPhoneBlockedState: require('../public/m/phone-blocked-state'),
    navigator: { onLine: true },
    window: {
      __CTM_MOBILE_TEST_DISABLE_SW: true,
      addEventListener() {},
      removeEventListener() {},
      // public/m/index.html loads /js/core/remote-outcome-codes.js then
      // /m/send-outcome.js before app.js, and app.js reads both off `window` AT LOAD
      // (REMOTE_SUBMISSION_ATTENTION_STATUSES), so the harness installs the same real modules.
      CTMRemoteOutcomeCodes: require('../public/js/core/remote-outcome-codes'),
      CTMSendOutcome: require('../public/m/send-outcome'),
      ClientErrors: { report() {} },
      // public/m/index.html loads status-freshness.js and row-age-ticker.js before
      // app.js, and app.js reads both off `window` AT LOAD — the freshness verdict, the return-sized
      // deadline/retry-delay helpers and the return-receipt sender, plus the ONE shared age ticker.
      CTMStatusFreshness: require('../public/m/status-freshness'),
      CTMRowAgeTicker: require('../public/m/row-age-ticker'),
      CTMPrivateStateScope: privateStateScope,
      CTMMobilePrivateStateRuntime: require('../public/m/private-state-runtime'),
      CTMMobilePrivateCache: require('../public/m/private-cache'),
      CTMMobilePrivateApi: require('../public/m/private-api'),
      CTMMobilePrivateHealthActions: require('../public/m/private-health-actions'),
      CTMMobilePrivateWorktreeActions: require('../public/m/private-worktree-actions'),
      CTMMobilePrivateHistorySkillActions: require('../public/m/private-history-skill-actions'),
      CTMMobilePrivateQueueActions: require('../public/m/private-queue-actions'),
      CTMMobilePrivatePushActions: require('../public/m/private-push-actions'),
      CTMMobilePrivateTerminalChoiceActions: require('../public/m/private-terminal-choice-actions'),
      // The two per-surface renderers this harness used to install are deleted;
      // public/m/index.html now loads the ONE model then the ONE card before app.js (that exact order —
      // the card reads the model), so the harness installs the same pair under the same globals.
      CTMPhonePrompt: require('../public/js/core/phone-prompt'),
      CTMPromptCard: require('../public/m/prompt-card'),
      CTMMobileOverlayNavigation: require('../public/m/overlay-navigation'),
      CTMMobilePhonePresence: require('../public/m/phone-presence'),
      // public/m/index.html loads transcript-freshness.js right after phone-presence.js, and app.js
      // reads its factory off this global AT LOAD, so the harness installs the real module too.
      CTMMobileTranscriptFreshness: require('../public/m/transcript-freshness'),
      // public/m/index.html loads
      // transcript-retry.js right after session-unreachable.js (both ride the /m/ classic-script list
      // server/init/12.js names), and app.js reads createDetailRetry/createDetailPauseSync/
      // privateVerifyUnavailableError off this global, so the harness installs the real module too.
      CTMMobileTranscriptRetry: require('../public/m/transcript-retry'),
      CtmReconnectPolicy: require('../public/m/reconnect-policy'),
      CTMMobileSessionPins: require('../public/m/session-pins'),
      CTMLandingChipText: require('../public/js/landing-chip-text'),
      CTMMobileSessionRow: require('../public/m/session-row'),
      CTMMobilePrincipalUiPolicy: require('../public/m/principal-ui-policy'),
      // The page global is principal-access.js's own instance with the module API riding on it (its UMD
      // attach). /m/app.js reads the factories and the transient-auth witness straight off that global —
      // createPreparationRetry, createMobileRecoveryTrace and TRANSIENT_AUTH_RETRY_CODES — so the harness
      // injects the real API instead of a partial stub, and every helper keeps its shipping semantics.
      CTMMobilePrincipalAccess: { ...require('../public/m/principal-access') },
      escHtml(value) {
        return String(value == null ? '' : value);
      },
    },
    document: {
      addEventListener() {},
      getElementById(id) { return elements.get(id) || null; },
      querySelector() { return null; },
      // renderStatusFreshness() creates the stale-line div itself (`document.createElement`)
      // and only text/re-append it afterwards — the same element shape the page gives it.
      createElement(tag) { return makeElement(tag); },
    },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    ...globals,
  };
  context.window.window = context.window;
  vm.createContext(context);
  // public/m/index.html loads these two classic scripts before /m/app.js — the harness follows
  // the page. machine-pool-shared.js holds the ONE copy of every DOM-free machine presenter, and
  // public/m/machines.js is the Machines page / picker-sheet module the app creates lazily.
  vm.runInContext(MACHINE_POOL_HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(MACHINE_POOL_SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  // The pending trio rides machine-access-shared.js and the coordinator surface
  // rides fleet-settings-view.js — public/m/index.html loads both, no separate scripts.
  for (const name of ['machines-view-model.js', 'machines-card-html.js', 'fleet-settings-view.js', 'machine-access-shared.js', 'machine-hub-presenter.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', name), 'utf8'), context, { filename: 'js/' + name });
  }
  vm.runInContext(MACHINE_PHONE_PAGE_SOURCE, context, { filename: 'm/machines.js' });
  vm.runInContext(fs.readFileSync(appPath, 'utf8'), context, { filename: appPath });
  return context.window.__CTM_MOBILE_TEST__;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('mobile unit tests do not inherit fake DOM globals from an earlier bundled suite', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof globalThis.window, 'undefined');
});

test('mobile skill trigger parser detects slash and dollar prompt prefixes at the cursor', () => {
  const helpers = loadMobileHelpers();

  assert.deepEqual(plain(helpers.findSkillTriggerInText('$high', 5, 5)), {
    trigger: '$',
    start: 0,
    end: 5,
    query: 'high',
  });
  assert.deepEqual(plain(helpers.findSkillTriggerInText('please /ctm', 11, 11)), {
    trigger: '/',
    start: 7,
    end: 11,
    query: 'ctm',
  });
  assert.equal(helpers.findSkillTriggerInText('https://example.com', 19, 19), null);
  assert.equal(helpers.findSkillTriggerInText('run $high later', 15, 15), null);
  assert.equal(helpers.findSkillTriggerInText('$high', 1, 5), null);
});

test('mobile skill completion preserves the typed trigger and replaces only the active token', () => {
  const helpers = loadMobileHelpers();

  assert.deepEqual(
    plain(helpers.applySkillCompletionToText('please $high now', {
      trigger: '$',
      start: 7,
      end: 12,
      query: 'high',
    }, { name: 'fast-lane' })),
    {
      value: 'please $fast-lane now',
      cursor: 20,
    },
  );

  assert.deepEqual(
    plain(helpers.applySkillCompletionToText('/ctm', {
      trigger: '/',
      start: 0,
      end: 4,
      query: 'ctm',
    }, { name: 'ctm-dev' })),
    {
      value: '/ctm-dev ',
      cursor: 9,
    },
  );

  assert.equal(
    helpers.applySkillCompletionToText('/bad', {
      trigger: '/',
      start: 0,
      end: 4,
      query: 'bad',
    }, { name: 'bad;rm-rf' }),
    null,
  );
});

test('mobile skill item normalizer keeps safe skill names only', () => {
  const helpers = loadMobileHelpers();
  const items = helpers.normalizeMobileSkillItems({
    skills: [
      { name: '$fast-lane', source: 'user' },
      { name: '/ctm-dev', source: 'codex-user' },
      { name: 'bad;rm-rf', source: 'session' },
      { name: 'ctm-dev', source: 'duplicate' },
    ],
  });

  assert.deepEqual(plain(items.map((item) => item.name)), ['fast-lane', 'ctm-dev']);
});

test('mobile composer typing keeps attachment progress visible', () => {
  const helpers = loadMobileHelpers();
  const input = { id: 'detail-input', closest() { return null; } };

  helpers.setAttachmentComposerStatus('Attaching 1 item...', '', input);
  helpers.clearComposerStatusForTyping(input);
  assert.deepEqual(plain(helpers.composerStatusSnapshot(input)), {
    text: 'Attaching 1 item...',
    className: 'composer-status',
    source: 'attachment',
  });

  helpers.setComposerStatus('Sent.', 'ok', input);
  helpers.clearComposerStatusForTyping(input);
  assert.deepEqual(plain(helpers.composerStatusSnapshot(input)), {
    text: '',
    className: 'composer-status',
    source: '',
  });
});

// Phone status one-truth: the server's verdictAt orders every status write. A standup card whose verdictAt is
// older than the heartbeat the phone already holds does not repaint it; a newer card is the authority again; an
// unstamped write never overrides a stamped card.
test('mobile standup response older than a heartbeat keeps the heartbeat verdict', () => {
  const helpers = loadMobileHelpers({
    SessionPhase: require('../public/js/session-phase.js'),
    SessionHomeBuckets: require('../public/js/session-home-buckets.js'),
    BackgroundWork: require('../public/js/background-work.js'),
  });
  const T0 = Date.now() - 10_000;
  const standup = (status, verdictAt) => ({ sessions: [{ id: 'hb-row', title: 'hb row', agent: 'claude', status, verdictAt, lastActivity: new Date().toISOString() }] });
  const bucketOf = () => helpers.sessionSnapshot().find((s) => s.id === 'hb-row');
  helpers.applyStandupSnapshot(standup('running', T0));
  assert.equal(bucketOf().status, 'running');

  helpers.handleWsMessage({ type: 'session-activity', sessions: [{ id: 'hb-row', ts: Date.now(), verdictAt: T0 + 1000, status: 'waiting_input', waitingForInput: true }] });
  assert.equal(bucketOf().bucket, 'needs_you');

  helpers.applyStandupSnapshot(standup('running', T0));
  assert.equal(bucketOf().status, 'waiting_input', 'an older snapshot does not repaint over the newer heartbeat');
  assert.equal(bucketOf().bucket, 'needs_you');

  helpers.applyStandupSnapshot(standup('running', undefined));
  assert.equal(bucketOf().status, 'waiting_input', 'an unstamped snapshot never overrides a stamped card');

  helpers.applyStandupSnapshot(standup('running', T0 + 2000));
  assert.equal(bucketOf().status, 'running', 'a snapshot with a newer verdictAt is the authority again');
  assert.equal(bucketOf().bucket, 'running');
});

test('phone session snapshot restore keeps model_state and lead_route', () => {
  const { createMobilePrivateCache } = require('../public/m/private-cache');
  const lease = { id: 'lease-cache-model' };
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
  const modelState = { lead: { value: 'claude-opus', state: 'observed' } };
  const leadRoute = { gateway: 'portkey', model: 'claude-opus' };
  const subagentPick = { kind: 'routed', model: 'glm-5-3', source: 'session' };
  const state = {
    sessions: [
      { id: 'session-routed', title: 'Routed', model_state: modelState, lead_route: leadRoute, subagent_pick: subagentPick },
      { id: 'session-meta', title: 'Meta only', meta: { model_state: modelState } },
    ],
  };
  const cache = createMobilePrivateCache({
    state,
    getCapturedStorage: () => ({ lease, storage }),
    isCurrent: (candidate) => candidate === lease,
  });
  assert.equal(cache.persistSessionSnapshot(), true);
  state.sessions = [];
  assert.equal(cache.restoreSessionSnapshot(), true);
  const restored = new Map(state.sessions.map((card) => [card.id, card]));
  assert.deepEqual(restored.get('session-routed').model_state, modelState);
  assert.deepEqual(restored.get('session-routed').lead_route, leadRoute);
  assert.deepEqual(restored.get('session-routed').subagent_pick, subagentPick, 'the launch-time pick survives the phone snapshot');
  assert.deepEqual(restored.get('session-meta').model_state, modelState, 'meta.model_state is the fallback');
  assert.equal(restored.get('session-meta').lead_route, undefined);
});

// ===================================================================
// The phone's private
// snapshot must keep the canonical owner / observation health / switch evidence it was given, and a
// DISK RESTORE is not a fresh live verification. These cases drive the real
// createMobilePrivateCache persist/restore methods over a Map-backed storage, next to the existing
// snapshot test above; nothing here re-implements normalizeCachedSessionCard.
// ===================================================================
// An owner tuple for the card with this id — the ctmSessionId must be the card's own id.
function phoneOwner(id, over) {
  return Object.assign({ ctmSessionId: id, agentType: 'codex', providerSessionId: 'thread-current', processGeneration: 7 }, over || {});
}
const UNKNOWN_OWNER_HEALTH = Object.freeze({ status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null });
function phoneCacheHarness(sessions) {
  const { createMobilePrivateCache } = require('../public/m/private-cache');
  const lease = { id: 'wp1c-lease' };
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
  const state = { sessions };
  const handle = { lease, store, storage, state, revoked: false };
  handle.cache = createMobilePrivateCache({
    state,
    getCapturedStorage: () => ({ lease, storage }),
    isCurrent: (candidate) => candidate === lease && handle.revoked !== true,
  });
  return handle;
}
function phoneReceipt(owner, extra) {
  return Object.assign({
    id: 12, owner, hook: 'PostModelSwitch', providerSource: 'codex:thread-settings',
    fromModel: 'gpt-5.6-terra', toModel: 'gpt-6.1-sol', requestedModel: null,
    receivedAtMs: 1700000000000, observationRevision: 7, evidenceId: 'ev-12',
  }, extra || {});
}

test('merely saving the phone snapshot leaves the live card current and never aliases its health', () => {
  const owner = phoneOwner('session-authority');
  const health = { status: 'current', reason: null, owner, lastSuccessRevision: 7 };
  const receipt = phoneReceipt(owner);
  const card = { id: 'session-authority', title: 'Authority', model_id: 'gpt-6.1-sol', model_owner: owner, model_observation_health: health, model_switch_event: receipt };
  const h = phoneCacheHarness([card]);
  const before = JSON.stringify(card);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  assert.equal(JSON.stringify(card), before, 'saving never mutates the live card');
  assert.equal(card.model_observation_health, health, 'the live health object is not swapped for a normalized alias');
  assert.equal(card.model_observation_health.status, 'current', 'a save is not a restore: the live card stays current');
  assert.equal(card.model_observation_health.lastSuccessRevision, 7);
  const stored = JSON.parse(h.store.get('sessionSnapshot.v1'));
  assert.deepEqual(stored.sessions[0].model_owner, owner, 'the canonical owner is stored, not dropped');
  assert.equal(stored.sessions[0].model_observation_health?.status, 'current');
  assert.equal(stored.sessions[0].model_observation_health?.lastSuccessRevision, 7);
  assert.equal(stored.sessions[0].model_switch_event?.receivedAtMs, 1700000000000, 'the real receipt time is preserved, never refreshed');
  assert.equal(stored.sessions[0].model_switch_event?.requestedModel, null, 'requestedModel stays null through the cache');
});

test('an explicit null owner round-trips as an unavailable unknown, never as a current claim', () => {
  const card = {
    id: 'session-null', title: 'Null', model_id: 'deepseek-v3',
    model_owner: null,
    // The only health an unknown owner may carry: no success revision and no receipt.
    model_observation_health: UNKNOWN_OWNER_HEALTH,
    model_switch_event: null,
  };
  const h = phoneCacheHarness([card]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const restored = h.state.sessions[0];
  assert.equal(Object.hasOwn(restored, 'model_owner'), true, 'the explicit null is a declared field, never an absent one');
  assert.equal(restored.model_owner, null, 'an authoritative unknown owner survives the disk round trip');
  assert.equal(restored.model_observation_health.status, 'unavailable', 'an unknown owner never comes back healthy');
  assert.equal(restored.model_observation_health.reason, 'owner_unavailable');
  assert.equal(restored.model_observation_health.owner, null);
  assert.equal(restored.model_observation_health.lastSuccessRevision, null);
  assert.equal(restored.model_switch_event, null);
});

test('a saved current snapshot for a KNOWN owner returns as restored with its evidence intact', () => {
  const owner = phoneOwner('session-current');
  const receipt = phoneReceipt(owner, { id: 31 });
  const card = {
    id: 'session-current', title: 'Current', model_id: 'gpt-6.1-sol',
    model_owner: owner,
    model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: 7 },
    model_switch_event: receipt,
  };
  const h = phoneCacheHarness([card]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const restored = h.state.sessions[0];
  assert.equal(restored.model_observation_health.status, 'restored', 'a disk restore is not fresh live verification');
  assert.equal(restored.model_observation_health.reason, 'restored');
  assert.deepEqual(restored.model_observation_health.owner, owner, 'the owner it was restored for is unchanged');
  assert.equal(restored.model_observation_health.lastSuccessRevision, 7, 'the last success revision is kept, not reset');
  assert.equal(restored.model_owner.ctmSessionId, 'session-current');
  assert.equal(restored.model_switch_event.receivedAtMs, receipt.receivedAtMs, 'the receipt time is not re-minted');
  assert.equal(restored.model_switch_event.observationRevision, 7);
  assert.equal(restored.model_switch_event.requestedModel, null, 'requestedModel stays null');
});

test('an invalid current health on an unknown owner is never a legitimate current claim', () => {
  const invalid = { status: 'current', reason: null, owner: null, lastSuccessRevision: 4 };
  // The presenter refuses to call an unknown owner's health current …
  const projection = codingSessionModelPresentation.presentLeadModel({}, null, null,
    { model_owner: null, model_observation_health: invalid, model_switch_event: null });
  assert.equal(projection.state, 'unknown');
  assert.equal(projection.healthStatus, 'unavailable');
  assert.equal(projection.healthReason, 'owner_unavailable');
  assert.equal(projection.historical, null);
  // … and a disk restore cannot launder it into a restored claim either.
  const card = { id: 'session-invalid', model_id: 'gpt-6.1-sol', model_owner: null, model_observation_health: invalid, model_switch_event: null };
  const h = phoneCacheHarness([card]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const restored = h.state.sessions[0];
  assert.equal(restored.model_observation_health.status, 'unavailable', 'an invalid current is normalized, never restored');
  assert.equal(restored.model_observation_health.reason, 'owner_unavailable');
  assert.equal(restored.model_observation_health.lastSuccessRevision, null);
});

test('the phone snapshot keeps a top-level own authority field over the meta fallback', () => {
  const topOwner = phoneOwner('top-null');
  const metaOwner = phoneOwner('meta-only');
  const h = phoneCacheHarness([
    { id: 'top-null', model_id: 'deepseek-v3', model_owner: null, meta: { model_owner: topOwner, model_observation_health: { status: 'current', reason: null, owner: topOwner, lastSuccessRevision: 2 } } },
    { id: 'meta-only', model_id: 'gpt-6.1-sol', meta: { model_owner: metaOwner, model_observation_health: { status: 'current', reason: null, owner: metaOwner, lastSuccessRevision: 3 } } },
  ]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const byId = new Map(h.state.sessions.map((card) => [card.id, card]));
  assert.equal(byId.get('top-null').model_owner, null, 'the top-level own null wins over the meta owner');
  assert.equal(byId.get('top-null').model_observation_health?.status, 'unavailable', 'an unknown owner is never restored as current');
  assert.equal(byId.get('meta-only').model_owner?.providerSessionId, metaOwner.providerSessionId, 'the meta owner is the fallback');
  assert.equal(byId.get('meta-only').model_observation_health?.status, 'restored');
});

test('restored partial/unavailable health stays meaningful and a later live update is stored as current', () => {
  const partialOwner = phoneOwner('partial');
  const unavailableOwner = phoneOwner('unavailable');
  const h = phoneCacheHarness([
    { id: 'partial', model_id: 'gpt-6.1-sol', model_owner: partialOwner, model_observation_health: { status: 'partial', reason: 'scan_partial', owner: partialOwner, lastSuccessRevision: 11 } },
    // A KNOWN owner whose read failed keeps its own owner and success revision …
    { id: 'unavailable', model_id: 'gpt-6.1-sol', model_owner: unavailableOwner, model_observation_health: { status: 'unavailable', reason: 'provider_read_failed', owner: unavailableOwner, lastSuccessRevision: 11 } },
    // … while an UNKNOWN owner uses the bounded owner_unavailable form with no success revision.
    { id: 'no-owner', model_id: 'gpt-6.1-sol', model_owner: null, model_observation_health: UNKNOWN_OWNER_HEALTH },
  ]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const byId = new Map(h.state.sessions.map((card) => [card.id, card]));
  assert.equal(byId.get('partial').model_observation_health?.status, 'partial', 'a restore never upgrades partial to current');
  assert.equal(byId.get('partial').model_observation_health?.reason, 'scan_partial');
  assert.equal(byId.get('partial').model_observation_health?.lastSuccessRevision, 11);
  assert.equal(byId.get('unavailable').model_observation_health?.status, 'unavailable');
  assert.equal(byId.get('unavailable').model_observation_health?.reason, 'provider_read_failed');
  assert.equal(byId.get('unavailable').model_observation_health?.owner?.providerSessionId, unavailableOwner.providerSessionId);
  assert.equal(byId.get('unavailable').model_observation_health?.lastSuccessRevision, 11, 'a known owner keeps its last success revision');
  assert.equal(byId.get('no-owner').model_observation_health?.status, 'unavailable');
  assert.equal(byId.get('no-owner').model_observation_health?.reason, 'owner_unavailable');
  assert.equal(byId.get('no-owner').model_observation_health?.lastSuccessRevision, null);

  // A later live standup replaces the restored health immediately, and the next save records it.
  const live = { status: 'current', reason: null, owner: partialOwner, lastSuccessRevision: 12 };
  h.state.sessions = h.state.sessions.map((card) => (card.id === 'partial' ? { ...card, model_observation_health: live } : card));
  assert.equal(h.cache.persistSessionSnapshot(), true);
  const stored = JSON.parse(h.store.get('sessionSnapshot.v1'));
  assert.equal(stored.sessions.find((card) => card.id === 'partial').model_observation_health?.status, 'current');
  assert.equal(stored.sessions.find((card) => card.id === 'partial').model_observation_health?.lastSuccessRevision, 12);
});

test('a diagnostic health keeps its bounded reason through a real phone snapshot round trip', () => {
  const knownOwner = phoneOwner('session-diagnostic');
  const malformedOwner = phoneOwner('session-malformed');
  const malformedHealth = { status: 'current', reason: 'ENV=/Users/example-secret token=abc', owner: malformedOwner, lastSuccessRevision: 9 };
  const h = phoneCacheHarness([
    // A KNOWN owner whose health annotation is null: not fresh, and its bounded diagnostic must survive
    // the save/load instead of drifting to owner_unavailable on the second normalization.
    { id: 'session-diagnostic', model_id: 'gpt-6.1-sol', model_owner: knownOwner, model_observation_health: null, model_switch_event: null },
    // A KNOWN owner with a schema-invalid reason.
    { id: 'session-malformed', model_id: 'gpt-6.1-sol', model_owner: malformedOwner, model_observation_health: malformedHealth, model_switch_event: null },
    // An UNKNOWN owner with a schema-invalid health.
    { id: 'session-unknown-bad', model_id: 'gpt-6.1-sol', model_owner: null,
      model_observation_health: { status: 'nonsense', reason: null, owner: null, lastSuccessRevision: 4 }, model_switch_event: null },
  ]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  const raw = h.store.get('sessionSnapshot.v1');
  assert.doesNotMatch(raw, /ENV=|\/Users\/example-secret|token=abc/, 'no raw diagnostic text reaches the stored payload');
  const stored = new Map(JSON.parse(raw).sessions.map((card) => [card.id, card]));
  assert.deepEqual(Object.keys(stored.get('session-diagnostic').model_observation_health).sort(),
    ['lastSuccessRevision', 'owner', 'reason', 'status'], 'the stored health keeps exactly the contract keys');
  assert.equal(stored.get('session-diagnostic').model_observation_health.reason, 'invalid_observation');
  assert.equal(stored.get('session-diagnostic').model_observation_health.owner?.providerSessionId, knownOwner.providerSessionId,
    'a known owner rides its own bounded diagnostic');
  assert.equal(stored.get('session-unknown-bad').model_observation_health.owner, null);

  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const byId = new Map(h.state.sessions.map((card) => [card.id, card]));
  for (const id of ['session-diagnostic', 'session-malformed']) {
    assert.equal(byId.get(id).model_observation_health.status, 'unavailable', id + ': a diagnostic is never fresh');
    assert.equal(byId.get(id).model_observation_health.reason, 'invalid_observation',
      id + ': the diagnostic reason survives the disk round trip instead of becoming owner_unavailable');
    assert.equal(byId.get(id).model_observation_health.lastSuccessRevision, null, id + ': no success revision is invented');
  }
  assert.equal(byId.get('session-diagnostic').model_observation_health.owner?.providerSessionId, knownOwner.providerSessionId,
    'the restored diagnostic keeps the owner it was recorded for');
  assert.notEqual(byId.get('session-malformed').model_observation_health, malformedHealth,
    'the restored health is a copy, never the live object');
  assert.equal(byId.get('session-unknown-bad').model_observation_health.status, 'unavailable');
  assert.equal(byId.get('session-unknown-bad').model_observation_health.reason, 'invalid_observation');
  assert.equal(byId.get('session-unknown-bad').model_observation_health.owner, null);

  // A second round trip is stable: the same bounded diagnostic is stored again (no drift).
  assert.equal(h.cache.persistSessionSnapshot(), true);
  const storedAgain = new Map(JSON.parse(h.store.get('sessionSnapshot.v1')).sessions.map((card) => [card.id, card]));
  for (const id of ['session-diagnostic', 'session-malformed', 'session-unknown-bad']) {
    assert.deepEqual(storedAgain.get(id).model_observation_health, stored.get(id).model_observation_health,
      id + ': the bounded diagnostic is idempotent across round trips');
  }
});

test('the phone snapshot restores a copy of the health object and a retired lease blocks both directions', () => {
  const owner = phoneOwner('session-alias');
  const health = { status: 'current', reason: null, owner, lastSuccessRevision: 1 };
  const h = phoneCacheHarness([{ id: 'session-alias', model_id: 'gpt-6.1-sol', model_owner: owner, model_observation_health: health }]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  const restored = h.state.sessions[0];
  const restoredHealth = restored.model_observation_health;
  assert.ok(restoredHealth && typeof restoredHealth === 'object', 'the restored card carries a health object');
  assert.notEqual(restoredHealth, health, 'the restored health is a copy, never the live object');
  restoredHealth.status = 'mutated';
  assert.equal(health.status, 'current', 'mutating the restored copy cannot reach the source object');

  const revoked = phoneCacheHarness([{ id: 'session-revoked', model_id: 'gpt-6.1-sol', model_owner: phoneOwner('session-revoked') }]);
  revoked.revoked = true;
  assert.equal(revoked.cache.persistSessionSnapshot(), false);
  assert.equal(revoked.store.has('sessionSnapshot.v1'), false, 'a retired lease writes nothing');
  assert.equal(revoked.cache.restoreSessionSnapshot(), false);
});

test('the phone snapshot stores only the bounded authority shape, never junk or oversized fields', () => {
  const owner = phoneOwner('session-bounded');
  const card = {
    id: 'session-bounded', title: 'Bounded', model_id: 'gpt-6.1-sol',
    model_owner: Object.assign({}, owner, { privateGrant: 'adoption-token', env: { HOME: '/Users/example-secret' } }),
    model_observation_health: {
      status: 'current', reason: null, owner: Object.assign({}, owner, { stack: 'Error at /Users/example-secret' }),
      lastSuccessRevision: 3, diagnostic: { path: '/Users/example-secret/core.db', error: 'boom' },
    },
    model_switch_event: {
      id: 9, owner, hook: 'PostModelSwitch', providerSource: 'codex:thread-settings', fromModel: 'a', toModel: 'b',
      requestedModel: 'opus', receivedAtMs: 11, observationRevision: 2, evidenceId: 'e', privateProof: { token: 'x' },
    },
    junk: { token: 'ENV_SECRET' },
  };
  const h = phoneCacheHarness([card]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  const raw = h.store.get('sessionSnapshot.v1');
  assert.doesNotMatch(raw, /ENV_SECRET|adoption-token|Users\/example-secret|privateProof|diagnostic|boom/,
    'no private/unknown nested object reaches the stored payload');
  const stored = JSON.parse(raw).sessions[0];
  assert.deepEqual(Object.keys(stored.model_owner).sort(), ['agentType', 'ctmSessionId', 'processGeneration', 'providerSessionId']);
  assert.deepEqual(Object.keys(stored.model_observation_health).sort(), ['lastSuccessRevision', 'owner', 'reason', 'status']);
  assert.equal(stored.model_switch_event.requestedModel, 'opus', 'a real requested alias survives');
  assert.deepEqual(Object.keys(stored.model_switch_event).sort(),
    ['evidenceId', 'fromModel', 'hook', 'id', 'observationRevision', 'owner', 'providerSource', 'receivedAtMs', 'requestedModel', 'toModel']);
  // An out-of-bounds owner string is dropped rather than stored as a value.
  const long = {
    id: 'session-long',
    model_owner: phoneOwner('session-long', { providerSessionId: 'p'.repeat(300) }),
    model_observation_health: null, model_switch_event: null,
  };
  const h2 = phoneCacheHarness([long]);
  assert.equal(h2.cache.persistSessionSnapshot(), true);
  assert.equal(JSON.parse(h2.store.get('sessionSnapshot.v1')).sessions[0].model_owner, null,
    'an out-of-bounds owner is not stored as a value');
});

test('the phone snapshot round trip keeps own-null/meta precedence and never aliases the live card', () => {
  const metaOwner = phoneOwner('session-meta', { providerSessionId: 'thread-meta' });
  const live = {
    id: 'session-meta', model_id: 'gpt-6.1-sol',
    model_owner: null,
    meta: { model_owner: metaOwner, model_observation_health: { status: 'current', reason: null, owner: metaOwner, lastSuccessRevision: 5 } },
  };
  const h = phoneCacheHarness([live]);
  assert.equal(h.cache.persistSessionSnapshot(), true);
  const storedCard = JSON.parse(h.store.get('sessionSnapshot.v1')).sessions[0];
  assert.equal(Object.hasOwn(storedCard, 'model_owner'), true, 'the top-level own null is a declared field');
  assert.equal(storedCard.model_owner, null, 'and it wins over the meta owner');
  assert.equal(storedCard.model_observation_health?.status, 'unavailable', 'an unknown owner cannot keep a current claim');
  // The stored copy is not the live object: later mutation of the live card cannot reach it.
  live.model_owner = phoneOwner('session-meta', { providerSessionId: 'mutated-after-save' });
  assert.doesNotMatch(h.store.get('sessionSnapshot.v1'), /mutated-after-save/);
  // … and the restore still fails closed for the unknown owner.
  h.state.sessions = [];
  assert.equal(h.cache.restoreSessionSnapshot(), true);
  assert.equal(h.state.sessions[0].model_owner, null);
  assert.equal(h.state.sessions[0].model_observation_health?.status, 'unavailable');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Phone parity. PHONE = DESKTOP PARITY: the phone offers the same machine choice,
// the same payload field, the same chip and the same registry card as
// public/js/core/session-commands.js renders (see tests/worktree-ui.test.js for the desktop half).
// ─────────────────────────────────────────────────────────────────────────────────────────────
const PHONE_REACHABLE = { instanceId: 'box-1', displayName: 'Box A', url: 'http://192.0.2.20:3456', health: 'reachable', lastSeenAt: 0 };
const PHONE_UNKNOWN = { instanceId: 'box-2', displayName: 'Studio', url: 'http://192.0.2.21:3456', health: 'unknown', lastSeenAt: 0 };
const PHONE_UNHEALTHY = { instanceId: 'box-3', displayName: 'laptop-a2', url: 'http://192.0.2.22:3456', health: 'unhealthy', lastSeenAt: 0 };
const PHONE_UNREACHABLE = { instanceId: 'box-4', displayName: 'Attic', url: 'http://192.0.2.23:3456', health: 'unreachable', lastSeenAt: 0 };

test('phone: zero machines leaves nothing but this machine — no box option exists', () => {
  const helpers = loadMobileHelpers();
  const none = helpers.machineOptionsHtml([]);
  assert.equal(none.views.length, 0);
  // The restore option names THIS machine generically, never an OS word. With no
  // snapshot `self` yet (this harness has no standup), the fallback is the machine-generic literal.
  assert.equal(none.html, '<option value="">This computer</option>');
  assert.deepEqual(plain(helpers.machineState()), [], 'the hub-less default is an empty registry');
});

test('phone: the same card-state table — unknown/unhealthy disabled with a reason, unreachable absent', () => {
  const helpers = loadMobileHelpers();
  const all = helpers.machineOptionsHtml([PHONE_REACHABLE, PHONE_UNKNOWN, PHONE_UNHEALTHY, PHONE_UNREACHABLE]);
  assert.equal(all.views.map((view) => view.id).join(','), 'box-1,box-2,box-3');
  assert.equal(all.views.map((view) => view.disabled).join(','), 'false,true,true');
  assert.equal(all.html.includes('box-4'), false, 'an unreachable box is not offered on the phone either');
  assert.match(all.html, /<option value="box-1">◈ Box A<\/option>/);
  assert.match(all.html, /— health unknown — the box is not answering probes/);
  assert.match(all.html, /— unhealthy — the box is up but its hub is degraded/);
  assert.match(all.html, /<option value="box-2" disabled>/);
  assert.doesNotMatch(helpers.machineOptionsHtml([PHONE_UNREACHABLE]).html, /box-4/);
});

test('phone: the row chip is the desktop presenter field for field (and absent locally)', () => {
  const helpers = loadMobileHelpers();
  assert.equal(helpers.machineChipHtml({ machine: '' }), '', 'a local phone row renders exactly as it did before');
  const remote = helpers.machineChipHtml({ id: 's1', machine: 'box-1', machineName: 'Box A', machineHealth: 'reachable' });
  assert.match(remote, /class="machine-chip"/);
  assert.match(remote, /data-machine-name="Box A"/);
  assert.match(remote, /data-machine-health="reachable"/);
  assert.match(remote, />◈ Box A</);
  assert.match(remote, /title="Runs on Box A"/);
  const unreachable = helpers.machineChipHtml({ id: 's1', machine: 'box-1', machineName: 'Box A', machineHealth: 'unreachable' });
  assert.match(unreachable, /class="machine-chip unreachable"/);
  assert.match(unreachable, />⚠ Box A</);
  assert.match(unreachable, /unreachable \(showing its last known state\)/);
  // Same facts off the wire's snake_case twins.
  assert.match(helpers.machineChipHtml({ machine: 'box-1', machine_name: 'Studio' }), />◈ Studio</);
});

test('phone: the session row carries the chip for a box session and not for a local one', () => {
  const helpers = loadMobileHelpers({ SessionHomeBuckets: require('../public/js/session-home-buckets.js') });
  const local = helpers.sessionRowHtml({ id: 's1', title: 'Fix the thing', agent: 'claude', machine: '' });
  assert.doesNotMatch(local, /machine-chip/);
  const remote = helpers.sessionRowHtml({ id: 's2', title: 'Fix the thing', agent: 'claude', machine: 'box-1', machineName: 'Box A' });
  assert.match(remote, /machine-chip/);
  assert.match(remote, />◈ Box A</);
});

test('phone: choosing a box lists the BOX projects and prefills the same repo as the picked project', () => {
  const helpers = loadMobileHelpers();
  const local = [
    { path: '/Users/example-someone/other', gitRemoteKey: 'github.com/acme/other' },
    { path: '/Users/example-someone/widgets', gitRemoteKey: 'github.com/acme/widgets' },
    { path: '/Users/example-someone/scratch', gitRemoteKey: '' },
  ];
  const box = [
    { path: '/home/example/other', gitRemoteKey: 'github.com/acme/other' },
    { path: '/home/example/widgets', gitRemoteKey: 'github.com/acme/widgets' },
    { path: '/home/example/loose', gitRemoteKey: '' },
  ];
  assert.equal(helpers.sameRepoProject(local, '/Users/example-someone/widgets', box), '/home/example/widgets',
    'the picked project, not the first repo both machines share');
  assert.equal(helpers.sameRepoProject(local, '/Users/example-someone/scratch', box), '',
    'a project with no remote never matches a box row with no remote');
  assert.equal(helpers.sameRepoProject(local, '/Users/example-someone/gone', box), '');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  assert.match(app, /\$\('new-session-machine'\)\?\.addEventListener\('change'/, 'the sheet re-lists projects when the machine changes');
  assert.match(app, /api\(`\/api\/projects\?machine=\$\{encodeURIComponent\(machine\)\}`\)/, 'the box answers its own project list');
  assert.match(app, /if \(String\(\$\('new-session-machine'\)\?\.value \|\| ''\)\.trim\(\) !== machine\) return;/,
    'a late answer for a machine no longer selected is dropped');
});

// The old phone card (a loopback-gated inline register form plus a bare Remove) was
// REPLACED IN PLACE by public/m/machines.js — the phone twin of public/js/app/machines-page.js. Same
// groups, same badges, same actions, same Add dialog; the register form's legacy URL path now lives
// inside that dialog on both surfaces, so the card itself no longer carries it.
test('phone: the Machines page lists every registry row with the desktop page\'s own actions', () => {
  const helpers = loadMobileHelpers();
  const card = helpers.machinesCardHtml([PHONE_REACHABLE, PHONE_UNREACHABLE]);
  assert.match(card, /class="mp-card mp-self" data-machine-id=""/, 'This Mac renders first');
  assert.match(card, /data-machine-id="box-1" data-health="reachable"/);
  assert.match(card, /class="mp-name"[^>]*value="Box A"/);
  assert.match(card, /<span class="mp-status" data-tone="ok">Online · seen just now<\/span>/, 'the ONE status line is the desktop page\'s own');
  assert.match(card, /data-machine-id="box-4" data-health="unreachable"/, 'the page lists every health, unlike the picker');
  assert.match(card, /data-machine-remove="box-1"/, 'PHONE = DESKTOP PARITY: Remove is offered on the phone too');
  assert.match(card, /data-machine-new-session="box-1"/);
  assert.match(card, /data-machine-toggle="box-1" data-machine-field="favorite"/);
  assert.doesNotMatch(card, /data-machine-register>/, 'the inline register form is gone — it lives in the Add dialog now');
  assert.doesNotMatch(card, /loopback only/, 'the read-only loopback note is gone with the form');
  assert.match(helpers.machinesCardHtml([]), /No other machines registered yet/);
});

test('phone: the new-session sheet hides the machine field at zero machines and sends the same payload field', () => {
  const markup = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  assert.match(markup, /<label class="field-label" id="new-session-machine-field" hidden>/);
  assert.match(markup, /<select id="new-session-machine"><\/select>/);
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  assert.match(app, /machineField\.hidden = views\.length === 0/);
  assert.match(app, /if \(request\.machine\) payload\.machine = request\.machine;/,
    'the phone create frame carries the same machine field the desktop frame does');
});
