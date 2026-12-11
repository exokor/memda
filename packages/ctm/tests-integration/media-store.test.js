'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createMediaStore } = require('../lib/media-store');
const { createMediaJournal } = require('../lib/media-journal');
const { buildMediaStoreOptions, prepareMainMediaStore } = require('../lib/media-store-options');
const { createLegacyDraftCancellationRecovery } = require('../lib/legacy-draft-cancellation-recovery');
const { waitFor } = require('../../../tools/wait-for');

// The real setTimeout, captured before any test enables t.mock.timers: the fake-clock drain
// tests below still poll real state (journal fs I/O) with waitFor.
const realSetTimeout = globalThis.setTimeout;

const { PNG, legacyCancellationWorld } = require('../tests/helpers/media-store-fixture');

test('main media-store constructor retains lazy identity/data ordering and registry priority', async () => {
  const events = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const registry = { drafts: [{ attachmentId: 'fixture' }] };
  const store = {};
  const preparing = prepareMainMediaStore({
    createStore: options => { events.push('construct'); assert.equal(options.loadDrafts(), registry.drafts);
      assert.equal(options.currentOwnerId, 'owner'); return store; },
    getDataDir: () => { events.push('directory'); return 'fixture-directory'; },
    getCurrentOwnerId: () => { events.push('identity'); return 'owner'; },
    runDbWorkerOp: (...args) => { events.push(args); return pending; },
  });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].slice(0, 2), ['loadMediaStoreRegistry', {}]);
  const workerOptions = events[0][2];
  assert.deepEqual(Object.keys(workerOptions).sort(), ['priority', 'requestClass', 'timeoutMs']);
  assert.equal(workerOptions.priority, 'high');
  assert.equal(workerOptions.requestClass, 'maintenance');
  assert.equal(workerOptions.timeoutMs, 30000, 'assert the unchanged RPC contract, not a configured test deadline');
  release(registry);
  assert.equal(await preparing, store);
  assert.deepEqual(events.slice(1), ['directory', 'identity', 'construct']);
});

test('legacy cancellation recovery joins concurrent prepare and does not rewrite input or cursor', async t => {
  const world = legacyCancellationWorld(t);
  const original = fs.readFileSync(world.file);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let projections = 0;
  const recovery = createLegacyDraftCancellationRecovery({ ...world.callbacks,
    projectEntry: async (entry, options) => {
      projections += 1;
      assert.equal(entry.clientRequestId, 'request');
      assert.deepEqual(options, { urgent: true });
      entered.resolve(); await release.promise;
      return { cancelled: true, sessionEnded: false };
    },
  });
  try {
    const first = recovery.prepare();
    const second = recovery.prepare();
    assert.equal(first, second);
    await entered.promise;
    assert.equal(projections, 1);
    release.resolve(); await Promise.all([first, second]);
    await recovery.prepare();
    assert.equal(projections, 1, 'same open context reuses positively confirmed readiness');
    assert.deepEqual(fs.readFileSync(world.file), original);
    assert.equal(fs.existsSync(world.file + '.cursor'), false);
    world.changeContext();
    await recovery.prepare();
    assert.equal(projections, 2, 'new DB binding cannot reuse old readiness');
  } finally { release.resolve(); await recovery.close(); }
});

test('legacy cancellation recovery refuses incomplete or contradictory projection receipts and permits a real retry', async t => {
  const world = legacyCancellationWorld(t);
  let receipt;
  const recovery = createLegacyDraftCancellationRecovery({ ...world.callbacks,
    projectEntry: async () => receipt,
  });
  try {
    for (receipt of [undefined, {}, { cancelled: true }, { cancelled: false, sessionEnded: false },
      { cancelled: true, sessionEnded: true }, { cancelled: 1, sessionEnded: false }]) {
      await assert.rejects(recovery.prepare(), error => error.code === 'CTM_MEDIA_JOURNAL_UNAVAILABLE'
        && error.cause instanceof TypeError);
    }
    receipt = { cancelled: false, sessionEnded: true };
    await recovery.prepare();
  } finally { await recovery.close(); }
});

test('legacy cancellation recovery retains the original SQL failure and retries idempotently without advancing files', async t => {
  const world = legacyCancellationWorld(t);
  const cause = new Error('controlled projection failure');
  let calls = 0;
  const recovery = createLegacyDraftCancellationRecovery({ ...world.callbacks,
    projectEntry: async () => { if (++calls === 1) throw cause; return { cancelled: true, sessionEnded: false }; },
  });
  try {
    await assert.rejects(recovery.prepare(), error => error.code === 'CTM_MEDIA_JOURNAL_UNAVAILABLE' && error.cause === cause);
    await recovery.prepare();
    assert.equal(calls, 2);
    assert.equal(fs.existsSync(world.file + '.cursor'), false);
  } finally { await recovery.close(); }
});

test('legacy cancellation recovery close joins admitted projection and forbids readiness after retirement', async t => {
  const world = legacyCancellationWorld(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const recovery = createLegacyDraftCancellationRecovery({ ...world.callbacks,
    projectEntry: async () => { entered.resolve(); await release.promise; return { cancelled: true, sessionEnded: false }; },
  });
  const pending = recovery.prepare();
  // Observe rejection now, before retire makes an already admitted operation reject.
  const rejected = assert.rejects(pending, { code: 'CTM_MEDIA_JOURNAL_UNAVAILABLE' });
  try {
    await entered.promise;
    let closed = false;
    const closing = recovery.close().then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false, 'close must join the admitted projector, not abandon its promise');
    release.resolve();
    await Promise.all([rejected, closing]);
    await assert.rejects(recovery.prepare(), { code: 'CTM_MEDIA_JOURNAL_UNAVAILABLE' });
  } finally { release.resolve(); await recovery.close(); }
});

test('legacy cancellation recovery preserves a falsy read failure instead of declaring readiness', async t => {
  const world = legacyCancellationWorld(t);
  const realOpen = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    const handle = await realOpen(file, flags, ...args);
    if (String(file) === world.file && flags === 'r') handle.stat = async () => { throw null; };
    return handle;
  });
  let projections = 0;
  const recovery = createLegacyDraftCancellationRecovery({ ...world.callbacks,
    projectEntry: async () => { projections += 1; return { cancelled: true, sessionEnded: false }; },
  });
  try {
    await assert.rejects(recovery.prepare(), error => error.code === 'CTM_MEDIA_JOURNAL_UNAVAILABLE'
      && Object.hasOwn(error, 'cause') && error.cause === null);
    assert.equal(projections, 0);
  } finally { await recovery.close(); }
});

test('legacy cancellation recovery cannot project the next record after its DB binding changes', async t => {
  const world = legacyCancellationWorld(t);
  fs.appendFileSync(world.file, JSON.stringify({ journalId: 'cancel-2', kind: 'terminal-draft-request-cancel',
    sessionId: 'session', clientRequestId: 'other-request', tsMs: 2 }) + '\n');
  const projected = [];
  const recovery = createLegacyDraftCancellationRecovery({ ...world.callbacks,
    projectEntry: async entry => {
      projected.push(entry.journalId);
      if (projected.length === 1) world.changeContext();
      return { cancelled: true, sessionEnded: false };
    },
  });
  try {
    await assert.rejects(recovery.prepare(), { code: 'CTM_MEDIA_JOURNAL_UNAVAILABLE' });
    assert.deepEqual(projected, ['cancel-1'], 'changed binding prevents any further dispatch');
    await recovery.prepare();
    assert.deepEqual(projected, ['cancel-1', 'cancel-1', 'cancel-2'], 'a fresh scope replays through the idempotent SQL seam');
  } finally { await recovery.close(); }
});

test('media-store option builder retains lazy registries and exact worker priority contracts', async () => {
  const registry = {};
  const calls = [];
  let progress = 0;
  const assertDraftOwner = () => 'owner';
  const options = buildMediaStoreOptions({ dataDir: 'isolated-data', bootId: 'builder-boot', registry,
    assertDraftOwner, onDrainProgress: () => { progress += 1; },
    runDbWorkerOp: (...args) => { calls.push(args); return Promise.resolve(args[0] === 'hasTerminalDraftRequestCancellation' ? false : 'dispatched'); },
  });
  assert.deepEqual(Object.keys(options).sort(), ['assertDraftOwner', 'bootId', 'dataDir', 'loadDrafts',
    'loadPurgedDraftIds', 'loadUploadRequests', 'lookupCancelledDraftRequest', 'onDrainProgress', 'projectEntry',
    'currentOwnerId', 'isSameOwnerLineage', 'cancelDraftDispatch'].sort());
  assert.equal(options.dataDir, 'isolated-data');
  assert.equal(options.bootId, 'builder-boot');
  assert.equal(options.assertDraftOwner, assertDraftOwner);
  assert.deepEqual(options.loadUploadRequests(), []);
  assert.deepEqual(options.loadDrafts(), []);
  registry.uploadRequests = [{ requestId: 'upload' }];
  registry.drafts = [{ attachmentId: 'draft' }];
  assert.equal(options.loadUploadRequests(), registry.uploadRequests);
  assert.equal(options.loadDrafts(), registry.drafts);
  options.onDrainProgress();
  assert.equal(progress, 1);
  assert.equal(await options.lookupCancelledDraftRequest('session', 'request'), false);
  const lookupDispatch = calls.pop();
  assert.deepEqual(lookupDispatch, ['hasTerminalDraftRequestCancellation', { sessionId: 'session', requestId: 'request' },
    { priority: 'high', requestClass: 'user-blocking', timeoutMs: 10000 }]);
  assert.equal(await options.cancelDraftDispatch('session', 'request'), 'dispatched');
  assert.deepEqual(calls.pop(), ['runDbMutation', {
    action: 'cancelTerminalDraftRequest', args: ['session', 'request', { awaitDispatchDecision: true }],
  }, { ...lookupDispatch[2], priority: 'urgent' }]);
  const background = { journalId: 'builder-entry', kind: 'terminal-draft-request-cancel' };
  assert.equal(await options.projectEntry(background), 'dispatched');
  assert.deepEqual(calls.at(-1), ['runDbMutation', { action: 'applyMediaJournalEntry', args: [background] },
    { priority: 'low', requestClass: 'background', timeoutMs: 30000 }]);
  assert.equal(calls.pop()[1].args[0], background);
  await options.projectEntry(background, { urgent: true });
  assert.deepEqual(calls.pop(), ['runDbMutation', { action: 'applyMediaJournalEntry', args: [{ ...background, projectionPriority: 'urgent' }] },
    { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10000 }]);
  assert.equal(background.projectionPriority, undefined);
  const urgent = { ...background, projectionPriority: 'urgent' };
  await options.projectEntry(urgent);
  assert.deepEqual(calls.at(-1)[2], { priority: 'urgent', requestClass: 'user-blocking', timeoutMs: 10000 });
  assert.equal(calls.pop()[1].args[0], urgent);
});

test('invalid pending cancellation closes the journal opened during media-store setup', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-invalid-replay-'));
  const journalDir = path.join(dataDir, 'media-journal');
  let journal;
  let closedHandles = 0;
  try {
    journal = await createMediaJournal({ dir: journalDir, bootId: 'invalid-record' });
    await journal.append({ v: 1, kind: 'terminal-draft-request-cancel', sessionId: 'session', clientRequestId: '../bad' });
    await journal.close(); journal = null;
    const realOpen = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
      const handle = await realOpen(file, flags, ...args);
      if (String(file) !== path.join(journalDir, 'journal-invalid-reopen.jsonl') || flags !== 'a') return handle;
      const close = handle.close.bind(handle);
      handle.close = async () => { closedHandles += 1; return close(); };
      return handle;
    });
    await assert.rejects(createMediaStore({ dataDir, bootId: 'invalid-reopen', projectEntry: async () => {} }),
      { code: 'CTM_DRAFT_IDENTITY_INVALID' });
    assert.equal(closedHandles, 1);
  } finally {
    try { if (journal) await journal.close(); }
    finally { t.mock.restoreAll(); fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test('invalid pending cancellation retains its identity error when the owned journal close also fails', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-invalid-close-fault-'));
  const journalDir = path.join(dataDir, 'media-journal');
  const cleanupFault = Object.assign(new Error('injected journal close failure'), { code: 'EIO' });
  let journal;
  let ownedHandle;
  let closedHandles = 0;
  try {
    journal = await createMediaJournal({ dir: journalDir, bootId: 'invalid-close-record' });
    await journal.append({ v: 1, kind: 'terminal-draft-request-cancel', sessionId: 'session', clientRequestId: '../bad' });
    await journal.close(); journal = null;
    const realOpen = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
      const handle = await realOpen(file, flags, ...args);
      if (String(file) !== path.join(journalDir, 'journal-invalid-close-reopen.jsonl') || flags !== 'a') return handle;
      ownedHandle = handle;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); closedHandles += 1; throw cleanupFault; };
      return handle;
    });
    await assert.rejects(createMediaStore({ dataDir, bootId: 'invalid-close-reopen', projectEntry: async () => {} }), error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause.code, 'CTM_DRAFT_IDENTITY_INVALID');
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[0], error.cause);
      assert.equal(error.errors[1], cleanupFault);
      return true;
    });
    assert.equal(closedHandles, 1);
    assert.equal(ownedHandle.fd, -1, 'the real owned handle closes before the injected failure');
  } finally {
    try { if (journal) await journal.close(); }
    finally { t.mock.restoreAll(); fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test('draft create and cancel reject ambiguous session identity before writing or locking', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cancel-session-identity-'));
  let store;
  try {
    store = await createMediaStore({ dataDir, projectEntry: async () => {}, scheduleReconcile: () => {},
      assertDraftOwner: () => 'local-test' });
    for (const sessionId of ['', ' session', 'session ']) {
      const input = { sessionId, requestId: 'request', provider: 'codex', filename: 'paste.png', mimeType: 'image/png', buffer: PNG };
      await assert.rejects(store.cancelDraftRequest(input), { code: 'CTM_DRAFT_SESSION_REQUIRED' });
      await assert.rejects(store.createDraft(input), { code: 'CTM_DRAFT_SESSION_REQUIRED' });
    }
    assert.equal(store.getStatus().journal.backlog, 0);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'images')), []);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'terminal-drafts')), []);
    await store.cancelDraftRequest({ sessionId: 'session', requestId: 'request' });
    await assert.rejects(store.createDraft({ sessionId: 'session', requestId: 'request', buffer: PNG }),
      { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
  } finally {
    try { if (store) await store.close(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test('J1 a held empty drain and flush refuse an append that lost fsync certainty', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-j1-empty-drain-'));
  const journalPath = path.join(dataDir, 'media-journal', 'journal-fault.jsonl');
  const realOpen = fs.promises.open.bind(fs.promises);
  let armed = false;
  let releaseEmpty;
  const emptyGate = new Promise(resolve => { releaseEmpty = resolve; });
  let enteredEmpty;
  const emptyEntered = new Promise(resolve => { enteredEmpty = resolve; });
  let scheduled;
  let store;
  t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    const handle = await realOpen(file, flags, ...args);
    if (String(file) !== journalPath || flags !== 'a') return handle;
    return {
      stat: (...rest) => handle.stat(...rest),
      write: (...rest) => handle.write(...rest),
      sync: async () => {
        if (armed) throw Object.assign(new Error('sync failed'), { code: 'EIO' });
        return handle.sync();
      },
      close: () => handle.close(),
    };
  });
  try {
    store = await createMediaStore({ dataDir, bootId: 'fault', projectEntry: async () => ({}),
      scheduleReconcile: callback => { scheduled = callback; }, assertDraftOwner: () => 'local-test',
      journalHooks: { beforeEmptyDrainCompletes: async () => { enteredEmpty(); await emptyGate; } },
    });
    scheduled();
    await emptyEntered;
    const flush = store.flush();
    const flushOutcome = Promise.allSettled([flush]);
    armed = true;
    let createOutcome;
    try {
      createOutcome = await Promise.allSettled([store.createDraft({
        sessionId: 'session-j1', provider: 'codex', requestId: 'uncertain-draft',
        filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
      })]);
    } finally { releaseEmpty(); }
    const [flushResult] = await flushOutcome;
    assert.equal(flushResult.status, 'rejected');
    assert.equal(flushResult.reason.code, 'CTM_MEDIA_JOURNAL_UNCERTAIN');
    assert.equal(createOutcome[0].status, 'rejected');
    assert.equal(createOutcome[0].reason.code, 'CTM_MEDIA_JOURNAL_UNCERTAIN');
    assert.equal((await store.listDrafts('session-j1')).length, 0);
    const status = store.getStatus().journal;
    assert.equal(status.backlog, null);
    assert.equal(status.oldestLagMs, null);
    assert.equal(status.appendError.code, 'CTM_MEDIA_JOURNAL_UNCERTAIN');
  } finally {
    releaseEmpty();
    try { if (store) await store.close(); }
    finally { t.mock.restoreAll(); fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test('filesystem-first image save resolves before the DB projection', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-'));
  let releaseProjection;
  const projectionGate = new Promise(resolve => { releaseProjection = resolve; });
  const projected = [];
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => { await projectionGate; projected.push(entry); },
    scheduleReconcile: fn => setImmediate(fn),
  });
  try {
    const result = await store.saveImage({
      promptId: 0,
      buffer: PNG,
      filename: 'paste.png',
      mimeType: 'image/png',
      requestId: 'req-1',
    });
    assert.equal(result.id, null);
    assert.equal(result.filename, `${crypto.createHash('sha256').update(PNG).digest('hex')}.png`);
    assert.equal(fs.readFileSync(result.path).equals(PNG), true);
    assert.equal(projected.length, 0, 'HTTP-visible completion cannot wait for SQLite projection');
    releaseProjection();
    await store.flush();
    assert.equal(projected.length, 1);
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('request id deduplicates an ambiguous upload retry without rewriting or re-journaling', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-dedupe-'));
  const projected = [];
  const store = await createMediaStore({ dataDir, projectEntry: async entry => projected.push(entry) });
  try {
    const input = { promptId: 0, buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: 'req-1' };
    const first = await store.saveImage(input);
    const second = await store.saveImage(input);
    assert.deepEqual(second, first);
    await store.flush();
    assert.equal(projected.length, 1);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The [img-upload]
// line used to be built from hard-coded zeros (writeMs was really "everything after the hash",
// insertMs was a lie on a path that no longer inserts, and the journal append was untimed). The
// save path now reports exactly the six blob stages plus hashMs/journalMs/blobMs, measured.
test('image save reports measured per-stage timing with no insertMs and an exact blobMs', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-timing-'));
  const store = await createMediaStore({ dataDir, projectEntry: async () => {} });
  try {
    // 16 MiB of image body: this host hashes at ~2 GB/s, so 1 MiB rounds to hashMs=0 and could not
    // tell a measured hash from the literal zero this test exists to rule out (~6 ms here).
    const buffer = Buffer.concat([PNG, crypto.randomBytes(16 * 1024 * 1024 - PNG.length)]);
    const result = await store.saveImage({ promptId: 0, buffer, filename: 'paste.png', mimeType: 'image/png' });
    const timing = result._timing;
    assert.deepEqual(Object.keys(timing).sort(), [
      'blobMs', 'bytes', 'closeMs', 'deferred', 'dirSyncMs', 'fsyncMs',
      'hashMs', 'journalMs', 'openMs', 'renameMs', 'writeMs', 'wrote',
    ], '_timing carries exactly the keys');
    assert.equal(Object.hasOwn(timing, 'insertMs'), false, 'the insert stage is gone, not zeroed');
    assert.equal(timing.bytes, buffer.length);
    assert.equal(timing.wrote, true);
    assert.equal(timing.deferred, true);
    for (const stage of ['hashMs', 'openMs', 'writeMs', 'fsyncMs', 'closeMs', 'renameMs', 'dirSyncMs', 'journalMs']) {
      assert.ok(Number.isInteger(timing[stage]) && timing[stage] >= 0, `${stage} is a non-negative integer`);
    }
    assert.ok(timing.hashMs > 0, `hashMs=${timing.hashMs} is measured, not a literal zero`);
    assert.ok(timing.writeMs > 0, `writeMs=${timing.writeMs} is measured for a 1 MiB body`);
    assert.equal(timing.blobMs, timing.openMs + timing.writeMs + timing.fsyncMs
      + timing.closeMs + timing.renameMs + timing.dirSyncMs, 'blobMs is exactly the sum of the six stages');

    // A second save of the same bytes with no request id re-uses the committed blob: atomicBlobWrite
    // returns false, the six stages are never reached, and they stay 0 rather than being invented.
    const replayed = await store.saveImage({ promptId: 0, buffer, filename: 'paste.png', mimeType: 'image/png' });
    assert.equal(replayed.path, result.path);
    assert.equal(replayed._timing.wrote, false, 'the blob was already committed');
    for (const stage of ['openMs', 'writeMs', 'fsyncMs', 'closeMs', 'renameMs', 'dirSyncMs']) {
      assert.equal(replayed._timing[stage], 0, `${stage} stays 0 when the stage is not reached`);
    }
    assert.equal(replayed._timing.blobMs, 0);
    assert.ok(replayed._timing.hashMs > 0, 'the hash still runs before the dedup on this path');
    assert.ok(replayed._timing.journalMs >= 0);

    // A request-id retry returns the original sample verbatim — stage numbers included.
    const deduped = await store.saveImage({ promptId: 0, buffer, filename: 'paste.png', mimeType: 'image/png', requestId: 'req-timing' });
    const dedupedAgain = await store.saveImage({ promptId: 0, buffer, filename: 'paste.png', mimeType: 'image/png', requestId: 'req-timing' });
    assert.deepEqual(dedupedAgain._timing, deduped._timing);
    assert.ok(deduped._timing.journalMs >= 0);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('restart merges a committed upload projection with its still-pending journal entry', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-projected-replay-'));
  const requestId = 'req-projected-before-cursor';
  let firstResult;
  try {
    const first = await createMediaStore({
      dataDir,
      projectEntry: async () => {},
      scheduleReconcile: () => {},
    });
    firstResult = await first.saveImage({
      promptId: 0,
      buffer: PNG,
      filename: 'paste.png',
      mimeType: 'image/png',
      requestId,
    });
    assert.equal(first.getStatus().journal.backlog, 1);
    await first.close();

    let replayCount = 0;
    const recovered = await createMediaStore({
      dataDir,
      loadUploadRequests: async () => [{
        requestId,
        hash: crypto.createHash('sha256').update(PNG).digest('hex'),
        result: { ...firstResult, id: 42 },
      }],
      projectEntry: async () => {
        replayCount += 1;
        return { duplicate: true, imageId: 42 };
      },
    });
    try {
      const retry = await recovered.saveImage({
        promptId: 0,
        buffer: PNG,
        filename: 'paste.png',
        mimeType: 'image/png',
        requestId,
        awaitRow: true,
      });
      assert.equal(retry.id, 42);
      await recovered.flush();
      assert.equal(replayCount, 1, 'the journal cursor still advances through an idempotent replay');
      assert.equal(recovered.getStatus().journal.backlog, 0);
    } finally {
      await recovered.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('upload request ids are bounded before entering the in-memory dedupe registry', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-request-id-'));
  const store = await createMediaStore({ dataDir, projectEntry: async () => {} });
  try {
    await assert.rejects(store.saveImage({
      buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: '../escape',
    }), error => error?.code === 'CTM_IMAGE_REQUEST_ID_INVALID');
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('concurrent ambiguous retries serialize by request id and append one journal entry', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-concurrent-dedupe-'));
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => {},
    scheduleReconcile: () => {},
  });
  try {
    const input = {
      promptId: 0,
      buffer: PNG,
      filename: 'paste.png',
      mimeType: 'image/png',
      requestId: 'req-concurrent-1',
    };
    const [first, second] = await Promise.all([store.saveImage(input), store.saveImage(input)]);
    assert.deepEqual(second, first);
    assert.equal(store.getStatus().journal.backlog, 1);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('rare row-id callers await the journal projector and receive its id', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-row-id-'));
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => ({ applied: true, imageId: 42 }),
  });
  try {
    const result = await store.saveImage({
      promptId: 7, buffer: PNG, filename: 'feedback.png', mimeType: 'image/png',
      requestId: 'feedback-1', awaitRow: true,
    });
    assert.equal(result.id, 42);
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an awaited retry joins the original pending projection and receives the row id', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-join-'));
  let releaseProjection;
  const gate = new Promise(resolve => { releaseProjection = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => { await gate; return { imageId: 77 }; },
  });
  try {
    const input = { buffer: PNG, filename: 'join.png', mimeType: 'image/png', requestId: 'join-1' };
    await store.saveImage(input);
    let settled = false;
    const retry = store.saveImage({ ...input, awaitRow: true }).then(result => {
      settled = true;
      return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    releaseProjection();
    assert.equal((await retry).id, 77);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mobile generic files use the same durable store without image magic validation', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-file-'));
  const store = await createMediaStore({ dataDir, projectEntry: async () => ({ imageId: 1 }) });
  try {
    const body = Buffer.from('plain text attachment');
    const result = await store.saveImage({
      buffer: body, filename: 'notes.txt', mimeType: 'text/plain', allowNonImage: true,
    });
    assert.equal(path.extname(result.filename), '.txt');
    assert.equal(fs.readFileSync(result.path).equals(body), true);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('terminal draft lifecycle is read-your-writes while projection is blocked', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-'));
  let releaseProjection;
  const gate = new Promise(resolve => { releaseProjection = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => gate,
    scheduleReconcile: fn => setImmediate(fn),
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-1', provider: 'codex', ordinal: 1, requestId: 'draft-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    assert.equal(created.state, 'ready');
    assert.equal(created.revision, 1);
    assert.equal(created.ownerHostId, 'local-test');
    assert.deepEqual((await store.listDrafts('session-1')).map(item => item.attachmentId), [created.attachmentId]);
    const content = await store.getDraftContent('session-1', created.attachmentId);
    assert.equal(content.buffer.equals(PNG), true);
    assert.equal(content.etag, created.etag);

    const frozen = await store.setDraftState({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      expectedRevision: 1, state: 'frozen', submittedInputId: 'input-1',
    });
    assert.equal(frozen.state, 'frozen');
    assert.equal((await store.listDrafts('session-1'))[0].state, 'frozen');
    releaseProjection();
    await store.flush();
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('orphan purge is projection-gated and removes registry state and managed files', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-purge-'));
  let imagePath = '';
  const projectedKinds = [];
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      projectedKinds.push(entry.kind);
      return entry.kind === 'terminal-draft-purge'
        ? { deleted: true, cleanupPaths: [imagePath] }
        : {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-purge', provider: 'canary', requestId: 'draft-purge',
      filename: 'probe.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.flush();
    const internal = await store.getDraftInternal('session-purge', created.attachmentId);
    imagePath = path.join(dataDir, 'images', fs.readdirSync(path.join(dataDir, 'images'))[0]);
    assert.equal(fs.existsSync(internal.workingPath), true);
    assert.equal(fs.existsSync(imagePath), true);

    await assert.rejects(
      store.purgeDraft({
        sessionId: 'session-purge', attachmentId: created.attachmentId,
        expectedRevision: created.revision,
      }),
      error => error?.code === 'CTM_DRAFT_PURGE_STATE',
    );
    await store.setDraftState({
      sessionId: 'session-purge', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'orphaned', awaitProjection: true,
    });
    const result = await store.purgeDraft({
      sessionId: 'session-purge', attachmentId: created.attachmentId,
      expectedRevision: created.revision,
    });

    assert.deepEqual(result, { deleted: true });
    assert.equal((await store.listDrafts('session-purge')).length, 0);
    assert.equal(await store.getDraftInternal('session-purge', created.attachmentId), null);
    assert.equal(fs.existsSync(internal.workingPath), false);
    assert.equal(fs.existsSync(imagePath), false);
    assert.deepEqual(projectedKinds.slice(-2), ['terminal-draft-state', 'terminal-draft-purge']);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a submission freeze can await its journal projection before returning', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-freeze-projection-'));
  let releaseFreeze;
  const freezeGate = new Promise(resolve => { releaseFreeze = resolve; });
  let freezeProjectionStarted;
  const freezeProjectionStartedPromise = new Promise(resolve => { freezeProjectionStarted = resolve; });
  const projected = [];
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      projected.push(entry.kind + ':' + String(entry.draft && entry.draft.state || ''));
      if (entry.kind === 'terminal-draft-state' && entry.draft?.state === 'frozen') {
        freezeProjectionStarted();
        await freezeGate;
      }
      return {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-freeze', provider: 'claude', requestId: 'draft-freeze',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.flush();

    let settled = false;
    const freeze = store.setDraftState({
      sessionId: 'session-freeze', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'frozen', submittedInputId: 'submit-1',
      awaitProjection: true,
    }).then(result => {
      settled = true;
      return result;
    });
    await freezeProjectionStartedPromise;
    assert.equal(settled, false);
    assert.equal(projected.includes('terminal-draft-state:frozen'), true);

    releaseFreeze();
    assert.equal((await freeze).state, 'frozen');
  } finally {
    releaseFreeze?.();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a submission freeze resolves after its own projection without waiting for later journal work', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-freeze-batch-'));
  let scheduledCallback = null;
  let notifyScheduled = null;
  let scheduledPromise = new Promise(resolve => { notifyScheduled = resolve; });
  let releaseLater;
  const laterGate = new Promise(resolve => { releaseLater = resolve; });
  let notifyLaterStarted;
  const laterStarted = new Promise(resolve => { notifyLaterStarted = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      if (entry.kind === 'terminal-draft-create' && entry.draft?.sessionId === 'session-later') {
        notifyLaterStarted();
        await laterGate;
      }
      return {};
    },
    scheduleReconcile: callback => {
      scheduledCallback = callback;
      notifyScheduled();
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-freeze', provider: 'claude', requestId: 'draft-freeze-batch',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await scheduledPromise;
    scheduledCallback();
    await store.flush();

    scheduledCallback = null;
    scheduledPromise = new Promise(resolve => { notifyScheduled = resolve; });
    const freeze = store.setDraftState({
      sessionId: 'session-freeze', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'frozen', submittedInputId: 'submit-1',
      awaitProjection: true,
    });
    await scheduledPromise;
    await store.createDraft({
      sessionId: 'session-later', provider: 'claude', requestId: 'draft-later',
      filename: 'later.png', mimeType: 'image/png', buffer: PNG,
    });

    scheduledCallback();
    await laterStarted;
    let freezeSettled = false;
    freeze.then(() => { freezeSettled = true; });
    // One-sided: the later draft's projection stays held on laterGate (released only in
    // `finally`), so a freeze that waited behind it could never settle; this wait would then
    // fail at the hang guard instead of passing.
    await waitFor(() => freezeSettled, { intervalMs: 5, label: 'freeze settles while the later draft is still held' });
    assert.equal(freezeSettled ? 'resolved' : 'pending', 'resolved');
  } finally {
    releaseLater?.();
    await store.flush().catch(() => {});
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an awaited freeze appended while an empty drain finishes keeps its reconciliation wakeup', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-freeze-wakeup-'));
  let scheduledCallback = null;
  let releaseEmptyDrain;
  const emptyDrainGate = new Promise(resolve => { releaseEmptyDrain = resolve; });
  let emptyDrainStarted;
  const emptyDrainStartedPromise = new Promise(resolve => { emptyDrainStarted = resolve; });
  let holdNextEmptyDrain = false;
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => ({}),
    scheduleReconcile: callback => { scheduledCallback = callback; },
    assertDraftOwner: () => 'local-test',
    journalHooks: {
      beforeEmptyDrainCompletes: async () => {
        if (!holdNextEmptyDrain) return;
        holdNextEmptyDrain = false;
        emptyDrainStarted();
        await emptyDrainGate;
      },
    },
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-freeze', provider: 'claude', requestId: 'draft-freeze-wakeup',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    scheduledCallback();
    await store.flush();

    holdNextEmptyDrain = true;
    const emptyDrain = store.flush();
    await emptyDrainStartedPromise;

    const freeze = store.setDraftState({
      sessionId: 'session-freeze', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'frozen', submittedInputId: 'submit-1',
      awaitProjection: true,
    });
    await new Promise(resolve => setImmediate(resolve));
    scheduledCallback();
    releaseEmptyDrain();
    await emptyDrain;

    await new Promise(resolve => setImmediate(resolve));
    scheduledCallback();
    let frozenResult;
    freeze.then((r) => { frozenResult = r; });
    await waitFor(() => frozenResult, { intervalMs: 20, label: 'freeze projection lost its wakeup' });
    assert.equal(frozenResult.state, 'frozen');
  } finally {
    releaseEmptyDrain?.();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an awaited freeze promotes older journal prerequisites into the urgent projection lane', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-priority-inheritance-'));
  let scheduledCallback = null;
  let notifyScheduled = null;
  let scheduledPromise = new Promise(resolve => { notifyScheduled = resolve; });
  const attempts = [];
  let notifyBackgroundAttempt;
  const backgroundAttempt = new Promise(resolve => { notifyBackgroundAttempt = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async (entry, projection) => {
      attempts.push({ kind: entry.kind, urgent: projection.urgent });
      if (entry.kind === 'terminal-draft-create' && !projection.urgent) {
        notifyBackgroundAttempt();
        const error = new Error('background projection deferred');
        error.code = 'CTM_LOAD_PRESSURE_DEFERRED';
        throw error;
      }
      return {};
    },
    // A degraded-shed starvation fix makes reconcile()
    // skip the full directory rescan, so this pass now settles fast enough that a
    // fixed-immediate-tick wait can land before setDraftState's own append+schedule
    // -- wait for schedule()'s own signal instead (same idiom as the "resolves after
    // its own projection" test above).
    scheduleReconcile: callback => { scheduledCallback = callback; notifyScheduled(); },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-freeze', provider: 'claude', requestId: 'draft-priority-inheritance',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await scheduledPromise;
    scheduledCallback();
    await backgroundAttempt;

    scheduledPromise = new Promise(resolve => { notifyScheduled = resolve; });
    const freeze = store.setDraftState({
      sessionId: 'session-freeze', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'frozen', submittedInputId: 'submit-1',
      awaitProjection: true,
    });
    await scheduledPromise;
    scheduledCallback();

    assert.equal((await freeze).state, 'frozen');
    assert.deepEqual(attempts, [
      { kind: 'terminal-draft-create', urgent: false },
      { kind: 'terminal-draft-create', urgent: true },
      { kind: 'terminal-draft-state', urgent: true },
    ]);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('path-mode drafts persist their delivery contract across journal recovery', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-path-mode-'));
  try {
    const first = await createMediaStore({
      dataDir,
      projectEntry: async () => {},
      scheduleReconcile: () => {},
      assertDraftOwner: () => 'local-test',
    });
    const created = await first.createDraft({
      sessionId: 'session-path', provider: 'claude', mode: 'path', requestId: 'path-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    assert.equal(created.mode, 'path');
    const attached = await first.setDraftState({
      sessionId: 'session-path', attachmentId: created.attachmentId,
      expectedRevision: created.revision, state: 'attached',
    });
    assert.equal(attached.deliveryConfirmed, false);
    assert.equal(attached.legacyUnconfirmed, false);
    await first.close();

    const recovered = await createMediaStore({
      dataDir,
      projectEntry: async () => {},
      scheduleReconcile: () => {},
      assertDraftOwner: () => 'local-test',
    });
    try {
      const [restored] = await recovered.listDrafts('session-path');
      assert.equal(restored.mode, 'path');
      assert.equal(restored.legacyUnconfirmed, false);
    } finally {
      await recovered.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('terminal draft operations await asynchronous ownership resolution before touching draft state', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-owner-'));
  let releaseOwner;
  const ownerGate = new Promise(resolve => { releaseOwner = resolve; });
  const asserted = [];
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => {},
    assertDraftOwner: async sessionId => {
      asserted.push(sessionId);
      await ownerGate;
      return 'async-owner';
    },
  });
  try {
    let settled = false;
    const create = store.createDraft({
      sessionId: 'session-async-owner', provider: 'claude', ordinal: 1,
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    }).then(result => {
      settled = true;
      return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.deepEqual(asserted, ['session-async-owner']);

    releaseOwner();
    const created = await create;
    assert.equal(created.ownerHostId, 'async-owner');
    assert.equal((await store.getDraftInternal('session-async-owner', created.attachmentId)).attachmentId,
      created.attachmentId);
    assert.equal((await store.listDrafts('session-async-owner')).length, 1);
    assert.equal((await store.getDraftContent('session-async-owner', created.attachmentId)).buffer.equals(PNG), true);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('draft edits publish immutable working revisions only after the journal is durable', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-revisions-'));
  let releaseApply;
  const applyGate = new Promise(resolve => { releaseApply = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      if (entry.kind === 'terminal-draft-apply') await applyGate;
      return {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'draft-revision-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.flush();
    const original = (await store.getDraftInternal('session-1', created.attachmentId)).workingPath;
    const replacement = Buffer.concat([PNG, Buffer.from([1, 2, 3, 4])]);
    const applied = await store.applyDraft({
      sessionId: 'session-1', attachmentId: created.attachmentId, expectedRevision: 1,
      filename: 'edited.png', mimeType: 'image/png', buffer: replacement,
    });
    const current = (await store.getDraftInternal('session-1', created.attachmentId)).workingPath;
    assert.notEqual(current, original);
    assert.equal(fs.readFileSync(original).equals(PNG), true, 'pre-journal revision remains intact');
    assert.equal(fs.readFileSync(current).equals(replacement), true);
    assert.equal(applied.revision, 2);
    releaseApply();
    await store.flush();
    assert.equal(fs.existsSync(original), false, 'old working revision is removed only after projection');
  } finally {
    releaseApply?.();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pending terminal draft is reconstructed from journal after restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-restart-'));
  try {
    const first = await createMediaStore({
      dataDir,
      projectEntry: async () => {},
      scheduleReconcile: () => {},
      assertDraftOwner: () => 'local-test',
    });
    const created = await first.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'draft-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await first.close();

    const second = await createMediaStore({
      dataDir,
      projectEntry: async () => {},
      scheduleReconcile: () => {},
      assertDraftOwner: () => 'local-test',
    });
    assert.equal((await second.listDrafts('session-1'))[0].attachmentId, created.attachmentId);
    const deduped = await second.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'draft-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    assert.equal(deduped.attachmentId, created.attachmentId);
    await second.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cross-boot replay keeps the newest draft revision and the original creation idempotency hash', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-draft-cross-boot-'));
  const replacement = Buffer.concat([PNG, Buffer.from([5, 6, 7, 8])]);
  try {
    const first = await createMediaStore({
      dataDir, bootId: 'z-create', now: () => 1_000,
      projectEntry: async () => {}, scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
    });
    const created = await first.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'draft-cross-boot',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await first.close();

    const second = await createMediaStore({
      dataDir, bootId: 'a-apply', now: () => 1_000,
      projectEntry: async () => {}, scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
    });
    await second.applyDraft({
      sessionId: 'session-1', attachmentId: created.attachmentId, expectedRevision: 1,
      filename: 'edited.png', mimeType: 'image/png', buffer: replacement,
    });
    await second.close();

    const recovered = await createMediaStore({
      dataDir, bootId: 'observer', now: () => 1_000,
      projectEntry: async () => {}, scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
    });
    assert.equal((await recovered.listDrafts('session-1'))[0].revision, 2);
    assert.equal((await recovered.getDraftContent('session-1', created.attachmentId)).buffer.equals(replacement), true);
    const retriedCreate = await recovered.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'draft-cross-boot',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    assert.equal(retriedCreate.attachmentId, created.attachmentId);
    assert.equal(retriedCreate.revision, 2);
    await recovered.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('terminal delivery lifecycle stays journal-first and preserves attempt fencing', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-delivery-'));
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => {},
    scheduleReconcile: () => {},
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'delivery-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    const internal = await store.getDraftInternal('session-1', created.attachmentId);
    assert.equal(fs.readFileSync(internal.workingPath).equals(PNG), true);
    assert.equal(fs.readFileSync(internal.currentPath).equals(PNG), true);
    assert.equal(path.dirname(internal.currentPath), path.join(dataDir, 'images'));
    assert.equal(internal.filename, path.basename(internal.currentPath));

    await assert.rejects(store.completeDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-1', outcome: 'attached', expectedRevision: 1,
    }), error => error?.code === 'CTM_DRAFT_DELIVERY_SUPERSEDED');

    const pending = await store.beginDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-1', expectedRevision: 1,
    });
    assert.equal(pending.state, 'delivery_pending');
    assert.equal((await store.beginDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-1', expectedRevision: 1,
    })).state, 'delivery_pending');

    await assert.rejects(store.beginDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-2', expectedRevision: 1,
    }), error => error?.code === 'CTM_DRAFT_DELIVERY_IN_FLIGHT');
    assert.equal((await store.listDrafts('session-1'))[0].deliveryAttemptId, 'attempt-1');

    const superseded = await store.beginDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-2', expectedRevision: 1, supersedeAttemptId: 'attempt-1',
    });
    assert.equal(superseded.state, 'delivery_pending');

    await assert.rejects(store.completeDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-1', outcome: 'attached', expectedRevision: 1,
    }), error => error?.code === 'CTM_DRAFT_DELIVERY_SUPERSEDED');

    const attached = await store.completeDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-2', outcome: 'attached', providerOrdinal: 2, expectedRevision: 1,
    });
    assert.equal(attached.state, 'attached');
    assert.equal(attached.ordinal, 2);
    assert.equal(attached.deliveryConfirmed, true);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// FAKE: the drain retry timer is a global setTimeout (lib/media-store.js retryTimer), the
// escalation threshold reads the journal's injected `now` (lib/media-journal.js), and every
// background pass goes through the injected scheduleReconcile. The tests run each scheduled
// pass explicitly, so "the retry timer fired" is observed synchronously after tick().
function shedDeferred() {
  const error = new Error('background projection deferred');
  error.code = 'CTM_LOAD_PRESSURE_DEFERRED';
  return error;
}

async function runScheduledPass(store, reconciles, label) {
  assert.equal(reconciles.length, 1, `${label}: exactly one background pass is scheduled`);
  reconciles.shift()();
  await waitFor(() => !store.getStatus().reconciling, { intervalMs: 5, setTimeoutFn: realSetTimeout, label });
}

test('lag-aware escalation drains a shed-starved backlog without any projection waiter', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-escalate-'));
  const projected = [];
  const reconciles = [];
  let clock = 1_000_000;
  const store = await createMediaStore({
    dataDir,
    now: () => clock,
    drainEscalateMs: 1000,
    drainDeferRetryMs: 300,
    scheduleReconcile: fn => { reconciles.push(fn); },
    projectEntry: async (entry, projection) => {
      if (!projection.urgent) throw shedDeferred();
      projected.push(entry.attachmentId);
      return {};
    },
  });
  try {
    await runScheduledPass(store, reconciles, 'initial empty pass');
    await store.saveImage({
      buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: 'escalate-1',
    });
    await runScheduledPass(store, reconciles, 'first background pass (shed)');
    assert.equal(store.getStatus().journal.backlog, 1);
    assert.equal(projected.length, 0);

    // The entry ages past drainEscalateMs; the fixed shed retry timer fires the next pass.
    clock += 1000;
    t.mock.timers.tick(300);
    await runScheduledPass(store, reconciles, 'retry pass after the defer interval (escalated)');

    const status = store.getStatus();
    assert.equal(status.journal.backlog, 0, 'lag-aware escalation must drain the backlog without any projection waiter');
    assert.equal(projected.length, 1);
    assert.ok(status.deferredCount > 0, 'deferredCount must record the pre-escalation shed rejections');
    assert.equal(status.lastError, '', 'lastError must clear once the escalated pass succeeds');
    assert.equal(status.escalated, true);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('kill switch: disabling escalation preserves the old shed-starvation behavior', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-escalate-killswitch-'));
  const reconciles = [];
  let clock = 1_000_000;
  const store = await createMediaStore({
    dataDir,
    now: () => clock,
    drainEscalateEnabled: false,
    drainEscalateMs: 1000,
    drainDeferRetryMs: 100,
    scheduleReconcile: fn => { reconciles.push(fn); },
    projectEntry: async (entry, projection) => {
      if (!projection.urgent) throw shedDeferred();
      return {};
    },
  });
  try {
    await runScheduledPass(store, reconciles, 'initial empty pass');
    await store.saveImage({
      buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: 'escalate-killswitch-1',
    });
    await runScheduledPass(store, reconciles, 'first background pass (shed)');
    // Absence proof with a fake clock: the entry is far past drainEscalateMs and the
    // retry pass has run to completion, yet nothing escalated.
    clock += 10_000;
    t.mock.timers.tick(100);
    await runScheduledPass(store, reconciles, 'retry pass well past the escalation threshold');
    const status = store.getStatus();
    assert.equal(status.journal.backlog, 1, 'without escalation the drain must stay stuck (old behavior), proving the kill switch');
    assert.ok(status.deferredCount >= 1);
    assert.equal(status.escalated, false);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('shed rejections retry at the fixed deferred interval, not exponential backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-defer-pacing-'));
  const attemptTimestamps = [];
  const reconciles = [];
  let succeedNext = false;
  const store = await createMediaStore({
    dataDir,
    drainDeferRetryMs: 100,
    scheduleReconcile: fn => { reconciles.push(fn); },
    projectEntry: async () => {
      attemptTimestamps.push(Date.now());
      if (!succeedNext) throw shedDeferred();
      return {};
    },
  });
  try {
    await runScheduledPass(store, reconciles, 'initial empty pass');
    await store.saveImage({
      buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: 'defer-pacing-1',
    });
    await runScheduledPass(store, reconciles, 'deferred attempt #1');
    // Each retry must be armed at exactly the fixed 100 ms defer interval: exponential backoff
    // (100, 200, 400, ...) would leave nothing scheduled after the second 100 ms tick.
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      t.mock.timers.tick(100);
      // eslint-disable-next-line no-await-in-loop
      await runScheduledPass(store, reconciles, `deferred attempt #${attempt}`);
    }
    assert.equal(attemptTimestamps.length, 4, 'expected several deferred retries');
    succeedNext = true;
    t.mock.timers.tick(100);
    await runScheduledPass(store, reconciles, 'successful retry');
    assert.equal(store.getStatus().journal.backlog, 0);
    for (let index = 1; index < 4; index += 1) {
      const gap = attemptTimestamps[index] - attemptTimestamps[index - 1];
      assert.equal(gap, 100, `retry gap ${gap}ms should be the fixed 100ms defer interval, not exponential backoff`);
    }
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('onDrainProgress fires after a pass applies entries and lastDrainAt/lastDrainApplied populate', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-drain-progress-'));
  let calls = 0;
  const store = await createMediaStore({
    dataDir,
    onDrainProgress: () => { calls += 1; },
    projectEntry: async () => ({}),
  });
  try {
    await store.saveImage({
      buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: 'drain-progress-1',
    });
    await store.flush();
    assert.ok(calls >= 1, 'onDrainProgress must fire after a successful pass applies entries');
    const status = store.getStatus();
    assert.ok(status.lastDrainAt > 0);
    assert.equal(status.lastDrainApplied, 1);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a throwing onDrainProgress hook can never break the drain', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-store-drain-progress-throws-'));
  const store = await createMediaStore({
    dataDir,
    onDrainProgress: () => { throw new Error('hook exploded'); },
    projectEntry: async () => ({}),
  });
  try {
    await store.saveImage({
      buffer: PNG, filename: 'paste.png', mimeType: 'image/png', requestId: 'drain-progress-throws-1',
    });
    const result = await store.flush();
    assert.equal(result.remaining, 0);
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('terminal delivery accepts a late acknowledgement for the same failed attempt', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-late-ack-'));
  const store = await createMediaStore({
    dataDir,
    projectEntry: async () => {},
    scheduleReconcile: () => {},
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-1', provider: 'codex', requestId: 'late-ack-1',
      filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.beginDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-late', expectedRevision: created.revision,
    });
    await store.completeDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-late', outcome: 'failed', expectedRevision: created.revision,
      reason: 'Provider composer was cleared before the image was confirmed',
    });
    const attached = await store.completeDraftDelivery({
      sessionId: 'session-1', attachmentId: created.attachmentId,
      attemptId: 'attempt-late', outcome: 'attached', providerOrdinal: 7,
      expectedRevision: created.revision,
    });
    assert.equal(attached.state, 'attached');
    assert.equal(attached.ordinal, 7);
    assert.equal(attached.deliveryConfirmed, true);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cancelDraftRequest tombstones the idempotency key so a cancelled upload never leaves a draft', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-cancel-request-'));
  const store = await createMediaStore({
    dataDir, projectEntry: async () => {}, scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
  });
  const upload = requestId => ({
    sessionId: 'session-1', provider: 'codex', requestId, filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
  });
  const managedFiles = () => ['images', 'terminal-drafts'].flatMap(dir => {
    const full = path.join(dataDir, dir);
    return fs.existsSync(full) ? fs.readdirSync(full).map(name => `${dir}/${name}`) : [];
  }).sort();
  try {
    // (a) cancel before create: the create is refused and writes no blob or working file.
    const before = managedFiles();
    assert.equal(await store.cancelDraftRequest({ sessionId: 'session-1', requestId: 'req-a' }), null);
    await assert.rejects(store.createDraft(upload('req-a')), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    assert.deepEqual(await store.listDrafts('session-1'), []);
    assert.deepEqual(managedFiles(), before);

    // (b) create, then cancel: cancel hands back the draft so the caller can orphan and purge it.
    const created = await store.createDraft(upload('req-b'));
    const cancelled = await store.cancelDraftRequest({ sessionId: 'session-1', requestId: 'req-b' });
    assert.equal(cancelled.attachmentId, created.attachmentId);

    // (c) create started but not awaited, then cancel: never a resolved create with a null cancel.
    const racing = store.createDraft(upload('req-c'));
    const racingCancel = store.cancelDraftRequest({ sessionId: 'session-1', requestId: 'req-c' });
    const [createOutcome, cancelOutcome] = await Promise.allSettled([racing, racingCancel]);
    assert.equal(cancelOutcome.status, 'fulfilled');
    if (createOutcome.status === 'rejected') {
      assert.equal(createOutcome.reason.code, 'CTM_DRAFT_REQUEST_CANCELLED');
      assert.equal(cancelOutcome.value, null);
    } else {
      assert.equal(cancelOutcome.value.attachmentId, createOutcome.value.attachmentId);
    }

    // (d) a different request id is unaffected.
    assert.equal((await store.createDraft(upload('req-d'))).state, 'ready');
    // A cancel needs a request id.
    await assert.rejects(store.cancelDraftRequest({ sessionId: 'session-1', requestId: '' }),
      { code: 'CTM_DRAFT_IDENTITY_INVALID' });

    // (e) acknowledged cancellations remain effective beyond the former 1024-marker cap.
    for (let index = 0; index < 1100; index++) {
      await store.cancelDraftRequest({ sessionId: 'session-cap', requestId: `cap-${index}` });
    }
    await assert.rejects(store.createDraft({ ...upload('cap-1099'), sessionId: 'session-cap' }),
      { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    await assert.rejects(store.createDraft({ ...upload('cap-76'), sessionId: 'session-cap' }),
      { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    const capOutcomes = await Promise.allSettled(['cap-75', 'cap-0'].map(requestId =>
      assert.rejects(store.createDraft({ ...upload(requestId), sessionId: 'session-cap' }),
        { code: 'CTM_DRAFT_REQUEST_CANCELLED' })));
    for (const outcome of capOutcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cancelDraftRequest survives closing and reopening the store before any draft is created', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-cancel-request-restart-'));
  const options = {
    dataDir, projectEntry: async () => {}, scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
  };
  const identity = { sessionId: 'session-restart', requestId: 'never-created' };
  let first;
  let reopened;
  try {
    first = await createMediaStore(options);
    assert.equal(await first.cancelDraftRequest(identity), null);
    assert.deepEqual(await first.listDrafts(identity.sessionId), []);
    await first.close();
    first = null;

    reopened = await createMediaStore(options);
    await assert.rejects(reopened.createDraft({
      ...identity, provider: 'codex', filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    }), { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    assert.deepEqual(await reopened.listDrafts(identity.sessionId), []);
  } finally {
    try { if (first) await first.close(); }
    finally {
      try { if (reopened) await reopened.close(); }
      finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
    }
  }
});

test('cancelDraftRequest is scoped to the session for the same request and image content', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-cancel-request-session-'));
  let store;
  try {
    store = await createMediaStore({
      dataDir, projectEntry: async () => {}, scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
    });
    const upload = {
      provider: 'codex', requestId: 'request-X', filename: 'paste.png', mimeType: 'image/png', buffer: PNG,
    };
    assert.equal(await store.cancelDraftRequest({ sessionId: 'session-A', requestId: upload.requestId }), null);
    await assert.rejects(store.createDraft({ ...upload, sessionId: 'session-A' }),
      { code: 'CTM_DRAFT_REQUEST_CANCELLED' });
    const created = await store.createDraft({ ...upload, sessionId: 'session-B' });
    assert.equal(created.sessionId, 'session-B');
    assert.equal(created.clientRequestId, upload.requestId);
    assert.equal(created.provider, upload.provider);
    assert.equal(created.state, 'ready');
    assert.deepEqual(await store.listDrafts('session-A'), []);
    assert.deepEqual(await store.listDrafts('session-B'), [created]);
    const content = await store.getDraftContent('session-B', created.attachmentId);
    assert.deepEqual(content.buffer, PNG);
    assert.equal(content.etag, created.etag);
  } finally {
    try { if (store) await store.close(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

// Regressions for the durable image-draft lifecycle. The store is the ONE lifecycle version allocator: create starts at 1, every changed
// mutation advances exactly one, idempotent no-ops keep the version, invalid/overflowing versions
// fail before the journal append, observed acknowledgement fields are distinct and durable, permanent
// purge markers exclude an id from recovery, and session retirement fences new deliveries.

function seededDraft(dataDir, overrides = {}) {
  return {
    attachmentId: 'att-seed', sessionId: 'session-seed', ownerHostId: 'local-test', provider: 'codex',
    mode: 'token', ordinal: 1, providerOrdinal: null, providerLabel: '', stateVersion: 1, revision: 1,
    state: 'ready', clientRequestId: '', deliveryAttemptId: '', stateReason: '', deliveryConfirmedAt: '',
    submittedInputId: '', mimeType: 'image/png',
    workingPath: path.join(dataDir, 'terminal-drafts', 'att-seed-r1.png'),
    currentFilename: 'seed.png', currentPath: path.join(dataDir, 'images', 'seed.png'), currentHash: 'seed',
    createdAt: '2026-10-14T10:00:00.000Z', updatedAt: '2026-10-14T10:00:00.000Z',
    ...overrides,
  };
}

test('draft lifecycle version starts at 1 and advances once per changed mutation', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-state-version-'));
  const store = await createMediaStore({
    dataDir, projectEntry: async () => ({}), scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-version', provider: 'codex', ordinal: 1, requestId: 'version-1',
      filename: 'version.png', mimeType: 'image/png', buffer: PNG,
    });
    assert.equal(created.stateVersion, 1);
    assert.equal(created.providerOrdinal, null);
    assert.equal(created.providerLabel, '');

    const pending = await store.beginDraftDelivery({
      sessionId: 'session-version', attachmentId: created.attachmentId, attemptId: 'attempt-1',
      expectedRevision: 1,
    });
    assert.equal(pending.stateVersion, 2);

    // Idempotent no-ops keep the version AND append nothing.
    const repeatBegin = await store.beginDraftDelivery({
      sessionId: 'session-version', attachmentId: created.attachmentId, attemptId: 'attempt-1',
      expectedRevision: 1,
    });
    assert.equal(repeatBegin.stateVersion, 2);
    const noopState = await store.setDraftState({
      sessionId: 'session-version', attachmentId: created.attachmentId, state: 'delivery_pending',
      attemptId: 'attempt-1', expectedRevision: 1,
    });
    assert.equal(noopState.stateVersion, 2);

    const attached = await store.completeDraftDelivery({
      sessionId: 'session-version', attachmentId: created.attachmentId, attemptId: 'attempt-1',
      outcome: 'attached', expectedRevision: 1, providerOrdinal: 11, providerLabel: '11',
    });
    assert.equal(attached.stateVersion, 3);
    assert.equal(attached.ordinal, 11, 'the legacy ordinal mapping is preserved');
    assert.equal(attached.providerOrdinal, 11);
    assert.equal(attached.providerLabel, '11');
    assert.equal((await store.getDraftInternal('session-version', created.attachmentId)).providerOrdinal, 11);

    // An edit advances the version too, and a no-op replay of the same outcome stays put.
    const edited = await store.applyDraft({
      sessionId: 'session-version', attachmentId: created.attachmentId, expectedRevision: 1,
      filename: 'version.png', mimeType: 'image/png', buffer: PNG,
    });
    assert.equal(edited.stateVersion, 4);
    assert.equal(edited.ordinal, 11);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('observed acknowledgement fields survive a store restart and stay null for unobserved records', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-observed-reload-'));
  let store = await createMediaStore({
    dataDir, projectEntry: async () => ({}), scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-observed', provider: 'claude', ordinal: 2, requestId: 'observed-1',
      filename: 'observed.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.beginDraftDelivery({
      sessionId: 'session-observed', attachmentId: created.attachmentId, attemptId: 'attempt-obs', expectedRevision: 1,
    });
    await store.completeDraftDelivery({
      sessionId: 'session-observed', attachmentId: created.attachmentId, attemptId: 'attempt-obs',
      outcome: 'attached', expectedRevision: 1, providerOrdinal: 11, providerLabel: '11',
    });
    const unobserved = await store.createDraft({
      sessionId: 'session-observed', provider: 'claude', ordinal: 5, requestId: 'observed-2',
      filename: 'unobserved.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.beginDraftDelivery({
      sessionId: 'session-observed', attachmentId: unobserved.attachmentId, attemptId: 'attempt-none',
      expectedRevision: 1,
    });
    await store.completeDraftDelivery({
      sessionId: 'session-observed', attachmentId: unobserved.attachmentId, attemptId: 'attempt-none',
      outcome: 'attached', expectedRevision: 1,
    });
    await store.close(); store = null;
    // Replay the journal without SQL: the highest lifecycle version must win for each attachment.
    store = await createMediaStore({
      dataDir, projectEntry: async () => ({}), scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
    });
    const reloaded = await store.listDrafts('session-observed');
    const observed = reloaded.find(item => item.attachmentId === created.attachmentId);
    assert.equal(observed.ordinal, 11);
    assert.equal(observed.providerOrdinal, 11);
    assert.equal(observed.providerLabel, '11');
    assert.equal(observed.stateVersion, 3);
    const missing = reloaded.find(item => item.attachmentId === unobserved.attachmentId);
    assert.equal(missing.ordinal, 5, 'the staging ordinal is not promoted to observed evidence');
    assert.equal(missing.providerOrdinal, null);
    assert.equal(missing.providerLabel, '');
  } finally {
    try { if (store) await store.close(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test('an invalid or overflowing lifecycle version fails before the journal append', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-version-bounds-'));
  const store = await createMediaStore({
    dataDir,
    loadDrafts: () => [
      seededDraft(dataDir, { attachmentId: 'att-max', sessionId: 'session-bounds', stateVersion: Number.MAX_SAFE_INTEGER }),
      seededDraft(dataDir, { attachmentId: 'att-nan', sessionId: 'session-bounds', stateVersion: 'not-a-version' }),
    ],
    projectEntry: async () => ({}), scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
  });
  try {
    await assert.rejects(
      store.setDraftState({ sessionId: 'session-bounds', attachmentId: 'att-max', state: 'frozen' }),
      error => error?.code === 'CTM_DRAFT_STATE_VERSION_OVERFLOW',
    );
    await assert.rejects(
      store.setDraftState({ sessionId: 'session-bounds', attachmentId: 'att-nan', state: 'frozen' }),
      error => error?.code === 'CTM_DRAFT_STATE_VERSION_INVALID',
    );
    // The failure happens BEFORE any journal append, so no mutation receipt/version claim exists.
    assert.equal(store.getStatus().journal.backlog, 0);
    assert.equal((await store.listDrafts('session-bounds')).every(item => item.state === 'ready'), true);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a permanent purge marker excludes the id from recovery and rejects reuse', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-purge-exclusion-'));
  const journal = await createMediaJournal({ dir: path.join(dataDir, 'media-journal'), bootId: 'purge-boot' });
  await journal.append({
    v: 1, kind: 'terminal-draft-create', attachmentId: 'att-purged', revision: 1,
    draft: seededDraft(dataDir, { attachmentId: 'att-purged', sessionId: 'session-purged' }),
  });
  await journal.close();
  const store = await createMediaStore({
    dataDir,
    loadDrafts: () => [seededDraft(dataDir, { attachmentId: 'att-purged', sessionId: 'session-purged' })],
    loadPurgedDraftIds: () => ['att-purged'],
    projectEntry: async () => ({}), scheduleReconcile: () => {}, assertDraftOwner: () => 'local-test',
  });
  try {
    assert.deepEqual(await store.listDrafts('session-purged'), [],
      'a purged id is excluded before rememberDraft merges the pending journal record');
    await assert.rejects(store.createDraft({
      sessionId: 'session-purged', attachmentId: 'att-purged', provider: 'codex', requestId: 'reuse-1',
      filename: 'reuse.png', mimeType: 'image/png', buffer: PNG,
    }), error => error?.code === 'CTM_DRAFT_PURGED');
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The other half of this fence — `reopenSessionDrafts` lowering it for a NEW run of the same id, and
// the two server call sites — is in tests-integration/image-draft-fence-revived-session.test.js
// The other half of the fence. It lives there, not here, because
// this file is at its freeze ceiling (lint/file-size-freeze.json: frozen files only shrink).
test('session retirement fences new deliveries and serializes orphaning through the store', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-retire-fence-'));
  const projected = [];
  let releaseOrphan = () => {};
  const orphanGate = new Promise(resolve => { releaseOrphan = resolve; });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      projected.push(`${entry.kind}:${entry.draft?.state || ''}`);
      if (entry.draft?.state === 'orphaned') await orphanGate;
      return {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-retire', provider: 'codex', ordinal: 1, requestId: 'retire-1',
      filename: 'retire.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.beginDraftDelivery({
      sessionId: 'session-retire', attachmentId: created.attachmentId, attemptId: 'attempt-retire',
      expectedRevision: 1,
    });
    await store.flush();
    let settled = false;
    const orphaning = store.orphanSessionDrafts('session-retire').then(result => { settled = true; return result; });
    await waitFor(() => projected.includes('terminal-draft-state:orphaned'), { label: 'orphan projection started' });
    assert.equal(settled, false, 'retirement awaits its committed projection');
    assert.equal(store.isSessionRetiring('session-retire'), true);
    await assert.rejects(store.beginDraftDelivery({
      sessionId: 'session-retire', attachmentId: created.attachmentId, attemptId: 'attempt-late',
      expectedRevision: 1,
    }), error => error?.code === 'CTM_DRAFT_SESSION_RETIRING');
    await assert.rejects(store.createDraft({
      sessionId: 'session-retire', provider: 'codex', requestId: 'retire-late',
      filename: 'late.png', mimeType: 'image/png', buffer: PNG,
    }), error => error?.code === 'CTM_DRAFT_SESSION_RETIRING');
    releaseOrphan();
    const retirement = await orphaning;
    assert.deepEqual(retirement.orphaned, [created.attachmentId]);
    assert.equal(retirement.sessionId, 'session-retire');
    assert.deepEqual(await store.listDrafts('session-retire'), []);
  } finally {
    releaseOrphan();
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a failed journal projection produces no successful mutation receipt', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-projection-failure-'));
  const failure = Object.assign(new Error('injected projector failure'), { code: 'CTM_MEDIA_PROJECTION_INJECTED' });
  const store = await createMediaStore({
    dataDir,
    projectEntry: async entry => {
      if (entry.draft?.state === 'frozen') throw failure;
      return {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const created = await store.createDraft({
      sessionId: 'session-failure', provider: 'codex', requestId: 'failure-1',
      filename: 'failure.png', mimeType: 'image/png', buffer: PNG,
    });
    await store.flush();
    await assert.rejects(store.setDraftState({
      sessionId: 'session-failure', attachmentId: created.attachmentId, expectedRevision: created.revision,
      state: 'frozen', submittedInputId: 'submit-failure', awaitProjection: true,
    }), error => error === failure);
    // The mutation is NOT claimed applied: its journal record is still pending for a later drain.
    assert.equal(store.getStatus().journal.backlog, 1);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('boot normalizes verified owner lineage as one journaled mutation before the store is exposed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-lineage-boot-'));
  const projected = [];
  const store = await createMediaStore({
    dataDir,
    loadDrafts: () => [
      seededDraft(dataDir, { attachmentId: 'att-lineage', sessionId: 'session-lineage', ownerHostId: 'stale-owner', stateVersion: 2 }),
      seededDraft(dataDir, { attachmentId: 'att-other', sessionId: 'session-lineage', ownerHostId: 'other-host', stateVersion: 2 }),
    ],
    currentOwnerId: 'current-owner',
    isSameOwnerLineage: (candidate, current) => candidate === 'stale-owner' && current === 'current-owner',
    projectEntry: async entry => {
      projected.push(`${entry.kind}:${entry.draft.ownerHostId}:${entry.draft.stateVersion}`);
      return {};
    },
    assertDraftOwner: () => 'local-test',
  });
  try {
    const drafts = await store.listDrafts('session-lineage');
    const rewritten = drafts.find(item => item.attachmentId === 'att-lineage');
    assert.equal(rewritten.ownerHostId, 'current-owner');
    assert.equal(rewritten.stateVersion, 3, 'normalization advanced the lifecycle version exactly once');
    assert.equal(drafts.find(item => item.attachmentId === 'att-other').ownerHostId, 'other-host',
      'an unrelated owner id is never normalized');
    assert.deepEqual(projected, ['terminal-draft-state:current-owner:3'],
      'exactly one journaled mutation, awaited before the store was exposed');
    await store.flush();
    assert.equal(store.getStatus().journal.backlog, 0);
  } finally {
    await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function readJournalEntries(dataDir) {
  const dir = path.join(dataDir, 'media-journal');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => /^journal-.*\.jsonl$/.test(name))
    .flatMap(name => fs.readFileSync(path.join(dir, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line)));
}

function readyDraftItem(dataDir, overrides = {}) {
  return {
    attachmentId: 'att-version', sessionId: 'session-version', ownerHostId: 'owner', provider: 'codex',
    mode: 'token', ordinal: 0, providerOrdinal: null, providerLabel: '', stateVersion: 1, revision: 1,
    state: 'ready', clientRequestId: '', deliveryAttemptId: '', stateReason: '', deliveryConfirmedAt: '',
    submittedInputId: '', mimeType: 'image/png',
    workingPath: path.join(dataDir, 'terminal-drafts', 'att-version-r1.png'),
    currentFilename: 'hash-1.png', currentHash: 'hash-1',
    createdAt: '2026-10-14T10:00:00.000Z', updatedAt: '2026-10-14T10:00:00.000Z',
    ...overrides,
  };
}

test('review finding 1: a higher lifecycle version is adopted immediately and an equal-version conflict is diagnosed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-lifecycle-version-'));
  let store = null;
  try {
    store = await createMediaStore({
      dataDir, bootId: 'lifecycle-version-boot',
      loadUploadRequests: async () => [],
      projectEntry: async () => ({ applied: true }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
      loadDrafts: async () => [
        // v2 claims a HIGHER content revision and a LATER timestamp …
        readyDraftItem(dataDir, { stateVersion: 2, revision: 5, updatedAt: '2026-10-14T12:00:00.000Z' }),
        // … but v3 is the newer LIFECYCLE record: it must win regardless of revision/timestamp.
        readyDraftItem(dataDir, { stateVersion: 3, revision: 1, state: 'attached', deliveryAttemptId: 'attempt-3' }),
        readyDraftItem(dataDir, { attachmentId: 'att-conflict', stateVersion: 4, state: 'ready' }),
        readyDraftItem(dataDir, { attachmentId: 'att-conflict', stateVersion: 4, state: 'orphaned' }),
      ],
    });
    await store.flush();
    const winner = await store.getDraftInternal('session-version', 'att-version');
    assert.equal(winner.stateVersion, 3, 'the highest lifecycle version wins over a higher content revision');
    assert.equal(winner.revision, 1);
    assert.equal(winner.state, 'attached');

    const conflicts = store.getDraftVersionConflicts();
    assert.equal(conflicts.length, 1, 'an equal explicit version with different canonical content is diagnosed, never dropped');
    assert.equal(conflicts[0].attachmentId, 'att-conflict');
    assert.equal(conflicts[0].stateVersion, 4);
    assert.deepEqual(conflicts[0].fields, ['state'],
      'the diagnosis names the canonical fields from the shared complete projection');
    const first = await store.getDraftInternal('session-version', 'att-conflict');
    assert.equal(first.state, 'ready', 'an equal version is never arbitrated, so the first record stands');
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 1: a public allowRetiring flag cannot bypass the fence and own retirement commits exactly once', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-public-fence-'));
  let store = null;
  try {
    store = await createMediaStore({
      dataDir, bootId: 'public-fence-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [readyDraftItem(dataDir, { sessionId: 'session-public-fence' })],
      projectEntry: async () => ({ applied: true }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
    });
    const retirement = store.orphanSessionDrafts('session-public-fence');
    assert.equal(store.isSessionRetiring('session-public-fence'), true, 'the fence is set synchronously');
    // A JSON/HTTP body can only carry the string flag — it must not reach the internal bypass.
    await assert.rejects(store.setDraftState({
      sessionId: 'session-public-fence', attachmentId: 'att-version', state: 'frozen',
      expectedRevision: 1, allowRetiring: true,
    }), { code: 'CTM_DRAFT_SESSION_RETIRING' },
    'public allowRetiring:true must remain rejected while the session is retiring');
    await assert.rejects(store.createDraft({
      sessionId: 'session-public-fence', provider: 'codex', allowRetiring: true,
      buffer: PNG, mimeType: 'image/png', filename: 'bypass.png',
    }), { code: 'CTM_DRAFT_SESSION_RETIRING' });

    const retired = await retirement;
    assert.deepEqual(retired.orphaned, ['att-version'], 'the store owns its own retirement');
    const orphaned = await store.getDraftInternal('session-public-fence', 'att-version');
    assert.equal(orphaned.state, 'orphaned');
    assert.equal(orphaned.stateVersion, 2, 'own retirement allocates exactly one lifecycle version');
    const orphanEntries = readJournalEntries(dataDir)
      .filter(entry => entry.kind === 'terminal-draft-state' && entry.draft?.state === 'orphaned');
    assert.equal(orphanEntries.length, 1, 'own retirement commits exactly one journaled mutation');
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 4: an admitted edit that spans a permanent deletion is rejected and never resurrected', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-purge-race-'));
  let store = null;
  try {
    let hold = true;
    let releaseOwner = null;
    const gate = new Promise(resolve => { releaseOwner = resolve; });
    store = await createMediaStore({
      dataDir, bootId: 'purge-race-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [readyDraftItem(dataDir, { sessionId: 'session-race' })],
      projectEntry: async () => ({ applied: true }),
      assertDraftOwner: async () => {
        if (hold) { hold = false; await gate; }
        return 'owner';
      },
      scheduleReconcile: fn => setImmediate(fn),
    });
    const editing = store.applyDraft({
      sessionId: 'session-race', attachmentId: 'att-version', expectedRevision: 1,
      filename: 'r2.png', mimeType: 'image/png', buffer: PNG,
    }).then(() => 'resolved', error => error.code);
    await waitFor(() => hold === false, { intervalMs: 5, label: 'edit admitted and held' });

    // A permanent deletion lands while the edit is between its pre-check and its commit.
    store.notePurgedAttachmentIds(['att-version']);
    releaseOwner();

    assert.equal(await editing, 'CTM_DRAFT_PURGED',
      'the tombstone is re-checked after the blob/file work, before the append and the registry write');
    assert.equal(await store.getDraftInternal('session-race', 'att-version'), null,
      'the in-flight edit must not resurrect the purged row');
    assert.deepEqual(store.draftRegistrySnapshot(), []);
    assert.equal(readJournalEntries(dataDir).filter(entry => entry.kind === 'terminal-draft-apply').length, 0,
      'no journal entry may be published for a permanently deleted attachment');
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 5: an awaited projection that reports purged:true rejects the mutation before any reader sees success', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-purged-projection-'));
  let store = null;
  try {
    store = await createMediaStore({
      dataDir, bootId: 'purged-projection-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [readyDraftItem(dataDir, { sessionId: 'session-purged-replay' })],
      // What db.js's projector returns for a create/state replay of a permanently deleted id.
      projectEntry: async () => ({
        applied: false, duplicate: false, suppressed: true, purged: true, imageId: null, cleanupPaths: [],
      }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
    });
    let rejection = null;
    let registryAtCatch = 'unread';
    try {
      await store.setDraftState({
        sessionId: 'session-purged-replay', attachmentId: 'att-version', expectedRevision: 1,
        state: 'frozen', submittedInputId: 'submit-purged', awaitProjection: true,
      });
    } catch (error) {
      rejection = error;
      // Read the registry at the exact moment the awaited mutation observes the result: the
      // tombstone must already be applied, never applied afterwards.
      registryAtCatch = store.draftRegistrySnapshot().length;
    }
    assert.equal(rejection?.code, 'CTM_DRAFT_PURGED',
      'an awaited mutation whose projection reported purged:true must never resolve with a publicDraft');
    assert.equal(registryAtCatch, 0, 'the in-memory tombstone is applied BEFORE the waiter is settled');
    assert.equal(await store.getDraftInternal('session-purged-replay', 'att-version'), null);
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 6: a permanent-delete receipt observed during store preparation is applied before exposure', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-receipt-queue-'));
  let store = null;
  try {
    const { createMediaDraftPurgeReceipts } = require('../lib/media-draft-purge-receipts');
    const sandbox = { _mediaStore: null };
    const receipts = createMediaDraftPurgeReceipts({ getStore: () => sandbox._mediaStore });
    sandbox.__note = receipts.note;
    sandbox.__apply = receipts.apply;
    Object.defineProperty(sandbox, '__pending', { get: () => receipts.pendingIds() });

    store = await createMediaStore({
      dataDir, bootId: 'receipt-queue-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [readyDraftItem(dataDir, { sessionId: 'session-receipt' })],
      projectEntry: async () => ({ applied: true }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
    });

    // 1. The retention/direct-SQL receipt arrives while the store is still preparing: no live store
    //    yet, so it must be queued rather than dropped.
    sandbox.__note.call(null, ['att-version']);
    assert.deepEqual([...sandbox.__pending], ['att-version']);
    assert.equal(store.draftRegistrySnapshot().length, 1, 'the live fixture store has not been told yet');

    // 2. The preparation boundary applies the queued ids BEFORE exposure (server.js's .then).
    //    (spread into host-realm arrays: assert/strict compares prototypes across the VM realm)
    assert.deepEqual([...sandbox.__apply.call(null, store)], ['att-version']);
    assert.deepEqual([...sandbox.__pending], []);
    assert.deepEqual(store.draftRegistrySnapshot(), [],
      'the queued deletion is applied before any reader can observe the store');
    assert.equal(await store.getDraftInternal('session-receipt', 'att-version'), null);

    // 3. A later receipt goes straight to the live store, and re-applying an empty queue is a no-op.
    sandbox._mediaStore = store;
    sandbox.__note.call(null, ['att-version']);
    assert.deepEqual([...sandbox.__pending], []);
    assert.deepEqual([...sandbox.__apply.call(null, store)], []);

    // A forwarding failure must retain the durable deletion receipt and stop exposure.
    sandbox._mediaStore = null;
    sandbox.__note.call(null, ['att-forwarding-failure']);
    const failingStore = { notePurgedAttachmentIds() { throw new Error('receipt consumer rejected'); } };
    assert.throws(() => sandbox.__apply.call(null, failingStore), /receipt consumer rejected/);
    assert.deepEqual([...sandbox.__pending], ['att-forwarding-failure']);
    sandbox.__apply.call(null, store);
    assert.deepEqual([...sandbox.__pending], []);

  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 3: retirement drains an admitted create so no ready draft is committed after the acknowledgement', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-retire-race-'));
  let store = null;
  try {
    const events = [];
    let held = false;
    let releaseOwner = null;
    const gate = new Promise(resolve => { releaseOwner = resolve; });
    store = await createMediaStore({
      dataDir, bootId: 'retire-race-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [],
      projectEntry: async () => ({ applied: true }),
      lookupCancelledDraftRequest: async () => false,
      assertDraftOwner: async () => {
        if (!held) { held = true; await gate; }
        return 'owner';
      },
      scheduleReconcile: fn => setImmediate(fn),
    });
    const creating = store.createDraft({
      sessionId: 'session-retire', provider: 'codex', buffer: PNG, mimeType: 'image/png', filename: 'held.png',
    }).then(() => { events.push('create-resolved'); }, error => { events.push(`create-rejected:${error.code}`); });
    await waitFor(() => held, { intervalMs: 5, label: 'create admitted and held' });

    const retirement = store.orphanSessionDrafts('session-retire')
      .then(result => { events.push('retire-acked'); return result; });
    releaseOwner();
    const [, retired] = await Promise.all([creating, retirement]);

    assert.deepEqual(events, ['create-rejected:CTM_DRAFT_SESSION_RETIRING', 'retire-acked'],
      'retirement must not acknowledge before the admitted create settles');
    assert.deepEqual(retired.orphaned, []);
    assert.equal(store.isSessionRetiring('session-retire'), true);
    assert.equal(readJournalEntries(dataDir).filter(entry => entry.kind === 'terminal-draft-create').length, 0,
      'the fenced create must never append a ready draft');
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 4: a retirement during store preparation joins the preparation and orphans through the store lane', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-retire-join-'));
  let store = null;
  try {
    let releaseLoad = null;
    const loadGate = new Promise(resolve => { releaseLoad = resolve; });
    const preparation = createMediaStore({
      dataDir, bootId: 'retire-join-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => { await loadGate; return [readyDraftItem(dataDir, { sessionId: 'session-join' })]; },
      projectEntry: async () => ({ applied: true }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
    });
    // The server-side join under test (server.js _retireStartupTaskOnDbOwner awaits the in-flight
    // store preparation instead of falling through to the legacy SQL lane).
    const retirement = preparation.then(ready => ready.orphanSessionDrafts('session-join'));
    releaseLoad();
    store = await preparation;
    const retired = await retirement;

    assert.deepEqual(retired.orphaned, ['att-version']);
    const orphaned = await store.getDraftInternal('session-join', 'att-version');
    assert.equal(orphaned.state, 'orphaned');
    assert.equal(orphaned.stateVersion, 2, 'orphaning allocated exactly one lifecycle version');
    const journalKinds = readJournalEntries(dataDir).map(entry => `${entry.kind}:${entry.draft?.state}`);
    assert.ok(journalKinds.includes('terminal-draft-state:orphaned'),
      'the retirement mutation is journaled through the store owner, not written by the legacy SQL lane');
    assert.equal(journalKinds.filter(kind => kind === 'terminal-draft-state:orphaned').length, 1);
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('review finding 5: a runtime purge permanently invalidates the live registry id and rejects explicit reuse', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-purge-tombstone-'));
  let store = null;
  try {
    store = await createMediaStore({
      dataDir, bootId: 'purge-tombstone-boot',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [readyDraftItem(dataDir, { sessionId: 'session-tombstone', state: 'orphaned' })],
      projectEntry: async () => ({ applied: true, deleted: true }),
      assertDraftOwner: () => 'owner',
      scheduleReconcile: fn => setImmediate(fn),
    });
    assert.equal(store.draftRegistrySnapshot().length, 1);
    assert.ok(await store.getDraftInternal('session-tombstone', 'att-version'),
      'the orphaned draft is present in the registry (listDrafts intentionally excludes orphaned/submitted)');
    const purged = await store.purgeDraft({
      sessionId: 'session-tombstone', attachmentId: 'att-version', expectedRevision: 1,
    });
    assert.equal(purged.deleted, true);
    assert.equal(await store.getDraftInternal('session-tombstone', 'att-version'), null,
      'the purged row is gone from the live registry');
    assert.deepEqual(store.draftRegistrySnapshot(), []);
    await assert.rejects(store.createDraft({
      sessionId: 'session-tombstone', attachmentId: 'att-version', provider: 'codex',
      buffer: PNG, mimeType: 'image/png', filename: 'reuse.png',
    }), { code: 'CTM_DRAFT_PURGED' }, 'a purged attachment id can never be reused');
    // The invalidation is permanent for this boot, including for a later deletion receipt.
    store.notePurgedAttachmentIds(['att-version']);
    assert.equal(await store.getDraftInternal('session-tombstone', 'att-version'), null);
    assert.deepEqual(store.draftRegistrySnapshot(), []);
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test('awaited lifecycle retries join the uncommitted version after projector failure', async t => {
  for (const operation of ['freeze', 'retirement']) {
    await t.test(operation, async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-projection-retry-'));
      const callbacks = [];
      let store;
      let failProjection = true;
      let ownerReads = 0;
      let settled = false;
      let retry;
      try {
        store = await createMediaStore({
          dataDir, bootId: 'projection-retry-boot',
          loadUploadRequests: async () => [],
          loadDrafts: async () => [readyDraftItem(dataDir)],
          assertDraftOwner: () => { ownerReads += 1; return 'owner'; },
          scheduleReconcile: fn => callbacks.push(fn),
          projectEntry: async () => {
            if (failProjection) throw Object.assign(new Error('held projector failure'), { code: 'TEST_PROJECTION_FAILED' });
            return { applied: true };
          },
        });
        callbacks.shift()();
        await store.reconcile();
        const mutate = () => operation === 'freeze'
          ? store.setDraftState({ sessionId: 'session-version', attachmentId: 'att-version',
            state: 'frozen', submittedInputId: 'input-retry', awaitProjection: true })
          : store.orphanSessionDrafts('session-version');
        const first = mutate();
        const firstFailure = assert.rejects(first, { code: 'TEST_PROJECTION_FAILED' });
        await waitFor(() => callbacks.length > 0, { label: 'first journal projection scheduled' });
        callbacks.shift()();
        await firstFailure;
        const pending = readJournalEntries(dataDir).filter(entry => entry.kind === 'terminal-draft-state');
        assert.equal(pending.length, 1);
        assert.equal(pending[0].draft.stateVersion, 2);
        const firstOwnerReads = ownerReads;
        retry = mutate().then(value => { settled = true; return value; });
        // Explicit event-loop boundary after retry admission; projection remains unscheduled/held.
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false, 'retry must not acknowledge an in-memory proposal before SQL commit');
        if (operation === 'freeze') assert.ok(ownerReads > firstOwnerReads);
        assert.equal(readJournalEntries(dataDir).filter(entry => entry.kind === 'terminal-draft-state').length, 1,
          'retry joins the same lifecycle version instead of appending another mutation');
        failProjection = false;
        await store.reconcile();
        const result = await retry;
        assert.equal(settled, true);
        assert.equal((await store.getDraftInternal('session-version', 'att-version')).stateVersion, 2);
        if (operation === 'retirement') assert.deepEqual(result.orphaned, ['att-version']);
      } finally {
        failProjection = false;
        if (store) { await store.reconcile(); await store.close(); }
        if (retry) await retry;
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }
});

test('an awaited no-op joining a non-awaited proposal rejects a permanent purge result', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-noop-purge-'));
  const callbacks = [];
  let store;
  try {
    store = await createMediaStore({ dataDir, bootId: 'noop-purge-boot',
      loadUploadRequests: async () => [], loadDrafts: async () => [readyDraftItem(dataDir)],
      assertDraftOwner: () => 'owner', scheduleReconcile: fn => callbacks.push(fn),
      projectEntry: async () => ({ applied: false, suppressed: true, purged: true }),
    });
    callbacks.shift()();
    await store.reconcile();
    await store.setDraftState({ sessionId: 'session-version', attachmentId: 'att-version', state: 'frozen' });
    const retried = store.setDraftState({ sessionId: 'session-version', attachmentId: 'att-version',
      state: 'frozen', awaitProjection: true });
    const rejection = assert.rejects(retried, { code: 'CTM_DRAFT_PURGED' });
    await new Promise(resolve => setImmediate(resolve));
    callbacks.shift()();
    await rejection;
    assert.deepEqual(store.draftRegistrySnapshot(), []);
  } finally {
    if (store) await store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a legacy no-op retry observes SQL commit while the journal cursor write is held', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-legacy-commit-'));
  const callbacks = [];
  let store;
  let cursorHeld = false;
  let releaseCursor;
  const cursorGate = new Promise(resolve => { releaseCursor = resolve; });
  const originalRename = fs.promises.rename;
  try {
    const legacy = readyDraftItem(dataDir, { stateVersion: undefined, state: 'frozen' });
    const journal = await createMediaJournal({ dir: path.join(dataDir, 'media-journal'), bootId: 'legacy-pending' });
    await journal.append({ v: 1, kind: 'terminal-draft-state', attachmentId: legacy.attachmentId,
      revision: legacy.revision, draft: legacy, resolveOnProjection: true });
    await journal.close();
    store = await createMediaStore({ dataDir, bootId: 'legacy-recovery',
      loadUploadRequests: async () => [], loadDrafts: async () => [legacy],
      assertDraftOwner: () => 'owner', scheduleReconcile: fn => callbacks.push(fn),
      projectEntry: async () => ({ applied: true }),
    });
    fs.promises.rename = async (from, to) => {
      if (to.startsWith(dataDir) && to.endsWith('.cursor')) {
        cursorHeld = true;
        await cursorGate;
      }
      return originalRename(from, to);
    };
    callbacks.shift()();
    await waitFor(() => cursorHeld, { label: 'cursor held after committed projection' });
    const retry = store.setDraftState({ sessionId: legacy.sessionId, attachmentId: legacy.attachmentId,
      state: 'frozen', awaitProjection: true });
    const outcome = await Promise.race([
      retry.then(() => 'committed'), new Promise(resolve => setImmediate(() => resolve('pending'))),
    ]);
    assert.equal(outcome, 'committed', 'legacy version zero must share the committed-version barrier');
  } finally {
    releaseCursor();
    if (store) { await store.reconcile(); await store.close(); }
    fs.promises.rename = originalRename;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a same-attempt attached acknowledgement persists new scanner evidence once', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-store-ack-enrichment-'));
  let store;
  try {
    store = await createMediaStore({ dataDir, bootId: 'ack-enrichment',
      loadUploadRequests: async () => [],
      loadDrafts: async () => [readyDraftItem(dataDir, { state: 'delivery_pending', deliveryAttemptId: 'attempt-ack' })],
      assertDraftOwner: () => 'owner', projectEntry: async () => ({ applied: true }),
    });
    const complete = fields => store.completeDraftDelivery({ sessionId: 'session-version', attachmentId: 'att-version',
      attemptId: 'attempt-ack', expectedRevision: 1, outcome: 'attached', ...fields });
    const written = await complete({});
    assert.equal(written.providerOrdinal, null);
    const observed = await complete({ providerOrdinal: 11, providerLabel: '[Image #11]' });
    assert.equal(observed.providerOrdinal, 11);
    assert.equal(observed.providerLabel, '[Image #11]');
    assert.equal(observed.stateVersion, written.stateVersion + 1);
    assert.equal(observed.deliveryConfirmedAt, written.deliveryConfirmedAt, 'confirmation evidence is not rewritten by a duplicate acknowledgement');
    const entryCount = readJournalEntries(dataDir).length;
    const duplicate = await complete({ providerOrdinal: 11, providerLabel: '[Image #11]' });
    assert.equal(duplicate.stateVersion, observed.stateVersion);
    assert.equal(readJournalEntries(dataDir).length, entryCount, 'identical evidence appends no lifecycle mutation');
    await assert.rejects(complete({ providerOrdinal: 0 }), { code: 'CTM_DRAFT_PROVIDER_ORDINAL_INVALID' });
  } finally {
    if (store) { await store.flush(); await store.close(); }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
