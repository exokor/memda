'use strict';

// The repo-trust
// card and the persistent "Trusted repos" section — pre-selection, the CONFIRM payload (list → flag →
// marker), DISMISS writing only the marker, the section's whole-list writes, and the client-side
// absolute-path refusal. Static/DOM-shape checks in the style of tests/setup-access-cards.test.js and
// tests/setup-plugins-tab.test.js: jsdom is not installed, so the DOM half runs against a minimal
// stand-in that implements exactly the surface the card and the section touch.
//
// The browser behaviour end to end (open Setup, tick a row, click Confirm) is the render lane's; this
// file pins the decisions, the requests they build, and the mount contract.

// @test-inputs: ../public/js/setup-repo-trust-card.js ../public/js/setup.js ../public/index.html ../public/js/index/

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The module, loaded the same way the page loads it (a classic script publishing a global; under Node
// the same file is a module). A LITERAL specifier — a computed one is a dynamic-require-lint site.
const card = require('../public/js/setup-repo-trust-card');

const root = path.join(__dirname, '..');
const setupPath = path.join(root, 'public', 'js', 'setup.js');
const SETUP_SOURCE = fs.readFileSync(setupPath, 'utf8');
const INDEX_SOURCE = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
// The lints' own comment masker (the tools tree's tools/lib/lint-mask.js): the asset's HEADER says which key
// it writes and where, and a source pin about the CODE must not read the comment.
const { stripComments } = require('../../../tools/lib/lint-mask');
const cardPath = path.join(root, 'public', 'js', 'setup-repo-trust-card.js');
const CARD_CODE = stripComments(fs.readFileSync(cardPath, 'utf8'));

const PAYLOAD = {
  ok: true,
  enforce: false,
  listed: ['/srv/trusted'],
  candidates: [
    { root: '/srv/checkouts/ctm', sources: ['ctm'], listed: false },
    { root: '/srv/trusted', sources: ['project', 'listed'], listed: true },
    { root: '/srv/other', sources: ['project'], listed: false },
  ],
  answered: false,
};

// --- a minimal DOM: createElement/getElementById/appendChild and the node surface these use ---------

function fakeNode(tag) {
  const node = {
    tagName: String(tag || '').toUpperCase(),
    id: '',
    className: '',
    style: {},
    textContent: '',
    type: '',
    src: '',
    value: '',
    checked: false,
    parentNode: null,
    children: [],
    handlers: {},
    attributes: {},
    setAttribute(name, value) { node.attributes[name] = String(value); },
    getAttribute(name) { return name in node.attributes ? node.attributes[name] : null; },
    appendChild(child) { node.children.push(child); child.parentNode = node; return child; },
    insertBefore(child) { node.children.unshift(child); child.parentNode = node; return child; },
    removeChild(child) {
      node.children = node.children.filter((existing) => existing !== child);
      child.parentNode = null;
      return child;
    },
    get firstChild() { return node.children.length ? node.children[0] : null; },
    addEventListener(type, handler) { (node.handlers[type] = node.handlers[type] || []).push(handler); },
  };
  return node;
}

function fakeDocument(hostId) {
  const host = fakeNode('div');
  host.id = hostId || 'setup-section-advanced';
  const byId = { [host.id]: host, 'setup-panel': host };
  return {
    host,
    document: {
      head: fakeNode('head'),
      body: fakeNode('body'),
      createElement: (tag) => fakeNode(tag),
      getElementById: (id) => byId[id] || null,
    },
  };
}

// A fetch stand-in standing in for the two real routes: the read-only candidates route, the admin
// settings route (both trust keys), and PUT /api/settings for the `ui_` marker. It keeps the state the
// writes move, so a re-read after a section write sees what the write stored. `failOn` fails the
// N-th call, in order.
function routeFetch(payload, { failOn = null } = {}) {
  const calls = [];
  const store = {
    listed: Array.isArray(payload.listed) ? payload.listed.slice() : [],
    enforce: payload.enforce === true,
    answered: payload.answered === true,
  };
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const fetchImpl = async (url, options) => {
    const method = options && options.method ? options.method : 'GET';
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body });
    if (failOn && calls.length === failOn) return { ok: false, status: 500 };
    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          enforce: store.enforce,
          listed: store.listed.slice(),
          candidates: candidates.map((row) => ({ ...row, listed: store.listed.includes(row.root) })),
          answered: store.answered,
          // The read-only attention flag the route publishes, passed through verbatim.
          migrated: payload.migrated === true,
          needsAnswer: payload.needsAnswer === true,
        }),
      };
    }
    if (url === card.TRUSTED_ROOTS_PATH) store.listed = body ? body.value.slice() : [];
    if (url === card.ENFORCE_PATH) store.enforce = Boolean(body && body.value);
    if (url === '/api/settings') store.answered = true;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { calls, store, fetchImpl };
}

function allText(node) {
  let text = node.textContent || '';
  for (const child of node.children) text += allText(child);
  return text;
}

function checkboxes(node, found = []) {
  if (node.tagName === 'INPUT' && node.type === 'checkbox') found.push(node);
  for (const child of node.children) checkboxes(child, found);
  return found;
}

function textInputs(node, found = []) {
  if (node.tagName === 'INPUT' && node.type === 'text') found.push(node);
  for (const child of node.children) textInputs(child, found);
  return found;
}

function buttonNamed(node, label) {
  if (node.tagName === 'BUTTON' && node.textContent === label) return node;
  for (const child of node.children) {
    const hit = buttonNamed(child, label);
    if (hit) return hit;
  }
  return null;
}

function buttonsNamed(node, label, found = []) {
  if (node.tagName === 'BUTTON' && node.textContent === label) found.push(node);
  for (const child of node.children) buttonsNamed(child, label, found);
  return found;
}

function buttonFor(node, label, rootValue) {
  return buttonsNamed(node, label).find((button) => button.getAttribute('data-root') === rootValue) || null;
}

function findById(node, id) {
  if (node.id === id) return node;
  for (const child of node.children) {
    const hit = findById(child, id);
    if (hit) return hit;
  }
  return null;
}

async function settled() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe('setup → the repo-trust card and the "Trusted repos" section', () => {
  it('pre-selection: nothing is checked except the entries already listed', () => {
    const rows = card.buildRows(PAYLOAD);
    assert.deepEqual(rows.map((row) => row.root), ['/srv/checkouts/ctm', '/srv/trusted', '/srv/other']);
    assert.deepEqual(rows.map((row) => row.checked), [false, true, false], 'only the already-listed entry is ticked');
    assert.deepEqual(rows.map((row) => row.listed), [false, true, false]);
    assert.deepEqual(rows[0].labels, ["CTM's own checkout"]);
    assert.deepEqual(rows[1].labels, ['registered project', 'already trusted']);
    // An empty/absent payload is no rows, not a crash.
    assert.deepEqual(card.buildRows(null), []);
    assert.deepEqual(card.buildRows({}), []);
  });

  it('the card shows only while the answer marker is unset', () => {
    assert.equal(card.isVisible(PAYLOAD), true);
    assert.equal(card.isVisible({ ...PAYLOAD, answered: true }), false);
    assert.equal(card.isVisible(null), true);
  });

  it('CONFIRM writes the ticked roots, then enforcement ON, then the marker — in that order', () => {
    const rows = card.buildRows(PAYLOAD);
    rows[2].checked = true;
    const plan = card.confirmRequests(rows);

    assert.deepEqual(plan, [
      { method: 'PUT', path: '/api/admin/settings/trusted_repo_roots', body: { value: ['/srv/trusted', '/srv/other'] } },
      { method: 'PUT', path: '/api/admin/settings/repo_trust_enforce', body: { value: true } },
      { method: 'PUT', path: '/api/settings', body: { ui_repo_trust_card_answered: true } },
    ], 'the list, then the flag, then the marker — all through the routes that own them');

    // Unticking everything is a real answer: an empty list, not "skip the write".
    assert.deepEqual(card.confirmRequests(rows.map((row) => ({ ...row, checked: false })))[0].body, { value: [] });
    // planFor is the same plan the DOM runs.
    assert.deepEqual(card.planFor('confirm', rows), plan);
  });

  it('DISMISS writes the marker only — the trust list and the flag are never touched', () => {
    assert.deepEqual(card.dismissRequests(), [
      { method: 'PUT', path: '/api/settings', body: { ui_repo_trust_card_answered: true } },
    ]);
    assert.deepEqual(card.planFor('dismiss', card.buildRows(PAYLOAD)), card.dismissRequests());
  });

  it('the enforcement flag is written by the card\'s CONFIRM alone', () => {
    // Exactly one request names it, and it is the confirm plan's second step.
    const confirm = JSON.stringify(card.confirmRequests(card.buildRows(PAYLOAD)));
    assert.equal(confirm.split('repo_trust_enforce').length - 1, 1, 'the confirm plan names the flag once');
    assert.equal(card.confirmRequests(card.buildRows(PAYLOAD))[1].body.value, true);
    // Dismiss, and every section write, never name it.
    assert.equal(JSON.stringify(card.dismissRequests()).indexOf('repo_trust_enforce'), -1);
    for (const action of [
      { type: 'add', root: '/srv/other' },
      { type: 'remove', root: '/srv/trusted' },
      { type: 'addPath', path: '/srv/checkouts/mine' },
    ]) {
      const plan = card.sectionPlan(PAYLOAD, action);
      assert.equal(plan.ok, true, `${action.type} is a usable action`);
      assert.equal(JSON.stringify(plan.requests).indexOf('repo_trust_enforce'), -1, `${action.type} never names the flag`);
    }
    // The one path the section uses is the admin route that owns the list.
    assert.equal(CARD_CODE.indexOf('?key='), -1, 'no settings-query literal (the secret scanner flags one)');
    assert.match(CARD_CODE, /\/api\/admin\/settings\/trusted_repo_roots/);
  });

  it('mount renders one row per candidate, ticks only the listed ones, and Confirm sends all three writes', async () => {
    const { document, host } = fakeDocument();
    const { calls, store, fetchImpl } = routeFetch(PAYLOAD);

    const mounted = card.mount({ document, fetch: fetchImpl, host });
    await settled();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, card.CANDIDATES_PATH);
    assert.equal(mounted.element.parentNode, host, 'the card mounts into the Setup panel');
    assert.equal(mounted.sectionElement.parentNode, host, 'so does the section');

    const boxes = checkboxes(mounted.element);
    assert.equal(boxes.length, 3);
    assert.deepEqual(boxes.map((box) => box.checked), [false, true, false], 'nothing is pre-selected but the listed entry');
    assert.match(allText(mounted.element), /registered project/, 'each row names its sources');
    assert.match(allText(mounted.element), /Confirm turns repo trust ON/, 'the card says what Confirm does');
    assert.match(allText(mounted.element), /\.ctm\.json commands and landing gates, its project hooks and its project plugins/,
      'the copy names what repo trust gates, in plain words');
    assert.doesNotMatch(allText(mounted.element), /already ON/, 'this install has the flag absent, so the card does not claim it is on');

    // Tick a second row and confirm: the selected set, the flag, then the marker.
    boxes[2].checked = true;
    boxes[2].handlers.change[0]();
    await buttonNamed(mounted.element, 'Confirm').handlers.click[0]();
    await settled();

    assert.deepEqual(calls.slice(1).map((call) => [call.method, call.url, call.body]), [
      ['PUT', '/api/admin/settings/trusted_repo_roots', { value: ['/srv/trusted', '/srv/other'] }],
      ['PUT', '/api/admin/settings/repo_trust_enforce', { value: true }],
      ['PUT', '/api/settings', { ui_repo_trust_card_answered: true }],
    ]);
    assert.equal(mounted.state.payload.answered, true, 'the card is answered once the marker is written');
    assert.deepEqual(store.listed, ['/srv/trusted', '/srv/other'], 'the route stored exactly the ticked set');
    assert.equal(store.enforce, true);
    assert.equal(mounted.element.parentNode, null, 'the answered card goes away');
    assert.equal(mounted.sectionElement.parentNode, host, 'the section stays');
    assert.match(allText(mounted.sectionElement), /Repo trust is ON/, 'and reports enforcement ON');
    assert.ok(buttonFor(mounted.sectionElement, 'Remove', '/srv/trusted'), 'it lists what was ticked before');
    assert.ok(buttonFor(mounted.sectionElement, 'Remove', '/srv/other'), 'and what was ticked on the card');
    assert.equal(buttonFor(mounted.sectionElement, 'Add', '/srv/other'), null, 'which is no longer offered as an Add');
    assert.ok(buttonFor(mounted.sectionElement, 'Add', '/srv/checkouts/ctm'), 'the unticked repo is still a candidate');
  });

  it('a failed flag write leaves the marker unwritten and keeps the card up', async () => {
    const { document, host } = fakeDocument();
    // The third request — after the read and the list write — is the flag write; the marker is never reached.
    const { calls, store, fetchImpl } = routeFetch(PAYLOAD, { failOn: 3 });

    const instance = card.create({ document, fetch: fetchImpl, host });
    await instance.load();
    checkboxes(instance.element)[0].checked = true;
    checkboxes(instance.element)[0].handlers.change[0]();

    await buttonNamed(instance.element, 'Confirm').handlers.click[0]();
    await settled();

    assert.equal(calls.length, 3, 'the read, the list write, then the refused flag write — the marker is never sent');
    assert.deepEqual(calls[2], { url: card.ENFORCE_PATH, method: 'PUT', body: { value: true } });
    assert.equal(store.answered, false, 'nothing marked the card answered');
    assert.equal(instance.state.payload.answered, false);
    assert.equal(instance.element.parentNode, host, 'the card stays mounted');
    assert.match(allText(instance.element), /Could not store your answer/, 'the owner is told');
  });

  it('a failed list write stops the plan before the flag and the marker', async () => {
    const { document, host } = fakeDocument();
    const { calls, store, fetchImpl } = routeFetch(PAYLOAD, { failOn: 2 });

    const instance = card.create({ document, fetch: fetchImpl, host });
    await instance.load();
    await buttonNamed(instance.element, 'Confirm').handlers.click[0]();
    await settled();

    assert.equal(calls.length, 2, 'the read, then the refused list write — nothing after it');
    assert.equal(store.enforce, false, 'enforcement is never turned on over a lost list write');
    assert.equal(store.answered, false);
  });

  it('a successful dismiss answers the card through the marker alone', async () => {
    const { document, host } = fakeDocument();
    const { calls, store, fetchImpl } = routeFetch(PAYLOAD);

    const instance = card.create({ document, fetch: fetchImpl, host });
    await instance.load();

    await buttonNamed(instance.element, 'Not now').handlers.click[0]();
    await settled();

    assert.deepEqual(calls.slice(1).map((call) => [call.method, call.url, call.body]), [
      ['PUT', '/api/settings', { ui_repo_trust_card_answered: true }],
    ], 'one write, the marker');
    assert.equal(instance.state.payload.answered, true);
    assert.equal(store.enforce, false, 'dismissal never turns enforcement on');
    assert.equal(instance.element.parentNode, null, 'the answered card goes away');
  });

  it('an answered card removes itself while the section stays, and an unreadable route renders nothing', async () => {
    const answered = fakeDocument();
    const first = card.create({
      document: answered.document,
      fetch: routeFetch({ ...PAYLOAD, answered: true, enforce: true }).fetchImpl,
      host: answered.host,
    });
    await first.load();
    assert.equal(first.element.parentNode, null, 'nothing asks the question once it has been answered');
    assert.equal(first.sectionElement.parentNode, answered.host, 'the trusted-repos section is still shown');
    assert.match(allText(first.sectionElement), /Repo trust is ON/);
    assert.match(allText(first.sectionElement), /\/srv\/trusted/, 'and lists what is trusted');
    assert.ok(buttonFor(first.sectionElement, 'Remove', '/srv/trusted'), 'every listed entry has a Remove');
    assert.ok(buttonFor(first.sectionElement, 'Add', '/srv/other'), 'every candidate that is not listed has an Add');
    assert.equal(textInputs(first.sectionElement).length, 1, 'and there is one "Add a path" field');

    const broken = fakeDocument();
    const second = card.create({
      document: broken.document,
      fetch: async () => { throw new Error('offline'); },
      host: broken.host,
    });
    await second.load();
    assert.equal(second.element.parentNode, null, 'an unreadable list shows the card nowhere');
    assert.equal(second.sectionElement.parentNode, null, 'and the section nowhere either');
  });

  it('index.html loads the module once, right after setup.js, and it mounts after every SETUP.init', () => {
    // index.html is at its size freeze, so the tag shares setup.js's line; setup.js itself is untouched.
    const tags = INDEX_SOURCE.split('\n').find((line) => line.includes('/js/setup.js?'));
    assert.ok(tags, 'index.html loads setup.js');
    assert.ok(tags.indexOf('/js/setup-repo-trust-card.js') > tags.indexOf('/js/setup.js'), 'the card loads after setup.js');
    assert.equal(INDEX_SOURCE.indexOf('setup-repo-trust-section'), -1, 'no second asset: the section ships in the same file');
    assert.equal(/CTMSetupRepoTrustCard|repo-trust/.test(SETUP_SOURCE), false, 'setup.js carries no card code');

    let inits = 0;
    const fakeRoot = { document: { getElementById: () => null }, fetch() {}, SETUP: { init() { inits += 1; return 'ok'; } } };
    assert.equal(card.hookSetupInit(fakeRoot), true, 'the first hook wraps SETUP.init');
    assert.equal(card.hookSetupInit(fakeRoot), false, 'a second hook leaves the wrapper alone');
    assert.equal(fakeRoot.SETUP.init(), 'ok', 'the wrapped init returns what setup.js returned');
    assert.equal(inits, 1, 'setup.js init ran exactly once');
    // With no Setup host in the page nothing renders; the wrapper still never throws.
    assert.doesNotThrow(() => fakeRoot.SETUP.init());
    assert.equal(inits, 2);
  });

  it('a section Add/Remove/Add-a-path writes the WHOLE list through the admin route, then re-reads', () => {
    // The plan as data: add, remove and a typed path each rewrite the full list, then re-read the route.
    assert.deepEqual(card.sectionPlan(PAYLOAD, { type: 'add', root: '/srv/other' }).requests, [
      { method: 'PUT', path: '/api/admin/settings/trusted_repo_roots', body: { value: ['/srv/trusted', '/srv/other'] } },
      { method: 'GET', path: card.CANDIDATES_PATH },
    ]);
    assert.deepEqual(card.sectionPlan(PAYLOAD, { type: 'remove', root: '/srv/trusted' }).requests, [
      { method: 'PUT', path: '/api/admin/settings/trusted_repo_roots', body: { value: [] } },
      { method: 'GET', path: card.CANDIDATES_PATH },
    ]);
    assert.deepEqual(card.sectionPlan(PAYLOAD, { type: 'addPath', path: '/srv/checkouts/mine' }).requests, [
      { method: 'PUT', path: '/api/admin/settings/trusted_repo_roots', body: { value: ['/srv/trusted', '/srv/checkouts/mine'] } },
      { method: 'GET', path: card.CANDIDATES_PATH },
    ]);
    // A path already in the list is not stored twice, and an unknown action builds nothing.
    assert.deepEqual(card.sectionPlan(PAYLOAD, { type: 'addPath', path: ' /srv/trusted ' }).requests[0].body, { value: ['/srv/trusted'] });
    assert.deepEqual(card.sectionPlan(PAYLOAD, { type: 'nope' }).requests, []);
    assert.equal(card.sectionPlan(PAYLOAD, { type: 'nope' }).ok, false);
  });

  it('the section writes what the DOM clicked, and an invalid path makes NO request', async () => {
    const { document, host } = fakeDocument();
    const { calls, store, fetchImpl } = routeFetch({ ...PAYLOAD, answered: true, enforce: true });

    const instance = card.create({ document, fetch: fetchImpl, host });
    await instance.load();
    assert.equal(calls.length, 1, 'just the read');

    // Add a candidate.
    await buttonFor(instance.sectionElement, 'Add', '/srv/other').handlers.click[0]();
    await settled();
    assert.deepEqual(calls[1], { url: card.TRUSTED_ROOTS_PATH, method: 'PUT', body: { value: ['/srv/trusted', '/srv/other'] } });
    assert.equal(calls[2].method, 'GET', 'the section re-reads the route after every write');
    assert.equal(calls.length, 3);
    assert.deepEqual(store.listed, ['/srv/trusted', '/srv/other']);
    assert.equal(JSON.stringify(calls.map((call) => call.url)).indexOf('repo_trust_enforce'), -1, 'the flag is never written here');

    // Remove one.
    await buttonFor(instance.sectionElement, 'Remove', '/srv/trusted').handlers.click[0]();
    await settled();
    assert.deepEqual(calls[3].body, { value: ['/srv/other'] });
    assert.deepEqual(store.listed, ['/srv/other']);

    // Add a typed absolute path.
    const field = textInputs(instance.sectionElement)[0];
    field.value = '/srv/checkouts/mine';
    await buttonNamed(instance.sectionElement, 'Add path').handlers.click[0]();
    await settled();
    assert.deepEqual(calls[5].body, { value: ['/srv/other', '/srv/checkouts/mine'] });
    assert.deepEqual(store.listed, ['/srv/other', '/srv/checkouts/mine']);

    // A relative path is refused client-side: no request at all. (The write above re-rendered the
    // section, so the field is the one the page now holds.)
    const before = calls.length;
    textInputs(instance.sectionElement)[0].value = 'relative/somewhere';
    await buttonNamed(instance.sectionElement, 'Add path').handlers.click[0]();
    await settled();
    assert.equal(calls.length, before, 'an invalid path makes no request');
    assert.deepEqual(store.listed, ['/srv/other', '/srv/checkouts/mine'], 'and changes nothing');
    assert.match(allText(instance.sectionMessage), /absolute path/, 'the owner is told why');
    // The same rule the admin route validates with (posix absolute or a Windows drive path).
    assert.equal(card.isAbsolutePath('/srv/checkouts/repo'), true);
    assert.equal(card.isAbsolutePath('C:\\src\\repo'), true);
    assert.equal(card.isAbsolutePath('src/repo'), false);
    assert.equal(card.isAbsolutePath(''), false);
    assert.equal(card.sectionPlan(PAYLOAD, { type: 'addPath', path: 'not/absolute' }).ok, false);
  });

  it('the enforcement line follows the route: ON says ON, absent says OFF and names the card', async () => {
    const on = fakeDocument();
    const enforcing = card.create({
      document: on.document,
      fetch: routeFetch({ ...PAYLOAD, answered: true, enforce: true }).fetchImpl,
      host: on.host,
    });
    await enforcing.load();
    assert.match(allText(enforcing.sectionElement), /Repo trust is ON/);
    assert.doesNotMatch(allText(enforcing.sectionElement), /Repo trust is OFF/);

    const off = fakeDocument();
    const notEnforcing = card.create({
      document: off.document,
      fetch: routeFetch(PAYLOAD).fetchImpl,
      host: off.host,
    });
    await notEnforcing.load();
    assert.match(allText(notEnforcing.sectionElement), /Repo trust is OFF/);
    assert.match(allText(notEnforcing.sectionElement), /Confirm on the Repository trust card turns it on/,
      'the OFF line points at the card\'s Confirm — the section writes no flag of its own');
    // The section carries no control that writes the flag.
    assert.equal(buttonsNamed(notEnforcing.sectionElement, 'Turn on').length, 0);

    // A fresh install (the boot seed already wrote the flag) is told enforcement is already ON.
    const seeded = fakeDocument();
    const fresh = card.create({
      document: seeded.document,
      fetch: routeFetch({ ...PAYLOAD, enforce: true }).fetchImpl,
      host: seeded.host,
    });
    await fresh.load();
    assert.match(allText(fresh.element), /Repo trust is already ON for this install/);
  });

  it('a migrated/upgraded home with no answer is flagged "Needs your answer" and says why', async () => {
    // The route sets `needsAnswer: true` on a non-fresh home whose owner never chose; the card shows the
    // Setup panel's own attention pill and names the reason. Nothing else changes: no write is sent.
    const { document, host } = fakeDocument();
    const { calls, fetchImpl } = routeFetch({ ...PAYLOAD, migrated: true, needsAnswer: true });

    const instance = card.create({ document, fetch: fetchImpl, host });
    await instance.load();

    assert.equal(calls.length, 1, 'showing the flag makes no write — just the read');
    assert.match(allText(instance.element), /Needs your answer/, 'the attention pill is on the card');
    assert.match(allText(instance.element), /migrated or upgraded/, 'the copy names why trust is not on');
    const badge = findById(instance.element, card.NEEDS_ANSWER_ID);
    assert.ok(badge, 'the badge carries the stable id');
    assert.equal(badge.className, 'setup-method-badge warn', 'it reuses the Setup panel\'s own badge class');
    // needsAnswer() is the pure reader the render keys off.
    assert.equal(card.needsAnswer({ needsAnswer: true }), true);
    assert.equal(card.needsAnswer({ needsAnswer: false }), false);
    assert.equal(card.needsAnswer(null), false);
  });

  it('a prior choice is never re-prompted — an unflagged migrated payload shows no badge', async () => {
    // `needsAnswer: false` is what the route publishes for a home with `repo_trust_enforce` present
    // (true OR false) or the answered marker present; the card must not add the attention pill.
    for (const payload of [
      { ...PAYLOAD, migrated: true, needsAnswer: false, enforce: true },
      { ...PAYLOAD, migrated: true, needsAnswer: false, enforce: false },
      { ...PAYLOAD, migrated: true, needsAnswer: false, answered: true },
    ]) {
      const { document, host } = fakeDocument();
      const instance = card.create({ document, fetch: routeFetch(payload).fetchImpl, host });
      await instance.load();
      assert.doesNotMatch(allText(instance.element), /Needs your answer/, JSON.stringify(payload.answered));
      assert.doesNotMatch(allText(instance.element), /migrated or upgraded/);
      assert.equal(findById(instance.element, card.NEEDS_ANSWER_ID), null);
    }
  });
});
