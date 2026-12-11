'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');

const { waitFor } = require('../../../tools/wait-for');
const {
  createRestoredScrollbackHydrationRuntime,
} = require('../lib/restored-scrollback-hydration-runtime');
const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice');
const { detectAgentType } = require('../lib/agent-capabilities');

function runtime(overrides = {}) {
  const worker = overrides.worker || new EventEmitter();
  worker.posted = [];
  worker.postMessage = (message) => {
    worker.posted.push(message);
    worker.emit('posted', message);
  };
  const diagnostics = [];
  const sessions = new Map([['s1', { _snapshotScrollbackRows: 100 }]]);
  return {
    worker,
    diagnostics,
    sessions,
    value: createRestoredScrollbackHydrationRuntime({
      worker,
      getSession: (id) => sessions.get(id),
      flushArchive: async () => {},
      readArchive: async (_op, args) => args.count === 1
        ? { archiveBounds: { firstRow: 1, lastRow: 7 } }
        : { rows: [{ r: 7, a: 'alpha' }] },
      decideAlignment: ({ recordedSeamRow, archiveLastRow }) => ({
        aligned: recordedSeamRow === archiveLastRow,
        reason: recordedSeamRow === archiveLastRow ? 'seam-row-match' : 'seam-moved',
        mode: recordedSeamRow === archiveLastRow ? 'exact' : null,
      }),
      scrollDataRows: () => ['alpha'],
      computeSeamDrift: (archiveLastRow, recordedSeamRow) => ({
        recordedSeamRow,
        drift: archiveLastRow - recordedSeamRow,
      }),
      recordDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
      snapshotOutputMarker: () => 'marker-1',
      cacheSerializedSnapshot: () => ({ stale: false }),
      normalizeSnapshotScrollbackRows: (rows) => rows,
      maxBytes: 1024,
      feedSliceChars: 1024,
      feedYieldMs: 0,
      alignedEnabled: true,
      ...overrides,
    }),
  };
}

async function waitForPost(worker, type, timeoutMs = 5000) {
  await waitFor(
    () => worker.posted.some((message) => message.type === type),
    { timeoutMs, intervalMs: 10, label: `worker post: ${type}` },
  );
  return worker.posted.find((message) => message.type === type);
}

test('probeAlignment flushes first and validates the recorded seam against archive rows', async () => {
  const calls = [];
  const ctx = runtime({
    flushArchive: async (id) => calls.push(['flush', id]),
    readArchive: async (_op, args) => {
      calls.push(['read', args.fromRow, args.count]);
      return args.count === 1
        ? { archiveBounds: { firstRow: 1, lastRow: 7 } }
        : { rows: [{ r: 7, a: 'alpha' }] };
    },
  });
  const result = await ctx.value.probeAlignment('s1', 'alpha', 7);
  assert.equal(result.aligned, true);
  assert.deepEqual(calls, [['flush', 's1'], ['read', 0, 1], ['read', 7, 20]]);
});

test('boundInput preserves aligned data and records an honest lossy fallback', () => {
  const ctx = runtime({ maxBytes: 12 });
  assert.equal(ctx.value.boundInput('s1', '0123456789abcdef', true), '0123456789abcdef');
  const bounded = ctx.value.boundInput('s1', 'old row\r\nnew row', false);
  assert.equal(bounded, 'new row');
  assert.equal(ctx.diagnostics.at(-1).event, 'hydration-overflow-unarchived');
  assert.ok(ctx.diagnostics.at(-1).details.droppedBytes > 0);
});

test('prepareSeed completes the archive probe before returning the replay metadata needed before PTY spawn', async () => {
  let releaseArchive;
  const archivePending = new Promise((resolve) => { releaseArchive = resolve; });
  const ctx = runtime({
    readArchive: async (operation, args) => {
      if (operation === 'readScrollbackArchive' && args.count === 1) await archivePending;
      return args.count === 1
        ? { archiveBounds: { firstRow: 1, lastRow: 7 } }
        : { rows: [{ r: 7, a: 'alpha' }] };
    },
  });

  let settled = false;
  const prepared = ctx.value.prepareSeed('s1', 'alpha', { recordedSeamRow: 7 })
    .then((value) => { settled = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the seed must not be available until its archive probe completes');

  releaseArchive();
  assert.deepEqual(await prepared, {
    data: 'alpha', seedAligned: true, forwardDriftSeamRow: null,
  });
  const diagnostic = ctx.diagnostics.find((row) => row.event === 'restore-hydration-alignment');
  assert.equal(diagnostic.details.reason, 'seam-row-match');
});

test('hydrateInBackground feeds the validated replay and reports alignment', async () => {
  const ctx = runtime();
  const done = new Promise((resolve) => {
    ctx.value.hydrateInBackground('s1', 'alpha', { recordedSeamRow: 7, onDone: resolve });
  });
  // The runtime yields between feed slices on a real timer, so wait on the posted request
  // itself (clock-free: the file's hang guard bounds the wait, not a turn count
  // that only happens to outlast a 1 ms timer on a busy host).
  const serialize = await waitFor(
    () => ctx.worker.posted.find((message) => message.type === 'serialize'),
    { label: 'hydration must post a serialize request' },
  );
  const feed = ctx.worker.posted.find((message) => message.type === 'feed');
  assert.equal(feed.seedAligned, true);
  assert.equal(feed.data, 'alpha');
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
  const diagnostic = ctx.diagnostics.find((row) => row.event === 'restore-hydration-alignment');
  assert.equal(diagnostic.details.recordedSeamRow, 7);
  assert.equal(diagnostic.details.drift, 0);
});

// ── The feed
// boundary strips a dead process's terminal modes from the restore seed, so a NEW process alone
// decides the buffer/mouse, and makes the conversion visible as one diagnostic.
test('feed() makes the seed content-only and records one restore-seed-modes diagnostic', async () => {
  const ctx = runtime();
  // A fullscreen snapshot's leading alt enter + a mouse enable + a trailing alt leave.
  const seed = '\x1b[?1049h\x1b[?1000h\x1b[Hhi\r\n\x1b[?1049l';
  const done = new Promise((resolve) => {
    ctx.value.feed('s1', seed, { seedRows: 45, onDone: resolve });
  });
  const serialize = await waitForPost(ctx.worker, 'serialize');
  const feeds = ctx.worker.posted.filter((message) => message.type === 'feed');
  assert.ok(feeds.length >= 1, 'the seed must be posted as at least one feed message');
  for (const feed of feeds) {
    assert.doesNotMatch(feed.data, /\x1b\[\?1049h/, 'no posted feed may re-enter the alternate screen');
  }
  assert.equal(feeds.map((feed) => feed.data).join(''),
    '\x1b[45;1H' + '\n'.repeat(45) + '\x1b[H\x1b[Hhi\r\n',
    'the alt enter becomes a push-out of `rows` lines, the mouse enable and the alt leave are gone');
  const diagnostics = ctx.diagnostics.filter((row) => row.event === 'restore-seed-modes');
  assert.equal(diagnostics.length, 1, 'exactly one restore-seed-modes diagnostic');
  assert.equal(diagnostics[0].details.altEntersConverted, 1);
  assert.equal(diagnostics[0].details.altLeavesDropped, 1);
  assert.equal(diagnostics[0].details.mouseEnablesDropped, 1);
  assert.equal(diagnostics[0].details.seedRows, 45);
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
});

test('a seed with no alt/mouse DECSETs records no diagnostic and is posted byte-identical', async () => {
  const ctx = runtime();
  const seed = 'plain seed\r\nsecond row\r\n';
  const done = new Promise((resolve) => {
    ctx.value.feed('s1', seed, { seedRows: 45, onDone: resolve });
  });
  const serialize = await waitForPost(ctx.worker, 'serialize');
  const feeds = ctx.worker.posted.filter((message) => message.type === 'feed');
  assert.equal(feeds.map((feed) => feed.data).join(''), seed, 'a mode-free seed must be posted unchanged');
  assert.equal(ctx.diagnostics.filter((row) => row.event === 'restore-seed-modes').length, 0);
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
});

// ── The agent gates the transform. A Claude restore seed loses the dead process's
// alternate-screen picture and the loss is visible in the restore-seed-modes diagnostic; Codex
// keeps today's push-out conversion, byte for byte.
const ALT_SEED = '\x1b[?1049h\x1b[Hdead picture\r\n\x1b[?1049lkept row\r\n';

test('prepareSeed with agentType claude drops the alt picture and reports altPicturesDropped', async () => {
  const ctx = runtime();
  const prepared = await ctx.value.prepareSeed('s1', ALT_SEED, {
    recordedSeamRow: 7, seedRows: 45, agentType: 'claude',
  });
  assert.equal(prepared.data, 'kept row\r\n', 'the dead process\'s alternate-screen picture is gone');
  const diagnostic = ctx.diagnostics.find((row) => row.event === 'restore-seed-modes');
  assert.ok(diagnostic, 'the drop must be recorded');
  assert.equal(diagnostic.details.altPicturesDropped, 1);
  assert.equal(diagnostic.details.altEntersConverted, 0);
  assert.equal(diagnostic.details.altLeavesDropped, 0);
  assert.equal(diagnostic.details.mouseEnablesDropped, 0);
  assert.equal(diagnostic.details.seedRows, 45);
});

test('prepareSeed with agentType codex keeps today\'s push-out conversion', async () => {
  const ctx = runtime();
  const prepared = await ctx.value.prepareSeed('s1', ALT_SEED, {
    recordedSeamRow: 7, seedRows: 45, agentType: 'codex',
  });
  assert.equal(prepared.data,
    '\x1b[45;1H' + '\n'.repeat(45) + '\x1b[H' + '\x1b[Hdead picture\r\n' + 'kept row\r\n');
  const diagnostic = ctx.diagnostics.find((row) => row.event === 'restore-seed-modes');
  assert.equal(diagnostic.details.altPicturesDropped, 0);
  assert.equal(diagnostic.details.altEntersConverted, 1);
});

test('feed honours agentType, so a directly-fed Claude seed loses the picture too', async () => {
  const ctx = runtime();
  const done = new Promise((resolve) => {
    ctx.value.feed('s1', ALT_SEED, { seedRows: 45, agentType: 'claude', onDone: resolve });
  });
  const serialize = await waitForPost(ctx.worker, 'serialize');
  const feeds = ctx.worker.posted.filter((message) => message.type === 'feed');
  assert.equal(feeds.map((feed) => feed.data).join(''), 'kept row\r\n');
  const diagnostics = ctx.diagnostics.filter((row) => row.event === 'restore-seed-modes');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].details.altPicturesDropped, 1);
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
});

// ── Stale fullscreen copies cleanup:
// a seed whose last alt enter is never closed was serialized while the alternate screen
// was active, so for a Claude restore the normal-buffer prefix is residue too and is dropped; the
// removed length shows up in the same diagnostic, which is recorded when only it is non-zero.
// Codex keeps the prefix and today's push-out conversion, byte for byte.
const ALT_ACTIVE_PREFIX = 'normal row\r\nmore normal\r\n';
const ALT_ACTIVE_SEED = ALT_ACTIVE_PREFIX + '\x1b[?2004h\x1b[?1049h\x1b[Hdead picture\r\n';

test('prepareSeed with agentType claude drops the normal prefix and reports its length', async () => {
  const ctx = runtime();
  const prepared = await ctx.value.prepareSeed('s1', ALT_ACTIVE_SEED, {
    recordedSeamRow: 7, seedRows: 45, agentType: 'claude',
  });
  // Only the modes emitted before the picture survive; the picture and the prefix are gone.
  assert.equal(prepared.data, '\x1b[?2004h');
  const diagnostic = ctx.diagnostics.find((row) => row.event === 'restore-seed-modes');
  assert.ok(diagnostic, 'the drop must be recorded');
  assert.equal(diagnostic.details.altPicturesDropped, 1);
  assert.equal(diagnostic.details.normalPrefixBytesDropped, ALT_ACTIVE_PREFIX.length);
  assert.equal(diagnostic.details.seedRows, 45);
});

test('prepareSeed with agentType codex keeps the normal prefix intact', async () => {
  const ctx = runtime();
  const prepared = await ctx.value.prepareSeed('s1', ALT_ACTIVE_SEED, {
    recordedSeamRow: 7, seedRows: 45, agentType: 'codex',
  });
  assert.equal(prepared.data,
    ALT_ACTIVE_PREFIX + '\x1b[?2004h' + '\x1b[45;1H' + '\n'.repeat(45) + '\x1b[H'
    + '\x1b[Hdead picture\r\n');
  assert.ok(prepared.data.startsWith(ALT_ACTIVE_PREFIX), 'the normal prefix stays for codex');
  const diagnostic = ctx.diagnostics.find((row) => row.event === 'restore-seed-modes');
  assert.equal(diagnostic.details.normalPrefixBytesDropped, 0);
  assert.equal(diagnostic.details.altEntersConverted, 1);
  assert.equal(diagnostic.details.altPicturesDropped, 0);
});

test('feed honours the normal-prefix drop for a directly-fed Claude seed', async () => {
  const ctx = runtime();
  const done = new Promise((resolve) => {
    ctx.value.feed('s1', ALT_ACTIVE_SEED, { seedRows: 45, agentType: 'claude', onDone: resolve });
  });
  const serialize = await waitForPost(ctx.worker, 'serialize');
  const feeds = ctx.worker.posted.filter((message) => message.type === 'feed');
  assert.equal(feeds.map((feed) => feed.data).join(''), '\x1b[?2004h');
  const diagnostics = ctx.diagnostics.filter((row) => row.event === 'restore-seed-modes');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].details.normalPrefixBytesDropped, ALT_ACTIVE_PREFIX.length);
  assert.equal(diagnostics[0].details.altPicturesDropped, 1);
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
});

test('hydrateInBackground records the normal-prefix drop exactly once', async () => {
  const ctx = runtime();
  const done = new Promise((resolve) => {
    ctx.value.hydrateInBackground('s1', ALT_ACTIVE_SEED, {
      recordedSeamRow: 7, seedRows: 45, agentType: 'claude', onDone: resolve,
    });
  });
  const serialize = await waitForPost(ctx.worker, 'serialize');
  const feeds = ctx.worker.posted.filter((message) => message.type === 'feed');
  assert.equal(feeds.map((feed) => feed.data).join(''), '\x1b[?2004h');
  const diagnostics = ctx.diagnostics.filter((row) => row.event === 'restore-seed-modes');
  assert.equal(diagnostics.length, 1, 'prepareSeed and feed must not each record the same drop');
  assert.equal(diagnostics[0].details.normalPrefixBytesDropped, ALT_ACTIVE_PREFIX.length);
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
});

// The production path goes through hydrateInBackground (prepareSeed -> feed, both applying the
// transform). It must still record exactly ONE diagnostic and post a cleaned seed -- never two.
test('hydrateInBackground also cleans the seed and records exactly one diagnostic', async () => {
  const ctx = runtime();
  const seed = '\x1b[?1049h\x1b[Hhi\r\n';
  const done = new Promise((resolve) => {
    ctx.value.hydrateInBackground('s1', seed, { recordedSeamRow: 7, seedRows: 45, onDone: resolve });
  });
  const serialize = await waitForPost(ctx.worker, 'serialize');
  const feeds = ctx.worker.posted.filter((message) => message.type === 'feed');
  assert.ok(feeds.length >= 1);
  for (const feed of feeds) assert.doesNotMatch(feed.data, /\x1b\[\?1049h/);
  assert.equal(ctx.diagnostics.filter((row) => row.event === 'restore-seed-modes').length, 1,
    'prepareSeed and feed must not each record the same conversion');
  ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
  assert.equal(await done, 'serialized');
});

// ── Deferred queue cleanup: the
// deferred queue path must clean the raw snapshot with the SAME agent gate as the spawn path. This
// harness loads the REAL 45-restore-identity.js queue functions in a vm and wires
// S._hydrateRestoredScrollbackInBackground to the REAL hydration runtime, so a Claude alt-active
// snapshot the queue re-feeds loses its stale normal prefix + dead picture instead of gaining one
// more pushed-out copy. On base the queue item carried no agentType, so the claude gate never ran
// and the fed data still held pre/rows/pic.
const CTM_LAYOUT_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
const RESTORE_IDENTITY_REL = `${CTM_LAYOUT_DIR}/server/parts/45-restore-identity.js`;
const QUEUE_FNS = [
  '_restoreScrollbackFromSnapshotFile',
  '_readScrollbackSnapshotForRestore',
  '_enqueueRestoredScrollbackHydration',
  '_scheduleRestoreHydrationPump',
  '_pumpRestoredScrollbackHydration',
];
const ALT_ACTIVE_RAW_SEED = 'pre\x1b[?2004hrows\x1b[?1049h\x1b[Hpic';

function queuePathHarness(session, snapshot) {
  const diagnostics = [];
  const sessions = new Map([[session.id, session]]);
  const ctx = runtime({
    getSession: (id) => sessions.get(id),
    recordDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
  });
  const source = readLogicalSource(RESTORE_IDENTITY_REL);
  const extracted = QUEUE_FNS
    .map((name) => extractFunctionSource(source, name, { kind: 'function', sourcePath: RESTORE_IDENTITY_REL }).text)
    .join('\n');
  const sandbox = {
    setTimeout, clearTimeout, console, Number, String, Buffer, JSON,
    S: {
      sessions,
      _restoreHydrationQueue: [],
      _restoreHydrationSeq: 0,
      _restoreHydrationActive: false,
      _restoreHydrationTimer: null,
      RESTORE_SCROLLBACK_SESSION_GAP_MS: 1,
      _decideResumeReplaySkip: () => ({ skip: false }),
      detectAgentType,
      _hydrateRestoredScrollbackInBackground: ctx.value.hydrateInBackground,
    },
    wsOutbound: { recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }) },
    cachedSnapshot: { _snapshotOutputMarker: () => 'marker-1', _cacheSerializedSnapshot: () => ({ stale: false }) },
    stateSync: { _stateSyncHoldRestoreFrames: () => {}, _stateSyncReleaseRestoreFrameHold: () => {} },
    getHeadless: { _getScrollbackStore: () => ({ read: () => snapshot, remove() {} }) },
  };
  vm.runInNewContext(`${extracted}\nthis.__queue = { ${QUEUE_FNS.join(', ')} };`, sandbox);
  return { ctx, sandbox, diagnostics, fns: sandbox.__queue };
}

test('the deferred queue path carries agentType, so a claude alt-active seed is cleaned', async () => {
  // cmd 'claude' with NO session.agentType -- the detection expression must fall back to
  // S.detectAgentType(session.cmd) (the same expression as server/parts/34-api-resume.js:83).
  const session = { id: 's1', cmd: 'claude', _snapshotScrollbackRows: 100 };
  const harness = queuePathHarness(session, { data: ALT_ACTIVE_RAW_SEED, rows: 45, archiveSeamRow: 7 });
  const bytes = harness.fns._restoreScrollbackFromSnapshotFile('s1');
  assert.equal(bytes, ALT_ACTIVE_RAW_SEED.length, 'the queue path reads the raw snapshot file');
  await waitFor(
    () => harness.diagnostics.some((row) => row.event === 'restore-seed-modes'),
    { intervalMs: 5, label: 'claude queue hydration must clean the seed' },
  );
  const fed = harness.ctx.worker.posted.filter((message) => message.type === 'feed')
    .map((message) => message.data).join('');
  assert.doesNotMatch(fed, /pre|rows|pic/,
    'the stale normal prefix and the dead picture must not be re-fed through the deferred queue');
  const modes = harness.diagnostics.find((row) => row.event === 'restore-seed-modes');
  assert.ok(modes.details.normalPrefixBytesDropped > 0, 'the claude gate must report the dropped normal prefix');
  assert.equal(modes.details.altPicturesDropped, 1, 'the dead alternate-screen picture must be dropped');
});

test('a codex session keeps today\'s push-out behaviour through the queue path', async () => {
  const session = { id: 's1', cmd: 'codex', _snapshotScrollbackRows: 100 };
  const harness = queuePathHarness(session, { data: ALT_ACTIVE_RAW_SEED, rows: 45, archiveSeamRow: 7 });
  harness.fns._restoreScrollbackFromSnapshotFile('s1');
  const serialize = await waitFor(
    () => harness.ctx.worker.posted.find((message) => message.type === 'serialize'),
    { intervalMs: 5, label: 'codex queue hydration must post a serialize request' },
  );
  const fed = harness.ctx.worker.posted.filter((message) => message.type === 'feed')
    .map((message) => message.data).join('');
  assert.ok(fed.includes('pre\x1b[?2004hrows'), 'codex keeps the normal prefix, byte for byte');
  assert.ok(fed.includes('\x1b[45;1H' + '\n'.repeat(45)), 'codex keeps the push-out conversion');
  const modes = harness.diagnostics.find((row) => row.event === 'restore-seed-modes');
  assert.equal(modes.details.normalPrefixBytesDropped, 0, 'codex must not drop the normal prefix');
  harness.ctx.worker.emit('message', { type: 'serialized', requestId: serialize.requestId, data: 'snapshot' });
});
