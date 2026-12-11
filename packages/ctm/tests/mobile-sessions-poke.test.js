'use strict';

// The phone side of
// the poke.
//
//   The phone declares `sessions-poke` on EVERY WebSocket upgrade it makes: the device-ticket
//          path adds `caps=sessions-poke` to the upgrade URL, and the owner path hands
//          `{ caps: ['sessions-poke'] }` to `principalAccess.openWebSocket` (which appends `?caps=`
//          in public/js/desktop-auth-bootstrap.js).
//   The dispatcher treats `sessions-changed` exactly like today's `sessions` frame — both lead
//          to exactly ONE `scheduleRefresh(350)`. The legacy branch stays, so a new phone still works
//          against a server that has never heard of the poke.
//
// Both halves run against the SHIPPED bytes of public/m/app.js, sliced out with this repo's own
// `tests/helpers/source-slice.js` — no browser, no server, no new dependency.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
// public/m/index.html loads these two core modules before app.js, and an app.js
// helper reads them off `window` — so every vm realm here installs the same real modules the page does.
const CTM_CORE_GLOBALS = {
  CTMRemoteOutcomeCodes: require('../public/js/core/remote-outcome-codes'),
  CTMSendOutcome: require('../public/m/send-outcome'),
};

// Each test slices the shipped function inline (extractFunctionSource(...).text) straight into
// vm.runInContext, so the hygiene lint can see the read source is executed.

// The app runs in its own vm realm, so its arrays/objects have that realm's prototypes; deepEqual
// compares prototypes, so compare a structurally identical host-realm copy instead.
const hostValue = (value) => JSON.parse(JSON.stringify(value));

// ── the upgrade ──────
// `connectWsAttempt` runs with a fake WebSocket ctor (ticket mode) and a fake principal access (owner
// mode). Its internal 1.8 s settle timer is driven to completion synchronously, so the returned
// promise resolves instead of leaving a live socket in the test process.
function loadConnectionAttempt(options = {}) {
  const records = { urls: [], protocols: [], ownerOptions: [], ownerSockets: 0, disableWsReads: 0 };

  function FakeWebSocket(url, protocols) {
    records.urls.push(String(url));
    records.protocols.push(protocols);
    return {
      readyState: 1,
      addEventListener: () => {},
      send: () => {},
      close: () => {},
    };
  }

  const principalAccess = {
    prepareSocket: async () => options.prepared || { socketMode: 'ticket' },
    openWebSocket: async (openOptions) => {
      records.ownerOptions.push(openOptions);
      records.ownerSockets += 1;
      return { readyState: 1, addEventListener: () => {}, send: () => {}, close: () => {} };
    },
    isOwnerActive: () => false,
    handleAuthFailure: () => ({ retry: false }),
  };

  const context = {
    console, Promise, Object, Array, String, Number, Boolean, JSON, Date, Math, RegExp, Error, TypeError, Map, Set, URL, URLSearchParams,
    location: { protocol: 'https:', host: 'ctm.example.test' },
    navigator: { onLine: true },
    WebSocket: FakeWebSocket,
    window: { ...CTM_CORE_GLOBALS, CTMMobilePrincipalAccess: principalAccess, __CTM_MOBILE_TEST_DISABLE_WS: false },
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 0; },
    clearTimeout: () => {},
    mobilePrivateReady: true,
    privateLeaseCurrent: () => true,
    isEdgeBlockedNow: () => false,
    isWsConnectingOrOpen: () => false,
    clearWsReconnectTimer: () => {},
    clearWsLivenessTimers: () => {},
    fetchWsTicket: async () => 'ticket-abc',
    state: options.state || {},
  };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(APP_SOURCE, 'connectWsAttempt', { sourcePath: APP_PATH }).text, context); // the shipped bytes are executed
  assert.equal(typeof context.connectWsAttempt, 'function', 'public/m/app.js still ships connectWsAttempt');
  return { records, connect: context.connectWsAttempt };
}

test('the device-ticket upgrade URL carries caps=sessions-poke', async () => {
  const h = loadConnectionAttempt();
  await h.connect(false, { leaseId: 'lease-1' });

  assert.equal(h.records.urls.length, 1, 'exactly one upgrade URL');
  const url = new URL(h.records.urls[0]);
  assert.equal(url.searchParams.get('caps'), 'sessions-poke', 'the phone declares the poke capability');
  assert.equal(url.protocol, 'wss:', 'https:// upgrades as wss:');
  assert.equal(url.host, 'ctm.example.test', 'and to the page origin');
  assert.equal(url.pathname, '/', 'with today\'s path');
  assert.deepEqual(hostValue(h.records.protocols[0]), ['ctm-ws-ticket', 'ctm-ticket.ticket-abc'],
    'the ticket protocols are unchanged');
});

test("the owner path hands caps: ['sessions-poke'] to openWebSocket", async () => {
  const h = loadConnectionAttempt({ prepared: { socketMode: 'owner' } });
  await h.connect(false, { leaseId: 'lease-1' });

  assert.equal(h.records.ownerSockets, 1, 'the owner socket is opened through principal access');
  assert.deepEqual(hostValue(h.records.ownerOptions), [{ caps: ['sessions-poke'] }],
    'the owner path declares the capability through desktop-auth-bootstrap, which appends ?caps=');
  assert.equal(h.records.urls.length, 0, 'the owner path never builds its own upgrade URL');
});

// ── the handler ──────
function loadDispatcher() {
  const calls = [];
  const context = { ...CTM_CORE_GLOBALS, scheduleRefresh: (ms) => calls.push(ms) };
  vm.createContext(context);
  vm.runInContext(extractFunctionSource(APP_SOURCE, 'dispatchMobileWsMessage', { sourcePath: APP_PATH }).text, context); // the shipped bytes are executed
  assert.equal(typeof context.dispatchMobileWsMessage, 'function', 'public/m/app.js still ships dispatchMobileWsMessage');
  return { dispatch: context.dispatchMobileWsMessage, calls };
}

test('a legacy `sessions` frame and a `sessions-changed` poke each refresh exactly once', () => {
  for (const frame of [{ type: 'sessions', restoring: false, sessions: [] }, { type: 'sessions-changed' }]) {
    const h = loadDispatcher();
    h.dispatch(frame);
    assert.deepEqual(h.calls, [350], `${frame.type} schedules exactly one coalesced refresh`);
  }
});

// ---------------------------------------------------------------------------------------------
// Folded in from the former tests/phone-status-freshness.test.js and tests/phone-row-age-ticker.test.js
// (the test-file-count ratchet forbids one file per client module; this is the phone STATUS list
// refresh path, the same subject as the poke above). Both modules are DOM-free classic scripts, so
// the state table, the return deadline/ladder, the receipt allow-list, the
// refresh single-flight verdict and the ONE shared row-age ticker are all exercised here
// with injected clocks and fake nodes — app.js only calls into them (it sits at its file-size freeze).
// ---------------------------------------------------------------------------------------------
const CTM_ROOT = path.resolve(__dirname, '..');
const MODULE_PATH = path.join(CTM_ROOT, 'public', 'm', 'status-freshness.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');
const SF = require('../public/m/status-freshness');

function clockAt(start) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; } };
}

test('boot → live after apply, a return → updating, an older epoch → still updating', () => {
  const c = clockAt(1_700_000_000_000);
  const f = SF.createStatusFreshness({ now: c.now, staleAfterMs: 45_000 });
  assert.equal(f.verdict({ wsReady: true }).kind, 'updating', 'nothing has been applied yet');
  f.noteApplied(f.epoch); // the boot refresh applies the standup with no return behind it
  assert.equal(f.verdict({ wsReady: true }).kind, 'live');
  const epoch = f.noteReturn('visibilitychange', { persisted: false });
  assert.equal(epoch, 1);
  assert.equal(f.verdict({ wsReady: true }).kind, 'updating', 'pre-return tiles are never live');
  f.noteApplied(epoch - 1); // a late response belonging to the OLDER epoch
  assert.equal(f.verdict({ wsReady: true }).kind, 'updating');
  f.noteApplied(epoch);
  assert.equal(f.verdict({ wsReady: true }).kind, 'live');
  assert.equal(f.verdict({ wsReady: true }).listFreshAt, c.now());
});

test('a failed return is stale, offline wins, and a ws-down list goes stale at 45 s', () => {
  const c = clockAt(1_700_000_000_000);
  const f = SF.createStatusFreshness({ now: c.now, staleAfterMs: 45_000 });
  const epoch = f.noteReturn('focus');
  f.noteFailed(epoch, 'refresh_failed');
  assert.equal(f.verdict({ wsReady: true }).kind, 'stale');
  assert.equal(f.verdict({ wsReady: true, online: false }).kind, 'offline', 'no network outranks every other verdict');
  f.noteApplied(epoch);
  assert.equal(f.verdict({ wsReady: true }).kind, 'live');
  assert.equal(f.verdict({ wsReady: false }).kind, 'live', 'under 45 s a closed socket is still fresh');
  c.advance(44_999);
  assert.equal(f.verdict({ wsReady: false }).kind, 'live');
  c.advance(2);
  assert.equal(f.verdict({ wsReady: false }).kind, 'stale');
  assert.equal(f.verdict({ wsReady: true }).kind, 'live', 'a live socket carries the list past the clock');
  assert.equal(f.verdict({ wsReady: true, online: false }).kind, 'offline');
});

test('the stale line is empty while live or stale, and names only offline/updating', () => {
  const f = SF.createStatusFreshness({ now: clockAt(1_700_000_000_000).now });
  assert.equal(f.staleLine({ kind: 'live' }), '', 'no line while live');
  assert.equal(f.staleLine({}), '');
  const epoch = f.noteReturn('pageshow', { persisted: true });
  assert.match(f.staleLine(f.verdict()), /^Updating…$/);
  f.noteFailed(epoch, 'timeout');
  assert.equal(f.verdict().kind, 'stale', 'the failure still drives the verdict the pill reads');
  assert.equal(f.staleLine(f.verdict()), '', 'and paints no line at all');
  assert.equal(f.staleLine({ kind: 'offline' }), 'Offline');
  assert.equal(f.staleLine({ kind: 'stale', listFreshAt: 1_700_000_000_000 }, { formatClock: () => '1:20 PM' }),
    '', 'a stale list never grows a line, clock or no clock');
  assert.equal(f.staleLine({ kind: 'offline', listFreshAt: 1_700_000_000_000 }, { formatClock: () => '1:20 PM' }),
    'Offline · showing 1:20 PM', 'the offline line keeps the list clock');
  assert.equal(f.staleLine({ kind: 'updating', listFreshAt: null }), 'Updating…');
});

test('returnReadTimeoutMs is clamp(3·rto + 1000, 4000, 10000)', () => {
  assert.equal(SF.returnReadTimeoutMs(null), 4000, 'no pong yet → the floor');
  assert.equal(SF.returnReadTimeoutMs(undefined), 4000);
  assert.equal(SF.returnReadTimeoutMs(0), 4000);
  assert.equal(SF.returnReadTimeoutMs(-5), 4000);
  assert.equal(SF.returnReadTimeoutMs(100), 4000);
  assert.equal(SF.returnReadTimeoutMs(1000), 4000);
  assert.equal(SF.returnReadTimeoutMs(1001), 4003);
  assert.equal(SF.returnReadTimeoutMs(3000), 10000, 'the cap');
  assert.equal(SF.returnReadTimeoutMs(99999), 10000);
});

test('the retry ladder is never above 15 s and never below the 250 ms floor', () => {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    for (const draw of [0, 0.001, 0.25, 0.5, 0.999, 1]) {
      const delay = SF.returnRetryDelayMs(attempt, () => draw);
      assert.ok(delay >= 250, `attempt ${attempt} draw ${draw} → ${delay} ms is below the floor`);
      assert.ok(delay <= 15000, `attempt ${attempt} draw ${draw} → ${delay} ms is above the cap`);
      assert.equal(delay, Math.round(delay));
    }
  }
  assert.equal(SF.returnRetryDelayMs(0, () => 1), 1000, 'attempt 0 at full draw is the 1 s base');
  assert.equal(SF.returnRetryDelayMs(10, () => 1), 15000, 'a large attempt is capped at 15 s');
  assert.equal(SF.returnRetryDelayMs(10, () => 0), 250, 'the shared floor');
});

test('the receipt is rebuilt from an allow-list — no title, email or account name survives', () => {
  const raw = {
    v: 1, epoch: 7, trigger: 'visibilitychange', persisted: true, hiddenMs: 61_000, gatedBy: 'offline',
    requests: [{ path: '/api/standup?session=abc#frag', startMs: 10, endMs: 20, status: 200, error: null, title: 'Owner-private session title' }],
    pillTimeline: [{ t: 0, text: 'Updating…' }],
    appliedMs: 300, timeToCurrentMs: 300, sessionsCount: 51,
    // Everything below is caller noise of exactly the kind names: none of it may ride along.
    title: 'Owner-private session title', sessionTitle: 'Owner-private', session_titles: ['Owner-private'],
    email: 'owner@example.com', accountName: 'owner', account: 'owner', accountId: 'acct-1',
    token: 'tok-secret', cookie: 'session=1', url: 'https://example.com/m/?token=tok-secret',
    sessions: [{ id: 's1', title: 'Owner-private' }], host: 'box-alpha-01', notes: 'anything at all',
  };
  const out = SF.sanitizeReturnReceipt(raw);
  assert.deepEqual(Object.keys(out).sort(), [
    'appliedMs', 'epoch', 'gatedBy', 'hiddenMs', 'persisted', 'pillTimeline',
    'requests', 'sessionsCount', 'timeToCurrentMs', 'trigger', 'v',
  ], 'the shape is exactly the allow-list');
  const flat = JSON.stringify(out);
  for (const forbidden of ['Owner-private', 'owner@example.com', 'tok-secret', 'example.com', 'box-alpha-01', 'acct-1', 'session=1', 'anything at all']) {
    assert.ok(!flat.includes(forbidden), `"${forbidden}" must not reach the door (${flat})`);
  }
  assert.equal(out.requests[0].path, '/api/standup', 'a query string (where a session id rides) is cut');
  assert.deepEqual(Object.keys(out.requests[0]).sort(), ['endMs', 'error', 'path', 'startMs', 'status']);
  assert.equal(out.trigger, 'visibilitychange');
  assert.equal(out.gatedBy, 'offline');
  assert.equal(out.persisted, true);
  assert.equal(out.sessionsCount, 51);
});

test('requests and pill entries are bounded, and a malformed receipt is refused', () => {
  const many = {
    epoch: 1,
    requests: Array.from({ length: 40 }, (_, i) => ({ path: `/api/x/${i}`, startMs: i, endMs: i, status: 200 })),
    pillTimeline: Array.from({ length: 40 }, (_, i) => ({ t: i, text: `p${i}` })),
  };
  const out = SF.sanitizeReturnReceipt(many);
  assert.equal(out.requests.length, SF.RECEIPT_MAX_REQUESTS);
  assert.equal(out.pillTimeline.length, SF.RECEIPT_MAX_PILL);
  assert.equal(out.requests[0].path, '/api/x/0');
  assert.equal(out.pillTimeline[0].text, 'p0');
  assert.equal(SF.sanitizeReturnReceipt({ trigger: 'focus' }), null, 'no epoch → refused');
  assert.equal(SF.sanitizeReturnReceipt({ epoch: -1 }), null, 'a negative epoch is not a return counter');
  assert.equal(SF.sanitizeReturnReceipt({ epoch: 'nope' }), null);
  assert.equal(SF.sanitizeReturnReceipt('nope'), null);
  assert.equal(SF.sanitizeReturnReceipt(null), null);
  assert.equal(SF.sanitizeReturnReceipt([{ epoch: 1 }]), null, 'an array is not a receipt');
  const unknown = SF.sanitizeReturnReceipt({ epoch: 2, trigger: 'evil', gatedBy: 'evil', hiddenMs: -3, persisted: 'yes' });
  assert.equal(unknown.trigger, 'focus', 'an unknown trigger falls back to the vocabulary');
  assert.equal(unknown.gatedBy, '');
  assert.equal(unknown.hiddenMs, 0);
  assert.equal(unknown.persisted, false, 'only a literal true is persisted');
  assert.equal(unknown.v, 1);
});

test('RECEIPT_MAX_BYTES is 8 KiB and even a maximal receipt fits inside it', () => {
  assert.equal(SF.RECEIPT_MAX_BYTES, 8192);
  const maximal = SF.sanitizeReturnReceipt({
    epoch: 1,
    requests: Array.from({ length: 16 }, () => ({ path: '/' + 'x'.repeat(400), startMs: 1e12, endMs: 1e12, status: 200, error: 'e'.repeat(200) })),
    pillTimeline: Array.from({ length: 8 }, () => ({ t: 1e12, text: 't'.repeat(80) })),
  });
  const bytes = SF.receiptByteLength(maximal);
  assert.ok(bytes > 0 && bytes <= SF.RECEIPT_MAX_BYTES, `a maximal receipt is ${bytes} B`);
  assert.equal(SF.receiptByteLength(undefined), 0, 'an unserializable value is handled, never thrown');
});

test('the client sender posts at most one receipt per epoch', () => {
  const posted = [];
  const timers = new Map();
  let handle = 0;
  const c = clockAt(1_700_000_000_000);
  const receipt = SF.createReturnReceipt({
    post: (payload) => { posted.push(payload); return Promise.resolve(); },
    now: c.now,
    sendAfterMs: 30_000,
    setTimeout: (fn, ms) => { handle += 1; timers.set(handle, { fn, ms }); return handle; },
    clearTimeout: (h) => { timers.delete(h); },
  });
  receipt.begin(1, 'visibilitychange', { persisted: true, hiddenMs: 70_000 });
  assert.equal(timers.size, 1, 'the 30 s guard is armed on begin');
  receipt.noteGate('offline');
  receipt.noteRequest({ path: '/api/auth/me?x=1', startMs: 1, endMs: 2, status: null, error: null });
  receipt.notePill('Updating…');
  c.advance(240);
  receipt.noteApplied(51);
  assert.equal(posted.length, 1, 'the apply sends the receipt');
  assert.equal(posted[0].epoch, 1);
  assert.equal(posted[0].trigger, 'visibilitychange');
  assert.equal(posted[0].persisted, true);
  assert.equal(posted[0].hiddenMs, 70_000);
  assert.equal(posted[0].gatedBy, 'offline');
  assert.equal(posted[0].appliedMs, 240);
  assert.equal(posted[0].timeToCurrentMs, 240);
  assert.equal(posted[0].sessionsCount, 51);
  assert.equal(posted[0].requests[0].path, '/api/auth/me');
  assert.equal(posted[0].requests[0].status, null);
  assert.equal(posted[0].pillTimeline[0].text, 'Updating…');
  assert.equal(receipt.sentEpoch, 1);
  assert.equal(timers.size, 0, 'the 30 s guard is cleared once the receipt is sent');
  receipt.noteApplied(51);
  assert.equal(receipt.flush(), null, 'a second apply/flush in the SAME epoch posts nothing');
  assert.equal(posted.length, 1);

  // The 30 s path: a return that never applies still reports, exactly once.
  receipt.begin(2, 'focus', {});
  assert.equal(timers.size, 1);
  const [, guard] = [...timers][0];
  assert.equal(guard.ms, 30_000);
  guard.fn();
  assert.equal(posted.length, 2);
  assert.equal(posted[1].epoch, 2);
  assert.equal(posted[1].trigger, 'focus');
  assert.equal(posted[1].persisted, false);
  assert.equal(posted[1].gatedBy, '');
  assert.equal(posted[1].appliedMs, null);
  assert.equal(posted[1].sessionsCount, 0);
  assert.equal(timers.size, 0);
});

test('a receipt that cannot post never disturbs the return (best-effort telemetry)', () => {
  const receipt = SF.createReturnReceipt({
    post: () => { throw new Error('offline'); },
    now: clockAt(0).now,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  receipt.begin(1, 'focus', {});
  assert.doesNotThrow(() => receipt.noteApplied(0));
  const noPost = SF.createReturnReceipt({ now: clockAt(0).now, setTimeout: () => 1, clearTimeout: () => {} });
  noPost.begin(1, 'focus', {});
  assert.doesNotThrow(() => noPost.flush());
  // A gate/request/pill note before any begin() is a no-op, never a throw: the receipt is optional.
  assert.doesNotThrow(() => { noPost.noteGate('offline'); noPost.noteRequest({}); noPost.notePill('x'); });
});

test('both new modules are loaded, precached, and in the MOBILE asset epoch', () => {
  const index = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'sw.js'), 'utf8');
  const init12 = fs.readFileSync(path.join(CTM_ROOT, 'server', 'init', '12.js'), 'utf8');
  for (const name of ['status-freshness.js', 'row-age-ticker.js']) {
    assert.match(index, new RegExp(`/m/${name.replace('.', '\\.')}\\?v=`), `${name} must be a script tag`);
    assert.ok(sw.includes(`'/m/${name}?v=__CTM_MOBILE_ASSET__'`), `${name} must be in the service-worker shell list`);
    assert.ok(init12.includes(`'packages/ctm/public/m/${name}'`), `${name} must be in the MOBILE asset epoch`);
  }
  const appTag = index.indexOf('/m/app.js?v=');
  assert.ok(appTag > index.indexOf('/m/status-freshness.js?v='), 'the new modules load BEFORE app.js');
});

test('every "Live"/"Verified" write goes through the freshness verdict', () => {
  // public/m/app.js is one boot IIFE with DOM/boot side effects, so it cannot be loaded in a vm
  // cheaply (the same reason tests/mobile-send-outcome-pins.test.js pins its app-side half as source
  // text). These pins are the ORDERING half of; the verdict itself is exercised above.
  const app = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'app.js'), 'utf8');
  const lines = app.split('\n');
  const downgrade = lines.find((l) => l.includes("kind === 'live' || kind === 'secure' || text === 'Syncing'"));
  assert.ok(downgrade, "setConnection downgrades a live/secure claim — and the refresh path's own 'Syncing' — to the verdict");
  assert.match(downgrade, /freshnessVerdict\(\)/);
  assert.match(downgrade, /'Updating…'/);
  assert.ok(app.includes("setConnection(liveConnectionKind(), text || 'Live');"), 'markHostReachable writes through setConnection (the passkey "Verified" rung was retired)');
  assert.ok(app.includes("setConnection: (lease) => { if (privateLeaseCurrent(lease)) setConnection(liveConnectionKind(), 'Live'); }"), 'the private-queue hook writes through setConnection');
  // The verdict is on the pill BEFORE the return refresh can answer — renderStatusFreshness
  // rewrites a chip that still reads Live/Verified, and recoverMobileConnection calls it at return.
  const render = lines.find((l) => l.includes('function renderStatusFreshness()'));
  assert.match(render, /chip\.textContent = v\.kind === 'offline' \? 'Offline' : v\.kind === 'updating' \? 'Updating…' : 'Stale'/);
  assert.match(app, /renderStatusFreshness\(\); \/\/ Verdict first/);
  // The chip has exactly TWO writers: setConnection (the label) and the verdict rewrite. A third one
  // would be a place a stale "Live" could survive a return.
  assert.equal((app.match(/chip\.textContent/g) || []).length, 2, 'the pill has exactly two writers');
});

test('refresh(returnEpoch) is parallel, auth-gated, and retried on the bounded ladder', () => {
  const app = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'app.js'), 'utf8');
  // The standup is STARTED (not awaited) before /api/auth/me is awaited, so the two reads ride
  // one RTT; both carry the return-sized deadline.
  const startStandup = app.indexOf('standupEarly = api(standupRequestPath(');
  const awaitMe = app.indexOf("const auth = await api('/api/auth/me'");
  assert.ok(startStandup > 0 && awaitMe > startStandup, 'the standup starts BEFORE /api/auth/me is awaited');
  const returnLine = app.split('\n').find((l) => l.includes('const returnEpoch = opts.returnEpoch === undefined'));
  assert.match(returnLine, /window\.CTMStatusFreshness\.returnReadTimeoutMs\(linkRtoMs\(\)\)/, 'the return deadline scales from the link RTO');
  assert.match(returnLine, /returnTimeoutMs = returnEpoch === null \? 0 :/);
  assert.match(app, /api\('\/api\/auth\/me', \{ \.\.\.\(returnTimeoutMs \? \{ timeoutMs: returnTimeoutMs \} : null\), \.\.\.refreshSignalOptions \}\)/, '/api/auth/me takes the return deadline');
  assert.match(app, /standupEarly \|\| api\(standupRequestPath\(\{ forceFull \}\), \{ \.\.\.\(returnTimeoutMs \? \{ timeoutMs: returnTimeoutMs \} : null\), \.\.\.refreshSignalOptions \}\)/, 'the standup takes the return deadline');
  // The identity check runs BEFORE the standup is applied.
  const matches = app.indexOf('matchesAuth(auth?.auth, lease)');
  const apply = app.indexOf('applyStandupSnapshot(standup);');
  assert.ok(matches > 0 && apply > matches, 'the standup is applied only after matchesAuth');
  // A failed RETURN refresh arms the ladder (capped at 15 s, unit-tested above), which is only
  // ever armed while visible and out of an edge block, and is cancelled by the next apply.
  const failLine = app.split('\n').find((l) => l.includes('freshness.noteFailed(opts.returnEpoch'));
  assert.match(failLine, /scheduleReturnRetry\(opts\.returnEpoch\)/, 'a failed return refresh arms the ladder');
  const ladderLine = app.split('\n').find((l) => l.includes('function scheduleReturnRetry('));
  assert.match(ladderLine, /if \(!isForeground\(\) \|\| isEdgeBlockedNow\(\) \|\| freshnessVerdict\(\)\.kind === 'live'\) return;/, 'never armed while hidden, edge-blocked, or already fresh');
  assert.match(ladderLine, /window\.CTMStatusFreshness\.returnRetryDelayMs\(attempt\)/, 'the delay is the bounded ladder (≤ 15 s)');
  assert.match(ladderLine, /state\.returnRetryAttempt = attempt \+ 1/, 'the attempt counter grows across retries');
  assert.match(app, /cancelReturnRetry\(\); freshness\.noteApplied\(epochAtStart\);/, 'the apply clears the ladder and the verdict');
});

test('a RETURN never joins a refresh that started BEFORE its epoch', () => {
  // The decision is the pure `refreshJoinVerdict` in status-freshness.js; app.js only wires it. The
  // fault: a push-triggered NON-return refresh held /api/auth/me on the 30 s default and
  // the return refresh joined it, so counts current only arrived after the full timeout.
  // 'supersede' aborts that read and runs the return immediately; a same-epoch return still joins.
  assert.equal(SF.refreshJoinVerdict(null, { returnEpoch: 1 }), 'run', 'nothing in flight → just run');
  assert.equal(SF.refreshJoinVerdict({ isReturn: false, epoch: null }, { returnEpoch: 1 }), 'supersede', 'a return does NOT join a pre-return refresh');
  assert.equal(SF.refreshJoinVerdict({ isReturn: true, epoch: 1 }, { returnEpoch: 1 }), 'join', 'a return joins a return for the SAME epoch');
  assert.equal(SF.refreshJoinVerdict({ isReturn: true, epoch: 1 }, { returnEpoch: 2 }), 'supersede', 'a newer epoch supersedes the older return');
  assert.equal(SF.refreshJoinVerdict({ isReturn: false, epoch: null }, {}), 'join', 'a non-return caller still joins (unchanged trailing edge)');
  assert.equal(SF.refreshJoinVerdict({ isReturn: true, epoch: 1 }, {}), 'join');
  assert.equal(SF.refreshJoinVerdict({ isReturn: false, epoch: null }, { forceFull: true }), 'run', 'forceFull still awaits the in-flight refresh itself');
  // The wiring: app.js asks that helper, marks the superseded operation, aborts its reads, and its
  // catch refuses to render — so the return attempt owns the pill and the list.
  const app = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'app.js'), 'utf8');
  const decideLine = app.split('\n').find((l) => l.includes('window.CTMStatusFreshness.refreshJoinVerdict('));
  assert.ok(decideLine, 'app.js decides the join through the shared helper');
  assert.match(decideLine, /state\.refreshInFlight && refreshInFlightLease === lease/);
  assert.match(app, /if \(refreshJoin === 'supersede'\) \{ refreshInFlightMeta\.token\.superseded = true; try \{ refreshInFlightMeta\.controller\?\.abort\(\);/, 'the superseded refresh is marked AND its reads are aborted');
  assert.match(app, /if \(refreshToken\.superseded\) return null;/, 'a superseded refresh never renders its own failure');
});

test('app.js sizes the private-scope VERIFICATION read while a return epoch is unresolved', () => {
  // The app-side half of tests/private-state-scope-read-timeout.test.js proves the scope
  // honours `verificationReadTimeoutMs` per invocation and falls back to exactly 10000 ms without it;
  // this pins the WIRING that makes the phone use it, and only during a return epoch.
  const app = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'app.js'), 'utf8');
  const factory = app.split('\n').find((l) => l.includes('createPrivateStateScope({ ...options, verifyReuseWindow: true'));
  assert.ok(factory, 'the phone still builds its scope through the shared scopeFactory');
  assert.match(factory, /verificationReadTimeoutMs: returnVerifyDeadlineMs/, 'the scope gets the return-sized verification deadline');
  const deadline = app.split('\n').find((l) => l.includes('function returnVerifyDeadlineMs()'));
  assert.ok(deadline, 'the deadline getter exists');
  assert.match(deadline, /freshness\.epoch > 0 && freshnessVerdict\(\)\.kind !== 'live'/, 'applies ONLY while a return epoch is unresolved — every other page state keeps the scope default');
  assert.match(deadline, /window\.CTMStatusFreshness\.returnReadTimeoutMs\(linkRtoMs\(\)\)/, 'the value is clamp(3·rto + 1000, 4000, 10000)');
  assert.match(deadline, /: undefined;/, 'the other branch hands back undefined, i.e. the scope decides (10000 ms)');
  // The scope side really implements the option (a pin on the module this test file already loads).
  const scopeSource = fs.readFileSync(path.join(CTM_ROOT, 'public', 'js', 'private-state-scope.js'), 'utf8');
  assert.match(scopeSource, /const verificationReadTimeoutMs = typeof options\.verificationReadTimeoutMs === 'function'/, 'the scope accepts the option as a getter');
  // "Per read, never cached at creation" is literally: the option is only TYPED once (the line above),
  // and the only CALL of it is inside verificationDeadlineMs — the helper readJSON consults for the
  // identity verification read. Pinning the call, not a `return` shape, keeps the assertion about the
  // contract instead of one implementation's expression.
  assert.match(scopeSource, /value = verificationReadTimeoutMs\(\);/, 'the getter is CALLED on every verification read');
  assert.equal((scopeSource.match(/verificationReadTimeoutMs\(\)/g) || []).length, 1, 'exactly one call site, so the value can never be resolved once at scope creation');
});

test('the module is a classic script: window.CTMStatusFreshness is set with no DOM present', () => {
  const sandbox = {};
  vm.runInNewContext(SOURCE, sandbox);
  assert.equal(typeof sandbox.CTMStatusFreshness.createStatusFreshness, 'function');
  assert.equal(typeof sandbox.CTMStatusFreshness.createReturnReceipt, 'function');
  assert.equal(sandbox.CTMStatusFreshness.RECEIPT_MAX_BYTES, 8192);
  for (const line of SOURCE.split('\n').filter((l) => l.includes('require('))) {
    assert.match(line, /typeof require === 'function'/, `a browser never evaluates this: ${line.trim()}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Folded in from the
// former tests/phone-row-age-ticker.test.js (the test-file-count ratchet forbids one file per
// client module; both are DOM-free unit tests of one classic script each).
//
// public/m/row-age-ticker.js is the ONE shared timer that rewrites every `[data-age-ms]` span's TEXT
// while the page is visible, so a list drawn 12 minutes ago stops saying "12m ago".
// The real DOM is never needed: the module takes a `root` with querySelectorAll, a
// `format`, and injected timers, so are asserted with fake nodes and a fake clock — and
// the fake nodes have a THROWING innerHTML setter, which is what makes "no re-render" a test
// rather than a hope.
// ---------------------------------------------------------------------------------------------
const TICKER_MODULE_PATH = path.join(CTM_ROOT, 'public', 'm', 'row-age-ticker.js');
const TICKER_SOURCE = fs.readFileSync(TICKER_MODULE_PATH, 'utf8');
const TICKER = require('../public/m/row-age-ticker');

const TICKER_T0 = 1_700_000_000_000;

// app.js's own formatter shape: relativeAgeText(epoch) → 'now' | 'Nm ago'.
function tickerLabeler(c) {
  return (value) => {
    const age = Math.max(0, c.now() - Number(value));
    if (age < 60_000) return 'now';
    return `${Math.round(age / 60_000)}m ago`;
  };
}

// 's teeth: any innerHTML write by the ticker throws.
function tickerFakeNode(epochMs, writes) {
  const node = {
    textContent: '',
    getAttribute(name) { return name === 'data-age-ms' ? String(epochMs) : null; },
  };
  Object.defineProperty(node, 'innerHTML', {
    get() { return '<never read>'; },
    set() { writes.count += 1; throw new Error('the ticker must never write innerHTML'); },
  });
  return node;
}

function tickerFakeTimers() {
  const pending = new Map();
  let handle = 0;
  return {
    pending,
    setTimer(fn, ms) { handle += 1; pending.set(handle, { fn, ms }); return handle; },
    clearTimer(h) { pending.delete(h); },
    get count() { return pending.size; },
    delays() { return [...pending.values()].map((e) => e.ms); },
    fire() {
      const [h, entry] = [...pending][0];
      pending.delete(h);
      entry.fn();
      return entry;
    },
  };
}

function tickerHarness(epochs, clock) {
  const writes = { count: 0 };
  const nodes = epochs.map((e) => tickerFakeNode(e, writes));
  const timers = tickerFakeTimers();
  const ticker = TICKER.createRowAgeTicker({
    root: { querySelectorAll: (sel) => (sel === '[data-age-ms]' ? nodes : []) },
    format: tickerLabeler(clock),
    now: clock.now,
    setTimeout: (fn, ms) => timers.setTimer(fn, ms),
    clearTimeout: (h) => timers.clearTimer(h),
  });
  return { nodes, writes, timers, ticker };
}

test('a 59 s-old row reads "now", then "1m ago" at the boundary — with no render', () => {
  const c = clockAt(TICKER_T0);
  const h = tickerHarness([TICKER_T0 - 59_000], c);
  h.ticker.start();
  assert.equal(h.nodes[0].textContent, 'now', 'start() ticks at once (the list was drawn before the ticker)');
  assert.deepEqual(h.timers.delays(), [1000], 'a sub-minute age re-ticks every second');
  c.advance(1000);
  h.timers.fire();
  assert.equal(h.nodes[0].textContent, '1m ago');
  assert.equal(h.writes.count, 0, 'only textContent moved — innerHTML was never written');
  assert.deepEqual(h.timers.delays(), [60_000 - (c.now() % 60_000)], 'past a minute, the next tick lands on the minute boundary');
  h.ticker.stop();
});

test('several rows share ONE timer, and each carries its own age', () => {
  const c = clockAt(TICKER_T0);
  const h = tickerHarness([TICKER_T0 - 5_000, TICKER_T0 - 90_000, TICKER_T0 - 3 * 60_000], c);
  h.ticker.start();
  assert.deepEqual(h.nodes.map((n) => n.textContent), ['now', '2m ago', '3m ago']);
  assert.equal(h.timers.count, 1, 'one ticker for the whole list, never one timer per row');
  assert.deepEqual(h.timers.delays(), [1000], 'the SOONEST age decides the cadence');
  c.advance(60_000);
  h.timers.fire();
  assert.deepEqual(h.nodes.map((n) => n.textContent), ['1m ago', '3m ago', '4m ago']);
  assert.equal(h.writes.count, 0);
  h.ticker.stop();
});

test('stop() leaves no timer and start() ticks at once; start() is idempotent', () => {
  const c = clockAt(TICKER_T0);
  const h = tickerHarness([TICKER_T0 - 5_000], c);
  h.ticker.start();
  assert.equal(h.timers.count, 1);
  h.ticker.start();
  assert.equal(h.timers.count, 1, 'a second start() while armed is a no-op');
  h.ticker.stop();
  assert.equal(h.timers.count, 0, 'hidden = no timer at all');
  assert.equal(h.nodes[0].textContent, 'now');
  c.advance(120_000);
  assert.equal(h.timers.count, 0, 'nothing was armed while hidden');
  assert.equal(h.nodes[0].textContent, 'now', 'the ages froze while the page was hidden');
  h.ticker.start();
  assert.equal(h.nodes[0].textContent, '2m ago', 'visible ticks once immediately (the ages jumped while hidden)');
  assert.equal(h.timers.count, 1);
  h.ticker.stop();
  h.ticker.stop();
  assert.equal(h.timers.count, 0, 'stop() is idempotent too');
});

test('the ticker rewrites textContent only, and survives an empty list', () => {
  const c = clockAt(TICKER_T0);
  const h = tickerHarness([TICKER_T0 - 1_000, TICKER_T0 - 120_000], c);
  h.ticker.start();
  for (let i = 0; i < 5; i += 1) { c.advance(1000); h.timers.fire(); }
  assert.equal(h.writes.count, 0, 'five ticks, zero innerHTML writes');
  assert.equal(h.nodes[0].textContent, 'now', 'six seconds after the first tick the row is still under a minute');
  h.ticker.stop();
  const empty = TICKER.createRowAgeTicker({ root: { querySelectorAll: () => [] }, format: () => 'x', now: c.now, setTimeout: () => 1, clearTimeout: () => {} });
  assert.equal(typeof empty.tick(), 'number', 'an empty list still returns a delay');
  const rootless = TICKER.createRowAgeTicker({ now: c.now, setTimeout: () => 1, clearTimeout: () => {} });
  assert.equal(typeof rootless.tick(), 'number', 'no root at all is tolerated');
  assert.doesNotThrow(() => TICKER.createRowAgeTicker({}).tick());
});

test('the row-age module is a classic script: window.CTMRowAgeTicker is set, and the row markup carries the epoch', () => {
  const sandbox = {};
  vm.runInNewContext(TICKER_SOURCE, sandbox);
  assert.equal(typeof sandbox.CTMRowAgeTicker.createRowAgeTicker, 'function');
  assert.equal(sandbox.CTMRowAgeTicker.SECOND_MS, 1000);
  assert.equal(sandbox.CTMRowAgeTicker.MINUTE_MS, 60_000);
  const row = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'session-row.js'), 'utf8');
  assert.match(row, /<span class="row-age" data-age-ms="\$\{ageMs\}">/, 'the age is its own span with the raw epoch on it');
  assert.match(row, /const ageMs = Number\.isFinite\(Number\(card\.lastActivity\)\) \? Number\(card\.lastActivity\) : \(Date\.parse\(card\.lastActivity\) \|\| 0\);/,
    'the attribute is a PARSEABLE epoch for both a numeric and an ISO `lastActivity`');
});

// ---------------------------------------------------------------------------------------------
// The freshness fix's proof: an ISO `lastActivity` became `data-age-ms="0"` and the ticker then blanked the age, and the
// ticker was armed only by a hidden->visible visibilitychange (a cold launch fired none).
// ---------------------------------------------------------------------------------------------

// The row renderer's own deps, reduced to what public/m/session-row.js reads for a plain home row.
function rowDeps(clock) {
  return {
    state: {}, esc: (value) => String(value == null ? '' : value),
    cardBucket: () => 'running', cardDisplayBucket: () => 'running',
    verdictChipForCard: () => '', pinButton: () => '', cardModelChip: () => '', phoneMachineChip: () => '',
    sessionDiffMark: () => '', sessionLandingMark: () => '', renderHomeSearchMatch: () => '',
    projectLeaf: () => 'repo', RAIL_FOR_BUCKET: { running: 'running' },
    // app.js's own ageLabel/relativeAgeText, reduced (public/m/app.js:1567-1733).
    relativeAgeText: (value) => {
      const ms = value ? Date.parse(value) || Number(value) || 0 : 0;
      if (!ms) return '';
      const age = Math.max(0, clock.now() - ms);
      return age < 60_000 ? 'now' : `${Math.round(age / 60_000)}m ago`;
    },
  };
}

test('an ISO `lastActivity` yields the parsed epoch, and an unparsable span is never blanked', () => {
  const { createSessionRow } = require('../public/m/session-row');
  const c = clockAt(TICKER_T0);
  const iso = new Date(TICKER_T0 - 90_000).toISOString();
  const html = String(createSessionRow(rowDeps(c))({ id: 's-iso', title: 'ISO row', agent: 'claude', lastActivity: iso }));
  const attr = html.match(/data-age-ms="([^"]*)"/);
  assert.ok(attr, 'the row carries the age span');
  assert.notEqual(attr[1], '0', 'an ISO lastActivity must not become data-age-ms="0"');
  assert.equal(Number(attr[1]), Date.parse(iso), 'the attribute is the parsed epoch the ticker can format');

  // The tick recomputes a parseable epoch and never blanks it …
  const ok = { textContent: '', getAttribute: () => attr[1] };
  TICKER.createRowAgeTicker({ root: { querySelectorAll: () => [ok] }, format: tickerLabeler(c), now: c.now, setTimeout: () => 1, clearTimeout: () => {} }).tick();
  assert.equal(ok.textContent, '2m ago', 'the epoch is formatted, never blanked');

  // … and an attribute it CANNOT parse leaves the text exactly as it was (the old `Number(x) || 0`
  // turned a stray value into 0, whose label is '' — the blanking regression this guards against).
  const bad = { textContent: 'now', getAttribute: () => 'not-a-timestamp' };
  TICKER.createRowAgeTicker({ root: { querySelectorAll: () => [bad] }, format: () => '', now: c.now, setTimeout: () => 1, clearTimeout: () => {} }).tick();
  assert.equal(bad.textContent, 'now', 'an unparsable attribute never blanks the span');
  const empty = { textContent: '3m ago', getAttribute: () => null };
  TICKER.createRowAgeTicker({ root: { querySelectorAll: () => [empty] }, format: () => '', now: c.now, setTimeout: () => 1, clearTimeout: () => {} }).tick();
  assert.equal(empty.textContent, '3m ago', 'a missing attribute is not "0 ms old" either');
});

test('the row-age ticker is armed at BOOT and on pageshow, not only on a visibilitychange', () => {
  // A page that is ALREADY visible at launch (a cold /m/ launch) never observes a hidden->visible
  // transition, so the ticker must be armed by the render path too; a bfcache restore fires pageshow
  // with no guaranteed visibilitychange. Both call sites are one-line edits on public/m/app.js, which
  // sits at its own file-size freeze — hence a pin, not a vm realm.
  const app = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'app.js'), 'utf8');
  const renderLine = app.split('\n').find((l) => l.includes('renderStatusFreshness();') && l.includes('ageTicker.start()'));
  assert.ok(renderLine, 'the ONE status render arms the shared ticker');
  assert.match(renderLine, /if \(isForeground\(\)\) ageTicker\.start\(\);/, 'armed only while foreground, so "hidden = stopped" still holds');
  const showLine = app.split('\n').find((l) => l.includes("addEventListener('pageshow'"));
  assert.ok(showLine, 'app.js still listens for pageshow');
  assert.match(showLine, /if \(isForeground\(\)\) ageTicker\.start\(\);/, 'a bfcache pageshow arms it too');
  assert.ok(app.includes('handleDeepLink(); render();'), 'the boot path paints the Status list (initializePrivateConsumers)');
});

// Defect 1's client half: the very first paint after a return must already know the machine's name,
// before the incremental standup read answers.
test('the private session-snapshot cache keeps `self`, so the first paint after a return names the machine', () => {
  const { createMobilePrivateCache } = require('../public/m/private-cache');
  const lease = { id: 'wp6-self-lease' };
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
  const self = { instanceId: 'linux-box-07', displayName: 'linux-box-07', os: 'linux' };
  const state = { sessions: [{ id: 's-1', title: 'One' }], standupSelf: self };
  const cache = createMobilePrivateCache({ state, getCapturedStorage: () => ({ lease, storage }), isCurrent: (candidate) => candidate === lease });

  assert.equal(cache.persistSessionSnapshot(), true);
  assert.deepEqual(JSON.parse(store.get('sessionSnapshot.v1')).self, self, 'the cache carries the serving machine identity');

  state.standupSelf = null;
  state.sessions = [];
  assert.equal(cache.restoreSessionSnapshot(), true);
  assert.deepEqual(state.standupSelf, self, 'a restored cache puts `self` back before the first paint');

  // A cache written before has no `self`: it must not BLANK a value the app already learned.
  const legacy = new Map(store);
  const parsed = JSON.parse(legacy.get('sessionSnapshot.v1'));
  delete parsed.self;
  legacy.set('sessionSnapshot.v1', JSON.stringify(parsed));
  const state2 = { sessions: [], standupSelf: self };
  const cache2 = createMobilePrivateCache({ state: state2, getCapturedStorage: () => ({ lease, storage: { getItem: (k) => (legacy.has(k) ? legacy.get(k) : null), setItem: (k, v) => { legacy.set(k, String(v)); }, removeItem: (k) => { legacy.delete(k); } } }), isCurrent: (candidate) => candidate === lease });
  assert.equal(cache2.restoreSessionSnapshot(), true);
  assert.deepEqual(state2.standupSelf, self, 'an older cache without `self` leaves the known name alone');
});
