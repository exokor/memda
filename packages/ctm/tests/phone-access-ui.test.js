'use strict';

// tests/phone-access-ui.test.js — the phone-access surface: the approval dialog,
// the posted bodies, the result words, the top-bar chip and the poll cadence.
// The surface under test is the SHIPPED one:
// public/js/app/phone-access.js, run into the same vm realm tests/machines-reach.test.js uses
// (machine-pool-shared.js -> machines-page.js, exactly as public/index.html loads them), so nothing
// here copies the client code.
//
// Checked in a real browser at 1500 and 390 px on a dev instance.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const {
  loadMachinesPage, makeNode, NOW, flush,
} = require('./helpers/machines-page-harness.js');

const ROOT = path.join(__dirname, '..');
const MODULE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app', 'phone-access.js'), 'utf8');
const PLAN_PATH = '/api/phone-access/plan';
const APPROVE_PATH = '/api/phone-access/approve';
const REJECT_PATH = '/api/phone-access/reject';

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
/**
 * One pending entry as the wire spec has it: the
 * six unchanged keys plus instanceId / machineName / origin / deviceHint / isAnchor.
 */
function pendingRequest(extra) {
  return Object.assign({
    requestId: 'req-1',
    code: '482913',
    label: 'phone',
    createdAt: NOW,
    expiresAt: NOW + 600000,
    instanceId: 'anchor-1',
    machineName: 'Example Book',
    origin: 'https://box-b.relay.example.test',
    deviceHint: 'iPhone Safari',
    isAnchor: true,
  }, extra || {});
}

/** The plan body: the anchor, one of every machine state, and one pending request. */
function planWithPending(extra) {
  return Object.assign({
    ok: true,
    anchor: {
      instanceId: 'anchor-1', name: 'Example Book', publicUrls: ['https://box-b.relay.example.test'], channel: 'forward', ready: true,
    },
    machines: [
      { instanceId: 'self-1', name: 'This Mac', role: 'self', channel: 'self', grantToAnchor: null },
      { instanceId: 'anchor-1', name: 'Example Book', role: 'anchor', channel: 'forward', grantToAnchor: null },
      { instanceId: 'box-none', name: 'Box A', role: 'member', channel: 'none', reason: 'no_admin_channel', grantToAnchor: null },
      { instanceId: 'box-ok', name: 'Laptop', role: 'member', channel: 'forward', grantToAnchor: null },
      {
        instanceId: 'box-done',
        name: 'Old Box',
        role: 'member',
        channel: 'forward',
        grantToAnchor: { grantId: 'g-1', scope: 'read', state: 'connected' },
      },
    ],
    pendingRequests: [pendingRequest()],
  }, extra || {});
}

/** The plan with no pending request — the card-only case. */
function planIdle() {
  return planWithPending({ pendingRequests: [] });
}

// ── the realm (the same harness machines-reach.test.js runs) ─────────────────────────────────────
/** The plan/approve routes under test control. Every call is recorded in the harness's `calls`. */
function installFetch(client, options) {
  const opts = options || {};
  const posts = [];
  const json = (payload, status) => Promise.resolve({
    ok: (status || 200) < 400,
    status: status || 200,
    json: () => Promise.resolve(payload),
  });
  client.context.fetch = (url, init) => {
    const p = String(url).split('?')[0];
    const method = (init && init.method) || 'GET';
    client.calls.push({
      path: p, url: String(url), method, body: init && init.body,
    });
    if (p === PLAN_PATH) {
      if (opts.planFails) return Promise.reject(new Error('fetch failed'));
      if (opts.planStatus) return json({ ok: false, code: 'phone_access_forbidden' }, opts.planStatus);
      return json(typeof opts.plan === 'function' ? opts.plan() : (opts.plan || planIdle()));
    }
    if (p === APPROVE_PATH) {
      posts.push({ path: p, method, body: init && init.body });
      if (opts.approveFails) return json({ ok: false, code: opts.approveFails }, opts.approveStatus || 403);
      return json({ ok: true, results: opts.results || [] });
    }
    if (p === REJECT_PATH) {
      posts.push({ path: p, method, body: init && init.body });
      if (opts.rejectFails) return json({ ok: false, code: opts.rejectFails }, opts.rejectStatus || 404);
      return json({ ok: true });
    }
    return json({ ok: true });
  };
  return { posts };
}

/**
 * A client whose module has really loaded: the Access section is in the DOM (hidden, as
 * public/index.html ships it), the timer seam is injected so a poll never needs a real event loop,
 * and `toast` is captured with its options.
 */
function boot(options) {
  const opts = options || {};
  const client = loadMachinesPage({ machines: opts.pageMachines || [] });

  // The top bar as public/index.html:235-249 ships it: the chip mounts itself into
  // `.topbar-right`, before #desktop-owner-account, with no index.html edit.
  const topbarRight = makeNode('div');
  topbarRight.className = 'topbar-right';
  topbarRight.insertBefore = function insertBefore(child, ref) {
    const index = ref ? topbarRight.children.indexOf(ref) : -1;
    if (index >= 0) topbarRight.children.splice(index, 0, child);
    else topbarRight.children.push(child);
    child.parentNode = topbarRight;
    return child;
  };
  const ownerAccount = makeNode('button');
  ownerAccount.id = 'desktop-owner-account';
  ownerAccount.className = 'topbar-util-btn';
  topbarRight.appendChild(ownerAccount);
  client.dom.byId.set('desktop-owner-account', ownerAccount);
  client.dom.document.querySelector = (selector) => (selector === '.topbar-right' ? topbarRight : null);
  // The browser realm has URL; the vm realm is a bare JS realm, so the page's own `new URL(...)`
  // (phoneAccessOriginHost) needs it injected exactly as the document/fetch stubs are.
  client.context.URL = URL;

  const section = makeNode('div');
  section.id = 'setup-section-access';
  section.style.display = 'none';
  section.firstChild = null;
  section.insertBefore = function insertBefore(child, ref) {
    const index = ref ? section.children.indexOf(ref) : -1;
    if (index >= 0) section.children.splice(index, 0, child);
    else section.children.push(child);
    child.parentNode = section;
    section.firstChild = section.children[0] || null;
    return child;
  };
  client.dom.byId.set('setup-section-access', section);

  const timers = new Map();
  let nextTimer = 1;

  const toastCalls = [];

  // The module first (its one auto-init guard is `typeof setTimeout`, which this realm has not), then
  // the timer seam, the toast capture and the routes — the same order a test always needs.
  vm.runInContext(MODULE_SOURCE, client.context, { filename: 'js/app/phone-access.js' });
  client.context.phoneAccessSetTimers({
    set(fn, ms) { const id = nextTimer; nextTimer += 1; timers.set(id, { fn, ms }); return id; },
    clear(id) { timers.delete(id); },
  });
  client.context.toast = (message, toastOpts) => {
    toastCalls.push({ message: String(message), opts: toastOpts || {} });
    return { message: String(message) };
  };
  const stub = installFetch(client, opts);
  return {
    client, section, topbarRight, timers, toastCalls, posts: stub.posts, opts,
    callsTo: client.callsTo,
    el: (id) => client.dom.document.getElementById(id),
  };
}

const planCalls = (b) => b.callsTo(PLAN_PATH).length;

/** The one armed poll timer's delay in ms (null when no timer — or more than one — is armed). */
function armedDelay(b) {
  const armed = [...b.timers.values()];
  return armed.length === 1 ? armed[0].ms : null;
}

/** Fire the one armed poll timer, exactly as a real 15/30/60 s expiry would. */
async function tickTimer(b) {
  const [id, entry] = [...b.timers.entries()][0];
  b.timers.delete(id);
  await entry.fn();
  await flush();
}

/** The dialog overlay the page mounted last (phone-access mounts its own shell). */
function lastOverlay(b) {
  const body = b.client.dom.document.body;
  return body.children[body.children.length - 1] || null;
}

/** The nth machine choice's markup in a rendered dialog, and its `<input …>` tag alone. */
function choiceChunk(markup, index) {
  const parts = String(markup).split('<label class="mpc-trust"');
  return '<label class="mpc-trust"' + (parts[index + 1] || '');
}

function choiceInput(chunk) {
  const start = chunk.indexOf('<input');
  const end = chunk.indexOf('>', start);
  return start === -1 ? '' : chunk.slice(start, end + 1);
}

// ── one toast per request; Approve waits for a scope ─────────────────────────────────────
test('one pending request raises exactly one toast across two polls, and Review opens the dialog', async () => {
  const b = boot({ plan: planWithPending() });
  assert.strictEqual(await b.client.context.phoneAccessPoll(), true);
  await flush();
  assert.strictEqual(await b.client.context.phoneAccessPoll(), true);
  await flush();

  assert.strictEqual(b.toastCalls.length, 1, 'exactly one toast across two polls');
  assert.strictEqual(b.toastCalls[0].message, 'iPhone Safari asks to access Example Book — code 482 913');
  assert.strictEqual(b.toastCalls[0].opts.title, 'Phone pairing', 'the toast names the surface');
  assert.strictEqual(typeof b.toastCalls[0].opts.onClick, 'function', 'and it is clickable');

  // The dialog's Approve is disabled until a scope is chosen; there is no preselection.
  b.toastCalls[0].opts.onClick();
  const approve = b.el('phone-access-approve');
  assert.strictEqual(approve.disabled, true, 'Approve starts disabled');
  assert.strictEqual(b.client.context.phoneAccessChosenScope(), '', 'no scope is picked yet');

  b.el('phone-access-scope-drive').checked = true;
  b.client.context.phoneAccessDialogUpdate();
  assert.strictEqual(b.client.context.phoneAccessChosenScope(), 'drive');
  assert.strictEqual(approve.disabled, false, 'the scope alone is the gate');
});

test('the dialog names the code, the machines and the scope rule', () => {
  const b = boot({ plan: planWithPending() });
  const markup = b.client.context.phoneAccessDialogHtml(planWithPending(), planWithPending().pendingRequests[0]);
  assert.match(markup, /Let this phone in: Example Book/);
  assert.match(markup, /Code on the phone: 482 913 — check it matches\./);
  assert.match(markup, /View only/);
  assert.match(markup, /View and drive/);
  assert.doesNotMatch(markup, /id="phone-access-scope-read"[^>]*checked/, 'no scope is preselected');
  assert.doesNotMatch(markup, /id="phone-access-scope-drive"[^>]*checked/, 'no scope is preselected');
  assert.match(markup, /id="phone-access-approve" disabled/, 'Approve starts disabled');
  assert.match(markup, /View and drive lets the phone type into these machines' sessions\./);
  assert.match(markup, /This Mac \(this computer\)/, 'role self is marked');
  assert.match(markup, /Box A[\s\S]*?open that computer's CTM to add it/, 'channel none is its own caption');
});

// ── the posted body, with the anchor and the disabled machines handled as specified ───────
test('Approve posts {requestId, instanceId, include, scope} — anchor and disabled machines excluded', async () => {
  const b = boot({ plan: planWithPending(), results: [{ instanceId: 'anchor-1', step: 'approve', ok: true }] });
  await b.client.context.phoneAccessPoll();
  await flush();

  // One checkbox per machine, in plan order, with the default checked state.
  const markup = b.client.context.phoneAccessDialogHtml(planWithPending(), planWithPending().pendingRequests[0]);
  const selfBox = choiceInput(choiceChunk(markup, 0));
  const anchorBox = choiceInput(choiceChunk(markup, 1));
  const noneBox = choiceInput(choiceChunk(markup, 2));
  const okBox = choiceInput(choiceChunk(markup, 3));
  const doneBox = choiceInput(choiceChunk(markup, 4));
  assert.match(selfBox, / checked/, 'the machine the owner sits at is ticked');
  assert.doesNotMatch(selfBox, /disabled/);
  assert.match(okBox, / checked/, 'and so is a machine that can be added');
  assert.doesNotMatch(okBox, /disabled/);
  assert.match(anchorBox, / checked/);
  assert.match(anchorBox, /disabled/, 'the anchor is always included and fixed');
  assert.match(choiceChunk(markup, 1), /the phone connects here/);
  assert.doesNotMatch(noneBox, / checked/, 'a machine with no admin channel is not ticked');
  assert.match(noneBox, /disabled/);
  assert.match(choiceChunk(markup, 2), /open that computer's CTM to add it/);
  assert.match(doneBox, / checked/);
  assert.match(doneBox, /disabled/, 'a machine already shown on the phone is fixed');
  assert.match(choiceChunk(markup, 4), /already shown/);

  b.client.context.phoneAccessOpenDialog(planWithPending().pendingRequests[0]);
  b.el('phone-access-scope-drive').checked = true;
  b.client.context.phoneAccessDialogUpdate();
  assert.strictEqual(await b.client.context.phoneAccessApprove(), true);
  assert.strictEqual(b.posts.length, 1);
  assert.strictEqual(b.posts[0].path, APPROVE_PATH);
  assert.strictEqual(b.posts[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(b.posts[0].body), {
    requestId: 'req-1', instanceId: 'anchor-1', include: ['self-1', 'box-ok'], scope: 'drive',
  }, 'the anchor carries its instanceId ; box-none/box-done (disabled) are never in include');

  // An unticked, enabled machine drops out of include.
  const second = boot({ plan: planWithPending(), results: [] });
  await second.client.context.phoneAccessPoll();
  await flush();
  second.client.context.phoneAccessOpenDialog(planWithPending().pendingRequests[0]);
  second.el('phone-access-machine-3').checked = false;
  second.el('phone-access-scope-read').checked = true;
  second.client.context.phoneAccessDialogUpdate();
  assert.strictEqual(await second.client.context.phoneAccessApprove(), true);
  assert.deepStrictEqual(JSON.parse(second.posts[0].body), {
    requestId: 'req-1', instanceId: 'anchor-1', include: ['self-1'], scope: 'read',
  });
});

// ── every result code in words ────────────────────────────────────────────────────────────
test('each result code renders its words', async () => {
  const b = boot({
    plan: planWithPending(),
    results: [
      { instanceId: 'anchor-1', step: 'approve', ok: true },
      { instanceId: 'box-ok', step: 'grant', ok: true },
      { instanceId: 'box-none', step: 'grant', ok: false, code: 'no_admin_channel' },
      { instanceId: 'box-gone', step: 'grant', ok: false, code: 'machine_unknown' },
    ],
  });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.client.context.phoneAccessOpenDialog(planWithPending().pendingRequests[0]);
  b.el('phone-access-scope-read').checked = true;
  b.client.context.phoneAccessDialogUpdate();
  assert.strictEqual(await b.client.context.phoneAccessApprove(), true);

  const rendered = b.el('phone-access-results').innerHTML;
  assert.match(rendered, /Phone approved/);
  assert.match(rendered, /Laptop: shown on the phone/);
  assert.match(rendered, /Box A: open that computer's CTM to add it/);
  assert.match(rendered, /A machine: could not be added \(machine_unknown\)/, 'a machine the plan has no row for reads the placeholder, never its id');
  assert.equal(rendered.includes('box-gone:'), false, 'and the raw id never labels a result line');
  assert.strictEqual(b.el('phone-access-results').hidden, false, 'the results are shown');
  assert.strictEqual(b.el('phone-access-form').hidden, true, 'and the form is not');
  assert.strictEqual(b.el('phone-access-approve').hidden, true, 'Approve is done');
});

// ── a non-loopback / older server renders nothing, and stops for the page's life ─────────────────
test('a 403 plan stops polling and renders nothing at all', async () => {
  const b = boot({ planStatus: 403 });
  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(planCalls(b), 1, 'the one read');
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), false, 'no timer is left');
  assert.strictEqual(b.section.children.length, 0, 'nothing is mounted');
  assert.deepStrictEqual(b.toastCalls, []);
  // And a later attempt is a no-op: the page is stopped for its life.
  await b.client.context.phoneAccessPoll();
  assert.strictEqual(planCalls(b), 1);
});

// ── a transient failure backs off instead of killing the surface ─────────────────────
test('a transport error on the plan backs off 30 s → 60 s → 60 s, and an OK resets to 15 s', async () => {
  const b = boot({ planFails: true });
  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(planCalls(b), 1, 'the one read');
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), true, 'polling survives a transport error');
  assert.strictEqual(armedDelay(b), 30000, 'the first backoff step');
  assert.strictEqual(b.section.children.length, 0, 'nothing is mounted while the server is away');
  assert.deepStrictEqual(b.toastCalls, []);

  await tickTimer(b);
  assert.strictEqual(planCalls(b), 2);
  assert.strictEqual(armedDelay(b), 60000, 'the second backoff step');

  await tickTimer(b);
  assert.strictEqual(planCalls(b), 3);
  assert.strictEqual(armedDelay(b), 60000, 'capped at the 60 s ceiling');

  // The hub is back, with a request waiting: one toast, the chip, and the plain cadence again.
  b.opts.planFails = false;
  b.opts.plan = planWithPending();
  await tickTimer(b);
  assert.strictEqual(planCalls(b), 4);
  assert.strictEqual(b.toastCalls.length, 1, 'the pending request is announced once, on recovery');
  assert.strictEqual(b.toastCalls[0].message, 'iPhone Safari asks to access Example Book — code 482 913');
  assert.strictEqual(armedDelay(b), 15000, 'an OK resets the cadence');
  assert.ok(b.el('phone-access-chip'), 'and the chip is up');
});

test('five consecutive rejections then an OK plan — one toast, chip up, 30/60/60/60/60 then 15 s', async () => {
  const b = boot({ planFails: true });
  const delays = [];
  await b.client.context.phoneAccessPoll();
  delays.push(armedDelay(b));
  for (let i = 0; i < 4; i += 1) {
    await tickTimer(b);
    delays.push(armedDelay(b));
  }
  assert.strictEqual(planCalls(b), 5, 'five rejected reads — an outage longer than a minute');
  assert.deepStrictEqual(delays, [30000, 60000, 60000, 60000, 60000], 'the backoff ladder');
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), true, 'still polling through the whole outage');

  b.opts.planFails = false;
  b.opts.plan = planWithPending();
  await tickTimer(b);
  assert.strictEqual(planCalls(b), 6, 'the first successful read after the outage');
  assert.strictEqual(b.toastCalls.length, 1, 'exactly one toast');
  assert.strictEqual(armedDelay(b), 15000, 'back to the plain cadence');
  assert.ok(b.el('phone-access-chip'), 'the chip is up');
});

// ── the surface names the device and the machine ────────────────────────────
test('the toast reads "<device> asks to access <machine> — code …"', async () => {
  const b = boot({ plan: planWithPending({ pendingRequests: [pendingRequest({ code: '951231' })] }) });
  await b.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(b.toastCalls.length, 1);
  assert.strictEqual(b.toastCalls[0].message, 'iPhone Safari asks to access Example Book — code 951 231');
  assert.strictEqual(b.toastCalls[0].opts.title, 'Phone pairing');
  assert.strictEqual(typeof b.toastCalls[0].opts.onClick, 'function', 'still clickable');

  // The fallbacks, and the two helpers on their own.
  assert.strictEqual(
    b.client.context.phoneAccessRequestText({ code: '951231' }),
    'A phone asks to access a machine — code 951 231',
  );
  assert.strictEqual(b.client.context.phoneAccessOriginHost('https://box-b.relay.example.test'), 'box-b.relay.example.test');
  assert.strictEqual(b.client.context.phoneAccessOriginHost('not a url'), '');
  assert.strictEqual(b.client.context.phoneAccessOriginHost(''), '');
});

test('the dialog names the machine and the origin host; a non-anchor target hides the machines', async () => {
  const b = boot({ plan: planWithPending() });
  const markup = b.client.context.phoneAccessDialogHtml(planWithPending(), pendingRequest({ expiresAt: Date.now() + 9 * 60000 }));
  assert.match(markup, /Let this phone in: Example Book/);
  assert.match(markup, /Opened box-b\.relay\.example\.test · iPhone Safari · expires in 9 min/);
  assert.match(markup, /Code on the phone: 482 913 — check it matches\./);
  assert.match(markup, /id="phone-access-machine-0"/, 'an anchor request still lists the machines');
  assert.match(
    b.client.context.phoneAccessDialogHtml(planWithPending(), pendingRequest({ expiresAt: Date.now() - 60000 })),
    /expires in 1 min/,
    'a spent request never reads 0 or negative',
  );

  // A non-anchor target: no machine list, the "connects directly" line, and a body that targets it.
  const nonAnchor = pendingRequest({
    requestId: 'req-2',
    instanceId: 'box-ok',
    machineName: 'Laptop',
    origin: 'https://laptop.relay.example.test',
    isAnchor: false,
  });
  const plan = planWithPending({ pendingRequests: [nonAnchor] });
  const b2 = boot({ plan });
  await b2.client.context.phoneAccessPoll();
  await flush();
  assert.doesNotMatch(b2.client.context.phoneAccessDialogHtml(plan, nonAnchor), /phone-access-machine-/);
  b2.client.context.phoneAccessOpenDialog(nonAnchor);
  const overlay = lastOverlay(b2);
  assert.match(overlay.innerHTML, /Let this phone in: Laptop/);
  assert.match(overlay.innerHTML, /The phone connects to Laptop directly\./);
  b2.el('phone-access-scope-read').checked = true;
  b2.client.context.phoneAccessDialogUpdate();
  assert.strictEqual(await b2.client.context.phoneAccessApprove(), true);
  assert.strictEqual(b2.posts[0].path, APPROVE_PATH);
  assert.deepStrictEqual(JSON.parse(b2.posts[0].body), {
    requestId: 'req-2', instanceId: 'box-ok', include: [], scope: 'read',
  }, 'a non-anchor approval makes no reach grants');
});

// ── the hub can refuse ──────────────────────────────────────────────────────────────
test('Reject posts {requestId, instanceId} to /api/phone-access/reject and closes the dialog', async () => {
  const b = boot({ plan: planWithPending() });
  await b.client.context.phoneAccessPoll();
  await flush();
  b.client.context.phoneAccessOpenDialog(planWithPending().pendingRequests[0]);
  const overlay = lastOverlay(b);
  assert.match(overlay.innerHTML, /id="phone-access-reject"/, 'the Reject button is in the dialog');
  assert.match(
    overlay.innerHTML,
    /"mpc-btn" onclick="phoneAccessCloseDialog\(\)">Close<\/button><button type="button" class="mpc-btn" id="phone-access-reject"/,
    'Reject sits between Close and Approve',
  );
  assert.ok(
    overlay.innerHTML.indexOf('id="phone-access-reject"') < overlay.innerHTML.indexOf('id="phone-access-approve"'),
  );
  assert.strictEqual(b.el('phone-access-reject').disabled, false, 'Reject is always enabled');

  assert.strictEqual(await b.client.context.phoneAccessReject(), true);
  const posted = b.posts.filter((post) => post.path === REJECT_PATH);
  assert.strictEqual(posted.length, 1, 'exactly one reject call');
  assert.strictEqual(posted[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(posted[0].body), { requestId: 'req-1', instanceId: 'anchor-1' });
  assert.strictEqual(overlay.parentNode, null, 'the dialog closes on ok');

  // A failure keeps the dialog and shows the server's code, exactly as Approve does.
  const fail = boot({ plan: planWithPending(), rejectFails: 'request_not_found' });
  await fail.client.context.phoneAccessPoll();
  await flush();
  fail.client.context.phoneAccessOpenDialog(planWithPending().pendingRequests[0]);
  assert.strictEqual(await fail.client.context.phoneAccessReject(), false);
  assert.strictEqual(fail.el('phone-access-error').textContent, 'request_not_found');
  assert.ok(lastOverlay(fail), 'the dialog stays open on a failure');
});

// ── the chip keeps a pending request visible ────────────────────────────────────────
test('the chip shows one or many pending, opens the oldest, and is removed with the plan', async () => {
  const older = pendingRequest({ requestId: 'req-old', createdAt: NOW - 1000, expiresAt: NOW + 600000 });
  const newer = pendingRequest({
    requestId: 'req-new', instanceId: 'box-ok', machineName: 'Laptop', deviceHint: 'Pixel', createdAt: NOW, isAnchor: false,
  });
  const b = boot({ plan: planWithPending({ pendingRequests: [newer, older] }) });
  await b.client.context.phoneAccessPoll();
  await flush();
  const chip = b.el('phone-access-chip');
  assert.ok(chip, 'the chip is mounted');
  assert.strictEqual(chip.id, 'phone-access-chip');
  assert.ok(chip.classList.contains('topbar-util-btn'), 'a top-bar utility button');
  assert.strictEqual(chip.type, 'button');
  assert.strictEqual(b.topbarRight.children[0], chip, 'first in .topbar-right');
  assert.strictEqual(b.topbarRight.children[1], b.el('desktop-owner-account'), 'before the owner account');
  assert.strictEqual(chip.textContent, '📱 2 phones waiting');
  assert.strictEqual(chip.title, 'iPhone Safari asks to access Example Book — code 482 913', 'the OLDEST request');

  chip.onclick();
  assert.match(lastOverlay(b).innerHTML, /Let this phone in: Example Book/, "click opens the oldest's dialog");

  // One pending: the machine is named.
  const one = boot({ plan: planWithPending() });
  await one.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(one.el('phone-access-chip').textContent, '📱 Phone waiting · Example Book');

  // A failed poll leaves the chip exactly as it was (the last good plan is kept).
  one.opts.planFails = true;
  await one.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(one.el('phone-access-chip').textContent, '📱 Phone waiting · Example Book');
  assert.strictEqual(one.topbarRight.children[0], one.el('phone-access-chip'));

  // A plan with nothing pending removes it.
  one.opts.planFails = false;
  one.opts.plan = planIdle();
  await one.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(one.el('phone-access-chip').parentNode, null, 'removed when nothing is pending');
  assert.strictEqual(one.topbarRight.children.length, 1, 'only the owner account is left');

  // A page without .topbar-right is not an error: the rest of the surface still works.
  const noBar = boot({ plan: planWithPending() });
  noBar.client.dom.document.querySelector = () => null;
  assert.strictEqual(await noBar.client.context.phoneAccessPoll(), true);
  await flush();
  assert.strictEqual(noBar.toastCalls.length, 1, 'the toast still fires without a top bar');

  // …and a top bar with no #desktop-owner-account gets the chip appended, never dropped.
  const noAccount = boot({ plan: planWithPending() });
  const byId = noAccount.client.dom.document.getElementById;
  noAccount.client.dom.document.getElementById = (id) => (id === 'desktop-owner-account' ? null : byId(id));
  await noAccount.client.context.phoneAccessPoll();
  await flush();
  assert.strictEqual(noAccount.topbarRight.children.length, 2, 'the chip was appended');
  assert.strictEqual(noAccount.topbarRight.children[1].id, 'phone-access-chip');
});

// ── escaping ─────────────────────────────────────────────────────────────────────────────
test('a hostile server string is inert in the card, the dialog, the toast and the chip', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const plan = planWithPending({
    pendingRequests: [pendingRequest({
      machineName: hostile, deviceHint: hostile, origin: 'https://box-b.relay.example.test/"><script>alert(1)</script>',
    })],
  });
  plan.machines[3].name = hostile;
  plan.pendingRequests[0].label = hostile;
  const b = boot({ plan });
  await b.client.context.phoneAccessPoll();
  await flush();

  const card = b.section.children[0];
  assert.ok(card, 'the card is mounted');
  assert.doesNotMatch(card.innerHTML, /<img/, 'no tag survives in the card');
  assert.match(card.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const dialog = b.client.context.phoneAccessDialogHtml(plan, plan.pendingRequests[0]);
  assert.doesNotMatch(dialog, /<img/, 'no tag survives in the dialog');
  assert.doesNotMatch(dialog, /<script/, 'and no script either, from the origin');
  assert.match(dialog, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(dialog, /Opened box-b\.relay\.example\.test/, 'the origin is reduced to its host first');

  assert.strictEqual(
    b.toastCalls[0].message,
    hostile + ' asks to access ' + hostile + ' — code 482 913',
    'the toast gets the text, never markup',
  );
  const chip = b.el('phone-access-chip');
  assert.strictEqual(chip.textContent, '📱 Phone waiting · ' + hostile);
  assert.strictEqual(chip.innerHTML, '', 'the chip is textContent only');
});

// ── the card ─────────────────────────────────────────────────────────────────────────────────────
test('the card is the first child of #setup-section-access, says the anchor and each machine in words', async () => {
  const b = boot({ plan: planWithPending() });
  await b.client.context.phoneAccessPoll();
  await flush();

  assert.strictEqual(b.section.children.length, 1, 'one card');
  const card = b.section.children[0];
  assert.strictEqual(card.id, 'phone-access-card');
  assert.match(card.innerHTML, /Phone access/);
  assert.match(card.innerHTML, /Your phone connects through Example Book: https:\/\/box-b\.relay\.example\.test/);
  assert.match(card.innerHTML, /Shown on the phone/);
  assert.match(card.innerHTML, /Not shown — open its CTM to add it/, 'channel none says its own line');
  assert.match(card.innerHTML, /Code 482 913/);
  assert.match(card.innerHTML, /phoneAccessReview\(&quot;req-1&quot;\)/, 'a Review button per pending request');

  // No anchor: the fallback line.
  const empty = boot({ plan: planWithPending({ anchor: { instanceId: '', name: '', publicUrls: [], channel: 'none', ready: false, reason: 'no_anchor' } }) });
  await empty.client.context.phoneAccessPoll();
  await flush();
  assert.match(empty.section.children[0].innerHTML, /No machine has a public address yet\./);

  // Review from the card opens the dialog for exactly that request.
  const body = b.client.dom.document.body;
  b.client.context.phoneAccessReview('req-1');
  const overlay = body.children[body.children.length - 1];
  assert.strictEqual(overlay.className, 'machine-modal-overlay', 'the page\'s own dialog shell');
  assert.match(overlay.innerHTML, /Code on the phone: 482 913 — check it matches\./);
});

// ── a stale member shows its last-good rows, dated — never "Couldn't check" ──────────
/** `HH:MM:SS` the card itself paints, computed here in the SAME local zone the vm realm reads. */
function clockWords(ms) {
  const date = new Date(Number(ms));
  return ('0' + date.getHours()).slice(-2) + ':' + ('0' + date.getMinutes()).slice(-2) + ':' + ('0' + date.getSeconds()).slice(-2);
}

test('a stale member renders its last-good requests with an "as of" note, not "Couldn\'t check"', async () => {
  const asOf = NOW;
  const b = boot({
    plan: planWithPending({
      machines: [
        { instanceId: 'self-1', name: 'This Mac', role: 'self', channel: 'self', grantToAnchor: null },
        { instanceId: 'anchor-1', name: 'Example Book', role: 'anchor', channel: 'forward', grantToAnchor: null },
        // The plan's read did not settle inside PLAN_READ_BUDGET_MS: stale, with last-good rows.
        {
          instanceId: 'box-stale',
          name: 'Box A',
          role: 'member',
          channel: 'peer',
          pairingRead: 'stale',
          pairingReadCode: 'read_deadline',
          pairingReadSource: 'last_good',
          asOf,
          grantToAnchor: null,
        },
        // The read SETTLED as a failure, but last-good rows exist (stale-if-error): same dated note.
        {
          instanceId: 'box-error',
          name: 'Old Box',
          role: 'member',
          channel: 'peer',
          pairingRead: 'unreachable',
          pairingReadCode: 'peer_unreachable',
          pairingReadSource: 'last_good',
          asOf,
          grantToAnchor: null,
        },
        // A machine we have never read: today's row, unchanged.
        {
          instanceId: 'box-none',
          name: 'Lan Box',
          role: 'member',
          channel: 'none',
          reason: 'no_admin_channel',
          pairingRead: 'unreachable',
          pairingReadCode: 'no_admin_channel',
          grantToAnchor: null,
        },
      ],
      pendingRequests: [
        pendingRequest({ requestId: 'req-stale', instanceId: 'box-stale', machineName: 'Box A', isAnchor: false }),
      ],
    }),
  });
  await b.client.context.phoneAccessPoll();
  await flush();
  const html = b.section.children[0].innerHTML;

  // The stale member: ONE dim, DATED note naming it, with the plan's own code in the title.
  assert.match(html, new RegExp('<div class="machines-page-note" data-phone-access-stale="box-stale"'
    + ' title="read_deadline">Box A — showing the last known pairing requests as of ' + clockWords(asOf) + '</div>'));
  // Stale-if-error: a settled failure with last-good rows renders the SAME dated note, not a refusal row.
  assert.match(html, /data-phone-access-stale="box-error"/);
  assert.doesNotMatch(html, /Couldn't check Box A/);
  assert.doesNotMatch(html, /Couldn't check Old Box/);
  // Its last-good request is a NORMAL row — same markup, same Review button as any other.
  assert.match(html, /data-phone-access-request="req-stale"/);
  assert.match(html, /Code 482 913/);
  assert.match(html, /phoneAccessReview\(&quot;req-stale&quot;\)/);

  // A member with NO last-good rows keeps today's row, with the refusal code in the title.
  assert.match(html, /<div class="machines-page-note" data-phone-access-unreachable="box-none" title="no_admin_channel">Couldn't check Lan Box for pairing requests<\/div>/);
  assert.strictEqual((html.match(/data-phone-access-unreachable=/g) || []).length, 1,
    'only the machine with nothing to show gets the refusal row');
  assert.strictEqual((html.match(/data-phone-access-stale=/g) || []).length, 2, 'the two dated notes');
});

test('showing the Access section refreshes the card from the cached plan', async () => {
  const b = boot({ plan: planWithPending() });
  await b.client.context.phoneAccessPoll();
  await flush();
  const card = b.section.children[0];
  card.innerHTML = '';

  b.section.style.display = '';
  b.client.context.phoneAccessOnAccessShown();
  assert.match(card.innerHTML, /Your phone connects through Example Book/, 'repainted when the section is shown');
});

// ── boot ─────────────────────────────────────────────────────────────────────────────────────────
test('in a realm with timers the module starts itself on load, at the 15 s cadence', async () => {
  const client = loadMachinesPage({});
  const section = makeNode('div');
  section.id = 'setup-section-access';
  section.style.display = 'none';
  section.firstChild = null;
  section.insertBefore = function insertBefore(child) {
    section.children.push(child);
    child.parentNode = section;
    section.firstChild = section.children[0] || null;
    return child;
  };
  client.dom.byId.set('setup-section-access', section);
  const toastCalls = [];
  client.context.toast = (message, toastOpts) => { toastCalls.push({ message: String(message), opts: toastOpts || {} }); };
  const timers = [];
  client.context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  client.context.clearTimeout = () => {};
  installFetch(client, { plan: planWithPending() });

  vm.runInContext(MODULE_SOURCE, client.context, { filename: 'js/app/phone-access.js' });
  await flush();

  assert.strictEqual(client.callsTo(PLAN_PATH).length, 1, 'one read on load');
  assert.strictEqual(timers.length, 1, 'one timer armed');
  assert.strictEqual(timers[0].ms, 15000, 'at the 15 s cadence');
  assert.strictEqual(toastCalls.length, 1, 'and the pending request was announced');
  assert.strictEqual(section.children.length, 1, 'the card is mounted');
});

// ── hidden-page polling ──────────────────────────────────────────────────────────────────────────
test('polling stops while the page is hidden, and polls once on becoming visible', async () => {
  const b = boot({ plan: planWithPending() });
  b.client.dom.document.visibilityState = 'visible';
  await b.client.context.phoneAccessStartPolling();
  await flush();
  assert.strictEqual(planCalls(b), 1, 'the first read');
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), true, 'a timer is armed');
  assert.strictEqual(b.timers.size, 1, 'exactly one timer');

  b.client.dom.document.visibilityState = 'hidden';
  b.client.context.phoneAccessOnVisibilityChange();
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), false, 'the timer stops');
  assert.strictEqual(b.timers.size, 0);
  await flush();
  assert.strictEqual(planCalls(b), 1, 'and nothing is fetched while hidden');

  b.client.dom.document.visibilityState = 'visible';
  await b.client.context.phoneAccessOnVisibilityChange();
  await flush();
  assert.strictEqual(planCalls(b), 2, 'one poll on becoming visible again');
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), true, 'and the cadence resumes');
});

// ── the hub's phone-access-changed poke re-polls the plan, coalesced ───────────────────────
/**
 * Fire the ONE armed timer whose delay is `ms`, exactly as its expiry would, then drain microtasks.
 * The page's timer seam records `{fn, ms}` (see `boot`), so this never sleeps and never needs a clock.
 */
async function fireTimer(b, ms) {
  for (const [id, entry] of [...b.timers.entries()]) {
    if (entry.ms !== ms) continue;
    b.timers.delete(id);
    await entry.fn();
    await flush();
    return true;
  }
  return false;
}

test('a poke re-polls within 1100 ms, and two pokes 100 ms apart poll at most twice', async () => {
  const b = boot({ plan: planWithPending() });
  const onChanged = b.client.context.CtmPhoneAccess.onChanged;
  assert.strictEqual(typeof onChanged, 'function', 'the page publishes CtmPhoneAccess.onChanged');
  assert.strictEqual(planCalls(b), 0, 'nothing has polled before the poke');

  // (1) a single poke polls at once — the leading edge is "within 1100 ms" by construction.
  assert.strictEqual(onChanged(), true, 'the first poke is the leading edge');
  await flush();
  assert.strictEqual(planCalls(b), 1, 'a single poke polled the plan once');
  assert.strictEqual([...b.timers.values()].some((t) => t.ms === 1000), true,
    'a 1000 ms coalesce window is armed');

  // (2) a poke 100 ms later lands inside the window: it does not poll again, it arms ONE trailing poll.
  assert.strictEqual(onChanged(), false, 'a poke inside the window is coalesced');
  await flush();
  assert.strictEqual(planCalls(b), 1, 'no second poll inside the window (never more than one per 1000 ms)');
  assert.strictEqual(await fireTimer(b, 1000), true, 'the window closes');
  assert.strictEqual(planCalls(b), 2, 'the trailing poll fired at the window close');
  assert.strictEqual(b.client.context.phoneAccessIsPolling(), true, 'the regular cadence is still armed');
});

test('a burst of pokes inside one window costs exactly one trailing poll', async () => {
  const b = boot({ plan: planIdle() });
  const onChanged = b.client.context.CtmPhoneAccess.onChanged;
  assert.strictEqual(onChanged(), true, 'leading poll');
  await flush();
  for (let i = 0; i < 5; i += 1) assert.strictEqual(onChanged(), false, `poke ${i} is coalesced`);
  await flush();
  assert.strictEqual(planCalls(b), 1, 'the burst added no poll');
  await fireTimer(b, 1000);
  assert.strictEqual(planCalls(b), 2, 'exactly one trailing poll for the whole burst');

  // The trailing poll opened a FRESH window, so a poke right after it is coalesced too — never more
  // than one poll per window — and trails again.
  assert.strictEqual(onChanged(), false, 'a poke just after the trailing poll is still coalesced');
  await flush();
  assert.strictEqual(planCalls(b), 2);
  await fireTimer(b, 1000);
  assert.strictEqual(planCalls(b), 3, 'and it trails at the next window close');
});
