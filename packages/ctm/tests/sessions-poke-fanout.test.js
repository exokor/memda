'use strict';

// The phone stops being sent a catalog it throws away. It declares the `sessions-poke` capability at upgrade;
// the server then answers a real catalog flush with the constant frame `{"type":"sessions-changed"}`
// and the phone's existing `scheduleRefresh(350)` standup re-pull does the rest (Replicache's
// contentless poke).
//
//   Through the REAL fan-out (`server/parts/46-heartbeat-token.js` `_finishBroadcast` and
//          `_broadcastRestoreSessionList`, driven with the REAL lib/broadcast-serialize.js
//          serializer): a serialized flush hands the plain browser socket `sessions`, the poke socket
//          exactly one `sessions-changed` and ZERO `sessions`, and a viewer peer link neither; an
//          elided (no-change) flush pokes nobody; the restore broadcast pokes once and still sends
//          the catalog only to the non-poke sockets.
//   Every `type: 'sessions'` frame site under server/ filters its recipients with
//          `wantsSessionList`; the ONE exception is the solicited reply
//          (server/parts/42-active-session.js `handleList`), named explicitly below.
//   meta   the load shape: 200 serialized flushes in a burst with 5 poke sockets → exactly 200 pokes
//          each and 0 catalog frames; 200 elided flushes → 0 pokes. One poke per flush, never per
//          row, never on elision.
//
// The sockets are plain objects (no server boot): `ctmCaps` is exactly the Set
// `server/parts/27-state-sync.js` stamps from `capsOf(req)` at the upgrade.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../server/state');
const { waitFor: waitForCondition } = require('../../../tools/wait-for');
const part46 = require('../server/parts/46-heartbeat-token');
const wsOutbound = require('../server/parts/01-ws-outbound');
const pactiveSession = require('../server/parts/42-active-session');
const { createBroadcastPayloadSerializer } = require('../lib/broadcast-serialize');
const { buildListPayloads, encodeResult } = require('../lib/session-list-delta');
const { createPeerCatalogStream } = require('../lib/peer-catalog-stream');
const { ADMISSION_RESULTS } = require('../lib/ws-send-admission');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const POKE_CAP = 'sessions-poke';
const POKE_FRAME = '{"type":"sessions-changed"}';
// Worst case the brief's meta-test names, kept as one constant so the numbers cannot drift apart.
const BURST = 200;
const POKE_SOCKETS = 5;

// ── the real fan-out, on real state ──────────────────────────────────────────────────────────────
// `S` is the live singleton both functions read; every key this file touches is snapshotted and put
// back in `restore()` so no other test in this process sees a patched server.
const PATCHED_KEYS = [
  'wss', '_broadcastPayload', '_restoreInProgress', '_BROADCAST_ELIDE_NOOP', '_lightPayloadMemo',
  'remoteMachineCatalog', '_broadcastReasonStats', 'RESTORE_SESSION_LIST_BROADCAST_MS',
  'RESTORE_BROADCAST_PREWARM_MS', 'buildSlicedPayloads', '_perfWrap', '_perfTracker', '_restoreSessionListTimer',
  '_restoreSessionListBuildInFlight', '_restoreSessionListCoalesced', '_restoreSessionListProgress',
  '_restoreBroadcastPrewarmAt', '_lightweightSessionPayloadMemoized',
  // Peer stream state: this file drives the REAL fan-out, so the peer classifier and its own
  // serializer must be snapshotted/restored like every other live key it patches.
  '_peerCatalogStream', '_peerCatalogPayload',
];
const PATCHED_MODULE_FNS = [
  [wsOutbound, '_wsSend'],
  [pactiveSession, '_listableSessions'],
  [pactiveSession, '_prewarmBroadcastPayloadCaches'],
];

function snapshot(object, keys) {
  return keys.map((key) => ({ object, key, had: Object.prototype.hasOwnProperty.call(object, key), value: object[key] }));
}

function frameType(raw) {
  if (typeof raw !== 'string') return '';
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? String(parsed.type || '') : '';
  } catch { return ''; /* expected: any non-JSON payload has no frame type */ }
}

function harness() {
  const restoreState = snapshot(S, PATCHED_KEYS);
  const restoreModules = PATCHED_MODULE_FNS.map(([object, key]) => snapshot(object, [key])[0]);
  const frames = [];
  const record = (client, raw) => { frames.push({ client, raw, type: frameType(raw) }); };

  const serializer = createBroadcastPayloadSerializer({
    offthreadRead: async ({ payload, onSuccess }) => onSuccess({
      __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
    }),
    createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
    runSyncProbed: (_name, fn) => fn(),
    wsSend: (client, payload) => { record(client, payload); return ADMISSION_RESULTS.SENT; },
    onSendError: () => {},
  });

  // The poke goes through the server's own send primitive (`wsOutbound._wsSend`), so the spy replaces
  // exactly that call and nothing else: whatever the pokes are, they are the pokes the server sends.
  wsOutbound._wsSend = (client, payload) => { record(client, payload); return ADMISSION_RESULTS.SENT; };
  pactiveSession._listableSessions = () => [{ id: 'a' }];
  pactiveSession._prewarmBroadcastPayloadCaches = () => {};

  S.wss = { clients: new Set() };
  S._restoreInProgress = false;
  S._BROADCAST_ELIDE_NOOP = true;
  S._lightPayloadMemo = { isMemoBypass: () => false };
  // The machine hub's merge seam with zero registered machines: the same rows, an empty signature.
  S.remoteMachineCatalog = { mergeSessionRows: (rows) => rows, lastMergeSignature: () => '', hasEnabledMachines: () => false };
  S._broadcastReasonStats = { noteFlush() {}, noteCall() {}, RERUN_REASON: 'rerun' };
  // The phone's notification is NOT a catalog frame — it is `notifyChanged`, the companion of
  // `broadcast` in lib/broadcast-serialize.js (same signature decision, no serialization, no send, no
  // `listSeq`/row-hash-base movement). This wrapper FORWARDS the real method and only records the
  // calls: this file never re-states the elision rule, so what it pins is the fan-out's poke
  // discipline against the shipped decision.
  const notifications = [];
  S._broadcastPayload = {
    broadcast: (...args) => serializer.broadcast(...args),
    retryRetained: (...args) => serializer.retryRetained(...args),
    notifyChanged: (options) => {
      notifications.push(options);
      return serializer.notifyChanged(options);
    },
  };
  // The restore path's own wiring, reduced to what a real flush needs to reach its send loop.
  S.RESTORE_SESSION_LIST_BROADCAST_MS = 0;
  S.RESTORE_BROADCAST_PREWARM_MS = 0;
  S._perfWrap = (_name, fn) => fn;
  S._perfTracker = { runSyncProbed: (_name, fn) => fn() };
  // The restore path's payload builder is stubbed at the one seam `_broadcastRestoreSessionList`
  // reads (S.buildSlicedPayloads): this file pins the poke fan-out, not the row projection.
  S.buildSlicedPayloads = () => Promise.resolve([{ id: 'a', title: 'A' }]);

  const poke = { readyState: 1, ctmCaps: new Set([POKE_CAP]) };
  const plain = { readyState: 1 };
  const viewer = { readyState: 1, peerLink: 'viewer' };

  return {
    frames, poke, plain, viewer, notifications, serializer,
    // The browser stream's own sequence — a phone-only notification must never consume one.
    seq: () => serializer.getListSeq(),
    setClients: (clients) => { S.wss.clients = new Set(clients); },
    // `_finishBroadcast(arr, built, fresh, reason)` — the arr/built pair a real flush hands it.
    flush: (arr, built, fresh = false) => part46._finishBroadcast(arr, built, fresh, 'test-flush'),
    restore: (progress) => part46._broadcastRestoreSessionList(progress || {}),
    tally: (client, type) => frames.filter((frame) => frame.client === client && (!type || frame.type === type)),
    all: (type) => frames.filter((frame) => !type || frame.type === type),
    // The restore broadcast is armed by a REAL timer (`setTimeout(..., RESTORE_SESSION_LIST_BROADCAST_MS)`
    // — 0 as set above, i.e. the 1 ms Node clamp — at 46-heartbeat-token.js:333) and only then reaches
    // its send loop through a promise chain. A round-bounded setImmediate pump burns all 200 turns
    // inside the same millisecond, so it races that timer instead of waiting on it: on a reloaded box
    // the pump loses. The shared clock-driven waitFor yields to the timer phase, so the predicate is
    // re-read after the armed timer has had its turn; its budget is the file's hang guard, never a verdict.
    waitFor: (predicate) => waitForCondition(predicate, { label: 'the restore broadcast to reach its send loop' }),
    restoreState: () => {
      for (const entry of [...restoreState, ...restoreModules]) {
        if (entry.had) entry.object[entry.key] = entry.value;
        else delete entry.object[entry.key];
      }
    },
  };
}

const memoRow = (key) => [{ id: 'a', _lightPayloadMemo: { key } }];
const builtRow = () => [{ id: 'a', title: 'A' }];

test('a serialized flush pokes the poke socket once, keeps the catalog on the plain socket, and skips the viewer', async () => {
  const h = harness();
  try {
    h.setClients([h.poke, h.plain, h.viewer]);
    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'delivered');

    assert.equal(h.tally(h.plain, 'sessions').length, 1, 'a plain browser socket still gets the catalog');
    assert.equal(h.tally(h.poke, 'sessions').length, 0, 'the poke socket is never sent the catalog');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'exactly one poke');
    assert.equal(h.tally(h.poke, 'sessions-changed')[0].raw, POKE_FRAME, 'the poke is the constant frame');
    assert.equal(h.tally(h.viewer).length, 0, 'a viewer peer link gets neither the catalog nor a poke');
  } finally { h.restoreState(); }
});

test('an elided (no-change) flush pokes nobody and sends nothing at all', async () => {
  const h = harness();
  try {
    h.setClients([h.poke, h.plain, h.viewer]);
    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'delivered');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'the delivered flush did poke once');
    const seen = h.frames.length;

    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'elided', 'the same inventory elides');
    assert.deepEqual(h.frames.slice(seen), [], 'a no-change flush carries no catalog and no poke');
  } finally { h.restoreState(); }
});

test('the restore broadcast pokes once and still filters the catalog through wantsSessionList', async () => {
  const h = harness();
  try {
    h.setClients([h.poke, h.plain, h.viewer]);
    S._restoreInProgress = true;
    h.restore({ done: 1, total: 2 });
    await h.waitFor(() => h.tally(h.plain, 'sessions').length > 0);

    assert.equal(h.tally(h.poke, 'sessions').length, 0, 'the restore catalog skips the poke socket');
    assert.equal(h.tally(h.viewer).length, 0, 'and the viewer link');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'the restore broadcast pokes exactly once');
    assert.equal(h.tally(h.poke, 'sessions-changed')[0].raw, POKE_FRAME);
  } finally { h.restoreState(); }
});

test('meta: 200 serialized flushes give 5 poke sockets exactly 200 pokes each and zero catalogs', async () => {
  const h = harness();
  try {
    const pokes = Array.from({ length: POKE_SOCKETS }, () => ({ readyState: 1, ctmCaps: new Set([POKE_CAP]) }));
    h.setClients([...pokes, h.plain]);
    for (let i = 0; i < BURST; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const result = await h.flush(memoRow(`burst-${i}`), builtRow());
      assert.equal(result.disposition, 'delivered', `flush ${i} serialized`);
    }
    for (const socket of pokes) {
      assert.equal(h.tally(socket, 'sessions-changed').length, BURST, 'one poke per flush, not per row');
      assert.equal(h.tally(socket, 'sessions').length, 0, 'never the catalog');
    }
    assert.equal(h.tally(h.plain, 'sessions').length, BURST, 'the plain socket still gets every catalog frame');

    // 200 elided flushes: the inventory has not moved, so nobody is poked.
    const seen = h.frames.length;
    for (let i = 0; i < BURST; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await h.flush(memoRow(`burst-${BURST - 1}`), builtRow())).disposition, 'elided');
    }
    assert.equal(h.frames.length, seen, 'an elided burst is completely silent');
  } finally { h.restoreState(); }
});

// ── The PHONE-ONLY flush ────────────────────────────────────────────────────────────────────────
// A hub with a `sessions-poke` phone and no browser still has to settle a flush (so the poke rides the
// same no-change elision every browser flush uses) without paying for — or materializing — the merged
// fleet catalog, and without touching the browser stream's own sequence/base: the notification is
// `notifyChanged`, never an empty `sessions` envelope. `mergeSessionRows` is poisoned in these cases:
// reaching it at all is the failure.
function poisonCatalogMerge(h, { lastMergeSignature = () => '', onMerge } = {}) {
  S.remoteMachineCatalog = {
    mergeSessionRows: (rows) => {
      if (onMerge) onMerge();
      throw new Error('mergeSessionRows must not run for a phone-only flush');
    },
    lastMergeSignature,
    hasEnabledMachines: () => false,
  };
  return h;
}

test('a phone-only flush pokes once and never builds or sends the merged catalog', async () => {
  const h = harness();
  try {
    h.setClients([h.poke]);
    let mergeCalls = 0;
    poisonCatalogMerge(h, { onMerge: () => { mergeCalls += 1; } });

    const result = await h.flush(memoRow('k1'), builtRow());
    // The notification IS the delivery — but it is not a catalog frame, and it is not the browser
    // stream's settlement either (asserted below on the stream's own sequence).
    assert.equal(result.disposition, 'delivered', 'the change is delivered to the phone as a notification');
    assert.equal(mergeCalls, 0, 'the merged/annotated rows are never built for a phone-only flush');
    assert.equal(h.all('sessions').length, 0, 'no catalog frame is sent to anyone — not even an empty one');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'and the phone is poked exactly once');
    assert.equal(h.tally(h.poke, 'sessions-changed')[0].raw, POKE_FRAME);
    assert.equal(h.notifications.length, 1, 'exactly one notification decision, through the shared seam');
  } finally { h.restoreState(); }
});

test('a phone-only notification never advances the browser stream — a later browser still gets the FULL list', async () => {
  const h = harness();
  try {
    h.setClients([h.poke]);
    // The poison is scoped to the PHONE-ONLY flush below (reaching the merge there is the failure), so
    // the harness's own zero-machine seam is kept and handed back before any browser can reach it.
    const originalCatalog = S.remoteMachineCatalog;
    let phoneOnlyMerges = 0;
    poisonCatalogMerge(h, { onMerge: () => { phoneOnlyMerges += 1; } });
    const seqBefore = h.seq();
    await h.flush(memoRow('k1'), builtRow());
    assert.equal(phoneOnlyMerges, 0, 'a phone-only flush never reaches the remote merge');
    assert.equal(h.seq(), seqBefore, 'a notification consumes no browser sequence number');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'and it did notify');

    // A browser joins afterwards: it holds no cursor, and the notification left none behind, so the
    // frame it is handed is the REAL row set with the stream's first sequence number.
    let browserMerges = 0;
    S.remoteMachineCatalog = {
      ...originalCatalog,
      mergeSessionRows: (rows) => { browserMerges += 1; return originalCatalog.mergeSessionRows(rows); },
    };
    h.setClients([h.poke, h.plain]);
    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'delivered');
    assert.equal(browserMerges, 1, 'the browser flush is the one that merges — exactly once');
    const frame = JSON.parse(h.tally(h.plain, 'sessions')[0].raw);
    assert.equal(frame.listSeq, seqBefore + 1, 'the browser frame is the first frame this stream assigned');
    // The browser projection is the merged row set WITH the `program` field the annotator adds (null
    // with no program store) — the whole row, exactly, never the notification's empty row set.
    assert.deepEqual(frame.sessions, [{ id: 'a', title: 'A', program: null }],
      'and it carries the real rows, never the notification');

    // ... and when that browser goes away again, an unchanged inventory is silent (the notification
    // baseline was primed by the delivered frame, so no phone is woken for a change it already heard).
    h.setClients([h.poke]);
    const seen = h.frames.length;
    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'elided');
    assert.deepEqual(h.frames.slice(seen), [], 'a no-change phone-only flush is completely silent');
  } finally { h.restoreState(); }
});

test('a remote-only change still pokes the phone (the merge signature rides the notification)', async () => {
  const h = harness();
  try {
    h.setClients([h.poke]);
    let remoteSignature = 'm0';
    poisonCatalogMerge(h, { lastMergeSignature: () => remoteSignature });

    await h.flush(memoRow('k1'), builtRow());
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'the first flush pokes');

    remoteSignature = 'm1'; // a box's row moved; this host's own rows did not
    await h.flush(memoRow('k1'), builtRow());
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 2, 'a remote-only change still pokes the phone');

    await h.flush(memoRow('k1'), builtRow()); // the same remote state again
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 2, 'and an unchanged remote state does not');
  } finally { h.restoreState(); }
});

test('a phone-only repeat of an unchanged inventory is silent from the first flush', async () => {
  const h = harness();
  try {
    h.setClients([h.poke]);
    poisonCatalogMerge(h);
    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'delivered');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'the change was notified once');

    const seen = h.frames.length;
    assert.equal((await h.flush(memoRow('k1'), builtRow())).disposition, 'elided', 'the same inventory elides');
    assert.deepEqual(h.frames.slice(seen), [], 'a no-change phone-only flush carries neither catalog nor poke');
  } finally { h.restoreState(); }
});

test('a peer beside the phone gets only owner-local rows, and an unrelated viewer gets neither', async () => {
  const h = harness();
  try {
    const peerFrames = [];
    const peerSerializer = createBroadcastPayloadSerializer({
      offthreadRead: async ({ payload, onSuccess }) => onSuccess({
        __resultBuffer: encodeResult(buildListPayloads(payload.envelope, payload.base)),
      }),
      createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
      runSyncProbed: (_name, run) => run(),
      wsSend: (_client, payload) => { peerFrames.push(payload); return ADMISSION_RESULTS.SENT; },
      coalesceKey: 'peer-catalog-broadcast',
    });
    S._peerCatalogStream = createPeerCatalogStream({
      getInstanceIdentity: () => ({ instanceId: 'hub-1' }),
      isSameOwnerLineage: (candidate, current) => candidate === current,
      getOwnershipProjection: () => ({ ownerInstanceId: 'hub-1' }),
      randomToken: () => 'epoch-abc123',
    });
    S._peerCatalogPayload = { broadcast: (...args) => peerSerializer.broadcast(...args) };
    const peerClient = { readyState: 1, peerLink: 'control' };
    h.setClients([h.poke, peerClient, h.viewer]);

    await h.flush(memoRow('k1'), builtRow());
    await Promise.resolve();

    assert.equal(h.all('sessions').length, 0, 'no browser recipient, so no catalog frame is sent');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'the phone is poked once');
    assert.equal(h.notifications.length, 1, 'the phone-only notification is the shared seam, not a catalog frame');
    assert.equal(h.tally(h.viewer).length, 0, 'an unrelated viewer link receives neither frame');
    const peerFrame = JSON.parse(peerFrames[0]);
    assert.deepEqual(peerFrame.sessions.map((row) => row.id), ['a'], 'the peer export is the owner-local row set');
    assert.equal(peerFrame.catalogOwnerInstanceId, 'hub-1', 'and it is stamped, never an untagged downgrade');
  } finally { h.restoreState(); }
});

test('a restore pass with no browser recipient still pokes the phone exactly once', async () => {
  const h = harness();
  try {
    h.setClients([h.poke, h.viewer]);
    S._restoreInProgress = true;
    h.restore({ done: 1, total: 2 });
    await h.waitFor(() => h.tally(h.poke, 'sessions-changed').length > 0);

    assert.equal(h.tally(h.poke, 'sessions').length, 0, 'the restore catalog never reaches the phone');
    assert.equal(h.tally(h.viewer).length, 0, 'nor the viewer link');
    assert.equal(h.tally(h.poke, 'sessions-changed').length, 1, 'exactly one poke, after the loop');
  } finally { h.restoreState(); }
});

// ── The broadcast-site guard ──────────────────────────────────────────────────────────────
// The solicited reply is the ONE `type: 'sessions'` site allowed to skip the peer-link filter: the
// client asked for it with `{type:'list'}` (server/parts/42-active-session.js handleList) and the
// phone never sends `list`, so it is not push traffic at all. Named here rather than pattern-matched.
const ALLOWED_UNFILTERED_SITES = ['server/parts/42-active-session.js#handleList'];
// The predicates a fan-out site (or the partition helper it delegates to) must name, and the one
// helper the merged fan-out centralizes the browser/peer/phone split in.
const PUSH_FILTER_PREDICATES = ['wantsSessionList'];
const FILTER_HELPERS = ['_partitionSessionClients'];
// The peer stream's envelope is handed its recipients by the caller (`_partitionSessionClients`)
// instead of selecting them, so there is no predicate for it to consult — named here rather than
// pattern-matched, and the peer bucket's own predicate is asserted through the helper above.
const PARAMETERIZED_PUSH_SITES = ['server/parts/46-heartbeat-token.js#_broadcastPeerCatalog'];

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (full.endsWith('.js')) out.push(full);
  }
  return out;
}

// The last `function name(` declared before the site is its enclosing function: this file's two
// broadcast sites are `_finishBroadcast` and (inside its timer callback) `_broadcastRestoreSessionList`,
// and the allowed one is `handleList`.
function enclosingFunctionName(text, index) {
  const re = /(?:^|\n)[ \t]*(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/g;
  const before = text.slice(0, index);
  let name = '(top level)';
  let match;
  while ((match = re.exec(before)) !== null) name = match[1];
  return name;
}

test("every `type: 'sessions'` frame site under server/ filters with wantsSessionList", () => {
  const sites = [];
  for (const file of walkJsFiles(path.join(ROOT, 'server')).sort()) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /type:\s*'sessions'/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const fn = enclosingFunctionName(text, match.index);
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const line = text.slice(0, match.index).split('\n').length;
      const site = `${rel}#${fn}`;
      let filtered = false;
      if (PARAMETERIZED_PUSH_SITES.includes(site)) {
        filtered = true;
      } else {
        try {
          // A site is filtered when its OWN source names the predicate, or when it hands the split to
          // the ONE partition helper both fan-out sites call (the merge of the multi-hub peer work and
          // the phone poke: `_partitionSessionClients`). The helper's own source is asserted below, so
          // delegating cannot hide an unfiltered fan-out.
          const own = extractFunctionSource(text, fn, { sourcePath: file }).text;
          filtered = PUSH_FILTER_PREDICATES.some((predicate) => own.includes(predicate))
            || FILTER_HELPERS.some((helper) => own.includes(`${helper}(`));
        } catch { filtered = false; /* expected: an unextractable site is reported, never assumed filtered */ }
      }
      sites.push({ site, line, filtered });
    }
  }

  assert.deepEqual(sites.map((site) => site.site).sort(),
    [...ALLOWED_UNFILTERED_SITES, ...PARAMETERIZED_PUSH_SITES].sort().concat([
      'server/parts/46-heartbeat-token.js#_finishBroadcast',
      'server/parts/46-heartbeat-token.js#_broadcastRestoreSessionList',
    ]).sort(),
    'the inventory of `type: \'sessions\'` sites (server/parts/46-heartbeat-token.js:171 +:227, server/parts/42-active-session.js:486)');

  // The delegation above is only meaningful while the helper really is the filter, and while the poke
  // side asks the phone predicate rather than guessing from an empty browser bucket.
  const heartbeatPath = path.join(ROOT, 'server/parts/46-heartbeat-token.js');
  const heartbeatText = fs.readFileSync(heartbeatPath, 'utf8');
  const heartbeatFn = (name) => extractFunctionSource(heartbeatText, name, { sourcePath: heartbeatPath }).text;
  assert.ok(heartbeatFn('_partitionSessionClients').includes('wantsSessionList'),
    'the partition helper must be the one place a catalog recipient is classified');
  assert.ok(heartbeatFn('_pokeSessionsChanged').includes('wantsSessionPoke'),
    'the poke must be addressed by the declared capability, never to every socket');
  assert.ok(heartbeatFn('_finishBroadcast').includes('wantsSessionPoke'),
    'the phone-only flush must be detected by the declared capability');
  // ... and the phone-only delivery is the serializer's OWN notification seam (no local wrapper, no
  // second signature rule in this repo's fan-out): `notifyChanged` is called where the flush decides.
  assert.match(heartbeatFn('_finishBroadcast'), /S\._broadcastPayload\.notifyChanged\(options\)/,
    'a phone-only flush notifies through lib/broadcast-serialize.js itself');

  const unfiltered = sites.filter((site) => !site.filtered).map((site) => site.site).sort();
  assert.deepEqual(unfiltered, [...ALLOWED_UNFILTERED_SITES].sort(),
    'an unfiltered `sessions` push site would send a catalog to a socket that opted out');
});

// ── `complete` on the box's peer frames ─────────────────────────────────────────────────────────
// The solicited reply (`server/parts/42-active-session.js` `handleList`) and the broadcast peer frame
// (`server/parts/46-heartbeat-token.js` `_broadcastPeerCatalog`) classify their rows through the SAME
// `ownerLocalRows` split: a row withheld for LACK OF PROOF (`unproven`) makes a frame incomplete; a
// provably FOREIGN row does not — its absence proves nothing about this box's sessions.
const sessionPayloadModule = require('../server/parts/44-session-payload');
const createHost = require('../server/parts/56-create-host');
const broadcastSerializeModule = require('../lib/broadcast-serialize');

// One drive of the REAL `handleList` over a synthetic session map. The reply's payload is observed at
// the serializer seam (`lib/broadcast-serialize.js` `serializeSessionListEnvelope`, which this wrapper
// calls through unchanged), so `complete` is read off the exact object `handleList` built.
function solicitedPeerReply(rows, identity) {
  const restore = snapshot(S, ['sessions', 'wss', '_restoreInProgress', '_restoreCompletedAt',
    '_BROADCAST_PAYLOAD_CACHE', '_broadcastPayload', '_peerCatalogStream', '_peerCatalogPayload',
    'remoteMachineCatalog']);
  const restoreFns = [
    snapshot(sessionPayloadModule, ['_sessionPayload'])[0],
    snapshot(createHost, ['_kickPendingAutoResumeDeferred'])[0],
    snapshot(wsOutbound, ['_wsSend'])[0],
    snapshot(broadcastSerializeModule, ['serializeSessionListEnvelope'])[0],
  ];
  const captured = { payload: null, raw: null };
  try {
    S.sessions = new Map(rows.map((row) => [row.id, row]));
    S.wss = { clients: new Set() };
    S._restoreInProgress = false;
    S._restoreCompletedAt = 0;
    S._BROADCAST_PAYLOAD_CACHE = false; // the prewarm pass is a no-op
    S._broadcastPayload = { getListSeq: () => 12 };
    S._peerCatalogPayload = { getListSeq: () => 7 };
    S.remoteMachineCatalog = { mergeSessionRows: (r) => r, hasEnabledMachines: () => false };
    S._peerCatalogStream = createPeerCatalogStream({
      getInstanceIdentity: () => identity,
      isSameOwnerLineage: (candidate, current) => candidate === current,
      getOwnershipProjection: () => null,
      randomToken: () => 'epoch-abc123',
    });
    // The synthetic rows ARE their own payload rows: `handleList` filters them through the peer stream.
    sessionPayloadModule._sessionPayload = (session) => session;
    createHost._kickPendingAutoResumeDeferred = () => {};
    wsOutbound._wsSend = (_client, raw) => { captured.raw = String(raw); return 'sent'; };
    const realSerialize = broadcastSerializeModule.serializeSessionListEnvelope;
    broadcastSerializeModule.serializeSessionListEnvelope = (payload) => {
      captured.payload = payload;
      return realSerialize(payload);
    };
    pactiveSession.handleList({ readyState: 1, peerLink: 'control' });
    return captured;
  } finally {
    for (const entry of [...restore, ...restoreFns]) {
      if (entry.had) entry.object[entry.key] = entry.value;
      else delete entry.object[entry.key];
    }
  }
}

test('a solicited peer reply is complete unless a row could not be proven owner-local', () => {
  const own = { id: 'own-1', currentOwnerInstanceId: 'hub-1' };
  const foreign = { id: 'mirror-1', currentOwnerInstanceId: 'box-2' };
  const mystery = { id: 'mystery-1' };

  const proven = solicitedPeerReply([own, foreign], { instanceId: 'hub-1' });
  assert.equal(proven.payload.complete, true, 'a PROVABLY foreign row is not a proof gap');
  assert.deepEqual(proven.payload.sessions.map((row) => row.id), ['own-1'], 'only the owner-local row is exported');

  const gap = solicitedPeerReply([own, mystery], { instanceId: 'hub-1' });
  assert.equal(gap.payload.complete, false, 'one unproven row makes the reply incomplete');
  assert.deepEqual(gap.payload.sessions.map((row) => row.id), ['own-1'], 'the unproven row is withheld');
  assert.ok(!gap.raw.includes('mystery-1'), 'a withheld id never reaches the wire');

  const unknown = solicitedPeerReply([own, foreign], null);
  assert.equal(unknown.payload.complete, false, 'an unknown identity proves nothing, so nothing is complete');
  assert.deepEqual(unknown.payload.sessions, [], 'and it exports no rows at all');
});

test('the broadcast peer payload carries complete for the same rows, and no withheld id rides it', async () => {
  const h = harness();
  try {
    const seen = [];
    S._peerCatalogStream = createPeerCatalogStream({
      getInstanceIdentity: () => ({ instanceId: 'hub-1' }),
      isSameOwnerLineage: (candidate, current) => candidate === current,
      getOwnershipProjection: () => null,
      randomToken: () => 'epoch-abc123',
    });
    S._peerCatalogPayload = {
      broadcast: (envelope, clients, options) => {
        seen.push({ envelope, options });
        return Promise.resolve({ disposition: 'delivered' });
      },
      getListSeq: () => 7,
    };
    h.setClients([{ readyState: 1, peerLink: 'control' }]);

    const own = { id: 'own-1', currentOwnerInstanceId: 'hub-1', _lightPayloadMemo: { key: 'own-1:k' } };
    h.flush([own], [own, { id: 'mirror-1', currentOwnerInstanceId: 'box-2' }]);
    await Promise.resolve();
    h.flush([own], [own, { id: 'mystery-1' }]);
    await Promise.resolve();

    assert.equal(seen.length, 2, 'the peer stream was fed both flushes');
    assert.equal(seen[0].envelope.complete, true, 'a provably foreign row is not a proof gap');
    assert.equal(seen[1].envelope.complete, false, 'an unproven row makes the frame incomplete');
    assert.match(seen[0].options.extraSignature, /\|c1$/, 'completeness is in the peer elision signature');
    assert.match(seen[1].options.extraSignature, /\|c0$/);
    for (const { envelope } of seen) {
      assert.deepEqual(envelope.sessions.map((row) => row.id), ['own-1'], 'only the owner-local row is exported');
      assert.ok(!JSON.stringify(envelope).includes('mirror-1'));
      assert.ok(!JSON.stringify(envelope).includes('mystery-1'), 'no withheld id in the frame');
    }
  } finally { h.restoreState(); }
});
