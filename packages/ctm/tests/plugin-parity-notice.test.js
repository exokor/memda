// @test-inputs: ../public/js/plugin-parity-notice.js ../public/index.html

'use strict';

// The public/index.html:7490 row:
// the dashboard's dismissable plugin-drift warning. Pure unit tier — the module is required
// directly (its frozen module.exports), and the one DOM path (`mount`) runs against the same minimal
// DOM double the repo's other public/js tests use (tests/helpers/mr-dom-shim.js). No timer is real
// (pollMs:0 disables the interval) and no network is real (fetchJson/postJson are injected stubs).
//
// Fixtures are synthetic only: ids `example-*`, boxes `box-*`.

const test = require('node:test');
const assert = require('node:assert/strict');

const notice = require('../public/js/plugin-parity-notice.js');
const { createElement, installDocument } = require('./helpers/mr-dom-shim');

// Two synthetic 40-hex commits; the notice shows the first seven chars.
const C1 = '1111111111111111111111111111111111111111';
const C2 = '2222222222222222222222222222222222222222';

function host(missing, extra, mismatch) {
  return { missing: missing || [], extra: extra || [], mismatch: mismatch || [] };
}

function box(over) {
  return Object.assign({
    machineId: 'box-a', displayName: 'box-a', status: 'drift',
    hosts: { ctm: host(), memda: null }, memdaUnreachable: false, pendingRestart: false, reconcile: null,
  }, over || {});
}

function pool(boxes, key) {
  return { ok: true, expected: null, rev: 1, boxes: boxes || [], key: key || 'key-1' };
}

// A minimal localStorage double, plus the throwing shape a private-mode browser presents.
function fakeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

function throwingStorage() {
  return {
    getItem() { throw new Error('storage read refused'); },
    setItem() { throw new Error('storage write refused'); },
    removeItem() { throw new Error('storage remove refused'); },
  };
}

// mr-dom-shim mirrors `data-*` attributes set through setAttribute into `attrs` only (not `dataset`),
// so its `[data-x]` selector does not see them. Walk the tree and read getAttribute instead.
function findAll(root, pred) {
  const out = [];
  const stack = [...(root.children || [])];
  while (stack.length) {
    const node = stack.shift();
    if (pred(node)) out.push(node);
    if (node.children) stack.push(...node.children);
  }
  return out;
}

function elementsWithAttr(root, name) {
  return findAll(root, (node) => node.getAttribute && node.getAttribute(name) != null);
}

function textOf(root) {
  return findAll(root, (node) => true).map((node) => node.textContent || '').join(' ');
}

// ── The line format ───────────────────────────────────────────────────────────────────────

test('a drift box lists missing, extra and a 7-char commit mismatch in one line', () => {
  const drift = pool([box({
    hosts: {
      ctm: host(
        [{ id: 'example-alpha', fixable: true }, { id: 'example-beta', fixable: true }],
        [{ id: 'example-gamma', version: '9.9.9', commit: null }],
        [{ id: 'example-delta', expected: { version: null, commit: C1 }, actual: { version: null, commit: C2, dirty: false } }],
      ),
      memda: null,
    },
  })]);
  assert.deepEqual(notice.noticeLines(drift), [
    'box-a: missing example-alpha, example-beta; extra example-gamma; different version example-delta (expected 1111111, has 2222222)',
  ]);
});

test('a version mismatch with no commits renders the versions, not a hash', () => {
  const drift = pool([box({
    hosts: {
      ctm: host([], [], [{ id: 'example-beta', expected: { version: '1.2.0', commit: null }, actual: { version: '1.3.0', commit: null, dirty: false } }]),
      memda: null,
    },
  })]);
  assert.deepEqual(notice.noticeLines(drift), ['box-a: different version example-beta (expected 1.2.0, has 1.3.0)']);
});

test('a dirty checkout on the expected commit reads "<id> has local changes"', () => {
  const drift = pool([box({
    hosts: {
      ctm: host([], [], [{ id: 'example-alpha', expected: { version: null, commit: C1 }, actual: { version: null, commit: C1, dirty: true } }]),
      memda: null,
    },
  })]);
  assert.deepEqual(notice.noticeLines(drift), ['box-a: example-alpha has local changes']);
});

test('a box marked pendingRestart adds "restart pending"', () => {
  const drift = pool([box({
    hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null },
    pendingRestart: true,
  })]);
  assert.deepEqual(notice.noticeLines(drift), ['box-a: missing example-alpha; restart pending']);
});

test('Memda-host rows fold into the same clause with a "(memda)" suffix on the id', () => {
  const drift = pool([box({
    hosts: {
      ctm: host(),
      memda: host([{ id: 'example-beta', fixable: true }], [{ id: 'example-gamma', version: null, commit: null }], []),
    },
  })]);
  assert.deepEqual(notice.noticeLines(drift), ['box-a: missing example-beta (memda); extra example-gamma (memda)']);
});

test('a missing row with fixable:false adds "no install source in the expected set"', () => {
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: false }]), memda: null } })]);
  assert.deepEqual(notice.noticeLines(drift), ['box-a: missing example-alpha; no install source in the expected set']);
});

test('an unreported box says "update CTM on <box> to report plugins"', () => {
  const drift = pool([box({ status: 'unreported', hosts: { ctm: host(), memda: null } })]);
  assert.deepEqual(notice.noticeLines(drift), ['update CTM on box-a to report plugins']);
});

test('an unreachable box says "<box>: not reachable"', () => {
  const drift = pool([box({ status: 'unreachable', displayName: 'box-b' })]);
  assert.deepEqual(notice.noticeLines(drift), ['box-b: not reachable']);
});

test('parity and no_expectation boxes produce no line, and order follows the report', () => {
  const drift = pool([
    box({ machineId: 'box-a', displayName: 'box-a', status: 'parity' }),
    box({ machineId: 'box-b', displayName: 'box-b', status: 'drift', hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } }),
    box({ machineId: 'box-c', displayName: 'box-c', status: 'no_expectation' }),
  ]);
  assert.deepEqual(notice.noticeLines(drift), ['box-b: missing example-alpha']);
});

// ── The dismissal policy ──────────────────────────────────────────────────────────────────

test('dismiss stores the key; the same key stays hidden; a changed key shows again', () => {
  const storage = fakeStorage();
  const episode = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'key-1');

  assert.equal(notice.shouldShow(episode, storage), true, 'undismissed attention shows');
  assert.equal(notice.dismiss(episode, storage), true);
  assert.equal(storage.getItem('ctm.pluginParityDismissed'), 'key-1');
  assert.equal(notice.shouldShow(episode, storage), false, 'the same key stays hidden');

  const next = pool([box({ hosts: { ctm: host([{ id: 'example-beta', fixable: true }]), memda: null } })], 'key-2');
  assert.equal(notice.shouldShow(next, storage), true, 'a changed key shows again');
});

test('when no box needs attention the stored key is cleared', () => {
  const storage = fakeStorage({ 'ctm.pluginParityDismissed': 'stale-key' });
  const clean = pool([box({ status: 'parity' }), box({ status: 'no_expectation' })], 'parity-key');

  assert.equal(notice.shouldShow(clean, storage), false);
  assert.equal(storage.getItem('ctm.pluginParityDismissed'), null, 'parity clears the stored key');
});

test('a storage that throws never breaks the policy', () => {
  const storage = throwingStorage();
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'key-1');

  assert.equal(notice.shouldShow(drift, storage), true, 'an unreadable dismissal shows the banner');
  assert.equal(notice.shouldShow(pool([box({ status: 'parity' })], 'k'), storage), false, 'clearing on a throwing store is a no-op, not a throw');
  assert.doesNotThrow(() => notice.dismiss(drift, storage));
});

// ── mount: the rendered banner ───────────────────────────────────────────────────────────────────

installDocument();

function mountWith(data, opts) {
  const root = createElement('div');
  const calls = [];
  const posts = [];
  const options = opts || {};
  const handle = notice.mount({
    root,
    storage: options.storage || fakeStorage(),
    pollMs: 0,
    fetchJson: options.fetchJson || (async (url) => { calls.push(url); return data; }),
    postJson: options.postJson || (async (url, body) => {
      posts.push({ url, body });
      return { ok: true, status: 200, json: { result: 'installed 1 plugin' } };
    }),
  });
  return { root, handle, calls, posts };
}

test('mount paints one line per drifted box, a Fix per fixable box, a dismiss and a How-to-fix link', async () => {
  const drift = {
    ok: true, rev: 1, key: 'k1',
    boxes: [
      box({ machineId: 'box-a', displayName: 'box-a', hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } }),
      box({ machineId: 'box-b', displayName: 'box-b', status: 'unreachable' }),
    ],
  };
  const { root, handle, calls } = mountWith(drift);
  await handle.refresh();

  assert.equal(root.style.display, 'flex');
  assert.ok(calls.length >= 1, 'the mount reads the pool report');
  assert.deepEqual([...new Set(calls)], ['/api/pool/plugins'], 'the only URL read is the pool report');
  assert.match(textOf(root), /box-a: missing example-alpha/);
  assert.match(textOf(root), /box-b: not reachable/);
  // one Fix, and only for the box with a fixable row (box-b is unreachable).
  const fixButtons = elementsWithAttr(root, 'data-fix-machine');
  assert.equal(fixButtons.length, 1);
  assert.equal(fixButtons[0].getAttribute('data-fix-machine'), 'box-a');
  assert.equal(elementsWithAttr(root, 'data-plugin-parity-dismiss').length, 1);
  const howTo = elementsWithAttr(root, 'data-plugin-parity-howto')[0];
  assert.equal(howTo.textContent, 'How to fix');
  assert.equal(howTo.href, 'https://memda.sh/guides/plugin-parity/');
});

test('an unreported box gets no Fix button', async () => {
  const drift = pool([box({ status: 'unreported' })], 'k-u');
  const { root, handle } = mountWith(drift);
  await handle.refresh();
  assert.equal(elementsWithAttr(root, 'data-fix-machine').length, 0);
  assert.match(textOf(root), /update CTM on box-a to report plugins/);
});

test('the ✕ hides the banner for the episode and stores its key', async () => {
  const storage = fakeStorage();
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'k1');
  const { root, handle } = mountWith(drift, { storage });
  await handle.refresh();
  assert.equal(root.style.display, 'flex');

  elementsWithAttr(root, 'data-plugin-parity-dismiss')[0].click();
  assert.equal(root.style.display, 'none');
  assert.equal(storage.getItem('ctm.pluginParityDismissed'), 'k1');
});

test('a stored key hides the same episode on mount, and a changed key shows it', async () => {
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'k1');

  const hidden = mountWith(drift, { storage: fakeStorage({ 'ctm.pluginParityDismissed': 'k1' }) });
  await hidden.handle.refresh();
  assert.equal(hidden.root.style.display, 'none', 'the dismissed episode stays hidden after reload');

  const changed = mountWith(drift, { storage: fakeStorage({ 'ctm.pluginParityDismissed': 'older-key' }) });
  await changed.handle.refresh();
  assert.equal(changed.root.style.display, 'flex', 'a changed key shows again');
});

test('mount: a failed drift read renders nothing at all (no error banner)', async () => {
  const { root, handle } = mountWith(null, { fetchJson: async () => { throw new Error('offline'); } });
  await handle.refresh();
  assert.equal(root.style.display, 'none');
  assert.equal(root.children.length, 0);
});

test('mount: an ok:false body renders nothing', async () => {
  const { root, handle } = mountWith({ ok: false, code: 'pool_config_unavailable' });
  await handle.refresh();
  assert.equal(root.style.display, 'none');
  assert.equal(root.children.length, 0);
});

test('mount: Fix posts { machineId } and shows the server result text', async () => {
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'k1');
  const { root, handle, posts } = mountWith(drift);
  await handle.refresh();

  elementsWithAttr(root, 'data-fix-machine')[0].click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(posts, [{ url: '/api/pool/plugins/fix', body: { machineId: 'box-a' } }]);
  assert.equal(elementsWithAttr(root, 'data-plugin-parity-result')[0].textContent, 'installed 1 plugin');
});

test('mount: a rejected Fix shows a failure line, never an unhandled rejection', async () => {
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'k1');
  const { root, handle } = mountWith(drift, { postJson: async () => { throw new Error('http 502'); } });
  await handle.refresh();

  elementsWithAttr(root, 'data-fix-machine')[0].click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.match(elementsWithAttr(root, 'data-plugin-parity-result')[0].textContent, /^Fix failed\./);
});

test('mount: a fix body without text summarises the reconcile summary', async () => {
  const drift = pool([box({ hosts: { ctm: host([{ id: 'example-alpha', fixable: true }]), memda: null } })], 'k1');
  const { root, handle } = mountWith(drift, {
    postJson: async () => ({ ok: true, status: 200, json: { reconcile: { installed: ['example-alpha'], needsSource: [], failed: [], pendingRestart: true } } }),
  });
  await handle.refresh();
  elementsWithAttr(root, 'data-fix-machine')[0].click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elementsWithAttr(root, 'data-plugin-parity-result')[0].textContent, 'installed 1; restart pending');
});

// ── The Fix result text for a FORWARDED (peer) Fix and the owner-channel refusal codes ─────

test('a forwarded Fix renders the PEER\'s own summary exactly as a self Fix would', () => {
  // Part C: the peer's answer carries `summary` (its own ReconcileSummary) and `forwardedTo`;
  // the formatter reads the same `summary` a self Fix returns, so the line is identical.
  assert.equal(
    notice.fixResultText({
      ok: true, machineId: 'box-b', forwardedTo: 'box-b',
      summary: { installed: ['example-alpha'], needsSource: [], failed: [], pendingRestart: true },
      restart: null,
    }),
    'installed 1; restart pending',
  );
  // The older `reconcile` spelling is still honoured.
  assert.equal(
    notice.fixResultText({ ok: true, forwardedTo: 'box-b', reconcile: { installed: ['example-alpha'], needsSource: [], failed: [], pendingRestart: false } }),
    'installed 1',
  );
});

test('the owner-channel refusal codes each read as a short plain line', () => {
  assert.equal(notice.fixResultText({ ok: false, code: 'owner_required' }), 'Only the owner can fix plugins.');
  assert.equal(notice.fixResultText({ ok: false, code: 'owner_channel_required' }),
    'No owner channel to that box — Fix it from its own dashboard.');
  assert.equal(notice.fixResultText({ ok: false, code: 'machine_unreachable' }), 'That box could not be reached.');
});

test('a server sentence still wins over a code, and an unknown code falls through to the summary', () => {
  assert.equal(notice.fixResultText({ ok: false, code: 'owner_required', message: 'server says no' }), 'server says no');
  assert.equal(notice.fixResultText({ ok: false, code: 'something_else' }), '');
});

// ── index.html wiring ────────────────────────────────────────────────────────────────────────────

test('index.html loads the module and mounts it into its own container', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /<script src="js\/plugin-parity-notice\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/);
  assert.match(html, /id="plugin-parity-banner"/);
  assert.match(html, /CTMPluginParityNotice\.mount\(\{ root: document\.getElementById\('plugin-parity-banner'\) \}\)/);
});
