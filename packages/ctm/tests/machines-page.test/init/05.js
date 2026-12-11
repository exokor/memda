'use strict';
// @test-inputs: ../../../public/m/app.js ../../../public/js/app/machines-page.js ../../../public/m/machines.js ../../../public/js/machine-access-shared.js ../../../public/js/machine-join-pool.js
const S = require('../state');
const assert = require('assert');
const test = require('node:test');

// ── The shared Internet-access presenter ────────────────────────────────────────
// Every case below drives the SHIPPED shared presenter (public/js/machine-pool-shared.js), which both
// the desktop card and the phone card render — so the words and the states are tested once.
const NET_METHOD = (extra) => Object.assign({
  schema: 1,
  pluginId: 'relay',
  instanceId: 'self-1',
  availability: 'available',
  enabled: true,
  enrolled: true,
  connector: 'connected',
  reason: null,
  service: 'running',
  origin: 'https://assigned-name.relay.example.com',
  providerOrigin: null,
  checkedAt: S.NOW - 60_000,
  certificateNotAfter: null,
  quota: null,
}, extra || {});

test('the eight Internet-access states come from policy + connector evidence, and an absent plugin is never Off', () => {
  const client = S.loadMachinesPage();
  const view = client.context.machineSelfAccessView;
  const at = (method) => view(method, { now: S.NOW });

  const states = {
    off: at(NET_METHOD({ enabled: false })),
    setup: at(NET_METHOD({ enrolled: false, connector: 'stopped' })),
    enrolled: at(NET_METHOD({ connector: 'connecting' })),
    connected: at(NET_METHOD({})),
    stale: at(NET_METHOD({ connector: 'stale' })),
    quota: at(NET_METHOD({ reason: 'quota_exceeded' })),
    other_instance: at(NET_METHOD({ service: 'other_instance', reason: 'service_other_instance' })),
    unknown: at(NET_METHOD({ connector: 'unknown' })),
  };
  for (const [state, v] of Object.entries(states)) {
    assert.strictEqual(v.state, state, `${state} derives from the producer's own facts`);
    assert.match(v.label, /^Relay: /, `${state} names the provider`);
  }
  // The expected copy, verbatim, for the two relay states.
  assert.strictEqual(states.off.label, 'Relay: Off');
  assert.match(states.off.note, /Reach this machine when you are away\. Optional\./);
  assert.match(states.connected.label, /Relay: Enabled · connected/);
  assert.strictEqual(states.off.href, '#setup&tab=access', 'the only offer is the local Access page');
  assert.strictEqual(states.connected.actionLabel, 'Manage access');
  assert.match(states.connected.detail, /assigned-name\.relay\.example\.com/);
  assert.match(states.connected.timestampText, /^checked /);

  // An ABSENT method explains itself and points at diagnostics — it must never read "Off".
  const missing = at(null);
  assert.strictEqual(missing.state, 'unknown');
  assert.notStrictEqual(missing.state, 'off');
  assert.match(missing.diagnostics, /not installed/);
  // …and it explains THIS method being unavailable, never that the machine has no network path at all.
  assert.match(missing.diagnostics, /internet-access method is unavailable/);
  assert.doesNotMatch(missing.diagnostics, /cannot be reached/);
  assert.strictEqual(missing.href, '#setup&tab=diagnostics');
  const unsupported = at(NET_METHOD({ availability: 'unsupported', enabled: null }));
  assert.strictEqual(unsupported.state, 'unknown');
  assert.match(unsupported.diagnostics, /no internet-access plugin/);
  assert.doesNotMatch(unsupported.diagnostics, /cannot be reached/);

  // Review fix: `migration_required` is an unreadable/corrupt POLICY, not proof that another
  // service owns the connector — it stays Unknown and says what to check. Only a NAMED foreign owner
  // reads "Another instance owns it".
  const migration = at(NET_METHOD({ reason: 'migration_required', connector: 'unknown' }));
  assert.strictEqual(migration.state, 'unknown', 'a migration reason is not an ownership verdict');
  assert.doesNotMatch(migration.label, /Another instance/);
  assert.match(migration.note, /Internet access needs migration; check this machine before changing it\./);
  const enrollment = at(NET_METHOD({ reason: 'enrollment_outcome_unknown', connector: 'unknown' }));
  assert.strictEqual(enrollment.state, 'unknown', 'an unknown enrollment outcome is never Off');
  assert.notStrictEqual(enrollment.state, 'off');
  assert.match(enrollment.note, /Enrollment may have completed\. Check the saved connection before creating another invitation\./);
  assert.strictEqual(states.other_instance.state, 'other_instance', 'the known foreign owner keeps its own state');
  assert.match(states.other_instance.label, /Another instance owns it/);
  assert.match(states.other_instance.note, /Another instance or service owns this machine’s connector/);
});

test('a remote card shows the last-known state, its age and the REAL probe path — and reaches never read as Off', () => {
  const client = S.loadMachinesPage();
  const remote = client.context.machineRemoteAccessView;

  // Never read at all: unknown, with the reason, and no fabricated state or timestamp.
  const never = remote({ instanceId: 'box-1', url: 'http://192.0.2.10:3456' }, { now: S.NOW });
  assert.strictEqual(never.state, 'unknown');
  assert.match(never.diagnostics, /has not read/);
  assert.strictEqual(never.timestampText, '');
  assert.strictEqual(never.href, 'http://192.0.2.10:3456/#setup&tab=access', 'the Manage link is the validated origin');
  assert.strictEqual(never.actionLabel, 'Manage on that machine');

  // A stale read keeps its own timestamp and says it is not live.
  const stale = remote({
    instanceId: 'box-1',
    url: 'http://192.0.2.10:3456',
    access: { checkedAt: S.NOW - 5 * 60000, stale: true, unknown: false, methods: [NET_METHOD({ instanceId: 'box-1' })] },
    lastProbePath: { kind: 'local_network', url: 'http://192.0.2.10:3456', checkedAt: S.NOW - 60000 },
  }, { now: S.NOW });
  assert.strictEqual(stale.state, 'connected');
  assert.match(stale.label, /Relay: Enabled · connected/);
  assert.match(stale.timestampText, /^last reported /);
  assert.match(stale.note, /not a live reading/i);
  assert.strictEqual(stale.probePathText, 'Reached from here via Local network · checked 1m ago');

  // A reach-linked row is reached THROUGH this hub's access machine — a sentence, no link.
  const reached = remote({
    instanceId: 'box-2',
    transport: 'reach',
    url: 'http://127.0.0.1:45999',
    access: { checkedAt: S.NOW - 1000, stale: false, unknown: false, methods: [NET_METHOD({ instanceId: 'box-2', enabled: false })] },
    lastProbePath: { kind: 'reach', url: 'http://127.0.0.1:45999', checkedAt: S.NOW - 1000 },
  }, { now: S.NOW });
  assert.strictEqual(reached.href, '', 'no link on a reach row');
  assert.strictEqual(reached.actionLabel, '');
  assert.match(reached.note, /Available through your access machine\./);
  assert.strictEqual(reached.probePathText, 'Reached from here via Your access machine · checked just now');
  // …and an unreadable probe URL is "an unclassified address", never a guessed transport.
  assert.strictEqual(client.context.machineProbeKindLabel(undefined), 'an unclassified address');

  // Review fix: the reason mapping is the same on a remote row — migration keeps Unknown, and
  // the actionable sentence rides the row; a named foreign service keeps its own label.
  const remoteMigration = remote({
    instanceId: 'box-3',
    url: 'http://192.0.2.11:3456',
    access: { checkedAt: S.NOW - 1000, stale: false, unknown: false, methods: [NET_METHOD({ instanceId: 'box-3', reason: 'migration_required' })] },
    lastProbePath: null,
  }, { now: S.NOW });
  assert.strictEqual(remoteMigration.state, 'unknown');
  assert.doesNotMatch(remoteMigration.label, /Another instance/);
  assert.match(remoteMigration.note, /check this machine before changing it/);
  const remoteForeign = remote({
    instanceId: 'box-4',
    url: 'http://192.0.2.12:3456',
    access: { checkedAt: S.NOW - 1000, stale: false, unknown: false, methods: [NET_METHOD({ instanceId: 'box-4', service: 'other_instance', reason: 'service_other_instance' })] },
    lastProbePath: null,
  }, { now: S.NOW });
  assert.strictEqual(remoteForeign.state, 'other_instance');
  assert.match(remoteForeign.label, /Another instance owns it/);
});

test('the Manage link is a validated target origin only — no credential, no query, no other scheme', () => {
  const client = S.loadMachinesPage();
  const href = client.context.machineManageHref;
  assert.strictEqual(href('http://192.0.2.10:3456'), 'http://192.0.2.10:3456/#setup&tab=access');
  assert.strictEqual(href('https://box.example.test/'), 'https://box.example.test/#setup&tab=access');
  // Refused: credentials, a query, a fragment, a non-http scheme, a path, and anything unparsable.
  for (const bad of [
    'http://user:pass@192.0.2.10:3456',
    'http://192.0.2.10:3456/?token=abc',
    'http://192.0.2.10:3456/#x',
    'javascript:alert(1)',
    'http://192.0.2.10:3456/admin',
    'not a url',
    '',
  ]) {
    assert.strictEqual(href(bad), '', `refused: ${bad}`);
  }
  // A row whose ONLY addresses are refused renders text and no link at all.
  const view = client.context.machineRemoteAccessView({ instanceId: 'b', url: 'http://u:p@h:1' }, { now: S.NOW });
  assert.strictEqual(view.href, '');
  assert.strictEqual(view.actionLabel, '');
});

// Polish (docs: public/css/machine-access.css): the stylesheet is entirely class/attribute
// scoped, so every hook it targets must exist in the markup the SHARED renderers emit — and nothing it
// styles may depend on a class the renderers stopped emitting.
test('the dialogs and the access fact expose exactly the hooks the new stylesheet targets', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  const desktopDialog = String(client.context.MACHINES_PAGE_ADD_DIALOG_HTML);
  assert.match(desktopDialog, /class="machine-modal" role="dialog"/, 'the desktop shell');
  assert.match(desktopDialog, /<ol class="machine-pair-steps">/, 'the steps list the stylesheet pads');
  assert.match(desktopDialog, /<details id="machine-advanced" class="machine-modal-advanced">/);
  assert.match(desktopDialog, /<details id="machine-add-details" class="machine-modal-details" hidden>/);
  assert.match(desktopDialog, /class="machine-modal-actions"/);

  const phoneDialog = String(client.context.machinesPhoneAddDialogHtml(client.context.mEsc));
  assert.match(phoneDialog, /class="model-picker-sheet mp-modal" role="dialog"/, 'the phone shell');
  assert.match(phoneDialog, /<ol class="mp-pair-steps">/, 'the phone steps list');
  assert.match(phoneDialog, /<details id="mp-advanced" class="mp-modal-advanced">/);
  assert.match(phoneDialog, /<details id="mp-add-details" class="mp-modal-details" hidden>/);
  assert.match(phoneDialog, /class="mp-modal-actions"/);
  assert.match(phoneDialog, /class="mp-btn mp-primary" id="mp-add-confirm"/, 'the phone primary is the class the stylesheet colours');

  const showCode = String(client.context.machinePhoneShowCodeDialogHtml(client.context.mEsc));
  assert.match(showCode, /class="mp-modal-input"/, 'the phone show-code sheet keeps the modal field styles');
  assert.match(showCode, /id="mp-code-reach"[^>]*hidden/, 'the reach notice starts hidden until the offer says otherwise');
});

// "Show a code" now advertises the LAN https address the offer carries and, when the server named one,
// a one-line OS-firewall note. The harness's own offers route answers `offerReach` only, so these cases
// swap the ONE offers response the dialog reads — every other route stays on the harness.
const LAN_OFFER_ADDRESS = 'https://lan.example:3466';
const LAN_OFFER_TAILNET = 'https://box.example.ts.net';
const LAN_FIREWALL_TEXT = 'If this computer asks whether node may accept incoming connections, allow it.';

function showCodeWithOffer(lanFields) {
  const client = joinPage();
  const base = client.context.fetch;
  client.context.fetch = (url, init) => {
    if (String(url).split('?')[0] !== '/api/machine-pairing/offers') return base(url, init);
    return Promise.resolve({
      ok: true,
      status: 201,
      json: () => Promise.resolve(Object.assign({ ok: true, code: 'BCDF-GHJK', pairingString: 'ctmpair1:test' }, lanFields)),
    });
  };
  return client;
}

test('the Show-a-code dialog renders the LAN address + firewall nodes, hidden until filled, on both surfaces', async () => {
  const client = showCodeWithOffer({});
  await client.context.openShowCodeDialog();
  const desktop = String(client.context._machinesPageDialog.overlay.innerHTML);
  assert.match(desktop, /id="machine-code-address" class="dim" hidden/, 'the desktop address line starts hidden');
  assert.match(desktop, /id="machine-code-firewall" class="dim" hidden/, 'the desktop firewall note starts hidden');

  const phone = String(client.context.machinePhoneShowCodeDialogHtml(client.context.mEsc));
  assert.match(phone, /id="mp-code-address" class="dim" hidden/, 'the phone twin carries the same address line');
  assert.match(phone, /id="mp-code-firewall" class="dim" hidden/, 'the phone twin carries the same firewall note');
});

test('the fill shows the server\'s lanAddress with the firewall note, falls back to candidates[0], and hides both when empty', async () => {
  // The server decided this machine has a LAN listener url: address + firewall note.
  const withLan = showCodeWithOffer({ lanAddress: LAN_OFFER_ADDRESS, candidates: [LAN_OFFER_ADDRESS, LAN_OFFER_TAILNET] });
  await withLan.context.openShowCodeDialog();
  const d1 = withLan.dom.document.getElementById('machine-code-address');
  const f1 = withLan.dom.document.getElementById('machine-code-firewall');
  assert.strictEqual(d1.hidden, false, 'a LAN address is shown');
  assert.strictEqual(d1.textContent, 'Address: ' + LAN_OFFER_ADDRESS);
  assert.strictEqual(f1.hidden, false, 'the firewall note rides the server\'s LAN verdict');
  assert.strictEqual(f1.textContent, LAN_FIREWALL_TEXT);

  // An older hub that has not learned `lanAddress`: candidates[0] keeps the address line right, and the
  // firewall note stays hidden — a fallback address is not proof the OS prompt will appear.
  const fallback = showCodeWithOffer({ lanAddress: '', candidates: [LAN_OFFER_TAILNET] });
  await fallback.context.openShowCodeDialog();
  const d2 = fallback.dom.document.getElementById('machine-code-address');
  const f2 = fallback.dom.document.getElementById('machine-code-firewall');
  assert.strictEqual(d2.hidden, false);
  assert.strictEqual(d2.textContent, 'Address: ' + LAN_OFFER_TAILNET);
  assert.strictEqual(f2.hidden, true, 'the firewall note needs a non-empty data.lanAddress, never the fallback');

  // Nothing to dial: both new lines stay hidden (the existing reach notice covers this case).
  const none = showCodeWithOffer({ lanAddress: '', candidates: [] });
  await none.context.openShowCodeDialog();
  assert.strictEqual(none.dom.document.getElementById('machine-code-address').hidden, true);
  assert.strictEqual(none.dom.document.getElementById('machine-code-firewall').hidden, true);
});

test('the address is data — the fill writes textContent, never innerHTML', async () => {
  const client = showCodeWithOffer({ lanAddress: LAN_OFFER_ADDRESS, candidates: [LAN_OFFER_ADDRESS] });
  const htmlWrites = [];
  const realGet = client.dom.document.getElementById.bind(client.dom.document);
  client.dom.document.getElementById = (id) => {
    const node = realGet(id);
    if ((id === 'machine-code-address' || id === 'machine-code-firewall') && !node.fillTrapped) {
      node.fillTrapped = true;
      Object.defineProperty(node, 'innerHTML', { configurable: true, get() { return ''; }, set(value) { htmlWrites.push(id + ' <- ' + value); } });
    }
    return node;
  };
  await client.context.openShowCodeDialog();
  assert.deepStrictEqual(htmlWrites, [], 'no address ever rides innerHTML');
  assert.strictEqual(client.dom.document.getElementById('machine-code-address').textContent, 'Address: ' + LAN_OFFER_ADDRESS);
});

test('the fact fragment carries the state for styling, escapes everything, and is ONE fact row', () => {
  const client = S.loadMachinesPage();
  const html = client.context.machineAccessFactHtml(client.context.machineSelfAccessView(NET_METHOD({}), { now: S.NOW }));
  assert.match(html, /^<div class="mpc-fact" data-net-state="connected" data-net-scope="self">/);
  assert.match(html, /<dt>Internet access<\/dt>/);
  // The href is HTML-escaped in the attribute (the browser decodes it back to `#setup&tab=access`).
  assert.match(html, /href="#setup&amp;tab=access"/, 'the local Access page');
  assert.match(html, /Manage access/);
  // Server text is escaped, never trusted: a hostile origin can only ever be text.
  const hostile = client.context.machineAccessFactHtml(
    client.context.machineRemoteAccessView({
      instanceId: 'x',
      url: 'http://h:1',
      access: { checkedAt: S.NOW, stale: false, unknown: false, methods: [NET_METHOD({ instanceId: 'x', origin: '<img src=x onerror=alert(1)>' })] },
    }, { now: S.NOW }));
  assert.doesNotMatch(hostile, /<img/);
  assert.match(hostile, /&lt;img/);
});

test('the page reads /api/access/status ONCE per poll for the self card, and remote cards add no request of their own', async () => {
  const client = S.loadMachinesPage({
    machines: [
      S.member('box-1', {
        url: 'http://192.0.2.13:3456',
        access: { checkedAt: S.NOW - 60000, stale: false, unknown: false, methods: [NET_METHOD({ instanceId: 'box-1', connector: 'connected' })] },
        lastProbePath: { kind: 'local_network', url: 'http://192.0.2.13:3456', checkedAt: S.NOW - 60000 },
      }),
      S.member('box-2', { url: 'http://192.0.2.10:3456' }),
    ],
    accessStatus: { ok: true, schema: 1, instanceId: 'self-1', checkedAt: S.NOW - 30000, revision: 1, methods: [NET_METHOD({ connector: 'connected' })] },
    now: () => S.NOW,
  });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();

  // ONE status read for the whole page — not one per card, and not one per member row.
  assert.strictEqual(client.callsTo('/api/access/status').length, 1, 'exactly one access-status read per poll');
  assert.strictEqual(client.callsTo('/api/machines').length >= 1, true, 'the rows still come from /api/machines');
  const html = String(client.dom.panel.innerHTML);
  // The self card speaks for this machine…
  assert.match(html, /data-net-scope="self"[^>]*data-net-state="connected"|data-net-state="connected" data-net-scope="self"/);
  // …and each member card carries its OWN last-known summary, straight off the row.
  assert.match(html, /data-net-state="connected" data-net-scope="remote"/);
  // The probe path is no longer a span inside the fact — the reached row states it once.
  assert.match(html, /<div class="mpc-fact" data-access-row="reached" data-el="B25" data-reach-path="local_network"><dt>Reached<\/dt><dd>On your network · checked 1m ago<\/dd><\/div>/);
  assert.doesNotMatch(html, /Reached from here via/, 'the old second statement of the path is gone');
  // The fact's own <dt> already says "Internet access": the state is never repeated as a second copy of
  // those words inside the same row, and the explanatory sentence is on its own hook (data-net-note).
  assert.match(html, /data-net-state="unknown" data-net-scope="remote"><dt>Internet access<\/dt><dd>Unknown /);
  assert.doesNotMatch(html, /Internet access: Unknown/);
  assert.match(html, /<span data-net-note>This hub has not read that machine’s internet-access state yet\.<\/span>/);
  // A row the hub has never read says so, and its Manage link is the row's validated origin.
  assert.match(html, /href="http:\/\/192\.0\.2\.10:3456\/#setup&amp;tab=access"/);
  assert.match(html, /Manage on that machine/);

  // A second poll is one more read, never a per-card fan-out.
  await client.context.loadMachinesPanel();
  assert.strictEqual(client.callsTo('/api/access/status').length, 2);
});

test('an older hub with no /api/access/status renders Unknown — never Off, and never a failed page', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')], accessStatusFails: true });
  client.dom.panel.style.display = 'flex';
  const ok = await client.context.showMachinesPanel();
  assert.strictEqual(ok, true, 'the panel still loads without the route');
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /data-net-scope="self"[^>]*data-net-state="unknown"|data-net-state="unknown" data-net-scope="self"/);
  assert.doesNotMatch(html, /data-net-state="off"/);
  assert.match(html, /<dt>Internet access<\/dt><dd>Unknown /);
  assert.doesNotMatch(html, /Internet access: Unknown/);
  assert.match(html, /<span data-net-note>The internet-access plugin is not installed on this machine/);
});

// ── Pairing progress — the shared form's markup first,
// then the flow's exit paths through S.pairHarness.
test('(markup): the progress list rides the shared form on BOTH prefixes, under its OWN class', () => {
  const c = S.loadMachinesPage().context;
  const forms = { machine: c.machinesAddFormHtml({ idPrefix: 'machine', classes: c.MACHINE_ADD_FORM_CLASSES }),
    mp: c.machinesAddFormHtml({ idPrefix: 'mp', classes: c.MACHINE_ADD_FORM_CLASSES_PHONE }) };
  Object.keys(forms).forEach((prefix) => {
    const html = forms[prefix];
    assert.ok(html.indexOf('<div id="' + prefix + '-pair-progress" class="machine-pair-progress" hidden aria-busy="false">') !== -1, prefix + ': the ONE container');
    ['read', 'reach', 'join', 'save', 'announce'].forEach((id) => assert.ok(html.indexOf('<li data-step="' + id + '" data-step-status="pending">') !== -1, prefix + ' step ' + id));
    assert.ok(html.indexOf('<p data-pair-elapsed class="dim"></p>') !== -1
      && (html.match(/data-pair-status/g) || []).length === 1, prefix + ': the elapsed line + exactly ONE announcer');
    assert.ok(html.indexOf(prefix + '-pair-progress') > html.indexOf('id="' + prefix + '-add-error"') && html.indexOf(prefix + '-pair-progress') < html.indexOf('id="' + prefix + '-add-confirm"'), prefix + ': between the error block and the actions');
  });
  // The progress list has its OWN class: the numbered instructions keep their `-pair-steps` list.
  assert.ok(/pair-progress[^>]*pair-steps/.test(forms.machine + forms.mp) === false
    && forms.machine.indexOf('class="machine-pair-steps"') !== -1 && forms.mp.indexOf('class="mp-pair-steps"') !== -1);
});

test('the poll paints the snapshot (steps, the dialled host, ONE announcement) and a 201 ends all done', async () => {
  const h = S.pairHarness();
  h.click(); h.tick();
  assert.strictEqual(h.gets.length, 1, 'the first tick asks');
  assert.strictEqual(h.gets[0].entry.attemptId, S.bodyOf(h.posts[0].entry).attemptId, 'about the POST\'s own attempt');
  assert.match(h.gets[0].entry.attemptId, /^[A-Za-z0-9_-]{8,64}$/, 'the id shape the route accepts');
  h.gets[0].resolve(S.pairRes(S.pairSnapshot({ read: 'done', reach: 'done', join: 'active' }), 200));
  await S.flush();
  assert.strictEqual(['read', 'reach', 'join', 'save'].map(h.statusOf).join(','), 'done,done,active,pending');
  assert.strictEqual(h.textOf('reach'), 'Reach box.example.test:6481 (1 of 3)', 'the host it is dialling, and where in the list');
  assert.strictEqual(h.announced(), 'Hand over the pool key', 'ONE polite announcement of the step it is on');
  assert.strictEqual(h.client.toasts.length, 0, 'nothing claims to be finished before the POST settles');
  h.posts[0].resolve(S.pairRes({ ok: true }, 201)); assert.strictEqual(await h.run, true);
  assert.strictEqual(['read', 'reach', 'join', 'save', 'announce'].map(h.statusOf).join(','), 'done,done,done,done,done');
  assert.strictEqual(h.flowTimers().length, 0, 'the poll timer is cleared on the success path');
  assert.ok(h.client.toasts.indexOf('Machine added.') !== -1, 'the surface\'s own line: ' + JSON.stringify(h.client.toasts)); // noqa-line
});

test('no elapsed text before 3 s, "N s" from 3 s, and the poll\'s own bound from 10 s', async () => {
  const h = S.pairHarness();
  h.click();
  assert.strictEqual(h.elapsed(), '', 'silence while the box is probably just answering');
  h.clock.value += 2999; h.tick();
  assert.strictEqual(h.elapsed(), '', 'still silent one millisecond before ELAPSED_AFTER_MS');
  h.clock.value += 1; h.tick();
  assert.strictEqual(h.elapsed(), '3 s', 'seconds from 3 s');
  h.clock.value += 7000; h.tick();
  assert.strictEqual(h.elapsed(), '10 s', 'no snapshot yet: the seconds alone, never an invented bound');
  h.gets[0].resolve(S.pairRes(S.pairSnapshot({ read: 'done', reach: 'active' }, { remainingBoundMs: 12500 }), 200));
  await S.flush();
  assert.strictEqual(h.elapsed(), '10 s · can take up to 13 s more', 'M = ceil(remainingBoundMs/1000)');
  h.posts[0].resolve(S.pairRes({ ok: true }, 201)); assert.strictEqual(await h.run, true);
});

test('a refused POST fails the running step, keeps today\'s sentence + Details, and re-enables the form', async () => {
  const h = S.pairHarness();
  h.click(); h.tick();
  h.gets[0].resolve(S.pairRes(S.pairSnapshot({ read: 'done', reach: 'done', join: 'active' }), 200));
  await S.flush();
  h.posts[0].resolve(S.pairRes({ ok: false, error: 'machine_identity_mismatch' }, 409));
  assert.strictEqual(await h.run, false);
  assert.strictEqual(h.statusOf('join') + '/' + h.statusOf('read'), 'failed/done', 'the step that was running is the one marked');
  assert.match(h.dialog.error.textContent, /answered as a different machine/);
  assert.strictEqual(h.dialog.rawCode.textContent + '/' + h.dialog.details.hidden, 'machine_identity_mismatch/false');
  assert.strictEqual(h.dialog.codeInput.readOnly, false, 'the typed values stay editable');
  assert.strictEqual(h.dialog.confirm.disabled + '/' + h.dialog.confirm.textContent, 'false/Add machine');
  assert.strictEqual(h.dialog.confirm.getAttribute('aria-busy'), 'false');
  assert.strictEqual(h.dialog.cancel.textContent + '/' + h.dialog.progress.getAttribute('aria-busy'), 'Cancel/false');
  assert.strictEqual(h.dialog.progress.hidden, false, 'the list stays up — it says where it stopped');
  assert.strictEqual(h.flowTimers().length, 0, 'no timer survives the failure');
  // A transport failure is the same shape with no code at all: the surface's own sentence, empty Details.
  const dead = S.pairHarness();
  dead.click();
  dead.posts[0].reject(new Error('fetch failed'));
  assert.strictEqual(await dead.run, false);
  assert.strictEqual(dead.statusOf('read') + '/' + dead.dialog.rawCode.textContent, 'failed/', 'no snapshot: the read step failed, and there is no raw code');
  assert.match(dead.dialog.error.textContent, /Couldn't pair that machine/);
});

test('Stop waiting aborts BOTH reads through ONE signal, closes the sheet, and polls no more', async () => {
  const h = S.pairHarness();
  h.click(); h.tick();
  assert.strictEqual(h.gets.length, 1);
  const post = h.posts[0].entry.signal;
  const get = h.gets[0].entry.signal;
  // The browser rejects an aborted request, so the transport settles the moment the flow aborts it.
  h.stop(); h.posts[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  assert.strictEqual(await h.run, false);
  assert.ok(post && post === get, 'ONE AbortController for the POST and the poll');
  assert.strictEqual(post.aborted, true, 'the in-flight reads are aborted');
  assert.strictEqual(h.client.context._machinesPageDialog, null, 'the surface closed the dialog');
  assert.ok(h.client.toasts.indexOf('Still adding in the background — the machine appears here when it’s done.') !== -1,
    'and says the POST runs on: ' + JSON.stringify(h.client.toasts));
  const before = h.gets.length; h.tick(); h.tick();
  assert.strictEqual(h.gets.length, before, 'not one GET after the abort');
  assert.strictEqual(h.flowTimers().length, 0, 'and no timer left behind');
});

test('a 404 poll is ignored — the steps hold, the seconds keep counting, and the POST still decides', async () => {
  const h = S.pairHarness();
  h.click(); h.tick();
  h.gets[0].resolve(S.pairRes({ ok: false, error: 'pair_attempt_unknown' }, 404));
  await S.flush();
  assert.strictEqual(h.statusOf('read') + '/' + h.statusOf('reach'), 'active/pending', 'the initial state stands');
  assert.strictEqual(h.announced(), 'Check the code'); h.clock.value += 4000; h.tick();
  assert.strictEqual(h.elapsed(), '4 s', 'the clock belongs to the POST, not to the poll');
  h.posts[0].resolve(S.pairRes({ ok: true, machine: { instanceId: 'joined' } }, 201)); assert.strictEqual(await h.run, true);
  assert.strictEqual(['read', 'reach', 'join', 'save', 'announce'].map(h.statusOf).join(','), 'done,done,done,done,done');
});

// ── "Join a pool" ────────
// The header button, the renamed Join dialog and the one-code Add form. The flow is
// public/js/machine-join-pool.js, which public/index.html loads immediately after the dialog markup it
// drives — so these cases run its bytes into the SAME realm the harness built, exactly as the page does.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
// Anchored at THIS reader's own directory, not at the split state's `S.ROOT`: init/04.js/init/05.js are
// post-split helpers and NOT members of the family's split owner manifest
// (lint/split-manifests/packages-ctm-tests-machines-page.test.js.json lists 01..03), and
// ../../tools/repo-root-join-lint.js rejects a `path.join(S.…` in a fragment it cannot validate that way.
// tools/test-impact-graph.js can resolve this form, so the read is a real edge as well.
const JOIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'js', 'machine-join-pool.js'), 'utf8');

/** The harness client, with public/js/machine-join-pool.js in its realm (public/index.html's order). */
function joinPage(opts) {
  const client = S.loadMachinesPage(opts);
  vm.runInContext(JOIN_SOURCE, client.context, { filename: 'machine-join-pool.js' });
  return client;
}

/** The harness's own offers body, with the fields this spec is about laid over it. */
const joinOfferBody = (fields) => Object.assign({ ok: true, code: 'BCDF-GHJK', pairingString: 'ctmpair1:test' }, fields);

/**
 * The harness client with a few routes answered by this spec. Every answer still goes through the
 * harness's OWN `calls` log (the wrapper pushes it, exactly as the harness's fetch does), so a case
 * reads one log no matter which side answered; a route value that is a function is asked per request.
 */
function joinRoutes(opts, routes) {
  const client = joinPage(opts);
  const base = client.context.fetch;
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    if (!Object.prototype.hasOwnProperty.call(routes, path)) return base(url, init);
    client.calls.push({ path, url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
    const value = routes[path];
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(typeof value === 'function' ? value() : value) });
  };
  return client;
}

/** Fire the ONE armed timer of `ms` and let the promise chain it starts settle. */
async function fireTimer(client, ms) {
  const entry = [...client.pending.entries()].find(([, timer]) => timer.ms === ms);
  assert.ok(entry, 'a ' + ms + ' ms timer is armed');
  client.pending.delete(entry[0]);
  entry[1].fn();
  await S.flush();
  await S.flush();
}

const pollCount = (client) => [...client.pending.values()].filter((timer) => timer.ms === 2000).length;

test('(desktop): the header renders Join a pool immediately BEFORE + Add machine, as the secondary button', () => {
  const html = String(joinPage().context.machinesPageHeaderHtml());
  const joinAt = html.indexOf('>Join a pool</button>');
  const addAt = html.indexOf('>+ Add machine</button>');
  assert.ok(joinAt !== -1 && addAt !== -1 && joinAt < addAt, 'Join a pool comes first:\n' + html);
  assert.match(html, /<button type="button" class="mpc-btn" onclick="openJoinPoolDialog\(\)">Join a pool<\/button>/);
  assert.match(html, /<button type="button" class="mpc-btn mpc-primary" onclick="openAddMachineDialog\(\)">\+ Add machine<\/button>/);
  // It is the SECONDARY button — inside the page's own action row, the primary class stays on
  // Add machine alone (the fleet bar above carries a primary of its own, so the row is what is read).
  const actions = /<div class="machines-page-actions">([\s\S]*?)<\/div>/.exec(html);
  assert.ok(actions, 'the action row renders');
  assert.strictEqual((actions[1].match(/mpc-primary/g) || []).length, 1, 'exactly one primary button in the row');
});

test('the header button opens the Join dialog — title, sub, a large monospace code and Advanced collapsed', async () => {
  const client = joinRoutes({}, { '/api/machine-pairing/offers': joinOfferBody({ joinCode: 'BCDF-GHJK-LMNP' }) });
  assert.strictEqual(await client.context.openJoinPoolDialog(), true);
  const dialog = client.context._machinesPageDialog;
  const html = String(dialog.overlay.innerHTML);
  assert.match(html, /<h3 id="machine-code-title">Join a pool<\/h3>/);
  assert.match(html, /On a machine already in your pool, click “\+ Add machine” and type this code\./);
  assert.match(html, /<div id="machine-code-value" class="machine-code-value" role="status" aria-live="polite">…<\/div>/);
  assert.match(html, /<details id="machine-advanced" class="machine-modal-advanced"><summary>Advanced: connection string<\/summary>/);
  assert.strictEqual(dialog.codeValue.textContent, 'BCDF-GHJK-LMNP', 'the 12-symbol join code is the headline');
  assert.strictEqual(dialog.advanced.open, false, 'a join code keeps Advanced collapsed');
  assert.strictEqual(client.callsTo('/api/machine-pairing/offers')[0].method, 'POST', 'opening mints ONE offer');
  assert.strictEqual(pollCount(client), 1, 'the 2000 ms poll is armed');
});

test('with no joinCode the dialog falls back to today\'s 8-character code and opens the connection string', async () => {
  const client = joinRoutes({}, { '/api/machine-pairing/offers': joinOfferBody({ joinCode: '' }) });
  await client.context.openJoinPoolDialog();
  const dialog = client.context._machinesPageDialog;
  assert.strictEqual(dialog.codeValue.textContent, 'BCDF-GHJK', 'the 8-character code the server already sent');
  assert.strictEqual(dialog.advanced.open, true, 'the connection string is the fallback, so Advanced opens');
  assert.strictEqual(dialog.pairString.value, 'ctmpair1:test');
  assert.strictEqual(dialog.pairString.hidden, false);
});

test('the open dialog polls /api/pool/status every 2000 ms, flips to the joined line, and stops', async () => {
  let others = [];
  const client = joinRoutes({}, {
    '/api/pool/status': () => ({ ok: true, hasPool: others.length > 0, members: others }),
  });
  await client.context.openJoinPoolDialog();
  const dialog = client.context._machinesPageDialog;
  assert.strictEqual(pollCount(client), 1);

  await fireTimer(client, 2000);
  assert.strictEqual(dialog.codeValue.textContent, 'BCDF-GHJK', 'still the code while this machine is alone');
  assert.strictEqual(pollCount(client), 1, 'the poll re-arms at the same cadence');

  others = [{ instanceId: 'box-9', displayName: 'Box Nine' }, { instanceId: 'box-10', displayName: 'Box Ten' }];
  await fireTimer(client, 2000);
  assert.strictEqual(dialog.codeValue.textContent, '✓ Joined the pool — Box Nine, Box Ten');
  assert.strictEqual(dialog.joined.hidden, false);
  assert.strictEqual(dialog.leave.hidden, false, 'Leave pool… is offered once joined');
  assert.strictEqual(pollCount(client), 0, 'polling stops on the flip');
  assert.strictEqual(client.callsTo('/api/pool/status').length, 3, 'the open read + two polls, no more');
});

test('a machine already in a pool mints NO offer, says how many, and its Leave pool… runs the ONE leave flow', async () => {
  const client = joinPage({
    poolStatus: { hasPool: true, members: [{ instanceId: 'box-9', displayName: 'Box Nine' }, { instanceId: 'box-10', displayName: 'Box Ten' }] },
  });
  await client.context.openJoinPoolDialog();
  const dialog = client.context._machinesPageDialog;
  assert.strictEqual(client.callsTo('/api/machine-pairing/offers').length, 0, 'the offer is never minted, so 409 pool_member_exists is unreachable');
  assert.strictEqual(dialog.codeValue.textContent, 'This machine is already in a pool with 2 other machine(s).');
  assert.strictEqual(dialog.leave.hidden, false);
  assert.strictEqual(pollCount(client), 0, 'there is nothing to wait for');
  // The Leave button is the page's OWN leave flow, not a second copy of it.
  dialog.leave.listeners.click[0]();
  await S.flush();
  assert.strictEqual(client.callsTo('/api/pool/leave').length, 1);
  assert.strictEqual(client.callsTo('/api/pool/leave')[0].method, 'POST');
});

test('closing the dialog stops the poll and unmounts it', async () => {
  const client = joinPage();
  await client.context.openJoinPoolDialog();
  const dialog = client.context._machinesPageDialog;
  assert.strictEqual(pollCount(client), 1);
  dialog.close.listeners.click[0]();
  assert.strictEqual(pollCount(client), 0, 'no timer survives the close');
  assert.strictEqual(client.context._machinesPageDialog, null, 'the dialog is closed');
});

test('the Add dialog is the one-code form — dashed as typed, posting { joinCode, url }', async () => {
  const client = joinPage();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  const html = String(dialog.overlay.innerHTML);
  assert.match(html, /<h3 id="machine-add-title">Add a machine<\/h3>/);
  assert.match(html, /On the other machine, click “Join a pool”, then type the code it shows\./);
  assert.match(html, /<label class="machine-modal-label" for="machine-join-code">Code shown on the other machine<\/label>/);
  assert.match(html, /id="machine-join-code"[^>]*placeholder="XXXX-XXXX-XXXX"/);
  assert.match(html, /<label class="machine-modal-label" for="machine-join-url">Address shown on the other machine<\/label>/);
  assert.match(html, /id="machine-join-url"[^>]*placeholder="https:\/\/192\.168\.x\.x:3458"/);
  // The address is OPTIONAL now — the hint says so, and the old "required" line is gone.
  assert.match(html, /id="machine-join-hint"[^>]*>Leave the address empty to find it on this network\.<\/p>/);
  assert.doesNotMatch(html, /The address is required/);
  // The legacy code + address + expected-id trio still lives under Advanced.
  assert.match(html, /<details id="machine-advanced" class="machine-modal-advanced">/);
  assert.match(html, /id="machine-pair-code"/);
  assert.match(html, /id="machine-pair-url"/);
  assert.match(html, /id="machine-pair-expected"/);

  dialog.joinCodeInput.value = 'bcdfghjklmnp';
  dialog.joinUrlInput.value = 'https://192.0.2.20:3458';
  const preview = client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(dialog.joinCodeInput.value, 'BCDF-GHJK-LMNP', 'auto-dashed as typed');
  assert.strictEqual(preview.ok, true);
  assert.strictEqual(dialog.confirm.disabled, false);
  assert.strictEqual(dialog.preview.textContent, 'Code BCDF-GHJK-LMNP at https://192.0.2.20:3458');

  await client.context.machinesPageAddDialogSubmit();
  const body = JSON.parse(String(client.callsTo('/api/machines/pair')[0].body));
  assert.deepStrictEqual(Object.keys(body).sort(), ['attemptId', 'joinCode', 'url'], 'the flow\'s own attemptId plus the two typed values');
  assert.strictEqual(body.joinCode + ' ' + body.url, 'BCDF-GHJK-LMNP https://192.0.2.20:3458');
});

test('a pasted ctmpair1: string in the code field is sent as { pairingString }', async () => {
  const client = joinPage();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  const pasted = S.pairingString({ v: 1, i: 'box-a-abc', n: 'Box A', u: ['http://box-a.example:3556'], c: 'BCDFGHJK' });
  dialog.joinCodeInput.value = pasted;
  client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(dialog.joinCodeInput.value, pasted, 'a pasted string is never re-dashed');
  assert.strictEqual(dialog.confirm.disabled, false);
  await client.context.machinesPageAddDialogSubmit();
  const body = JSON.parse(String(client.callsTo('/api/machines/pair')[0].body));
  assert.deepStrictEqual(Object.keys(body).sort(), ['attemptId', 'pairingString']);
  assert.strictEqual(body.pairingString, pasted);
});

test('both join refusals read the expected sentences', async () => {
  // `join_code_invalid` is decided in the preview, before any request: the shape is wrong.
  const client = joinPage();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.joinCodeInput.value = 'bcdf';
  dialog.joinUrlInput.value = 'https://192.0.2.20:3458';
  const preview = client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(preview.message, 'join_code_invalid');
  assert.strictEqual(dialog.preview.textContent, 'A join code has 12 letters, like BCDF-GHJK-LMNP.');
  assert.strictEqual(dialog.confirm.disabled, true, 'nothing to submit');
  assert.strictEqual(client.callsTo('/api/machines/pair').length, 0, 'no request left the page');

  // `machine_join_code_mismatch` is the server's own 409: the headline is the server's sentence.
  const mismatch = joinPage({ pairFails: 'machine_join_code_mismatch' });
  mismatch.context.openAddMachineDialog();
  const m = mismatch.context._machinesPageDialog;
  m.joinCodeInput.value = 'BCDF-GHJK-LMNP';
  m.joinUrlInput.value = 'https://192.0.2.20:3458';
  mismatch.context.machinesPageAddDialogUpdate();
  assert.strictEqual(await mismatch.context.machinesPageAddDialogSubmit(), false);
  assert.strictEqual(m.error.textContent, 'That code doesn’t match the machine at that address. Check both and try again.');
  assert.strictEqual(m.rawCode.textContent, 'machine_join_code_mismatch', 'the raw code stays under Details');
});

// ── The join UI — the desktop half.
// The behavior is ONE wiring in public/js/machine-join-pool.js
// (`machinesAddDialogWire`), which this page hands its mounted dialog to through its own transport,
// timers and close; the phone drives the identical wiring.
const NEARBY_MS = 3000;
const nearbyTimers = (client) => [...client.pending.values()].filter((timer) => timer.ms === NEARBY_MS).length;

test('a code with NO address posts { joinCode } alone and reads "Looking for the machine on this network…"', async () => {
  const client = joinPage();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.joinCodeInput.value = 'bcdfghjklmnp';
  const preview = client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(dialog.joinUrlInput.value, '', 'the address is optional');
  assert.strictEqual(preview.ok, true);
  assert.strictEqual(dialog.confirm.disabled, false, 'a code alone is redeemable');
  assert.strictEqual(dialog.preview.textContent, 'Looking for the machine on this network…');
  await client.context.machinesPageAddDialogSubmit();
  const body = JSON.parse(String(client.callsTo('/api/machines/pair')[0].body));
  assert.deepStrictEqual(Object.keys(body).sort(), ['attemptId', 'joinCode'], 'no url rides an empty address');
  assert.strictEqual(body.joinCode, 'BCDF-GHJK-LMNP');
});

test('"not on this network" says the one sentence, focuses the address, and shows no raw code', async () => {
  const client = joinPage({ pairFails: 'machine_join_none_nearby', pairFailsStatus: 404 });
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  let focused = 0;
  dialog.joinUrlInput.focus = () => { focused += 1; };
  dialog.joinCodeInput.value = 'BCDF-GHJK-LMNP';
  client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(await client.context.machinesPageAddDialogSubmit(), false);
  assert.strictEqual(dialog.error.textContent, 'Couldn’t find it on this network. Type the address shown on the other machine.');
  assert.strictEqual(focused, 1, 'the address field is where the reader goes next');
  assert.strictEqual(dialog.rawCode.textContent, '', 'no raw code for this one');
  assert.strictEqual(dialog.details.hidden, true, 'and Details stays shut');
});

test('the string textarea sits INSIDE Advanced, beside the code+address the form leads with', () => {
  const client = joinPage();
  client.context.openAddMachineDialog();
  const html = String(client.context._machinesPageDialog.overlay.innerHTML);
  assert.match(html, /<details id="machine-advanced" class="machine-modal-advanced"><summary>Advanced: connection string, or code and address<\/summary>/);
  const advancedAt = html.indexOf('<details id="machine-advanced"');
  const closeAt = html.indexOf('</details>', advancedAt);
  for (const id of ['machine-pair-input', 'machine-pair-preview', 'machine-pair-code', 'machine-pair-url', 'machine-pair-expected']) {
    const at = html.indexOf('id="' + id + '"');
    assert.ok(at > advancedAt && at < closeAt, id + ' moved under Advanced');
  }
  // …while the primary half — the code and its optional address — leads, BEFORE Advanced.
  assert.ok(html.indexOf('id="machine-join-code"') < advancedAt && html.indexOf('id="machine-join-url"') < advancedAt);
});

test('the nearby hint paints the state line + an ESCAPED name, focuses the code on click, and stops on close', async () => {
  const client = joinRoutes({}, {
    '/api/machines/nearby': { ok: true, discovery: 'unavailable', backend: 'none',
      nearby: [{ instanceId: 'b1', displayName: '<img src=x onerror=alert(1)>', url: 'https://192.0.2.30:3458' }] },
  });
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  await S.flush(); await S.flush();
  const [note, hint] = dialog.nearby.children;
  assert.ok(note && hint, 'one state line and one entry');
  assert.strictEqual(note.textContent, 'No discovery service on this machine; it will scan this network instead.');
  assert.strictEqual(hint.innerHTML, 'Nearby: &lt;img src=x onerror=alert(1)&gt;', 'a hostile name can only be text');
  assert.strictEqual(dialog.nearby.getAttribute('data-discovery'), 'unavailable');
  assert.strictEqual(nearbyTimers(client), 1, 'the 3 s hint is armed on open');
  let focused = 0;
  dialog.joinCodeInput.focus = () => { focused += 1; };
  hint.listeners.click[0]();
  assert.strictEqual(focused, 1, 'a hint click only focuses the code — the code is still required');

  const asked = client.callsTo('/api/machines/nearby').length;
  assert.strictEqual(asked, 1, 'one read on open');
  await fireTimer(client, NEARBY_MS);
  assert.strictEqual(client.callsTo('/api/machines/nearby').length, asked + 1, 'and again every 3 s while the code field is empty');
  dialog.joinCodeInput.value = 'BCDF-GHJK-LMNP';
  await fireTimer(client, NEARBY_MS);
  assert.strictEqual(client.callsTo('/api/machines/nearby').length, asked + 1, 'a typed code holds the hint');
  dialog.cancel.listeners.click.forEach((fn) => fn());
  assert.strictEqual(nearbyTimers(client), 0, 'no hint timer survives the close');
  assert.strictEqual(client.context._machinesPageDialog, null, 'the dialog is closed');
});

// (regression): the paint's "clear the hint before repainting" step must survive a REAL DOM
// `children`. On a real element that is an HTMLCollection — array-like, integer-indexed, with a
// `length`, but with NO Array methods — so `node.children.slice()` throws
// `node.children.slice is not a function` on EVERY paint (the guard passes; the throw is
// unconditional on that path). The harness node's `children` is a plain ARRAY, which HAS `.slice`, so
// it is easier than reality and hid the bug. The array-like fixture below — and the explicit
// `typeof node.children.slice === 'undefined'` assertion that guards it — is the whole point: with an
// array this test passes even with the bug present.
test('the nearby paint clears an array-like (HTMLCollection-shaped) children with no .slice, then repaints', () => {
  const client = joinPage();
  const staleA = S.makeNode('span');
  const staleB = S.makeNode('span');
  staleA.textContent = 'stale';
  staleB.textContent = 'stale';
  // HTMLCollection-shaped: integer-indexed with a `length`, and deliberately WITHOUT Array.prototype.slice.
  const node = {
    children: { length: 2, 0: staleA, 1: staleB },
    attributes: {},
    removed: [],
    appended: [],
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeChild(child) { this.removed.push(child); child.parentNode = null; return child; },
    appendChild(child) { this.appended.push(child); child.parentNode = this; return child; },
  };
  assert.strictEqual(typeof node.children.slice, 'undefined',
    'the fixture must not carry Array.prototype.slice — its absence is what makes this a regression test');

  let threw = null;
  let painted = null;
  try {
    painted = client.context.machinesNearbyPaint(node, { discovery: 'unavailable', nearby: [] }, { doc: client.context.document });
  } catch (err) { threw = err; }

  assert.strictEqual(threw, null, 'a real DOM `children` must not throw: ' + (threw && threw.message));
  assert.deepStrictEqual(node.removed, [staleA, staleB], 'every pre-existing child is removed before the repaint');
  assert.strictEqual(painted, node, 'the paint returns the node it painted');
  assert.strictEqual(node.attributes['data-discovery'], 'unavailable', 'the discovery state is still stamped');
  assert.ok(node.appended.length >= 1 && node.appended[0].tagName === 'P', 'the repaint proceeded — the state line landed');
  assert.strictEqual(node.appended[0].textContent, 'No discovery service on this machine; it will scan this network instead.');
});

test('discovery "on" says nothing, and a dead hint read is silent — the hint never blocks adding', async () => {
  const client = joinRoutes({}, { '/api/machines/nearby': { ok: true, discovery: 'on', nearby: [] } });
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  await S.flush(); await S.flush();
  assert.deepStrictEqual(dialog.nearby.children, [], 'nothing to say, so nothing is painted');
  dialog.joinCodeInput.value = 'BCDF-GHJK-LMNP';
  client.context.machinesPageAddDialogUpdate();
  assert.strictEqual(dialog.confirm.disabled, false, 'the hint never blocks adding');

  const dead = joinPage();
  dead.context.fetch = () => Promise.reject(new Error('fetch failed'));
  dead.context.openAddMachineDialog();
  await S.flush(); await S.flush();
  assert.deepStrictEqual(dead.context._machinesPageDialog.nearby.children, [], 'a refused read paints nothing');
  assert.strictEqual(dead.context._machinesPageDialog.confirm.disabled, true, 'and the form is still just an empty form');
});

/**
 * The harness client with `/api/machines/ssh-add` answered from `answers` (one per POST, the last
 * repeating), STATUS included — a 409 refusal must be a real refusal, which the harness's own
 * `{ok:true}`-everywhere route cannot express. The attempt poll stays a 404, which the shared flow
 * already ignores.
 */
function sshRoutes(answers) {
  const client = joinPage();
  const base = client.context.fetch;
  let i = 0;
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    if (path !== '/api/machines/ssh-add' && path !== '/api/machines/pair/attempt') return base(url, init);
    client.calls.push({ path, url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
    const answer = path === '/api/machines/pair/attempt'
      ? { status: 404, body: { ok: false, error: 'pair_attempt_unknown' } }
      : answers[Math.min(i++, answers.length - 1)];
    return Promise.resolve({ ok: answer.status < 400, status: answer.status, json: () => Promise.resolve(answer.body) });
  };
  return client;
}
const sshBodies = (client) => client.callsTo('/api/machines/ssh-add').map((call) => JSON.parse(String(call.body)));

test('UI: the toggle swaps to the SSH half, an unknown host key shows its fingerprint, and Trust re-POSTs it', async () => {
  const client = sshRoutes([
    { status: 409, body: { ok: false, error: 'ssh_host_key_unknown', fingerprint: 'SHA256:deadbeef', keyType: 'ed25519' } },
    { status: 201, body: { ok: true, machine: { instanceId: 'cloud-1' }, pairingString: 'ctmpair1:x', caa: { line: 'box.relay.example. CAA 0 issue "letsencrypt.org"' } } },
  ]);
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  assert.match(String(dialog.cloudMount.innerHTML), /id="machine-ssh-target"[^>]*placeholder="user@host"/);
  assert.match(String(dialog.cloudMount.innerHTML), /<input id="machine-ssh-invitation"[^>]*type="password"/, 'the invitation is never echoed on screen');
  assert.match(String(dialog.cloudMount.innerHTML), /id="machine-ssh-submit"[^>]*>Add over SSH<\/button>/);
  assert.strictEqual(dialog.codeMode.hidden, false, 'the code+address half is the default');
  assert.strictEqual(dialog.cloudMount.hidden, true);
  dialog.addCloudToggle.listeners.click[0]();
  assert.strictEqual(dialog.codeMode.hidden, true, 'the code half steps aside');
  assert.strictEqual(dialog.cloudMount.hidden, false);
  assert.strictEqual(dialog.addCloudToggle.textContent, 'Back to the code');
  assert.strictEqual(dialog.addConfirm.hidden, true, 'the code path\'s own primary hides with its half');

  dialog.sshTarget.value = 'root@192.0.2.44';
  dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  await dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();
  assert.strictEqual(dialog.error.textContent, '', 'a host key is a question, not an error line');
  assert.strictEqual(dialog.sshHostKey.hidden, false);
  assert.strictEqual(dialog.sshHostKey.textContent, 'First connection to 192.0.2.44. Check this ed25519 key fingerprint matches the machine:');
  assert.strictEqual(dialog.sshFingerprint.textContent, 'SHA256:deadbeef');
  assert.strictEqual(dialog.sshTrustRow.hidden, false);
  assert.deepStrictEqual(Object.keys(sshBodies(client)[0]).sort(), ['attemptId', 'invitation', 'target'], 'the first POST carries no hostKeyConfirm');

  await dialog.sshTrust.listeners.click[0]();
  await S.flush(); await S.flush();
  const second = sshBodies(client)[1];
  assert.strictEqual(second.hostKeyConfirm, 'SHA256:deadbeef', 'the confirmation is the fingerprint it was shown');
  assert.strictEqual(second.target, 'root@192.0.2.44');
  assert.strictEqual(dialog.sshCaa.textContent, 'Add this DNS record so the machine gets its certificate:');
  assert.strictEqual(dialog.sshCaaLine.textContent, 'box.relay.example. CAA 0 issue "letsencrypt.org"');
  assert.strictEqual(dialog.sshCaaLine.hidden, false);
  // The invitation is a credential — it is never rendered, in any line, at any point.
  const painted = [dialog.error, dialog.sshHostKey, dialog.sshFingerprint, dialog.sshAgent, dialog.sshAgentFallback, dialog.sshCaa, dialog.sshCaaLine, dialog.rawCode]
    .map((node) => String((node && node.textContent) || '')).join(' ');
  assert.doesNotMatch(painted, /ctmrelay1:top-secret/);
});

test('UI: no SSH agent reads its own line + fallback, and every other refusal is ONE sentence + the raw code under Details', async () => {
  const client = sshRoutes([
    { status: 409, body: { ok: false, error: 'ssh_agent_unavailable', tried: ['SSH_AUTH_SOCK', 'launchctl'], fallback: 'Run ssh-add on this machine, then try again.' } },
    { status: 400, body: { ok: false, error: 'ssh_target_invalid' } },
  ]);
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.sshTarget.value = 'not a target';
  dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  await dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();
  assert.strictEqual(dialog.sshAgent.textContent, 'No SSH agent found.');
  assert.strictEqual(dialog.sshAgent.hidden, false);
  assert.strictEqual(dialog.sshAgentFallback.textContent, 'Run ssh-add on this machine, then try again.');
  assert.strictEqual(dialog.sshAgentFallback.hidden, false);
  assert.strictEqual(dialog.error.textContent, '', 'the agent line speaks for itself');

  await dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();
  assert.strictEqual(dialog.error.textContent, 'Type the machine as user@host, or user@host:port.');
  assert.strictEqual(dialog.rawCode.textContent, 'ssh_target_invalid', 'the raw code stays under Details');
  assert.strictEqual(dialog.details.hidden, false);
  assert.strictEqual(dialog.sshAgent.hidden, true, 'the previous refusal is cleared');
  assert.strictEqual(dialog.sshAgentFallback.hidden, true);
});

// ── The ssh_agent_unavailable refusal is where the owner MEETS the setting ───────
// The ssh-add route's agent resolver prefers `machines.sshAgentSocket` over discovery
// (lib/ssh-agent-socket.js), so the refusal offers the socket by name: prefilled from the saved
// setting, written back through the SAME transport, and retried through the submit button's own path.

/** The ssh-add + settings seam: one answer per POST/GET-PUT, all through the harness's own call log. */
function agentRoutes(sshAnswers, settingsAnswers) {
  const client = joinPage();
  const base = client.context.fetch;
  let ssh = 0;
  let settings = 0;
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    if (path !== '/api/machines/ssh-add' && path !== '/api/machines/pair/attempt' && path !== '/api/settings') return base(url, init);
    client.calls.push({ path, url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
    if (path === '/api/machines/pair/attempt') return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ ok: false, error: 'pair_attempt_unknown' }) });
    const answer = path === '/api/settings'
      ? settingsAnswers[Math.min(settings++, settingsAnswers.length - 1)]
      : sshAnswers[Math.min(ssh++, sshAnswers.length - 1)];
    return Promise.resolve({ ok: answer.status < 400, status: answer.status, json: () => Promise.resolve(answer.body) });
  };
  return client;
}

const AGENT_SOCKET_SETTING = 'machines.sshAgentSocket';
const AGENT_SOCKET = '/run/user/1000/ssh-agent.socket';
const AGENT_SOCKET_REFUSAL = {
  status: 409,
  body: { ok: false, error: 'ssh_agent_unavailable', tried: [AGENT_SOCKET, 'SSH_AUTH_SOCK'], fallback: 'Run ssh-add on this machine, then try again.' },
};
const settingsPuts = (client) => client.callsTo('/api/settings').filter((call) => call.method === 'PUT').map((call) => JSON.parse(String(call.body)));

test('the agent refusal names the socket (prefilled from the setting) and "Save and retry" writes it, then re-POSTs ssh-add ONCE', async () => {
  const client = agentRoutes(
    [AGENT_SOCKET_REFUSAL, { status: 201, body: { ok: true, machine: { instanceId: 'cloud-1' } } }],
    [{ status: 200, body: { key: AGENT_SOCKET_SETTING, value: AGENT_SOCKET } }, { status: 200, body: { ok: true } }],
  );
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.addCloudToggle.listeners.click[0]();
  // The field is part of the ONE cloud form both surfaces mount, and it is quiet until it is needed.
  assert.match(String(dialog.cloudMount.innerHTML), /id="machine-ssh-agent-socket"[^>]*placeholder="\/run\/user\/1000\/ssh-agent\.socket"/);
  assert.match(String(dialog.cloudMount.innerHTML), /id="machine-ssh-agent-save"[^>]*>Save and retry<\/button>/);
  assert.match(String(dialog.cloudMount.innerHTML), />Leave empty to find the agent automatically\.</);
  assert.match(String(dialog.cloudMount.innerHTML), /<div id="machine-ssh-agent-socket-row" hidden>/, 'the field ships quiet and is shown by the refusal alone');

  dialog.sshTarget.value = 'root@192.0.2.44';
  dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  await dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();

  assert.strictEqual(dialog.sshAgentSocketRow.hidden, false, 'the refusal offers the one fix it names');
  assert.strictEqual(client.callsTo('/api/settings')[0].method, 'GET', 'the field is prefilled by a read of the setting');
  assert.strictEqual(dialog.sshAgentSocket.value, AGENT_SOCKET, 'the saved socket is what the field shows');

  // Typed with stray whitespace: the write is the trimmed value, and the retry is the submit's own path.
  dialog.sshAgentSocket.value = '  /run/user/0/other.sock  ';
  await dialog.sshAgentSave.listeners.click[0]();
  await S.flush(); await S.flush(); await S.flush();

  assert.deepStrictEqual(settingsPuts(client), [{ [AGENT_SOCKET_SETTING]: '/run/user/0/other.sock' }], 'one PUT, the trimmed value');
  assert.strictEqual(client.callsTo('/api/machines/ssh-add').length, 2, 'Save and retry is still ONE POST per click');
  assert.strictEqual(dialog.sshAgentSocketRow.hidden, true, 'the retry quiets the agent field, exactly like a fresh attempt');
});

test('an EMPTY socket field saves null, and a refused save says so in the status area and retries nothing', async () => {
  const client = agentRoutes([AGENT_SOCKET_REFUSAL], [
    { status: 200, body: { key: AGENT_SOCKET_SETTING, value: AGENT_SOCKET } },
    { status: 400, body: { ok: false, error: 'setting_value_invalid', message: 'machines.sshAgentSocket must be a string (a socket path, or empty for auto-discovery).' } },
  ]);
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.addCloudToggle.listeners.click[0]();
  dialog.sshTarget.value = 'root@192.0.2.44';
  dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  await dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();
  assert.strictEqual(dialog.sshAgentSocket.value, AGENT_SOCKET, 'prefilled');

  dialog.sshAgentSocket.value = '   ';           // empty = clear it: discovery finds the agent
  await dialog.sshAgentSave.listeners.click[0]();
  await S.flush(); await S.flush(); await S.flush();

  assert.deepStrictEqual(settingsPuts(client), [{ [AGENT_SOCKET_SETTING]: null }], 'an empty field writes null, not an empty string');
  assert.strictEqual(dialog.error.textContent, 'machines.sshAgentSocket must be a string (a socket path, or empty for auto-discovery).', 'the server\'s own sentence lands in the status area');
  assert.strictEqual(client.callsTo('/api/machines/ssh-add').length, 1, 'a refused save retries nothing');
});

// ── The box's install output, live ──
// The polled attempt snapshot now carries `lines` (the box's own output, redacted at the producer). The
// shared flow hands each snapshot to the cloud form's `onSnapshot` hook, which paints `machine-ssh-log`.
// The lines come from a REMOTE box, so they are written with textContent — a line containing `<b>` is
// characters, never markup. The POST and the poll are DEFERRED here so the poll really lands mid-flight.

/** The ssh-add + attempt-poll seam with BOTH legs deferred, so a poll can be observed before the POST settles. */
function sshDeferred() {
  const client = joinPage();
  const base = client.context.fetch;
  const posts = [];
  const gets = [];
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    if (path !== '/api/machines/ssh-add' && path !== '/api/machines/pair/attempt') return base(url, init);
    client.calls.push({ path, url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
    const slot = {};
    (path === '/api/machines/ssh-add' ? posts : gets).push(slot);
    return new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; });
  };
  return { client, posts, gets };
}

test('the polled attempt\'s install lines paint machine-ssh-log as TEXT, on ONE POST', async () => {
  const { client, posts, gets } = sshDeferred();
  client.context.openAddMachineDialog();
  const dialog = client.context._machinesPageDialog;
  dialog.addCloudToggle.listeners.click[0]();
  dialog.sshTarget.value = 'root@192.0.2.44';
  dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  dialog.sshSubmit.listeners.click[0]();
  await S.flush();
  assert.strictEqual(posts.length, 1, 'the ONE POST is out');
  assert.strictEqual(dialog.sshLog.hidden, true, 'the log ships quiet — nothing to show yet');

  // One poll lands while the POST is in flight, carrying the box's (producer-redacted) lines.
  await fireTimer(client, 500);
  assert.strictEqual(gets.length, 1, 'the poll asks about the POST\'s own attempt');
  gets[0].resolve({ ok: true, status: 200, json: () => Promise.resolve({
    ok: true, phase: 'reach', steps: [], remainingBoundMs: 20000,
    lines: ['Installing Node 22…', 'npm WARN deprecated <b>not-html</b>', 'Join code: [redacted]'],
  }) });
  await S.flush(); await S.flush();

  assert.strictEqual(dialog.sshLog.hidden, false, 'the log appears with the first line');
  assert.strictEqual(dialog.sshLogLabel.hidden, false);
  assert.strictEqual(dialog.sshLog.textContent, 'Installing Node 22…\nnpm WARN deprecated <b>not-html</b>\nJoin code: [redacted]');
  assert.strictEqual(dialog.sshLog.textContent.indexOf('<b>not-html</b>') !== -1, true, 'a `<b>` in a line is literal TEXT, never markup');

  // The POST then succeeds, exactly once, and the success line is painted alongside the log.
  posts[0].resolve({ ok: true, status: 201, json: () => Promise.resolve({
    ok: true, machine: { instanceId: 'cloud-1' }, caa: { line: 'box.relay.example. CAA 0 issue "letsencrypt.org"' },
  }) });
  await S.flush(); await S.flush(); await S.flush();
  assert.strictEqual(dialog.sshCaaLine.textContent, 'box.relay.example. CAA 0 issue "letsencrypt.org"', 'the 201 landed');
  assert.strictEqual(client.callsTo('/api/machines/ssh-add').length, 1, 'still exactly ONE POST');
});
