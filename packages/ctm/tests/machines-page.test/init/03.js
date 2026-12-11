'use strict';
// @test-inputs: ../../../public/m/app.js ../../../public/js/app/machines-page.js ../../../public/m/machines.js
const S = require('../state');
const modelsTab = require('../parts/01-models-tab');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');


S.pendingRow = (extra) => Object.assign({
  id: 'ask-1',
  machineId: 'box-1',
  machineName: 'Box box-1',
  callerSessionId: 'caller-session-fixture',
  tier: 'exec',
  op: 'exec',
  summary: 'npm test',
  at: S.NOW - 5000,
}, extra || {});
S.auditRow = (extra) => Object.assign({
  at: S.NOW - 30 * 1000,
  machineId: 'box-1',
  callerSessionId: 'cafe9999bb',
  op: 'read',
  tier: 'read',
  via: 'grant',
  argsDigest: 'digest',
  ok: true,
  code: '',
  ms: 12,
}, extra || {});
S.bodyOf = (call) => JSON.parse(String(call.body || '{}'));

// ── the nav demotion, and the chip as a control ───────────────────────────────────────────
test('Machines lives in More ▾, not the top row', () => {
  const start = S.INDEX_SOURCE.indexOf('id="nav-more-dropdown"');
  assert.ok(start > 0, 'the More ▾ dropdown still exists');
  const dropdown = S.INDEX_SOURCE.slice(start, S.INDEX_SOURCE.indexOf('</div>', start) + 6);

  // The top row keeps its five pills: no Machines pill survives outside the dropdown slice.
  const outside = S.INDEX_SOURCE.slice(0, start) + S.INDEX_SOURCE.slice(start + dropdown.length);
  assert.doesNotMatch(outside, /<button class="nav-pill" data-nav="machines"[^>]*>/, 'no top-level Machines pill survives outside More ▾');

  const machinesEntries = dropdown.match(/data-nav="machines"/g) || [];
  assert.strictEqual(machinesEntries.length, 1, 'exactly one Machines entry inside the dropdown');
  const tags = dropdown.match(/<button class="nav-pill"[^>]*>/g) || [];
  assert.ok(tags.length >= 1, 'the dropdown still renders pills');
  assert.match(tags[0], /data-nav="machines"/, 'and Machines is the FIRST dropdown item');
  assert.match(tags[0], /onclick="navTo\('machines'\);closeNavMore\(\)"/, 'it routes through navTo and closes More ▾ like its siblings');
  assert.match(tags[0], /role="menuitem"/, 'it carries the dropdown menuitem role');
  assert.match(tags[0], /title="Machines — how this Mac is used and by which sessions"/, 'its title is unchanged');
});

// The More ▾ button mirrors "a dropdown entry holds the page"
// without ever taking .active — five readers do `document.querySelector('.nav-pill.active')?.dataset?.nav`
// and the More button precedes the dropdown pills in the DOM, so `active` on it would hijack Alt+Tab.
test('More ▾ shows it holds the current page without taking .active', () => {
  const start = S.INDEX_SOURCE.indexOf('function syncNavPills(');
  const end = S.INDEX_SOURCE.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start, 'expected the syncNavPills source in index.html');
  const source = S.INDEX_SOURCE.slice(start, end + 3);

  const makePill = (nav, inMore) => {
    const classes = new Set();
    return {
      dataset: nav ? { nav } : {},
      inMore,
      classList: {
        toggle: (name, force) => { if (force) classes.add(name); else classes.delete(name); },
        contains: (name) => classes.has(name),
      },
    };
  };

  const moreButton = makePill(null, false);
  // Document order inside #topbar-nav: the five top pills, the More ▾ button, then the dropdown
  // pills (machines first), then setup.
  const domOrder = [
    ...['sessions', 'prompts', 'codereview', 'memda', 'models'].map((nav) => makePill(nav, false)),
    moreButton,
    ...['machines', 'insights', 'permissions', 'worktrees'].map((nav) => makePill(nav, true)),
    makePill('setup', false),
  ];
  const navPills = domOrder.filter((pill) => pill !== moreButton);
  const dropdownPills = domOrder.filter((pill) => pill.inMore);

  const document = {
    querySelectorAll: (selector) => {
      assert.strictEqual(selector, '#topbar-nav .nav-pill', 'the pill sweep stays on the topbar nav');
      return navPills;
    },
    getElementById: (id) => (id === 'nav-more-button' ? moreButton : null),
    querySelector: (selector) => {
      if (selector === '#nav-more-dropdown .nav-pill.active') {
        return dropdownPills.find((pill) => pill.classList.contains('active')) || null;
      }
      if (selector === '.nav-pill.active') {
        return domOrder.find((pill) => pill.classList.contains('active')) || null;
      }
      return null;
    },
  };

  const context = { document };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'index.html#syncNavPills' });
  const syncNavPills = context.syncNavPills;

  for (const nav of ['machines', 'insights', 'permissions', 'worktrees']) {
    syncNavPills(nav);
    assert.ok(moreButton.classList.contains('nav-more-has-active'), `${nav}: More ▾ flags that it holds the page`);
    assert.ok(!moreButton.classList.contains('active'), `${nav}: More ▾ never takes .active`);
    assert.strictEqual(document.querySelector('.nav-pill.active').dataset.nav, nav, `${nav}: the page's own pill is still the active one`);
  }

  for (const nav of ['sessions', 'models']) {
    syncNavPills(nav);
    assert.ok(!moreButton.classList.contains('nav-more-has-active'), `${nav}: More ▾ is quiet`);
    assert.ok(!moreButton.classList.contains('active'), `${nav}: More ▾ still never takes .active`);
  }

  syncNavPills('machines');
  assert.ok(moreButton.classList.contains('nav-more-has-active'), 'machines: flagged before the switch');
  syncNavPills('sessions');
  assert.ok(!moreButton.classList.contains('nav-more-has-active'), 'leaving the dropdown clears the flag');
});

test('the machine chip carries the instance id, and both renderers agree on it', () => {
  const client = modelsTab.loadChipClickThrough();
  const row = { id: 'sess-1', machine: 'box-1', machineName: 'Box box-1', machineHealth: 'reachable' };
  const html = client.context.machineChipHtml(row);
  assert.match(html, /class="machine-chip"/);
  assert.match(html, /data-machine-id="box-1"/, 'the chip names the instance id the trust file keys on');
  assert.match(html, /data-machine-name="Box box-1"/);

  const node = client.context.machineSessionChipNode(row, 'sess-1');
  assert.strictEqual(node.dataset.machineId, 'box-1', 'the tab-chrome twin sets the same id');
  assert.strictEqual(node.dataset.sessionId, 'sess-1');
});

test('clicking a chip opens Machines at that card and never also activates the session', () => {
  const client = modelsTab.loadChipClickThrough();
  const clicks = client.dom.document.listeners.click;
  assert.ok(Array.isArray(clicks) && clicks.length === 1, 'ONE delegated click listener, bound at load');
  const chip = {
    dataset: { machineId: 'box-2', machineName: 'Box box-2' },
    closest: (selector) => (selector === '.machine-chip' ? chip : null),
  };
  const event = { target: chip, stopped: 0, prevented: 0, stopPropagation() { this.stopped += 1; }, preventDefault() { this.prevented += 1; } };
  clicks[0](event);
  assert.strictEqual(event.stopped, 1, 'stopPropagation — the row underneath must not switch tabs');
  assert.strictEqual(event.prevented, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(client.navs)),
    [{ target: 'machines', opts: { revealMachine: 'box-2', revealMachineName: 'Box box-2' } }],
    'the page opens with the reveal hook, not a bare nav');
});

test('a click that is not on a chip is left completely alone', () => {
  const client = modelsTab.loadChipClickThrough();
  const event = {
    target: { closest: () => null },
    stopPropagation() { throw new Error('a non-chip click must not be stopped'); },
    preventDefault() { throw new Error('a non-chip click must not be prevented'); },
  };
  client.dom.document.listeners.click[0](event);
  assert.deepStrictEqual(client.navs, [], 'nothing navigates');
});

// ── the per-machine trust select ──────────────────────────────────────────────────────────
test('the card renders the machine\'s effective policy — its own row wins over the default', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1'), S.member('box-2')] });
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody({ default: 'always', machines: { 'box-1': 'never' } }) },
    { ok: true, status: 200, data: S.grantsBody() },
  );
  const one = client.context.machineCardHtml(S.member('box-1'), null);
  assert.match(one, /<select class="mpc-trust-select" data-hub-bridge-trust="box-1"/);
  assert.match(one, /<option value="never" selected>Never<\/option>/, 'box-1 has its own row');
  const two = client.context.machineCardHtml(S.member('box-2'), null);
  assert.match(two, /<option value="always" selected>Always<\/option>/, 'box-2 falls back to the file default');
  // A row naming a value the server would never serve is ignored, never rendered as a fourth option.
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody({ default: 'ask', machines: { 'box-1': 'sometimes' } }) },
    { ok: true, status: 200, data: S.grantsBody() },
  );
  assert.match(client.context.machineCardHtml(S.member('box-1'), null), /<option value="ask" selected>Ask<\/option>/);
  assert.doesNotMatch(client.context.machineCardHtml(S.member('box-1'), null), /sometimes/);
});

test('choosing a value PUTs that one machine\'s row, then re-reads the surface', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody() },
    { ok: true, status: 200, data: S.grantsBody() },
  );
  const select = { value: 'never' };
  const before = client.calls.length;   // the load-time banner seed has already read once
  const ok = await client.context.machinesPageTrustChange('box-1', 'never', select);
  assert.strictEqual(ok, true);
  const after = client.calls.slice(before);
  const puts = after.filter((call) => call.path === '/api/hub-bridge/trust' && call.method === 'PUT');
  assert.strictEqual(puts.length, 1, 'exactly one write');
  assert.deepStrictEqual(S.bodyOf(puts[0]), { machines: { 'box-1': 'never' } }, 'one machine, one value — the route\'s own shape');
  assert.strictEqual(after.filter((c) => c.path === '/api/hub-bridge/trust' && c.method === 'GET').length, 1, 're-read once');
  assert.strictEqual(after.filter((c) => c.path === '/api/hub-bridge/grants').length, 1);
});

test('a refused PUT puts the control back and says the server\'s own reason', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')], trustPutFails: true });
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody({ default: 'ask', machines: { 'box-1': 'read' } }) },
    { ok: true, status: 200, data: S.grantsBody() },
  );
  const select = { value: 'always' };
  const ok = await client.context.machinesPageTrustChange('box-1', 'always', select);
  assert.strictEqual(ok, false);
  assert.strictEqual(select.value, 'ask', 'the control snaps back to the last policy the server confirmed');
  // The refusal still speaks — the map's sentence, never the raw `trust_invalid`.
  assert.ok(client.toasts.includes("That setting isn't valid — pick one of the offered options"),
    'and the refusal is shown, not swallowed: ' + JSON.stringify(client.toasts));
  assert.ok(client.toasts.every((text) => !/[_]/.test(text)), 'never as a raw code');
});

// ── the page switch, the Access block, and the three writes ────────────────────────────────
test('the page switch writes the trust file DEFAULT — "always" on, "ask" off', async () => {
  const client = S.loadMachinesPage({ machines: [] });
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody({ default: 'always' }) },
    { ok: true, status: 200, data: S.grantsBody() },
  );
  assert.match(client.context.machinesPageTrustAllHtml(), /<input type="checkbox" checked data-hub-bridge-trust-all>/);
  // The switch is no longer in the page header — it is the Fleet settings section's
  // first control, rendered through the page's own presenter (machinesPageTrustAllHtml).
  assert.doesNotMatch(client.context.machinesPageHeaderHtml(), /Trust all my machines/, 'the header no longer carries it');
  assert.match(client.context.machinesPageFleetSettingsHtml(), /Trust all my machines/, 'the switch lives in Fleet settings');

  await client.context.machinesPageTrustAll(true);
  await client.context.machinesPageTrustAll(false);
  const puts = client.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT');
  assert.deepStrictEqual(puts.map(S.bodyOf), [{ default: 'always' }, { default: 'ask' }],
    'the switch moves the file default, never a per-machine row');
});

test('the Access block lists grants, open asks and up to 20 audit lines', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1'), S.member('box-2')] });
  const entries = [];
  for (let i = 0; i < 25; i += 1) entries.push(S.auditRow({ at: S.NOW - (i + 1) * 1000, op: 'op-' + i }));
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody() },
    { ok: true, status: 200, data: S.grantsBody({ grants: [S.grantRow(), S.grantRow({ machineId: 'box-2' })], pending: [S.pendingRow()] }) },
  );
  client.context._machinesPageStateForTest && client.context._machinesPageStateForTest();
  const html = client.context.machineCardHtml(S.member('box-1'), null);
  client.context.machinesPageGrantsFor('box-1');
  // one grant line, with tier, the 8-char session id, the live ttl and its own Revoke
  assert.match(html, /<div class="mpc-grant" data-grant-tier="read"><span class="mpc-access-text">read · abcd1234 · 45m left<\/span>/);
  assert.match(html, /<button type="button" class="mpc-btn mpc-access-btn" data-hub-bridge="revoke" data-machine-id="box-1" data-session-id="abcd1234ef" data-tier="read">Revoke<\/button>/);
  // the ask, with its op + summary and the four grouped answers plus Deny
  assert.match(html, /<div class="mpc-pending" data-pending-id="ask-1"><span class="mpc-access-text">exec · exec · npm test<\/span>/);
  assert.match(html, /data-grant="session-hour" data-pending-id="ask-1"[^>]*>This session<\/button>/);
  assert.match(html, /data-grant="machine-always" data-pending-id="ask-1"[^>]*>All sessions<\/button>/);
  assert.match(html, /data-hub-bridge="deny" data-pending-id="ask-1">Deny<\/button>/);
  // box-2's grant never leaks onto box-1's card
  assert.strictEqual(client.context.machinesPageGrantsFor('box-1').length, 1);
  assert.strictEqual(client.context.machinesPageGrantsFor('box-2').length, 1);

  // The audit block renders from the fetched rows, capped at 20 — and only when it has read them.
  assert.doesNotMatch(html, /mpc-audit/, 'no audit lines before the read lands');
});

test('the audit block renders 20 lines at most, escaped, with ok/code and an age', async () => {
  const client = S.loadMachinesPage({
    machines: [S.member('box-1')],
    audit: {
      'box-1': Array.from({ length: 25 }, (_, i) => S.auditRow({ at: S.NOW - (i + 1) * 1000, op: '<b>op</b>', ok: i !== 0, code: i === 0 ? 'denied' : '' })),
    },
  });
  await client.context.showMachinesPanel();
  const html = client.context.machineCardHtml(S.member('box-1'), null);
  // A failed row carries `mpc-audit mpc-audit-failed`, so count the ROW element, not the
  // exact class string (the <details>/<summary> wrappers are not <div class="mpc-audit…">).
  // Consecutive rows that say the same thing (op + caller session + verdict) are ONE line
  // carrying their repeat count, so these 25 identical reads collapse to the failed head and its 24
  // repeats — the cap (20) still bounds how many rows the block can carry.
  const lines = html.match(/<div class="mpc-audit/g) || [];
  assert.strictEqual(lines.length, 2, 'the run collapses to its newest failed row + one repeated group');
  assert.ok(lines.length <= 20, 'caps the block at the last 20 lines');
  assert.match(html, /· 2s ago × 24<\/span>/, 'the repeat count closes the grouped line');
  assert.match(html, /&lt;b&gt;op&lt;\/b&gt; · cafe9999 · fail denied · 1s ago/, 'escaped, with the failure code');
  assert.match(html, /data-audit-ok="true"/);
  assert.strictEqual((html.match(/data-audit-ok="false"/g) || []).length, 1);
  const reads = client.callsTo('/api/hub-bridge/audit');
  assert.strictEqual(reads.length, 1, 'one read per member');
  assert.match(reads[0].url, /machineId=box-1&limit=20/);
  assert.match(String(client.dom.panel.innerHTML), /mpc-audit/, 'and the painted page carries them');
});

test('Allow posts the ASK\'s own machine/session/tier with a 1 h ttl — never the card\'s id', async () => {
  const client = S.loadMachinesPage({
    machines: [S.member('box-1')],
    grants: { grants: [], pending: [S.pendingRow({ machineId: 'box-2', callerSessionId: 'caller-session-fixture', tier: 'read' })] },
  });
  await client.context.showMachinesPanel();
  const ok = await client.context.machinesPageAccessAllow('box-1', 'ask-1');
  assert.strictEqual(ok, true);
  const posts = client.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'POST');
  assert.strictEqual(posts.length, 1);
  assert.deepStrictEqual(S.bodyOf(posts[0]), {
    machineId: 'box-2',          // the row's own machine, not the card the button sat on
    callerSessionId: 'caller-session-fixture',
    tier: 'read',
    ttlSec: 3600,                // the unnamed key is the narrowest grant: 1 hour, this session
  });
});

// On the card: each of the four keys POSTs /api/hub-bridge/grants with its body — and no
// answer is a trust write any more (the old [Always allow] trusted the whole box).
test('the card\'s four grant keys POST four bodies, and none of them touches trust', async () => {
  const bodies = {
    'session-hour': { machineId: 'box-2', callerSessionId: 'caller-session-fixture', tier: 'exec', ttlSec: 3600 },
    'machine-hour': { machineId: 'box-2', callerSessionId: '*', tier: 'exec', ttlSec: 3600 },
    'session-always': { machineId: 'box-2', callerSessionId: 'caller-session-fixture', tier: 'exec', always: true },
    'machine-always': { machineId: 'box-2', callerSessionId: '*', tier: 'exec', always: true },
  };
  for (const key of Object.keys(bodies)) {
    const client = S.loadMachinesPage({
      machines: [S.member('box-1')],
      grants: { grants: [], pending: [S.pendingRow({ machineId: 'box-2', callerSessionId: 'caller-session-fixture', tier: 'exec' })] },
    });
    await client.context.showMachinesPanel();
    assert.strictEqual(await client.context.machinesPageAccessAllow('box-1', 'ask-1', key), true, key);
    const posts = client.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'POST');
    assert.strictEqual(posts.length, 1, key + ' posts once');
    assert.deepStrictEqual(S.bodyOf(posts[0]), bodies[key], key);
    assert.strictEqual(client.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT').length, 0,
      key + ' never writes trust');
  }
  // A gone ask is refused locally, never a silent success.
  const client = S.loadMachinesPage({ machines: [S.member('box-1')], grants: { grants: [], pending: [S.pendingRow()] } });
  await client.context.showMachinesPanel();
  assert.strictEqual(await client.context.machinesPageAccessAllow('box-1', 'ask-gone', 'machine-always'), false);
  // The refusal is still surfaced, in the map's sentence.
  assert.ok(client.toasts.includes('That request is already answered — reload to see the current list'),
    'the gone ask is refused in plain words: ' + JSON.stringify(client.toasts));
});

test('Deny posts the ask\'s own id; a gone ask is never a silent success', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')], grants: { grants: [], pending: [S.pendingRow()] } });
  await client.context.showMachinesPanel();
  assert.strictEqual(await client.context.machinesPageAccessDeny('ask-1'), true);
  const denials = client.callsTo('/api/hub-bridge/pending/ask-1/deny');
  assert.strictEqual(denials.length, 1);
  assert.strictEqual(denials[0].method, 'POST');
  // An id the surface no longer holds is refused locally rather than posted at a route that would 404.
  assert.strictEqual(await client.context.machinesPageAccessAllow('box-1', 'ask-gone'), false);
  // Refused locally, in plain words — never a raw code.
  assert.ok(client.toasts.includes('That request is already answered — reload to see the current list'),
    'the gone ask is refused in plain words: ' + JSON.stringify(client.toasts));
});

test('Revoke DELETEs the (machine, session, tier) triple it was rendered from', async () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')], grants: { grants: [S.grantRow()], pending: [] } });
  await client.context.showMachinesPanel();
  assert.strictEqual(await client.context.machinesPageAccessRevoke('box-1', 'abcd1234ef', 'read'), true);
  const deletes = client.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'DELETE');
  assert.strictEqual(deletes.length, 1);
  assert.deepStrictEqual(S.bodyOf(deletes[0]), { machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read' });
});

test('a hostile summary on an ask is escaped on the card, never markup', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody() },
    { ok: true, status: 200, data: S.grantsBody({ pending: [S.pendingRow({ summary: '<img src=x onerror=alert(1)>' })] }) },
  );
  const html = client.context.machineCardHtml(S.member('box-1'), null);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('a pending frame paints the banner on the session it names, and only that one', () => {
  const client = modelsTab.loadBannerHarness();
  client.dom.document.stateSessions(['sess-1']);
  assert.strictEqual(client.context.onHubBridgePending({ pending: S.pendingRow({ callerSessionId: 'sess-1', summary: 'git push' }) }), true);

  const container = client.containers.get('sess-1');
  const banner = container.children.find((child) => String(child.className).indexOf('hub-bridge-banner') !== -1);
  assert.ok(banner, 'the shown session grew a banner');
  assert.match(banner.innerHTML, /This session on <b>Box box-1<\/b> wants to <b>run commands<\/b> on this computer/);
  assert.match(banner.innerHTML, /<code class="hbb-detail">git push<\/code>/);
  assert.match(banner.innerHTML, /<span class="hbb-label" id="hbg-ask-1-hour">For 1 hour<\/span>/);
  assert.match(banner.innerHTML, /data-grant="machine-always" data-pending-id="ask-1"[^>]*>All sessions<\/button>/);
  assert.match(banner.innerHTML, /data-hub-bridge="deny" data-pending-id="ask-1">Deny<\/button>/);
  assert.strictEqual(client.containers.get('sess-2').children.length, 0, 'a session the page does not show is untouched');

  // A frame for a session the page does NOT show paints nothing.
  assert.strictEqual(client.context.onHubBridgePending({ pending: S.pendingRow({ id: 'ask-2', callerSessionId: 'sess-hidden' }) }), true);
  assert.strictEqual(client.containers.get('sess-2').children.length, 0);
});

test('a cleared frame hides exactly the banners it names', () => {
  const client = modelsTab.loadBannerHarness();
  client.dom.document.stateSessions(['sess-1']);
  client.context.onHubBridgePending({ pending: S.pendingRow({ callerSessionId: 'sess-1' }) });
  const container = client.containers.get('sess-1');
  assert.strictEqual(container.children.length, 1);

  assert.strictEqual(client.context.onHubBridgePendingCleared({ ids: ['ask-other'] }), true, 'a frame naming another ask is still handled');
  assert.strictEqual(container.children.length, 1, '…and removes nothing');

  client.context.onHubBridgePendingCleared({ ids: ['ask-1'] });
  assert.strictEqual(container.children.length, 0, 'the named ask\'s banner is gone');
  assert.strictEqual(client.context.onHubBridgePendingCleared({ ids: [] }), false, 'an empty frame is a no-op');
});

test('page load seeds the banners from the hub\'s own list of open asks', async () => {
  const client = modelsTab.loadBannerHarness();
  client.dom.document.stateSessions(['sess-2']);
  client.calls.length = 0;
  const pendingApi = S.pendingRow({ callerSessionId: 'sess-2', summary: 'read the log' });
  // The seed reads the same GET the page uses; stub it through the recorded-then-real path.
  const seeded = await new Promise((resolve) => {
    const original = client.context.fetch;
    client.context.fetch = (url, init) => (String(url).indexOf('/api/hub-bridge/grants') === 0
      ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(S.grantsBody({ pending: [pendingApi] })) })
      : original(url, init));
    client.context.machinesPageSeedHubBridgeBanners().then(() => { client.context.fetch = original; resolve(true); });
  });
  assert.strictEqual(seeded, true);
  const banner = client.containers.get('sess-2').children.find((child) => String(child.className).indexOf('hub-bridge-banner') !== -1);
  assert.ok(banner, 'the ask that belongs to a shown session is painted at load');
  assert.match(banner.innerHTML, /This session on <b>Box box-1<\/b> wants to <b>run commands<\/b> on this computer/);
  assert.match(banner.innerHTML, /<code class="hbb-detail">read the log<\/code>/, 'the summary is its own detail line');
});

test('answering the banner\'s four grant buttons posts the same bodies the card does', async () => {
  const bodies = {
    'session-hour': { machineId: 'box-1', callerSessionId: 'sess-1', tier: 'exec', ttlSec: 3600 },
    'machine-hour': { machineId: 'box-1', callerSessionId: '*', tier: 'exec', ttlSec: 3600 },
    'session-always': { machineId: 'box-1', callerSessionId: 'sess-1', tier: 'exec', always: true },
    'machine-always': { machineId: 'box-1', callerSessionId: '*', tier: 'exec', always: true },
  };
  for (const key of Object.keys(bodies)) {
    const client = modelsTab.loadBannerHarness();
    client.dom.document.stateSessions(['sess-1']);
    client.context.onHubBridgePending({ pending: S.pendingRow({ callerSessionId: 'sess-1' }) });
    assert.strictEqual(await client.context.machinesPageBannerAllow('ask-1', key), true, key);
    const posts = client.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'POST');
    // The frame's own row is the only truth a banner has: its machine, its caller session, its tier.
    assert.deepStrictEqual(S.bodyOf(posts[0]), bodies[key], key);
    assert.strictEqual(client.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT').length, 0,
      key + ' never writes trust');
    assert.strictEqual(client.containers.get('sess-1').children.length, 0, 'the answered banner is gone at once');
  }
  const client = modelsTab.loadBannerHarness();
  assert.strictEqual(await client.context.machinesPageBannerDeny('ask-never-seen'), true, 'Deny is a plain route call');
  assert.strictEqual(client.callsTo('/api/hub-bridge/pending/ask-never-seen/deny').length, 1);
});

// ── the WS wiring: the shared live dispatcher, not a new index.html case ─────────────────────────
// index.html's switch is at its hard line ceiling, so both frames are consumed by the pre-dispatcher
// (js/ws/live-dispatch.js) and handed on through window.CtmHubBridgeAccess.
test('both hub-bridge frames ride the shared live dispatcher, and index.html stays net zero', () => {
  assert.doesNotMatch(S.INDEX_SOURCE, /case 'hub-bridge-pending/, 'index.html must not grow a new dispatch case');
  assert.match(S.LIVE_DISPATCH_SOURCE, /case 'hub-bridge-pending':/);
  assert.match(S.LIVE_DISPATCH_SOURCE, /case 'hub-bridge-pending-cleared':/);
  assert.match(S.LIVE_DISPATCH_SOURCE, /globalThis\.CtmHubBridgeAccess/, 'and hand both to the page through the page-owned global');

  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  assert.strictEqual(typeof client.context.CtmHubBridgeAccess.onFrame, 'function',
    'machines-page.js publishes the frame entry point the dispatcher calls');
  assert.strictEqual(client.context.CtmHubBridgeAccess.onFrame({ type: 'hub-bridge-pending', pending: S.pendingRow() }), true);
  assert.strictEqual(client.context.CtmHubBridgeAccess.onFrame({ type: 'hub-bridge-pending-cleared', ids: ['ask-1'] }), true);
  assert.strictEqual(client.context.CtmHubBridgeAccess.onFrame({ type: 'something-else' }), false, 'and nothing else is claimed');
});

test('the page\'s delegated listeners are the only wiring the shared markup needs', async () => {
  const client = modelsTab.loadBannerHarness();
  const doc = client.dom.document;
  // TWO change listeners: the page's own trust select (index 0, below) and — — the
  // browser card's developer-mode checkbox, which shows/hides its warning as the box is ticked.
  assert.ok(Array.isArray(doc.listeners.change) && doc.listeners.change.length === 2, 'TWO change listeners: trust + the developer warning');
  // The document carries THREE delegated click listeners, all capture-phase and all on the same
  // hooks: the page's own action listener (below, FIRST — the page binds it before machineAuditBind),
  // the audit section's [data-audit-clear], and — item 2 — the browser grant card's own
  // binder (machineBrowserBind: browser-allow / browser-origin-add / browser-add / browser-cancel),
  // which rides machineAuditBind so neither surface needs a new call site.
  assert.ok(Array.isArray(doc.listeners.click) && doc.listeners.click.length === 3, 'THREE click listeners: the action hooks + audit Clear + the browser card');
  assert.ok(Array.isArray(doc.listeners.toggle) && doc.listeners.toggle.length === 1, 'ONE toggle listener (the audit <details>)');

  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: S.trustBody() },
    { ok: true, status: 200, data: S.grantsBody() },
  );
  client.dom.document.stateSessions(['sess-1']);
  client.context.onHubBridgePending({ pending: S.pendingRow({ callerSessionId: 'sess-1' }) });

  // A click on the banner's own "All sessions · Always" button (its shared data hooks, not an inline
  // handler): the click handler reads data-grant, so the answer the user clicked is the one posted.
  const allowNode = {
    getAttribute: (name) => ({
      'data-hub-bridge': 'allow', 'data-pending-id': 'ask-1', 'data-grant': 'machine-always',
    }[name] || null),
    hasAttribute: () => false,
  };
  client.dom.document.listeners.click[0]({ target: { closest: () => allowNode }, stopPropagation() {} });
  const posts = client.callsTo('/api/hub-bridge/grants').filter((call) => call.method === 'POST');
  assert.strictEqual(posts.length, 1, 'the delegated click posts the shared body');
  assert.deepStrictEqual(S.bodyOf(posts[0]), { machineId: 'box-1', callerSessionId: '*', tier: 'exec', always: true });
  await S.flush();
  await S.flush();
  assert.strictEqual(client.containers.get('sess-1').children.length, 0, 'and takes the answered banner down');

  // A change on the shared trust select writes that machine's row.
  const selectNode = {
    getAttribute: (name) => (name === 'data-hub-bridge-trust' ? 'box-1' : null),
    hasAttribute: () => false,
  };
  client.dom.document.listeners.change[0]({ target: { closest: () => selectNode, value: 'never' } });
  const puts = client.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT');
  assert.deepStrictEqual(S.bodyOf(puts[puts.length - 1]), { machines: { 'box-1': 'never' } });
});

test('the banner mounts in the pane, never in the toolbar', () => {
  const client = modelsTab.loadBannerHarness();
  client.dom.document.stateSessions(['sess-1', 'sess-2']);
  client.context.onHubBridgePending({ pending: S.pendingRow({ id: 'ask-1', callerSessionId: 'sess-1' }) });
  // A repaint (a second pending frame for the same session) updates the one node in place.
  client.context.onHubBridgePending({ pending: S.pendingRow({ id: 'ask-1', callerSessionId: 'sess-1', summary: 'git push' }) });

  for (const sid of ['sess-1', 'sess-2']) {
    const banners = client.containers.get(sid).children.filter((c) => String(c.className).indexOf('hub-bridge-banner') !== -1);
    assert.ok(banners.length <= 1, 'at most one banner per pane');
  }
  const container = client.containers.get('sess-1');
  assert.strictEqual(container.children.length, 1, 'the repaint reused the one banner instead of stacking a second');
  const banner = container.children[0];
  assert.strictEqual(banner.getAttribute('role'), 'alert', 'the ask is announced as an alert');
  assert.strictEqual(banner.dataset.sessionId, 'sess-1');
  for (const [sid, toolbar] of client.toolbars) {
    assert.strictEqual(toolbar.children.length, 0, 'toolbar ' + sid + ' never gets a child');
  }

  client.context.onHubBridgePendingCleared({ ids: ['ask-1'] });
  assert.strictEqual(container.children.length, 0, 'clear removes the pane banner');
  for (const [sid, toolbar] of client.toolbars) {
    assert.strictEqual(toolbar.children.length, 0, 'toolbar ' + sid + ' stays childless after clear');
  }
});

test('(meta): 50 frames for one session never stack — the last ask wins until cleared', () => {
  const client = modelsTab.loadBannerHarness();
  client.dom.document.stateSessions(['sess-1']);
  const container = client.containers.get('sess-1');
  for (let i = 0; i < 50; i += 1) {
    client.context.onHubBridgePending({ pending: S.pendingRow({ id: 'ask-' + i, callerSessionId: 'sess-1' }) });
    const banners = container.children.filter((c) => String(c.className).indexOf('hub-bridge-banner') !== -1);
    assert.strictEqual(banners.length, 1, 'always exactly one banner node in the pane');
  }
  for (let i = 0; i < 49; i += 1) client.context.onHubBridgePendingCleared({ ids: ['ask-' + i] });
  const banners = container.children.filter((c) => String(c.className).indexOf('hub-bridge-banner') !== -1);
  assert.strictEqual(banners.length, 1, 'the newest ask survives the 49 older clears');
  assert.match(banners[0].innerHTML, /data-pending-id="ask-49"/);
  for (const [sid, toolbar] of client.toolbars) assert.strictEqual(toolbar.children.length, 0, 'toolbar ' + sid + ' is untouched');
  client.context.onHubBridgePendingCleared({ ids: ['ask-49'] });
  assert.strictEqual(container.children.length, 0, 'clearing the last ask removes the banner');
});

test('the banner is an absolute overlay that wraps, and never a toolbar row', () => {
  const rules = modelsTab.cssRulesWithoutComments();
  const base = rules.filter((rule) => rule.selector === '.hub-bridge-banner');
  // If the base rule is renamed or moved, the file must fail loudly — not pass vacuously.
  assert.ok(base.length >= 1, 'a bare .hub-bridge-banner rule exists (the test cannot pass vacuously)');
  assert.ok(base.some((rule) => /position:\s*absolute/.test(rule.body)),
    '.hub-bridge-banner is an absolute overlay');

  const bannerRules = rules.filter((rule) => rule.selector.indexOf('hub-bridge-banner') !== -1);
  assert.ok(bannerRules.length >= 3, 'the banner block (base, text, buttons) is present');
  for (const rule of bannerRules) {
    assert.doesNotMatch(rule.body, /nowrap/, rule.selector + ' must wrap, never nowrap');
    assert.doesNotMatch(rule.body, /text-overflow/, rule.selector + ' must never ellipsize the sentence');
    assert.doesNotMatch(rule.body, /line-clamp/, rule.selector + ' must never line-clamp the sentence');
    assert.doesNotMatch(rule.body, /overflow:\s*hidden/, rule.selector + ' must never clip the sentence');
  }

  // No selector may put the banner under the toolbar or the tab strip. A sibling (~ / +) is fine.
  for (const rule of bannerRules) {
    const idx = rule.selector.indexOf('.hub-bridge-banner');
    for (const host of ['.session-toolbar', '#tabbar-session-controls']) {
      const hi = rule.selector.indexOf(host);
      if (hi < 0 || hi > idx) continue;
      const between = rule.selector.slice(hi + host.length, idx);
      assert.ok(/[~+]/.test(between), rule.selector + ' must not nest the banner under ' + host);
    }
  }

  // The redesigned prompt moved the
  // summary onto its own monospace line. It is approved content too, so it wraps exactly like the
  // sentence — and both must be present, or this test would pass vacuously after a rename.
  const wrapRules = rules.filter((rule) => rule.selector.indexOf('.hbb-detail') !== -1
    || rule.selector.indexOf('.hub-bridge-banner-text') !== -1);
  assert.ok(wrapRules.some((rule) => rule.selector.indexOf('.hbb-detail') !== -1), 'a .hbb-detail rule exists');
  assert.ok(wrapRules.some((rule) => rule.selector.indexOf('.hub-bridge-banner-text') !== -1), 'a .hub-bridge-banner-text rule exists');
  for (const rule of wrapRules) {
    assert.doesNotMatch(rule.body, /nowrap/, rule.selector + ' must wrap, never nowrap');
    assert.doesNotMatch(rule.body, /text-overflow/, rule.selector + ' must never ellipsize the approved text');
    assert.doesNotMatch(rule.body, /line-clamp/, rule.selector + ' must never line-clamp the approved text');
    assert.doesNotMatch(rule.body, /overflow:\s*hidden/, rule.selector + ' must never clip the approved text');
  }
});

test('shared: effectiveTrust is the machine row, then the file default, then ask', () => {
  const s = modelsTab.loadSharedBuilders();
  const trust = { v: 1, default: 'always', machines: { 'box-1': 'never', 'box-2': 'nonsense' } };
  assert.strictEqual(s.machineEffectiveTrust(trust, 'box-1'), 'never');
  assert.strictEqual(s.machineEffectiveTrust(trust, 'box-2'), 'always', 'a junk row is not a policy');
  assert.strictEqual(s.machineEffectiveTrust(trust, 'unknown'), 'always');
  assert.strictEqual(s.machineEffectiveTrust({ v: 1, machines: {} }, 'box-1'), 'ask');
  assert.strictEqual(s.machineEffectiveTrust(null, 'box-1'), 'ask', 'an unreadable file never reads as allow');
  assert.strictEqual(s.machineEffectiveTrust({ v: 1, default: 'never', machines: {} }, 'constructor'), 'never',
    'an inherited Object.prototype key is not a machine row');
});

test('shared: the unit helpers, the row filter and the audit cap are single-sourced', () => {
  const s = modelsTab.loadSharedBuilders();
  assert.deepStrictEqual(
    [0, 45, 59.6, 2700, 7200, -5, undefined].map((n) => s.machineSpanText(n)),
    ['0s', '45s', '1m', '45m', '2h', '0s', '0s'],
  );
  assert.strictEqual(s.machineShortId('abcd1234ef'), 'abcd1234');
  assert.strictEqual(s.MACHINES_PAGE_AUDIT_LIMIT, 20);
  assert.strictEqual(s.MACHINES_PAGE_GRANT_TTL_SEC, 3600);
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(s.machineAccessRowsFor([{ machineId: 'box-1', id: 'a' }, { machineId: 'box-2' }, { id: 'c' }], 'box-1').map((r) => r.id))),
    ['a'],
  );
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.machineAccessRowsFor(null, 'box-1'))), []);
});

test('shared: machineAccessRowsFor gives a pair-keyed row to its TARGET — and only to it', () => {
  const s = modelsTab.loadSharedBuilders();
  // The hub bridge keys a relay ask by the PAIR (`<caller>-><target>`, lib/hub-bridge-access.js
  // `relayKey`), so the row belongs to the card of the id after the LAST '->'.
  const rows = [{ machineId: 'A->B', id: 'pair' }, { machineId: 'B', id: 'plain' }, { machineId: 'A', id: 'source' }];
  const idsFor = (machineId) => JSON.parse(JSON.stringify(s.machineAccessRowsFor(rows, machineId).map((r) => r.id)));
  assert.deepStrictEqual(idsFor('B'), ['pair', 'plain'], 'the pair row and the plain row are both B\'s');
  assert.deepStrictEqual(idsFor('A'), ['source'], 'the pair row is never the pair\'s source card');
  const chained = [{ machineId: 'A->B->C', id: 'chain' }];
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(s.machineAccessRowsFor(chained, 'C').map((r) => r.id))),
    ['chain'], 'the LAST `->` names the target',
  );
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.machineAccessRowsFor(chained, 'A'))), [], 'not the first segment');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(s.machineAccessRowsFor([null, undefined], ''))), [],
    'a falsy entry is never a row — the empty id matches nothing');
});

test('shared: the block is one template — trust, grants, asks, the capped audit, and the surface classes', () => {
  const s = modelsTab.loadSharedBuilders();
  const now = S.NOW;
  const data = {
    trust: { v: 1, default: 'always', machines: { 'box-1': 'never' } },
    grants: [{ machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read', expiresAt: now + 45 * 60 * 1000 }],
    pending: [{ id: 'ask-1', machineId: 'box-1', callerSessionId: 'caller-session-fixture', tier: 'exec', op: 'exec', summary: 'npm test' }],
    audit: Array.from({ length: 25 }, (_, i) => ({
      at: now - (i + 1) * 1000, machineId: 'box-1', callerSessionId: 'cafe9999bb', op: 'exec', tier: 'read',
      ok: i !== 0, code: i === 0 ? 'denied' : '',
    })),
    now,
  };
  const html = s.machineAccessBlockHtml('box-1', data);
  assert.match(html, /^<div class="mpc-access" data-machine-id="box-1">/);
  assert.match(html, /<select class="mpc-trust-select" data-hub-bridge-trust="box-1" aria-label="Can use this computer">/);
  assert.match(html, /<option value="never" selected>Never<\/option>/);
  assert.match(html, /read · abcd1234 · 45m left/);
  assert.match(html, /data-hub-bridge="revoke" data-machine-id="box-1" data-session-id="abcd1234ef" data-tier="read">Revoke<\/button>/);
  assert.match(html, /exec · exec · npm test/);
  assert.match(html, /data-grant="session-hour" data-pending-id="ask-1"[^>]*>This session<\/button>/);
  assert.match(html, /data-hub-bridge="deny" data-pending-id="ask-1">Deny<\/button>/);
  // 25 identical calls collapse to the failed head + one repeated group — the cap (20)
  // still bounds the block.
  assert.strictEqual((html.match(/<div class="mpc-audit/g) || []).length, 2, 'groups the run; caps it');
  assert.match(html, /exec · cafe9999 · fail denied · 1s ago/);

  // An empty machine renders no list WRAPPER and no audit section — only the trust select and the
  // block's own "Give a session browser access…" action (makes it a
  // text-style link, not a full-width button, and the session is picked, never typed).
  assert.strictEqual(s.machineAccessBlockHtml('box-9', { trust: null, grants: [], pending: [], audit: [], now }),
    '<div class="mpc-access" data-machine-id="box-9"><div class="mpc-access-head">'
    + '<label class="mpc-trust">Can use this computer:<select class="mpc-trust-select" data-hub-bridge-trust="box-9"'
    + ' aria-label="Can use this computer"><option value="ask" selected>Ask</option><option value="always">Always</option>'
    + '<option value="never">Never</option></select></label></div>'
    + '<div class="hbb-browser-add"><button type="button" class="hbb-browser-link" data-hub-bridge="browser-add"'
    + ' data-machine-id="box-9">Give a session browser access…</button>'
    + '<div class="hbb-browser-host" data-browser-host hidden></div></div></div>');
  assert.strictEqual(s.machineAccessBlockHtml('', { now }), '', 'no machine id, no block');

  // The phone passes its own prefix; the HOOKS stay identical, which is what lets one delegated
  // listener per surface bind the same markup.
  const phone = s.machineAccessBlockHtml('box-1', data, { esc: s.machineEscape, classes: s.MACHINE_ACCESS_CLASSES_PHONE });
  assert.match(phone, /^<div class="mp-access" data-machine-id="box-1">/);
  assert.match(phone, /<label class="mp-access-trust">Can use this computer:<select data-hub-bridge-trust="box-1"/);
  assert.doesNotMatch(phone, /mpc-/);
});

test('This Mac\'s own card lists the asks the owner answers there — and nothing else', () => {
  const client = S.loadMachinesPage({ machines: [S.member('box-1')] });
  const state = client.context._machinesPageState;
  state.selfInstanceId = 'self-1';
  state.selfSettings = { displayName: 'This Mac', favorite: 0, hidden: 0 };
  state.self = null;

  // A MEMBER's ask is the member card's business: This Mac's card stays exactly as it was.
  state.accessPending = [S.pendingRow({ machineId: 'box-1' })];
  const memberOnly = S.selfRowCard(client);
  assert.doesNotMatch(memberOnly, /data-machine-asks/);
  assert.doesNotMatch(memberOnly, /mpc-trust-select/, 'the self card still carries no trust select');

  // THIS machine's own browser ask — the door records every ask against the machine that runs it —
  // is mounted as the browser card, in the card's own asks region above Details.
  state.accessPending = [S.pendingRow({
    id: 'ask-9', machineId: 'self-1', callerSessionId: 'lead-session', kind: 'browser', tier: 'browser',
    op: 'new_page', origin: 'https://wikipedia.org', summary: 'https://wikipedia.org',
  })];
  const html = S.selfRowCard(client);
  assert.match(html, /data-machine-asks-region="1"/);
  assert.match(html, /data-browser-ask="1"/, 'the browser ask renders the browser card, not the four-button ask');
  assert.match(html, /https:\/\/wikipedia\.org/);
  assert.match(html, /data-hub-bridge="browser-allow" data-pending-id="ask-9"/);
  assert.match(html, /data-hub-bridge="deny" data-pending-id="ask-9">Deny<\/button>/);
  // …and still no trust select, no grant rows, no audit section: the self card mounts the ASKS only.
  assert.doesNotMatch(html, /mpc-trust-select/);
  assert.doesNotMatch(html, /mpc-audit-log/);
});

test('the banner is one template — head, detail line, the two groups, Deny, all escaped', () => {
  const s = modelsTab.loadSharedBuilders();
  // The ONE sentence names the machine and the verb; the summary is NOT in it.
  assert.strictEqual(s.hubBridgeBannerText({ machineName: 'Box-1', tier: 'exec' }), 'This session on Box-1 wants to run commands on this computer');
  assert.strictEqual(s.hubBridgeBannerText({ tier: 'read' }), 'This session on another machine wants to read files on this computer');
  assert.strictEqual(s.hubBridgeBannerText({ machineName: 'Box-1', tier: 'browser' }), 'This session on Box-1 wants to use the browser on this computer');
  assert.strictEqual(s.hubBridgeBannerText({ machineName: 'Box-1', tier: 'weird' }), 'This session on Box-1 wants to weird on this computer',
    'an unknown tier is shown as its raw word');
  // Each button spells the whole answer out, in the ask's own machine and tier words.
  assert.strictEqual(s.hubBridgeGrantTitle({ machineName: 'Box-1', tier: 'read' }, 'session-hour'), 'Allow this session to read files on this computer for 1 hour');
  assert.strictEqual(s.hubBridgeGrantTitle({ machineName: 'Box-1', tier: 'read' }, 'machine-hour'), 'Allow every session on Box-1 to read files on this computer for 1 hour');
  assert.strictEqual(s.hubBridgeGrantTitle({ machineName: 'Box-1', tier: 'read' }, 'session-always'), 'Allow this session to read files on this computer until revoked');
  assert.strictEqual(s.hubBridgeGrantTitle({ machineName: 'Box-1', tier: 'read' }, 'machine-always'), 'Allow every session on Box-1 to read files on this computer until revoked');

  const html = s.hubBridgeBannerHtml({ id: 'ask-1', machineName: 'Box-1', tier: 'exec', summary: 'git push' },
    { classes: s.MACHINE_ACCESS_CLASSES_PHONE });
  assert.match(html, /^<div class="hbb-head"><span class="hbb-icon"><svg class="hbb-lock"[^>]*aria-hidden="true"[^>]*>.*<\/svg><\/span>/, 'the head opens with the inline lock');
  assert.match(html, /<span class="hub-bridge-banner-text">This session on <b>Box-1<\/b> wants to <b>run commands<\/b> on this computer<\/span>/);
  assert.match(html, /<span class="hbb-tier">exec<\/span><\/div>/, 'the tier chip closes the head');
  assert.match(html, /<code class="hbb-detail">git push<\/code>/, 'the summary is its own monospace line');
  // Exactly two labelled role="group" pairs, in its order, with exactly one primary.
  const labels = (html.match(/<span class="hbb-label" id="hbg-ask-1-(hour|always)">(For 1 hour|Always)<\/span>/g) || []);
  assert.deepStrictEqual(labels, [
    '<span class="hbb-label" id="hbg-ask-1-hour">For 1 hour</span>',
    '<span class="hbb-label" id="hbg-ask-1-always">Always</span>',
  ]);
  assert.strictEqual((html.match(/role="group"/g) || []).length, 2, 'two segmented pairs');
  assert.strictEqual((html.match(/aria-labelledby="hbg-ask-1-hour"/g) || []).length, 1);
  assert.strictEqual((html.match(/aria-labelledby="hbg-ask-1-always"/g) || []).length, 1);
  assert.deepStrictEqual((html.match(/data-grant="([^"]+)"/g) || []), [
    'data-grant="session-hour"', 'data-grant="machine-hour"', 'data-grant="session-always"', 'data-grant="machine-always"',
  ], 'the four keys in order, narrow before broad');
  assert.strictEqual((html.match(/hbb-btn hbb-primary/g) || []).length, 1, 'exactly one primary (1 hour · This session)');
  assert.match(html, /class="hbb-btn hbb-primary" data-hub-bridge="allow" data-grant="session-hour" data-pending-id="ask-1"/);
  assert.match(html, /title="Allow every session on Box-1 to run commands on this computer until revoked" aria-label="Allow every session on Box-1 to run commands on this computer until revoked">All sessions<\/button>/);
  // Deny is in the footer, outside both groups, with the Machines-page note.
  assert.match(html, /<div class="hbb-foot"><span class="hbb-note">Change later on the Machines page<\/span><button type="button" class="hbb-deny" data-hub-bridge="deny" data-pending-id="ask-1">Deny<\/button><\/div>$/);
  assert.strictEqual((html.match(/data-hub-bridge="always"/g) || []).length, 0, 'no "always" action survives');

  // No summary: no detail line at all, and the sentence still stands alone.
  assert.doesNotMatch(s.hubBridgeBannerHtml({ id: 'ask-1', machineName: 'Box-1', tier: 'read' }, { classes: s.MACHINE_ACCESS_CLASSES_PHONE }), /hbb-detail/);
  // A hostile machine name and summary are escaped in the text, every title and every aria-label.
  const hostile = s.hubBridgeBannerHtml({ id: 'a"b', machineName: '<img src=x onerror=alert(1)>', tier: 'exec', summary: '<img src=x onerror=alert(1)>' });
  assert.doesNotMatch(hostile, /<img src=x/);
  assert.match(hostile, /&lt;img src=x onerror=alert\(1\)&gt;/, 'escaped in the sentence');
  assert.match(hostile, /<code class="hbb-detail">&lt;img src=x onerror=alert\(1\)&gt;<\/code>/, 'escaped in the detail line');
  assert.match(hostile, /title="Allow every session on &lt;img src=x onerror=alert\(1\)&gt; to run commands on this computer until revoked"/,
    'escaped in a title');
  assert.match(hostile, /aria-label="Allow every session on &lt;img src=x onerror=alert\(1\)&gt; to run commands on this computer until revoked"/,
    'escaped in an aria-label');
  assert.match(hostile, /data-pending-id="a&quot;b"/);
  assert.match(hostile, /id="hbg-a&quot;b-hour"/, 'the group label id is escaped too');
  assert.strictEqual(s.machineEscape(null), '');
  assert.strictEqual(s.machineEscape('<b>'), '&lt;b&gt;');
});

test('shared: the four request bodies and the deny path are built once, and carry only what the route wants', () => {
  const s = modelsTab.loadSharedBuilders();
  const plainv = (value) => JSON.parse(JSON.stringify(value));
  assert.deepStrictEqual(plainv(s.hubBridgeTrustBody('box-1', 'never')), { machines: { 'box-1': 'never' } });
  assert.deepStrictEqual(plainv(s.hubBridgeTrustAllBody(true)), { default: 'always' });
  assert.deepStrictEqual(plainv(s.hubBridgeTrustAllBody(false)), { default: 'ask' });
  // The ask's OWN machine/session/tier is what is granted, so a stale card can never grant the wrong
  // session — and the card's id is only a fallback for an ask that named no machine. The KEY then
  // decides scope ('*' = every session of that machine) and duration (ttlSec, or always with no ttl).
  const row = { machineId: 'box-1', callerSessionId: 'caller-session-fixture', tier: 'exec' };
  assert.deepStrictEqual(plainv(s.hubBridgeGrantBody(row, 'box-9', 'session-hour')),
    { machineId: 'box-1', callerSessionId: 'caller-session-fixture', tier: 'exec', ttlSec: 3600 });
  assert.deepStrictEqual(plainv(s.hubBridgeGrantBody(row, 'box-9', 'machine-hour')),
    { machineId: 'box-1', callerSessionId: '*', tier: 'exec', ttlSec: 3600 });
  assert.deepStrictEqual(plainv(s.hubBridgeGrantBody(row, 'box-9', 'session-always')),
    { machineId: 'box-1', callerSessionId: 'caller-session-fixture', tier: 'exec', always: true });
  assert.deepStrictEqual(plainv(s.hubBridgeGrantBody(row, 'box-9', 'machine-always')),
    { machineId: 'box-1', callerSessionId: '*', tier: 'exec', always: true });
  assert.deepStrictEqual(plainv(s.hubBridgeGrantBody({ callerSessionId: 'caller-session-fixture', tier: 'exec' }, 'box-9', 'session-hour')),
    { machineId: 'box-9', callerSessionId: 'caller-session-fixture', tier: 'exec', ttlSec: 3600 }, 'the card id is the fallback');
  // An unknown or missing key is the narrowest grant: a stale button can never widen a permission.
  for (const key of ['', null, undefined, 'nonsense']) {
    assert.deepStrictEqual(plainv(s.hubBridgeGrantBody(row, 'box-9', key)),
      { machineId: 'box-1', callerSessionId: 'caller-session-fixture', tier: 'exec', ttlSec: 3600 }, String(key));
  }
  // Every answer is a POST to the grants route — none writes trust.
  for (const key of ['session-hour', 'machine-hour', 'session-always', 'machine-always']) {
    const call = s.hubBridgeAnswerCall(row, 'box-9', key);
    assert.strictEqual(call[0], '/api/hub-bridge/grants', key);
    assert.strictEqual(call[1].method, 'POST', key);
    assert.deepStrictEqual(plainv(call[1].body), plainv(s.hubBridgeGrantBody(row, 'box-9', key)), key);
  }
  assert.deepStrictEqual(plainv(s.hubBridgeRevokeBody('box-1', 'abcd1234ef', 'read')),
    { machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read' });
  assert.deepStrictEqual(plainv(s.hubBridgeRevokeBody('box-1', '*', 'read')),
    { machineId: 'box-1', callerSessionId: '*', tier: 'read' }, "a machine row revokes with '*'");
  assert.strictEqual(s.hubBridgeDenyPath('ask 1/2'), '/api/hub-bridge/pending/ask%201%2F2/deny');
  assert.strictEqual(s.HUB_BRIDGE_TRUST_HOOK, '[data-hub-bridge-trust], [data-hub-bridge-trust-all]');
  assert.strictEqual(s.HUB_BRIDGE_ACTION_HOOK, '[data-hub-bridge]');
  // And the markup really carries those hooks: four allow keys + deny on an ask, revoke on a grant.
  const rows = s.machinePendingRowHtml({ id: 'ask-1', tier: 'exec', op: 'exec' })
    + s.machineGrantRowHtml({ machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read', expiresAt: S.NOW }, S.NOW);
  assert.strictEqual((rows.match(/data-hub-bridge="allow"/g) || []).length, 4);
  assert.strictEqual((rows.match(/data-hub-bridge="deny"/g) || []).length, 1);
  assert.strictEqual((rows.match(/data-hub-bridge="revoke"/g) || []).length, 1);
});

test('a grant row says "all sessions" / "always" where they apply, and Revoke carries the row\'s own id', () => {
  const s = modelsTab.loadSharedBuilders();
  const hourSession = s.machineGrantRowHtml({ machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read', expiresAt: S.NOW + 45 * 60 * 1000 }, S.NOW);
  assert.match(hourSession, /<span class="mpc-access-text">read · abcd1234 · 45m left<\/span>/);
  const hourMachine = s.machineGrantRowHtml({ machineId: 'box-1', callerSessionId: '*', tier: 'exec', expiresAt: S.NOW + 60 * 1000 }, S.NOW);
  assert.match(hourMachine, /<span class="mpc-access-text">exec · all sessions · 1m left<\/span>/);
  const alwaysSession = s.machineGrantRowHtml({ machineId: 'box-1', callerSessionId: 'abcd1234ef', tier: 'read', always: true, expiresAt: null }, S.NOW);
  assert.match(alwaysSession, /<span class="mpc-access-text">read · abcd1234 · always<\/span>/);
  const alwaysMachine = s.machineGrantRowHtml({ machineId: 'box-1', callerSessionId: '*', tier: 'browser', always: true, expiresAt: null }, S.NOW);
  assert.match(alwaysMachine, /<span class="mpc-access-text">browser · all sessions · always<\/span>/);
  // The revoke path is unchanged: the row's own (machine, session, tier), '*' included.
  assert.match(alwaysMachine, /data-hub-bridge="revoke" data-machine-id="box-1" data-session-id="\*" data-tier="browser">Revoke<\/button>/);
});

test('shared: both pages call the shared builders instead of carrying their own copy', () => {
  // The point of the move: no page may re-implement these. A grep pin is enough — the behaviour is
  // pinned above, and the two page specs cover the wiring.
  const PHONE_APP_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'app.js'), 'utf8');
  for (const source of [S.PAGE_SOURCE, PHONE_APP_SOURCE]) {
    assert.match(source, /machineAccessBlockHtml\(/);
    assert.match(source, /hubBridgeBannerHtml\(/);
    assert.match(source, /machineEffectiveTrust\(/);
    assert.doesNotMatch(source, /This session on /, 'the banner sentence lives in ONE place');
    assert.doesNotMatch(source, /data-hub-bridge="always"/, 'the always action is gone from every surface');
  }
  assert.doesNotMatch(S.PAGE_SOURCE, /function machinesPageBannerText|function machinesPageTrustOptions/);
});

// ── input ownership (split followup) ──────────────────────────────────────────────────────────
// The mechanical split moved the directory walk into init/01.js, where the read is
// `walk(path.join(S.ROOT, 'public'))` filtered by `\.(js|html|css)$`. `S.ROOT` is a load-time property
// of the state object, so tools/test-impact-graph.js cannot resolve the walk and the result cache
// cannot track the other files read by the walk. The entry declares the walk's
// directory pattern. This contract derives the root, the extension filter and every literal product
// read from the ACTUAL emitted readers — never a canned list — and proves the declaration keeps every
// present AND future nested public file inside the logical entry's own input digest.
test('input ownership: the logical entry declares the public/ walk its readers perform', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');

  const { frontendReadSites } = require('../../helpers/frontend-read-sites');

  const testsDir = S.__dirname;                                   // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  const fragment = 'machines-page.test';
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const readerRels = [`${fragment}.js`, `${fragment}/parts/01-models-tab.js`, `${fragment}/init/01.js`,
    `${fragment}/init/02.js`, `${fragment}/init/03.js`, `${fragment}/init/04.js`, `${fragment}/state.js`];
  const readerRepoRels = readerRels.map((rel) => `packages/ctm/tests/${rel}`);
  const sourceOf = new Map(readerRels.map((rel) => [rel, fsMod.readFileSync(pathMod.join(testsDir, rel), 'utf8')]));
  const toRepo = (baseDir, rel) => pathMod.posix.normalize(pathMod.relative(repoRoot, pathMod.resolve(baseDir, rel)));
  const anchorDir = (anchor) => (anchor === 'ROOT' ? pathMod.dirname(testsDir) : testsDir);

  // --- the walk root and the extension filter, read out of the readers' own AST ----------------
  const visitAst = (node, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) visitAst(child, visit);
    }
  };
  const resolveReaddir = (fnNode) => {
    let found = false;
    visitAst(fnNode, (inner) => {
      if (inner.type === 'CallExpression' && inner.callee.type === 'MemberExpression' && !inner.callee.computed
        && inner.callee.property.name === 'readdirSync') found = true;
    });
    return found;
  };
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  // `path.join(<S.anchor>, ...segments)` -> { anchor, segments, dynamicArgs } | null
  const anchoredJoin = (node, pathNames, anchors) => {
    if (!node || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return null;
    if (node.callee.property.name !== 'join' || node.callee.object.type !== 'Identifier' || !pathNames.has(node.callee.object.name)) return null;
    const [anchor, ...rest] = node.arguments;
    if (!anchor || anchor.type !== 'MemberExpression' || anchor.computed) return null;
    if (anchor.object.type !== 'Identifier' || anchor.object.name !== 'S' || !anchors.has(anchor.property.name)) return null;
    const segments = [];
    const dynamicArgs = [];
    for (const argument of rest) {
      if (argument.type === 'Literal' && typeof argument.value === 'string') segments.push(argument.value);
      else if (argument.type === 'Identifier') dynamicArgs.push(argument.name);
      else dynamicArgs.push(null);
    }
    return { anchor: anchor.property.name, segments, dynamicArgs };
  };

  const literalReads = new Set();
  const literalReadsByReader = new Map();
  const addLiteralRead = (reader, target) => {
    literalReads.add(target);
    if (!literalReadsByReader.has(reader)) literalReadsByReader.set(reader, new Set());
    literalReadsByReader.get(reader).add(target);
  };
  const walkRoots = new Map();
  const walkExtensions = new Map();
  const unresolvedWalkReads = [];
  for (const [rel, source] of sourceOf) {
    const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    const fsAliases = new Set();
    const pathAliases = new Set();
    const localWalk = new Set();
    const loopArrays = new Map();
    visitAst(ast, (node) => {
      const fsAlias = moduleAlias(node, 'node:fs');
      if (fsAlias) fsAliases.add(fsAlias);
      const fsAlias2 = moduleAlias(node, 'fs');
      if (fsAlias2) fsAliases.add(fsAlias2);
      const pathAlias = moduleAlias(node, 'node:path');
      if (pathAlias) pathAliases.add(pathAlias);
      const pathAlias2 = moduleAlias(node, 'path');
      if (pathAlias2) pathAliases.add(pathAlias2);
      // `const walk = (dir) => ...` — only a function that itself readdirSync-s is the recursive reader
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
        && (node.init && (node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression'))
        && resolveReaddir(node.init)) {
        localWalk.add(node.id.name);
        // Read the actual name predicate inside this recursive reader, not other regexes in the file.
        visitAst(node.init, (inner) => {
          if (inner.type !== 'CallExpression' || inner.callee.type !== 'MemberExpression'
            || inner.callee.property.name !== 'test' || !inner.callee.object.regex) return;
          const argument = inner.arguments[0];
          if (!argument || argument.type !== 'MemberExpression' || argument.property.name !== 'name') return;
          const match = /^\\\.\(([^)]+)\)\$$/.exec(inner.callee.object.regex.pattern);
          assert.ok(match, 'the recursive reader must have a literal extension predicate');
          walkExtensions.set(rel, new Set(match[1].split('|')));
        });
      }
      if (node.type === 'ForOfStatement' && node.left.type === 'VariableDeclaration' && node.right.type === 'ArrayExpression'
        && node.right.elements.length > 0 && node.right.elements.every((element) => element && element.type === 'Literal' && typeof element.value === 'string')) {
        const declared = node.left.declarations[0];
        if (declared && declared.id.type === 'Identifier') loopArrays.set(declared.id.name, node.right.elements.map((element) => element.value));
      }
    });
    const sourceRead = frontendReadSites(ast, { filename: pathMod.join(testsDir, rel), repoRoot });
    visitAst(ast, (node) => {
      if (node.type !== 'CallExpression') return;
      const reader = sourceRead(node);
      if (reader) {
        const join = anchoredJoin(reader.argument, pathAliases, new Set(['ROOT', '__dirname']));
        assert.ok(join && join.dynamicArgs.length === 0, `${rel} captures one literal anchored product path`);
        addLiteralRead(rel, toRepo(anchorDir(join.anchor), pathMod.posix.join(...join.segments)));
        return;
      }
      // `fs.readFileSync(path.join(S.ROOT, ...))`
      if (node.callee.type === 'MemberExpression' && !node.callee.computed
        && node.callee.property.name === 'readFileSync' && node.callee.object.type === 'Identifier' && fsAliases.has(node.callee.object.name)) {
        const join = anchoredJoin(node.arguments[0], pathAliases, new Set(['ROOT', '__dirname']));
        if (!join) return;                                            // a temp-dir/fixture read: never a product input
        if (join.dynamicArgs.length === 0) { addLiteralRead(rel, toRepo(anchorDir(join.anchor), pathMod.posix.join(...join.segments))); return; }
        const candidates = join.dynamicArgs.map((name) => loopArrays.get(name));
        if (candidates.some((elements) => !elements)) { unresolvedWalkReads.push(`${rel}: ${join.segments.join('/')}`); return; }
        for (const elements of candidates) for (const element of elements) addLiteralRead(rel, toRepo(anchorDir(join.anchor), pathMod.posix.join(...join.segments, element)));
        return;
      }
      // `walk(path.join(S.ROOT, 'public'))` — the recursive directory read
      if (node.callee.type === 'Identifier' && localWalk.has(node.callee.name)) {
        const join = anchoredJoin(node.arguments[0], pathAliases, new Set(['ROOT', '__dirname']));
        if (!join) {
          // a recursive `walk(full)` on a loop variable is the same read, already captured by the root
          if (node.arguments[0] && node.arguments[0].type === 'CallExpression') unresolvedWalkReads.push(`${rel}: walk(<dynamic>)`);
          return;
        }
        if (join.dynamicArgs.length > 0) { unresolvedWalkReads.push(`${rel}: walk(${join.segments.join('/')})`); return; }
        walkRoots.set(rel, toRepo(anchorDir(join.anchor), pathMod.posix.join(...join.segments)));
      }
    });
  }

  const walkReaders = [...walkRoots.keys()].sort();
  assert.deepStrictEqual(unresolvedWalkReads, [], 'every product read must resolve to literal path segments');
  assert.equal(walkReaders.length, 1, `exactly one emitted reader performs the recursive public walk (got ${walkReaders.join(', ') || 'none'})`);
  const walkReader = walkReaders[0];
  const walkRoot = walkRoots.get(walkReader);                        // e.g. packages/ctm/public
  const extensions = [...walkExtensions.get(walkReader)].sort();
  assert.deepStrictEqual(extensions, ['css', 'html', 'js'], 'the walk reads exactly the js/html/css files');
  assert.ok(literalReads.size >= 5, 'the readers also perform literal product reads');

  // --- what the logical entry + its readers actually declare ----------------------------------
  const declaredPatterns = [];
  const declaredPerReader = new Map();
  for (const rel of readerRels) {
    const globs = digestLib.parseDeclaredInputsFromText(pathMod.join(testsDir, rel), sourceOf.get(rel))
      .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs)));
    declaredPerReader.set(rel, globs);
    declaredPatterns.push(...globs);
  }
  assert.ok(declaredPatterns.length > 0, 'the readers must declare their product inputs');
  assert.ok(declaredPerReader.get(`${fragment}/init/01.js`).length > 0,
    'the PHYSICAL reader that performs the walk must carry its own declaration');
  const covered = (repoRel) => declaredPatterns.some((pattern) => graphLib.globRe(pattern).test(repoRel));
  for (const [reader, targets] of literalReadsByReader) {
    for (const target of targets) assert.ok(declaredPerReader.get(reader).some((pattern) => graphLib.globRe(pattern).test(target)),
      `${reader} must declare its own read of ${target}`);
  }
  const entryCovers = (target) => declaredPerReader.get(`${fragment}.js`).some((pattern) => graphLib.globRe(pattern).test(target));

  // The walk never leaves its root, so no declaration may claim a path outside it.
  for (const pattern of declaredPatterns) {
    assert.ok(pattern.startsWith(`${walkRoot}/`), `${pattern} must live under ${walkRoot}/`);
  }
  for (const target of literalReads) {
    assert.ok(target.startsWith(`${walkRoot}/`), `${target} must live under ${walkRoot}/`);
  }

  // --- present AND future coverage ------------------------------------------------------------
  const futureTargets = [];
  for (const extension of extensions) {
    futureTargets.push(`${walkRoot}/__future_${extension}.${extension}`);              // NEW file, public/ root
    futureTargets.push(`${walkRoot}/js/app/__future_nested_panel.${extension}`);       // NEW file, nested
    futureTargets.push(`${walkRoot}/m/deep/__future_deep_sheet.${extension}`);         // NEW file, deeper
  }
  for (const target of [...literalReads, ...futureTargets]) {
    assert.ok(covered(target), `the declaration must cover ${target}`);
    assert.ok(entryCovers(target), `the logical entry must declare ${target}`);
  }
  const excluded = [`${walkRoot}/js/app/__future_panel.js.map`, `${walkRoot}/notes.md`,
    `${walkRoot}/js/app/__future_panel.jsx`, 'packages/ctm/lib/__future_outside_public.js',
    'packages/ctm/server.js'];
  for (const target of excluded) assert.ok(!covered(target), `the declaration must not claim ${target}`);

  // --- result-cache + selection probe on a bounded in-memory graph -----------------------------
  // Every identity is synthetic: the probe never reads a product file, only the readers' own bytes.
  const targets = [...new Set([...literalReads, ...futureTargets])].sort();
  const exactDeclarations = declaredPatterns.filter((pattern) => !/[*?[\]]/.test(pattern));
  // Repo-relative keys: every digest row and every declared-input parse addresses the tree that way.
  const world = new Map([...sourceOf].map(([rel, text]) => [`packages/ctm/tests/${rel}`, text]));
  assert.ok(declaredPatterns.includes(`${walkRoot}/js/index/**`), 'the readers must declare the split pin (ledger)');
  for (const rel of [...targets, ...exactDeclarations, `${walkRoot}/js/index/**`]) world.set(rel, `synthetic-input:${rel}`); // + the split pin: a glob, not a file
  const controlRel = 'packages/ctm/api-prompts.js';
  world.set(controlRel, `synthetic-input:${controlRel}`);
  const readText = (rel) => {
    const text = world.get(rel);
    if (text === undefined) throw new Error(`unexpected digest read: ${rel}`);
    return text;
  };
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(readerRepoRels)]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: new Map([...map].map(([rel, text]) => [rel, crypto.createHash('sha256').update(text).digest('hex')])),
    readText,
    assetDigestFor: () => 'fixed-asset-digest', // held fixed: only declared input shas may move the digest
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  assert.ok(world.get('packages/ctm/tests/machines-page.test/init/01.js').length > 0,
    'the readers\' own bytes are the probe\'s only real input');
  for (const target of targets) {
    const mutated = new Map(world);
    mutated.set(target, `${world.get(target)}\n// ownership mutation\n`);
    assert.notStrictEqual(digestOf(mutated), base, `${target} must move the logical entry's input digest`);
  }
  const controlMutated = new Map(world);
  controlMutated.set(controlRel, `${world.get(controlRel)}\n// control mutation\n`);
  assert.strictEqual(digestOf(controlMutated), base, 'an unrelated tracked file must not move the digest');

  // The same identities must select the logical entry through the canonical selection API.
  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(readerRepoRels), {
    blobShaOf: new Map([...world].map(([rel, text]) => [rel, crypto.createHash('sha256').update(text).digest('hex')])), readText,
  }).map(([rel]) => rel));
  const selectGraph = {
    edges: new Map([[entryRel, new Set(readerRepoRels)]]),
    reverse: new Map(readerRepoRels.map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, new Set(declaredTargets)]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(),
    execReverse: new Map(),
    dynamicCounts: new Map(),
  };
  for (const target of targets) {
    const hit = graphLib.selectTests(selectGraph, [target], { tests: [entryRel] });
    assert.ok(hit.selected.has(entryRel), `${target} must select the logical entry`);
    assert.deepStrictEqual(hit.unmapped, [], `${target} must be a known graph input`);
  }
  assert.equal(graphLib.selectTests(selectGraph, [controlRel], { tests: [entryRel] }).selected.has(entryRel), false);
});

test('both page files SHRANK below their frozen ceilings — the flow is shared, not copied in', () => {
  // Literal segments per file (`== wc -l`): the input-ownership contract above resolves `path.join(S.ROOT, …)`.
  const pageLines = fs.readFileSync(path.join(S.ROOT, 'public/js/app/machines-page.js'), 'utf8').split('\n').length - 1;
  const phoneLines = fs.readFileSync(path.join(S.ROOT, 'public/m/machines.js'), 'utf8').split('\n').length - 1;
  assert.ok(pageLines < 2553 && phoneLines < 2144, 'both shrank: machines-page.js ' + pageLines + ' (< 2553), m/machines.js ' + phoneLines + ' (< 2144)');
});
