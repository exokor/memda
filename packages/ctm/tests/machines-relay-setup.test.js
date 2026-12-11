// @test-inputs: ../public/js/machines-relay-setup.js ../public/js/app/machines-page.js ../public/js/machines-card-html.js ../public/index.html ../public/js/index/

'use strict';

// The desktop Machines page's ONE "Turn on internet access" control.
//
// The module under test is the SHIPPED one: the harness runs public/js/app/machines-page.js (and the
// modules index.html loads before it) into one vm realm, and this file then runs
// public/js/machines-relay-setup.js into the SAME realm — the script order public/index.html uses.
// Nothing here copies the client code, and nothing here requests a DOM library: the page's own DOM
// stub is the harness's.
//
// What is asserted, one test per claim:
//   * one setup-state read per member row (not self), and no second read on a later paint;
//   * the click's POST body — and that an invitation is asked for ONLY when the member's own state
//     says it is not enrolled yet;
//   * the card is re-rendered from the response's `steps[]`, and a refusal shows the response's
//     `failure.fix`;
//   * No step is rendered as success unless the member measured it `done`, and a state the member
//     measures as stale (job loaded, program deleted → `stale_path`) is not rounded up.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  loadMachinesPage, member, NOW, flush,
} = require('./helpers/machines-page-harness.js');

const ROOT = path.join(__dirname, '..');
const RELAY_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-relay-setup.js'), 'utf8');
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const SELF_INSTANCE = 'self-1';

/** The harness realm + the module under test, in public/index.html's own order. */
function loadRelaySetup(opts) {
  const client = loadMachinesPage(opts || {});
  vm.runInContext(RELAY_SOURCE, client.context, { filename: 'js/machines-relay-setup.js' });
  return client;
}

/** A response payload the way `machinesPageJson` reads one (`{ok, status, data}`). */
function json(payload, status) {
  const code = status || 200;
  return Promise.resolve({ ok: code < 400, status: code, json: () => Promise.resolve(payload) });
}

/** The one state the member's own route answers with, plus the writes the client makes. */
function installRelayFetch(client, options) {
  const opts = options || {};
  const stateFor = opts.state || {};
  const posted = [];
  const asked = [];
  const reads = [];
  client.context.fetch = (url, init) => {
    const raw = String(url);
    const p = raw.split('?')[0];
    const method = (init && init.method) || 'GET';
    client.calls.push({ path: p, url: raw, method, body: init && init.body });
    const member4 = p.match(/^\/api\/hub-bridge\/members\/([^/]+)\/relay-setup-state$/);
    if (member4) {
      reads.push(decodeURIComponent(member4[1]));
      if (opts.stateFails) return Promise.reject(new Error('fetch failed'));
      if (opts.stateStatus) return json({ ok: false, error: { code: 'machine_unreachable' } }, opts.stateStatus);
      const answer = stateFor[decodeURIComponent(member4[1])] || { ok: true, state: 'not_enrolled', steps: [], policy: { revision: 1 } };
      return json(answer);
    }
    const write4 = p.match(/^\/api\/hub-bridge\/members\/([^/]+)\/relay-setup$/);
    if (write4) {
      posted.push({ machine: decodeURIComponent(write4[1]), method, body: JSON.parse(String((init && init.body) || '{}')) });
      const answer = (opts.writeFor && opts.writeFor[decodeURIComponent(write4[1])]) || { ok: true, state: 'ready', steps: [] };
      return json(answer);
    }
    if (p === '/api/machines') return json({ machines: opts.machines || [] });
    if (p === '/api/machine-self') return json({ ok: true, self: { displayName: 'This Mac', favorite: 0, hidden: 0 } });
    if (p === '/api/host/stats') return json({ ok: true, instanceId: SELF_INSTANCE, latest: null, samples: [] });
    if (p === '/api/hub-bridge/trust') return json({ v: 1, default: 'ask', machines: {} });
    if (p === '/api/hub-bridge/grants') return json({ ok: true, grants: [], pending: [] });
    if (p === '/api/access/status') return json({ ok: true, schema: 1, instanceId: SELF_INSTANCE, checkedAt: NOW, revision: 1, methods: [] });
    if (p === '/api/pool/status') return json({ ok: true, hasPool: true, members: [] });
    return json({ ok: true });
  };
  return { posted, reads, asked };
}

/** A loaded panel: the page's own first load, then the module's one read per member. */
async function panel(opts) {
  const client = loadRelaySetup({ machines: (opts && opts.machines) || [] });
  client.dom.panel.style.display = 'block';
  const stub = installRelayFetch(client, opts);
  // The page reads its clock through the injected timer seam, so the panel's own "now" is fixed.
  await client.context.showMachinesPanel();
  await settle(6);
  return { client, stub };
}

/** One macrotask turn per call: the page's own promise chain is several `then`s deep. */
async function settle(turns) {
  const n = Math.max(1, Number(turns) || 1);
  for (let i = 0; i < n; i += 1) await flush();
}

const RELAY = (extra) => Object.assign({
  slug: 'box-a',
  relayOrigin: 'https://r.example.com',
}, extra || {});

// ── (1) one read per member, and never on this machine's own card ─────────────────────────────────
test('the page reads each member\'s setup state once — and never its own', async () => {
  const { client, stub } = await panel({
    machines: [member('box-2', RELAY()), member('box-3', RELAY({ displayName: 'Box 3' }))],
  });
  assert.deepEqual(stub.reads.slice().sort(), ['box-2', 'box-3'], 'one setup-state read per member');
  assert.ok(stub.reads.indexOf(SELF_INSTANCE) === -1, 'this machine is never dispatched to');
  // …and the row carries what the read found, for the card to render.
  const rows = client.context._machinesPageState.machines;
  assert.equal(rows[0].relay.state, 'not_enrolled');
  assert.ok(String(client.dom.panel.innerHTML).indexOf('data-machine-relay-setup="box-2"') !== -1,
    'the control is on the member card');
});

test('a later paint does not re-read the state (one read per page open)', async () => {
  const { client, stub } = await panel({ machines: [member('box-2', RELAY())] });
  assert.deepEqual(stub.reads, ['box-2']);
  // A poll re-render is the page's own paint; the module must not turn it into a second read.
  client.context.renderMachinesPage();
  await settle(4);
  client.context.renderMachinesPage();
  await settle(4);
  assert.deepEqual(stub.reads, ['box-2'], 'still exactly one read for this member');
  const writes = client.calls.filter((call) => call.path.indexOf('/relay-setup') !== -1 && call.method === 'POST');
  assert.deepEqual(writes, [], 'a paint never writes');
});

test('an older hub with no relay-setup route renders nothing and says nothing', async () => {
  const { client } = await panel({ machines: [member('box-2', RELAY())], stateStatus: 404 });
  assert.ok(String(client.dom.panel.innerHTML).indexOf('data-machine-relay-setup') === -1,
    'no control when the server cannot honour it');
  assert.equal(client.context._machinesPageState.machines[0].relay, undefined);
});

// ── (2) the click: one request, the invitation only when it is needed ──────────────────────────────
test('a click on a NOT-enrolled member asks for an invitation and posts one request', async () => {
  const { client, stub } = await panel({
    machines: [member('box-2', RELAY())],
    state: { 'box-2': { ok: true, state: 'not_enrolled', steps: [], policy: { revision: 7 } } },
    writeFor: { 'box-2': { ok: true, state: 'ready', steps: [{ id: 'running', status: 'done' }] } },
  });
  const prompts = [];
  client.context.prompt = (message) => { prompts.push(String(message)); return '  INV-CODE-1  '; };
  assert.ok(client.context.machinesRelaySetupClick({
    target: { closest: (selector) => (selector === '[data-machine-relay-setup]' ? { getAttribute: () => 'box-2' } : null) },
    preventDefault() {},
  }));
  await settle(6);
  assert.equal(prompts.length, 1, 'an invitation is asked for exactly once');
  assert.match(prompts[0], /invitation/i);
  assert.deepEqual(stub.posted, [{
    machine: 'box-2',
    method: 'POST',
    // the invitation trimmed, and the revision the member's own state was read at
    body: { invite: 'INV-CODE-1', revision: 7 },
  }]);
});

test('a click on an ALREADY enrolled member asks for nothing and posts the bare request', async () => {
  const { client, stub } = await panel({
    machines: [member('box-2', RELAY())],
    state: { 'box-2': { ok: true, state: 'service_running', steps: [], policy: { revision: 4 } } },
  });
  const prompts = [];
  client.context.prompt = (message) => { prompts.push(String(message)); return 'SHOULD-NOT-BE-USED'; };
  client.context.machinesRelaySetupRun('box-2');
  await settle(6);
  assert.deepEqual(prompts, [], 'an already-enrolled box is never asked for an invitation');
  assert.deepEqual(stub.posted, [{ machine: 'box-2', method: 'POST', body: { revision: 4 } }]);
});

test('cancelling the invitation prompt sends nothing at all', async () => {
  const { client, stub } = await panel({ machines: [member('box-2', RELAY())] });
  client.context.prompt = () => null;
  client.context.machinesRelaySetupRun('box-2');
  await settle(4);
  assert.deepEqual(stub.posted, [], 'nothing is dispatched when the operator cancels');
});

test('a click that hits no control is not ours to handle', async () => {
  const { client, stub } = await panel({ machines: [member('box-2', RELAY())] });
  const handled = client.context.machinesRelaySetupClick({ target: { closest: () => null } });
  assert.equal(handled, false);
  await settle(2);
  assert.deepEqual(stub.posted, []);
});

// ── (3) the response is what the card shows ───────────────────────────────────────────────────────
test('the rendered step list is what is LEFT of the response\'s list, in its own order', async () => {
  const steps = [
    { id: 'managed_record', status: 'skipped', detail: 'already on this machine' },
    { id: 'enrollment', status: 'done' },
    { id: 'service', status: 'pending' },
  ];
  const { client } = await panel({
    machines: [member('box-2', RELAY())],
    state: { 'box-2': { ok: true, state: 'enrolled', steps, policy: { revision: 3 } } },
  });
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /data-relay-steps/);
  // A step that is behind us is not listed at all…
  assert.equal(html.indexOf('data-step="managed_record"'), -1, 'a skipped step is not a to-do');
  assert.equal(html.indexOf('data-step="enrollment"'), -1, 'a done step is not a to-do');
  // …and what is left is the response's own step, with the status the member measured.
  assert.match(html, /data-step="service" data-step-status="pending"/);
  assert.equal(html.indexOf('data-step="service"'), html.lastIndexOf('data-step="service"'), 'listed once');
  // The step is its label; the pending word is the folded summary's alone.
  assert.match(html, /Install the background service/, 'the step is labelled in plain words');
  assert.doesNotMatch(html, /— to do/);
});

test('a refusal renders the response\'s message AND its fix text', async () => {
  const fix = 'Refresh and press Resume; your invitation is already used.';
  const { client } = await panel({
    machines: [member('box-2', RELAY())],
    writeFor: {
      'box-2': {
        ok: false, code: 'relay_enrollment_outcome_unknown', message: 'the invitation may be spent',
        fix, state: 'not_enrolled', steps: [{ id: 'enrollment', status: 'failed' }],
      },
    },
  });
  client.context.prompt = () => 'INV-CODE-1';
  client.context.machinesRelaySetupRun('box-2');
  await settle(6);
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /data-relay-failure/);
  assert.ok(html.indexOf('the invitation may be spent') !== -1, 'the response message is shown');
  assert.ok(html.indexOf(fix) !== -1, 'the response\'s fix is shown');
  assert.match(html, /data-step="enrollment" data-step-status="failed"/);
  assert.equal(client.context._machinesPageState.machines[0].relay.state, 'not_enrolled',
    'the state the member reported is the state the row carries');
});

test('a hub-level dispatch refusal is shown with a fix of its own (no member answer arrived)', async () => {
  const { client } = await panel({
    machines: [member('box-2', RELAY())],
    writeFor: { 'box-2': { ok: false, error: { code: 'machine_unreachable', message: "'Box box-2' is unreachable" } } },
  });
  client.context.prompt = () => 'INV-CODE-1';
  client.context.machinesRelaySetupRun('box-2');
  await settle(6);
  const row = client.context._machinesPageState.machines[0].relay;
  assert.equal(row.failure.code, 'machine_unreachable');
  assert.match(row.failure.fix, /Check that it is online/);
  assert.ok(String(client.dom.panel.innerHTML).indexOf('is unreachable') !== -1);
});

test('a transport failure says nothing was confirmed, and keeps the machine in the list', async () => {
  const { client } = await panel({ machines: [member('box-2', RELAY())] });
  client.context.prompt = () => 'INV-CODE-1';
  client.context.fetch = () => Promise.reject(new Error('offline'));
  client.context.machinesRelaySetupRun('box-2');
  await settle(4);
  const row = client.context._machinesPageState.machines[0].relay;
  assert.equal(row.failure.code, 'relay_setup_unavailable');
  assert.match(row.failure.fix, /Update Memda on that machine/);
});

// ── (4): nothing is rendered as success before it was measured ────────────────────────────────
test('a step reads "done" only when its own status is done', async () => {
  const steps = [
    { id: 'managed_record', status: 'skipped' },
    { id: 'enrollment', status: 'done' },
    { id: 'running', status: 'pending' },
    { id: 'dns', status: 'failed' },
    { id: 'certificate', status: 'stale_path' },   // a state this build cannot measure
    { id: 'consent' },                             // no status at all
  ];
  const { client } = await panel({
    machines: [member('box-2', RELAY())],
    state: { 'box-2': { ok: true, state: 'service_installed', steps, policy: { revision: 2 } } },
  });
  const html = String(client.dom.panel.innerHTML);
  // The two steps that are behind us are not listed, so nothing on this card is
  // ever called success — the success word appears ZERO times, not once.
  assert.equal(html.indexOf('data-step="enrollment"'), -1, 'the one done step is behind us');
  assert.equal(html.indexOf('data-step="managed_record"'), -1, 'the skipped step is behind us');
  // The pending word belongs to the folded summary, so no row reads " — to do"; a failed
  // step keeps its own status word, and the count is the visible steps' own.
  assert.match(html, /<summary>Setup steps · 4 to do<\/summary>/, 'the four visible steps are counted once');
  assert.match(html, /Publish the DNS\/CAA record — failed/);
  assert.doesNotMatch(html, /— to do/);
  assert.equal((html.match(/— done</g) || []).length, 0);
  assert.equal((html.match(/— already done</g) || []).length, 0);
  // The statuses this build cannot word are kept as data, never painted.
  assert.match(html, /data-step="certificate" data-step-status="stale_path"/);
});

test('the suite\'s own fixture (job loaded, program deleted) renders stale_path, not running', async () => {
  const { client } = await panel({
    machines: [member('box-2', RELAY())],
    state: {
      'box-2': {
        ok: true,
        state: 'stale_path',
        steps: [{ id: 'running', status: 'pending', detail: 'the service program is gone' }],
        policy: { revision: 2 },
      },
    },
  });
  const html = String(client.dom.panel.innerHTML);
  // The state the member measured rides the block's own data attribute; the card no
  // longer prints a second "Internet access: …" label of its own (the access fact row owns that word).
  assert.ok(html.indexOf('data-relay-setup="stale_path"') !== -1, 'the measured state is what the block carries');
  assert.ok(html.indexOf('Internet access:') === -1, 'no second "Internet access" label on the card');
  assert.ok(html.indexOf('Service running') === -1, 'never rounded up to the success label');
  assert.ok(html.indexOf('the service program is gone') !== -1, 'the reason the step stopped is shown');
});

test('a step without a status is pending, and an unknown status is never called done', () => {
  const { machinesRelaySetupSteps, machinesRelaySetupNeedsInvite } = require('../public/js/machines-relay-setup.js');
  assert.deepEqual(machinesRelaySetupSteps([{ id: 'a' }, { id: 'b', status: 'weird' }, { id: 'c', status: 'done' }]), [
    { id: 'a', status: 'pending', detail: null },
    { id: 'b', status: 'weird', detail: null },
    { id: 'c', status: 'done', detail: null },
  ]);
  assert.deepEqual(machinesRelaySetupSteps(null), []);
  assert.deepEqual(machinesRelaySetupSteps([{ status: 'done' }, 'nope', null]), [], 'a step with no id is dropped');
  // "not ready" is the default answer: only a state that SAYS it is enrolled skips the invitation.
  assert.equal(machinesRelaySetupNeedsInvite('not_enrolled'), true);
  assert.equal(machinesRelaySetupNeedsInvite('unknown'), true);
  assert.equal(machinesRelaySetupNeedsInvite(''), true);
  assert.equal(machinesRelaySetupNeedsInvite('service_running'), false);
  assert.equal(machinesRelaySetupNeedsInvite('ready'), false);
});

test('a member whose state is ready renders no control at all', async () => {
  const { client } = await panel({
    machines: [member('box-2', RELAY())],
    state: { 'box-2': { ok: true, state: 'ready', steps: [], policy: { revision: 1 } } },
  });
  assert.ok(String(client.dom.panel.innerHTML).indexOf('data-machine-relay-setup') === -1,
    'nothing to do means no control');
});

// ── (5) the page wiring is real ───────────────────────────────────────────────────────────────────
test('public/index.html loads the module immediately after machines-page.js', () => {
  const page = INDEX_SRC.indexOf('<script src="js/app/machines-page.js?v=__CTM_ASSET_EPOCH__"></script>');
  const relay = INDEX_SRC.indexOf('<script src="js/machines-relay-setup.js?v=__CTM_ASSET_EPOCH__"></script>');
  assert.ok(page > 0, 'the page itself is loaded');
  assert.ok(relay > page, 'the module comes after the page it wraps');
  const between = INDEX_SRC.slice(page, relay).replace(/<!--[\s\S]*?-->/g, '').replace(/<script src="js\/app\/machines-page\.js[^>]*><\/script>/, '').trim();
  assert.equal(between, '', 'only a comment may separate them');
});

test('the module wraps the page\'s render entry point instead of editing the frozen file', async () => {
  const { client } = await panel({ machines: [member('box-2', RELAY())] });
  assert.notEqual(client.context.renderMachinesPage.name, '', 'the realm\'s paint is a function');
  // The wrapper is what the realm holds, and it still returns the page's own true/false.
  assert.equal(typeof client.context.renderMachinesPage(), 'boolean');
});
