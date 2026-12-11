'use strict';

// Approve by id where the ask is CHECKED
//
// The bug this pins: the Machines page, the session-toolbar banner and the phone all POSTed
// /api/hub-bridge/grants to the page's OWN CTM, whose store the SERVING machine never reads — so an ask
// raised on a remote box could not be cleared from the page that showed it. The fix routes an ask
// row from the merged owner-ask view through POST /api/owner-asks/decide, the one route that forwards the
// owner's answer to the serving machine (lib/owner-asks-decide.js `_forwardToMachine`) — the same request
// shape the need-you inbox already posts (public/js/core/owner-asks-inbox.js `decideOwnerAsk`).
//
// The page realm is the real one: tests/helpers/machines-page-harness.js runs every classic script
// public/index.html loads, in that order, into a vm context, and this file then runs
// public/js/machine-remote-asks.js into the same realm — exactly where public/index.html's new <script>
// sits (immediately after machine-pool-shared.js, which resolves it at call time).
//
// @test-inputs: ../public/js/machine-remote-asks.js ../public/js/machine-pool-shared.js ../public/js/app/machines-page.js ../public/m/app.js ../public/js/core/owner-asks-inbox.js ../public/index.html

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const harness = require('./helpers/machines-page-harness.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const REMOTE_SOURCE = read('public/js/machine-remote-asks.js');
const remote = require('../public/js/machine-remote-asks.js');

const PAGE_SELF = 'ctm-laptop-example-3456';   // the page's own CTM — where a local grant lives
const REMOTE_MACHINE = 'ctm-box-serving-3456';              // the box that CHECKS the ask below
const REMOTE_ID = 'access:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const REMOTE_PENDING = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

/** The ask Box A raised, exactly as GET /api/owner-asks lists it. */
function remoteAsk(extra) {
  return Object.assign({
    id: REMOTE_ID,
    kind: 'access',
    machine: REMOTE_MACHINE,
    machineName: 'box-serving-2b',
    sessionId: '',
    sessionLabel: 'ux',
    title: 'ux wants to run commands on box-serving-2b',
    ref: {
      pendingId: REMOTE_PENDING,
      tier: 'exec',
      callerMachine: PAGE_SELF,
      callerSessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      lane: 'peer',
    },
    actions: ['allow', 'deny', 'open'],
  }, extra || {});
}

/** This box's OWN pending ask — the grant store's row, whose machineId is the CALLER. */
function localPendingRow(extra) {
  return Object.assign({
    id: 'ask-1',
    machineId: 'box-2',
    machineName: 'Box box-2',
    callerSessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    tier: 'exec',
    op: 'exec',
    summary: 'npm test',
    at: harness.NOW - 5000,
  }, extra || {});
}

/** The page's own realm: the harness's vm context + the module, in public/index.html's own order. */
function loadPage(opts) {
  const client = harness.loadMachinesPage(opts || {});
  vm.runInContext(REMOTE_SOURCE, client.context, { filename: 'machine-remote-asks.js' });
  return client;
}

/** The merged owner-ask view the need-you inbox holds — what the page reads for a REMOTE ask. */
function withMergedAsks(client, asks) {
  client.context.CtmOwnerAsks = { currentMerged: () => ({ asks: asks || [] }) };
  return client;
}

const postsTo = (client, path) => client.callsTo(path).filter((call) => call.method === 'POST');
const bodyOf = (call) => JSON.parse(String((call && call.body) || '{}'));

/** Drive the page's ONE delegated click listener, the way a real click on a rendered row does. */
function clickHook(client, attrs) {
  const node = {
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
  };
  client.dom.document.listeners.click[0]({ target: { closest: () => node }, stopPropagation() {} });
}

// ── The card lists the machine's OWN asks from the merged view ─────────────────────────────
test('a remote machine card lists its asks from GET /api/owner-asks under "Waiting on <machine>"', () => {
  const machine = harness.member(REMOTE_MACHINE, { displayName: 'box-serving-2b' });
  const client = withMergedAsks(loadPage({ machines: [machine] }), [
    remoteAsk(),
    remoteAsk({ id: 'access:other', machine: 'ctm-other-box-3456', machineName: 'other-box' }),
    { id: 'choice:9', kind: 'choice', machine: REMOTE_MACHINE, title: 'a menu, not an access ask' },
  ]);
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: harness.trustBody() },
    { ok: true, status: 200, data: harness.grantsBody() },
  );
  const html = client.context.machineCardHtml(machine, null);

  assert.match(html, /Waiting on <b>box-serving-2b<\/b>/, 'the section leads with the machine that is waiting');
  assert.match(html, /data-owner-ask-machine="ctm-box-serving-3456"/, 'the row names the machine that CHECKS it');
  assert.match(html, /data-owner-ask-id="access:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"/, 'and the ask id');
  assert.match(html, /data-remote-asks-machine="ctm-box-serving-3456"/, 'the section itself is keyed by that machine');
  assert.doesNotMatch(html, /ctm-other-box-3456/, "another machine's ask is never listed on this card");
  assert.doesNotMatch(html, /choice:9/, 'a non-access kind is not an access ask');

  // The pure rule behind it: kind 'access' AND machine === machineId.
  const rows = client.context.MachineRemoteAsks.remoteAsksFor(REMOTE_MACHINE, [
    remoteAsk(), { id: 'access:other', kind: 'access', machine: 'ctm-other-box-3456' },
  ]);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, REMOTE_ID);

  // A card with nothing waiting is byte-identical to the pre-change card: no empty section.
  const quiet = withMergedAsks(loadPage({ machines: [harness.member('box-9')] }), [remoteAsk()]);
  quiet.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: harness.trustBody() },
    { ok: true, status: 200, data: harness.grantsBody() },
  );
  assert.doesNotMatch(quiet.context.machineCardHtml(harness.member('box-9'), null), /hub-bridge-remote-asks/, 'no asks, no section');
});

// ── The local-store heading names the machine AND this box ───────────────────────────
test('the local-store grant heading reads "What <machine> may do on this box"', () => {
  const machine = harness.member(REMOTE_MACHINE, { displayName: 'box-serving-2b' });
  const client = withMergedAsks(loadPage({ machines: [machine] }), []);
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: harness.trustBody() },
    { ok: true, status: 200, data: harness.grantsBody() },
  );
  const html = client.context.machineCardHtml(machine, null);
  assert.match(html, /<div class="hub-bridge-local-grants" data-local-grants-for="box-serving-2b">What box-serving-2b may do on this box<\/div>/,
    'the heading says whose store the rows under it are');
  // The heading falls back to the id — never to an empty label — when the row carries no display name.
  assert.strictEqual(client.context.hubBridgeLocalGrantsHeadingHtml('', null),
    '<div class="hub-bridge-local-grants" data-local-grants-for="this machine">What this machine may do on this box</div>');
});

// ── Allow on a remote row reaches the machine that checks it ───────────────────────────────
test('Allow on a remote row POSTs /api/owner-asks/decide — never /api/hub-bridge/grants', async () => {
  const machine = harness.member(REMOTE_MACHINE, { displayName: 'box-serving-2b' });
  const client = withMergedAsks(loadPage({ machines: [machine] }), [remoteAsk()]);
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: harness.trustBody() },
    { ok: true, status: 200, data: harness.grantsBody() },
  );

  // The click a rendered row's own Allow button carries (the shared data hooks, no inline handler).
  clickHook(client, { 'data-hub-bridge': 'allow', 'data-pending-id': REMOTE_ID, 'data-grant': 'session-hour' });
  await harness.flush();
  await harness.flush();

  const decides = postsTo(client, '/api/owner-asks/decide');
  assert.strictEqual(decides.length, 1, 'exactly one decide POST');
  assert.deepStrictEqual(bodyOf(decides[0]), {
    id: REMOTE_ID,                 // 'access:' + the ask's own pending id
    machine: REMOTE_MACHINE,       // the SERVING machine — the box that checks the call
    decision: 'allow',
  }, 'the body: the ask\'s id and its serving machine, nothing re-typed');
  assert.strictEqual(postsTo(client, '/api/hub-bridge/grants').length, 0,
    'the page\'s own CTM store is never written for a remote ask');

  // "Always" is the same route, with the route's own durable flag.
  const always = withMergedAsks(loadPage({ machines: [machine] }), [remoteAsk()]);
  await always.context.machinesPageAccessAllow(REMOTE_MACHINE, REMOTE_ID, 'machine-always');
  assert.deepStrictEqual(bodyOf(postsTo(always, '/api/owner-asks/decide')[0]),
    { id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'allow', always: true });
  assert.strictEqual(postsTo(always, '/api/hub-bridge/grants').length, 0);

  // Deny reaches the same store, through the same route.
  const deny = withMergedAsks(loadPage({ machines: [machine] }), [remoteAsk()]);
  await deny.context.machinesPageAccessDeny(REMOTE_ID);
  assert.deepStrictEqual(bodyOf(postsTo(deny, '/api/owner-asks/decide')[0]),
    { id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'deny' });
  assert.strictEqual(postsTo(deny, '/api/hub-bridge/pending/' + REMOTE_PENDING + '/deny').length, 0,
    'a remote ask is not denied in the page\'s own pending store either');

  // And this box's OWN pending ask keeps the grant route exactly as it was (unchanged).
  const local = loadPage({ machines: [machine], grants: { grants: [], pending: [localPendingRow()] } });
  await local.context.showMachinesPanel();
  assert.strictEqual(await local.context.machinesPageAccessAllow('box-1', 'ask-1', 'session-hour'), true);
  const localPosts = postsTo(local, '/api/hub-bridge/grants');
  assert.strictEqual(localPosts.length, 1, 'a local pending row still writes the local store');
  assert.deepStrictEqual(bodyOf(localPosts[0]),
    { machineId: 'box-2', callerSessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', tier: 'exec', ttlSec: 3600 });
  assert.strictEqual(postsTo(local, '/api/owner-asks/decide').length, 0, 'and never reaches the decide route');
});

// ── The session-toolbar banner says the same thing, through the same route ────────────────
test('the banner\'s Allow/Deny for a remote refusal uses the same decide body', async () => {
  const machine = harness.member(REMOTE_MACHINE, { displayName: 'box-serving-2b' });
  const client = withMergedAsks(loadPage({ machines: [machine] }), [remoteAsk()]);
  client.context.machinesPageApplyAccess(
    { ok: true, status: 200, data: harness.trustBody() },
    { ok: true, status: 200, data: harness.grantsBody() },
  );

  // The banner's own hooks (machinesPageBannerAllow/Deny are what the delegated listener calls).
  await client.context.machinesPageBannerAllow(REMOTE_ID, 'session-hour');
  assert.deepStrictEqual(bodyOf(postsTo(client, '/api/owner-asks/decide')[0]), {
    id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'allow',
  }, 'the banner approves where the ask is checked');
  await client.context.machinesPageBannerDeny(REMOTE_ID);
  assert.deepStrictEqual(bodyOf(postsTo(client, '/api/owner-asks/decide')[1]), {
    id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'deny',
  });
  assert.strictEqual(postsTo(client, '/api/hub-bridge/grants').length, 0);
  assert.strictEqual(client.callsTo('/api/hub-bridge/pending/' + REMOTE_PENDING + '/deny').length, 0);
});

// ── The decide body is the inbox's own request shape ───────────────────────────────────────
test('the body is the one the need-you inbox posts — machine/id/decision (+ttlSec/always)', () => {
  // The inbox's own payload literal: `{ machine, id, decision }`, plus `ttlSec`/`always` when given.
  const inbox = read('public/js/core/owner-asks-inbox.js');
  assert.match(inbox, /let payload = \{ machine: machine, id: id, decision: decision \};/,
    'the inbox posts machine/id/decision — the shape reused, never re-invented');
  assert.match(inbox, /payload\.ttlSec = Number\(fields\.ttlSec\);/);
  assert.match(inbox, /payload\.always = fields\.always === true;/);

  assert.strictEqual(remote.REMOTE_ASK_DECIDE_PATH, '/api/owner-asks/decide');
  assert.deepStrictEqual(remote.hubBridgeRemoteDecideBody(remoteAsk(), { decision: 'allow' }),
    { id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'allow' });
  assert.deepStrictEqual(remote.hubBridgeRemoteDecideBody(remoteAsk(), { decision: 'allow', ttlSec: 600 }),
    { id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'allow', ttlSec: 600 });
  // A bare pending id resolves to the same ask row (the surfaces' hook ids come in both forms).
  assert.deepStrictEqual(remote.hubBridgeRemoteDecideBody({ id: REMOTE_PENDING, kind: 'access', machine: REMOTE_MACHINE }, 'session-hour'),
    { id: REMOTE_ID, machine: REMOTE_MACHINE, decision: 'allow' });
  // No tier, no caller session, no machineId: a decide body can never be mistaken for a grant body.
  const body = remote.hubBridgeRemoteDecideBody(remoteAsk(), 'session-hour');
  assert.deepStrictEqual(Object.keys(body).sort(), ['decision', 'id', 'machine']);
  // A row that is not an ask row (this box's own pending row) has no remote answer call at all.
  assert.strictEqual(remote.remoteAskAnswerCall(localPendingRow(), PAGE_SELF, 'session-hour'), null);
  // An ask row for THIS box is not remote when the caller knows its own id.
  assert.strictEqual(remote.remoteAskAnswerCall(remoteAsk({ machine: PAGE_SELF }), PAGE_SELF, 'session-hour'), null);
});

// ── source shape — no client builds a grants POST for a non-self machine ─────────────
test('no client module builds a /api/hub-bridge/grants POST for a machine that is not self', () => {
  const clientFiles = [
    'public/js/machine-remote-asks.js',
    'public/js/machine-pool-shared.js',
    'public/js/app/machines-page.js',
    'public/m/app.js',
  ];
  for (const file of clientFiles) {
    const lines = read(file).split('\n');
    for (const line of lines) {
      if (line.indexOf('/api/hub-bridge/grants') === -1) continue;
      assert.doesNotMatch(line, /servingMachine|remoteAskMachine|ask\.machine/,
        file + ' pairs the grants route with a REMOTE machine: ' + line.trim());
    }
  }

  // The decide route's access-ask body is built in exactly ONE client module (plus the pre-existing
  // inbox caller); every other client reaches it through that module's rule.
  const builders = clientFiles.filter((file) => read(file).indexOf("'/api/owner-asks/decide'") !== -1);
  assert.deepStrictEqual(builders, ['public/js/machine-remote-asks.js'],
    'one copy of the decide route among the surfaces this change touches');
  const shared = read('public/js/machine-pool-shared.js');
  assert.match(shared, /module\.remoteAskAnswerCall\(row, selfId, key\)/, 'the allow path asks the rule first');
  assert.match(shared, /module\.remoteAskAnswerCall\(row, selfId, \{ decision: 'deny' \}\)/, 'so does the deny path');
  const phone = read('public/m/app.js');
  assert.match(phone, /hubBridgeAnswerCall\(row, instanceId, grant\)/, 'the phone answers through the shared call');
  assert.match(phone, /hubBridgeDenyCall\(key, _machinesPageState\.selfInstanceId\)|phoneAccessDeny[\s\S]{0,400}hubBridgeDenyPath/,
    'the phone\'s deny is the shared one (or its own local pending path)');
  const page = read('public/js/app/machines-page.js');
  assert.match(page, /hubBridgeDenyCall\(key, _machinesPageState\.selfInstanceId\)/,
    'the Machines page denies through the shared call');

  // public/index.html loads the rule immediately after machine-pool-shared.js, exactly once.
  const index = read('public/index.html');
  const order = index.match(/machine-pool-shared\.js[^>]*><\/script>[\s\S]{0,400}?machine-remote-asks\.js/);
  assert.ok(order, 'index.html loads machine-remote-asks.js right after machine-pool-shared.js');
  assert.strictEqual((index.match(/src="js\/machine-remote-asks\.js/g) || []).length, 1, 'loaded exactly once');

  // Dynamic half: with the realm's own self id, a remote ask never yields the grants path, while this
  // box's own pending row never yields the decide path — the two stores never cross.
  assert.strictEqual(remote.remoteAskAnswerCall(remoteAsk(), PAGE_SELF, 'session-hour')[0], '/api/owner-asks/decide');
  assert.strictEqual(remote.remoteAskAnswerCall(remoteAsk(), '', 'session-hour')[0], '/api/owner-asks/decide',
    'an unknown self id cannot rule an ask local');
  assert.strictEqual(remote.remoteAskAnswerCall(localPendingRow(), PAGE_SELF, 'session-hour'), null,
    'the grant store\'s own row keeps the local route');
});
