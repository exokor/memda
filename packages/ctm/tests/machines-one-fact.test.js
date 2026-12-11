// @test-inputs: ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/machine-access-shared.js ../public/js/machine-pool-shared.js ../public/js/machine-pool-hub-bridge.js ../public/js/fleet-settings-view.js ../public/js/app/machines-page.js ../public/index.html ../public/js/index/

'use strict';

// The Machines page says each fact ONCE, in the words of the surface that owns it.
//
//   The fleet banner is ONE line (the catch-up `explain` is gone);
//   THIS hub's own card does not repeat the banner's catch-up as a pill — every other machine's
//          pill is unchanged;
//   "Make coordinator — <backup>" claims a copy only when that machine is really ready;
//   The relay-setup block is not offered when the row's access fact already says connected, and
//          it carries no second "Internet access" label of its own;
//   The block lists only what is left to do, as plain sentences, with the member's own codes
//          kept in `data-code` rather than rendered, and a link to the Setup → Access page.
//
// The modules under test are the SHIPPED ones: the pure view model and its card builders are required
// directly, and the presenter/card cases run the same classic scripts public/index.html loads into one
// vm realm, in the page's own order (the harness). Nothing here copies client code and no DOM library
// is requested — the layout/overlap check is the isolated-browser pass, not this file's.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadMachinesPage, NOW } = require('./helpers/machines-page-harness.js');
const M = require('../public/js/machines-view-model.js');

// The raw-code shape the page refuses to RENDER (it may still ride an attribute).
const RAW_CODE = /\b[a-z]+(_[a-z0-9]+)+\b/;

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
function hubBlock(overrides) {
  return Object.assign({
    configured: true,
    enabled: true,
    revision: 3,
    state: 'ready',
    historyMode: 'on-demand',
    coordinatorIds: ['hub-1'],
    capabilities: ['hub-role-v1'],
    checkedAt: NOW,
    observed: { state: 'ready', ready: true, reason: '', observedAt: NOW },
  }, overrides || {});
}

function selfHub(overrides) {
  return Object.assign({
    instanceId: 'hub-1',
    displayName: 'box-c',
    hub: hubBlock(),
    population: {
      configured: true, revision: 4, poolId: 'abcdefghijkl',
      assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: ['hub-1'] },
    },
  }, overrides || {});
}

function facts(overrides) {
  return Object.assign({
    now: NOW,
    pool: { hasPool: true, problems: [], members: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } },
    rows: [],
    selfHub: selfHub(),
    self: { instanceId: 'hub-1', settings: { displayName: 'box-c' } },
    pending: {},
  }, overrides || {});
}

/** The hub's own catching-up state: pooled and still copying shared history (lib/hub-role-lifecycle reasons). */
function catchingUpFacts(reason) {
  return facts({
    rows: [{ instanceId: 'box-a', displayName: 'box-a', health: 'reachable' }],
    selfHub: selfHub({ hub: hubBlock({ observed: { state: 'degraded', ready: false, reason: reason || 'data_catching_up', observedAt: NOW } }) }),
  });
}

/** The migrating-hub fixture: an access row whose own state is `connected`. */
function connectedRow() {
  return {
    instanceId: 'box-2',
    displayName: 'Box Mac',
    transport: 'relay',
    access: { methods: [{ pluginId: 'cloudflared', enabled: true, enrolled: true, connector: 'connected', availability: 'available' }] },
  };
}

/** NO coordinator assigned — the access view owns the internet row on every card. */
function unassignedFacts() {
  return facts({
    selfHub: selfHub({
      population: {
        configured: true, revision: 4, poolId: 'abcdefghijkl',
        assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: [] },
      },
    }),
  });
}

/** A coordinator id that resolves to nothing on this page (never the literal "A machine"). */
function orphanCoordinatorFacts() {
  return facts({
    selfHub: selfHub({
      population: {
        configured: true, revision: 4, poolId: 'abcdefghijkl',
        assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: ['ghost-1'] },
      },
    }),
  });
}

/** The access method a matrix relay state implies — the view's own state follows its connector. */
function matrixMethod(connected) {
  return { pluginId: 'relay', availability: 'available', enabled: true, enrolled: connected, connector: connected ? 'connected' : 'off' };
}

/** The relay block's own state for a matrix relay state: absent / not enrolled / enrolled + connected. */
function matrixRelay(state) {
  if (state === 'absent') return null;
  return state === 'connected'
    ? { state: 'enrolled', steps: [] }
    : { state: 'not_enrolled', steps: [{ id: 'service', status: 'pending', detail: 'not_installed' }] };
}

/** Only the text a reader sees: tags (and their attributes) removed. */
function visibleText(html) {
  return String(html).replace(/<[^>]*>/g, ' ');
}

// One realm for the whole file: the page's own script order, so every name below is the shipped one.
let realm = null;
function page() {
  if (!realm) realm = loadMachinesPage({});
  return realm.context;
}

// ── The fleet banner is ONE line ───────────────────────────────────────────────────────────────────────
test('the fleet banner renders exactly one line — no repeating explain', () => {
  const f = M.machinesFleetStatus(catchingUpFacts());
  assert.equal(f.state, 'FS-6');
  assert.equal(f.sentence, 'Catching up on shared history from box-c');
  assert.equal(f.explain, undefined, 'FS-6 carries no second line of its own');
  assert.equal(f.action, null);
  // And the bar the page actually paints has the sentence ONCE, in its sentence line.
  const html = M.machinesFleetBarHtml(f);
  assert.equal((html.match(/Catching up on shared history/g) || []).length, 1, html);
  assert.equal((html.match(/mpc-fleet-explain/g) || []).length, 0, html);
  assert.equal(visibleText(html).trim().replace(/\s+/g, ' '), 'Catching up on shared history from box-c');
});

test('the ROTATION sub-branch keeps its own distinct line and explain', () => {
  const f = M.machinesFleetStatus(facts({
    rows: [{ instanceId: 'box-a', displayName: 'box-a', health: 'reachable' }],
    pool: { hasPool: true, problems: ['rotation_waiting'], members: [], secret: { of: 3, converged: 1, waiting: ['box-a'] } },
  }));
  assert.equal(f.state, 'FS-6');
  assert.equal(f.sentence, 'Pooled · 2 machines still picking up the new pool key');
  assert.equal(f.explain, 'A sleeping machine catches up when it wakes.');
});

// ── The pill is suppressed on THIS hub's own card only ─────────────────────────────────────
test('the catch-up pill is hidden on this hub\'s own card while the banner says catching up', () => {
  const ctx = page();
  const catchUp = hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } });
  const view = ctx.machineHubNormalize(catchUp, { now: NOW });
  // The readiness label IS the banner's own sentence — which is why it is the banner's to say.
  assert.equal(ctx.machineHubReadiness(view, { now: NOW }).label, 'Catching up on shared history');

  const selfHtml = ctx.machineHubCardHtml(view, { instanceId: 'hub-1', name: 'box-c', now: NOW, selfInstanceId: 'hub-1' });
  assert.equal(selfHtml.indexOf('machine-hub-pill'), -1, selfHtml);
  assert.equal(selfHtml.indexOf('Catching up on shared history'), -1, selfHtml);
  // The card still says what it always said about the role and the technical proof.
  assert.match(selfHtml, /data-machine-hub-role="hub-1"/);
  assert.match(selfHtml, /Technical details/);
  assert.match(selfHtml, /data-hub-reason="data_catching_up"/);
});

test('every OTHER machine keeps its pill, including the same reason', () => {
  const ctx = page();
  const catchUp = hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } });
  const view = ctx.machineHubNormalize(catchUp, { now: NOW });
  const otherHtml = ctx.machineHubCardHtml(view, { instanceId: 'box-a', name: 'box-a', now: NOW, selfInstanceId: 'hub-1' });
  assert.match(otherHtml, /class="machine-hub-pill machine-hub-pill-[a-z]+">Catching up on shared history</);
});

test('the self card keeps every OTHER pill (a ready hub, a failed one, the coordinator)', () => {
  const ctx = page();
  const ready = ctx.machineHubCardHtml(ctx.machineHubNormalize(hubBlock(), { now: NOW }), { instanceId: 'hub-1', name: 'box-c', now: NOW, selfInstanceId: 'hub-1' });
  assert.match(ready, />Ready</, 'a ready hub still wears its status pill');
  const failed = ctx.machineHubCardHtml(
    ctx.machineHubNormalize(hubBlock({ state: 'failed', observed: { state: 'failed', ready: false, reason: 'promote_failed', observedAt: NOW } }), { now: NOW }),
    { instanceId: 'hub-1', name: 'box-c', now: NOW, selfInstanceId: 'hub-1' },
  );
  assert.match(failed, /machine-hub-pill/);
  // The coordinator pill is the card's JOB, not the banner's fact, so it is never suppressed.
  const coordinator = ctx.machineHubCardHtml(ctx.machineHubNormalize(hubBlock(), { now: NOW }), {
    instanceId: 'hub-1', name: 'box-c', now: NOW, selfInstanceId: 'hub-1',
    switchView: null, coordinator: { configured: true, primaryId: 'hub-1', backupId: '', rows: [] },
  });
  assert.match(coordinator, /machine-hub-pill-ok">Coordinator</);
});

// ── The parenthetical follows that machine's readiness ─────────────────────────────────────
test('"already has a copy" only when the backup is ready; otherwise "still copying history"', () => {
  const ctx = page();
  const options = (hubOverrides) => ({
    instanceId: 'box-b', name: 'box-c', now: NOW, selfInstanceId: 'hub-1', switchView: null,
    coordinator: { configured: true, primaryId: 'hub-1', backupId: 'box-b', rows: [{ instanceId: 'hub-1', health: 'reachable', lastSeenAt: NOW }] },
    hub: hubOverrides,
  });
  const ready = ctx.machineHubActions(ctx.machineHubNormalize(hubBlock(), { now: NOW }), options());
  assert.equal(ready.coordinatorKind, 'switch');
  assert.equal(ready.coordinatorVerb, 'Make coordinator — box-c (already has a copy)');

  const catchingUp = ctx.machineHubActions(
    ctx.machineHubNormalize(hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } }), { now: NOW }),
    options(),
  );
  assert.equal(catchingUp.coordinatorKind, 'switch');
  assert.equal(catchingUp.coordinatorVerb, 'Make coordinator — box-c (still copying history)');

  // The stale-proof case is NOT ready either: an unproven copy is never claimed.
  const stale = ctx.machineHubActions(
    ctx.machineHubNormalize(hubBlock({ observed: { state: 'ready', ready: true, reason: '', observedAt: NOW - 10 * 60000 } }), { now: NOW }),
    options(),
  );
  assert.equal(stale.coordinatorVerb, 'Make coordinator — box-c (still copying history)');

  // A machine that is NOT the backup keeps its bare verb, whichever readiness it reports.
  const notBackup = ctx.machineHubActions(ctx.machineHubNormalize(hubBlock(), { now: NOW }), {
    instanceId: 'box-c', name: 'box-c', now: NOW, switchView: null,
    coordinator: { configured: true, primaryId: 'hub-1', backupId: 'box-b', rows: [] },
  });
  assert.equal(notBackup.coordinatorVerb, 'Make coordinator — box-c');
});

test('the rendered button carries the same wording', () => {
  const ctx = page();
  const actions = ctx.machineHubActions(
    ctx.machineHubNormalize(hubBlock({ observed: { state: 'degraded', ready: false, reason: 'native_catching_up', observedAt: NOW } }), { now: NOW }),
    { instanceId: 'box-b', name: 'box-c', now: NOW, switchView: null, coordinator: { configured: true, primaryId: 'hub-1', backupId: 'box-b', rows: [] } },
  );
  const html = ctx.machineHubCoordinatorButtonHtml(actions, { instanceId: 'box-b' });
  assert.match(html, />Make coordinator — box-c \(still copying history\)</);
  assert.equal(html.indexOf('already has a copy'), -1);
});

// ── The relay-setup block is subordinate to the access fact ────────────────────────────────
test('a row whose access fact already says connected is offered no relay setup', () => {
  const ctx = page();
  const row = Object.assign(connectedRow(), { relay: { state: 'service_running', steps: [{ id: 'dns', status: 'pending', detail: 'relay_dns_account_pending' }] } });
  // The access fact row's own state — the field the card prints as "Enabled · connected".
  assert.equal(ctx.machineRemoteAccessView(row, {}).state, 'connected');
  assert.equal(ctx.machinesCardRelaySetupHtml(row, {}), '', 'nothing to offer for something already on');

  const card = ctx.machinesCardAccessHtml(row, false, NOW, undefined, undefined, facts(), undefined);
  assert.equal(card.indexOf('Turn on internet access'), -1, card);
  assert.equal((card.match(/Internet access/g) || []).length, 1, 'the access fact row is the ONE owner of that label');
});

// A card the role decides is NOT the one to set up offers nothing at all — no
// control, no folded list, no relay state — even when its own relay state says not enrolled.
test('a not-needed card renders no "Turn on internet access" and no folded step list', () => {
  const ctx = page();
  const row = {
    instanceId: 'box-9', displayName: 'Box Nine', health: 'reachable', transport: 'relay', peerCredential: 'pool',
    relay: { state: 'not_enrolled', steps: [{ id: 'service', status: 'pending', detail: 'not_installed' }] },
  };
  assert.equal(ctx.machinesCardAccessRole(row, facts()), 'not-needed');
  const card = ctx.machinesCardAccessHtml(row, false, NOW, undefined, undefined, facts(), undefined);
  assert.equal((card.match(/Turn on internet access/g) || []).length, 0, 'no control on a not-needed card');
  assert.equal(card.indexOf('data-relay-steps'), -1, 'no folded list on a not-needed card');
  assert.equal(card.indexOf('data-relay-setup'), -1, 'no relay state block on a not-needed card');
  assert.match(card, /Not needed — reached through /);
});

test('when access is NOT connected the block renders, and still there is only ONE "Internet access"', () => {
  const ctx = page();
  const row = {
    instanceId: 'box-2',
    displayName: 'Box Mac',
    relay: { state: 'service_installed', steps: [{ id: 'service', status: 'pending', detail: 'not_installed' }] },
  };
  const block = ctx.machinesCardRelaySetupHtml(row, {});
  assert.notEqual(block, '');
  assert.match(block, /data-relay-setup="service_installed"/);
  assert.match(block, />Turn on internet access</);
  assert.equal(block.indexOf('Internet access'), -1, 'no second label of its own');
  // The state-label span is gone — the row's own label carries that meaning.
  assert.equal(block.indexOf('data-relay-state-label'), -1, 'no state-label span');
  assert.equal(block.indexOf('Service installed'), -1, 'the state word is no longer painted here');

  // A card with NO coordinator assigned keeps today's facts — the view owns the row and
  // the relay control renders beside it. (A coordinator-assigned card is covered by the matrix below.)
  const card = ctx.machinesCardAccessHtml(row, false, NOW, undefined, undefined, unassignedFacts(), undefined);
  assert.equal((card.match(/Internet access/g) || []).length, 1, 'the fact row stays the one owner');
  assert.equal((card.match(/Turn on internet access/g) || []).length, 1);
});

test('the flag and the state guard are unchanged (off ⇒ nothing; ready ⇒ nothing)', () => {
  const ctx = page();
  const row = { instanceId: 'box-2', relay: { state: 'not_enrolled', steps: [] } };
  assert.equal(ctx.machinesCardRelaySetupHtml(row, {}).indexOf('Turn on internet access') >= 0, true);
  assert.equal(ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2', relay: { state: 'ready', steps: [] } }, {}), '');
  assert.equal(ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2' }, {}), '');
  ctx.CTM_RELAY_HUB_SETUP = false;
  try {
    assert.equal(ctx.machinesCardRelaySetupHtml(row, {}), '');
  } finally {
    ctx.CTM_RELAY_HUB_SETUP = true;
  }
});

// ── Only what is left to do, in plain sentences, with the Setup link ───────────────────────
const STEP_FIXTURE = [
  { id: 'managed_record', status: 'skipped', detail: 'already_enrolled' },
  { id: 'enrollment', status: 'done', detail: 'box-2.example.com' },
  { id: 'consent', status: 'pending', detail: 'disabled_by_user' },
  { id: 'service', status: 'failed', detail: 'relay_client_unavailable' },
  { id: 'running', status: 'pending', detail: 'stale_path' },
  { id: 'dns', status: 'pending', detail: 'relay_dns_account_pending' },
  { id: 'certificate', status: 'pending', detail: 'relay_cert_expired' },
  { id: 'extra', status: 'weird_build_state', detail: 'some_unmapped_code' },
];

test('done and skipped steps are not rendered at all', () => {
  const ctx = page();
  const html = ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2', relay: { state: 'service_installed', steps: STEP_FIXTURE } }, {});
  assert.match(html, /data-relay-steps/);
  assert.equal(html.indexOf('data-step="managed_record"'), -1, 'a skipped step is behind us');
  assert.equal(html.indexOf('data-step="enrollment"'), -1, 'a done step is behind us');
  for (const id of ['consent', 'service', 'running', 'dns', 'certificate']) {
    assert.match(html, new RegExp('data-step="' + id + '"'), id + ' is still to do');
  }
  // The order the member measured is the order the reader sees.
  const order = ['consent', 'service', 'running', 'dns', 'certificate'].map((id) => html.indexOf('data-step="' + id + '"'));
  assert.deepEqual(order.slice().sort((a, b) => a - b), order);
});

test('no rendered line is a raw code — the code rides data-code', () => {
  const ctx = page();
  const html = ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2', relay: { state: 'service_installed', steps: STEP_FIXTURE } }, {});
  const text = visibleText(html);
  assert.equal(RAW_CODE.test(text), false, text.trim().replace(/\s+/g, ' '));
  // …and the codes the member measured are still readable, as data.
  for (const code of ['disabled_by_user', 'relay_client_unavailable', 'stale_path', 'relay_dns_account_pending', 'relay_cert_expired']) {
    assert.match(html, new RegExp('data-code="' + code + '"'), code);
  }
  // A code this build cannot word is dropped from the sentence rather than painted.
  assert.match(html, /data-step="extra" data-step-status="weird_build_state" data-code="some_unmapped_code"/);
  assert.equal(text.indexOf('some_unmapped_code'), -1);
  // An unmeasurable STATUS is the pending word, never the raw status token.
  assert.equal(text.indexOf('weird_build_state'), -1);
  assert.equal(RAW_CODE.test(text.replace(/data-code="[^"]*"/g, '')), false);
});

test('each remaining step reads as its own label, its detail only where it is news', () => {
  const ctx = page();
  const html = ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2', relay: { state: 'service_installed', steps: STEP_FIXTURE } }, {});
  // The FIRST pending step names the blocker; a failed step carries " — failed" and its own detail; the
  // later pending steps are the label alone (the summary already says they are to do).
  assert.match(html, /Record your consent<span[^>]*> Relay use is switched off on this machine\.<\/span>/);
  assert.match(html, /Install the background service — failed<span[^>]*> The relay client is missing from this installation\.<\/span>/);
  assert.match(html, />Start the service<\/li>/);
  assert.match(html, />Publish the DNS\/CAA record<\/li>/);
  assert.match(html, />Get the certificate<\/li>/);
  // The pending word "to do" is gone from the list — the summary says it once.
  assert.doesNotMatch(html, /— to do/);
  // The success word appears on NO step: nothing is called done before the member measured it.
  assert.equal((html.match(/— done</g) || []).length, 0);
  assert.equal((html.match(/— already done</g) || []).length, 0);
});

test('7 pending steps fold under one summary, with the first step\'s detail only', () => {
  const ctx = page();
  const steps = ['consent', 'service', 'running', 'dns', 'certificate', 'managed_record', 'enrollment']
    .map((id) => ({ id, status: 'pending', detail: 'not_installed' }));
  const html = ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2', relay: { state: 'not_enrolled', steps } }, {});
  // Exactly one button and one folded `<details>`, WITHOUT `open` (no failure, no failed step).
  assert.equal((html.match(/Turn on internet access/g) || []).length, 1);
  assert.equal((html.match(/data-machine-relay-setup="/g) || []).length, 1);
  assert.equal((html.match(/<details data-relay-steps data-el="B30">/g) || []).length, 1);
  assert.equal(html.indexOf('<details data-relay-steps data-el="B30" open>'), -1, 'nothing failed, so the list stays folded');
  assert.match(html, /<summary>Setup steps · 7 to do<\/summary>/);
  // Exactly ONE li carries a detail sentence — the first pending step.
  assert.equal((html.match(/The background service is not installed yet\./g) || []).length, 1);
  assert.equal((html.match(/<span class="mpc-note">/g) || []).length, 1);
});

test('the state label, the Setup → Access link and " — to do" are all gone', () => {
  const ctx = page();
  const row = { instanceId: 'box-2', relay: { state: 'not_enrolled', steps: [] } };
  const desktop = ctx.machinesCardRelaySetupHtml(row, {});
  assert.equal(desktop.indexOf('data-relay-state-label'), -1, 'no state-label span');
  assert.equal(desktop.indexOf('data-relay-setup-link'), -1, 'no Setup → Access link');
  assert.equal(desktop.indexOf('Open Setup'), -1, 'no Setup → Access text');
  assert.doesNotMatch(desktop, /— to do/);
  // The kept hooks are still there.
  assert.match(desktop, /data-machine-relay-setup="box-2"/);
  assert.match(desktop, /data-relay-setup="not_enrolled"/);
  // A row with no steps to do folds nothing at all.
  assert.equal(desktop.indexOf('data-relay-steps'), -1, 'no list when there is nothing to do');
  const phone = ctx.machinesCardRelaySetupHtml(row, { classes: ctx.MACHINES_CARD_CLASSES_PHONE });
  assert.equal(phone.indexOf('data-relay-setup-link'), -1);
  // The phone uses the same builder, so the hooks are identical on both surfaces.
  assert.match(phone, /data-machine-relay-setup="box-2"/);
  assert.match(phone, /data-relay-setup="not_enrolled"/);
});

// ── Every code one-step-setup.js can put in a visible step is worded ───────────────────
test('a step with only its code still reads as a sentence, never as the code', () => {
  const ctx = page();
  // The visible-status codes plugins/relay/src/one-step-setup.js emits for a step `detail`
  // (its own literals plus the adoption reasons in setup/parts/01-relay-usage.js and policy.js).
  const codes = [
    'already_enrolled', 'already_on', 'already_installed', 'running', 'job_loaded',
    'migrated_legacy_config', 'adopted_client_enrollment', 'consent_recorded', 'service_installed',
    'dns_verified', 'cert_issued', 'no_client_config', 'adoption_pending', 'disabled_by_user',
    'relay_not_enrolled', 'not_enrolled', 'enrollment_pending', 'would_enable', 'policy_off',
    'relay_client_unavailable', 'not_installed', 'stale_path', 'not_loaded',
    'relay_dns_account_pending', 'relay_dns_not_verified', 'relay_cert_pending', 'relay_cert_expired',
    'relay_settings_corrupt', 'relay_settings_instance_mismatch', 'other_instance', 'write_failed',
    'invalid_hostname', 'hostname_mismatch', 'client_not_ready', 'instance_unavailable', 'disabled',
  ];
  for (const code of codes) {
    const html = ctx.machinesCardRelaySetupHtml({ instanceId: 'box-2', relay: { state: 'enrolled', steps: [{ id: 'service', status: 'pending', detail: code }] } }, {});
    assert.match(html, new RegExp('data-code="' + code + '"'), code + ' keeps its code as data');
    const text = visibleText(html);
    assert.equal(RAW_CODE.test(text), false, code + ' leaked into the visible text: ' + text.trim());
    assert.equal(text.indexOf('_'), -1, code + ' put a raw token in the sentence: ' + text.trim());
  }
});

// ── The role matrix — ONE internet fact, and the role decides the control ──
// A card's internet access has exactly ONE owner, decided by role. The matrix walks every role the
// helper can return against every relay state, on BOTH surfaces (the same builders, the two class maps),
// and pins the three enforcement facts: the control's exact count, one
// internet row per card, and no repeated `data-el` inside one card.
test('the role × relay matrix — one internet row, one data-el each, and the role decides the control', () => {
  const ctx = page();
  const RELAYS = ['absent', 'not_enrolled', 'connected'];
  const CASES = [
    { name: 'not-needed box', self: false, id: 'box-9', facts: facts },
    { name: 'not-needed self', self: true, id: 'self-mac', facts: facts },
    { name: 'coordinator box', self: false, id: 'hub-1', facts: facts },
    { name: 'coordinator self', self: true, id: 'hub-1', facts: facts },
    { name: 'unassigned box', self: false, id: 'box-9', facts: unassignedFacts },
  ];
  const seenRoles = new Set();
  for (const c of CASES) {
    for (const relay of RELAYS) {
      const f = c.facts();
      // The self card reads its own /api/access/status block; a box card its /api/machines row.
      const row = c.self === true
        ? { instanceId: c.id, accessStatus: { checkedAt: NOW, methods: [matrixMethod(relay === 'connected')] } }
        : {
          instanceId: c.id, displayName: 'Box Nine', health: 'reachable', transport: 'relay',
          url: 'http://192.0.2.9:3456', peerCredential: 'pool',
          access: { checkedAt: NOW, methods: [matrixMethod(relay === 'connected')] },
          relay: matrixRelay(relay),
        };
      const role = ctx.machinesCardAccessRole(row, f);
      seenRoles.add(role);
      // The expectation, from the role and the relay state alone: the control is offered only where
      // the internet fact is somebody's to set up — never on a non-coordinator card, never on this
      // machine's own card, and never beside a row that already reads connected.
      const wantButtons = (role !== 'not-needed' && c.self !== true && relay === 'not_enrolled') ? 1 : 0;
      for (const surface of ['desktop', 'phone']) {
        const classes = surface === 'phone' ? M.MACHINES_CARD_CLASSES_PHONE : undefined;
        const html = ctx.machinesCardAccessHtml(row, c.self, NOW, classes, undefined, f);
        const label = c.name + ' / relay ' + relay + ' / ' + surface;
        assert.equal((html.match(/data-access-row="internet"/g) || []).length, 1, label + ': exactly one internet row');
        assert.equal((html.match(/Internet access/g) || []).length, 1, label + ': the label appears once');
        assert.equal((html.match(/Turn on internet access/g) || []).length, wantButtons, label + ': the relay control count');
        assert.equal(html.indexOf('Remote access:'), -1, label + ': the old second line is gone');
        const els = [...html.matchAll(/data-el="([^"]*)"/g)].map((m) => m[1]);
        assert.equal(new Set(els).size, els.length, label + ': no repeated data-el (' + els.join(',') + ')');
        assert.equal(html.indexOf('A machine'), -1, label + ': never the literal fallback');
        // The two census ids the specs look for, on their own rows, plus the self chrome host.
        assert.match(html, new RegExp('data-access-row="reached" data-el="' + (c.self ? 'A17' : 'B25') + '"'), label + ': the reached row keeps its id');
        assert.match(html, new RegExp('data-access-row="internet" data-el="' + (c.self ? 'A18' : 'B26') + '"'), label + ': the internet row keeps its id');
        if (c.self) assert.match(html, /data-el="A21" data-chrome-row-host/, label + ': the chrome host is A21');
      }
    }
  }
  // A staleness guard: a fourth role would fail here.
  assert.deepEqual([...seenRoles].sort(), ['coordinator', 'not-needed', 'unassigned']);
  // An unresolvable coordinator id reads "the coordinator" — never "A machine".
  const orphan = ctx.machinesCardAccessHtml({
    instanceId: 'box-9', displayName: 'Box Nine', health: 'reachable', transport: 'relay', peerCredential: 'pool',
  }, false, NOW, undefined, undefined, orphanCoordinatorFacts());
  assert.match(orphan, /Not needed — reached through the coordinator/);
  assert.equal(orphan.indexOf('A machine'), -1);
  // The two-argument call is unchanged — the miss text is still the literal default.
  assert.equal(M.machinesVmNameForId('nope', facts()), 'A machine');
  assert.equal(M.machinesVmNameForId('nope', facts(), ''), '');
});

// ── The permission block is its own group, on both surfaces ──────────────────────
test('the box card wraps "What <name> may do on this box" in a Permissions group', () => {
  const ctx = page();
  const facts = unassignedFacts();
  const row = { instanceId: 'box-2', displayName: 'Box Two', health: 'reachable', peerCredential: 'pool' };
  const desktop = ctx.machinesCardAccessHtml(row, false, Date.now(), undefined, undefined, facts);
  assert.match(desktop, /<div data-el="B23" class="mpc-access-group" data-access-group="permissions">/);
  const phone = ctx.machinesCardAccessHtml(row, false, Date.now(), ctx.MACHINES_CARD_CLASSES_PHONE, undefined, facts);
  assert.match(phone, /<div data-el="B23" class="mp-access-group" data-access-group="permissions">/);
  const self = ctx.machinesCardAccessHtml(row, true, Date.now(), undefined, undefined, facts);
  assert.doesNotMatch(self, /data-access-group="permissions"/, 'the self card has no Permissions group');
});
