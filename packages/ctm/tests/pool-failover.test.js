'use strict';

// Phone pool failover.
//
// The module under test is the SHIPPED public/m/pool-failover.js, run in a vm against fake storage,
// a fake location, a fake fetch and a fake clock — no browser, no sleeps, no network. The shared
// presenter file is loaded into the same realm first (rememberPoolOrigins reads machinePoolOrigin from
// it), exactly as public/m/index.html orders the two script tags.
//
// A real forwarded origin answering 200 and the live phone switch are the lead's.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const FAILOVER_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'pool-failover.js'), 'utf8');
const SHARED_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
const HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');

// ── fakes ───────────────────────────────────────────────────────────────────────────────────────
// A storage that is a plain Map, so a test can seed it and read it back; `throwOn` makes getItem or
// setItem throw the way private mode does.
function fakeStorage(seed, opts) {
  const options = opts || {};
  const map = new Map(Object.entries(seed || {}));
  return {
    map,
    getItem(key) {
      if (options.getThrows) throw new Error('SecurityError: localStorage is blocked');
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (options.setThrows) throw new Error('QuotaExceededError');
      map.set(key, String(value));
    },
    removeItem(key) {
      if (options.removeThrows) throw new Error('QuotaExceededError');
      map.delete(key);
    },
    raw(key) { return map.get(key); },
  };
}

// A clock that never runs on its own: the test fires the timers it wants, in the order it wants.
function fakeClock() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimeout(fn, ms) { const id = next++; pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    // Fire every armed timer once (the timeout path), oldest first.
    fire() {
      const ids = [...pending.keys()];
      for (const id of ids) {
        const entry = pending.get(id);
        pending.delete(id);
        entry.fn();
      }
      return ids.length;
    },
    armed() { return [...pending.values()].map((entry) => entry.ms); },
  };
}

function fakeLocation(origin) {
  const assigned = [];
  return {
    origin,
    protocol: 'https:',
    host: origin.replace(/^https:\/\//, ''),
    search: '',
    assigned,
    assign(url) { assigned.push(String(url)); this.href = String(url); },
  };
}

function publicProbeFetch(answers, calls) {
  const reachable = new Set(answers || []);
  return (url, init) => {
    (calls || []).push({ url: String(url), init: init || {} });
    const origin = String(url).replace(/\/m\/manifest\.json$/, '');
    if (!reachable.has(origin)) return Promise.reject(new TypeError('Failed to fetch'));
    // mode:'cors' answers a COMPLETED response (the peer's public manifest route allows the origin):
    // status and headers would be readable, but the probe inspects none of them — resolution is the
    // whole signal, which is why this stand-in only has to resolve.
    return Promise.resolve({ type: 'cors', status: 200, ok: true });
  };
}

function loadFailover() {
  const context = { console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite };
  vm.createContext(context);
  vm.runInContext(HUB_BRIDGE_SOURCE, context, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(SHARED_SOURCE, context, { filename: 'machine-pool-shared.js' });
  vm.runInContext(FAILOVER_SOURCE, context, { filename: 'pool-failover.js' });
  return context.CtmPoolFailover;
}

const machine = (id, extra) => Object.assign({
  instanceId: id,
  displayName: 'Box ' + id,
  urls: ['https://' + id + '.r.example.org'],
  url: 'http://box-' + id.slice(-1) + '.test:3456',
  health: 'reachable',
}, extra || {});

// Objects built inside the vm realm have that realm's Object/Array prototypes, so a structural
// compare goes through JSON — exactly what the other client tests do.
const plain = (value) => JSON.parse(JSON.stringify(value));

const NOW = 1761000000000;
const originsKey = 'ctm.pool.origins';

function seeded(rows) {
  return fakeStorage({ [originsKey]: JSON.stringify(rows) });
}

const row = (id, origin, extra) => Object.assign({
  instanceId: id, displayName: 'Box ' + id, origin, lastState: 'reachable', lastSeenAt: 0,
}, extra || {});

// The hub block a roster row serves (the shape lib/machine-manifest-blocks.js publishes, which
// the backend projects onto `row.hub`) — plus the ONE proof field this phone reads: the SERVER-clock
// `ageMs`. A row carrying no hub block at all is a legacy peer.
const servedHub = (extra) => Object.assign({
  configured: true, enabled: true, revision: 7, state: 'ready', historyMode: 'on-demand',
  observed: { state: 'ready', ready: true, reason: null, observedAt: NOW - 30000 },
}, extra || {});

// A row the phone already holds — the same facts with the PHONE-clock stamp it derived once.
const cachedHub = (extra) => Object.assign({
  configured: true, enabled: true, revision: 7, ready: true, verifiedAt: NOW - 1000,
}, extra || {});

const hubRow = (id, origin, hub, extra) => row(id, origin, Object.assign({ hub }, extra || {}));

// ── the dial cache ──────────────────────────────────────────────────────────────────────────────
test('rememberPoolOrigins stamps THIS origin first, keeps the other members and stores no secret', () => {
  const pool = loadFailover();
  const storage = seeded([row('laptop', 'https://laptop.r.example.org', { lastSeenAt: 500 })]);
  const rows = pool.rememberPoolOrigins(
    [machine('box-a'), machine('attic', { urls: ['http://192.0.2.4:3456'], url: 'http://192.0.2.4:3456' })],
    { instanceId: 'laptop', displayName: 'Laptop', health: 'reachable', urls: ['https://laptop.r.example.org'] },
    { storage, now: () => NOW });

  assert.deepStrictEqual(plain(rows.map((r) => r.instanceId)), ['laptop', 'box-a'], 'self (just reached) first, then members with an https origin');
  assert.strictEqual(rows[0].lastSeenAt, NOW, 'this origin was reached now');
  assert.strictEqual(rows[1].lastSeenAt, 0, 'a member this phone has never reached keeps lastSeenAt 0');
  assert.strictEqual(rows[0].origin, 'https://laptop.r.example.org');
  // The plain-http (not https) address of "attic" is not a passkey origin, so it is not a dial target.
  assert.strictEqual(rows.length, 2);
  // Exactly the five documented fields, and nothing that could be a secret.
  for (const entry of rows) {
    assert.deepStrictEqual(Object.keys(entry).sort(), ['displayName', 'instanceId', 'lastSeenAt', 'lastState', 'origin']);
  }
  assert.doesNotMatch(String(storage.raw(originsKey)), /token|secret|bearer|passkey/i, 'the cache never carries a credential');

  // Last-reached first: a re-load on the member we switched to moves it to the front.
  const next = pool.rememberPoolOrigins([machine('laptop', { urls: ['https://laptop.r.example.org'] })],
    { instanceId: 'box-a', displayName: 'Box A', urls: ['https://box-a.relay.example.test'] },
    { storage, now: () => NOW + 1000 });
  assert.deepStrictEqual(plain(next.map((r) => r.instanceId)), ['box-a', 'laptop']);
  assert.strictEqual(next[1].lastSeenAt, NOW, 'the previously reached origin keeps its stamp');
});

test('a blocked or corrupted dial cache is empty, never a throw', () => {
  const pool = loadFailover();
  assert.deepStrictEqual(plain(pool.readPoolOrigins(fakeStorage({}, { getThrows: true }))), [], 'private mode reads as an empty roster');
  assert.deepStrictEqual(plain(pool.readPoolOrigins(fakeStorage({ [originsKey]: '{not json' }))), [], 'a corrupted cache is dropped');
  assert.deepStrictEqual(plain(pool.readPoolOrigins(fakeStorage({ [originsKey]: '{"a":1}' }))), [], 'a non-array cache is dropped');
  assert.deepStrictEqual(plain(pool.readPoolOrigins(null)), []);
  // A row with no usable origin cannot become a dial target.
  assert.deepStrictEqual(plain(pool.readPoolOrigins(seeded([{ instanceId: 'x', origin: 'not-a-url' }]))), []);
  // A write into a full/blocked store reports honestly instead of throwing.
  assert.strictEqual(pool.writePoolOrigins(fakeStorage({}, { setThrows: true }), [row('a', 'https://a.example')]), false);
});

// ── The current origin fails, the second member answers ───────────────────────────────────────────────────────────────────────────────────────
test('the current origin fails, the second member answers → location.assign to it with poolFrom', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const storage = seeded([
    row('laptop', 'https://laptop.r.example.org'),
    row('studio', 'https://studio.r.example.org'),
    row('box-a', 'https://box-a.relay.example.test'),
  ]);
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false,
    selfInstanceId: 'laptop',
    location,
    storage,
    fetchImpl: publicProbeFetch(['https://box-a.relay.example.test'], calls),
    confirmImpl: () => { throw new Error('confirm must not be reached with an empty outbox'); },
  });

  assert.deepStrictEqual(location.assigned, ['https://box-a.relay.example.test/m/?poolFrom=laptop'], 'the first origin that answers wins, carrying poolFrom');
  assert.strictEqual(result.switched, true);
  assert.strictEqual(result.to, 'https://box-a.relay.example.test');
  // Stored order is honoured: studio was probed and failed before box-a was tried.
  assert.deepStrictEqual(plain(calls.map((c) => c.url)), ['https://studio.r.example.org/m/manifest.json', 'https://box-a.relay.example.test/m/manifest.json']);
  // And it is the reachability probe: CORS, no-store, cache busted.
  assert.strictEqual(calls[0].init.mode, 'cors');
  assert.strictEqual(calls[0].init.cache, 'no-store');
  // The failing origin itself is never re-probed — boot already knows it is down.
  assert.strictEqual(calls.some((c) => c.url.indexOf('laptop.r.example.org') !== -1), false);
});

test('a non-empty outbox asks first — "no" navigates nowhere, "yes" switches', async () => {
  const pool = loadFailover();
  const storage = seeded([row('laptop', 'https://laptop.r.example.org'), row('box-a', 'https://box-a.relay.example.test')]);
  const asked = [];

  const refused = fakeLocation('https://laptop.r.example.org');
  const noNav = await pool.failoverOnBootFailure({
    hasUnsentOutbox: true,
    selfInstanceId: 'laptop',
    location: refused,
    storage,
    confirmImpl: (question) => { asked.push(question); return false; },
    fetchImpl: () => { throw new Error('a refused switch must not probe'); },
  });
  assert.strictEqual(asked.length, 1, 'the phone asks before leaving unsent messages behind');
  assert.match(asked[0], /have not been sent from Box laptop/);
  assert.deepStrictEqual(refused.assigned, [], 'no navigation on "no"');
  assert.strictEqual(noNav.switched, false);
  assert.strictEqual(noNav.asked, true);
  assert.strictEqual(noNav.reason, 'outbox_unsent');

  const accepted = fakeLocation('https://laptop.r.example.org');
  const yesNav = await pool.failoverOnBootFailure({
    hasUnsentOutbox: true,
    selfInstanceId: 'laptop',
    location: accepted,
    storage,
    confirmImpl: () => true,
    fetchImpl: publicProbeFetch(['https://box-a.relay.example.test']),
  });
  assert.deepStrictEqual(accepted.assigned, ['https://box-a.relay.example.test/m/?poolFrom=laptop'], 'a "yes" is the only path that navigates');
  assert.strictEqual(yesNav.switched, true);
});

test('no member answers → the roster renders with last-known state and nothing navigates', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const rendered = [];
  const storage = seeded([
    row('laptop', 'https://laptop.r.example.org', { displayName: 'Laptop' }),
    row('box-a', 'https://box-a.relay.example.test', { displayName: 'Box A <128G>', lastState: 'unreachable', lastSeenAt: NOW }),
  ]);
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false,
    selfInstanceId: 'laptop',
    location,
    storage,
    fetchImpl: publicProbeFetch([]),
    renderList: (html, rows) => rendered.push({ html, rows }),
  });

  assert.deepStrictEqual(location.assigned, [], 'nothing navigates when nothing answers');
  assert.strictEqual(result.reason, 'no_member_answered');
  assert.strictEqual(rendered.length, 1, 'the list renders');
  assert.match(rendered[0].html, /No machine in this pool answered from this phone/);
  assert.match(rendered[0].html, /Box A &lt;128G&gt;/, 'names are escaped into the markup');
  assert.match(rendered[0].html, /unreachable/, 'each row carries its last known state');
  assert.match(rendered[0].html, /data-origin="https:\/\/box-a\.r\.example\.org"/);
  assert.deepStrictEqual(plain(rendered[0].rows.map((r) => r.instanceId)), ['laptop', 'box-a']);
});

test('a probe that never resolves is cut at the 4 s timeout (fake clock, no sleeps)', async () => {
  const pool = loadFailover();
  const clock = fakeClock();
  const aborted = [];
  const never = () => new Promise(() => {});
  const probe = pool.probeOrigin('https://box-a.relay.example.test', {
    fetchImpl: never,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    AbortControllerImpl: function AbortControllerStub() { this.signal = { aborted: false }; this.abort = () => { this.signal.aborted = true; aborted.push(true); }; },
  });

  let settled = false;
  probe.then(() => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.strictEqual(settled, false, 'a hung probe is still pending');
  assert.deepStrictEqual(clock.armed(), [4000], 'the probe timeout is 4 s');
  assert.strictEqual(clock.fire(), 1, 'the fake clock fires the timeout');
  assert.strictEqual(await probe, false, 'the hung member is "not reachable"');
  assert.deepStrictEqual(aborted, [true], 'and its request is aborted, not left in flight');

  // A fetch that resolves is reachable; a rejection or a synchronous throw is not.
  assert.strictEqual(await pool.probeOrigin('https://box-a.relay.example.test', { fetchImpl: publicProbeFetch(['https://box-a.relay.example.test']) }), true);
  assert.strictEqual(await pool.probeOrigin('https://box-a.relay.example.test', { fetchImpl: () => Promise.reject(new TypeError('nope')) }), false);
  assert.strictEqual(await pool.probeOrigin('https://box-a.relay.example.test', { fetchImpl: () => { throw new Error('blocked URL'); } }), false);
  assert.strictEqual(await pool.probeOrigin('not-a-url', { fetchImpl: publicProbeFetch([]) }), false);
});

test('with no other member stored, boot fails over to nothing and never probes', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false,
    selfInstanceId: 'laptop',
    location,
    storage: seeded([row('laptop', 'https://laptop.r.example.org')]),
    fetchImpl: () => { throw new Error('nothing to probe'); },
  });
  assert.deepStrictEqual(plain(result), {
    switched: false, to: '', asked: false, reason: 'no_members', mode: 'legacy', verified: false, rows: plain(result.rows),
  });
  assert.deepStrictEqual(location.assigned, []);
});

// ── ?poolFrom=<id> renders the banner with both names ───────────────────────────────────────────────────────────────────────────────────────
test('?poolFrom=<id> renders the banner with both names, escaped', () => {
  const pool = loadFailover();
  const mounted = [];
  const document = { getElementById: (id) => (id === pool.BANNER_ID ? { id, innerHTML: '' } : null) };
  const origins = [
    row('laptop', 'https://laptop.r.example.org', { displayName: 'Laptop <old>' }),
    row('box-a', 'https://box-a.relay.example.test', { displayName: 'Box A' }),
  ];
  const banner = pool.showPoolFromBanner({ search: '?poolFrom=laptop', document, origins, self: { instanceId: 'box-a' } });

  assert.strictEqual(banner.text, 'Laptop <old> is unreachable — switched to Box A');
  assert.strictEqual(banner.node.innerHTML, '<div class="pool-from-banner" role="status">Laptop &lt;old&gt; is unreachable — switched to Box A</div>');
  assert.doesNotMatch(banner.node.innerHTML, /<old>/, 'no raw angle bracket reaches the DOM');
  assert.strictEqual(pool.showPoolFromBanner({ search: '', document, origins }), null, 'no param, no banner');
  assert.strictEqual(pool.showPoolFromBanner({ search: '?other=1', document, origins }), null);

  // Both names fall back to the id (and to the current origin's id) when the roster has no row.
  const unknown = pool.showPoolFromBanner({ search: '?poolFrom=ghost', document, origins, selfInstanceId: 'here' });
  assert.strictEqual(unknown.text, 'ghost is unreachable — switched to here');
  // A page without the banner host still gets the text and the markup, never a throw.
  assert.strictEqual(pool.showPoolFromBanner({ search: '?poolFrom=laptop', document: {}, origins }).node, null);
});

// ── The boot seam: the content-free outbox presence marker ───────────────────────────────────────
// The outbox is leased (IndexedDB + a leased localStorage mirror), so the boot-failure path — which
// runs before any lease — cannot read it. app.js mirrors ONLY presence into plain localStorage; these
// tests prove the marker itself, and the two boot outcomes it drives.
const PENDING_KEY = 'ctm.pool.outboxPending';

test('the presence marker round-trips as presence only — no entry, no id, no count', () => {
  const pool = loadFailover();
  const storage = fakeStorage();
  assert.strictEqual(pool.POOL_OUTBOX_PENDING_KEY, PENDING_KEY);

  assert.strictEqual(pool.readOutboxPendingMarker(storage), false, 'a phone that has never queued reads false');
  assert.strictEqual(pool.writeOutboxPendingMarker(storage, true), true);
  assert.strictEqual(storage.raw(PENDING_KEY), '1', 'presence is a single byte of state');
  assert.strictEqual(pool.readOutboxPendingMarker(storage), true);
  assert.strictEqual(pool.writeOutboxPendingMarker(storage, false), true);
  assert.strictEqual(storage.raw(PENDING_KEY), undefined, 'an empty queue leaves no key at all');
  assert.strictEqual(pool.readOutboxPendingMarker(storage), false);
  assert.deepStrictEqual([...storage.map.keys()], [], 'the marker is the only thing this API ever writes');
});

test('a blocked storage makes the marker read false and write false — never a throw', () => {
  const pool = loadFailover();
  assert.strictEqual(pool.readOutboxPendingMarker(fakeStorage({ [PENDING_KEY]: '1' }, { getThrows: true })), false);
  assert.strictEqual(pool.readOutboxPendingMarker(null), false, 'no storage at all is "nothing queued"');
  assert.strictEqual(pool.readOutboxPendingMarker({}), false, 'a store without getItem is "nothing queued"');
  assert.strictEqual(pool.readOutboxPendingMarker({ getItem: () => 'yes' }), false, 'only the string 1 is presence');
  assert.strictEqual(pool.writeOutboxPendingMarker(fakeStorage({}, { setThrows: true }), true), false);
  assert.strictEqual(pool.writeOutboxPendingMarker(null, true), false);
  assert.strictEqual(pool.writeOutboxPendingMarker({}, true), false);
  assert.strictEqual(pool.writeOutboxPendingMarker({}, false), false, 'no removeItem → cannot clear → false');
});

test('boot: the marker asks before leaving an origin that still holds unsent messages', async () => {
  const pool = loadFailover();
  const storage = fakeStorage({
    [originsKey]: JSON.stringify([row('laptop', 'https://laptop.r.example.org'), row('box-a', 'https://box-a.relay.example.test')]),
    [PENDING_KEY]: '1',
  });
  const location = fakeLocation('https://box-a.relay.example.test');
  const calls = [];
  const asked = [];
  const result = await pool.failoverOnBootFailure({
    storage,
    location,
    selfInstanceId: 'box-a',
    hasUnsentOutbox: pool.readOutboxPendingMarker(storage),
    confirmImpl: (question) => { asked.push(question); return false; },
    fetchImpl: publicProbeFetch(['https://laptop.r.example.org'], calls),
  });

  assert.strictEqual(result.asked, true, 'the question is asked before any probe or navigation');
  assert.strictEqual(result.switched, false);
  assert.strictEqual(result.reason, 'outbox_unsent');
  assert.deepStrictEqual(location.assigned, [], 'a "no" never moves the phone off its own origin');
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /Box box-a/, 'the question names the origin whose queue would be stranded');
  assert.strictEqual(calls.length, 0, 'nothing is probed after a "no"');

  // "Yes" switches, carrying the origin it left.
  const yesLocation = fakeLocation('https://box-a.relay.example.test');
  const yes = await pool.failoverOnBootFailure({
    storage,
    location: yesLocation,
    selfInstanceId: 'box-a',
    hasUnsentOutbox: pool.readOutboxPendingMarker(storage),
    confirmImpl: () => true,
    fetchImpl: publicProbeFetch(['https://laptop.r.example.org'], []),
  });
  assert.strictEqual(yes.switched, true);
  assert.deepStrictEqual(yesLocation.assigned, ['https://laptop.r.example.org/m/?poolFrom=box-a']);
});

test('boot: with no marker the phone switches without asking', async () => {
  const pool = loadFailover();
  const storage = fakeStorage({
    [originsKey]: JSON.stringify([row('laptop', 'https://laptop.r.example.org'), row('box-a', 'https://box-a.relay.example.test')]),
  });
  const location = fakeLocation('https://box-a.relay.example.test');
  assert.strictEqual(pool.readOutboxPendingMarker(storage), false, 'an empty queue left no marker');

  const result = await pool.failoverOnBootFailure({
    storage,
    location,
    selfInstanceId: 'box-a',
    hasUnsentOutbox: pool.readOutboxPendingMarker(storage),
    confirmImpl: () => { throw new Error('the phone must not ask when nothing is queued'); },
    fetchImpl: publicProbeFetch(['https://laptop.r.example.org'], []),
  });
  assert.strictEqual(result.asked, false);
  assert.strictEqual(result.switched, true);
  assert.deepStrictEqual(location.assigned, ['https://laptop.r.example.org/m/?poolFrom=box-a']);
});

// ── The no-secret guard ───────────────────────────────────────────────────────────────────────
test('the module is storage-only — it never writes a machine setting and never touches a token', () => {
  const source = FAILOVER_SOURCE;
  assert.match(source, /var POOL_ORIGINS_KEY = 'ctm\.pool\.origins';/);
  assert.doesNotMatch(source, /\/api\/machine-self/, 'machine settings are never read or cached on the phone');
  // The dial cache and the content-free presence marker are the only storage keys the module knows.
  const keys = [...source.matchAll(/'ctm\.[A-Za-z0-9._-]*'/g)].map((m) => m[0]);
  assert.deepStrictEqual([...new Set(keys)], ["'ctm.pool.origins'", "'ctm.pool.outboxPending'"]);
  assert.strictEqual(loadFailover().POOL_ORIGINS_KEY, 'ctm.pool.origins');
  // …and the marker carries presence alone: the only value this module stores under it is '1'.
  assert.match(source, /store\.setItem\(POOL_OUTBOX_PENDING_KEY, '1'\);/);
  assert.doesNotMatch(source, /POOL_OUTBOX_PENDING_KEY,\s*JSON/);
});

// ── The phone-side hub failsafe ──────────────────
// The rules under test: cache ONLY content-free hub facts; prove their freshness with the PHONE clock
// (once, from the server's `ageMs`); and treat a completed public-probe answer as reachability alone.

test('the cached hub facts are the five safe fields, stamped from the served ageMs alone', () => {
  const pool = loadFailover();
  assert.strictEqual(pool.POOL_HUB_FRESH_MS, 90000, 'the cached proof is good for 90 s');

  const storage = fakeStorage();
  const rows = pool.rememberPoolOrigins([
    // The row the backend serves: role + runtime observation + the server-clock age of the read, and a
    // pile of things this phone must never keep.
    machine('box-a', {
      hub: servedHub({
        ageMs: 30000,
        capabilities: ['hub-role-v1', 'catalog-interest-v1'],
        coordinatorIds: ['box-a'],
        checkedAt: NOW - 30000,
        token: 'pool-secret',
        credential: 'bearer abc',
        sessionId: 'sess-1',
        command: 'rm -rf /',
        outbox: [{ op: 'create' }],
        origin: 'https://box-a.relay.example.test',
      }),
    }),
  ], { instanceId: 'laptop', displayName: 'Laptop', urls: ['https://laptop.r.example.org'] }, { storage, now: () => NOW });

  const boxA = rows.filter((r) => r.instanceId === 'box-a')[0];
  assert.deepStrictEqual(Object.keys(boxA.hub).sort(), ['configured', 'enabled', 'ready', 'revision', 'verifiedAt']);
  assert.deepStrictEqual(plain(boxA.hub), {
    configured: true, enabled: true, revision: 7, ready: true,
    // ONE conversion of the server's age into this phone's clock — never compared, never re-derived
    // from `observed.observedAt` (which is a hub stamp and may be far from NOW).
    verifiedAt: NOW - 30000,
  });
  const raw = String(storage.raw(originsKey));
  assert.doesNotMatch(raw, /pool-secret|bearer|sess-1|rm -rf|catalog-interest-v1|coordinatorIds|outbox/i,
    'nothing but the five safe hub fields survives the rebuild');
  assert.doesNotMatch(raw, /ageMs|checkedAt/, 'the server clock never reaches the cache; only the phone stamp does');

  // No ageMs = no proof. The phone must NOT stamp `now` just because it read the batch.
  const unstamped = pool.rememberPoolOrigins([machine('attic', { hub: servedHub({ observed: { ready: true } }) })],
    { instanceId: 'laptop', urls: ['https://laptop.r.example.org'] }, { storage: fakeStorage(), now: () => NOW })[1];
  assert.strictEqual(unstamped.hub.verifiedAt, null);
  assert.strictEqual(unstamped.hub.ready, true, 'the role facts are cached; only the proof is missing');

  // A negative (impossible/future) age, a non-finite age and a missing phone clock are all "no proof".
  for (const bad of [{ ageMs: -1 }, { ageMs: NaN }, { ageMs: '30000' }]) {
    const facts = pool.poolHubFactsFromApi(servedHub(bad), NOW);
    assert.strictEqual(facts.verifiedAt, null, 'an invalid ageMs is not a proof');
  }
  assert.strictEqual(pool.poolHubFactsFromApi(servedHub({ ageMs: 30000 }), null).verifiedAt, null, 'no phone clock, no stamp');
  // A role block that is absent (legacy peer) or not an object caches NO hub facts at all.
  assert.strictEqual(pool.poolHubFactsFromApi(undefined, NOW), null);
  assert.strictEqual(pool.poolHubFactsFromApi([], NOW), null);
});

test('freshness is a phone-clock window — 90 s yes, 90 s + 1 ms no, future/invalid never', () => {
  const pool = loadFailover();
  const at = (verifiedAt) => ({ hub: cachedHub({ verifiedAt }) });
  assert.strictEqual(pool.poolHubIsFresh(at(NOW - 90000), NOW), true, 'the boundary is inclusive');
  assert.strictEqual(pool.poolHubIsFresh(at(NOW - 90001), NOW), false);
  assert.strictEqual(pool.poolHubIsFresh(at(NOW + 1), NOW), false, 'a future stamp is invalid, not fresh');
  assert.strictEqual(pool.poolHubIsFresh(at(0), NOW), false, 'never observed is never fresh');
  assert.strictEqual(pool.poolHubIsFresh(at(null), NOW), false);
  assert.strictEqual(pool.poolHubIsFresh(row('x', 'https://x.example'), NOW), false, 'a legacy row has no proof');
  assert.strictEqual(pool.poolHubIsFresh(at(NOW), null), false, 'no phone clock, no verdict');
});

test('modern mode probes ONLY verified hubs — legacy, unknown, degraded, disabled, stale are excluded', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const storage = seeded([
    hubRow('laptop', 'https://laptop.r.example.org', cachedHub()),
    // The only verified hub here; every row below is excluded on exactly one axis.
    hubRow('box-a', 'https://box-a.relay.example.test', cachedHub(), { lastSeenAt: NOW - 5000 }),
    // Excluded on every axis below.
    hubRow('legacy', 'https://legacy.r.example.org', undefined, { lastSeenAt: NOW + 9000 }),
    hubRow('unknown', 'https://unknown.r.example.org', cachedHub({ ready: null }), { lastSeenAt: NOW + 8000 }),
    hubRow('degraded', 'https://degraded.r.example.org', cachedHub({ ready: false }), { lastSeenAt: NOW + 7000 }),
    hubRow('disabled', 'https://disabled.r.example.org', cachedHub({ enabled: false }), { lastSeenAt: NOW + 6000 }),
    hubRow('unconfigured', 'https://unconfigured.r.example.org', cachedHub({ configured: false }), { lastSeenAt: NOW + 5000 }),
    hubRow('stale', 'https://stale.r.example.org', cachedHub({ verifiedAt: NOW - 200000 }), { lastSeenAt: NOW + 4000 }),
  ]);
  // `hubRow(..., undefined, ...)` must still be a legacy row (no hub block at all).
  assert.strictEqual(JSON.parse(storage.raw(originsKey))[2].hub, undefined);

  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW,
    fetchImpl: publicProbeFetch(['https://box-a.relay.example.test'], calls),
    confirmImpl: () => { throw new Error('confirm must not be reached with an empty outbox'); },
  });

  assert.deepStrictEqual(plain(calls.map((c) => c.url)), ['https://box-a.relay.example.test/m/manifest.json'],
    'only the one verified hub is probed — it is the known-healthy one, so it is tried first and answers');
  assert.deepStrictEqual(location.assigned, ['https://box-a.relay.example.test/m/?poolFrom=laptop']);
  assert.strictEqual(result.mode, 'modern');
  assert.strictEqual(result.verified, true, 'the destination carries a verified hub proof');
  assert.strictEqual(result.switched, true);
  for (const excluded of ['legacy', 'unknown', 'degraded', 'disabled', 'unconfigured', 'stale']) {
    assert.strictEqual(calls.some((c) => c.url.indexOf('https://' + excluded + '.r.example.org') !== -1), false,
      excluded + ' must never be probed in modern mode');
  }
});

test('"known healthy then last reached" orders the probe list, and the origin binding is exact', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const storage = seeded([
    hubRow('laptop', 'https://laptop.r.example.org', cachedHub()),
    // Both verified; `half` was reached more recently, `whole` is the one whose last reach we know.
    hubRow('half', 'https://half.r.example.org', cachedHub(), { lastState: 'unreachable', lastSeenAt: NOW + 5000 }),
    hubRow('whole', 'https://whole.r.example.org', cachedHub(), { lastState: 'reachable', lastSeenAt: NOW - 5000 }),
  ]);
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW,
    fetchImpl: publicProbeFetch(['https://whole.r.example.org'], calls),
  });
  assert.deepStrictEqual(plain(calls.map((c) => c.url)), ['https://whole.r.example.org/m/manifest.json']);
  assert.strictEqual(result.to, 'https://whole.r.example.org', 'the exact origin of the chosen row is the destination');
  assert.deepStrictEqual(location.assigned, ['https://whole.r.example.org/m/?poolFrom=laptop']);
});

test('a configured pool with nothing verified renders the manual choice — no probe, no navigation', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const rendered = [];
  const storage = seeded([
    hubRow('laptop', 'https://laptop.r.example.org', cachedHub()),
    hubRow('disabled', 'https://disabled.r.example.org', cachedHub({ enabled: false })),
    row('legacy', 'https://legacy.r.example.org'),
  ]);
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW,
    fetchImpl: () => { throw new Error('a configured pool with no verified hub must not probe anything'); },
    renderList: (html, rows) => rendered.push({ html, rows }),
  });

  assert.strictEqual(result.reason, 'no_verified_hub');
  assert.strictEqual(result.mode, 'modern');
  assert.strictEqual(result.verified, false);
  assert.strictEqual(result.switched, false);
  assert.deepStrictEqual(location.assigned, [], 'the phone does not quietly fall back to a plain box');
  assert.strictEqual(rendered.length, 1, 'the manual sign-in choice is rendered');
  assert.match(rendered[0].html, /No hub in this pool has a recently verified readiness/);
  assert.match(rendered[0].html, /Sign in to one of these machines directly/);
  assert.match(rendered[0].html, /hub disabled/, 'a configured-but-disabled hub is labelled as such');
  assert.match(rendered[0].html, /legacy — no role published \(unverified\)/, 'a legacy row is labelled unverified');
  assert.match(rendered[0].html, /data-origin="https:\/\/disabled\.r\.example\.org"/, 'every origin stays a manual choice');
});

test('a completed public-probe answer never upgrades the cache, a role or the sign-in requirement', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const storage = seeded([
    row('laptop', 'https://laptop.r.example.org'),
    hubRow('box-a', 'https://box-a.relay.example.test', cachedHub()),
  ]);
  const before = String(storage.raw(originsKey));

  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW,
    fetchImpl: publicProbeFetch(['https://box-a.relay.example.test'], calls),
  });

  assert.strictEqual(result.switched, true);
  assert.strictEqual(String(storage.raw(originsKey)), before, 'the probe writes no cache field at all');
  // The probe is the reachability probe: CORS, credentials explicitly omitted, no redirect
  // followed, and nothing read off the answer to misread as auth.
  assert.strictEqual(calls[0].init.mode, 'cors');
  assert.strictEqual(calls[0].init.credentials, 'omit', 'a reachability probe carries no credential');
  assert.strictEqual(calls[0].init.redirect, 'error', 'the read stays on the one CSP-permitted path');
  assert.strictEqual(calls[0].init.headers, undefined, 'a simple GET: no custom header, so no preflight');
  // The selected alternate is handed over for its OWN sign-in — nothing is copied across origins.
  assert.deepStrictEqual(location.assigned, ['https://box-a.relay.example.test/m/?poolFrom=laptop']);
  assert.strictEqual(result.href, 'https://box-a.relay.example.test/m/?poolFrom=laptop');
  assert.doesNotMatch(JSON.stringify(result.href), /token|passkey|session/i, 'no credential or session id crosses an origin');
});

test('"no" to the pending-outbox question ends the attempt — zero assign, zero probe, no replay', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const storage = fakeStorage({
    [originsKey]: JSON.stringify([row('laptop', 'https://laptop.r.example.org'), hubRow('box-a', 'https://box-a.relay.example.test', cachedHub())]),
    [PENDING_KEY]: '1',
  });
  const asked = [];
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: pool.readOutboxPendingMarker(storage), selfInstanceId: 'laptop', location, storage, now: () => NOW,
    confirmImpl: (question) => { asked.push(question); return false; },
    fetchImpl: publicProbeFetch(['https://box-a.relay.example.test'], calls),
  });

  assert.strictEqual(result.reason, 'outbox_unsent');
  assert.strictEqual(result.asked, true);
  assert.strictEqual(result.mode, 'modern');
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(calls.length, 0, 'a refusal probes nothing — not even a verified hub');
  assert.deepStrictEqual(location.assigned, [], 'and it navigates nowhere');
  assert.strictEqual(storage.raw(PENDING_KEY), '1', 'the unsent marker is untouched');
  // No retry, no second origin, no replay: nothing happens after the refusal settles.
  await Promise.resolve();
  await Promise.resolve();
  assert.deepStrictEqual(location.assigned, []);
  assert.strictEqual(calls.length, 0);
});

test('a wholly unconfigured legacy cache keeps the old behavior, labelled unverified', async () => {
  const pool = loadFailover();
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const rendered = [];
  const storage = seeded([
    row('laptop', 'https://laptop.r.example.org'),
    row('studio', 'https://studio.r.example.org'),
    row('box-a', 'https://box-a.relay.example.test'),
  ]);
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW,
    fetchImpl: publicProbeFetch(['https://box-a.relay.example.test'], calls),
  });

  assert.strictEqual(result.mode, 'legacy');
  assert.strictEqual(result.verified, false, 'a legacy switch is never presented as verified');
  assert.deepStrictEqual(plain(calls.map((c) => c.url)),
    ['https://studio.r.example.org/m/manifest.json', 'https://box-a.relay.example.test/m/manifest.json'],
    'legacy order is the stored order, exactly as before');
  assert.deepStrictEqual(location.assigned, ['https://box-a.relay.example.test/m/?poolFrom=laptop']);

  // The legacy roster is labelled: no authenticated backup is implied.
  const html = pool.poolOriginsListHtml(pool.readPoolOrigins(storage), { now: NOW });
  assert.match(html, /legacy — no role published \(unverified\)/);
  assert.match(html, /No machine in this pool answered from this phone/);
  assert.strictEqual(rendered.length, 0);
  assert.strictEqual(
    pool.poolRowRoleLabel(row('x', 'https://x.example'), NOW),
    'legacy — no role published (unverified)');
});

test('a silent read keeps the facts this phone held — and they age out on their own stamp', async () => {
  const pool = loadFailover();
  const storage = seeded([
    row('laptop', 'https://laptop.r.example.org'),
    hubRow('box-a', 'https://box-a.relay.example.test', cachedHub({ verifiedAt: NOW - 1000 })),
  ]);
  assert.strictEqual(JSON.parse(storage.raw(originsKey))[1].hub.verifiedAt, NOW - 1000, 'seed sanity');

  // The next batch serves NO hub block for box-a: the role facts stay, with their existing stamp — so a
  // configured fleet is never silently demoted back to unverified probing by one silent read.
  const rows = pool.rememberPoolOrigins([machine('box-a')],
    { instanceId: 'laptop', displayName: 'Laptop', urls: ['https://laptop.r.example.org'] },
    { storage, now: () => NOW + 2000 });
  const boxA = rows.filter((r) => r.instanceId === 'box-a')[0];
  assert.deepStrictEqual(plain(boxA.hub), plain(cachedHub({ verifiedAt: NOW - 1000 })));
  assert.strictEqual(pool.poolCacheIsModern(rows), true);

  // …and once the stamp is older than the window, that proof is worth nothing: no probe, manual choice.
  const location = fakeLocation('https://laptop.r.example.org');
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW + 200000,
    fetchImpl: () => { throw new Error('a stale proof is not a candidate'); },
  });
  assert.strictEqual(result.reason, 'no_verified_hub');
  assert.deepStrictEqual(location.assigned, []);
});

test('the hub cache stays bounded at 24 rows, one flat list, with the hub facts carried through', () => {
  const pool = loadFailover();
  const machines = [];
  for (let i = 0; i < 30; i += 1) {
    machines.push(machine('box' + i, { hub: servedHub({ ageMs: 1000, revision: i }) }));
  }
  const storage = fakeStorage();
  const rows = pool.rememberPoolOrigins(machines, {
    instanceId: 'laptop', displayName: 'Laptop', health: 'reachable',
    urls: ['https://laptop.r.example.org'], hub: servedHub({ ageMs: 1000, revision: 99 }),
  }, { storage, now: () => NOW });

  assert.strictEqual(rows.length, 24, 'the cache ceiling is unchanged');
  assert.strictEqual(JSON.parse(storage.raw(originsKey)).length, 24, 'and the stored array obeys it too');
  for (const entry of rows) {
    assert.deepStrictEqual(Object.keys(entry).sort(), ['displayName', 'hub', 'instanceId', 'lastSeenAt', 'lastState', 'origin']);
    assert.deepStrictEqual(Object.keys(entry.hub).sort(), ['configured', 'enabled', 'ready', 'revision', 'verifiedAt']);
    assert.strictEqual(entry.hub.verifiedAt, NOW - 1000, 'each row carries its own phone stamp');
  }
});

// Regression: the API read was normalized, attached to the row, and then re-normalized by the push
// path — which read only
// `hub.observed.ready`, so a cache-shape row lost its `ready` and every modern candidate was excluded.
// These two cases pin the two shapes apart: API in, cache out, and a re-persist that loses nothing.
test('regression: an API row survives remember -> read with ready true/false/null and the stamp intact', async () => {
  const pool = loadFailover();
  const storage = fakeStorage();
  const self = { instanceId: 'laptop', displayName: 'Laptop', urls: ['https://laptop.r.example.org'], hub: servedHub({ ageMs: 0 }) };
  pool.rememberPoolOrigins([
    machine('ready', { hub: servedHub({ ageMs: 30000 }) }),
    machine('notready', { hub: servedHub({ ageMs: 30000, observed: { state: 'degraded', ready: false } }) }),
    machine('unknown', { hub: servedHub({ ageMs: 30000, observed: { state: 'unknown' } }) }),
    machine('noage', { hub: servedHub({ observed: { ready: true } }) }),
  ], self, { storage, now: () => NOW });

  const rows = pool.readPoolOrigins(storage);
  const hubOf = (id) => rows.filter((r) => r.instanceId === id)[0].hub;
  assert.deepStrictEqual(plain(hubOf('ready')),
    { configured: true, enabled: true, revision: 7, ready: true, verifiedAt: NOW - 30000 },
    'the observed ready must survive the read -> write -> read roundtrip');
  assert.strictEqual(hubOf('notready').ready, false, 'an explicit observed false stays false, never null');
  assert.strictEqual(hubOf('unknown').ready, null, 'an observation that says nothing stays unknown');
  assert.strictEqual(hubOf('noage').ready, true);
  assert.strictEqual(hubOf('noage').verifiedAt, null, 'no ageMs, and no invented stamp');

  // The symptom the bug produced: an empty candidate set. The roundtripped row must still be selected.
  const location = fakeLocation('https://laptop.r.example.org');
  const calls = [];
  const result = await pool.failoverOnBootFailure({
    hasUnsentOutbox: false, selfInstanceId: 'laptop', location, storage, now: () => NOW,
    fetchImpl: publicProbeFetch(['https://ready.r.example.org'], calls),
  });
  assert.strictEqual(result.reason, 'switched', 'the verified hub is a real candidate after the roundtrip');
  assert.strictEqual(result.to, 'https://ready.r.example.org');
  assert.deepStrictEqual(location.assigned, ['https://ready.r.example.org/m/?poolFrom=laptop']);
});

test('regression: a second persist is lossless, and the two normalizers stay distinct', () => {
  const pool = loadFailover();
  const storage = fakeStorage();
  const self = { instanceId: 'laptop', displayName: 'Laptop', urls: ['https://laptop.r.example.org'] };
  const machines = [machine('box-a', { hub: servedHub({ ageMs: 30000 }) })];

  pool.rememberPoolOrigins(machines, self, { storage, now: () => NOW });
  const first = String(storage.raw(originsKey));
  assert.strictEqual(JSON.parse(first).filter((r) => r.instanceId === 'box-a')[0].hub.ready, true, 'seed sanity');
  pool.rememberPoolOrigins(machines, self, { storage, now: () => NOW });
  assert.strictEqual(String(storage.raw(originsKey)), first, 'the same batch twice is byte-stable');

  // A pass whose row publishes NO hub block re-persists the held cache facts unchanged — never restamped.
  pool.rememberPoolOrigins([{ instanceId: 'box-a', urls: ['https://box-a.relay.example.test'], health: 'reachable' }], self,
    { storage, now: () => NOW + 1 });
  const held = pool.readPoolOrigins(storage).filter((r) => r.instanceId === 'box-a')[0].hub;
  assert.deepStrictEqual(plain(held), { configured: true, enabled: true, revision: 7, ready: true, verifiedAt: NOW - 30000 },
    'a cache-only pass keeps ready and the stamp exactly');

  // The mode argument is EXPLICIT, and the cache normalizer never reaches into API-only extras.
  const served = pool.normalizePoolOriginRow(
    { instanceId: 'box-a', origin: 'https://box-a.relay.example.test', hub: servedHub({ ageMs: 30000 }) },
    { source: 'api', at: NOW });
  assert.deepStrictEqual(plain(served.hub), { configured: true, enabled: true, revision: 7, ready: true, verifiedAt: NOW - 30000 });
  assert.deepStrictEqual(plain(pool.normalizePoolOriginRow(served).hub), plain(served.hub), 'cache mode is lossless');
  assert.strictEqual(
    pool.normalizePoolOriginRow({ instanceId: 'x', origin: 'https://x.example', hub: { configured: true, enabled: true, revision: 1, observed: { ready: true } } }).hub.ready,
    null, 'a cache row with no typed ready is unknown — never re-derived from an API extra');
  assert.deepStrictEqual(
    plain(pool.poolHubFactsFromCache({ configured: true, enabled: true, revision: 3, ready: false, verifiedAt: 5, observed: { ready: true }, ageMs: 999999 })),
    { configured: true, enabled: true, revision: 3, ready: false, verifiedAt: 5 },
    'cache shape in, cache shape out: extras dropped, stored values untouched');
});

test('a userinfo (or otherwise dangerous) origin is not a dial target at all', () => {
  const pool = loadFailover();
  assert.strictEqual(pool.normalizePoolOrigin('https://user:pass@box-a.relay.example.test'), '');
  assert.strictEqual(pool.normalizePoolOrigin('https://user@box-a.relay.example.test'), '');
  assert.strictEqual(pool.normalizePoolOrigin('https://box-a.relay.example.test/m/?x=1'), 'https://box-a.relay.example.test');
  assert.strictEqual(pool.normalizePoolOrigin('javascript:alert(1)'), '');
  assert.strictEqual(pool.normalizePoolOrigin('data:text/html,x'), '');
  // …so a row carrying one never becomes a candidate, in either mode.
  const rows = pool.readPoolOrigins(seeded([{ instanceId: 'box-a', origin: 'https://user:pass@box-a.relay.example.test' }]));
  assert.deepStrictEqual(plain(rows), []);
});
