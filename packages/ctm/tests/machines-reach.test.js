'use strict';

// tests/machines-reach.test.js — the presenters under test are the SHIPPED ones: the harness runs
// public/js/machine-pool-shared.js -> public/js/app/machines-page.js into one vm realm (exactly as
// public/index.html loads them), and this file then runs public/js/app/machines-reach.js into the SAME
// realm — the script order index.html uses. Nothing here copies the client code.
//
// @test-inputs: ../public/js/app/machines-reach.js ../public/js/app/machines-page.js ../public/js/machine-pool-shared.js ../public/js/machine-access-shared.js ../public/index.html ../lib/reach-links.js ../lib/machine-registry-reach.js ../lib/remote-machine-link.js ../lib/pool-uplink.js ../lib/pool-uplink-boot.js ../lib/hub-bridge-box.js ../server/init/13.js ../public/js/index/ ../lib/remote-machine-link/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const {
  loadMachinesPage, member, NOW, flush,
} = require('./helpers/machines-page-harness.js');

const ROOT = path.join(__dirname, '..');
const REACH_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'machines-reach.js'), 'utf8');
// The page's cards are the view model's now (public/js/machines-view-model.js, loaded by
// public/index.html before machines-page.js, with the hub presenter ahead of it). The realm must carry
// the same three files in the same order or the page renders an error card, so the harness's own
// loader is wrapped here rather than in the (not-owned) helper.
// The pending trio rides public/js/machine-access-shared.js now — the harness realm
// already loads it (after the view model, public/index.html's own order), so this file loads no
// separate pending script.
const VM_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-view-model.js'), 'utf8');
// The card HTML builders are their own classic
// script, loaded by index.html IMMEDIATELY AFTER the view model — a realm that renders a card needs both.
const CARD_HTML_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-card-html.js'), 'utf8');
const HUB_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
// The Fleet settings section owns the two reach sections' placement now.
const FLEET_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8');

function loadPageWithViewModel(opts) {
  const client = loadMachinesPage(opts);
  vm.runInContext(HUB_SOURCE, client.context, { filename: 'js/machine-hub-presenter.js' });
  vm.runInContext(VM_SOURCE, client.context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(CARD_HTML_SOURCE, client.context, { filename: 'js/machines-card-html.js' });
  return client;
}

/** The harness's realm + machines-reach.js, in the order public/index.html ships them. */
function loadReach(opts) {
  const client = loadPageWithViewModel(opts);
  vm.runInContext(REACH_SOURCE, client.context, { filename: 'js/app/machines-reach.js' });
  // The two reach sections render INSIDE the Fleet settings section now
  // (public/js/fleet-settings-view.js, loaded by index.html right after machines-view-model.js), so
  // a realm that wants them on the page carries that file too.
  vm.runInContext(FLEET_SOURCE, client.context, { filename: 'js/fleet-settings-view.js' });
  return client;
}

/**
 * The two reach routes plus the machine-self row, under test control. `options.reach` names exactly
 * what each route answers, so a test can prove one failure mode at a time. Every call is recorded in
 * the harness's own `calls` list, so `client.callsTo(...)` keeps working.
 *
 * `posted` collects the grant writes (path M/path C), `offers` the path C code mints — a test

 * reads the exact body the client built off `init.body`, never off the shipped code.
 */
function installFetch(client, options) {
  const opts = options || {};
  const reach = opts.reach || {};
  const posted = [];
  const offers = [];
  const json = (payload, status) => Promise.resolve({
    ok: (status || 200) < 400,
    status: status || 200,
    json: () => Promise.resolve(payload),
  });
  client.context.fetch = (url, init) => {
    const p = String(url).split('?')[0];
    const method = (init && init.method) || 'GET';
    client.calls.push({ path: p, url: String(url), method, body: init && init.body });
    if (p === '/api/machines') return json({ machines: opts.machines || [] });
    if (p === '/api/machine-self') {
      return json({ ok: true, self: Object.assign({ displayName: 'This Mac', favorite: 0, hidden: 0 }, opts.self || {}) });
    }
    if (p === '/api/host/stats') return json({ ok: true, instanceId: 'self-1', latest: null, samples: [] });
    if (p === '/api/hub-bridge/trust') return json({ v: 1, default: 'ask', machines: {} });
    if (p === '/api/hub-bridge/grants') return json({ ok: true, grants: [], pending: [] });
    if (p === '/api/reach/grants') {
      if (method === 'POST') {
        posted.push({ path: p, method, body: init && init.body });
        if (reach.postFails) return json({ ok: false, code: reach.postFails }, 403);
        return json({ ok: true, grant: JSON.parse(String((init && init.body) || '{}')) }, 201);
      }
      if (reach.grantsFails) return Promise.reject(new Error('fetch failed'));
      if (reach.grantsStatus) return json({ ok: false, code: 'reach_grants_unreadable' }, reach.grantsStatus);
      return json({ ok: true, grants: reach.grants || [], dialer: reach.dialer || [] });
    }
    if (p.indexOf('/api/reach/grants/') === 0) return json({ ok: true });
    if (p === '/api/reach/links') {
      if (reach.linksFails) return Promise.reject(new Error('fetch failed'));
      if (reach.linksStatus) return json({ ok: false, code: 'reach_links_unreadable' }, reach.linksStatus);
      return json({ ok: true, links: reach.links || [] });
    }
    if (p.indexOf('/api/reach/links/') === 0) return json({ ok: true });
    if (p === '/api/reach/offers') {
      offers.push({ path: p, method, body: init && init.body });
      if (reach.offerFails) return json({ ok: false, code: reach.offerFails }, 403);
      return json(Object.assign({
        ok: true,
        code: 'BCDF-GHJK',
        expiresAt: NOW + 600000,
        url: 'http://192.0.2.23:3456',
      }, reach.offer || {}));
    }
    return json({ ok: true });
  };
  return { posted, offers };
}

/** A client whose Machines panel has really loaded: _machinesPageState.machines is filled by the page. */
async function panel(opts) {
  const client = loadReach();
  const stub = installFetch(client, opts || {});
  client.dom.panel.style.display = 'block';
  await client.context.showMachinesPanel();
  await flush();
  return { client, posted: stub.posted, offers: stub.offers };
}

// Path C's empty state, verbatim (the bytes the operator reads — the module must not paraphrase
// them, so the test spells them out rather than pointing at the module's own constant).
const LINKS_EMPTY_TEXT = 'None yet. On a machine that only connects out, choose “Let a machine reach '
  + 'this one”, then enter this machine\'s address and a code from here.';

const until = (ms) => 'Until ' + new Date(ms).toISOString().slice(0, 10);
const THIRTY_DAYS = 30 * 24 * 3600 * 1000;

const grant = (extra) => Object.assign({
  grantId: 'g-base',
  peerInstanceId: 'box-2',
  peerName: 'Example Book',
  scopes: ['read'],
  createdAt: NOW - 3600000,
  expiresAt: null,
  revokedAt: null,
  orphanedAt: null,
  lastUsedAt: null,
}, extra || {});

// ── (a) the grant row's words, one state at a time ───────────────────────────────
test('a grant row says the scope, the expiry, the last use and the link state in words', () => {
  const client = loadReach();
  client.context._machinesReachState.grants = [
    // connected, always, never used
    grant({ grantId: 'g-live', peerName: 'Example Book', scopes: ['read'], lastUsedAt: null }),
    // view and drive, 30 days, used five minutes ago
    grant({ grantId: 'g-drive', peerInstanceId: 'box-3', peerName: 'Box A', scopes: ['read', 'drive'], expiresAt: NOW + THIRTY_DAYS, lastUsedAt: NOW - 5 * 60000 }),
    // orphaned: the other machine forgot the link
    grant({ grantId: 'g-gone', peerInstanceId: 'box-4', peerName: 'Laptop', orphanedAt: NOW - 1000 }),
    // waiting to retry
    grant({ grantId: 'g-backoff', peerInstanceId: 'box-5', peerName: 'Box B' }),
    // revoked: it appears nowhere at all
    grant({ grantId: 'g-revoked', peerInstanceId: 'box-6', peerName: 'Retired', revokedAt: NOW - 10 }),
  ];
  client.context._machinesReachState.dialer = [
    { grantId: 'g-live', state: 'connected' },
    { grantId: 'g-drive', state: 'connecting' },
    { grantId: 'g-backoff', state: 'backoff' },
  ];
  const html = client.context.machinesReachGrantsSectionHtml();

  assert.match(html, /Who can reach this machine/);
  assert.match(html, /Example Book/);
  assert.match(html, /View only · Always · Never/);
  assert.match(html, /Connected/);
  assert.ok(html.includes('View and drive · ' + until(NOW + THIRTY_DAYS) + ' · 5m ago'),
    'the 30-day grant shows its calendar day and its relative last use');
  assert.match(html, /Connecting…/);
  assert.match(html, /Waiting to retry/);
  assert.match(html, /data-reach-grant="g-gone"/);
  assert.match(html, /Not reachable — the other machine forgot this link/);
  assert.ok(html.indexOf('data-reach-grant="g-gone"') < html.indexOf('Not reachable — the other machine forgot this link'),
    'the orphan wording belongs to the orphaned row');
  assert.doesNotMatch(html, /g-revoked/, 'a revoked grant is not shown');
  assert.doesNotMatch(html, /Retired/, 'nor is its name');
});

test('a grant with no dial loop of its own reads "Not connected", never a dead "Connecting…"', () => {
  const client = loadReach();
  const idle = client.context.machinesReachLinkWords(grant({ grantId: 'g-none' }));
  assert.strictEqual(idle.text, 'Not connected');
  assert.strictEqual(idle.state, 'idle');
  assert.strictEqual(idle.bad, false);
  // The dialer row wins while the loop exists, and the loop is what says "waiting to retry".
  client.context._machinesReachState.dialer = [{ grantId: 'g-none', state: 'backoff' }];
  assert.strictEqual(client.context.machinesReachLinkWords(grant({ grantId: 'g-none' })).text, 'Waiting to retry');
  // Orphaning ends the loop, so the flag on the grant is what the row must read first.
  client.context._machinesReachState.dialer = [];
  assert.strictEqual(client.context.machinesReachLinkWords(grant({ grantId: 'g-none', orphanedAt: NOW })).text,
    'Not reachable — the other machine forgot this link');
});

// ── (b) the dialog: no preselection, exact body ──────────────────────────────────────────────────
test('the dialog has no preselected scope, keeps Submit disabled until one is chosen, and posts the exact body', async () => {
  const { client } = await panel({ machines: [member('box-2', { displayName: 'Example Book' })] });
  const markup = client.context.machinesReachDialogHtml();
  assert.match(markup, /Let a machine reach this one/);
  assert.match(markup, /View and drive lets anyone using that machine — including a phone paired with it — type into this machine's sessions/);
  assert.match(markup, /View only/);
  assert.match(markup, /For 30 days/);
  assert.doesNotMatch(markup, /id="reach-scope-read"[^>]*checked/, 'no scope is preselected');
  assert.doesNotMatch(markup, /id="reach-scope-drive"[^>]*checked/, 'no scope is preselected');
  assert.match(markup, /id="reach-submit" disabled/, 'Submit starts disabled');
  assert.match(markup, /<option value="box-2">Example Book<\/option>/, 'the machine list is the page\'s own members');
  // Path C: the two-way choice, and with a machine in the pool it opens on the pool.
  assert.match(markup, /id="reach-mode-pool"[^>]*checked/, 'a machine in this pool is the default when there is one');
  assert.doesNotMatch(markup, /id="reach-mode-other"[^>]*checked/);
  assert.match(markup, /<div id="reach-pool-row">/, 'the pool row is the one shown');
  assert.match(markup, /<div id="reach-other-row" hidden>/);

  assert.ok(client.context.machinesReachOpenDialog());
  const scopeRead = client.dom.document.getElementById('reach-scope-read');
  const scopeDrive = client.dom.document.getElementById('reach-scope-drive');
  const submit = client.dom.document.getElementById('reach-submit');
  assert.strictEqual(scopeRead.checked, undefined, 'nothing picked yet');
  assert.strictEqual(client.context.machinesReachChosenScope(), '');
  assert.strictEqual(submit.disabled, true);

  scopeDrive.checked = true;
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(client.context.machinesReachChosenScope(), 'drive');
  assert.strictEqual(submit.disabled, true, 'in pool mode the machine has to be picked too');

  client.dom.document.getElementById('reach-peer').value = 'box-2';
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(submit.disabled, false, 'the scope AND the machine are the gate');

  const { posted } = installFetch(client, {});
  assert.strictEqual(await client.context.machinesReachSubmit(), true);
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].path, '/api/reach/grants');
  assert.strictEqual(posted[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posted[0].body),
    { peerInstanceId: 'box-2', scope: 'drive', expiry: 'never' });

  // The duration is the other choice, and it travels with the scope.
  client.context.machinesReachOpenDialog();
  scopeDrive.checked = false;
  scopeRead.checked = true;
  client.dom.document.getElementById('reach-expiry-30d').checked = true;
  client.dom.document.getElementById('reach-peer').value = 'box-2';
  const second = installFetch(client, {});
  assert.strictEqual(await client.context.machinesReachSubmit(), true);
  assert.deepStrictEqual(JSON.parse(second.posted[0].body),
    { peerInstanceId: 'box-2', scope: 'read', expiry: '30d' });
});

// ── (b2) path C: the "Another machine" mode ─────────────────────────────────────────────────
test('with no machine in the pool the dialog opens on "Another machine" and posts the address and the code', async () => {
  const { client } = await panel({ machines: [], self: { outboundOnly: true } });
  const markup = client.context.machinesReachDialogHtml();
  assert.match(markup, /A machine in this pool/);
  assert.match(markup, /Another machine/);
  assert.doesNotMatch(markup, /id="reach-mode-pool"[^>]*checked/, 'there is nothing in the pool to pick');
  assert.match(markup, /id="reach-mode-other"[^>]*checked/);
  assert.match(markup, /<div id="reach-pool-row" hidden>/);
  assert.match(markup, /<div id="reach-other-row">/);
  assert.match(markup, /id="reach-url"[^>]*placeholder="http:\/\/192\.0\.2\.10:3456"/, 'the address field says what an address looks like');
  assert.match(markup, /id="reach-code"[^>]*placeholder="XXXX-XXXX"/, 'and the code field, what a code looks like');
  assert.match(markup, /On the other machine, choose “Show a code” and type what it shows here\./);

  assert.ok(client.context.machinesReachOpenDialog());
  const submit = client.dom.document.getElementById('reach-submit');
  assert.strictEqual(client.dom.document.getElementById('reach-pool-row').hidden, true);
  assert.strictEqual(client.dom.document.getElementById('reach-other-row').hidden, false);
  assert.strictEqual(submit.disabled, true, 'Submit starts disabled');

  client.dom.document.getElementById('reach-scope-read').checked = true;
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(submit.disabled, true, 'the scope alone is not enough in this mode');
  client.dom.document.getElementById('reach-url').value = 'http://192.0.2.23:3456';
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(submit.disabled, true, 'nor the address alone');
  client.dom.document.getElementById('reach-code').value = 'BCDF-GHJK';
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(submit.disabled, false, 'the address AND the code AND the scope are the gate');

  const { posted } = installFetch(client, {});
  assert.strictEqual(await client.context.machinesReachSubmit(), true);
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].path, '/api/reach/grants');
  assert.strictEqual(posted[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posted[0].body),
    { url: 'http://192.0.2.23:3456', code: 'BCDF-GHJK', scope: 'read', expiry: 'never' },
    'path C sends the address and the code, and never a peerInstanceId it does not know');
});

test('the mode radios swap the rows, and Submit follows the chosen mode\'s own inputs', async () => {
  const { client } = await panel({ machines: [member('box-2', { displayName: 'Example Book' })] });
  assert.ok(client.context.machinesReachOpenDialog());
  const submit = client.dom.document.getElementById('reach-submit');
  const poolRow = client.dom.document.getElementById('reach-pool-row');
  const otherRow = client.dom.document.getElementById('reach-other-row');

  client.dom.document.getElementById('reach-scope-read').checked = true;
  client.dom.document.getElementById('reach-peer').value = 'box-2';
  client.dom.document.getElementById('reach-url').value = 'http://198.51.100.9:3456';
  client.dom.document.getElementById('reach-code').value = 'bcdf ghjk';
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(poolRow.hidden, false);
  assert.strictEqual(otherRow.hidden, true);
  assert.strictEqual(submit.disabled, false, 'pool mode: a machine and a scope');

  // Switching to "Another machine" throws the pool pick away: the pool row hides and its value stops
  // counting, even though the field still holds one.
  client.dom.document.getElementById('reach-mode-other').checked = true;
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(client.context.machinesReachDialogMode(), 'other');
  assert.strictEqual(poolRow.hidden, true);
  assert.strictEqual(otherRow.hidden, false);
  assert.strictEqual(submit.disabled, false, 'the other-machine inputs were already filled');

  client.dom.document.getElementById('reach-code').value = '';
  client.context.machinesReachDialogUpdate();
  assert.strictEqual(submit.disabled, true, 'and empty them and it is not ready any more');
  client.dom.document.getElementById('reach-code').value = 'bcdf ghjk';
  client.context.machinesReachDialogUpdate();

  const { posted } = installFetch(client, {});
  assert.strictEqual(await client.context.machinesReachSubmit(), true);
  assert.deepStrictEqual(JSON.parse(posted[0].body),
    { url: 'http://198.51.100.9:3456', code: 'bcdf ghjk', scope: 'read', expiry: 'never' });
});

test('a machine reached over a link is never offered as a machine to grant to (path M)', async () => {
  const { client } = await panel({
    machines: [member('box-2'), member('box-9', { transport: 'reach', displayName: 'Reached box' })],
  });
  const ids = client.context.machinesReachCandidates().map((row) => row.instanceId);
  assert.deepStrictEqual(ids, ['box-2']);
  assert.doesNotMatch(client.context.machinesReachDialogHtml(), /Reached box/);
});

test('the server\'s refusal is what a failed grant shows — in plain words, with the code kept as data', async () => {
  const { client } = await panel({ machines: [member('box-2')] });
  client.context.machinesReachOpenDialog();
  client.dom.document.getElementById('reach-scope-read').checked = true;
  client.dom.document.getElementById('reach-peer').value = 'box-2';
  installFetch(client, { reach: { postFails: 'step_up_required' } });
  assert.strictEqual(await client.context.machinesReachSubmit(), false);
  // The refusal is surfaced (that is the behaviour) — the reader sees the map's sentence
  // and the raw code rides `data-code`, exactly as the page's own Remove/Review refusals do.
  const note = client.dom.document.getElementById('reach-error');
  // The passkey step-up ceremony is gone: the refusal reads as the surface's own words.
  assert.strictEqual(note.textContent, "Couldn't let it reach this machine — try again");
  assert.strictEqual(note.getAttribute('data-code'), 'step_up_required');
  assert.deepStrictEqual(client.toasts, ["Couldn't let it reach this machine — try again"]);
  assert.ok(client.toasts.every((text) => !/[_]/.test(text) && !/passkey/i.test(text)), 'no raw code or passkey prompt in the toast');
});

// ── (c) placement ─────────────────────────────────────────────────────────────────────────
test('the reach sections render inside Fleet settings, after the last card, for every machine kind', async () => {
  const machines = [member('box-2')];
  const outbound = await panel({ machines, self: { outboundOnly: true }, reach: { grants: [grant({})] } });
  const outboundHtml = String(outbound.client.dom.panel.innerHTML);
  assert.ok(outboundHtml.indexOf('data-reach-section="grants"') !== -1, 'the section is on the page');
  // The sections are no longer page-level siblings of the cards — they are the one
  // Fleet settings section's "Machines that reach this one" group, which is the LAST thing on the page.
  assert.ok(outboundHtml.indexOf('data-fleet-settings') < outboundHtml.indexOf('data-reach-section="grants"'),
    'they sit inside Fleet settings');
  assert.ok(outboundHtml.indexOf('machine-page-card') < outboundHtml.indexOf('data-fleet-settings'),
    'and Fleet settings follows the last card');

  const normal = await panel({ machines, self: { outboundOnly: false }, reach: { grants: [grant({})] } });
  const normalHtml = String(normal.client.dom.panel.innerHTML);
  assert.ok(normalHtml.indexOf('data-reach-section="grants"') !== -1, 'the section is on the page');
  assert.ok(normalHtml.indexOf('machine-page-card') < normalHtml.indexOf('data-reach-section="grants"'),
    'placement no longer depends on outbound-only: the section is always after the cards');
  assert.strictEqual(outboundHtml.indexOf('data-reach-section="grants"') < outboundHtml.indexOf('machine-page-self'), false,
    'the "above the self card" rule is superseded by the single Fleet settings section');
});

test('with no grant and no machine to grant to the grants section is not rendered — but the code one is', () => {
  const client = loadReach({ machines: [] });
  assert.strictEqual(client.context.machinesReachGrantsSectionHtml(), '', 'nothing to show and nobody to offer it to');
  // Path C: this machine CAN be dialled, so "Show a reach code" is the first step of the only
  // flow that ends with a link here — the links section renders with its empty state, nothing else.
  const links = client.context.machinesReachLinksSectionHtml();
  assert.match(links, /data-reach-section="links"/);
  assert.match(links, /Show a reach code/);
  assert.ok(links.indexOf(LINKS_EMPTY_TEXT) !== -1, 'the empty state is these exact words');
  assert.strictEqual(client.context.machinesReachSectionsHtml(), links, 'and it is the only section');
  const body = client.context.machinesPageBodyHtml();
  assert.ok(body.indexOf('data-reach-section="links"') !== -1);
  assert.strictEqual(body.indexOf('data-reach-section="grants"'), -1);

  // An outbound-only machine cannot be dialled, so it has no code to show — but it is EXACTLY the
  // machine path C exists for, so its grants section renders even with no pool and no grant.
  const outbound = loadReach({ machines: [] });
  outbound.context._machinesPageState.selfSettings = { displayName: 'This Mac', outboundOnly: true };
  const outboundBody = outbound.context.machinesPageBodyHtml();
  assert.ok(outboundBody.indexOf('data-reach-section="grants"') !== -1, 'path C is offered here');
  assert.strictEqual(outboundBody.indexOf('data-reach-section="links"'), -1, 'and there is no code to show to anyone');
});

test('an outbound-only machine with no pool at all renders the section the "Another machine" flow lives in', async () => {
  const { client } = await panel({ machines: [], self: { outboundOnly: true }, reach: { grants: [] } });
  const grants = client.context.machinesReachGrantsSectionHtml();
  assert.match(grants, /Who can reach this machine/);
  assert.match(grants, /No machine can reach this one yet\./);
  assert.match(grants, /machinesReachOpenDialog\(\)"/, 'the button is there');
  assert.doesNotMatch(grants, /disabled/, 'and it works: path C is exactly what an outbound-only machine needs');
  // It is the machine that GRANTS, so it has no code to show anyone.
  assert.strictEqual(client.context.machinesReachLinksSectionHtml(), '');
});

test('a machine to grant to is enough to render it, even with no grant yet', async () => {
  const { client } = await panel({ machines: [member('box-2')], reach: { grants: [] } });
  const html = client.context.machinesReachGrantsSectionHtml();
  assert.match(html, /Who can reach this machine/);
  assert.match(html, /No machine can reach this one yet/);
  assert.doesNotMatch(html, /disabled/, 'there is a machine to pick, so the button works');
});

test('the button is disabled only when there is no machine left to grant to — and an unpooled machine counts', async () => {
  const { client } = await panel({ machines: [member('box-9', { transport: 'reach' })], reach: { grants: [grant({})] } });
  assert.match(client.context.machinesReachGrantsSectionHtml(), /machinesReachOpenDialog\(\)" disabled/);
  // Path C: on the outbound-only machine there is never a member to pick, and the button still
  // works — "another machine, not in any pool" is the whole point of that machine's section.
  const outbound = await panel({ machines: [], self: { outboundOnly: true }, reach: { grants: [] } });
  assert.doesNotMatch(outbound.client.context.machinesReachGrantsSectionHtml(), /disabled/);
});

// ── (d) B: the links section and the chip ────────────────────────────────────────────────────────
test('the links section lists what this machine reaches, and shows its empty state until it holds a link', () => {
  const client = loadReach();
  // Path C: an empty links section is not nothing — it is where the code is minted, so it renders
  // with its empty state on every machine that can be dialled (and not at all on one that cannot).
  const empty = client.context.machinesReachLinksSectionHtml();
  assert.match(empty, /Machines reached through a link/);
  assert.match(empty, /Show a reach code/);
  assert.ok(empty.indexOf(LINKS_EMPTY_TEXT) !== -1);
  assert.doesNotMatch(empty, /data-reach-link=/);
  client.context._machinesPageState.selfSettings = { displayName: 'This Mac', outboundOnly: true };
  assert.strictEqual(client.context.machinesReachLinksSectionHtml(), '', 'an outbound-only machine has nothing to show a code to');
  client.context._machinesPageState.selfSettings = null;

  client.context._machinesReachState.links = [
    { linkId: 'l-1', grantorInstanceId: 'hub', grantorName: 'Hub', egressUrl: 'http://127.0.0.1:5100', createdAt: NOW, lastAttachedAt: NOW },
    { linkId: 'l-2', grantorInstanceId: 'lap', grantorName: 'Laptop', egressUrl: null, createdAt: NOW, lastAttachedAt: null },
  ];
  const html = client.context.machinesReachLinksSectionHtml();
  assert.match(html, /Machines reached through a link/);
  assert.match(html, /Hub/);
  assert.match(html, /Connected/);
  assert.match(html, /Laptop/);
  assert.match(html, /Not connected/);
  assert.match(html, /machinesReachForget\(&quot;l-1&quot;\)/);
  assert.ok(html.indexOf(LINKS_EMPTY_TEXT) === -1, 'a real row replaces the empty state');
  assert.ok(html.indexOf('Hub') < html.indexOf('Connected'), 'the state belongs to the row above it');
});

test('"Show a code" mints one code and shows the code, the address and how long it is good for', async () => {
  const { client, offers } = await panel({ machines: [member('box-2')], reach: { links: [] } });
  // The dialog's own markup, before any mint: the code slot and the address slot are the page's.
  const markup = client.context.machinesReachCodeDialogHtml();
  assert.match(markup, /Let another machine reach this one/);
  assert.match(markup, /machine-code-value/, 'the page\'s own big-code style');
  assert.match(markup, /data-reach-code/);
  assert.match(markup, /data-reach-code-url/);
  assert.match(markup, /Valid for 10 minutes, and it works once\./);
  assert.match(markup, /On the other machine, choose “Let a machine reach this one”, then “Another machine”, and enter this address and this code\./);

  assert.strictEqual(await client.context.machinesReachShowCode(), true);
  assert.strictEqual(offers.length, 1, 'exactly one mint');
  assert.strictEqual(offers[0].path, '/api/reach/offers');
  assert.strictEqual(offers[0].method, 'POST');
  assert.strictEqual(client.dom.document.getElementById('machines-reach-code-value').textContent, 'BCDF-GHJK');
  assert.strictEqual(client.dom.document.getElementById('machines-reach-code-value').getAttribute('data-reach-code'), 'BCDF-GHJK');
  assert.strictEqual(client.dom.document.getElementById('machines-reach-code-url').textContent, 'http://192.0.2.23:3456');
  assert.strictEqual(client.dom.document.getElementById('machines-reach-code-url').getAttribute('data-reach-code-url'), 'http://192.0.2.23:3456');

  // A refusal is surfaced in the dialog and in the page's toast — never a silent success.
  // the words are the map's sentence; the server's code is the note's `data-code`.
  const refused = await panel({ machines: [member('box-2')], reach: { offerFails: 'step_up_required' } });
  assert.strictEqual(await refused.client.context.machinesReachShowCode(), false);
  const refusedNote = refused.client.dom.document.getElementById('machines-reach-code-error');
  assert.strictEqual(refusedNote.textContent, "Couldn't make a code — try again");
  assert.strictEqual(refusedNote.getAttribute('data-code'), 'step_up_required');
  assert.deepStrictEqual(refused.client.toasts, ["Couldn't make a code — try again"]);
  assert.ok(refused.client.toasts.every((text) => !/passkey/i.test(text)), 'and no passkey prompt');
  assert.strictEqual(refused.client.dom.document.getElementById('machines-reach-code-value').getAttribute('data-reach-code'), null, 'the code slot is never filled for a mint that failed');
});

test('a row reached over a link says so in its Access section, and no other row does', () => {
  const client = loadReach();
  // The duplicate reach line is GONE — the reached row owns the
  // sentence now, and the card head carries only the dot, the name, the role chip and the ONE status line.
  const plain = client.context.machineCardHtml(member('box-1'), []);
  assert.doesNotMatch(plain, /Reached through a link/);
  assert.doesNotMatch(plain, /data-el="B5"/, 'a pooled row has no reach line');
  const reached = client.context.machineCardHtml(member('box-9', { transport: 'reach' }), []);
  assert.match(reached,
    /<div class="mpc-fact" data-access-row="reached" data-el="B25" data-reach-path="none"><dt>Reached<\/dt><dd>Through the coordinator \(coordinator\)<\/dd><\/div>/);
  assert.doesNotMatch(reached, /data-cred=/, 'and no credential chip rides the head any more');
  // The module's own chip helper still judges the transport the same way (the phone's copy is).
  assert.strictEqual(client.context.machinesReachChipHtml({ transport: 'pool' }), '');
  assert.strictEqual(client.context.machinesReachChipHtml(null), '');
});

// ── (e) an absent route renders nothing; a broken one says so in one line ────────────────────────
test('a 404 on both reach routes renders nothing, silently (an older server has no reach)', async () => {
  const { client } = await panel({ machines: [member('box-2')], reach: { grantsStatus: 404, linksStatus: 404 } });
  assert.strictEqual(client.context.machinesReachSectionsHtml(), '');
  assert.strictEqual(client.context.machinesPageBodyHtml().indexOf('data-reach-section'), -1);
  assert.deepStrictEqual(client.toasts, []);
});

test('a transport error on either route renders nothing, silently', async () => {
  const { client } = await panel({ machines: [member('box-2')], reach: { grantsFails: true, linksFails: true } });
  assert.strictEqual(client.context.machinesReachSectionsHtml(), '');
  assert.strictEqual(client.context.machinesPageBodyHtml().indexOf('data-reach-section'), -1);
});

test('a non-404 failure is one plain line, with the server\'s code kept as data', async () => {
  const { client } = await panel({ machines: [member('box-2')], reach: { grantsStatus: 500 } });
  const html = client.context.machinesReachSectionsHtml();
  // The load failure is still ONE line, and it no longer names the raw code in visible
  // text — `reach_grants_unreadable` matches the raw-code pattern, so it rides `data-code`.
  assert.match(html, /Could not load reach links — retrying/);
  assert.strictEqual((html.match(/Could not load reach links/g) || []).length, 1, 'exactly one line');
  assert.match(html, /<div class="machines-page-note" data-code="reach_grants_unreadable">Could not load reach links/, 'and it is a page note carrying the code as data');
  assert.doesNotMatch(html, /reach_grants_unreadable<|reach_grants_unreadable —/, 'the raw code is never visible text');
});

// ── (f) escaping ─────────────────────────────────────────────────────────────────────────────────
test('a hostile server string is inert in a row, in the dialog and in the chips', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const { client } = await panel({ machines: [member('box-2', { displayName: hostile })] });
  client.context._machinesReachState.grants = [
    grant({ grantId: 'g-1', peerInstanceId: 'box-7', peerName: hostile, scopes: ['read'] }),
  ];
  client.context._machinesReachState.links = [
    { linkId: 'l-1', grantorInstanceId: 'hub', grantorName: hostile, egressUrl: 'http://127.0.0.1:5100' },
  ];
  const sections = client.context.machinesReachSectionsHtml();
  assert.doesNotMatch(sections, /<img/, 'no tag survives');
  assert.match(sections, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const dialog = client.context.machinesReachDialogHtml();
  assert.doesNotMatch(dialog, /<img/);
  assert.match(dialog, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

// ── the two writes ───────────────────────────────────────────────────────────────────────────────
test('Revoke DELETEs the grant and repaints from a fresh read', async () => {
  const { client } = await panel({ reach: { grants: [] } });
  assert.strictEqual(await client.context.machinesReachRevoke('g/1'), true);
  const deletes = client.callsTo('/api/reach/grants/g%2F1');
  assert.strictEqual(deletes.length, 1);
  assert.strictEqual(deletes[0].method, 'DELETE');
  assert.strictEqual(client.callsTo('/api/reach/grants').length, 2, 'and the list is re-read');
  assert.deepStrictEqual(client.toasts, ['Revoked.']);
});

test('Forget DELETEs the link and repaints from a fresh read', async () => {
  const { client } = await panel({ reach: { links: [] } });
  assert.strictEqual(await client.context.machinesReachForget('l-1'), true);
  const deletes = client.callsTo('/api/reach/links/l-1');
  assert.strictEqual(deletes.length, 1);
  assert.strictEqual(deletes[0].method, 'DELETE');
  assert.strictEqual(client.callsTo('/api/reach/links').length, 2);
  assert.deepStrictEqual(client.toasts, ['Forgotten.']);
});

test('a refused Revoke is surfaced in a toast — never a silent success, and never the raw code', async () => {
  const client = loadReach();
  client.context.fetch = () => Promise.resolve({
    ok: false, status: 403, json: () => Promise.resolve({ ok: false, code: 'step_up_required' }),
  });
  assert.strictEqual(await client.context.machinesReachRevoke('g-1'), false);
  // The refusal still speaks (one toast, not silence) — the surface's sentence, not the code.
  assert.deepStrictEqual(client.toasts, ["Couldn't revoke that access — try again"]);
  assert.ok(client.toasts.every((text) => !/[_]/.test(text) && !/passkey/i.test(text)), 'no raw code or passkey prompt in the toast');
});

test('a refused Forget is surfaced in a toast — never a silent success, and never the raw code', async () => {
  const client = loadReach();
  client.context.fetch = () => Promise.resolve({
    ok: false, status: 403, json: () => Promise.resolve({ ok: false, code: 'step_up_required' }),
  });
  assert.strictEqual(await client.context.machinesReachForget('l-1'), false);
  assert.deepStrictEqual(client.toasts, ["Couldn't forget that link — try again"]);
  assert.ok(client.toasts.every((text) => !/[_]/.test(text) && !/passkey/i.test(text)), 'no raw code or passkey prompt in the toast');
});

// ── wiring: the page itself ──────────────────────────────────────────────────────────────────────
test('loadMachinesPanel asks the module to load, and the module repaints when the answers land', async () => {
  const { client } = await panel({
    machines: [member('box-2')],
    reach: { grants: [grant({})], links: [{ linkId: 'l-1', grantorName: 'Hub', egressUrl: null }] },
  });
  assert.strictEqual(client.callsTo('/api/reach/grants').length, 1, 'the grants route is read once');
  assert.strictEqual(client.callsTo('/api/reach/links').length, 1, 'so is the links route');
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /Who can reach this machine/);
  assert.match(html, /Machines reached through a link/);
});

test('the page still works when the module is not loaded at all (the guards)', async () => {
  const client = loadPageWithViewModel({ machines: [member('box-2', { transport: 'reach' })] });
  client.dom.panel.style.display = 'flex';
  await client.context.showMachinesPanel();
  const html = String(client.dom.panel.innerHTML);
  assert.doesNotMatch(html, /data-reach-section/);
  assert.match(html, /machine-page-card/, 'the cards are still drawn');
  assert.strictEqual(client.callsTo('/api/reach/grants').length, 0, 'and nothing reach-shaped is fetched');
});

test('public/index.html loads the module right after machines-page.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const page = html.indexOf('<script src="js/app/machines-page.js?v=__CTM_ASSET_EPOCH__"></script>');
  const reach = html.indexOf('<script src="js/app/machines-reach.js?v=__CTM_ASSET_EPOCH__"></script>');
  assert.ok(page !== -1 && reach !== -1, 'both tags exist');
  assert.ok(page < reach, 'the page loads first');
  assert.strictEqual((html.match(/js\/app\/machines-reach\.js\?v=/g) || []).length, 1, 'exactly one tag');
});

test('machines-page.js carries only the guarded call sites it still needs (it is size-frozen)', () => {
  const source = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'machines-page.js'), 'utf8');
  const guards = source.match(/typeof machinesReach[A-Za-z]+ === 'function'/g) || [];
  // The chip guard is gone with the head chip — the reached-row line is the view model's
  // (machinesCardAccessHtml, data-el="B5"). The two reach sections moved out of the
  // page body and into the Fleet settings section, so the page's placement seam is gone too.
  // This change also drops the self-card Outbound-only toggle, so its guard is gone as well.
  assert.deepStrictEqual(guards.sort(), [
    "typeof machinesReachLoad === 'function'",
  ]);
  assert.doesNotMatch(source, /machinesReachPageHtml\(/, 'the page no longer places the sections itself');
  // They render through the Fleet settings section's own guarded seam, in that module.
  const fleet = fs.readFileSync(path.join(ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8');
  assert.match(fleet, /fleetSettingsPageFn\('machinesReachSectionsHtml'\)/, 'one guarded lookup, by name');
  assert.match(fleet, /reachHtml: reach \? reach\(\) : ''/, 'and the sections are handed straight in');
});

// ── (g): the "Outbound-only" toggle on This machine's card ──────────────────────────────────
// NOTE: the card no longer MOUNTS this toggle — the two-mode Access choice
// replaced it. `machinesReachSelfOutboundHtml` and the page's `machinesPageToggle('','outboundOnly')`
// path still exist and are still exercised below; only the card markup changed.
test('the outbound-only button says its state in aria-pressed and in words', () => {
  const client = loadReach();
  const off = client.context.machinesReachSelfOutboundHtml({ displayName: 'This Mac', outboundOnly: false });
  assert.match(off, /^<button type="button" class="mpc-btn" aria-pressed="false"/);
  assert.match(off, /onclick="machinesPageToggle\('','outboundOnly'\)"/);
  assert.match(off, /title="Mark this machine as unable to accept connections\./);
  assert.ok(off.indexOf('>Outbound-only</button>') !== -1, 'unset: the plain label');
  assert.strictEqual(off.indexOf('✓'), -1, 'and no tick');

  const on = client.context.machinesReachSelfOutboundHtml({ outboundOnly: true });
  assert.match(on, /^<button type="button" class="mpc-btn" aria-pressed="true"/);
  assert.ok(on.indexOf('>✓ Outbound-only</button>') !== -1, 'set: the tick and the label');
  // 1 is the stored spelling of the same state; an absent settings object is off, never a throw.
  assert.match(client.context.machinesReachSelfOutboundHtml({ outboundOnly: 1 }), /aria-pressed="true"/);
  assert.match(client.context.machinesReachSelfOutboundHtml(null), /aria-pressed="false"/);
  assert.match(client.context.machinesReachSelfOutboundHtml(undefined), /aria-pressed="false"/);
});

test('the old Outbound-only toggle is gone from the cards', async () => {
  const on = await panel({ machines: [member('box-2')], self: { outboundOnly: true } });
  const selfHtml = on.client.context.machinesSelfCardHtml();
  // The two-mode Access choice replaced the self-card toggle with the two-mode Access choice; the toggle's
  // wrapper (`.mpc-outbound`, data-el="A15") is no longer rendered on the self card...
  assert.strictEqual(selfHtml.indexOf('mpc-outbound'), -1, 'the self card no longer carries the outbound-only toggle');
  assert.strictEqual(selfHtml.indexOf('data-el="A15"'), -1);

  // ...and a member card never did.
  const memberHtml = on.client.context.machineCardHtml(member('box-2'), []);
  assert.strictEqual(memberHtml.indexOf('outboundOnly'), -1, 'a member card has no outbound-only toggle');
  assert.strictEqual(memberHtml.indexOf('Outbound-only'), -1);
});

test('the toggle posts the flipped value to /api/machine-self, with no machine= query', async () => {
  const off = await panel({ self: { outboundOnly: false } });
  assert.strictEqual(await off.client.context.machinesPageToggle('', 'outboundOnly'), true);
  const posts = off.client.callsTo('/api/machine-self').filter((call) => call.method === 'POST');
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(String(posts[0].url).split('?')[0], '/api/machine-self');
  assert.strictEqual(String(posts[0].url).indexOf('machine='), -1, 'the self row is not addressed by instanceId');
  assert.deepStrictEqual(JSON.parse(posts[0].body), { outboundOnly: 1 }, 'off -> on is 1');

  const on = await panel({ self: { outboundOnly: true } });
  assert.strictEqual(await on.client.context.machinesPageToggle('', 'outboundOnly'), true);
  const postsOn = on.client.callsTo('/api/machine-self').filter((call) => call.method === 'POST');
  assert.strictEqual(postsOn.length, 1);
  assert.deepStrictEqual(JSON.parse(postsOn[0].body), { outboundOnly: 0 }, 'on -> off is 0');
});

test('the toggle still refuses an unknown field', async () => {
  const { client } = await panel({ self: { outboundOnly: false } });
  assert.strictEqual(await client.context.machinesPageToggle('', 'transport'), false);
  assert.strictEqual(client.callsTo('/api/machine-self').filter((call) => call.method === 'POST').length, 0);
});

// ── (h): the SESSION scope — an explicitly approved, LIVE reach link is never suppressed by a
// DATA role ───────────────────────────────────────────────────────────────────────────────────────
//
// The regression these pin: lib/hosted-sync-worker.js `_sweepMachines` handed the POPULATION-only
// selector to EVERY ambient engine, so an unconfigured population (`[]`) stopped BOTH session-plane
// legs — the registry's reach probe and the catalog refresh — from ever touching a machine the owner
// had explicitly linked. The session-scope reach and reverse-reach integration tests failed on
// exactly that.
//
// These tests drive the REAL worker and the REAL lib/machine-registry.js reach path over injected
// fakes — a fake population runtime, a fake link store patched onto lib/reach-links.js, and a
// recording fetch. No server, no socket, no real link: every patched module method is restored in
// `finally` (the client-side tests above must keep the module they started with).
const { waitFor } = require('../../../tools/wait-for');
const { startHostedSyncWorker, resolveSessionScope } = require('../lib/hosted-sync-worker');
const reachLinksModule = require('../lib/reach-links');
const memorySyncModule = require('../lib/memory-sync');
const fleetHubModule = require('../lib/fleet-hub');

const REACH_EGRESS = 'http://127.0.0.1:3921';

/** The selector shape, read LIVE so a test's own admission is what the sweep sees. */
function fakePopulation({ admitted = [], bulk = null } = {}) {
  const admittedNow = () => admitted.slice();
  const bulkNow = () => (bulk === null ? admitted.slice() : bulk.slice());
  return {
    admittedPeerIds: admittedNow,
    isAdmittedPeer: (id) => admittedNow().includes(String(id)),
    bulkReplicaPeerIds: bulkNow,
    isBulkReplicaPeer: (id) => bulkNow().includes(String(id)),
  };
}

/** A fake lib/reach-links.js store: `list()` is the public projection, `live()` is the dial's map. */
function fakeReachStore(links = []) {
  return {
    list: () => links.map((link) => ({ ...link })),
    live: (instanceId) => {
      const wanted = String(instanceId || '');
      const found = links.find((link) => link.grantorInstanceId === wanted && link.live === true);
      return found ? { egressUrl: found.egressUrl, grantToken: 'reach-grant-token', linkId: found.linkId } : null;
    },
  };
}

/** One reach link, in the shape lib/reach-links.js `list()` publishes. */
function reachLink(grantorInstanceId, extra = {}) {
  return {
    linkId: `link-${grantorInstanceId}`,
    grantorInstanceId,
    grantorName: grantorInstanceId,
    egressUrl: REACH_EGRESS,
    createdAt: NOW,
    lastAttachedAt: NOW,
    live: true,
    ...extra,
  };
}

/** One registry row. A reach machine's address comes from its LINK, never from the row. */
function reachRow(instanceId, extra = {}) {
  return {
    instanceId,
    displayName: instanceId,
    url: `http://${instanceId}.example`,
    memdaUrl: '',
    enabled: 1,
    health: 'reachable',
    healthDetail: '',
    lastSeenAt: NOW,
    ...extra,
  };
}

/** A patched module method, restored by the caller's `cleanup()`. */
function patch(target, name, replacement) {
  const original = target[name];
  target[name] = replacement;
  return () => { target[name] = original; };
}

/**
 * ONE real sweep of the real hosted sync worker over injected fakes, resolved when the sweep lands.
 *
 * The brain round is ALWAYS spied: it is the one leg that would otherwise dial this host's own
 * loopback Memda, and its deps are exactly what proves the bulk (data) scope was not widened. The
 * fleet reconciler is spied only when `capture.fleet` asks, because the worker invokes it only when
 * the server injected a real per-target credential (`peerHeadersFor`).
 */
async function runOneSweep({ machineRows = [], population, reaches = [], store = null, capture = {}, peerHeadersFor = null } = {}) {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    requests.push({ method: String((options && options.method) || 'GET'), url: target });
    const reply = (body) => ({ ok: true, status: 200, headers: {}, json: async () => body });
    if (target.endsWith('/api/reach/hello')) {
      const link = reaches.find((entry) => entry.egressUrl && target.startsWith(entry.egressUrl));
      return reply({ ok: true, instanceId: link ? link.grantorInstanceId : '', displayName: 'reach member' });
    }
    if (target.endsWith('/api/sync/manifest')) {
      // A reach row's own url is '' (the link owns its address), so the match must be a real prefix.
      const row = machineRows.find((machine) => machine.url && target.startsWith(String(machine.url)));
      return reply({ ok: true, manifest: { instanceId: row ? row.instanceId : 'unpinned-box' } });
    }
    return reply({ ok: true });
  };
  const db = {
    getCurrentHostedInstanceId: () => 'hub-local',
    listMachineRows: () => machineRows.map((row) => ({ ...row })),
    upsertMachineRow: () => 1,
    recordMachineProbe: () => 1,
  };
  const restores = [
    patch(reachLinksModule, 'getLinkStore', () => (store || fakeReachStore(reaches))),
    patch(memorySyncModule, 'runBrainMemberRound', async (deps) => {
      if (capture.brain) capture.brain.push(deps);
      return { ok: true, members: [], pruned: 0 };
    }),
  ];
  if (capture.fleet) {
    restores.push(patch(fleetHubModule, 'reconcileFleetOnce', (deps) => {
      capture.fleet.push(deps);
      return Promise.resolve({ ok: true, send: null });
    }));
  }
  const started = startHostedSyncWorker({
    env: { CTM_INSTANCE_ID: 'hub-local' },
    db,
    fetch: fetchImpl,
    population,
    ...(peerHeadersFor ? { peerHeadersFor } : {}),
    intervalMs: 60 * 60 * 1000,
  });
  const cleanup = () => {
    started.stop();
    for (const restore of restores) restore();
  };
  try {
    await waitFor(() => started.status().machines !== null, { label: 'one machine sweep' });
  } catch (error) {
    cleanup();
    throw error;
  }
  return { started, requests, cleanup };
}

test('100 unadmitted rows and no grant select ZERO targets — `[]` is still never "all"', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => reachRow(`roster-box-${index}`));
  const { started, requests, cleanup } = await runOneSweep({
    machineRows: rows,
    population: fakePopulation({ admitted: [] }),
  });
  try {
    assert.deepEqual(requests, [], 'no admitted peer and no live link ⇒ zero dials');
    assert.strictEqual(started.status().machines.probed, 0);
    assert.deepEqual(started.status().machines.results, []);
  } finally {
    cleanup();
  }
});

test('ONE live owner-approved reach link adds exactly that session target, with no population at all', async () => {
  const reaches = [reachLink('reach-member')];
  const { started, requests, cleanup } = await runOneSweep({
    machineRows: [reachRow('reach-member', { url: '' }), reachRow('roster-box-1'), reachRow('roster-box-2')],
    population: fakePopulation({ admitted: [] }), // the DATA role admits nobody
    reaches,
  });
  try {
    assert.deepEqual(requests, [{ method: 'GET', url: `${REACH_EGRESS}/api/reach/hello` }],
      'the reach probe is the only dial: the session plane does not depend on the population');
    assert.strictEqual(started.status().machines.probed, 1);
    assert.deepEqual(started.status().machines.results.map((row) => row.instanceId), ['reach-member']);
  } finally {
    cleanup();
  }
});

test('a stored but DISCONNECTED link is not consent — it adds no target', async () => {
  const { started, requests, cleanup } = await runOneSweep({
    machineRows: [reachRow('stored-only', { url: '' })],
    population: fakePopulation({ admitted: [] }),
    // The record is there; the session is NOT connected (`live: false`), which is the only thing
    // that ever makes a row dialable.
    reaches: [reachLink('stored-only', { live: false })],
  });
  try {
    assert.deepEqual(requests, [], 'a stored, disconnected grant is never dialled');
    assert.strictEqual(started.status().machines.probed, 0);
  } finally {
    cleanup();
  }
});

test('a revocation between scope resolution and dispatch stops the dial (the recheck is live)', async () => {
  // `list()` still reports the link live (a snapshot-only implementation would dial it), while
  // `live()` — the map the dispatch re-check reads — has already revoked it.
  let liveCalls = 0;
  const store = {
    list: () => [reachLink('reach-member')],
    live: () => {
      liveCalls += 1;
      return liveCalls < 2 ? { egressUrl: REACH_EGRESS, grantToken: 'reach-grant-token', linkId: 'link-reach-member' } : null;
    },
  };
  const { started, requests, cleanup } = await runOneSweep({
    machineRows: [reachRow('reach-member', { url: '' })],
    population: fakePopulation({ admitted: [] }),
    reaches: [reachLink('reach-member')],
    store,
  });
  try {
    assert.deepEqual(requests, [], 'the revoked link is not dialled');
    assert.strictEqual(started.status().machines.probed, 0);
    assert.ok(liveCalls >= 2, `the liveness predicate is re-read after the scope resolved (calls=${liveCalls})`);
  } finally {
    cleanup();
  }
});

test('the fleet and bulk legs keep the POPULATION scope — a reach link never widens a data role', async () => {
  const capture = { brain: [], fleet: [] };
  const { requests, cleanup } = await runOneSweep({
    machineRows: [reachRow('reach-member', { url: '' }), reachRow('data-box-1')],
    population: fakePopulation({ admitted: ['data-box-1'], bulk: ['data-box-1'] }),
    reaches: [reachLink('reach-member')],
    capture,
    peerHeadersFor: () => ({}),
  });
  try {
    // The session leg is the union: the linked machine IS dialled ...
    assert.ok(requests.some((request) => request.url === `${REACH_EGRESS}/api/reach/hello`),
      'the reach probe rides the sweep');
    // ... while the two DATA legs see the population and nothing else.
    assert.strictEqual(capture.fleet.length, 1, 'the fleet reconciler rode this sweep');
    assert.deepEqual(capture.fleet[0].ambientTargetIds(), ['data-box-1'], 'fleet scope = admitted data peers');
    assert.strictEqual(capture.fleet[0].isAdmittedTarget('reach-member'), false);
    assert.strictEqual(capture.fleet[0].isAdmittedTarget('data-box-1'), true);
    assert.strictEqual(capture.brain.length, 1, 'the bulk feed round rode this sweep');
    assert.deepEqual(capture.brain[0].bulkTargetIds(), ['data-box-1'], 'bulk scope = the standby set');
    assert.strictEqual(capture.brain[0].isBulkTarget('reach-member'), false);
  } finally {
    cleanup();
  }
});

test('the scope resolver is a deduped union that fails closed on a throwing store or runtime', async () => {
  const original = reachLinksModule.getLinkStore;
  try {
    // Dedupe: a machine that is BOTH admitted and reach-linked appears exactly once.
    reachLinksModule.getLinkStore = () => fakeReachStore([reachLink('box-a')]);
    const scope = resolveSessionScope(fakePopulation({ admitted: ['box-a', 'box-b'] }));
    assert.deepEqual(scope.targetIds(), ['box-a', 'box-b']);
    assert.strictEqual(scope.isTarget('box-a'), true);
    assert.strictEqual(scope.isTarget('box-zz'), false);

    // A throwing store reads as "no links at all" — never as "all", and never as a throw.
    reachLinksModule.getLinkStore = () => ({
      list() { throw new Error('store_unavailable'); },
      live() { throw new Error('store_unavailable'); },
    });
    const noStore = resolveSessionScope(fakePopulation({ admitted: ['box-b'] }));
    assert.deepEqual(noStore.targetIds(), ['box-b'], 'the population half still answers');
    assert.strictEqual(noStore.isTarget('box-a'), false);

    // A throwing runtime contributes nothing either: the live reach half survives it.
    reachLinksModule.getLinkStore = () => fakeReachStore([reachLink('box-c')]);
    const noPopulation = resolveSessionScope({
      admittedPeerIds() { throw new Error('runtime_unavailable'); },
      isAdmittedPeer() { throw new Error('runtime_unavailable'); },
    });
    assert.deepEqual(noPopulation.targetIds(), ['box-c']);
    assert.strictEqual(noPopulation.isTarget('box-d'), false);
  } finally {
    reachLinksModule.getLinkStore = original;
  }
});

// ── (i) The POOL UPLINK: the coordinator side, and the dial decision ───────────────────────
//
// An away member dials OUT to its coordinator (lib/pool-uplink.js decides when); the coordinator's
// links.json holds that link with `kind: 'pool'`, maps the member's row to transport `'uplink'`, and
// speaks the FULL machine plane over it (the refusals are lifted for a pool link and for nothing
// else). Everything here is fake-time and socket-free: the dialer is injected.
const os = require('node:os');
const { createLinkStore, linkKind } = reachLinksModule;
const machineRegistryReach = require('../lib/machine-registry-reach');
const remoteMachineLink = require('../lib/remote-machine-link');
const poolUplinkModule = require('../lib/pool-uplink');

/** The registry's reach access over an injected link store (the module's own factory contract). */
function reachAccessWith(store) {
  const restore = patch(reachLinksModule, 'getLinkStore', () => store);
  const access = machineRegistryReach({
    dialUrls: (machine) => [...(machine.urls || []), machine.url].filter(Boolean),
    getJsonBox: async () => ({ ok: true, body: { instanceId: 'x', displayName: 'x' } }),
  });
  return { access, restore };
}

test('a links.json row carries its kind — absent means grant, a pool token means pool', () => {
  assert.equal(linkKind(undefined, ''), 'grant', 'an absent kind on a stored row is the grant link');
  assert.equal(linkKind('', ''), 'grant');
  assert.equal(linkKind('grant', 'ctmpool1_a.b'), 'grant', 'an explicit kind wins over the credential');
  assert.equal(linkKind('pool', ''), 'pool');
  assert.equal(linkKind(undefined, 'ctmpool1_abcdefghijkl.secret'), 'pool',
    'the handover stores the credential it was handed, so the row knows what it is');
  assert.equal(linkKind(undefined, 'ctmattach1_abcdefghijkl.secret'), 'grant');
});

test('the coordinator maps a live pool link to transport `uplink`, a grant link to `reach`', () => {
  const poolStore = {
    live: () => ({ egressUrl: REACH_EGRESS, grantToken: 'ctmpool1_a.b', linkId: 'l-pool', kind: 'pool' }),
  };
  const grantStore = {
    live: () => ({ egressUrl: REACH_EGRESS, grantToken: 'ctmreach1_a.b', linkId: 'l-grant', kind: 'grant' }),
  };

  const pool = reachAccessWith(poolStore);
  try {
    assert.deepEqual(pool.access.viewFields('member-c', { url: 'http://member-c.example' }),
      { url: REACH_EGRESS, urls: [REACH_EGRESS], transport: 'uplink' });
    // The uplink is NOT a reach row: it is probed, synced and pushed to like a LAN member.
    assert.equal(pool.access.isReachRow({ transport: 'uplink' }), false);
  } finally {
    pool.restore();
  }

  const grant = reachAccessWith(grantStore);
  try {
    assert.deepEqual(grant.access.viewFields('member-c', { url: 'http://member-c.example' }),
      { url: REACH_EGRESS, urls: [REACH_EGRESS], transport: 'reach' });
    assert.equal(grant.access.isReachRow({ transport: 'reach' }), true);
  } finally {
    grant.restore();
  }
});

test('hub-bridge-hello is withheld on a GRANT link and sent over a POOL uplink', () => {
  const cases = [
    { kind: 'grant', expected: true, label: 'a grant link is a session-plane-only reach leg' },
    { kind: 'pool', expected: false, label: 'a pool uplink carries the full machine plane' },
    // An ABSENT kind is a grant link (lib/reach-links.js `_normalizeRecord`) — the earlier shape.
    { kind: undefined, expected: true, label: 'an absent kind keeps the suppression' },
    { kind: null, expected: true, label: 'a null kind keeps the suppression' },
  ];
  for (const { kind, expected, label } of cases) {
    const store = { live: () => ({ egressUrl: REACH_EGRESS, grantToken: 't', linkId: 'l', ...(kind ? { kind } : {}) }) };
    const restore = patch(reachLinksModule, 'getLinkStore', () => store);
    try {
      assert.equal(remoteMachineLink.isReachLink({ machineInstanceId: 'member-c' }), expected, label);
    } finally {
      restore();
    }
  }
  // No link at all (every non-reach install, every unit test) is never a reach leg.
  const restore = patch(reachLinksModule, 'getLinkStore', () => ({ live: () => null }));
  try {
    assert.equal(remoteMachineLink.isReachLink({ machineInstanceId: 'member-c' }), false);
    assert.equal(remoteMachineLink.isReachLink(null), false);
  } finally {
    restore();
  }
});

test('a real link store round-trips the kind through create/load/list/live', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-links-'));
  try {
    const store = createLinkStore({ dataDir: dir });
    await store.load();
    const created = store.create({ grantorInstanceId: 'member-c', grantorName: 'C', grantToken: 'ctmpool1_a.b' });
    assert.equal(store.get(created.linkId).kind, 'pool', 'inferred from the credential it was handed');
    assert.equal(store.list().find((row) => row.linkId === created.linkId).kind, 'pool');
    store.create({ grantorInstanceId: 'member-d', grantorName: 'D', grantToken: 'ctmreach1_a.b' });
    assert.equal(store.list().find((row) => row.grantorInstanceId === 'member-d').kind, 'grant');
    await store.flush();

    // …and a reload from disk answers the same kinds (the row is persisted, not just remembered).
    const reloaded = createLinkStore({ dataDir: dir });
    await reloaded.load();
    assert.equal(reloaded.list().find((row) => row.grantorInstanceId === 'member-c').kind, 'pool');
    assert.equal(reloaded.list().find((row) => row.grantorInstanceId === 'member-d').kind, 'grant');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the dial decision (lib/pool-uplink.js) — fake clock, no socket ────────────────────────────────

/**
 * The uplink's deps as a unit test drives them: counters in, start/stop calls out.
 *
 * `lanReachable` defaults to TRUE — the ordinary machine whose LAN url to the coordinator works, so
 * the 2-tick probe rule is the only thing that can move it; the dedicated test below turns it off.
 */
function uplinkRig({ enabled = true, coordinatorId = 'coord', selfId = 'me', urls = ['http://lan.coord:6600', 'http://pub.coord'], probe = { reachable: false, lan: false }, lanReachable = true, now = null } = {}) {
  const calls = { start: [], stop: 0 };
  let observation = probe;
  let lan = lanReachable;
  const uplink = poolUplinkModule.createPoolUplink({
    enabled,
    assignment: () => ({ coordinatorId, selfId, urls }),
    probeReader: () => observation,
    lanReader: () => lan,
    // The flap hold is a `now()` window, so a rig that drives it must inject the clock.
    now: typeof now === 'function' ? now : null,
    dialer: { start: (args) => calls.start.push({ ...args }), stop: () => { calls.stop += 1; } },
  });
  return { uplink, calls, see: (next) => { observation = next; }, lanOk: (value) => { lan = value; } };
}

test('no assignment, no dial — and self-as-coordinator is not a coordinator', () => {
  const none = poolUplinkModule.createPoolUplink({ assignment: () => null, probeReader: () => ({ reachable: false }) });
  assert.equal(none.tick(), 'no_coordinator');
  const self = poolUplinkModule.createPoolUplink({
    assignment: () => ({ coordinatorId: 'me', selfId: 'me', urls: ['http://lan'] }),
    probeReader: () => ({ reachable: false }),
  });
  assert.equal(self.tick(), 'no_coordinator');
  assert.equal(self.status().dialer, null, 'nothing was started');
});

test('an UNKNOWN probe never counts as unreachable — a LAN member with no reading yet never dials', () => {
  for (const unknown of [null, {}, { reachable: 'yes' }]) {
    const rig = uplinkRig({ probe: unknown });
    for (let i = 0; i < 6; i += 1) assert.equal(rig.uplink.tick(), 'waiting');
    assert.deepEqual(rig.calls.start, [], `no dial for probe ${JSON.stringify(unknown)}`);
  }
});

test('CTM_POOL_UPLINK=0 starts no uplink (and stops one that is up)', () => {
  const retired = process.env.CTM_POOL_UPLINK;
  try {
    const off = uplinkRig({ enabled: false, probe: { reachable: false, lan: false } });
    for (let i = 0; i < 5; i += 1) assert.equal(off.uplink.tick(), 'disabled');
    assert.deepEqual(off.calls.start, [], 'no dial, ever');

    // …and through the REAL flag reader: `CTM_POOL_UPLINK=0` is what the server boot reads.
    process.env.CTM_POOL_UPLINK = '0';
    assert.equal(poolUplinkModule.isEnabled(), false);
    const calls = { start: 0, stop: 0 };
    const real = poolUplinkModule.createPoolUplink({
      assignment: () => ({ coordinatorId: 'coord', selfId: 'me', urls: ['http://lan.coord'] }),
      probeReader: () => ({ reachable: false, lan: false }),
      dialer: { start: () => { calls.start += 1; }, stop: () => { calls.stop += 1; } },
    });
    assert.equal(real.tick(), 'disabled');
    assert.equal(calls.start, 0, 'CTM_POOL_UPLINK=0 starts no uplink');

    // Unset (the default) is ON in source — never via plist/.env.
    delete process.env.CTM_POOL_UPLINK;
    assert.equal(poolUplinkModule.isEnabled(), true);
    assert.equal(real.tick(), 'waiting', 'the first unreachable tick, now that the flag is on');
    assert.equal(calls.start, 0, '…and still nothing dialled on one tick');
    assert.equal(real.tick(), 'dialing');
    assert.equal(calls.start, 1);
    // The flag is read per tick, so turning it off stops a live uplink on the next tick.
    process.env.CTM_POOL_UPLINK = '0';
    assert.equal(real.tick(), 'disabled');
    assert.equal(calls.stop, 1);
    assert.equal(real.isDialing(), false);
  } finally {
    if (retired === undefined) delete process.env.CTM_POOL_UPLINK;
    else process.env.CTM_POOL_UPLINK = retired;
  }
});

test('the start rule needs 2 consecutive unreachable ticks, and dials LAN-first', () => {
  const rig = uplinkRig();
  assert.equal(rig.uplink.tick(), 'waiting', 'the first unreachable tick is not enough');
  assert.deepEqual(rig.calls.start, []);
  assert.equal(rig.uplink.tick(), 'dialing', 'the second one is');
  assert.equal(rig.calls.start.length, 1);
  assert.deepEqual(rig.calls.start[0].urls, ['http://lan.coord:6600', 'http://pub.coord'],
    'the coordinator’s selfUrls() order: LAN first, then the public origin');
  assert.equal(rig.calls.start[0].coordinatorId, 'coord');
  // A third tick while dialling is idempotent — a live uplink is never re-dialled.
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.calls.start.length, 1);
  assert.equal(rig.calls.stop, 0);
});

test('a reachable probe over the LAN stops the uplink within 2 ticks', () => {
  const rig = uplinkRig();
  rig.uplink.tick();
  rig.uplink.tick();
  assert.equal(rig.calls.start.length, 1, 'fixture: the uplink is up');

  rig.see({ reachable: true, lan: true });
  assert.equal(rig.uplink.tick(), 'dialing', 'one LAN tick is not yet the rule');
  assert.equal(rig.calls.stop, 0);
  assert.equal(rig.uplink.tick(), 'lan', 'the second LAN tick stops it');
  assert.equal(rig.calls.stop, 1);
  assert.equal(rig.uplink.isDialing(), false);
});

test('the uplink is never sticky — LAN wins again on the next tick', () => {
  const rig = uplinkRig();
  rig.see({ reachable: false, lan: false });
  rig.uplink.tick();
  rig.uplink.tick();
  rig.see({ reachable: true, lan: true });
  rig.uplink.tick();
  rig.uplink.tick();
  assert.equal(rig.calls.stop, 1, 'it stopped when the LAN url answered');
  // The LAN url stops answering: the SAME rules re-dial (2 ticks), never a latched transport.
  rig.see({ reachable: false, lan: false });
  assert.equal(rig.uplink.tick(), 'waiting');
  assert.equal(rig.uplink.tick(), 'dialing');
  assert.equal(rig.calls.start.length, 2);
});

test('an unreachable coordinator LAN url is on its own enough to dial', () => {
  const rig = uplinkRig({ probe: { reachable: true, lan: false }, lanReachable: false });
  assert.equal(rig.uplink.tick(), 'dialing', 'this member cannot reach any coordinator LAN url');
  assert.equal(rig.calls.start.length, 1);
});

test('a reachable-but-not-LAN probe neither dials nor stops (nothing to conclude)', () => {
  const rig = uplinkRig({ probe: { reachable: true, lan: false }, lanReachable: true });
  for (let i = 0; i < 4; i += 1) assert.equal(rig.uplink.tick(), 'waiting');
  assert.deepEqual(rig.calls.start, []);
  assert.equal(rig.calls.stop, 0);
});

test('start()/stop() own the 30 s tick, unref’d, idempotent', () => {
  const timers = [];
  const cleared = [];
  const uplink = poolUplinkModule.createPoolUplink({
    assignment: () => null,
    setInterval: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; },
    clearInterval: (t) => cleared.push(t),
  });
  assert.equal(uplink.start(), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, poolUplinkModule.TICK_MS);
  assert.equal(uplink.start(), false, 'a second start is a no-op');
  assert.equal(timers.length, 1);
  assert.equal(uplink.isRunning(), true);
  assert.equal(uplink.stop(), true);
  assert.equal(cleared.length, 1);
  assert.equal(uplink.isRunning(), false);
});

// ── The stop rule, its hysteresis, and the wiring ──

test('a live uplink stops 2 ticks after THIS member reaches a coordinator LAN url', () => {
  // Away: the member cannot reach any coordinator LAN url, so the no-LAN start rule dials on one tick.
  const rig = uplinkRig({ lanReachable: false });
  assert.equal(rig.uplink.tick(), 'dialing', 'fixture: the uplink is up');
  rig.lanOk(true);
  assert.equal(rig.uplink.tick(), 'dialing', 'one LAN tick is not yet the rule');
  assert.equal(rig.calls.stop, 0);
  assert.equal(rig.uplink.tick(), 'lan', 'the second LAN tick stops it');
  assert.equal(rig.calls.stop, 1);
  assert.equal(rig.uplink.isDialing(), false);

  // 1 tick true then false: the count is per-tick state, not a latch.
  const other = uplinkRig({ lanReachable: false });
  other.uplink.tick();
  other.lanOk(true);
  assert.equal(other.uplink.tick(), 'dialing');
  other.lanOk(false);
  assert.equal(other.uplink.tick(), 'dialing', 'a tick where the LAN url does not answer resets the count');
  assert.equal(other.calls.stop, 0);
});

test('a repeated LAN stop holds the LAN rule off, doubling 10 → 60 min', () => {
  let clock = 1_000_000;
  const rig = uplinkRig({ lanReachable: false, now: () => clock });
  const step = (n = 1) => {
    for (let i = 0; i < n; i += 1) { clock += poolUplinkModule.TICK_MS; rig.uplink.tick(); }
    return rig.uplink.status();
  };
  const until = (state, limit = 400) => {
    for (let i = 0; i < limit && rig.uplink.status().state !== state; i += 1) step();
    return rig.uplink.status().state === state;
  };

  rig.uplink.tick(); // the no-LAN start rule: the uplink is up
  rig.lanOk(true);
  assert.ok(until('lan'), 'the LAN stop rule fires while dialling');
  assert.equal(rig.uplink.status().lanStopHoldUntil, 0, 'a first LAN stop sets no hold on its own');

  const holds = [];
  for (let run = 0; run < 5; run += 1) {
    // The coordinator cannot reach this member (NAT-asymmetric): the unreachable rule re-dials.
    assert.ok(until('dialing'), `run ${run}: the unreachable rule re-dials`);
    const held = rig.uplink.status();
    holds.push(held.lanStopHoldMs);
    assert.ok(held.lanStopHoldUntil > clock, `run ${run}: the LAN stop rule is held off`);
    // …so the next lanReader-true run does NOT stop the uplink: it stays up instead of flapping.
    const before = rig.calls.stop;
    step(2);
    assert.equal(rig.uplink.status().state, 'dialing', `run ${run}: held off, never flapping`);
    assert.equal(rig.calls.stop, before, `run ${run}: the LAN stop rule did not fire inside the hold`);
    assert.ok(clock < held.lanStopHoldUntil, `run ${run}: still inside the hold window`);
    // Once the hold passes the rule returns — and the restart inside 10 min doubles it again.
    assert.ok(until('lan'), `run ${run}: the LAN stop rule returns when the hold passes`);
    assert.ok(until('dialing'), `run ${run}: the unreachable rule re-dials inside the window`);
    assert.ok(rig.uplink.status().lanStopRepeats >= run + 2, `run ${run}: each repeat is counted`);
  }
  assert.deepEqual(holds, [
    poolUplinkModule.LAN_STOP_HOLD_MS,
    2 * poolUplinkModule.LAN_STOP_HOLD_MS,
    4 * poolUplinkModule.LAN_STOP_HOLD_MS,
    poolUplinkModule.LAN_STOP_HOLD_MAX_MS,
    poolUplinkModule.LAN_STOP_HOLD_MAX_MS,
  ], 'the hold doubles per repeat: 10 → 20 → 40 → capped at 60 min');

  // A `'lan'` stop NOT followed by a restart inside 10 min ends the episode: the hold returns to base.
  rig.see({ reachable: true, lan: false }); // the coordinator reaches this member, but not over its LAN
  rig.lanOk(true);
  assert.ok(until('lan'), 'the LAN stop rule returns once the hold passes');
  const stoppedAt = clock;
  clock += poolUplinkModule.LAN_STOP_HOLD_MS + 1; // 10 min pass with no restart
  rig.see({ reachable: false, lan: false }); // …then the unreachable rule re-dials, LATE
  step(2);
  const late = rig.uplink.status();
  assert.equal(late.state, 'dialing', 'the late restart still dials');
  assert.equal(late.lanStopRepeats, 0, 'an episode with no restart inside the window resets to base');
  assert.equal(late.lanStopHoldUntil, 0, 'and sets no hold');
  assert.ok(clock > stoppedAt, 'fixture: the clock really moved');
});

test('the authored 13.js wiring reads the assignment, this box’s hub map and the LAN row', async () => {
  // The wiring lives in lib/pool-uplink-boot.js now (13.js is at the 1500-line cap): the SHIPPED module
  // runs, with its three real dependencies stubbed in require.cache for the duration of the call — the
  // hubLinkKinds test below needs the real lib/hub-bridge-box.js back, hence the restore in `finally`.
  const boxPath = require.resolve('../lib/hub-bridge-box');
  const meshPath = require.resolve('../lib/hub-bridge-mesh');
  const uplinkPath = require.resolve('../lib/pool-uplink');

  let clock = 5_000_000;
  const row = {
    instanceId: 'coord', health: 'reachable', lastProbePath: { kind: 'local_network' },
    urls: ['http://lan.coord:6600', 'https://pub.coord'],
  };
  let machines = [row];
  let population = { configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } };
  let kinds = { direct: false, uplink: false };
  let hubBridgeEnabled = true;
  const errors = [];
  let started = null;
  const uplinkStub = { start: (deps) => { started = deps; return true; }, stop: () => {}, createPoolDialer: (deps) => deps };
  const S = {
    populationConfiguration: { currentPopulationConfiguration: () => population, activePoolId: () => 'pool-1' },
    populationSelfInstanceId: () => 'me',
    machineRegistry: { listMachines: () => ({ machines }) },
    _listenerServers: [{ server: { listening: false } }, { server: { listening: true } }],
    _ctmStartTime: 4_000_000,
  };
  const saved = { box: require.cache[boxPath], mesh: require.cache[meshPath], uplink: require.cache[uplinkPath] };
  const consoleError = console.error;
  let returned = null;
  require.cache[boxPath] = { id: boxPath, filename: boxPath, loaded: true, exports: { isEnabled: () => hubBridgeEnabled, hubLinkKinds: () => kinds } };
  require.cache[meshPath] = { id: meshPath, filename: meshPath, loaded: true, exports: { MESH_INTERVAL_MS: 30_000 } };
  require.cache[uplinkPath] = { id: uplinkPath, filename: uplinkPath, loaded: true, exports: uplinkStub };
  console.error = (...args) => errors.push(args.join(' '));
  try {
    returned = require('../lib/pool-uplink-boot').startPoolUplinkAtBoot(S, {
      refreshSession: { _buildInstanceManifest: () => ({ executionHost: { displayName: 'Me Box' } }) },
      reachApi: { _defaultSelfIdentity: () => ({ instanceId: 'me', displayName: 'Fallback' }) },
      now: () => clock,
    });
  } finally {
    console.error = consoleError;
    for (const [id, previous] of [[boxPath, saved.box], [meshPath, saved.mesh], [uplinkPath, saved.uplink]]) {
      if (previous) require.cache[id] = previous;
      else delete require.cache[id];
    }
  }
  await flush();
  // 13.js itself calls this module — the one call, with the two long-lived identifiers in its scope.
  assert.match(fs.readFileSync(path.join(ROOT, 'server', 'init', '13.js'), 'utf8'),
    /require\('\.\.\/\.\.\/lib\/pool-uplink-boot'\)\.startPoolUplinkAtBoot\(S,/,
    '13.js starts the uplink through lib/pool-uplink-boot.js');

  assert.deepEqual(errors, [], 'the wiring starts without a fault');
  assert.equal(returned, uplinkStub, 'the starter returns the MODULE');
  assert.equal(S.poolUplink, uplinkStub, 'and the MODULE is kept on S, so shutdown can stop it');
  assert.ok(started && typeof started.assignment === 'function', 'start() got the readers');

  // probeReader: an UNKNOWN verdict for one boot grace (2 × MESH_INTERVAL_MS), then the hub map.
  assert.equal(started.probeReader(), null, 'no verdict during the boot grace');
  clock += 2 * 30_000;
  kinds = { direct: true, uplink: false };
  assert.deepEqual(started.probeReader(), { reachable: true, lan: false }, 'a direct control link: reached');
  kinds = { direct: false, uplink: true };
  assert.deepEqual(started.probeReader(), { reachable: true, lan: false }, 'only the uplink: hold, not stop');
  kinds = { direct: false, uplink: false };
  assert.deepEqual(started.probeReader(), { reachable: false, lan: false }, 'no link at all: unreachable');
  hubBridgeEnabled = false;
  assert.equal(started.probeReader(), null, 'hub-bridge off is UNKNOWN, never unreachable');
  hubBridgeEnabled = true;

  // lanReader: the coordinator's OWN row, reachable over a local_network path — nothing else.
  assert.equal(started.lanReader(), true);
  row.lastProbePath = { kind: 'configured_forward' };
  assert.equal(started.lanReader(), false, 'a `<name>.localhost` ssh forward is not a LAN url');
  row.lastProbePath = { kind: 'local_network' };
  row.health = 'unreachable';
  assert.equal(started.lanReader(), false);
  row.health = 'reachable';
  machines = [];
  assert.equal(started.lanReader(), false, 'no row is false, never a throw');
  machines = [row];

  // assignment: the APPLIED assignment of the pool this box holds, urls in the roster's order.
  assert.deepEqual(started.assignment(),
    { coordinatorId: 'coord', selfId: 'me', urls: ['http://lan.coord:6600', 'https://pub.coord'] });
  population = { configured: true, assignment: { poolId: 'other-pool', coordinatorIds: ['coord'] } };
  assert.equal(started.assignment(), null, 'another pool’s assignment is not this box’s');
  population = { configured: false, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } };
  assert.equal(started.assignment(), null, 'an unconfigured pool is no assignment');
  population = { configured: true, assignment: { poolId: 'pool-1', coordinatorIds: ['coord'] } };
  row.urls = [];
  row.url = 'http://only.coord';
  assert.deepEqual(started.assignment().urls, ['http://only.coord'], 'a single url is the whole list');
  row.urls = ['http://lan.coord:6600', 'https://pub.coord'];
  delete row.url;

  // …and the dialer's own inputs: the canonical display name, the row-pinned fetch (a member's LAN
  // https row is self-signed, so plain global.fetch never dials it),
  // the FIRST listener.
  assert.equal(started.dialer.selfName(), 'Me Box');
  assert.equal(typeof started.dialer.fetchImpl, 'function');
  assert.notEqual(started.dialer.fetchImpl, global.fetch, 'the pool dialer never dials a member row with plain global.fetch');
  assert.match(String(started.dialer.fetchImpl), /peer-row-fetch/, 'the pool dialer dials through lib/peer-row-fetch');
  assert.equal(started.dialer.httpServer, S._listenerServers[0].server, 'the FIRST listener, listening or not (emit(\'connection\') needs no listening state)');
});

test('hubLinkKinds reads the pool-uplink mark off this box’s open hub map', async () => {
  const box = require('../lib/hub-bridge-box');
  // The fsp seam keeps the link-events appends off the disk entirely (the module writes on a
  // first-time hub hello) — nothing here touches CTM_DATA_DIR or the real home directory.
  const fsp = {
    mkdir: async () => {},
    stat: async () => { throw new Error('no events file'); },
    appendFile: async () => {},
    rename: async () => {},
  };
  const openHub = (auth) => ({ readyState: 1, auth });
  try {
    box._resetForTests();
    box.configure({ dataDir: os.tmpdir(), fsp });
    box.noteHello(openHub({ source: 'pool-uplink' }), { hubInstanceId: 'coord', hubDisplayName: 'C' });
    assert.deepEqual(box.hubLinkKinds('coord'), { direct: false, uplink: true }, 'this box dialled it: uplink');
    box.noteHello(openHub({}), { hubInstanceId: 'coord', hubDisplayName: 'C' });
    assert.deepEqual(box.hubLinkKinds('coord'), { direct: true, uplink: true }, 'a second link dialled IN: direct');
    box.noteHello(openHub({}), { hubInstanceId: 'other', hubDisplayName: 'O' });
    assert.deepEqual(box.hubLinkKinds('other'), { direct: true, uplink: false });
    assert.deepEqual(box.hubLinkKinds('nobody'), { direct: false, uplink: false }, 'an unknown id is neither');
    assert.deepEqual(box.hubLinkKinds(''), { direct: false, uplink: false }, 'no id, no link kind');
    const closed = openHub({ source: 'pool-uplink' });
    closed.readyState = 3;
    box.noteHello(closed, { hubInstanceId: 'gone', hubDisplayName: 'G' });
    assert.deepEqual(box.hubLinkKinds('gone'), { direct: false, uplink: false }, 'a closed socket is nothing');
  } finally {
    box._resetForTests();
    box.configure({ dataDir: os.tmpdir(), fsp });
  }
});

/* ================================================================================================
 * (i) The machines row carries this
 *     process's coordinator verdict for that target — `coordinatorSync: {ok, code,
 *     consecutiveFailures, at}` — PRESENT only for a row the population runtime has tried.
 * ============================================================================================== */

test('the machines row carries coordinatorSync for a tried target and omits it otherwise', async () => {
  const machinesApi = require('../lib/api/machines');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-coord-sync-row-'));
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    machinesApi.configure({
      db: { listMachineRows: () => [] },
      registry: { listMachines: () => ({ machines: [reachRow('box-a'), reachRow('box-b')], hubNetworkSuspect: false }) },
      sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
      readJsonRequestBody: async () => ({}),
      ready: Promise.resolve(),
      dataDir: dir, hubHomeDir: dir, hubEnv: {}, now: () => NOW,
      populationRuntime: { snapshot: () => ({ lastAttempts: [{ targetId: 'box-a', ok: false, code: 'population_transport_failed', consecutiveFailures: 3, at: NOW }] }) },
    });
    const res = {};
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res);
    assert.deepEqual(res.body.machines[0].coordinatorSync, { ok: false, code: 'population_transport_failed', consecutiveFailures: 3, at: NOW });
    assert.equal('coordinatorSync' in res.body.machines[1], false, 'a row the runtime never tried carries no verdict');
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
