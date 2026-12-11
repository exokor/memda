// @test-inputs: ../public/js/core/away-banner.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/index.html ../public/js/index/

'use strict';

// The sessions sidebar's away banner. The module is exercised through require() (its module.exports) and
// once in a vm classic-script realm, exactly how public/index.html loads it — where the page globals
// (`window`, `document`, `state`, `fetch`) are the real ones it auto-starts with.
//
// No real timers and no network anywhere: every schedule is captured by an injected setTimeoutFn and
// every read by an injected fetchImpl, so each case drives the chain tick by tick. The DOM is a
// minimal double in the shape tests/recent-machine-source.test.js uses (getElementById /
// createElement / insertBefore / closest), including the one real-DOM property the renderer relies on:
// setting `textContent` REPLACES every child.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const AWAY = require('../public/js/core/away-banner.js');
// The shared facts adapter both readers build — the sidebar (away-banner.js) and the
// Machines page (public/js/app/machines-page.js) — required directly so the page's own data source is
// pinned here, in this file, rather than only through this module's re-export.
const VM = require('../public/js/machines-view-model.js');
const AWAY_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'away-banner.js'), 'utf8');
const VM_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-view-model.js'), 'utf8');
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const NOW = 1750000000000;
const SENTENCE = "You're away from your machines — open them through Hub Two";

// ── fixtures: the /api/machines body the sidebar reads ───────────────────────────────────────────
// The server-computed uplink projection (lib/pool-uplink-boot.js uplinkSummary).
const UPLINK = {
  state: 'dialing', coordinatorId: 'hub-2', coordinatorName: 'Hub Two',
  linked: true, openUrl: 'https://hub-two.example:3456',
};

function row(id, extra) {
  return Object.assign({ instanceId: id, displayName: id, health: 'reachable' }, extra || {});
}

/** The coordinator's row: unreachable over the LAN (it is reached over the uplink). */
const COORD_ROW = row('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: NOW - 300000 });

/** A member the hub can still reach directly — this is what makes it NOT away. */
const LAN_ROW = row('box-a', { displayName: 'Box A', health: 'reachable', lastProbePath: { kind: 'local_network', url: 'http://192.0.2.9:3456', checkedAt: NOW } });

/** A GET /api/machines body, away unless overridden. */
function body(over) {
  return Object.assign({
    machines: [COORD_ROW],
    hubNetworkSuspect: false,
    selfHub: { instanceId: 'hub-1', displayName: 'Laptop A', uplink: UPLINK },
  }, over || {});
}

/** The same body with one `selfHub.uplink` field replaced. */
function uplinkBody(over) {
  return body({ selfHub: { instanceId: 'hub-1', displayName: 'Laptop A', uplink: Object.assign({}, UPLINK, over) } });
}

// ── the DOM double ───────────────────────────────────────────────────────────────────────────────
function makeEl(tag) {
  const el = {
    tagName: tag, id: '', className: '', hidden: false, style: {}, attributes: {}, children: [], parentNode: null,
    setAttribute(key, value) { this.attributes[key] = String(value); },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(node, ref) {
      node.parentNode = this;
      const at = this.children.indexOf(ref);
      this.children.splice(at < 0 ? this.children.length : at, 0, node);
      return node;
    },
  };
  Object.defineProperty(el, 'textContent', {
    get() { return this.children.map((child) => child.textContent).join(''); },
    set(value) {
      this.children.length = 0;
      if (value) this.children.push({ textContent: String(value) });
    },
  });
  return el;
}

/** A document with the real #recent-search inside its .search-row, plus every element it created. */
function makeDocument() {
  const created = [];
  const root = makeEl('body');
  const searchRow = makeEl('div');
  searchRow.className = 'search-row';
  const search = makeEl('input');
  search.id = 'recent-search';
  // Exactly the anchor renderRecentFleetStatus uses: the whole flex row, not the input.
  search.closest = (selector) => (selector === '.search-row' ? searchRow : null);
  searchRow.appendChild(search);
  root.appendChild(searchRow);
  const doc = {
    visibilityState: 'visible',
    readyState: 'complete',
    getElementById(id) {
      if (id === 'recent-search') return search;
      return created.find((el) => el.id === id) || null;
    },
    createElement(tag) { const el = makeEl(tag); created.push(el); return el; },
  };
  return { doc, root, searchRow, search, created };
}

// ── the timer double ─────────────────────────────────────────────────────────────────────────────
/** A captured setTimeout chain: nothing fires until the test says so. */
function makeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    pending,
    setTimeoutFn(fn, ms) { seq += 1; pending.set(seq, { fn, ms }); return seq; },
    clearTimeoutFn(id) { pending.delete(id); },
    /** The one pending timer: its delay, and its callback fired (removed from the chain). */
    next() {
      const [id, entry] = [...pending.entries()][0] || [];
      assert.ok(entry, 'expected a pending timer');
      pending.delete(id);
      entry.fn();
      return entry.ms;
    },
    delays() { return [...pending.values()].map((entry) => entry.ms); },
  };
}

/**
 * Let every promise in the tick's chain settle. The chain is `fetch → json → render → schedule`
 * (four hops); eight microtask turns is slack for the branch a case actually takes.
 */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

const res = (status, payload) => ({ status, json: async () => payload });

// ── fixtures: the /api/owner-presence body the sentence may use ────────────────────────
// The wire shape, narrowed to what machinesVmOwnerHost reads: `active.machine` plus its confidence.
// 'laptop-a'/'desk-b' are the placeholder names the privacy rules ask for.
function presenceBody(over) {
  return Object.assign({
    ok: true, at: NOW,
    active: { machine: { instanceId: 'box-1', displayName: 'laptop-a' }, surface: 'web', state: 'active', inputAgeMs: 0, confidence: 'fresh', heardAgeMs: 0 },
  }, over || {});
}
const PRESENT_SENTENCE = "You're on laptop-a — open them through Hub Two";

/** Start a banner over the given read, and hand back the captured timers + rendered document. */
function start(read, extra) {
  const timers = makeTimers();
  const dom = makeDocument();
  const calls = [];
  const controller = AWAY.startAwayBanner(Object.assign({
    doc: dom.doc,
    fetchImpl: (url) => { calls.push(url); return read(url); },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    token: 'tok-1',
    now: () => NOW,
  }, extra || {}));
  return { timers, dom, calls, controller };
}

const bannerEl = (dom) => dom.created.find((el) => el.id === 'sidebar-away-banner') || null;

// ── the fact ────────────────────────────────────────────────────────────────────────────
test('a linked uplink with no local-network member yields the away sentence and the origin', () => {
  assert.deepEqual(AWAY.awayBannerFromMachines(body(), NOW), {
    sentence: SENTENCE,
    href: 'https://hub-two.example:3456',
  });
});

test('a second member reachable on the local network is not "away" — no banner', () => {
  assert.equal(AWAY.awayBannerFromMachines(body({ machines: [COORD_ROW, LAN_ROW] }), NOW), null);
  // The coordinator's OWN lan row does not cancel it: it is reached over the uplink.
  assert.deepEqual(
    AWAY.awayBannerFromMachines(body({ machines: [row('hub-2', { displayName: 'Hub Two', health: 'reachable', lastProbePath: { kind: 'local_network', url: 'http://192.0.2.5:3456' } })] }), NOW),
    { sentence: SENTENCE, href: 'https://hub-two.example:3456' },
  );
});

test('an unlinked uplink — or none at all — is not "away"', () => {
  assert.equal(AWAY.awayBannerFromMachines(uplinkBody({ linked: false }), NOW), null);
  assert.equal(AWAY.awayBannerFromMachines(uplinkBody({ linked: undefined }), NOW), null);
  assert.equal(AWAY.awayBannerFromMachines(body({ selfHub: { instanceId: 'hub-1', uplink: null } }), NOW), null);
  assert.equal(AWAY.awayBannerFromMachines(body({ selfHub: { instanceId: 'hub-1' } }), NOW), null);
  // A payload that is not a /api/machines body at all is "nothing to say", never a throw.
  assert.equal(AWAY.awayBannerFromMachines(null, NOW), null);
  assert.equal(AWAY.awayBannerFromMachines('nope', NOW), null);
});

test('the sentence is the view model\'s own, and a nameless coordinator still reads as one', () => {
  assert.equal(AWAY.awayBannerFromMachines(uplinkBody({ coordinatorName: '' }), NOW).sentence,
    "You're away from your machines — open them through the coordinator");
  // The name is echoed verbatim (it is server text; escaping is the renderer's job, never a rewrite).
  assert.equal(AWAY.awayBannerFromMachines(uplinkBody({ coordinatorName: 'Hub <b>Two</b>' }), NOW).sentence,
    "You're away from your machines — open them through Hub <b>Two</b>");
});

test('a non-http(s) openUrl keeps the sentence and carries NO href (the view model\'s filter)', () => {
  for (const openUrl of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://hub.example', 'not a url', '', null]) {
    const banner = AWAY.awayBannerFromMachines(uplinkBody({ openUrl }), NOW);
    assert.equal(banner.sentence, SENTENCE, `${openUrl}: the banner itself stands`);
    assert.equal(banner.href, '', `${openUrl}: no link`);
  }
});

// ── the render ───────────────────────────────────────────────────────────────────────────────────
test('the banner is created once, above the .search-row that holds #recent-search', () => {
  const dom = makeDocument();
  AWAY.renderAwayBanner({ sentence: SENTENCE, href: 'https://hub-two.example:3456' }, dom.doc);
  const el = bannerEl(dom);
  assert.ok(el, 'the element exists');
  assert.equal(el.className, 'sidebar-away-banner');
  assert.deepEqual(el.attributes, { role: 'status' });
  assert.equal(el.style.cssText, 'font-size:11px;padding:2px 8px;color:var(--fg-dim);');
  assert.equal(dom.created.filter((node) => node.id === 'sidebar-away-banner').length, 1);
  assert.equal(dom.searchRow.parentNode.children.indexOf(el), dom.searchRow.parentNode.children.indexOf(dom.searchRow) - 1,
    'immediately BEFORE the search row (the same anchor renderRecentFleetStatus is inserted after)');
  assert.equal(el.hidden, false);

  // A re-render reuses the SAME element — it is never re-created, and never grows a second copy.
  AWAY.renderAwayBanner({ sentence: 'second', href: '' }, dom.doc);
  assert.equal(dom.created.filter((node) => node.id === 'sidebar-away-banner').length, 1);
  assert.equal(el.textContent, 'second');
});

test('the sentence is text and the link is the coordinator\'s origin', () => {
  const dom = makeDocument();
  AWAY.renderAwayBanner(AWAY.awayBannerFromMachines(uplinkBody({ coordinatorName: 'Hub <b>Two</b>' }), NOW), dom.doc);
  const el = bannerEl(dom);
  const [label, link] = el.children;
  assert.equal(label.tagName, 'span');
  assert.equal(label.textContent, "You're away from your machines — open them through Hub <b>Two</b>");
  // textContent is the whole write: the markup in the name stays text, and no element was parsed.
  assert.equal(label.children.length, 1);
  assert.equal(link.tagName, 'a');
  assert.deepEqual(link.attributes, { href: 'https://hub-two.example:3456', target: '_blank', rel: 'noopener' });
  assert.equal(link.textContent, 'Open');
});

test('null hides and clears the banner; a non-away payload never creates one', () => {
  const dom = makeDocument();
  // Nothing to say, nothing on screen: no element is ever created.
  AWAY.renderAwayBanner(null, dom.doc);
  assert.equal(bannerEl(dom), null);

  AWAY.renderAwayBanner({ sentence: SENTENCE, href: 'https://hub-two.example:3456' }, dom.doc);
  const el = bannerEl(dom);
  assert.equal(el.children.length, 2, 'the sentence and its link');
  AWAY.renderAwayBanner(null, dom.doc);
  assert.equal(el.hidden, true);
  assert.equal(el.textContent, '', 'the sentence AND its link are cleared');
  assert.equal(el.children.length, 0, 'the element itself is reused, never removed');

  // The full path: a body that stops being away hides what the previous read painted.
  AWAY.renderAwayBanner(AWAY.awayBannerFromMachines(body(), NOW), dom.doc);
  assert.equal(el.hidden, false);
  AWAY.renderAwayBanner(AWAY.awayBannerFromMachines(body({ machines: [COORD_ROW, LAN_ROW] }), NOW), dom.doc);
  assert.equal(el.hidden, true);
  assert.equal(el.textContent, '');

  // No DOM at all (node) is a no-op, never a throw.
  assert.equal(AWAY.renderAwayBanner({ sentence: SENTENCE, href: '' }, null), undefined);
  assert.equal(AWAY.renderAwayBanner(undefined, null), undefined);
});

test('the away line is dismissible through the shared store: a dismissed sentence stays hidden, a changed one re-shows', () => {
  // The resolver prefers window.CtmNoticeDismiss, then the module under Node — the SAME singleton this
  // require returns (same resolved file), so pre-dismissing here is what the renderer will read.
  const Dismiss = require('../public/js/core/notice-dismiss.js');
  const dom = makeDocument();
  Dismiss.dismiss(AWAY.AWAY_BANNER_ID, SENTENCE);
  try {
    AWAY.renderAwayBanner({ sentence: SENTENCE, href: '' }, dom.doc);
    const el = bannerEl(dom);
    assert.equal(el.hidden, true, 'the dismissed sentence is hidden');
    assert.equal(el.textContent, '', 'and its text is cleared');

    // A CHANGED condition (a different sentence = a different key) re-shows it.
    AWAY.renderAwayBanner({ sentence: `${SENTENCE} (Hub Three)`, href: '' }, dom.doc);
    assert.equal(el.hidden, false, 'a changed condition re-shows the line');
    assert.equal(el.textContent, `${SENTENCE} (Hub Three)`);
  } finally {
    Dismiss.clear(AWAY.AWAY_BANNER_ID);
  }
});

// ── the poll ─────────────────────────────────────────────────────────────────────────────────────
test('the first read happens 5 s after start, at /api/machines with the caller\'s token', async () => {
  const away = start(() => Promise.resolve(res(200, body())));
  assert.deepEqual(away.timers.delays(), [AWAY.AWAY_FIRST_TICK_MS]);
  assert.equal(AWAY.AWAY_FIRST_TICK_MS, 5000);
  assert.deepEqual(away.calls, [], 'nothing is read before the first tick');
  away.timers.next();
  await flush();
  // The same poll now also asks /api/owner-presence — its own route, fired first and
  // never awaited, so the /api/machines read below is what still decides the sentence and the cadence.
  assert.deepEqual(away.calls, ['/api/owner-presence?token=tok-1', '/api/machines?token=tok-1']);
  assert.equal(bannerEl(away.dom).hidden, false);
  assert.equal(bannerEl(away.dom).textContent, SENTENCE + 'Open');
});

test('an armed uplink reads once a minute; a hub with no uplink reads once per 10 min', async () => {
  const away = start(() => Promise.resolve(res(200, body())));
  away.timers.next();
  await flush();
  assert.deepEqual(away.timers.delays(), [AWAY.AWAY_POLL_MS]);
  assert.equal(AWAY.AWAY_POLL_MS, 60000);

  const idle = start(() => Promise.resolve(res(200, body({ selfHub: { instanceId: 'hub-1' } }))));
  idle.timers.next();
  await flush();
  assert.deepEqual(idle.timers.delays(), [AWAY.AWAY_IDLE_POLL_MS]);
  assert.equal(AWAY.AWAY_IDLE_POLL_MS, 600000);
  assert.equal(bannerEl(idle.dom), null, 'a hub with no uplink shows nothing');

  // A stopped uplink is idle too, and the states the dial loop reports stay fast.
  const stopped = start(() => Promise.resolve(res(200, uplinkBody({ state: 'off' }))));
  stopped.timers.next();
  await flush();
  assert.deepEqual(stopped.timers.delays(), [AWAY.AWAY_IDLE_POLL_MS]);
  const dialed = start(() => Promise.resolve(res(200, uplinkBody({ state: 'waiting' }))));
  dialed.timers.next();
  await flush();
  assert.deepEqual(dialed.timers.delays(), [AWAY.AWAY_POLL_MS]);
});

test('a hidden document skips the read and still reschedules', async () => {
  const away = start(() => Promise.resolve(res(200, body())));
  away.dom.doc.visibilityState = 'hidden';
  away.timers.next();
  await flush();
  assert.deepEqual(away.calls, [], 'no request while the tab is hidden');
  assert.deepEqual(away.timers.delays(), [AWAY.AWAY_IDLE_POLL_MS], 'the chain keeps its own cadence');

  // The next tick, visible again, reads and shows the banner.
  away.dom.doc.visibilityState = 'visible';
  away.timers.next();
  await flush();
  assert.deepEqual(away.calls, ['/api/owner-presence?token=tok-1', '/api/machines?token=tok-1']);
  assert.equal(bannerEl(away.dom).hidden, false);
});

test('a failed read keeps the banner already on screen and still reschedules', async () => {
  let mode = 'ok';
  const away = start(() => {
    if (mode === 'reject') return Promise.reject(new Error('ETIMEDOUT'));
    if (mode === 'http') return Promise.resolve(res(503, { code: 'peer_credential_missing' }));
    if (mode === 'unreadable') return Promise.resolve({ status: 200, json: async () => { throw new Error('not json'); } });
    if (mode === 'throw') throw new Error('sync boom');
    if (mode === 'home') return Promise.resolve(res(200, body({ machines: [COORD_ROW, LAN_ROW] })));
    return Promise.resolve(res(200, body()));
  });
  away.timers.next();
  await flush();
  assert.equal(bannerEl(away.dom).hidden, false);

  for (const failing of ['reject', 'http', 'unreadable', 'throw']) {
    mode = failing;
    away.timers.next();
    await flush();
    assert.equal(bannerEl(away.dom).hidden, false, `${failing}: the banner stays`);
    assert.deepEqual(away.timers.delays(), [AWAY.AWAY_POLL_MS], `${failing}: the chain reads again`);
  }

  // The read that says "no longer away" is still the one that hides it.
  mode = 'home';
  away.timers.next();
  await flush();
  assert.equal(bannerEl(away.dom).hidden, true);
});

test('stop() clears the pending timer — nothing is read afterwards', async () => {
  const away = start(() => Promise.resolve(res(200, body())));
  away.timers.next();
  await flush();
  assert.equal(away.timers.pending.size, 1);
  away.controller.stop();
  assert.equal(away.timers.pending.size, 0);
  // Even a tick that was already in flight never schedules another read.
  away.controller.stop();
  await flush();
  assert.deepEqual(away.calls, ['/api/owner-presence?token=tok-1', '/api/machines?token=tok-1']);
});

test('the token is encoded, and an absent one reads as empty', async () => {
  const away = start(() => Promise.resolve(res(200, body())), { token: 'a b/c' });
  away.timers.next();
  await flush();
  assert.deepEqual(away.calls, ['/api/owner-presence?token=a%20b%2Fc', '/api/machines?token=a%20b%2Fc']);
  const noToken = start(() => Promise.resolve(res(200, body())), { token: undefined });
  noToken.timers.next();
  await flush();
  assert.deepEqual(noToken.calls, ['/api/owner-presence?token=', '/api/machines?token=']);
});

// ── The presence passthrough ───────────────────────────────────────────────────────
test('a non-stale presence host names the machine the owner is on', () => {
  assert.deepEqual(AWAY.awayBannerFromMachines(body(), NOW, presenceBody()), {
    sentence: PRESENT_SENTENCE,
    href: 'https://hub-two.example:3456',
  });
  // `local` (this page's own machine) is non-stale too: the predicate is "confidence ≠ 'stale'".
  assert.equal(
    AWAY.awayBannerFromMachines(body(), NOW, presenceBody({ active: { machine: { displayName: 'desk-b' }, confidence: 'local' } })).sentence,
    "You're on desk-b — open them through Hub Two",
  );
  // The id is the fallback for a machine the server did not name.
  assert.equal(
    AWAY.awayBannerFromMachines(body(), NOW, presenceBody({ active: { machine: { instanceId: 'box-9' }, confidence: 'fresh' } })).sentence,
    "You're on box-9 — open them through Hub Two",
  );
});

test('stale, absent or disabled presence keeps today\'s sentence', () => {
  for (const presence of [
    null, undefined, 'nope', {}, { active: null }, { active: {} },
    { active: { machine: { displayName: 'laptop-a' }, confidence: 'stale' } },
    { active: { machine: null, confidence: 'fresh' } },
  ]) {
    assert.equal(AWAY.awayBannerFromMachines(body(), NOW, presence).sentence, SENTENCE, `presence=${JSON.stringify(presence)}`);
  }
  // And a presence body alone never invents a banner: the away decision is still the view model's.
  assert.equal(AWAY.awayBannerFromMachines(body({ machines: [COORD_ROW, LAN_ROW] }), NOW, presenceBody()), null);
});

// The DATA SOURCE. public/js/app/machines-page.js hands `machinesFleetFacts` its
// own page-state keys — `{ machines, selfHub, pool, ownerPresence }` — so the one sentence both readers
// paint comes from the same adapter; the key absent (an older page, or a failed read) is "unknown".
test('the page-state facts object carries ownerPresence into the sentence', () => {
  const facts = (presence) => VM.machinesFleetFacts({ machines: [COORD_ROW], selfHub: body().selfHub, pool: null, ownerPresence: presence }, NOW);
  assert.equal(VM.machinesFleetStatus(facts(presenceBody())).sentence, PRESENT_SENTENCE);
  assert.equal(VM.machinesFleetStatus(facts(null)).sentence, SENTENCE, 'ownerPresence absent = unknown = today\'s rule');
});

test('the poll reads /api/owner-presence too, and the banner is never late for it', async () => {
  let presenceReads = 0;
  const away = start((url) => {
    if (url.indexOf('/api/owner-presence') === 0) { presenceReads += 1; return new Promise(() => {}); }
    return Promise.resolve(res(200, body()));
  });
  away.timers.next();
  await flush();
  assert.deepEqual(away.calls, ['/api/owner-presence?token=tok-1', '/api/machines?token=tok-1'], 'both routes, on the one poll');
  assert.equal(presenceReads, 1, 'one presence read per tick — never a timer of its own');
  assert.equal(bannerEl(away.dom).hidden, false, 'a presence read that never settles never delays the banner');
  assert.equal(bannerEl(away.dom).textContent, SENTENCE + 'Open', 'nor changes today\'s sentence');
  assert.deepEqual(away.timers.delays(), [AWAY.AWAY_POLL_MS], 'and the chain still reschedules once a minute');
});

test('a failed presence read falls back; a late one re-renders the sentence', async () => {
  let mode = 'http';
  let release = null;
  const away = start((url) => {
    if (url.indexOf('/api/owner-presence') !== 0) return Promise.resolve(res(200, body()));
    if (mode === 'http') return Promise.resolve(res(404, { code: 'not_found' }));
    if (mode === 'reject') return Promise.reject(new Error('ECONNREFUSED'));
    if (mode === 'unreadable') return Promise.resolve({ status: 200, json: async () => { throw new Error('not json'); } });
    return new Promise((resolve) => { release = () => resolve(res(200, presenceBody())); });
  });

  for (const failing of ['http', 'reject', 'unreadable']) {
    mode = failing;
    away.timers.next();
    await flush();
    assert.equal(bannerEl(away.dom).textContent, SENTENCE + 'Open', `${failing}: today's sentence stands`);
    assert.deepEqual(away.timers.delays(), [AWAY.AWAY_POLL_MS], `${failing}: the chain reads again`);
  }

  // A presence read slower than the machines body: the banner is already painted, and the late answer
  // re-renders it — the poll's own timing is unchanged (no await, no extra timer).
  mode = 'late';
  away.timers.next();
  await flush();
  assert.equal(bannerEl(away.dom).textContent, SENTENCE + 'Open', 'the machines read alone painted it first');
  release();
  await flush();
  assert.equal(bannerEl(away.dom).textContent, PRESENT_SENTENCE + 'Open', 'the late presence read updates the sentence');
  assert.deepEqual(away.timers.delays(), [AWAY.AWAY_POLL_MS]);
});

// ── the page load ────────────────────────────────────────────────────────────────────────────────
test('the module ships: index.html loads it ONCE on the recent-machine-source.js line', () => {
  const matches = INDEX_SRC.match(/<script src="js\/core\/away-banner\.js\?v=__CTM_ASSET_EPOCH__"><\/script>/g) || [];
  assert.equal(matches.length, 1, 'exactly one script tag');
  const line = INDEX_SRC.split('\n').find((l) => l.includes('js/core/recent-machine-source.js'));
  assert.ok(line && line.includes('js/core/away-banner.js'), 'it rides the recent-machine-source.js line');
  const index = INDEX_SRC.indexOf('js/machines-view-model.js');
  assert.ok(index >= 0 && index < INDEX_SRC.indexOf('js/core/away-banner.js'), 'the view model is loaded first');
  // The module never re-implements the away rule: it reaches it through the view model's export.
  assert.ok(AWAY_SRC.includes('machinesFleetStatus'), 'the away rule is called, not copied');
  assert.ok(!/lastProbePath/.test(AWAY_SRC), 'the local-network predicate stays in machines-view-model.js');
});

test('the module auto-starts only in a page realm — no window means no listener and no read', () => {
  assert.equal(typeof globalThis.window, 'undefined');
  const scheduled = [];
  const sandbox = {
    // A document is present (a server-side renderer, a worker) but there is no window: never start.
    document: { readyState: 'loading', addEventListener(type) { scheduled.push(type); } },
    setTimeout(fn, ms) { scheduled.push(ms); return 1; },
    Promise, Object, Number, String, Array, Math, Date, Error, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(AWAY_SRC, sandbox);
  assert.deepEqual(scheduled, [], 'no listener, no timer');
});

test('in a page realm the banner auto-starts ONCE, on DOMContentLoaded, with the page token', async () => {
  const listeners = [];
  const timers = makeTimers();
  const dom = makeDocument();
  const sandbox = {
    window: {},
    document: {
      readyState: 'loading',
      visibilityState: 'visible',
      addEventListener(type, fn) { listeners.push({ type, fn }); },
      getElementById: dom.doc.getElementById,
      createElement: dom.doc.createElement,
    },
    setTimeout: timers.setTimeoutFn,
    clearTimeout: timers.clearTimeoutFn,
    state: { token: 'tok-9' },
    fetch: (url) => { sandbox.reads = (sandbox.reads || []).concat(url); return Promise.resolve(res(200, body())); },
    Promise, Object, Number, String, Array, Math, Date, Error, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  // The real page order: machines-view-model.js (its MACHINES_VIEW_MODEL global) first, then this
  // module — so the realm decides the away sentence through the view model, exactly as the browser does.
  vm.runInContext(VM_SRC, sandbox);
  vm.runInContext(AWAY_SRC, sandbox);
  assert.deepEqual(listeners.map((entry) => entry.type), ['DOMContentLoaded'], 'one listener');
  assert.deepEqual(timers.delays(), [], 'nothing runs before the page is loaded');

  listeners[0].fn();
  assert.deepEqual(timers.delays(), [AWAY.AWAY_FIRST_TICK_MS], 'the first read is 5 s away');
  // Starting again (a second DOMContentLoaded, a stray caller) reuses the ONE controller.
  vm.runInContext('awayBannerAutoStart()', sandbox);
  assert.deepEqual(timers.delays(), [AWAY.AWAY_FIRST_TICK_MS]);

  timers.next();
  await flush();
  assert.deepEqual(sandbox.reads, ['/api/owner-presence?token=tok-9', '/api/machines?token=tok-9']);
  const el = dom.created.find((node) => node.id === 'sidebar-away-banner');
  assert.ok(el && el.hidden === false, 'the page realm paints the banner');
  assert.equal(el.textContent, SENTENCE + 'Open');
  assert.deepEqual(timers.delays(), [AWAY.AWAY_POLL_MS]);
});
