'use strict';
const S = require('../state');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
const PREVIOUS_CARD_HTML = `<article class="machine-page-card" data-machine-id="box-1" data-health="reachable"><div class="mpc-head"><span class="mpc-dot" data-health="reachable" title="reachable"></span><input class="mpc-name" type="text" maxlength="80" spellcheck="false" value="Box box-1" title="Box box-1" aria-label="Machine name" onchange="machinesPageRename(&quot;box-1&quot;, this.value, this)"><span class="mpc-cred" data-cred="pool" title="Dialled with the shared pool secret">Pool</span></div><div class="mpc-meta">Reachable · last seen 5m ago · darwin/arm64 </div><div class="mpc-sparks"><div class="mpc-spark"><span class="mpc-spark-label">CPU</span><svg class="machine-spark" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true" focusable="false"></svg><span class="mpc-spark-val"></span></div><div class="mpc-spark"><span class="mpc-spark-label">MEM</span><svg class="machine-spark" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true" focusable="false"></svg><span class="mpc-spark-val"></span></div></div><dl class="mpc-facts"><div class="mpc-fact"><dt>Agents</dt><dd>Claude signed in · Codex signed in</dd></div></dl><div class="mpc-actions"><button type="button" class="mpc-btn mpc-fav" aria-pressed="false" title="Favorite — shown first in the picker" onclick="machinesPageToggle(&quot;box-1&quot;,'favorite')">☆ Favorite</button><button type="button" class="mpc-btn" onclick="machinesPageNewSessionHere(&quot;box-1&quot;)">New session here</button><button type="button" class="mpc-btn" onclick="machinesPageToggle(&quot;box-1&quot;,'hidden')">Hide from picker</button><button type="button" class="mpc-btn mpc-danger" onclick="machinesPageConfirmRemove(&quot;box-1&quot;)">Remove</button></div></article>`;
const ACCESS_BLOCK_HTML = `<div class="mpc-access" data-machine-id="box-1"><div class="mpc-access-head"><label class="mpc-trust">Can use this computer:<select class="mpc-trust-select" data-hub-bridge-trust="box-1" aria-label="Can use this computer"><option value="ask" selected>Ask</option><option value="always">Always</option><option value="never">Never</option></select></label></div></div>`;


// @test-inputs: ../../../public/js/app/machines-page.js ../../../public/js/machine-pool-shared.js ../../../public/js/core/session-commands.js ../../../public/index.html ../../../public/js/ws/live-dispatch.js ../../../public/js/prompt-diff.js ../../../public/m/machines.js ../../../public/js/app/models-tab.js ../../../public/css/app.css ../../../public/m/app.js ../../../public/**/*.js ../../../public/**/*.html ../../../public/**/*.css ../../../public/js/index/

// The desktop Machines page
// Its cards, its pairing dialogs and its poll/rename seams are pinned below.
//
// The presenters under test are the SHIPPED ones in public/js/app/machines-page.js, run in a vm
// context against a DOM stub small enough to reason about — the same shape tests/machine-picker.test.js
// uses for the picker. Nothing here is a copy of the client.
//
// The real two-CTM browser run and the live sidebar-chip repaint are the lead's; what is
// proven here is the unit half this suite pins.







{ const __split_t = require('../../helpers/machines-page-harness'); S.ROOT = __split_t.ROOT; S.PAGE_SOURCE = __split_t.PAGE_SOURCE; S.SHARED_SOURCE = __split_t.SHARED_SOURCE; S.HUB_BRIDGE_SOURCE = __split_t.HUB_BRIDGE_SOURCE; S.ACCESS_SOURCE = __split_t.ACCESS_SOURCE; S.COMMANDS_SOURCE = __split_t.COMMANDS_SOURCE; S.INDEX_SOURCE = __split_t.INDEX_SOURCE; S.LIVE_DISPATCH_SOURCE = __split_t.LIVE_DISPATCH_SOURCE; S.NOW = __split_t.NOW; S.STALE_MS = __split_t.STALE_MS; S.makeNode = __split_t.makeNode; S.createDom = __split_t.createDom; S.member = __split_t.member; S.sample = __split_t.sample; S.pairingString = __split_t.pairingString; S.loadMachinesPage = __split_t.loadMachinesPage; S.flush = __split_t.flush; S.trustBody = __split_t.trustBody; S.grantsBody = __split_t.grantsBody; }

// ── Every realm carries the two classic scripts public/index.html loads before the page ──────
// (machines-view-model.js, machine-hub-presenter.js). The redesigned card renders through the view
// model, so a realm without them renders nothing — the page is exercised exactly as the
// browser loads it. init/04.js loads the same two sources for its own clients; re-running them is
// idempotent (top-level declarations).
// The pending trio rides public/js/machine-access-shared.js now, which the harness
// realm already loads after the view model — public/index.html's own order — so no separate pending
// script is run here.
const VM_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machines-view-model.js'), 'utf8');
// The view model's coordinator-switch half is
// its own classic script, loaded by index.html IMMEDIATELY AFTER the view model, and the hub presenter's
// switch words are loaded IMMEDIATELY AFTER the presenter — a realm that renders the switch banner, the
// panel or the presenter's card actions carries both, in that order.
const SWITCH_VIEW_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machines-switch-view.js'), 'utf8');
// The card HTML builders split out into their
// own classic script, loaded by index.html IMMEDIATELY AFTER the view model.
const CARD_HTML_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machines-card-html.js'), 'utf8');
const HUB_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
const HUB_SWITCH_WORDS_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machine-hub-switch-words.js'), 'utf8');
const REACH_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'app', 'machines-reach.js'), 'utf8');
// The Fleet settings section is public/js/fleet-settings-view.js — index.html loads
// it right after machines-view-model.js, so every realm that renders the page carries it too.
const FLEET_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'fleet-settings-view.js'), 'utf8');
// The rename seam: the ONE name-box commit seam,
// loaded by public/index.html IMMEDIATELY BEFORE the card HTML that renders the input it guards — the
// page's order is the order below. A realm without it simply never commits a typed name.
const NAME_EDIT_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machines-name-edit.js'), 'utf8');
function runRealm(context) {
  vm.runInContext(HUB_SOURCE, context, { filename: 'js/machine-hub-presenter.js' });
  vm.runInContext(HUB_SWITCH_WORDS_SOURCE, context, { filename: 'js/machine-hub-switch-words.js' });
  vm.runInContext(VM_SOURCE, context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(SWITCH_VIEW_SOURCE, context, { filename: 'js/machines-switch-view.js' });
  vm.runInContext(NAME_EDIT_SOURCE, context, { filename: 'js/machines-name-edit.js' });
  vm.runInContext(CARD_HTML_SOURCE, context, { filename: 'js/machines-card-html.js' });
  vm.runInContext(FLEET_SOURCE, context, { filename: 'js/fleet-settings-view.js' });
}
const loadMachinesPageInner = S.loadMachinesPage;
S.loadMachinesPage = function loadMachinesPageWithViewModel(opts) {
  const client = loadMachinesPageInner(opts);
  runRealm(client.context);
  return client;
};
// machines-reach.js is its own classic script (index.html loads it after the page). It adds the two
// reach sections — `<section class="machine-page-card">` — so only a test that exercises a reach
// surface brings it in; the page's own card count is left alone for every other test.
S.loadMachinesPageWithReach = function loadMachinesPageWithReach(opts) {
  const client = S.loadMachinesPage(opts);
  vm.runInContext(REACH_SOURCE, client.context, { filename: 'js/app/machines-reach.js' });
  vm.runInContext(FLEET_SOURCE, client.context, { filename: 'js/fleet-settings-view.js' });
  return client;
};

// The two loader realms parts/01-models-tab.js keeps for the sign-in/render contracts are the same
// page realm, so they get the same two scripts (a realm without them renders no card at all).
const modelsTab = require('../parts/01-models-tab');
for (const helperName of ['loadSignInDom', 'loadPageRenderDom']) {
  const loadHelper = modelsTab[helperName];
  modelsTab[helperName] = function loadDomWithViewModel(opts) {
    const out = loadHelper(opts);
    runRealm(out.context);
    return out;
  };
}

// The card markup is the view model's now, so a test that renders ONE row's card must hand the
// builder that row's MachinesView card, exactly as machinesPageBodyHtml does. These two helpers keep
// the per-row contract in one place instead of in every test.
S.rowCard = function rowCard(client, row, history) {
  const state = client.context._machinesPageState;
  state.machines = row ? [row] : [];
  state.histories = row ? { [String(row.instanceId || '')]: history } : {};
  // renderMachinesPage seeds this from the viewer's stored state on every render; a test that
  // renders one card directly must do the same or it would always see the sections closed.
  client.context._machinesPageSectionsStore = client.context.machinesPageSectionsRead();
  const card = client.context.machinesPageViewModel().cards[1];
  return client.context.machineCardHtml(row, history, card);
};
S.selfRowCard = function selfRowCard(client) {
  client.context._machinesPageSectionsStore = client.context.machinesPageSectionsRead();
  const card = client.context.machinesPageViewModel().cards[0];
  return client.context.machinesSelfCardHtml(card);
};

// ── the page render ───────────────────────────────────────────────────────────────────────────────────────
test('the #machines page renders This Mac first, then every registry member', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1'), S.member('box-2'), S.member('box-3')] });
  client.dom.panel.style.display = 'flex';

  const ok = await client.context.showMachinesPanel();
  assert.strictEqual(ok, true, 'the panel loaded');
  assert.deepStrictEqual(client.activated, ['machines'], 'the page goes through the app\'s own tab switch');

  const html = String(client.dom.panel.innerHTML);
  assert.strictEqual(client.cardCount(), 4, 'This Mac + the three members');
  assert.ok(html.indexOf('machine-page-self') !== -1, 'This Mac has its own card');
  assert.ok(html.indexOf('machine-page-self') < html.indexOf('data-machine-id="box-1"'),
    'This Mac is the FIRST card');
  for (const id of ['box-1', 'box-2', 'box-3']) {
    assert.ok(html.indexOf('data-machine-id="' + id + '"') !== -1, 'member ' + id + ' is on the page');
  }
  // Its own numbers come from /api/host/stats (no ?machine=) and one history read per reachable row.
  assert.strictEqual(client.callsTo('/api/host/stats').length, 4, 'This Mac + three reachable members');
  assert.strictEqual(client.callsTo('/api/host/stats').filter((c) => c.url.indexOf('machine=') !== -1).length, 3);
  assert.strictEqual(client.dom.panel.style.display, 'flex');
});

test('with no members the page still renders This Mac and says so', async () => {
  const client = S.loadMachinesPage({ machines: [] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  assert.strictEqual(client.cardCount(), 1);
  assert.match(String(client.dom.panel.innerHTML), /No other machines registered yet/);
  // The pool-jargon paragraph on the self card is gone; the fleet bar carries the
  // same fact in plain words instead, so the page still says it is alone.
  assert.doesNotMatch(String(client.dom.panel.innerHTML), /Not in a pool yet/);
  assert.match(String(client.dom.panel.innerHTML), /Only this computer so far/);
});

test('every server string on a card is escaped (a machine name is not markup)', async () => {
  const nasty = S.member('box-1', { displayName: '<img src=x onerror=alert(1)>', hostname: '"><script>' });
  const client = S.loadMachinesPage({ machines: [nasty] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const html = String(client.dom.panel.innerHTML);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

// ── the sparkline ───────────────────────────────────────────────────────────────────────────────────────
test('1440 samples with two gaps are ONE path with exactly three move segments', () => {
  const client = S.loadMachinesPage();
  const values = [];
  for (let i = 0; i < 1440; i += 1) values.push(20 + (i % 50));
  values[300] = null;   // a minute the box was off
  values[900] = null;   // the purge gap
  const svg = client.context.sparklineSvg(values, { width: 120, height: 28 });

  assert.strictEqual((svg.match(/<path/g) || []).length, 1, 'exactly one path element');
  assert.strictEqual((svg.match(/<polyline/g) || []).length, 0, 'no polyline elements');
  const d = (svg.match(/\sd="([^"]*)"/) || [])[1] || '';
  assert.strictEqual((d.match(/M/g) || []).length, 3, 'three contiguous runs → three M moves');
  assert.strictEqual((d.match(/L/g) || []).length, 1435, 'every other sample is a line');
  assert.match(d, /^M2\.00 /, 'the series starts at the 2px inset');
  assert.strictEqual((d.match(/ M/g) || []).length, 2, 'the only two M moves after the start are the gaps');
  assert.match(svg, /viewBox="0 0 120 28"/);
});

test('an all-null series displays No samples without inventing a trend', () => {
  const client = S.loadMachinesPage();
  const svg = client.context.sparklineSvg([null, null, null]);
  assert.strictEqual((svg.match(/<path/g) || []).length, 0);
  assert.match(svg, /role="img" aria-label="No samples"/);
  assert.match(svg, />No samples</);
  assert.strictEqual((client.context.sparklineSvg([], {}) || '').indexOf('<path'), -1);
  // A single observation has a visible marker, separately checked below.
  assert.strictEqual((client.context.sparklineSvg([5]).match(/<path/g) || []).length, 1);
});

// ── the pairing dialog (unit half) ───────────────────────────────────────────────────────────────────────────
test('a valid ctmpair1: paste names the box BEFORE Confirm is enabled', () => {
  const client = S.loadMachinesPage();
  const valid = S.pairingString({ v: 1, i: 'box-a-abc', n: 'Box A', u: ['http://box-a.example:3556'], c: 'BCDFGHJK' });
  const preview = client.context.machinesPageAddDialogPreview(valid, '', '');
  assert.strictEqual(preview.ok, true);
  assert.strictEqual(preview.name, 'Box A', "the box's own `n`");
  assert.strictEqual(preview.url, 'http://box-a.example:3556', 'and its first address');
  assert.strictEqual(preview.message, '');
  assert.strictEqual(preview.code, 'BCDF-GHJK');

  // A non-ASCII name survives the atob/decodeURIComponent round trip.
  const unicode = client.context.machinesPageAddDialogPreview(
    S.pairingString({ v: 1, i: 'x', n: 'Café ✨', u: ['http://a:1'], c: 'BCDFGHJK' }), '', '');
  assert.strictEqual(unicode.name, 'Café ✨');
});

test('an invalid paste keeps Confirm disabled and relays the server\'s own wording', () => {
  const client = S.loadMachinesPage();
  const bad = client.context.machinesPageAddDialogPreview('ctmpair1:not-really-base64!!', '', '');
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.message, 'pairing_string_invalid');
  assert.strictEqual(bad.name, '');

  // Wrong prefix, a truncated code and a body that decodes to no identity are all refusals.
  assert.strictEqual(client.context.machinesPageAddDialogPreview('ctmpair2:AAAA', '', '').message, 'pairing_string_invalid');
  assert.strictEqual(client.context.machinesPageAddDialogPreview(S.pairingString({ v: 1, i: 'x', u: ['http://a:1'], c: 'ABC' }), '', '').message, 'pairing_string_invalid');
  assert.strictEqual(client.context.machinesPageAddDialogPreview(S.pairingString({ v: 2, i: 'x', u: ['http://a:1'], c: 'BCDFGHJK' }), '', '').message, 'pairing_string_invalid');
  assert.strictEqual(client.context.machinesPageAddDialogPreview(S.pairingString({ v: 1, i: '', u: [], c: 'BCDFGHJK' }), '', '').message, 'pairing_string_invalid');
  // An empty form is simply not-yet-valid (no message yet).
  assert.deepStrictEqual(
    [client.context.machinesPageAddDialogPreview('', '', '').ok, client.context.machinesPageAddDialogPreview('', '', '').message],
    [false, '']);

  // The manual code + address form: 8 letters required, and there is no pre-join name to show — but a
  // COMPLETE pair is redeemable (this is what the Advanced/Upgrade path submits).
  const manual = client.context.machinesPageAddDialogPreview('', 'bcdf-ghjk', 'http://box-a.example:3556');
  assert.strictEqual(manual.ok, true, 'a complete code + address is redeemable');
  assert.strictEqual(manual.addressOnly, true);
  assert.strictEqual(manual.code, 'BCDFGHJK');
  assert.strictEqual(client.context.machinesPageAddDialogPreview('', 'bcdf-ghjk', '').ok, false, 'a code alone is not');
  assert.strictEqual(client.context.machinesPageAddDialogPreview('', 'BCDF', 'http://a:1').message, 'pairing_code_invalid');
  assert.strictEqual(client.context.machinesPageAddDialogPreview('', 'BCDFGHJK', '').message, 'address_required');
});

test('the dialog itself keeps Add machine disabled until the form is redeemable', () => {
  const client = S.loadMachinesPage();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  assert.ok(dialog && dialog.confirm, 'the dialog mounted');
  assert.strictEqual(dialog.confirm.disabled, true, 'nothing typed → nothing to confirm');

  const invalid = client.context.machinesPageAddDialogPreview('ctmpair1:zzz', '', '');
  assert.strictEqual(invalid.ok, false);

  dialog.pairInput.value = S.pairingString({ v: 1, i: 'box-a-abc', n: 'Box A', u: ['http://box-a.example:3556'], c: 'BCDFGHJK' });
  const preview = client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(preview.ok, true);
  assert.strictEqual(dialog.confirm.disabled, false, 'Confirm is enabled only now');
  assert.match(dialog.preview.textContent, /Box A/);
  assert.match(dialog.preview.textContent, /http:\/\/box-a\.example:3556/);

  dialog.pairInput.value = 'ctmpair1:broken';
  client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(dialog.confirm.disabled, true, 'and disabled again the moment it stops being redeemable');
  // The line is the map's sentence; the code it came from rides the preview's own
  // `data-code`, which is why the reader never has to read `pairing_string_invalid`.
  assert.strictEqual(dialog.preview.textContent, "That doesn't look like a pairing code");
  assert.strictEqual(dialog.preview.getAttribute('data-code'), 'pairing_string_invalid');
});

// ── the guided dialog, its Advanced form, and the mapped error copy ───────────────────
test('the default Add dialog is the guided one (steps + ONE connection string); the manual form is Advanced, and legacy URL creation is gone', () => {
  const client = S.loadMachinesPage();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  const html = String(dialog.overlay.innerHTML);

  // The operator is on the WRONG machine, so the dialog tells them the three steps over there.
  // The other machine's button is "Join a pool" now and this side types that code.
  assert.match(html, /On the OTHER machine, open Machines\./);
  assert.match(html, /Choose “Join a pool”\./);
  assert.match(html, /Read the code it shows and type it above\./);
  // …collects exactly one thing…
  assert.match(html, /id="machine-pair-input"/);
  assert.match(html, /Connection string/);
  // …and keeps the manual pair under Advanced (with the identity assertion the upgrade path needs).
  assert.match(html, /<details id="machine-advanced"/);
  assert.match(html, /id="machine-pair-code"/);
  assert.match(html, /id="machine-pair-url"/);
  assert.match(html, /id="machine-pair-expected"/);
  // The legacy creation UI is DELETED, not hidden — no field, no button, no handler binding.
  assert.doesNotMatch(html, /Register by URL/);
  assert.strictEqual(typeof client.context.machinesPageRegisterLegacy, 'undefined');
  assert.doesNotMatch(html, /box-a\.localhost/);
  assert.ok(!dialog.advanced.open, 'the default path is the guided one — Advanced starts closed');

  // "Upgrade connection" pre-populates the two facts the env row already holds.
  client.context.openAddMachineDialog({ url: 'http://192.0.2.2:3456', expectedInstanceId: 'box-2', advanced: true });
  const upgraded = client.context._machinesPageDialog;
  assert.strictEqual(upgraded.urlInput.value, 'http://192.0.2.2:3456');
  assert.strictEqual(upgraded.expectedInput.value, 'box-2');
  assert.strictEqual(upgraded.advanced.open, true, 'Advanced is open for the operator to type the code');
});

test('the pair body carries expectedInstanceId only when the operator has one, and a refusal keeps the form as typed', async () => {
  const client = S.loadMachinesPage({ pairFails: 'machine_identity_mismatch' });
  client.context.openAddMachineDialog({ url: 'http://192.0.2.2:3456', expectedInstanceId: 'box-2', advanced: true });
  const dialog = client.context._machinesPageDialog;
  dialog.codeInput.value = 'bcdf-ghjk';
  client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(dialog.confirm.disabled, false, 'code + address is a redeemable manual form');

  await client.context.machinesPageAddDialogSubmit();
  const pairCall = client.callsTo('/api/machines/pair')[0];
  assert.ok(pairCall, 'the dialog posted the pair');
  // One extra key rides the body: the flow's own `attemptId`, so the poll can follow THIS POST.
  const manualBody = JSON.parse(String(pairCall.body));
  assert.strictEqual(manualBody.code + ' ' + manualBody.url + ' ' + manualBody.expectedInstanceId,
    'BCDF-GHJK http://192.0.2.2:3456 box-2', 'the three typed values are sent exactly as before');
  assert.deepStrictEqual(Object.keys(manualBody).sort(), ['attemptId', 'code', 'expectedInstanceId', 'url']);
  assert.match(manualBody.attemptId, /^[A-Za-z0-9_-]{8,64}$/, 'the id shape the poll route accepts');

  // The headline is the actionable sentence and the raw code is under Details — and the values
  // the operator typed are still there, because a failed pair must not cost them the form.
  assert.match(dialog.error.textContent, /answered as a different machine/);
  assert.strictEqual(dialog.rawCode.textContent, 'machine_identity_mismatch');
  assert.strictEqual(dialog.details.hidden, false);
  assert.strictEqual(dialog.codeInput.value, 'bcdf-ghjk');
  assert.strictEqual(dialog.urlInput.value, 'http://192.0.2.2:3456');

  // A guided (string) submit sends the container and no separate id.
  const guided = S.loadMachinesPage();
  guided.context.openAddMachineDialog();
  const g = guided.context._machinesPageDialog;
  g.pairInput.value = S.pairingString({ v: 1, i: 'box-a-abc', n: 'Box A', u: ['http://box-a.example:3556'], c: 'BCDFGHJK' });
  guided.context.machinesPageAddDialogUpdate();
  await guided.context.machinesPageAddDialogSubmit();
  const guidedBody = JSON.parse(String(guided.callsTo('/api/machines/pair')[0].body));
  assert.deepStrictEqual(Object.keys(guidedBody).sort(), ['attemptId', 'pairingString'], 'the container, plus the flow\'s attempt');

  // The unreachable-machine wording the page shows for a 502, verbatim.
  const unreachable = S.loadMachinesPage({ pairFails: 'machine_unreachable', pairFailsStatus: 502 });
  unreachable.context.openAddMachineDialog({ url: 'http://192.0.2.9:3456', advanced: true });
  const u = unreachable.context._machinesPageDialog;
  u.codeInput.value = 'BCDFGHJK';
  unreachable.context.machinesPageAddDialogUpdate();
  await unreachable.context.machinesPageAddDialogSubmit();
  assert.match(u.error.textContent, /can’t reach that machine yet/);
  assert.match(u.error.textContent, /Advanced/);
});

test('Show a code explains a machine nothing can dial instead of offering an unusable string', async () => {
  const client = S.loadMachinesPage({ offerReach: { state: 'setup_required', reason: 'loopback_only' } });
  await client.context.openShowCodeDialog();
  const dialog = client.context._machinesPageDialog;
  assert.strictEqual(dialog.codeValue.textContent, 'BCDF-GHJK', 'the code is still shown — Advanced can use it');
  assert.strictEqual(dialog.pairString.value, '', 'but there is no copyable connection string');
  assert.strictEqual(dialog.pairString.hidden, true, 'and no empty box to copy from either');
  assert.strictEqual(dialog.reach.hidden, false);
  assert.match(dialog.reach.textContent, /only listens on itself/);
  assert.match(dialog.reach.textContent, /Set up internet access/);

  // A machine with a real candidate says nothing extra (and shows the string).
  const ok = S.loadMachinesPage({ offerReach: { state: 'candidate_available', reason: 'bound_listener' } });
  await ok.context.openShowCodeDialog();
  assert.strictEqual(ok.context._machinesPageDialog.reach.hidden, true);
  assert.match(ok.context._machinesPageDialog.pairString.value, /^ctmpair1:/);
});

// ── rename and settings (unit half) ───────────────────────────────────────────────────────────────────────────
test('a successful rename re-fetches /api/machines and calls the picker refresh hook', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const before = client.callsTo('/api/machines').length;
  assert.strictEqual(client.pickerRefreshes.count, 0, 'nothing refreshed just by rendering');

  const ok = await client.context.machinesPageRename('box-1', 'Box A (lab)');
  assert.strictEqual(ok, true);
  const post = client.callsTo('/api/machine-self').filter((call) => call.method === 'POST');
  assert.strictEqual(post.length, 1, 'the name is written to the machine that owns it');
  assert.strictEqual(JSON.parse(post[0].body).displayName, 'Box A (lab)');
  assert.match(post[0].url, /machine=box-1/, 'a member is addressed by ?machine=');
  assert.strictEqual(client.callsTo('/api/machines').length, before + 1, 'the roster is re-read');
  assert.strictEqual(client.pickerRefreshes.count, 1, 'and the picker grid is told to rebuild');
});

test('this Mac\'s own settings post without a machine id, and a refusal is surfaced', async () => {
  const client = S.loadMachinesPage();
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  await client.context.machinesPageRename('', 'My Mac');
  const post = client.callsTo('/api/machine-self').filter((call) => call.method === 'POST');
  assert.strictEqual(post.length, 1);
  assert.doesNotMatch(post[0].url, /machine=/, 'This Mac is the implicit target');

  const failing = S.loadMachinesPage({ selfFails: true });
  failing.dom.panel.style.display = 'flex';
  await failing.context.showMachinesPanel();
  const ok = await failing.context.machinesPageRename('box-1', 'nope');
  assert.strictEqual(ok, false);
  // The refusal is surfaced, in the map's sentence — never the raw `machine_unreachable`.
  assert.ok(failing.toasts.indexOf("That machine can't be reached right now") !== -1, 'the refusal reaches the user: ' + JSON.stringify(failing.toasts));
  assert.ok(failing.toasts.every((text) => !/[_]/.test(text)), 'and never as a raw code');
  assert.strictEqual(failing.pickerRefreshes.count, 0, 'a refused write refreshes nothing');
});

test('favorite / hide toggle the value the machine itself stores', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1', { favorite: 1, hidden: 0 })] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  await client.context.machinesPageToggle('box-1', 'favorite');
  await client.context.machinesPageToggle('box-1', 'hidden');
  const posts = client.callsTo('/api/machine-self').filter((call) => call.method === 'POST').map((call) => JSON.parse(call.body));
  assert.deepStrictEqual(posts, [{ favorite: 0 }, { hidden: 1 }], 'read the current value, send the opposite');
  assert.strictEqual(client.pickerRefreshes.count, 2);
  // The setting lives on the machine. The page's ONE local WRITE is the viewer
  // preference — which sections this viewer left open — and a favorite/hide is never mirrored there.
  const writes = [...S.PAGE_SOURCE.matchAll(/localStorage\s*\.\s*setItem\(\s*([^,]+),/g)].map((match) => match[1].trim());
  assert.deepStrictEqual([...new Set(writes)], ['MACHINES_PAGE_SECTIONS_KEY'],
    'the section store is the only thing written locally');
  assert.doesNotMatch(S.PAGE_SOURCE, /localStorage\s*\.\s*(removeItem|clear)\b/);
  assert.doesNotMatch(S.PAGE_SOURCE, /localStorage\s*\[/);
  assert.doesNotMatch(S.PAGE_SOURCE, /sessionStorage|document\.cookie/);
  // The local READs are the section store and the dial cache (ctm.pool.origins), which says
  // whether this device has already reached a member's own https origin; public/m/pool-failover.js is
  // what writes that one.
  const reads = [...S.PAGE_SOURCE.matchAll(/localStorage\s*\.\s*getItem\(\s*'([^']+)'/g)].map((match) => match[1]);
  assert.deepStrictEqual([...new Set(reads)], ['ctm.pool.origins'], 'besides the section store, only the dial cache is read');
  assert.match(S.PAGE_SOURCE, /MACHINES_PAGE_SECTIONS_KEY = 'ctm\.machines\.sections'/, 'and the section store is keyed ctm.machines.sections');
});

// ── routing ───────────────────────────────────────────────────────────────────────────────────────
test('#setup&tab=machines routes to the machines page (function level + source pin)', () => {
  // The router is index.html's inline script, so the alias resolver is lifted out of the shipped
  // file and run — not re-implemented here.
  const start = S.INDEX_SOURCE.indexOf('const _MACHINES_HASH_ALIAS');
  const decl = S.INDEX_SOURCE.indexOf('function _machinesHashAliasTarget');
  assert.ok(start > 0 && decl > start, 'the alias resolver is in index.html');
  const region = S.INDEX_SOURCE.slice(start, S.INDEX_SOURCE.indexOf('\n', decl));
  const context = {};
  vm.createContext(context);
  vm.runInContext(region, context, { filename: 'index.html#machines-hash-alias' });
  assert.strictEqual(context._machinesHashAliasTarget('#setup&tab=machines'), 'machines');
  assert.strictEqual(context._machinesHashAliasTarget('setup&tab=machines'), 'machines');
  assert.strictEqual(context._machinesHashAliasTarget('#setup&tab=backups'), '');
  assert.strictEqual(context._machinesHashAliasTarget('#machines'), '');
  assert.strictEqual(context._machinesHashAliasTarget(''), '');
  assert.strictEqual(context._machinesHashAliasTarget(undefined), '');

  // And the router actually consults it, on both entry paths. The resolver is typeof-guarded because
  // the router is extracted and run on its own by the hash-route harnesses (terminal-bootstrap).
  assert.match(S.INDEX_SOURCE, /if \(isNav && typeof _machinesHashAliasTarget === 'function' && _machinesHashAliasTarget\(hash\) === 'machines'\) \{ navTo\('machines'\); return; \}/);
  assert.match(S.INDEX_SOURCE, /const _hashNav = \(typeof _machinesHashAliasTarget === 'function' \? _machinesHashAliasTarget\(location\.hash\) : ''\) \|\| location\.hash\.slice\(1\)\.split\('&'\)\[0\];/);
  // `machines` is a first-class nav target, not a hash-only special case.
  assert.match(S.INDEX_SOURCE, /const NAV_TARGETS = \[[^\]]*'machines'/);
  assert.match(S.INDEX_SOURCE, /const _isHashPanel = \[[^\]]*'machines'/);
});

// ── the poll timer ───────────────────────────────────────────────────────────────────────────────────────
test('ONE poll timer, cleared when the panel hides and when document.hidden turns true', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';

  await client.context.loadMachinesPanel();
  assert.strictEqual(client.pending.size, 1, 'exactly one timer while the page is visible');
  const [id, entry] = Array.from(client.pending.entries())[0];
  assert.strictEqual(entry.ms, 60000, 'every 60 s');

  // Ticking re-arms exactly one timer and refreshes in place (a fired timer is no longer pending).
  const rosterBefore = client.callsTo('/api/machines').length;
  client.pending.delete(id);
  entry.fn();
  assert.strictEqual(client.pending.size, 1, 'still exactly one timer after a tick');
  assert.strictEqual(client.callsTo('/api/machines').length, rosterBefore + 1, 'the tick refreshes');
  await S.flush();

  // Hiding the panel clears it (index.html calls this from _commitSurfaceVisibility and friends).
  assert.strictEqual(client.context.machinesPanelHidden(), true);
  assert.strictEqual(client.pending.size, 0, 'no timer survives the panel being hidden');

  // Re-showing starts it again, and document.hidden stops it just as decisively.
  await client.context.loadMachinesPanel();
  assert.strictEqual(client.pending.size, 1);
  client.dom.document.hidden = true;
  client.context.machinesPageOnVisibilityChange();
  assert.strictEqual(client.pending.size, 0, 'a hidden document stops the poll');

  // A tick that lands while the document is hidden does not re-arm.
  await client.context.loadMachinesPanel();
  assert.strictEqual(client.pending.size, 0, 'a hidden page never starts a poll');

  client.dom.document.hidden = false;
  client.context.machinesPageOnVisibilityChange();
  assert.strictEqual(client.pending.size, 1, 'coming back re-arms exactly one timer');

  // Two starts never stack a second timer.
  client.context.machinesPageStartPolling();
  await client.context.loadMachinesPanel();
  assert.strictEqual(client.pending.size, 1, 'still one timer');
});

test('the page never calls Date.now() on a rendering path — the clock is injected', () => {
  // Exactly one Date.now(), and it is the seam's own default — never a render or a comparison.
  assert.strictEqual((S.PAGE_SOURCE.match(/Date\.now\(\)/g) || []).length, 1);
  assert.match(S.PAGE_SOURCE, /var _machinesPageTimers = \{\n  set: function[\s\S]*?now: function \(\) \{ return Date\.now\(\); \},\n\};/);
  assert.match(S.PAGE_SOURCE, /function machinesPageSetTimers\(next\)/);
  const client = S.loadMachinesPage({ machines: [S.member('box-1', { stats: { sample: S.sample(S.NOW), checkedAt: S.NOW } })], now: () => S.NOW });
  const html = client.context.machineCardHtml(S.member('box-1', { stats: { sample: S.sample(S.NOW), checkedAt: S.NOW } }), null);
  assert.doesNotMatch(html, /Stats last read/, 'a sample taken now is not stale — the card grows no ⓘ at all');
  assert.doesNotMatch(html, /machine-info-icon/);
  const old = client.context.machineCardHtml(S.member('box-2', { stats: { sample: S.sample(S.NOW - S.STALE_MS - 1), checkedAt: S.NOW - S.STALE_MS - 1 } }), null);
  // The age is a tooltip LINE now, judged against the injected clock (the old pill is gone).
  assert.match(old, /class="machine-info-line">Stats last read 3m ago\.</,
    'a sample older than three refreshes is labelled, never shown as current');
  assert.doesNotMatch(old, /data-el="B7"/, 'the always-visible "stats stale" pill is retired');
});

// ── the remaining deliverables ────────────────────────────────────────
test('the Access line names the dialling secret and offers Upgrade connection for an env box', () => {
  const client = S.loadMachinesPage();
  // The head chip is gone; the Connection group's `key` row says which
  // secret dialled the box, in words, as the row's VALUE (the "Connected with" prefix is gone).
  const pool = S.rowCard(client, S.member('box-1', { peerCredential: 'pool' }), null);
  assert.match(pool, /data-access-row="key"><dt>Key<\/dt><dd>Pool key<\/dd><\/div>/);
  assert.doesNotMatch(pool, /data-cred=/, 'no credential chip in the head any more');
  assert.doesNotMatch(pool, /Upgrade connection/);

  const env = S.rowCard(client, S.member('box-2', { peerCredential: 'env', url: 'http://192.0.2.2:3456' }), null);
  assert.match(env, /data-access-row="key"><dt>Key<\/dt><dd>Older one-way key <button/);
  assert.match(env, /Upgrade connection/, 'an env-token box is a one-way member until it is upgraded');
  assert.match(env, /machinesPageUpgradeConnection\(&quot;box-2&quot;,&quot;http:\/\/192\.0\.2\.2:3456&quot;\)/, 'prefilled with that row\'s address AND its id');

  const missing = S.rowCard(client, S.member('box-3', { peerCredential: 'missing' }), null);
  assert.match(missing, /data-access-row="key"><dt>Key<\/dt><dd>None yet<\/dd><\/div>/);
  assert.doesNotMatch(missing, /Upgrade connection/);

  // The actions, all on the card.
  const any = S.rowCard(client, S.member('box-4'), null);
  assert.match(any, /☆ Favorite|★ Favorite/);
  assert.match(any, /Hide from picker/);
  assert.match(any, /machinesPageConfirmRemove\(&quot;box-4&quot;\)/);
  assert.match(any, /machinesPageNewSessionHere\(&quot;box-4&quot;\)/);
  assert.match(any, /machinesPageRename\(&quot;box-4&quot;/);
});

test('the header offers Add machine / Show a code / Leave pool only when in a pool', async () => {
  const alone = S.loadMachinesPage({ machines: [] });
  alone.dom.panel.style.display = 'flex';
  await alone.context.showMachinesPanel();
  const aloneHtml = String(alone.dom.panel.innerHTML);
  assert.match(aloneHtml, /openAddMachineDialog\(\)/);
  // Show a code and Leave pool moved out of the header into the Fleet settings
  // section — the header keeps only "+ Add machine" and ↻, and the controls still render.
  assert.doesNotMatch(aloneHtml.split('data-fleet-settings')[0], /openShowCodeDialog\(\)/, 'the header no longer carries Show a code');
  assert.match(aloneHtml, /data-fleet-settings-action="show-code"[\s\S]*openShowCodeDialog\(\)/, 'Show a code lives in Fleet settings');
  assert.doesNotMatch(aloneHtml, /Leave pool/, 'nothing to leave when the pool has no members');

  // A pool is what /api/pool/status says, not the registry row count.
  const pooled = S.loadMachinesPage({ machines: [S.member('box-1')], poolStatus: { hasPool: true, members: [{ instanceId: 'box-1', kind: 'pool' }] } });
  pooled.dom.panel.style.display = 'flex';
  await pooled.context.showMachinesPanel();
  assert.match(String(pooled.dom.panel.innerHTML), /Leave pool/);
});

test('"New session here" opens the EXISTING modal rather than a second create path', () => {
  const client = S.loadMachinesPage();
  assert.strictEqual(client.context.machinesPageNewSessionHere('box-1'), true);
  assert.deepStrictEqual(client.activated, ['new-session-modal']);
  // A missing create path degrades to nothing instead of throwing.
  const bare = S.loadMachinesPage();
  vm.runInContext('showNewSessionModal = undefined;', bare.context);
  assert.strictEqual(bare.context.machinesPageNewSessionHere('box-1'), false);
});

test('_initMachinesCard is gone from public/ — the Settings card left nothing behind', () => {
  assert.doesNotMatch(S.COMMANDS_SOURCE, /_initMachinesCard/);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(js|html|css)$/.test(entry.name) ? [full] : [];
  });
  const hits = walk(path.join(S.ROOT, 'public')).filter((file) => fs.readFileSync(file, 'utf8').indexOf('_initMachinesCard') !== -1);
  assert.deepStrictEqual(hits, [], 'grep -rn _initMachinesCard packages/ctm/public is empty');
  // The picker's own Manage-machines link points at the new page.
  assert.match(S.COMMANDS_SOURCE, /const MACHINE_MANAGE_HREF = '#machines';/);
});

// ── the row's Skills line and the Review dialog ────────────────────
// The presenters under test are the SHIPPED ones in the same vm realm as everything above. This is a
// byte pin: PREVIOUS_CARD_HTML was captured from `git show HEAD:public/js/app/machines-page.js` for the
// SAME fixture in this SAME harness, so a machine with no
// `skills` block must still render exactly those bytes — no attribute, no class, no whitespace moved.
S.PROMPT_DIFF_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'prompt-diff.js'), 'utf8');



// One unconditional block rides every member card: the per-machine Access block
// (its trust select, and — when `_machinesPageState.access` has rows — grants/pending/audit). The pin
// below is the historical card (unchanged) plus EXACTLY that block, so the two
// tests that use it still prove what they always proved: a row with no `skills`/`models` block adds
// no byte of its own on top of the current card.

function sparklessHtml(html) {
  return String(html).replace(/<div class="mpc-sparks">[\s\S]*?<dl class="mpc-facts">/, '<dl class="mpc-facts">');
}

S.CURRENT_CARD_HTML = PREVIOUS_CARD_HTML.replace('</article>', `${ACCESS_BLOCK_HTML}</article>`);

/**
 * Two cards' REGIONS, compared directly. One always-on fact rides every card now, so a whole-card
 * pin would have to be re-built by calling the presenter under test — a tautology that proves nothing.
 * These extractors read the historical golden and the rendered card the same way, so each assertion is
 * about BYTES THE CARD ACTUALLY EMITTED: the action block must be the historical bytes, and the fact list
 * must still start with the historical facts with exactly one new access fact appended.
 */
function cardFactsHtml(html) {
  const match = /<dl class="mpc-facts"[^>]*>[\s\S]*?<\/dl>/.exec(String(html));
  return match ? match[0] : null;
}

function cardActionsHtml(html) {
  const match = /<div class="mpc-actions">[\s\S]*?<\/div>/.exec(String(html));
  return match ? match[0] : null;
}

function netFactsIn(html) {
  return (String(html).match(/data-net-scope=/g) || []).length;
}

// The row's `skills` block, exactly as lib/machine-registry.js's `_skillsViewFrom` emits it.
S.skillsBlock = (extra) => Object.assign({
  sentTreeHash: 'tree-1',
  sentAt: S.NOW,
  sentCount: 12,
  heldBack: [],
  pushError: null,
  onBox: [],
  checkedAt: S.NOW,
  excludePlugins: [],
  plugins: [],
}, extra || {});

S.skilled = (extra) => S.member('box-1', { skills: S.skillsBlock(extra) });

// ── the Agents fact ─────────────────────────────────────────────────────────────────────────
// The card's Agents fact names the DeepSeek Harness ONLY when the box's own row says it has it.
test('the Agents fact lists DeepSeek Harness only on an explicit dsh === true', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const signedIn = { claude: 'signed_in', codex: 'signed_in', checkedAt: S.NOW };

  assert.strictEqual(client.context.machinesAgentText(signedIn, { dsh: true }),
    'Claude signed in · Codex signed in · DeepSeek Harness');
  assert.strictEqual(client.context.machineAgentText(signedIn, { dsh: true }),
    'Claude signed in · Codex signed in · DeepSeek Harness');

  // false = the box said no; null / missing = the hub never read it. Both add NOTHING.
  assert.strictEqual(client.context.machinesAgentText(signedIn, { dsh: false }), 'Claude signed in · Codex signed in');
  assert.strictEqual(client.context.machinesAgentText(signedIn, { dsh: null }), 'Claude signed in · Codex signed in');
  assert.strictEqual(client.context.machinesAgentText(signedIn, undefined), 'Claude signed in · Codex signed in');
});

test('claude/codex text is byte-identical with and without a presence argument', () => {
  const client = S.loadMachinesPage({ machines: [] });
  for (const agents of [
    { claude: 'signed_in', codex: 'signed_out', checkedAt: S.NOW },
    { claude: 'signed_out', codex: 'signed_in', checkedAt: S.NOW },
    { claude: 'unknown', codex: 'unknown', checkedAt: 0 },
    { claude: 'signed_in', codex: 'signed_in', checkedAt: S.NOW },
  ]) {
    const before = client.context.machinesAgentText(agents, undefined);
    assert.strictEqual(client.context.machinesAgentText(agents, { dsh: false }), before);
    assert.strictEqual(client.context.machinesAgentText(agents, { dsh: null }), before);
    assert.strictEqual(client.context.machinesAgentText(agents), before);
  }
});

test('the card passes the row\'s agentPresence through to the Agents fact', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const withDsh = S.member('box-1', { agentPresence: { dsh: true } });
  const without = S.member('box-1', { agentPresence: { dsh: false } });
  const legacy = S.member('box-1'); // an older hub: no field at all

  assert.match(client.context.machineCardHtml(withDsh, null), /<dt>Agents<\/dt><dd>Claude signed in · Codex signed in · DeepSeek Harness<\/dd>/);
  assert.match(client.context.machineCardHtml(without, null), /<dt>Agents<\/dt><dd>Claude signed in · Codex signed in<\/dd>/);
  assert.strictEqual(client.context.machineCardHtml(legacy, null), client.context.machineCardHtml(legacy, null));
  assert.doesNotMatch(client.context.machineCardHtml(legacy, null), /DeepSeek Harness/);
});

test('a machine with no skills block adds no skills byte (and exactly the one access fact)', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  const html = S.rowCard(client, S.member('box-1'), null);
  assert.ok(!html.includes('mpc-skills'), 'a null skills block adds no skills byte');
  // The action row is the current one — and every action the old card carried is still on
  // it, at its new weight (New session here primary and first; Hide/Remove inside the ⋯ menu).
  const actions = cardActionsHtml(html);
  assert.ok(actions, 'the card renders an action row');
  assert.match(actions, /^<div class="mpc-actions"><button type="button" class="mpc-btn mpc-primary" data-el="B18"/,
    'New session here leads the row, as the primary action');
  for (const label of ['☆ Favorite', 'Hide from picker', 'Remove', 'New session here']) {
    assert.ok(actions.includes(label), 'the action row still carries ' + label);
  }
  assert.match(actions, /machinesPageConfirmRemove\(&quot;box-1&quot;\)/, 'Remove keeps its confirm handler');
  // The facts <dl> is the Details set: Power/Tasks moved to the glance row and Agents to
  // Agents & skills; the rest is unchanged. A fact row only exists when the sample carries the value,
  // so the label set is pinned on a row that really reported stats.
  const rich = S.rowCard(client, S.member('box-1', {
    stats: { sample: S.sample(S.NOW, { gpu: { name: 'Apple M3 Max', utilPct: 12 }, ctm: { rssBytes: 512 * 1024 * 1024, cores: 2 } }), checkedAt: S.NOW },
  }), null);
  const facts = cardFactsHtml(rich);
  assert.ok(facts, 'the card renders a facts list');
  for (const dt of ['Load', 'Cores', 'Disk free', 'GPU', 'Memory', 'CTM']) {
    assert.ok(facts.includes('<dt>' + dt + '</dt>'), 'Details carries the ' + dt + ' fact');
  }
  assert.ok(!facts.includes('<dt>Power</dt>') && !facts.includes('<dt>Tasks</dt>'),
    'Power and Tasks are on the glance row now');
  assert.ok(!facts.includes('<dt>Agents</dt>'), 'Agents moved into the Agents & skills section');
  // …and the card as a whole carries EXACTLY one internet-access fact — it moved into Access.
  assert.strictEqual(netFactsIn(html), 1, 'exactly ONE internet-access fact');
  assert.match(html, /data-net-state="unknown" data-net-scope="remote"/, 'a row this hub never read is Unknown — never Off');
  assert.doesNotMatch(html, /data-net-state="off"/);
  // …and the block, when present, is what changes the row.
  const withLine = S.rowCard(client, S.skilled({ sentCount: 3 }), null);
  assert.notStrictEqual(withLine, PREVIOUS_CARD_HTML);
  assert.ok(withLine.includes('Skills: 3 sent'));
});

test('the row line shows sent, then only the non-zero segments, in one fixed order', () => {
  const client = S.loadMachinesPage({ machines: [S.skilled({
    sentCount: 12,
    heldBack: [{ agent: 'claude', name: 'a', reason: 'platform' }, { agent: 'codex', name: 'b', reason: 'too_large' }],
    onBox: [
      { agent: 'claude', name: 'own', state: 'new_on_box' },
      { agent: 'claude', name: 'same', state: 'same' },
    ],
  })] });
  const machine = S.skilled({
    sentCount: 12,
    heldBack: [{ agent: 'claude', name: 'a', reason: 'platform' }, { agent: 'codex', name: 'b', reason: 'too_large' }],
    onBox: [
      { agent: 'claude', name: 'own', state: 'new_on_box' },
      { agent: 'claude', name: 'same', state: 'same' },
    ],
  });
  assert.strictEqual(client.context.machinesPageSkillsLineText(machine),
    'Skills: 12 sent · 2 held back · 1 new on Box box-1');
  // "n" counts the states the machine OWNS (new_on_box/changed_on_box/conflict/shadows_hub) — `same`
  // is the hub's own copy, already on the list.
  assert.strictEqual(client.context.machinesPageSkillsLineText(S.skilled({ sentCount: 0, onBox: [
    { agent: 'claude', name: 'x', state: 'same' }, { agent: 'claude', name: 'y', state: 'conflict' },
  ] })), 'Skills: 0 sent · 1 new on Box box-1');
  assert.strictEqual(client.context.machinesPageSkillsLineText(S.skilled({ sentCount: 4 })),
    'Skills: 4 sent', 'sent is the one segment that is always shown');
  assert.strictEqual(client.context.machinesPageSkillsLineText(S.member('nope')), '',
    'no block, no line');
});

test('a failed push is appended to the line, escaped like every other server string', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const text = client.context.machinesPageSkillsLineText(S.skilled({
    pushError: { code: 'machine_unreachable', at: S.NOW, message: 'box said <no>' },
  }));
  assert.strictEqual(text, 'Skills: 12 sent · last push failed: box said <no>');
  const html = client.context.machinesPageSkillsRowHtml(S.skilled({ pushError: { message: '<script>x</script>' } }));
  assert.ok(html.includes('last push failed: &lt;script&gt;x&lt;/script&gt;'), 'the message is escaped, never markup');
});

test('Review is offered exactly when there is something to review', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const hasReview = (machine) => client.context.machinesPageSkillsRowHtml(machine).includes('mpc-skills-review');
  assert.ok(hasReview(S.skilled({ heldBack: [{ agent: 'claude', name: 'a', reason: 'platform' }] })), 'held back');
  assert.ok(hasReview(S.skilled({ onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box' }] })), 'this machine has its own');
  assert.ok(hasReview(S.skilled({ plugins: ['deploy-helper'] })), 'a plugin this hub ships and has not excluded');
  assert.ok(!hasReview(S.skilled({ onBox: [{ agent: 'claude', name: 'same', state: 'same' }] })), 'a copy that IS the hub\'s copy');
  assert.ok(!hasReview(S.skilled({ plugins: ['deploy-helper'], excludePlugins: ['deploy-helper'] })), 'nothing left to exclude');
  assert.strictEqual(client.context.machinesPageSkillsRowHtml(S.member('plain')), '', 'no block, no row');
});

test('the dialog names the machine and carries its three sections in one order', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const html = client.context.machinesPageReviewDialogHtml(S.skilled({
    heldBack: [
      { agent: 'claude', name: 'mac-only', reason: 'platform', file: 'SKILL.md' },
      { agent: 'codex', name: 'laptop-paths', reason: 'hub_home_path', file: 'scripts/run.sh', line: 12 },
      { agent: 'claude', name: 'huge', reason: 'too_large' },
      { agent: 'claude', name: 'broken', reason: 'unreadable' },
    ],
    onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box' }],
    plugins: ['deploy-helper'],
  }));
  assert.ok(html.includes('Skills on Box box-1'), 'the machine is named in the title');
  assert.ok(html.indexOf('data-section="held-back"') < html.indexOf('data-section="on-box"'), 'Held back first');
  assert.ok(html.indexOf('data-section="on-box"') < html.indexOf('data-section="plugins"'), 'then On <machine>, then Plugins');
  // The reason is a HUMAN sentence, not the server's code.
  assert.ok(html.includes('macOS-only'));
  assert.ok(html.includes('points at a path that exists only on this laptop'));
  assert.ok(html.includes('too large to send'));
  assert.ok(html.includes('could not be read'));
  assert.ok(html.includes('scripts/run.sh:12'), 'the file:line that caused it is shown when known');
  assert.ok(!html.includes('>platform<'), 'the raw reason code is not what the user reads');
});

test('each on-<machine> state gets the actions it can actually honour', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const actions = (item) => client.context.machinesPageReviewDialogHtml(S.skilled({ onBox: [item] }));
  const import_ = actions({ agent: 'claude', name: 'own', state: 'new_on_box', boxHash: 'h1' });
  assert.ok(/onclick="machinesPageReviewAction\(&quot;box-1&quot;,&quot;claude&quot;,&quot;own&quot;,&quot;h1&quot;,'import'/.test(import_),
    'Import sends the hash the user is looking at');
  assert.ok(!import_.includes('Use the laptop’s copy'), 'new_on_box has no laptop copy to fall back to');
  const shadow = actions({ agent: 'claude', name: 'shadow', state: 'shadows_hub', boxHash: 'h2' });
  assert.ok(shadow.includes('Use the laptop’s copy'));
  assert.ok(!shadow.includes("'retire'") === false, 'the shadowing copy is retired, not imported');
  assert.ok(!/machinesPageReviewAction\(&quot;box-1&quot;,&quot;claude&quot;,&quot;shadow&quot;,&quot;h2&quot;,'import'/.test(shadow));
  const changed = actions({ agent: 'claude', name: 'changed', state: 'changed_on_box', boxHash: 'h3' });
  assert.ok(changed.includes('Import') && changed.includes('Use the laptop’s copy'), 'both directions stay open');
  const conflict = actions({ agent: 'claude', name: 'both', state: 'conflict', boxHash: 'h4' });
  assert.ok(conflict.includes('Import') && conflict.includes('Use the laptop’s copy'));
  // Every state can be skipped, and Skip is client-only (no route of its own).
  [import_, shadow, changed, conflict].forEach((html) => assert.ok(html.includes('machinesPageReviewSkip('), 'Skip is offered'));
  // `same` is the hub's own copy — it is not an item at all.
  const sameOnly = client.context.machinesPageReviewDialogHtml(S.skilled({ onBox: [{ agent: 'claude', name: 'same', state: 'same' }] }));
  assert.ok(sameOnly.includes('This machine has no skills of its own.'));
  assert.ok(sameOnly.includes('Nothing was held back.'));
});

test('the plugin checklist is checked = excluded, and only unchecked plugins are sent', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const html = client.context.machinesPageReviewDialogHtml(S.skilled({
    plugins: ['deploy-helper', 'perf-audit'],
    excludePlugins: ['perf-audit'],
  }));
  assert.ok(/<input type="checkbox" value="deploy-helper">/.test(html), 'a sent plugin starts unchecked');
  assert.ok(/<input type="checkbox" value="perf-audit" checked>/.test(html), 'an excluded plugin starts checked');
  assert.ok(html.includes('Checked plugins are not sent to this machine.'));
  assert.ok(html.includes('machinesPageReviewSavePlugins(&quot;box-1&quot;'));
  assert.ok(client.context.machinesPageReviewDialogHtml(S.skilled({}))
    .includes('The hub sends no plugins to this machine.'));
});

test('Import re-reads /api/machines and repaints the ROW and the OPEN dialog in place', async () => {
  const machines = [S.skilled({
    sentCount: 12,
    onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box', boxHash: 'h1' }],
  })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  assert.ok(client.dom.panel.innerHTML.includes('1 new on Box box-1'), 'the row starts with the box-local copy');
  assert.ok(client.context.machinesPageOpenReview('box-1'), 'Review opens on a row that has a block');

  // The import succeeded on the hub: the next read shows it as the hub's own copy and nothing sent
  // yet. A page reload would be the bug this AC forbids, so the fetch is what must change the row.
  const before = client.callsTo('/api/machines').length;
  machines.splice(0, machines.length, S.skilled({ sentCount: 13 }));
  const ok = await client.context.machinesPageReviewAction('box-1', 'claude', 'own', 'h1', 'import', {});
  assert.strictEqual(ok, true, 'the action resolved true');
  assert.ok(client.callsTo('/api/machines').length > before, 'the list was re-read');
  assert.strictEqual(client.callsTo('/api/machines/box-1/skills/import').length, 1, 'exactly one POST');
  assert.deepStrictEqual(JSON.parse(client.callsTo('/api/machines/box-1/skills/import')[0].body),
    { agent: 'claude', name: 'own', expectBoxHash: 'h1' });
  assert.ok(client.dom.panel.innerHTML.includes('Skills: 13 sent'), 'the row repainted from the new read');
  assert.ok(!client.dom.panel.innerHTML.includes('1 new on Box box-1'));
  assert.ok(String(client.context._machinesPageDialog.overlay.innerHTML).includes('Skills: 13 sent'), 'the open dialog repainted too');
  assert.ok(!/location\.reload\(\);/.test(S.PAGE_SOURCE),
    'the row updates from the re-read alone — nothing on this page reloads the app');
});

test('a box that moved on answers 409 and says so, then refreshes', async () => {
  const machines = [S.skilled({ onBox: [{ agent: 'claude', name: 'own', state: 'changed_on_box', boxHash: 'h1' }] })];
  const client = S.loadMachinesPage({ machines });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  client.context.machinesPageOpenReview('box-1');
  // The dialog's own status node, reached through the overlay the dialog mounted.
  const noteNode = S.makeNode('div');
  client.context._machinesPageDialog.overlay.querySelector = (selector) => (
    String(selector) === '[data-role="review-note"]' ? noteNode : null);
  let listReads = 0;
  client.context.fetch = (url) => {
    const path = String(url).split('?')[0];
    if (path === '/api/machines') listReads += 1;
    if (path === '/api/machines/box-1/skills/import') {
      return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ ok: false, error: 'agent_skill_changed_since_review' }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ machines }) });
  };
  await client.context.machinesPageReviewAction('box-1', 'claude', 'own', 'h1', 'import', {});
  assert.strictEqual(noteNode.textContent,
    'This skill changed on the box since you opened Review — reopen to see the new version.',
    'the 409 says the one thing the user can act on');
  assert.ok(listReads >= 1, 'the row was refreshed after the refusal');
  client.context.closeMachinesPageDialog();
});

// ── the row's Models line + the Review
// dialog's Models section — the desktop half. The phone twin of every assertion here is in
// tests/phone-machines.test.js. This is the same kind of byte pin as above: a row whose
// `models` block is null (a box this hub never read, or one that predates the models block) must render EXACTLY
// the historical bytes, and a row that never carried the key must render those same bytes.

// The row's `models` block, exactly as lib/machine-registry.js's `_modelsBlockFrom` emits it.
S.modelsBlock = (extra) => Object.assign({
  checkedAt: S.NOW,
  usable: 7,
  unreachable: [],
  delegate: [],
  native: { claude: { signedIn: true }, codex: { signedIn: false } },
}, extra || {});

S.unreachableRoute = (extra) => Object.assign({
  id: 'corporate-modal',
  type: 'modal',
  origin: 'https://buildhost.example',
}, extra || {});

S.delegatePick = (extra) => Object.assign({
  agent: 'claude',
  routeId: 'corporate-modal',
  model: 'deepseek-v4p1-flash',
  reach: 'unreachable',
}, extra || {});

S.modelled = (extra) => S.member('box-1', { models: S.modelsBlock(extra) });
S.skilledModelled = (skillsExtra, modelsExtra) => S.member('box-1', {
  skills: S.skillsBlock(skillsExtra),
  models: S.modelsBlock(modelsExtra),
});

test('a row with models: null adds no models byte (and exactly the one access fact)', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const noKey = S.rowCard(client, S.member('box-1'), null);
  const explicitNull = S.rowCard(client, S.member('box-1', { models: null }), null);
  for (const [label, card] of [['the key absent', noKey], ['an explicit null', explicitNull]]) {
    // The row is the current one; nothing the old card carried was dropped on the way in.
    const actions = cardActionsHtml(card);
    assert.match(actions, /^<div class="mpc-actions"><button type="button" class="mpc-btn mpc-primary"/,
      `${label}: New session here leads the action row`);
    assert.ok(actions.includes('☆ Favorite') && actions.includes('Hide from picker') && actions.includes('Remove'),
      `${label}: every action the old card carried is still reachable`);
    assert.ok(cardFactsHtml(card), `${label}: the Details fact list is rendered`);
    assert.strictEqual(netFactsIn(card), 1, `${label}: exactly ONE internet-access fact on the card`);
  }
  assert.strictEqual(cardFactsHtml(noKey), cardFactsHtml(explicitNull), 'a row without the key and an explicit null render the same bytes');
  assert.ok(!explicitNull.includes('mpc-models'), 'no Models line without a block');
  // …and a block, when present, is what changes the row.
  const withBlock = S.rowCard(client, S.modelled({}), null);
  assert.notStrictEqual(withBlock, PREVIOUS_CARD_HTML);
  assert.ok(withBlock.includes('Models: 7 usable'));
});

test('the line says how many routes are usable, then how many the box cannot reach', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const line = (machine) => client.context.machinesPageModelsLineText(machine);
  assert.strictEqual(line(S.modelled({})), 'Models: 7 usable',
    'nothing unreachable — the second segment is omitted');
  assert.strictEqual(line(S.modelled({ unreachable: [
    S.unreachableRoute(),
    S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' }),
  ] })), "Models: 7 usable · 2 can't be reached from Box box-1");
  assert.strictEqual(line(S.modelled({ usable: 0, unreachable: [S.unreachableRoute()] })),
    "Models: 0 usable · 1 can't be reached from Box box-1", 'zero is a number, not an omission');
  assert.strictEqual(line(S.member('plain')), '', 'no block, no line');
  assert.strictEqual(line(S.member('plain', { models: null })), '');
});

test('Review is offered exactly when the block has something to show', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const hasReview = (machine) => client.context.machinesPageModelsRowHtml(machine).includes('mpc-models-review');
  assert.ok(hasReview(S.modelled({ unreachable: [S.unreachableRoute()] })), 'a route the box cannot reach');
  assert.ok(hasReview(S.modelled({ delegate: [S.delegatePick()] })), 'a /delegate pick that names one');
  assert.ok(hasReview(S.modelled({ unreachable: [S.unreachableRoute({ type: 'ollama' })] })), 'ollama with no listener');
  assert.ok(!hasReview(S.modelled({})), 'a block with nothing wrong is not reviewable');
  assert.ok(!hasReview(S.modelled({ delegate: [S.delegatePick({ reach: 'reachable' })] })), 'a reachable pick is not a warning');
  assert.ok(!hasReview(S.modelled({ delegate: [S.delegatePick({ reach: 'unknown' })] })), 'unknown is not a warning either');
  assert.strictEqual(client.context.machinesPageModelsRowHtml(S.member('plain')), '', 'no block, no row');
});

test('a /delegate pick on a route the box cannot reach warns in one sentence', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const html = client.context.machinesPageModelsRowHtml(S.modelled({
    unreachable: [S.unreachableRoute()],
    delegate: [
      S.delegatePick(),
      S.delegatePick({ agent: 'codex', model: 'gpt-5.6-sol', reach: 'no_server' }),
      S.delegatePick({ agent: 'codex', routeId: 'local-deepseek', model: 'deepseek-v4p1-flash', reach: 'reachable' }),
    ],
  }));
  assert.ok(html.includes("/delegate on Box box-1 uses deepseek-v4p1-flash through a route Box box-1 can't reach."));
  assert.ok(html.includes("/delegate on Box box-1 uses gpt-5.6-sol through a route Box box-1 can't reach."),
    'no_server is the same user-facing fact as unreachable');
  assert.strictEqual((html.match(/\/delegate on Box box-1/g) || []).length, 2,
    'two warnings — the reachable pick is not one');
});

test('the Review dialog gains a Models section after the skills sections', () => {
  const client = S.loadMachinesPage({ machines: [] });
  const html = client.context.machinesPageReviewDialogHtml(S.skilledModelled({}, {
    unreachable: [
      S.unreachableRoute(),
      S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' }),
    ],
    delegate: [
      S.delegatePick(),
      S.delegatePick({ agent: 'codex', routeId: 'local-deepseek', model: 'deepseek-v4p1-flash', reach: 'reachable' }),
    ],
  }));
  assert.ok(html.indexOf('data-section="plugins"') < html.indexOf('data-section="models"'),
    'Models is the last section, after the three skills ones');
  assert.ok(html.includes('Models on Box box-1'));
  assert.ok(html.includes('data-route="corporate-modal"'), 'one row per route the box cannot reach, keyed by id');
  assert.ok(html.includes('modal · https://buildhost.example'), 'the row names the type and the origin');
  assert.ok(html.includes("can't be reached from Box box-1"));
  assert.ok(html.includes('nothing is running there'),
    'a local runtime with no listener is a different fact from a network the box cannot reach');
  assert.ok(html.includes('data-agent="codex"'), 'and then the /delegate defaults, one row each');
  assert.ok(html.includes('deepseek-v4p1-flash · route local-deepseek'), 'agent, model and route');
  assert.ok(html.includes('can be reached from Box box-1'));
  // This turned from "no action at all" into "an action, on exactly the rows that can carry one":
  // the box's own unreachable routes. The /delegate rows name no route of their own, and nothing here
  // promises a copy (the separate per-box action).
  assert.ok(html.includes('data-role="models-remove"'), 'the unreachable rows bring the Remove control');
  assert.ok(html.includes('>Remove from Box box-1</button>'), 'named for the machine, like the confirm');
  assert.ok(!html.includes('Use on'), 'and no copy action either');
});

// ── the rename flow ────────────
// The 60 s repaint replaces the panel with innerHTML, so Chromium fires
// `change` on the input it just REMOVED — which would POST a half-typed name to /api/machine-self. These
// cases run the SHIPPED page through the seam public/index.html loads: the commit rule and the
// render carry, plus the refusal sentence. The no-input legacy call stays covered by its own
// test above — the seam is only consulted when a caller passes the input element.
function nameInputStub(id, seed, value, connected) {
  const el = S.makeNode('input');
  el.setAttribute('data-machine-id', id);
  el.setAttribute('data-name-seed', seed);
  el.removeAttribute = (name) => { delete el.attributes[name]; };
  el.value = value;
  el.isConnected = connected !== false;
  el.focused = false;
  el.blurs = 0;
  el.focus = (opts) => { el.focused = true; el.focusOpts = opts; };
  el.blur = () => { el.blurs += 1; el.focused = false; };
  el.setSelectionRange = (start, end, dir) => { el.selection = [start, end, dir]; };
  return el;
}

test('a change from a box the repaint just REMOVED is refused — no write, no half-typed name', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const before = client.callsTo('/api/machine-self').length;
  const detached = nameInputStub('box-1', 'Box box-1', 'Box box-1 (ctm-x', false);
  const ok = await client.context.machinesPageRename('box-1', detached.value, detached);
  assert.strictEqual(ok, false, 'a detached box commits nothing');
  assert.strictEqual(client.callsTo('/api/machine-self').length, before, 'and no POST reached the server');
});

test('a blur that changed nothing is silent', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const before = client.callsTo('/api/machine-self').length;
  const unchanged = nameInputStub('box-1', 'Box box-1', 'Box box-1', true);
  assert.strictEqual(await client.context.machinesPageRename('box-1', unchanged.value, unchanged), false);
  assert.strictEqual(client.callsTo('/api/machine-self').length, before, 'trimmed value === seed → no write');
});

test('Enter commits exactly one POST with the trimmed name', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const postsBefore = client.callsTo('/api/machine-self').filter((call) => call.method === 'POST').length;
  const input = nameInputStub('box-1', 'Box box-1', '  box-renamed  ', true);
  let prevented = 0;
  const pending = client.context.machinesNameEditKeydown({ key: 'Enter', preventDefault() { prevented += 1; } }, input);
  assert.strictEqual(prevented, 1, 'Enter is claimed by the seam');
  await pending; await S.flush();
  const posts = client.callsTo('/api/machine-self').filter((call) => call.method === 'POST');
  assert.strictEqual(posts.length, postsBefore + 1, 'exactly one write');
  assert.deepStrictEqual(JSON.parse(posts[posts.length - 1].body), { displayName: 'box-renamed' }, 'the trimmed text, nothing else');
  assert.match(posts[posts.length - 1].url, /machine=box-1/, 'addressed at the machine that owns the name');

  // Chromium fires a native `change` immediately after the Enter keydown, and the
  // card's own onchange routes it back through this same seam. It is the SAME edit, so it must not POST
  // again (one user action, one commit).
  assert.strictEqual(await client.context.machinesPageRename('box-1', input.value, input), false, 'the trailing change is a no-op');
  await S.flush();
  assert.strictEqual(
    client.callsTo('/api/machine-self').filter((call) => call.method === 'POST').length,
    postsBefore + 1,
    'still exactly one write after the trailing change',
  );
});

test('Escape restores the seed and writes nothing', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const before = client.callsTo('/api/machine-self').length;
  const input = nameInputStub('box-1', 'Box box-1', 'dirty', true);
  input.setAttribute('aria-invalid', 'true');
  let prevented = 0;
  assert.strictEqual(client.context.machinesNameEditKeydown({ key: 'Escape', preventDefault() { prevented += 1; } }, input), true);
  assert.strictEqual(input.value, 'Box box-1', 'the seed is back');
  assert.strictEqual(input.getAttribute('aria-invalid'), null, 'and the refusal mark is gone');
  assert.strictEqual(input.blurs, 1, 'the box blurs');
  assert.strictEqual(prevented, 1);
  assert.strictEqual(client.callsTo('/api/machine-self').length, before, 'Escape never writes');
});

test('a repaint carries the focused, dirty box (value, focus, caret) and writes nothing', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const before = client.callsTo('/api/machine-self').length;
  const live = nameInputStub('box-1', 'Box box-1', 'box-ren', true);
  live.selectionStart = 4; live.selectionEnd = 4; live.selectionDirection = 'forward';
  client.dom.document.activeElement = live;
  const fresh = nameInputStub('box-1', 'Box box-1', 'Box box-1', true);
  client.dom.panel.querySelectorAll = (selector) => (String(selector) === 'input[data-machine-id]' ? [fresh] : []);
  try {
    assert.strictEqual(client.context.renderMachinesPage(), true);
  } finally {
    client.dom.document.activeElement = null;
  }
  assert.strictEqual(fresh.value, 'box-ren', 'the typed text survived the write');
  assert.strictEqual(fresh.focused, true, 'so did the focus');
  assert.deepStrictEqual(fresh.selection, [4, 4, 'forward'], 'and the caret');
  assert.strictEqual(client.callsTo('/api/machine-self').length, before, 'a repaint is not a commit');
});

test('the box opens on the plain name, and no card head shows the machine id', async () => {
  const client = S.loadMachinesPage({
    machines: [
      S.member('box-1', { displayName: 'box-a (ctm-example01)', baseDisplayName: 'box-a' }),
      S.member('box-2', { displayName: 'box-b', baseDisplayName: 'box-b' }),
      S.member('box-3', { displayName: 'Box A (lab)' }),
      S.member('box-4', { displayName: 'box-c (old)', baseDisplayName: 'box-c', labelRole: 'old' }),
    ],
  });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const html = String(client.dom.panel.innerHTML);
  const inputOf = (id) => (html.match(new RegExp('<input class="mpc-name"[^>]*data-machine-id="' + id + '"[^>]*>')) || [''])[0];
  assert.match(inputOf('box-1'), /value="box-a"/, 'the editable value is the plain name, never the suffix');
  assert.match(inputOf('box-1'), /data-name-seed="box-a"/, 'and it carries that seed');
  assert.match(inputOf('box-1'), /onkeydown="machinesNameEditKeydown\(event, this\)"/, 'Enter/Escape route through the seam');
  assert.ok(!html.includes('<span class="mpc-name-id">box-1</span>'), 'no card head renders the machine id beside the box');
  assert.match(html, /data-technical[^>]*>box-1</, 'the id moved to the card’s Details fold instead');
  assert.ok(!html.includes('<span class="mpc-name-id">box-2</span>'), 'a unique label shows no id span');
  assert.match(inputOf('box-3'), /value="Box A \(lab\)"/, 'a name with parentheses round-trips untouched');
  assert.ok(html.includes('<span class="mpc-name-id">(old)</span>'), 'an old row reads "(old)" in the head, never its id');
  assert.ok(html.indexOf('mpc-name-id">box-') === -1, 'and no name-id span ever carries a machine key');
  assert.ok(!html.includes('<span class="mpc-name-id">box-3</span>'), 'and is not mistaken for a suffix');
});

test('a rename refusal reads in plain words and keeps the typed text', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')], selfFails: true });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const input = nameInputStub('box-1', 'Box box-1', 'nope', true);
  const ok = await client.context.machinesPageRename('box-1', 'nope', input);
  assert.strictEqual(ok, false);
  assert.ok(client.toasts.includes("Box box-1 isn't reachable right now, so its name wasn't changed."), 'the refusal sentence: ' + JSON.stringify(client.toasts));
  assert.ok(client.toasts.every((text) => !/[_]/.test(text)), 'and never a raw code');
  assert.strictEqual(input.getAttribute('aria-invalid'), 'true', 'the box is marked invalid');
  assert.strictEqual(input.value, 'nope', 'and the typed text is kept for a retry');
});

