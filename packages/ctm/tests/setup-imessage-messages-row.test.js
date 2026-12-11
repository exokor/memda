'use strict';

// The Setup
// macOS Native row's Messages line — status dot + text for the three
// dbPresent/fullDiskAccess/lastIngestAt states, and the SMS/RCS toggle PUTing
// adapters.imessage.services to /api/memda/config. Follows the sliced-VM
// pattern in tests/delegated-workers-ui.test.js / tests/mobile-skill-picker.test.js
// (setup.js has no module.exports and is too large to load whole).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function makeElement(tag) {
  const children = [];
  const el = {
    tagName: tag,
    className: '',
    id: '',
    style: {},
    textContent: '',
    href: '',
    target: '',
    rel: '',
    type: '',
    checked: false,
    children,
    appendChild(c) { children.push(c); return c; },
    set onclick(fn) { this._onclick = fn; },
    get onclick() { return this._onclick; },
    set onchange(fn) { this._onchange = fn; },
    get onchange() { return this._onchange; },
  };
  return el;
}

function loadMacosMessagesHelpers(fetchCalls) {
  const setupPath = path.join(__dirname, '..', 'public', 'js', 'setup.js');
  const src = fs.readFileSync(setupPath, 'utf8');
  const start = src.indexOf('function _renderMacosNativeRow');
  const end = src.indexOf('function _renderSlackRow', start);
  assert.notEqual(start, -1, '_renderMacosNativeRow must exist in setup.js');
  assert.notEqual(end, -1, 'slice must end before _renderSlackRow');
  const slice = src.slice(start, end);

  const context = {
    document: {
      createElement: makeElement,
      createTextNode(text) { return { nodeType: 3, textContent: text }; },
    },
    fetch(url, opts) {
      fetchCalls.push({ url, opts });
      return Promise.resolve({ ok: true, json: async () => ({}) });
    },
    loadConnectedServices() { return Promise.resolve(); },
    _timeAgo(ts) { return ts ? '3 minutes ago' : 'never'; },
    JSON,
    Array,
  };
  vm.createContext(context);
  vm.runInContext(slice, context, { filename: setupPath });
  return context;
}

function findChild(el, tag) {
  return (el.children || []).find((c) => c.tagName === tag) || null;
}

test('Messages line: grey state when the Messages database is not found', () => {
  const ctx = loadMacosMessagesHelpers([]);
  const wrap = ctx._renderMacosMessagesLine({ dbPresent: false, fullDiskAccess: false, lastIngestAt: null, count: null });
  assert.ok(wrap, 'a line should render when messages info is present');
  const dot = wrap.children[0];
  assert.equal(dot.tagName, 'span');
  assert.match(dot.style.background, /666/);
  const label = wrap.children[1];
  assert.equal(label.textContent, 'Messages: Messages database not found');
  assert.equal(findChild(wrap, 'button'), null, 'no FDA button when the db is simply absent');
});

test('Messages line: red state with a Grant Full Disk Access button', () => {
  const fetchCalls = [];
  const ctx = loadMacosMessagesHelpers(fetchCalls);
  const wrap = ctx._renderMacosMessagesLine({ dbPresent: true, fullDiskAccess: false, lastIngestAt: null, count: null });
  const dot = wrap.children[0];
  assert.equal(dot.style.background, '#e03131');
  const label = wrap.children[1];
  assert.equal(label.textContent, 'Messages: Grant Full Disk Access');
  const btn = findChild(wrap, 'button');
  assert.ok(btn, 'expected a Grant Full Disk Access button');
  assert.equal(btn.textContent, 'Grant Full Disk Access');
  btn.onclick();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/capabilities/open-fda');
  assert.equal(fetchCalls[0].opts.method, 'POST');
});

test('Messages line: amber state when ingest has not run yet', () => {
  const ctx = loadMacosMessagesHelpers([]);
  const wrap = ctx._renderMacosMessagesLine({ dbPresent: true, fullDiskAccess: true, lastIngestAt: null, count: null });
  const dot = wrap.children[0];
  assert.equal(dot.style.background, '#e0a040');
  const label = wrap.children[1];
  assert.equal(label.textContent, 'Messages: ingest has not run yet');
});

test('Messages line: green state shows count and synced time', () => {
  const ctx = loadMacosMessagesHelpers([]);
  const wrap = ctx._renderMacosMessagesLine({
    dbPresent: true, fullDiskAccess: true, lastIngestAt: '2026-09-25T00:00:00Z', count: 42,
  });
  const dot = wrap.children[0];
  assert.match(dot.style.background, /9ece6a/);
  const label = wrap.children[1];
  assert.equal(label.textContent, 'Messages: 42 messages · synced 3 minutes ago');
});

test('Messages line: SMS/RCS toggle PUTs services both directions and links to Apple support', () => {
  const fetchCalls = [];
  const ctx = loadMacosMessagesHelpers(fetchCalls);
  const wrap = ctx._renderMacosMessagesLine({
    dbPresent: true, fullDiskAccess: true, lastIngestAt: '2026-09-25T00:00:00Z', count: 1,
    servicesConfigured: ['iMessage'],
  });
  const smsLabelEl = findChild(wrap, 'label');
  assert.ok(smsLabelEl, 'expected an SMS/RCS checkbox label');
  const checkbox = findChild(smsLabelEl, 'input');
  assert.ok(checkbox, 'expected the SMS/RCS checkbox input');
  assert.equal(checkbox.checked, false, 'unchecked when servicesConfigured excludes SMS');

  checkbox.checked = true;
  checkbox.onchange();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/memda/config');
  assert.equal(fetchCalls[0].opts.method, 'PUT');
  assert.deepEqual(JSON.parse(fetchCalls[0].opts.body), { adapters: { imessage: { services: ['iMessage', 'SMS', 'RCS'] } } });

  checkbox.checked = false;
  checkbox.onchange();
  assert.equal(fetchCalls.length, 2);
  assert.deepEqual(JSON.parse(fetchCalls[1].opts.body), { adapters: { imessage: { services: ['iMessage'] } } });

  const link = findChild(wrap, 'a');
  assert.ok(link, 'expected the Text Message Forwarding link');
  assert.equal(link.href, 'https://support.apple.com/en-us/102545');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener');
});

test('Messages line: checkbox starts checked when SMS is already configured', () => {
  const ctx = loadMacosMessagesHelpers([]);
  const wrap = ctx._renderMacosMessagesLine({
    dbPresent: true, fullDiskAccess: true, lastIngestAt: '2026-09-25T00:00:00Z', count: 1,
    servicesConfigured: ['iMessage', 'SMS', 'RCS'],
  });
  const checkbox = findChild(findChild(wrap, 'label'), 'input');
  assert.equal(checkbox.checked, true);
});
