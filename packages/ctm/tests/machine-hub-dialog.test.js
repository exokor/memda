'use strict';

// @test-inputs: ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/machine-hub-controls.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js

// The Machines Hub dialog suites.
//
// These cases were moved here from tests/machine-hub-ui.test.js with their names and bodies
// unchanged; the shared fake DOM / vm realm / row builders now live in
// tests/helpers/machine-hub-ui-fixture.js, which both files require.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  NOW, makeDom, makePanel, PAGE, P,
  hubBlock, machineRow, selfHub, listData, adapterFor, controllerFor, flushMicrotasks, plain,
} = require('./helpers/machine-hub-ui-fixture.js');

// public/index.html loads machines-view-model.js BEFORE the presenter and the controls
// (both word a server code through the ONE map), so the shared realm is given the same file — exactly
// as tests/machine-hub-ui.test.js does — and the card's own role sentence comes from the same model.
for (const rel of ['public/js/machines-view-model.js', 'public/js/machines-card-html.js']) {
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'),
    PAGE, { filename: rel },
  );
}

test('a stale 409 shows the refusal, reloads the facts, and never auto-commits OR auto-re-previews', async () => {
  const doc = makeDom({ indexIds: true });
  let preflights = 0;
  let refreshes = 0;
  const record = adapterFor(doc, (p) => {
    if (p === '/api/hub-role/preflight') {
      preflights += 1;
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-' + preflights, effects: {} } };
    }
    if (p === '/api/hub-role') return { ok: false, status: 409, data: { ok: false, code: 'preflight_stale', currentRevision: 5 } };
    return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-3', state: 'promoting' } } };
  }, () => { refreshes += 1; return Promise.resolve(true); });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  const committed = await controller.confirmRole();
  assert.equal(committed, false);
  assert.equal(record.calls.filter((call) => call.options.method === 'PUT').length, 1, 'the ONE intent was sent, never a second');
  assert.equal(refreshes, 1, 'the facts are re-read, but nothing is previewed automatically');
  assert.equal(preflights, 1, 'exactly ONE preflight POST in total: a stale fact NEVER auto-re-previews');
  assert.equal(controller.dialog().status, PAGE.MACHINE_HUB_PRESENTER.STALE_TEXT.preflight_stale);
  assert.equal(controller.dialog().step, 'stale');
  assert.equal(controller.dialog().preflightId, '', 'the dead preflight id is dropped');
  assert.equal(controller.dialog().confirmEnabled, false, 'Confirm stays inert until the user previews again');
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, PAGE.MACHINE_HUB_PRESENTER.STALE_TEXT.preflight_stale);
  assert.equal(doc.getElementById('machine-hub-action-confirm').getAttribute('aria-disabled'), 'true');
  assert.equal(doc.getElementById('machine-hub-action-confirm').disabled !== true, true, 'never a bare disabled button');
});

test('every new preview mints a FRESH commit id — a stale retry does not leak into the next preview', async () => {
  const doc = makeDom();
  let preflights = 0;
  let commitIndex = 0;
  const record = adapterFor(doc, (p) => {
    if (p === '/api/hub-role/preflight') {
      preflights += 1;
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-' + preflights, effects: {} } };
    }
    if (p === '/api/hub-role') {
      commitIndex += 1;
      if (commitIndex === 1) return { ok: false, status: 409, data: { ok: false, code: 'preflight_stale' } };
      return { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-6', state: 'promoting' } } };
    }
    return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-6', state: 'promoting' } } };
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  await controller.confirmRole();               // 1st commit: stale
  await controller.runPreflight();              // a NEW preview
  await controller.confirmRole();               // 2nd commit: accepted
  const puts = record.calls.filter((call) => call.options.method === 'PUT');
  assert.equal(puts.length, 2);
  assert.notEqual(puts[0].options.body.requestId, puts[1].options.body.requestId,
    'a new preview mints a NEW commit id, so the second intent is not mistaken for a replay of the first');
});

test('Confirm before any preview sends nothing and says why', async () => {
  const doc = makeDom({ indexIds: true });
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: { ok: true } }));
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.openRoleDialog('hub-1', null);
  await controller.confirmRole();
  assert.equal(record.calls.length, 0, 'a Confirm with no live preview sends NO request at all');
  assert.equal(controller.dialog().status, 'Preview the effects first — nothing has been sent.');
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, 'Preview the effects first — nothing has been sent.');
});

test('a 202 is visibly DONE: the saved line, hidden Preview/Confirm, and Cancel relabelled Close', async () => {
  const doc = makeDom({ indexIds: true });
  const record = adapterFor(doc, (p) => {
    if (p === '/api/machines/box-a/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-9', effects: {} } };
    if (p === '/api/machines/box-a/hub-role') return { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-9', state: 'promoting' } } };
    if (p.indexOf('/api/machines/box-a/hub-role/operations/') === 0) return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-9', state: 'promoting' } } };
    return { ok: false, status: 404, data: { ok: false, code: 'unexpected_path', path: p } };
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({ configured: false, enabled: false }))]), record.adapter);
  controller.openRoleDialog('box-a', null);
  await controller.runPreflight();
  const saved = await controller.confirmRole();
  assert.equal(saved, true);
  assert.match(controller.dialog().status, /^Saved — box-a is now a hub\./);
  assert.equal(doc.getElementById('machine-hub-action-preflight').hidden, true, 'Preview is hidden once the change is saved');
  assert.equal(doc.getElementById('machine-hub-action-confirm').hidden, true, 'Confirm is hidden once the change is saved');
  assert.equal(doc.getElementById('machine-hub-action-cancel').textContent, 'Close');
  // The 202 read overlays its own operation line; the SAVED outcome stays the first thing in the status.
  assert.equal(controller.dialog().status.indexOf('Saved — box-a is now a hub.'), 0);
  assert.match(controller.dialog().status, /Operation Becoming an access hub…/);
});

// ── the promotion dialog ───────
// Every line in the promotion dialog states a true, USER-LEVEL fact: this machine's own name, the act
// the user is performing, the policy they selected, and nothing internal (a CAS counter, a channel
// kind, an effects row that cannot change a promotion's outcome).

/** The self row as this process publishes it: `/api/machines` → selfHub. */
function selfPromotion(populationConfigured) {
  return selfHub({
    displayName: 'example-box-1',
    hub: hubBlock({ configured: false, enabled: false, revision: 3, coordinatorIds: ['hub-1'] }),
    population: { configured: populationConfigured, revision: 4, poolId: 'abcdefghijkl' },
  });
}

function selfPreflightAdapter(doc, data, refresh) {
  return adapterFor(doc, (p) => (p === '/api/hub-role/preflight'
    ? { ok: true, status: 200, data: data }
    : { ok: false, status: 404, data: { ok: false, code: 'wrong_target', path: p } }), refresh);
}

test('the promotion dialog titles itself with this machine’s own name, never a bare "This machine"', () => {
  const nameRecord = selfPreflightAdapter(makeDom(), { ok: true, preflightId: 'pf-name' });
  const named = controllerFor('desktop', nameRecord);
  named.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(true)), nameRecord.adapter);
  const dialog = named.openRoleDialog('hub-1', null);
  assert.equal(dialog.model.title, 'Promote example-box-1 to hub');
  assert.match(dialog.model.body, /<strong>example-box-1<\/strong>/);

  // An older/blank machine-self publishes no displayName: the SAME sentence still reads, with the
  // fallback name the card already uses — never an empty or half-built title.
  const bareRecord = selfPreflightAdapter(makeDom(), { ok: true, preflightId: 'pf-name' });
  const bare = controllerFor('desktop', bareRecord);
  bare.acceptMachines(listData([machineRow('box-a', hubBlock())], selfHub({
    displayName: '',
    hub: hubBlock({ configured: false, enabled: false, revision: 3, coordinatorIds: ['hub-1'] }),
  })), bareRecord.adapter);
  assert.equal(bare.openRoleDialog('hub-1', null).model.title, 'Promote This machine to hub');
});

test('the change line names the act, and a remote target says where the request goes', () => {
  const localRecord = selfPreflightAdapter(makeDom(), { ok: true, preflightId: 'pf-c' });
  const local = controllerFor('desktop', localRecord);
  local.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(true)), localRecord.adapter);
  const localBody = local.openRoleDialog('hub-1', null).model.body;
  assert.match(localBody, /Change: make this machine a hub/);
  assert.equal(/revision /.test(localBody), false, 'a CAS counter is not a fact the user acts on');
  assert.equal(/owner session/.test(localBody), false);

  const remoteRecord = selfPreflightAdapter(makeDom(), { ok: true, preflightId: 'pf-r' });
  const remote = controllerFor('desktop', remoteRecord);
  remote.acceptMachines(listData([machineRow('box-a', hubBlock({ configured: false, enabled: false }))], selfPromotion(true)), remoteRecord.adapter);
  const remoteBody = remote.openRoleDialog('box-a', null).model.body;
  assert.match(remoteBody, /Change: make this machine a hub · sent to box-a over its owner connection/);
});

test('the note, the effects History line and the ack row all follow the radio the user picked', async () => {
  const doc = makeDom({ indexIds: true });
  const record = selfPreflightAdapter(doc, {
    ok: true,
    preflightId: 'pf-hist',
    effects: { activeViewers: 1, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false },
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(true)), record.adapter);
  // The delegated change listener is installed by the page's own paint hook, exactly as in the browser.
  controller.paint(makePanel(doc, ['hub-1']), record.adapter);
  controller.openRoleDialog('hub-1', null);
  // On demand is the selection at open, so the extra-copy acknowledgement is not even rendered visible.
  // BOTH the attribute and the inline display are declared: `.machine-hub-choice` is `display: block`,
  // which beats the UA `[hidden]` rule, so the attribute alone would leave the row painted.
  assert.match(controller.dialog().model.body, /id="machine-hub-field-offline-ack-row" hidden style="display:none">/);
  const ackRow = doc.getElementById('machine-hub-field-offline-ack-row');
  assert.equal(ackRow.hidden, true, 'the ack row is hidden while On demand is selected');
  assert.equal(ackRow.style.display, 'none', 'and the inline display really takes it off the page');
  assert.match(controller.dialog().model.body, /On demand: no transcript or image bodies are downloaded until requested\./);

  assert.equal(await controller.runPreflight(), true);
  const effectsHost = doc.getElementById('machine-hub-dialog-effects');
  assert.match(effectsHost.innerHTML, /History: On demand/);

  // The user picks Offline: the note, the row and the LIVE preview's History line all move with it.
  // The dialog really declares the input the delegated change handler routes on; the fake document
  // indexes the id but does not parse the tag's own attributes, so the test mirrors them.
  assert.match(controller.dialog().model.body,
    /id="machine-hub-field-history-offline"[^>]*name="machine-hub-history"[^>]*value="offline"/);
  const offline = doc.getElementById('machine-hub-field-history-offline');
  offline.setAttribute('name', 'machine-hub-history');
  offline.setAttribute('value', 'offline');
  offline.checked = true;
  doc.dispatchEvent({ type: 'change', target: offline });
  assert.equal(ackRow.hidden, false, 'the ack row is visible while Offline is selected');
  assert.equal(ackRow.style.display, '', 'and its inline display is cleared, not merely flipped');
  assert.match(doc.getElementById('machine-hub-dialog-history-note').textContent, /^Offline copies are an explicit opt-in/);
  assert.match(effectsHost.innerHTML, /History: Offline copies \(opt-in\)/);
  assert.equal(/History: On demand/.test(effectsHost.innerHTML), false, 'the old selection is gone, not merely appended');
  // ... and the guard the ack exists for still reads the SAME selection.
  assert.equal(controller.dialogIntent().historyMode, 'offline');
  assert.equal(controller.dialogIntent().offlineAcknowledged, false);
});

test('a self promotion’s dialog states only facts that belong to a promotion', async () => {
  const doc = makeDom({ indexIds: true });
  const record = selfPreflightAdapter(doc, {
    ok: true,
    preflightId: 'pf-scan',
    effects: {
      activeViewers: 2,
      pendingRequests: 0,
      alternateHubs: [{ instanceId: 'hub-2', label: 'hub-2' }],
      coordinatorBlockers: [{ name: 'memory-home', assigneeInstanceId: 'hub-1', revision: 1 }],
      effectsUnknown: false,
    },
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(true)), record.adapter);
  controller.openRoleDialog('hub-1', null);
  assert.equal(await controller.runPreflight(), true);
  const overlay = doc.body.querySelectorAll('[data-machine-hub-modal]')[0];
  const html = overlay.innerHTML + doc.getElementById('machine-hub-dialog-effects').innerHTML;
  for (const banned of ['revision ', 'Channel:', 'Target-authoritative', 'ambient', 'Coordinator blockers', 'Other hubs']) {
    assert.equal(html.indexOf(banned), -1, 'a promotion must never say "' + banned + '"');
  }
  assert.match(html, /Change: make this machine a hub/);
  assert.match(html, /What changes/);
  assert.match(html, /People viewing this machine now/);
  assert.match(html, /Requests in flight/);
  assert.match(html, /History: On demand/);
});

test('an unknown effect sample reads "unknown", never a hard zero — and a DEMOTION keeps all four rows', () => {
  const unknown = P.effects({ activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: true }, { promotion: true });
  assert.deepEqual(plain(unknown.rows.map((row) => row.label)), ['People viewing this machine now', 'Requests in flight']);
  assert.deepEqual(plain(unknown.rows.map((row) => row.value)), ['unknown', 'unknown']);
  const known = P.effects({ activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false }, { promotion: true });
  assert.deepEqual(plain(known.rows.map((row) => row.value)), ['0', '0'], 'a PROVEN zero is still a zero');
  const demotion = P.effects({
    activeViewers: null, pendingRequests: 3, alternateHubs: [{ instanceId: 'hub-2', label: 'hub-2' }], coordinatorBlockers: [], effectsUnknown: false,
  }, {});
  assert.deepEqual(plain(demotion.rows.map((row) => row.label)),
    ['People viewing this machine now', 'Requests in flight', 'Other hubs', 'Coordinator blockers']);
  assert.equal(demotion.rows[0].value, 'unknown', 'a count that is not a real integer is null, never 0');
  assert.equal(demotion.rows[1].value, '3');
  assert.equal(demotion.rows[2].value, 'hub-2');
});

test('the setup note is EMPTY — its dead-end sentences are gone', async () => {
  const data = {
    ok: true,
    preflightId: 'pf-note',
    setupRequired: true,
    effects: { activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false },
  };
  const unconfiguredRecord = selfPreflightAdapter(makeDom(), data);
  const unconfigured = controllerFor('desktop', unconfiguredRecord);
  unconfigured.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(false)), unconfiguredRecord.adapter);
  unconfigured.openRoleDialog('hub-1', null);
  assert.equal(await unconfigured.runPreflight(), true);
  const legacy = unconfigured.state().dialog.effectsHtml;
  // An empty note renders NOTHING (not an empty paragraph), on both branches.
  assert.equal(/machine-hub-note/.test(legacy), false, 'no setup note element at all');
  assert.equal(/Fleet traffic setup/.test(legacy), false, 'no dead-end sentence pointing at another page');
  assert.equal(/Box sessions from your paired machines keep showing here\./.test(legacy), false);

  const configuredRecord = selfPreflightAdapter(makeDom(), data);
  const configured = controllerFor('desktop', configuredRecord);
  configured.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(true)), configuredRecord.adapter);
  configured.openRoleDialog('hub-1', null);
  assert.equal(await configured.runPreflight(), true);
  const named = configured.state().dialog.effectsHtml;
  assert.equal(/machine-hub-note/.test(named), false);
  assert.equal(/Fleet traffic setup/.test(named), false);
  // The seam itself: the presenter answers '' for both inputs, so nothing can re-introduce either.
  assert.equal(P.setupNote({ populationConfigured: false }), '');
  assert.equal(P.setupNote({ populationConfigured: true }), '');
});

test('a hub degraded for setup_required reads "No coordinator chosen yet", whoever asks', () => {
  const paintWith = (populationConfigured) => {
    const doc = makeDom();
    const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
    const controller = controllerFor('desktop', record);
    const panel = makePanel(doc, ['hub-1']);
    controller.acceptMachines(listData([machineRow('box-a', hubBlock())], selfHub({
      displayName: 'example-box-1',
      hub: hubBlock({
        configured: true,
        enabled: true,
        observed: { state: 'degraded', ready: false, reason: 'setup_required', observedAt: NOW },
      }),
      population: { configured: populationConfigured, revision: 4, poolId: 'abcdefghijkl' },
    })), record.adapter);
    controller.paint(panel, record.adapter);
    return panel.querySelectorAll('.machine-hub-host')[0].innerHTML;
  };
  // setup_required IS "no coordinator chosen yet", so the special case collapsed
  // into the ONE sentence — the card says the same true thing whether or not the population has a
  // pool file, and it never shows the internal state word.
  const unconfigured = paintWith(false);
  assert.match(unconfigured, /No coordinator chosen yet/);
  assert.equal(/Fleet traffic setup/.test(unconfigured), false, 'no dead-end sentence on the card');
  assert.equal(/Degraded/.test(unconfigured), false, 'the internal state word is gone');
  const configured = paintWith(true);
  assert.match(configured, /No coordinator chosen yet/, 'the same ONE sentence on the other branch');
  assert.equal(/Degraded/.test(configured), false);
  // The presenter alone (no caller fact) words the same reason the same way.
  const bare = P.readiness(P.normalize(hubBlock({ observed: { state: 'degraded', ready: false, reason: 'setup_required', observedAt: NOW } }), { now: NOW }), { now: NOW });
  assert.equal(bare.label, 'No coordinator chosen yet — pick one with "Make coordinator"');
});

test('after a 202 the hidden Confirm is inert and the page refresh runs exactly ONCE', async () => {
  const doc = makeDom({ indexIds: true });
  let refreshes = 0;
  const record = adapterFor(doc, (p) => {
    if (p === '/api/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-g', effects: {} } };
    if (p === '/api/hub-role') return { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-g', state: 'promoting' } } };
    return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-g', state: 'promoting' } } };
  }, () => { refreshes += 1; return Promise.resolve(true); });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock())], selfPromotion(true)), record.adapter);
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  assert.equal(await controller.confirmRole(), true);
  assert.equal(refreshes, 1, 'exactly one page refresh after the operation read — never a second');
  const confirm = doc.getElementById('machine-hub-action-confirm');
  assert.equal(confirm.hidden, true, 'the saved dialog hides Confirm');
  assert.equal(confirm.getAttribute('aria-disabled'), 'true', 'a hidden Confirm is also inert');
  assert.equal(confirm.disabled !== true, true, 'never a bare disabled button');
  assert.equal(controller.dialog().confirmEnabled, false);
  // The saved outcome is the FINAL visible status, not something the last repaint overwrote.
  assert.equal(controller.dialog().status.indexOf('Saved — example-box-1 is now a hub.'), 0);
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, controller.dialog().status);
});

// ── dialog controls and the focus trap ──────────
// Every control the hub dialogs still render is reachable with Tab inside the dialog's
// ONE focus trap — no new trap, just the ids the model declares. "History settings…" opens a
// history-ONLY dialog that commits through the SAME role contract with the role unchanged.

/** Walk the trap forward `count` times from wherever it is and return the ids it landed on. */
function tabWalk(controller, count, shift) {
  const stops = [];
  for (let i = 0; i < count; i += 1) {
    controller.onDocumentKeydown({ key: 'Tab', shiftKey: shift === true });
    stops.push(controller.dialog().focusedId);
  }
  return stops;
}

test('the role dialog walk reaches all three history radios and both acknowledgements', () => {
  const doc = makeDom({ indexIds: true });
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  // A PEER whose policy is Offline (so the extra-copy acknowledgement is rendered AND visible) and
  // which is currently a hub (so this dialog is a DEMOTION and the local-only acknowledgement renders).
  controller.acceptMachines(listData([
    machineRow('hub-1', hubBlock()),
    machineRow('box-b', hubBlock({ enabled: true, historyMode: 'offline' })),
  ], selfPromotion(true)), record.adapter);
  controller.openRoleDialog('box-b', null);
  const dialog = controller.dialog();
  assert.equal(dialog.model.title, 'Demote box-b to box');
  assert.equal(dialog.focusedId, 'machine-hub-field-history-existing', 'the trap opens on the first tab stop');
  // ONE forward walk proves the whole order: every radio, both acknowledgements, the dialog's own
  // actions, and the wrap back to the top — the focus never leaves the dialog.
  const stops = tabWalk(controller, 8);
  assert.deepEqual(plain(stops), [
    'machine-hub-field-history-on-demand',
    'machine-hub-field-history-offline',
    'machine-hub-field-offline-ack',
    'machine-hub-field-local-ack',
    'machine-hub-action-preflight',
    'machine-hub-action-reload',
    'machine-hub-action-cancel',
    'machine-hub-field-history-existing',
  ]);
  // The dialog really declares each of those ids on the control the trap aims at.
  const overlay = dialog.overlay.innerHTML;
  for (const id of ['machine-hub-field-history-existing', 'machine-hub-field-history-on-demand',
    'machine-hub-field-history-offline', 'machine-hub-field-offline-ack', 'machine-hub-field-local-ack']) {
    assert.ok(overlay.indexOf('data-machine-hub-focus="' + id + '"') !== -1, id + ' carries its focus id');
  }
});

test('the history dialog walk reaches the three radios, the offline ack and its ONE Save', () => {
  const doc = makeDom({ indexIds: true });
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([
    machineRow('hub-1', hubBlock()),
    machineRow('box-off', hubBlock({ enabled: false, historyMode: 'offline' })),
    machineRow('box-on', hubBlock({ enabled: false, historyMode: 'on-demand' })),
  ], selfPromotion(true)), record.adapter);
  controller.openHistoryDialog('box-off', null);
  assert.equal(controller.dialog().model.title, 'History settings — box-off');
  assert.deepEqual(plain(tabWalk(controller, 5)), [
    'machine-hub-field-history-on-demand',
    'machine-hub-field-history-offline',
    'machine-hub-field-offline-ack',
    'machine-hub-action-history-save',
    'machine-hub-action-cancel',
  ]);
  // With On demand selected the acknowledgement row is hidden — and a hidden control is not a stop.
  controller.openHistoryDialog('box-on', null);
  assert.deepEqual(plain(tabWalk(controller, 3)), [
    'machine-hub-field-history-on-demand',
    'machine-hub-field-history-offline',
    'machine-hub-action-history-save',
  ]);
});

test('"History settings…" opens a history-ONLY dialog that never says Promote/Demote', () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: { ok: true, preflightId: 'pf-h', effects: {} } }));
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['box-a']);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({ enabled: true, historyMode: 'on-demand' }))]), record.adapter);
  controller.paint(panel, record.adapter);
  // The REAL entry point: the card's own "History settings…" control, through the delegated click.
  const opener = doc.createElement('button');
  opener.setAttribute('data-machine-hub-action', 'history');
  opener.setAttribute('data-machine-hub-machine', 'box-a');
  panel.appendChild(opener);
  opener.dispatchEvent({ type: 'click' });
  const dialog = controller.dialog();
  assert.ok(dialog, 'the click opened a dialog');
  assert.equal(dialog.model.title, 'History settings — box-a');
  assert.equal(dialog.model.historyOnly, true, 'the model declares itself the history dialog');
  // The whole rendered dialog — not only its title — is free of the role vocabulary.
  for (const banned of ['Promote', 'Demote', 'Confirm promotion', 'Confirm demotion']) {
    assert.equal(dialog.overlay.innerHTML.indexOf(banned), -1, 'the history dialog must never say "' + banned + '"');
  }
  assert.match(dialog.overlay.innerHTML, /Save history setting/, 'with its ONE action');
  assert.equal(/machine-hub-action-preflight|machine-hub-action-confirm/.test(dialog.overlay.innerHTML), false,
    'and none of the role dialog\'s preview/confirm controls');
  assert.equal(record.calls.length, 0, 'opening it sends nothing');
});

test('Save posts the role contract with the CHOSEN policy and the CURRENT enabled value', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => {
    if (p === '/api/machines/box-a/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-h2', effects: {} } };
    if (p === '/api/machines/box-a/hub-role') return { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-h2', state: 'box' } } };
    return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-h2', state: 'box' } } };
  });
  const controller = controllerFor('desktop', record);
  // box-a is currently a BOX: the dialog must send `enabled: false` back, never a promotion.
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({ enabled: false, historyMode: 'on-demand', revision: 3 }))]), record.adapter);
  controller.openHistoryDialog('box-a', null);
  assert.equal(controller.dialog().model.enabled, false, 'the model carries the CURRENT role');
  controller.setDialogIntent({ historyMode: 'offline', offlineAck: true });
  assert.equal(await controller.saveHistorySetting(), true);
  const preflight = record.calls[0];
  assert.equal(preflight.path, '/api/machines/box-a/hub-role/preflight');
  assert.equal(preflight.options.method, 'POST');
  assert.deepEqual(plain(preflight.options.body), { enabled: false, historyMode: 'offline', expectedRevision: 3 });
  const put = record.calls.filter((call) => call.options.method === 'PUT')[0];
  assert.equal(put.path, '/api/machines/box-a/hub-role', 'the SAME commit endpoint the role dialog uses');
  assert.equal(put.options.body.preflightId, 'pf-h2');
  // The outcome sentence names the policy it saved — never a role change that did not happen.
  assert.match(controller.dialog().status, /^Saved — box-a now keeps history: Offline copies \(opt-in\)\./);
});

test('an unacknowledged Offline policy is refused before anything is sent', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: { ok: true, preflightId: 'pf-h3', effects: {} } }));
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({ enabled: false }))]), record.adapter);
  controller.openHistoryDialog('box-a', null);
  controller.setDialogIntent({ historyMode: 'offline', offlineAck: false });
  assert.equal(await controller.saveHistorySetting(), false);
  assert.match(controller.dialog().status, /offline acknowledgement/);
  assert.equal(record.calls.length, 0, 'nothing is sent without the acknowledgement');
});

test('a count the hub-role facade cannot prove stays null, so the preflight and its commit agree', () => {
  // The facade is a plain module (no DB handle at load) and exports the two readers this rule is about.
  const hubRole = require('../lib/hub-role');
  hubRole.configure({
    effects: () => ({
      activeViewers: null, pendingRequests: null, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: true,
    }),
  });
  const snapshot = hubRole.effectsSnapshot();
  assert.equal(snapshot.activeViewers, null, 'an unprovable viewer count is null — never a plausible-looking 0');
  assert.equal(snapshot.pendingRequests, null);
  assert.equal(snapshot.effectsUnknown, true);
  assert.equal(/"activeViewers":0/.test(hubRole.effectSignature(snapshot, true)), false);
  // The signature is computed from the SAME values on both sides of the CAS, so an unchanged null
  // sample is NOT a changed preview.
  assert.equal(hubRole.effectSignature(hubRole.effectsSnapshot(), true), hubRole.effectSignature(snapshot, true));

  // Every malformed count keeps its unprovable null (never a coerced 0) and still marks the sample
  // unknown, so nothing downstream can read a malformed sample as a known-empty machine.
  const malformed = [
    ['a numeric-STRING viewer count', '3', null],
    ['a NaN viewer count', NaN, null],
    ['a fractional viewer count', 1.5, null],
    ['a negative viewer count', -1, null],
    ['an undefined viewer count', undefined, null],
    ['a boolean viewer count', true, null],
  ];
  for (const [label, value] of malformed) {
    hubRole.configure({
      effects: () => ({
        activeViewers: value, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
      }),
    });
    const sample = hubRole.effectsSnapshot();
    assert.equal(sample.activeViewers, null, label);
    assert.equal(sample.effectsUnknown, true, label + ' — an unprovable count is never proof');
    assert.equal(sample.pendingRequests, 0, label + ' — an independently well-typed field is preserved');
  }
  // A missing key and a non-array field are the same kind of unprovable — null, never 0/[].
  hubRole.configure({
    effects: () => ({ pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false }),
  });
  assert.equal(hubRole.effectsSnapshot().activeViewers, null, 'a missing viewer count');
  hubRole.configure({
    effects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: 'hub-2', coordinatorBlockers: [], effectsUnknown: false,
    }),
  });
  const badList = hubRole.effectsSnapshot();
  assert.equal(badList.effectsUnknown, true, 'a non-array hub list is unknown');
  assert.deepEqual(badList.alternateHubs, [], 'an unreadable hub list renders as empty, never as the raw value');

  // A sample the provider really proved is still a KNOWN zero — the rule above must not turn every
  // zero into "unknown".
  hubRole.configure({
    effects: () => ({
      activeViewers: 0, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false,
    }),
  });
  const proven = hubRole.effectsSnapshot();
  assert.equal(proven.activeViewers, 0);
  assert.equal(proven.pendingRequests, 0);
  assert.equal(proven.effectsUnknown, false);
  hubRole._resetForTests();
});
