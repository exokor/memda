'use strict';

// The Recent Sessions pane stops printing one always-visible line per failed member and prints ONE ⓘ
// button in its header row (public/index.html #recent-fleet-info) whose tooltip carries the lines.
// Two registry rows carrying the same display name collapse into ONE line with a " (2 instances)"
// suffix; the trigger is a focusable button described by a role=tooltip element;
// with nothing to say the icon is hidden and takes no height.
//
// The copy strings are the pre-change ones, verbatim.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'recent-machine-source.js'), 'utf8');
const {
  recentFleetStatusText,
  recentFleetStatusGroups,
  renderRecentFleetStatus,
  recentNoteFleetBody,
} = require('../public/js/core/recent-machine-source.js');

const TIMEOUT_LINE = "Z9EXAMPLEX didn't answer in time — its sessions are missing";

test('two members with the same name and status collapse into ONE line with "(2 instances)"', () => {
  const groups = recentFleetStatusGroups([
    { machine_id: 'ctm-self', machine_name: 'hub-host', status: 'ok' },
    { machine_id: 'ctm-Z9EXAMPLEX-3456', machine_name: 'Z9EXAMPLEX', status: 'timeout' },
    { machine_id: 'dev-oss-6471', machine_name: 'Z9EXAMPLEX', status: 'timeout' },
  ], 1_000);
  assert.equal(groups.length, 1, 'one line, not one per row — the bug this change fixes');
  assert.equal(groups[0].text, TIMEOUT_LINE + ' (2 instances)');
  assert.equal(groups[0].count, 2);
  assert.deepEqual(groups[0].ids, ['ctm-Z9EXAMPLEX-3456', 'dev-oss-6471'], 'ids stay for the tooltip');
});

test('the same name with DIFFERENT statuses stays two lines, and a lone member has no suffix', () => {
  const groups = recentFleetStatusGroups([
    { machine_id: 'b1', machine_name: 'Box A', status: 'timeout' },
    { machine_id: 'b2', machine_name: 'Box A', status: 'unreachable' },
    { machine_id: 'b3', machine_name: 'Box B', status: 'unreachable' },
  ], 1_000);
  assert.deepEqual(groups.map((g) => g.text), [
    "Box A didn't answer in time — its sessions are missing",
    'Box A is unreachable — its sessions are missing',
    'Box B is unreachable — its sessions are missing',
  ]);
  assert.deepEqual(groups.map((g) => g.count), [1, 1, 1]);
  // A nameless member shows the generic word, never its id (the id still rides in `ids`).
  assert.deepEqual(recentFleetStatusGroups([{ machine_id: 'b9', status: 'error' }], 1_000), [
    { text: 'another machine returned an error — its sessions are missing', count: 1, ids: ['b9'] },
  ]);
});

test('three instances of one notice read "(3 instances)"; every member ok (or no body) is []', () => {
  const three = recentFleetStatusGroups([
    { machine_id: 'a', machine_name: 'Same', status: 'skipped' },
    { machine_id: 'b', machine_name: 'Same', status: 'skipped' },
    { machine_id: 'c', machine_name: 'Same', status: 'skipped' },
  ], 1_000);
  assert.deepEqual(three, [{ text: 'Same is unreachable — its sessions are missing (3 instances)', count: 3, ids: ['a', 'b', 'c'] }]);
  assert.deepEqual(recentFleetStatusGroups([{ machine_id: 'a', status: 'ok' }]), []);
  assert.deepEqual(recentFleetStatusGroups([]), []);
  assert.deepEqual(recentFleetStatusGroups(null), []);
  assert.deepEqual(recentFleetStatusGroups(undefined), []);
});

test('the stale line keeps its floored age buckets (the copy strings are unchanged)', () => {
  const stale = (as_of, now) => recentFleetStatusGroups(
    [{ machine_id: 'b1', machine_name: 'Box A', status: 'stale', as_of }], now,
  )[0].text;
  assert.equal(stale(1_000, 1_000), 'Box A: showing its list from 1 s ago');
  assert.equal(stale(1_000, 1_000 + 59_999), 'Box A: showing its list from 59 s ago');
  assert.equal(stale(1_000, 1_000 + 60_000), 'Box A: showing its list from 1 min ago');
  assert.equal(stale(1_000, 1_000 + 60 * 60_000), 'Box A: showing its list from 1 h ago');
  assert.equal(stale(1_000, 1_000 + 24 * 3_600_000), 'Box A: showing its list from 1 d ago');
});

test('the old always-visible line block is gone from the module and #recent-fleet-status is never built', () => {
  assert.doesNotMatch(SOURCE, /recent-fleet-status/, 'the inline line block is deleted, not hidden');
  assert.match(SOURCE, /recent-fleet-info/, 'the header-row anchor is the only element this module owns');
  const host = fakeDom();
  try {
    renderRecentFleetStatus([]);
    assert.equal(host.el.hidden, true, 'no notices -> hidden');
    assert.deepEqual(host.el.children, [], 'and it renders nothing at all');
    assert.notEqual(host.el.className, 'machine-info', 'an empty host is not even a tooltip wrapper');
  } finally { teardownDom(); }
});

test('the trigger is a focusable BUTTON described by a role=tooltip element', () => {
  const host = fakeDom();
  try {
    renderRecentFleetStatus(recentFleetStatusGroups([
      { machine_id: 'ctm-Z9EXAMPLEX-3456', machine_name: 'Z9EXAMPLEX', status: 'timeout' },
      { machine_id: 'dev-oss-6471', machine_name: 'Z9EXAMPLEX', status: 'timeout' },
      { machine_id: 'b2', machine_name: 'Box B', status: 'unreachable' },
    ], 1_000));
    assert.equal(host.el.hidden, false, 'a notice shows the icon');
    assert.equal(host.el.className, 'machine-info');
    assert.equal(host.el.children.length, 2, 'the icon and its tooltip, nothing else');

    const btn = host.el.children[0];
    assert.equal(btn.tagName, 'BUTTON', 'a focusable button, reachable by Tab');
    assert.equal(btn.getAttribute('type'), 'button');
    assert.equal(btn.className, 'machine-info-icon');
    assert.equal(btn.getAttribute('aria-label'), '2 machine notices', 'the label is the LINE count');
    const describedBy = btn.getAttribute('aria-describedby');
    assert.ok(describedBy, 'the trigger describes itself with the tooltip');

    const tip = host.el.children[1];
    assert.equal(tip.tagName, 'SPAN');
    assert.equal(tip.getAttribute('role'), 'tooltip');
    assert.equal(tip.getAttribute('id'), describedBy, 'aria-describedby resolves to the tooltip element');
    assert.equal(tip.className, 'machine-info-tip');
    assert.deepEqual(tip.children.map((line) => line.textContent), [
      TIMEOUT_LINE + ' (2 instances)',
      'Box B is unreachable — its sessions are missing',
    ], 'the tooltip carries the deduplicated lines as text');
    assert.equal(tip.children[0].title, 'ctm-Z9EXAMPLEX-3456, dev-oss-6471', 'the ids disambiguate the collapsed line');

    // One notice reads "1 machine notice" (never "1 machine notices").
    renderRecentFleetStatus(recentFleetStatusGroups([{ machine_id: 'b1', machine_name: 'Box A', status: 'timeout' }], 1_000));
    assert.equal(host.el.children[0].getAttribute('aria-label'), '1 machine notice');
  } finally { teardownDom(); }
});

test('dismissal + placement are the ONE shared watcher\'s job — no listener lives here', () => {
  const host = fakeDom();
  try {
    renderRecentFleetStatus([{ text: 'Box A is unreachable — its sessions are missing', count: 1, ids: ['b1'] }]);
    // The wrapper keeps the shared `.machine-info` class the delegated watcher
    // (public/js/machine-pool-shared.js machineInfoTipWatch, self-installed at load) finds — and that
    // watcher scopes Escape to the wrapper the reader is ON. The per-surface listeners that used to be
    // installed here dismissed un-scoped, which is the leak the lead's browser check found (Escape on
    // this ⓘ left every machine card unable to show its tooltip until the pointer left).
    assert.equal(host.el.className, 'machine-info');
    assert.deepEqual(host.el.listeners, {}, 'no listener on the wrapper');
    assert.deepEqual(host.el.children[0].listeners, {}, 'no listener on the trigger');
    assert.deepEqual(host.doc.listenerCount, {}, 'and none on the document');
    assert.doesNotMatch(SOURCE, /addEventListener/, 'the shared watcher is the only Escape/placement owner');
    assert.doesNotMatch(SOURCE, /machine-info-dismissed[^\n]*add/, 'this module never adds the dismissal class');
  } finally { teardownDom(); }
});

test('a machine-name with markup stays plain text (textContent, never innerHTML)', () => {
  const host = fakeDom();
  try {
    const evil = '<img src=x onerror=alert(1)>';
    renderRecentFleetStatus(recentFleetStatusGroups([{ machine_id: 'b1', machine_name: evil, status: 'timeout' }], 1_000));
    const tip = host.el.children[1];
    assert.equal(tip.children[0].textContent, evil + " didn't answer in time — its sessions are missing");
    assert.doesNotMatch(SOURCE, /\.innerHTML/, 'the module never builds markup from machine names');
  } finally { teardownDom(); }
});

test('the fleet body path renders the icon and clears it for a hub/machine body', () => {
  const host = fakeDom();
  try {
    recentNoteFleetBody({ machines: [{ machine_id: 'b1', machine_name: 'Box A', status: 'timeout' }] }, 1_000);
    assert.equal(host.el.hidden, false);
    assert.equal(host.el.children.length, 2);
    recentNoteFleetBody({ sessions: [] });
    assert.equal(host.el.hidden, true, 'a hub body clears the previous fleet notice');
    assert.deepEqual(host.el.children, []);
  } finally { teardownDom(); }
});

test('the module ships the new name and no longer exports the line-array renderer input', () => {
  assert.equal(typeof recentFleetStatusGroups, 'function');
  assert.equal(typeof renderRecentFleetStatus, 'function');
  assert.equal(recentFleetStatusText, undefined, 'replaced by recentFleetStatusGroups');
});

// ── A minimal DOM: only what renderRecentFleetStatus touches ──────────────────────────────────────

function makeClassList() {
  const set = new Set();
  return {
    add: (name) => set.add(name),
    remove: (name) => set.delete(name),
    contains: (name) => set.has(name),
  };
}

function node(tagName, created) {
  const el = {
    tagName: String(tagName).toUpperCase(),
    id: '',
    className: '',
    title: '',
    hidden: false,
    children: [],
    attributes: {},
    listeners: {},
    classList: makeClassList(),
    setAttribute(key, value) { this.attributes[String(key)] = String(value); },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, String(key)) ? this.attributes[String(key)] : null; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; },
    addEventListener(type, handler) { this.listeners[String(type)] = handler; },
  };
  // A real node's textContent setter REPLACES all children; the renderer depends on that.
  Object.defineProperty(el, 'textContent', {
    get() { return this.children.map((child) => child.textContent).join(''); },
    set(value) {
      this.children.length = 0;
      if (value) this.children.push({ textContent: String(value) });
    },
  });
  if (created) created.push(el);
  return el;
}

let activeHost = null;

/** Install a document carrying #recent-fleet-info, exactly as public/index.html now does. */
function fakeDom() {
  const el = node('span');
  el.id = 'recent-fleet-info';
  activeHost = el;
  const listeners = {};
  const listenerCount = {};
  const doc = {
    listeners,
    listenerCount,
    getElementById: (id) => (id === 'recent-fleet-info' ? el : null),
    createElement: (tag) => node(tag),
    addEventListener(type, handler) {
      const key = String(type);
      listeners[key] = handler;
      listenerCount[key] = (listenerCount[key] || 0) + 1;
    },
  };
  globalThis.document = doc;
  return { el, doc };
}

function teardownDom() { delete globalThis.document; activeHost = null; }

test('the renderer is a DOM no-op without a document, and with no anchor element', () => {
  assert.equal(activeHost, null);
  assert.equal(renderRecentFleetStatus([{ text: 'x', count: 1, ids: [] }]), undefined);
  assert.equal(renderRecentFleetStatus([]), undefined);
  assert.equal(renderRecentFleetStatus(null), undefined);
  // A page that has not been reloaded yet carries no #recent-fleet-info: nothing to do, never a throw.
  globalThis.document = { getElementById: () => null, createElement: (tag) => node(tag) };
  try {
    assert.equal(renderRecentFleetStatus([{ text: 'x', count: 1, ids: [] }]), undefined);
  } finally { teardownDom(); }
});
