'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMediaJournal, JOURNAL_READ_WINDOW_BYTES } = require('../lib/media-journal');
const { createMediaJournalControlReader } = require('../lib/media-journal-control-reader');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const uncertain = error => error?.code === 'CTM_MEDIA_JOURNAL_UNCERTAIN';

async function withFaultJournal(t, fault, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-j1-fault-'));
  const journalPath = path.join(dir, 'journal-fault.jsonl');
  const realOpen = fs.promises.open.bind(fs.promises);
  const calls = [];
  let armed = false;
  let journal;
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    const handle = await realOpen(file, flags, ...rest);
    if (path.resolve(String(file)) !== journalPath || flags !== 'a') return handle;
    return {
      stat: async (...args) => {
        if (armed) calls.push('stat');
        if (armed && fault.stat) return fault.stat(handle, args);
        return handle.stat(...args);
      },
      write: async (...args) => {
        const isBuffer = Buffer.isBuffer(args[0]);
        const buffer = isBuffer ? args[0] : Buffer.from(args[0], 'utf8');
        const offset = isBuffer ? args[1] : 0;
        const length = isBuffer ? args[2] : buffer.length;
        const position = isBuffer ? args[3] : null;
        const call = { op: 'write', isBuffer, buffer, offset, length, position };
        calls.push(call);
        const result = await (fault.write
          ? fault.write(handle, buffer, offset, length, position, calls)
          : handle.write(buffer, offset, length, position));
        call.bytesWritten = result?.bytesWritten;
        return result;
      },
      sync: async () => {
        if (armed) calls.push('sync');
        if (armed && fault.sync) return fault.sync(handle, calls);
        return handle.sync();
      },
      close: async () => { calls.push('close'); return handle.close(); },
    };
  });
  try {
    journal = await createMediaJournal({ dir, bootId: 'fault', now: () => 100 });
    armed = true;
    await run({ journal, journalPath, calls, dir });
  } finally {
    try { if (journal) await journal.close(); }
    finally {
      t.mock.restoreAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

test('J1 writes all UTF-8 bytes before syncing and acknowledging', async t => {
  await withFaultJournal(t, {
    write: (handle, buffer, offset, length, position) => handle.write(buffer, offset, Math.min(3, length), position),
  }, async ({ journal, journalPath, calls }) => {
    const result = await journal.append({ kind: 'image-row', journalId: 'utf8', label: '猫🙂' });
    const expected = Buffer.from(JSON.stringify(result.entry) + '\n', 'utf8');
    assert.deepEqual(fs.readFileSync(journalPath), expected);
    const writes = calls.filter(call => call.op === 'write');
    assert.ok(writes.length > 1);
    let offset = 0;
    for (const write of writes) {
      assert.equal(write.isBuffer, true);
      assert.equal(write.buffer, writes[0].buffer);
      assert.equal(write.offset, offset);
      assert.equal(write.length, expected.length - offset);
      assert.equal(write.position, null);
      assert.ok(write.bytesWritten > 0 && write.bytesWritten <= Math.min(3, write.length));
      offset += write.bytesWritten;
    }
    assert.equal(offset, expected.length);
    assert.equal(calls.at(-1), 'sync');
    assert.equal(result.durable, true);
  });
});

test('J1 publishes the serialized snapshot, not a caller-mutated nested graph', async t => {
  const entered = deferred();
  const release = deferred();
  await withFaultJournal(t, {
    write: async (handle, ...args) => { entered.resolve(); await release.promise; return handle.write(...args); },
  }, async ({ journal, journalPath }) => {
    const input = { kind: 'image-row', result: { id: null }, draft: { state: 'ready' } };
    const pending = journal.append(input);
    try {
      await entered.promise;
      input.result.id = 999;
      input.draft.state = 'submitted';
    } finally { release.resolve(); }
    const result = await pending;
    const disk = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.equal(disk.result.id, null);
    assert.equal(disk.draft.state, 'ready');
    assert.deepEqual(result.entry, disk);
    assert.deepEqual(journal.pendingEntries(), [disk]);
    assert.ok(Object.isFrozen(result.entry.result));
    assert.throws(() => { result.entry.result.id = 42; }, TypeError);
    const projected = [];
    await journal.reconcile(async entry => projected.push(entry));
    assert.deepEqual(projected, [disk]);
  });
});

test('J1 partial write uncertainty refuses queued and subsequent work without removing bytes', async t => {
  const entered = deferred();
  const release = deferred();
  let writes = 0;
  await withFaultJournal(t, {
    write: async (handle, buffer, offset, length, position) => {
      writes += 1;
      if (writes > 1) throw Object.assign(new Error('write failed'), { code: 'EIO' });
      const result = await handle.write(buffer, offset, 3, position);
      entered.resolve();
      await release.promise;
      return result;
    },
  }, async ({ journal, journalPath, calls }) => {
    const first = journal.append({ kind: 'image-row', journalId: 'first' });
    let second;
    let outcomes;
    try {
      await entered.promise;
      second = journal.append({ kind: 'image-row', journalId: 'queued' });
      outcomes = Promise.allSettled([first, second]);
    } finally { release.resolve(); }
    const settled = await outcomes;
    assert.deepEqual(settled.map(item => item.status), ['rejected', 'rejected']);
    assert.ok(settled.every(item => uncertain(item.reason)));
    assert.equal(settled[0].reason, settled[1].reason);
    assert.equal(settled[0].reason.stage, 'write');
    assert.deepEqual(fs.readFileSync(journalPath), Buffer.from('{"k'));
    const before = calls.length;
    await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
    await assert.rejects(journal.reconcile(async () => assert.fail('projected uncertainty')), uncertain);
    await assert.rejects(journal.gcConsumedFiles(), uncertain);
    assert.throws(() => journal.pendingEntries(), uncertain);
    assert.equal(calls.length, before);
    assert.equal(journal.getStatus().backlog, null);
    assert.equal(journal.getStatus().oldestLagMs, null);
    assert.equal(journal.getStatus().appendAvailable, false);
  });
});

test('J1 sync uncertainty survives complete-line recovery but cannot rescan in-process', async t => {
  const previous = process.env.CTM_MEDIA_JOURNAL_RESCAN;
  try {
    await withFaultJournal(t, {
      sync: async () => { throw Object.assign(new Error('sync failed'), { code: 'EIO' }); },
    }, async ({ journal, journalPath, calls, dir }) => {
      await assert.rejects(journal.append({ kind: 'image-row', journalId: 'complete' }), error => uncertain(error) && error.stage === 'sync');
      const bytes = fs.readFileSync(journalPath);
      assert.equal(JSON.parse(bytes.toString()).journalId, 'complete');
      const before = calls.length;
      process.env.CTM_MEDIA_JOURNAL_RESCAN = '1';
      await assert.rejects(journal.reconcile(async () => assert.fail('uncertain line adopted')), uncertain);
      await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
      await assert.rejects(journal.gcConsumedFiles(), uncertain);
      assert.equal(calls.length, before);
      assert.deepEqual(fs.readFileSync(journalPath), bytes);
      await journal.close();
      const recovered = await createMediaJournal({ dir, bootId: 'recovered' });
      try {
        const projected = [];
        await recovered.reconcile(async entry => projected.push(entry.journalId));
        assert.deepEqual(projected, ['complete']);
      } finally { await recovered.close(); }
    });
  } finally {
    if (previous === undefined) delete process.env.CTM_MEDIA_JOURNAL_RESCAN;
    else process.env.CTM_MEDIA_JOURNAL_RESCAN = previous;
  }
});

test('J1 invalid byte progress poisons without sync or acknowledgement', async t => {
  for (const progress of [0, -1, 0.5, NaN, Infinity, 'oversized', undefined, '1']) {
    await withFaultJournal(t, {
      write: async (_handle, _buffer, _offset, length) => ({ bytesWritten: progress === 'oversized' ? length + 1 : progress }),
    }, async ({ journal, journalPath, calls }) => {
      await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
      assert.equal(calls.filter(call => call.op === 'write').length, 1);
      assert.equal(calls.includes('sync'), false);
      assert.equal(fs.readFileSync(journalPath).length, 0);
      await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
    });
  }
});

test('J1 pre-write serialization failures preserve append eligibility', async t => {
  await withFaultJournal(t, {}, async ({ journal, calls }) => {
    const cyclic = {}; cyclic.self = cyclic;
    await assert.rejects(journal.append({ kind: 'image-row', cyclic }), TypeError);
    await assert.rejects(journal.append({ toJSON: () => ({ kind: 'image-row' }) }), /record identity/);
    assert.equal(calls.length, 0);
    assert.equal((await journal.append({ kind: 'image-row' })).durable, true);
  });
});

test('J1 pre-write stat failure preserves append eligibility', async t => {
  const cause = Object.assign(new Error('stat failed'), { code: 'EIO' });
  let stats = 0;
  await withFaultJournal(t, {
    stat: async handle => { if (++stats === 1) throw cause; return handle.stat(); },
  }, async ({ journal, calls }) => {
    await assert.rejects(journal.append({ kind: 'image-row' }), error => error === cause);
    assert.deepEqual(calls, ['stat']);
    assert.equal((await journal.append({ kind: 'image-row' })).durable, true);
  });
});

test('J1 close drains pre-admitted appends and refuses later admission', async t => {
  const entered = deferred();
  const release = deferred();
  await withFaultJournal(t, {
    write: async (handle, ...args) => { entered.resolve(); await release.promise; return handle.write(...args); },
  }, async ({ journal, journalPath, calls }) => {
    const first = journal.append({ kind: 'image-row', journalId: 'a' });
    const second = journal.append({ kind: 'image-row', journalId: 'b' });
    const closing = journal.close();
    try {
      await entered.promise;
      await assert.rejects(journal.append({ kind: 'image-row', journalId: 'c' }), /closed/);
    } finally { release.resolve(); }
    assert.ok((await first).durable);
    assert.ok((await second).durable);
    await closing;
    assert.deepEqual(fs.readFileSync(journalPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).journalId), ['a', 'b']);
    assert.equal(calls.filter(call => call === 'sync').length, 2);
    assert.equal(calls.at(-1), 'close');
  });
});

test('J1 rescan publication waits for append fsync and leaves the projector independent', async t => {
  const syncEntered = deferred();
  const syncRelease = deferred();
  const projectorEntered = deferred();
  const projectorRelease = deferred();
  const previous = process.env.CTM_MEDIA_JOURNAL_RESCAN;
  try {
    process.env.CTM_MEDIA_JOURNAL_RESCAN = '1';
    await withFaultJournal(t, {
      sync: async handle => { syncEntered.resolve(); await syncRelease.promise; return handle.sync(); },
    }, async ({ journal, journalPath }) => {
      let reads = 0;
      let scans = 0;
      const realOpen = fs.promises.open.bind(fs.promises);
      const realReaddir = fs.promises.readdir.bind(fs.promises);
      t.mock.method(fs.promises, 'readdir', async (...args) => { scans += 1; return realReaddir(...args); });
      t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
        if (String(file) === journalPath && flags === 'r') reads += 1;
        return realOpen(file, flags, ...rest);
      });
      const drain = journal.reconcile(async () => { projectorEntered.resolve(); await projectorRelease.promise; });
      const appended = journal.append({ kind: 'image-row', journalId: 'first' });
      try {
        await syncEntered.promise;
        try {
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(scans, 0, 'refresh must share append serialization even after the drain captured an older op');
          assert.equal(reads, 0);
        } finally { syncRelease.resolve(); }
        await appended;
        await projectorEntered.promise;
        const next = await journal.append({ kind: 'image-row', journalId: 'independent' });
        assert.equal(next.durable, true, 'projector wait must not own the append chain');
        projectorRelease.resolve();
        await drain;
      } finally {
        syncRelease.resolve(); projectorRelease.resolve();
        await Promise.allSettled([appended, drain]);
      }
    });
  } finally {
    syncRelease.resolve(); projectorRelease.resolve();
    if (previous === undefined) delete process.env.CTM_MEDIA_JOURNAL_RESCAN;
    else process.env.CTM_MEDIA_JOURNAL_RESCAN = previous;
  }
});

test('J1 restart leaves incomplete uncertain bytes unprojected and ineligible for GC', async t => {
  let writes = 0;
  await withFaultJournal(t, {
    write: async (handle, buffer, offset, _length, position) => {
      if (++writes > 1) throw Object.assign(new Error('write failed'), { code: 'EIO' });
      return handle.write(buffer, offset, 3, position);
    },
  }, async ({ journal, journalPath, dir }) => {
    await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
    await journal.close();
    const recovered = await createMediaJournal({ dir, bootId: 'tail-recovery' });
    try {
      const result = await recovered.reconcile(async () => assert.fail('partial projected'));
      assert.equal(result.applied, 0);
      const gc = await recovered.gcConsumedFiles();
      assert.equal(gc.skippedPending, 1);
      assert.deepEqual(fs.readFileSync(journalPath), Buffer.from('{"k'));
    } finally { await recovered.close(); }
  });
});

test('J1 recovered legacy snapshots are immutable without rejecting deep or scalar records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-j1-legacy-'));
  const legacyPath = path.join(dir, 'journal-legacy.jsonl');
  const depth = 15_000;
  const line = '{"journalId":"legacy","unknown":' + '{"child":'.repeat(depth)
    + '{"value":"猫🙂"}' + '}'.repeat(depth) + '}\n';
  fs.writeFileSync(legacyPath, line + '7\n');
  let journal;
  try {
    journal = await createMediaJournal({ dir, bootId: 'recovery' });
    const [entry, scalar] = journal.pendingEntries();
    assert.equal(scalar, 7, 'legacy scalar acceptance remains the existing reader contract');
    let leaf = entry.unknown;
    for (let index = 0; index < depth; index += 1) leaf = leaf.child;
    assert.equal(leaf.value, '猫🙂');
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(Object.isFrozen(leaf), true);
    assert.throws(() => { leaf.value = 'mutated'; }, TypeError);
    const projected = [];
    await journal.reconcile(async record => projected.push(record));
    assert.equal(projected[0], entry);
    assert.equal(projected[1], 7);
    assert.equal(leaf.value, '猫🙂');
    assert.equal(fs.readFileSync(legacyPath, 'utf8'), line + '7\n');
  } finally {
    try { if (journal) await journal.close(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('J1 GC cannot acknowledge progress after poison during its final cursor unlink', async t => {
  const entered = deferred();
  const release = deferred();
  await withFaultJournal(t, {
    sync: async () => { throw Object.assign(new Error('sync failed'), { code: 'EIO' }); },
  }, async ({ journal, dir }) => {
    const older = path.join(dir, 'journal-old.jsonl');
    const newer = path.join(dir, 'journal-new.jsonl');
    for (const file of [older, newer]) { fs.writeFileSync(file, ''); fs.writeFileSync(file + '.cursor', '0'); }
    fs.utimesSync(older, new Date(1), new Date(1));
    fs.utimesSync(newer, new Date(2), new Date(2));
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    t.mock.method(fs.promises, 'unlink', async file => {
      if (String(file) === older + '.cursor') { entered.resolve(); await release.promise; }
      return realUnlink(file);
    });
    const gc = journal.gcConsumedFiles({ keep: 1 });
    const outcome = Promise.allSettled([gc]);
    try {
      await entered.promise;
      await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
    } finally { release.resolve(); }
    const [result] = await outcome;
    assert.equal(result.status, 'rejected');
    assert.ok(uncertain(result.reason));
    assert.equal(fs.existsSync(newer), true);
  });
});

test('J1 GC skips a vanished final stat only while the journal remains available', async t => {
  for (const poison of [false, true]) {
    const entered = deferred();
    const release = deferred();
    await withFaultJournal(t, {
      sync: async () => { throw Object.assign(new Error('sync failed'), { code: 'EIO' }); },
    }, async ({ journal, dir }) => {
      const vanished = path.join(dir, 'journal-vanished.jsonl');
      fs.writeFileSync(vanished, '');
      const realStat = fs.promises.stat.bind(fs.promises);
      t.mock.method(fs.promises, 'stat', async (file, ...args) => {
        if (String(file) !== vanished) return realStat(file, ...args);
        entered.resolve();
        await release.promise;
        return realStat(file, ...args);
      });
      const gc = journal.gcConsumedFiles();
      const outcome = Promise.allSettled([gc]);
      try {
        await entered.promise;
        await fs.promises.unlink(vanished);
        if (poison) await assert.rejects(journal.append({ kind: 'image-row' }), uncertain);
      } finally { release.resolve(); }
      const [result] = await outcome;
      if (poison) {
        assert.equal(result.status, 'rejected');
        assert.ok(uncertain(result.reason));
      } else {
        assert.equal(result.status, 'fulfilled', 'healthy ENOENT skipping remains supported');
        assert.deepEqual(result.value, { deleted: 0, kept: 0, skippedPending: 0 });
      }
    });
  }
});

test('media journal durably replays pending entries once across process restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-'));
  try {
    const first = await createMediaJournal({ dir, bootId: 'boot-a' });
    const appended = await first.append({ v: 1, kind: 'image-row', attachmentId: 'att-1', revision: 1 });
    assert.equal(appended.durable, true);
    assert.equal(fs.statSync(appended.journalPath).mode & 0o777, 0o600);
    await first.close();

    const projected = [];
    const recovered = await createMediaJournal({ dir, bootId: 'boot-b' });
    const firstDrain = await recovered.reconcile(async entry => projected.push(entry.attachmentId));
    const secondDrain = await recovered.reconcile(async entry => projected.push(entry.attachmentId));
    assert.equal(firstDrain.applied, 1);
    assert.equal(secondDrain.applied, 0);
    assert.deepEqual(projected, ['att-1']);
    assert.equal(recovered.getStatus().backlog, 0);
    await recovered.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media journal stops at a failed projection and exposes lag for retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-fail-'));
  try {
    const journal = await createMediaJournal({ dir, bootId: 'boot-a', now: () => 10_000 });
    await journal.append({ v: 1, kind: 'image-row', attachmentId: 'att-1', tsMs: 1_000 });
    await assert.rejects(() => journal.reconcile(async () => { throw new Error('owner wedged'); }), /owner wedged/);
    const status = journal.getStatus();
    assert.equal(status.backlog, 1);
    assert.equal(status.oldestLagMs, 9_000);
    await journal.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media journal merges boot files by durable timestamp without overtaking a file cursor', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-order-'));
  try {
    const olderBoot = await createMediaJournal({ dir, bootId: 'boot-z' });
    await olderBoot.append({ kind: 'image-row', attachmentId: 'later', tsMs: 200 });
    await olderBoot.close();
    const currentBoot = await createMediaJournal({ dir, bootId: 'boot-a' });
    await currentBoot.append({ kind: 'image-row', attachmentId: 'earlier', tsMs: 100 });
    assert.deepEqual(
      currentBoot.pendingEntries().map(entry => entry.attachmentId),
      ['earlier', 'later'],
      'boot recovery reconstructs registries in durable chronological order',
    );
    const projected = [];
    await currentBoot.reconcile(async entry => projected.push(entry.attachmentId));
    assert.deepEqual(projected, ['earlier', 'later']);
    await currentBoot.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media journal defers a cross-boot dependent entry until its predecessor projects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-dependent-'));
  try {
    const createBoot = await createMediaJournal({ dir, bootId: 'boot-z' });
    await createBoot.append({ kind: 'draft-create', attachmentId: 'att-1', tsMs: 100 });
    await createBoot.close();

    const stateBoot = await createMediaJournal({ dir, bootId: 'boot-a' });
    await stateBoot.append({ kind: 'draft-state', attachmentId: 'att-1', tsMs: 100 });
    const projected = [];
    const result = await stateBoot.reconcile(async entry => {
      if (entry.kind === 'draft-state' && !projected.includes('draft-create')) {
        const error = new Error('draft projection target is missing');
        error.code = 'CTM_MEDIA_PROJECTION_TARGET_MISSING';
        throw error;
      }
      projected.push(entry.kind);
    });

    assert.equal(result.applied, 2);
    assert.deepEqual(projected, ['draft-create', 'draft-state']);
    assert.equal(stateBoot.getStatus().backlog, 0);
    await stateBoot.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gcConsumedFiles deletes old fully-consumed boot files beyond the keep window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-gc-'));
  try {
    // Simulate three fully-consumed prior-boot files (size-0 counts as consumed)
    // plus one file with pending bytes, all present before this process's own
    // journal file is created.
    const consumedNames = ['journal-boot-1.jsonl', 'journal-boot-2.jsonl', 'journal-boot-3.jsonl'];
    for (const name of consumedNames) {
      const filePath = path.join(dir, name);
      fs.writeFileSync(filePath, '');
      fs.writeFileSync(`${filePath}.cursor`, '0');
    }
    const pendingPath = path.join(dir, 'journal-boot-pending.jsonl');
    const pendingLine = `${JSON.stringify({ v: 1, kind: 'image-row', attachmentId: 'pending-1', tsMs: 1 })}\n`;
    fs.writeFileSync(pendingPath, pendingLine);
    fs.writeFileSync(`${pendingPath}.cursor`, '0');

    // Stagger mtimes so the most-recently-modified consumed file is deterministic.
    const now = Date.now();
    fs.utimesSync(path.join(dir, consumedNames[0]), new Date(now - 30_000), new Date(now - 30_000));
    fs.utimesSync(path.join(dir, consumedNames[1]), new Date(now - 20_000), new Date(now - 20_000));
    fs.utimesSync(path.join(dir, consumedNames[2]), new Date(now - 10_000), new Date(now - 10_000));

    const journal = await createMediaJournal({ dir, bootId: 'boot-live' });
    const result = await journal.gcConsumedFiles({ keep: 1 });

    assert.equal(result.skippedPending, 1, 'the file with unconsumed bytes must never be a GC candidate');
    assert.equal(result.kept, 1);
    assert.equal(result.deleted, 2);
    assert.equal(fs.existsSync(path.join(dir, consumedNames[2])), true, 'the most-recently-modified consumed file is kept');
    assert.equal(fs.existsSync(`${path.join(dir, consumedNames[2])}.cursor`), true);
    assert.equal(fs.existsSync(path.join(dir, consumedNames[0])), false);
    assert.equal(fs.existsSync(`${path.join(dir, consumedNames[0])}.cursor`), false);
    assert.equal(fs.existsSync(path.join(dir, consumedNames[1])), false);
    assert.equal(fs.existsSync(`${path.join(dir, consumedNames[1])}.cursor`), false);
    assert.equal(fs.existsSync(pendingPath), true, 'a file with pending bytes must never be deleted');
    assert.equal(fs.existsSync(`${pendingPath}.cursor`), true);
    assert.equal(fs.existsSync(journal.journalPath), true, 'the live boot file is never a GC candidate');
    await journal.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reconcile does not re-scan the journal directory for foreign boot files by default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-no-rescan-'));
  const previousRescan = process.env.CTM_MEDIA_JOURNAL_RESCAN;
  try {
    delete process.env.CTM_MEDIA_JOURNAL_RESCAN;
    const journal = await createMediaJournal({ dir, bootId: 'boot-a' });
    await journal.append({ kind: 'image-row', attachmentId: 'own-1' });
    await journal.reconcile(async () => {});

    // A foreign boot file appears after init -- only an external writer (a
    // crashed prior process, a restore) would create this in production; this
    // process is the sole writer of its own journal file.
    const foreignPath = path.join(dir, 'journal-foreign-boot.jsonl');
    const foreignLine = `${JSON.stringify({ v: 1, kind: 'image-row', attachmentId: 'foreign-1', tsMs: Date.now() })}\n`;
    fs.writeFileSync(foreignPath, foreignLine);
    fs.writeFileSync(`${foreignPath}.cursor`, '0');

    await journal.append({ kind: 'image-row', attachmentId: 'own-2' });
    const projected = [];
    const result = await journal.reconcile(async entry => projected.push(entry.attachmentId));
    assert.deepEqual(projected, ['own-2'], 'the foreign file must not be picked up without a full rescan');
    assert.equal(result.applied, 1);

    process.env.CTM_MEDIA_JOURNAL_RESCAN = '1';
    const projectedAfterRescan = [];
    const rescanResult = await journal.reconcile(async entry => projectedAfterRescan.push(entry.attachmentId));
    assert.deepEqual(projectedAfterRescan, ['foreign-1'], 'CTM_MEDIA_JOURNAL_RESCAN=1 restores the old full-directory scan');
    assert.equal(rescanResult.applied, 1);

    // Leave a fresh unconsumed entry behind, then start a brand-new instance
    // (a real process restart): boot-time init always does a full scan
    // regardless of the reconcile-time rescan flag, so it must still recover.
    delete process.env.CTM_MEDIA_JOURNAL_RESCAN;
    await journal.append({ kind: 'image-row', attachmentId: 'own-3' });
    await journal.close();

    const recovered = await createMediaJournal({ dir, bootId: 'boot-b' });
    assert.equal(recovered.getStatus().backlog, 1,
      'boot-time init always does a full scan, so a fresh process still sees prior-boot pending entries');
    const recoveredProjected = [];
    await recovered.reconcile(async entry => recoveredProjected.push(entry.attachmentId));
    assert.deepEqual(recoveredProjected, ['own-3']);
    await recovered.close();
  } finally {
    if (previousRescan === undefined) delete process.env.CTM_MEDIA_JOURNAL_RESCAN;
    else process.env.CTM_MEDIA_JOURNAL_RESCAN = previousRescan;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('media journal refresh reads only the unconsumed tail of completed files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-media-journal-tail-'));
  const originalReadFile = fs.promises.readFile;
  try {
    const first = await createMediaJournal({ dir, bootId: 'boot-a' });
    await first.append({ kind: 'image-row', attachmentId: 'att-1' });
    await first.reconcile(async () => {});
    await first.close();

    let wholeJournalReads = 0;
    fs.promises.readFile = async function instrumentedReadFile(filePath, ...args) {
      if (String(filePath).endsWith('.jsonl')) wholeJournalReads += 1;
      return originalReadFile.call(this, filePath, ...args);
    };
    const recovered = await createMediaJournal({ dir, bootId: 'boot-b' });
    assert.equal(recovered.getStatus().backlog, 0);
    assert.equal(wholeJournalReads, 0, 'completed journal files must not be read into memory again');
    await recovered.close();
  } finally {
    fs.promises.readFile = originalReadFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// J2 boundary: the private
// reader frames the journal file in bounded byte windows. The window is an I/O working set
// only -- the record, the line and the JSON value inside it stay unbounded, and the parsed
// records array is still a full materialization of the captured prefix.
// ---------------------------------------------------------------------------

function ownedWorld(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const journals = [];
  const handles = new Set();
  t.after(async () => {
    const failures = [];
    try {
      for (const journal of journals.reverse()) {
        try { await journal.close(); }
        catch (error) { failures.push(error); }
      }
      // Failed construction returns no journal object. The fixture still owns its raw handles,
      // including those intentionally leaked by the old implementation during the RED run.
      for (const handle of handles) {
        try { await handle.close(); }
        catch (error) { failures.push(error); }
      }
    } finally {
      t.mock.restoreAll();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (failures.length) throw new AggregateError(failures, 'Journal fixture cleanup failed');
  });
  return {
    dir, handles,
    async create(options) {
      const journal = await createMediaJournal({ dir, ...options });
      journals.push(journal);
      return journal;
    },
  };
}

// Intercepts only the private reader's own open (exact resolved path + flags 'r'), so the
// boot file, the append handle and the directory-sync open are never wrapped. Records the
// exact buffer/length/position requests the reader makes and every close of that handle.
function interceptJournalReader(t, world, journalPath, overrides = {}) {
  const realOpen = fs.promises.open.bind(fs.promises);
  const requests = [];
  const closes = [];
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    const handle = await realOpen(file, flags, ...rest);
    if (path.resolve(String(file)) !== journalPath || flags !== 'r') return handle;
    world.handles.add(handle);
    return {
      stat: async (...args) => (overrides.stat ? overrides.stat(handle, ...args) : handle.stat(...args)),
      read: async (buffer, offset, length, position) => {
        const request = { bufferLength: buffer.length, offset, length, position };
        requests.push(request);
        const result = overrides.read
          ? await overrides.read(handle, buffer, offset, length, position)
          : await handle.read(buffer, offset, length, position);
        request.bytesRead = result?.bytesRead;
        return result;
      },
      close: async () => {
        await handle.close();
        world.handles.delete(handle);
        closes.push('closed');
        if (overrides.closeError) throw overrides.closeError;
      },
    };
  });
  return { requests, closes };
}

// Intercepts the journal's own append handle. 'close'/'closed' record that the real close
// was awaited, so a test can prove the descriptor was released before an injected failure.
function interceptJournalAppend(t, world, journalPath, overrides = {}) {
  const realOpen = fs.promises.open.bind(fs.promises);
  const calls = [];
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    const handle = await realOpen(file, flags, ...rest);
    if (path.resolve(String(file)) !== journalPath || flags !== 'a') return handle;
    world.handles.add(handle);
    return {
      stat: (...args) => handle.stat(...args),
      write: (...args) => handle.write(...args),
      sync: (...args) => handle.sync(...args),
      close: async () => {
        calls.push('close');
        await handle.close();
        world.handles.delete(handle);
        calls.push('closed');
        if (overrides.closeError) throw overrides.closeError;
      },
    };
  });
  return calls;
}

test('J2 reader frames the private journal in bounded byte windows and keeps exact byte cursors', async t => {
  const world = ownedWorld(t, 'ctm-j2-window-');
  const fixturePath = path.join(world.dir, 'journal-j2-window.jsonl');
  const bigBlob = '猫'.repeat(50_000);
  const consumedLine = `${JSON.stringify({ journalId: 'consumed', tsMs: 1, label: '已消费' })}\n`;
  const scalarLine = '7\n';
  const blankLines = '\n   \n';
  const bigLine = `${JSON.stringify({ journalId: 'big', tsMs: 20, blob: bigBlob })}\n`;
  const crlfLine = '{"journalId":"crlf","tsMs":30,"dup":1,"dup":2}\r\n';
  const partialTail = Buffer.concat([
    Buffer.from('{"journalId":"tail","label":"', 'utf8'),
    Buffer.from('猫', 'utf8').subarray(0, 2),
  ]);
  const completePrefix = Buffer.from(consumedLine + scalarLine + blankLines + bigLine + crlfLine, 'utf8');
  const cursorOffset = Buffer.byteLength(consumedLine, 'utf8');
  assert.ok(Buffer.byteLength(bigLine, 'utf8') > 128 * 1024, 'the fixture keeps one JSON line larger than 128KiB');
  assert.ok(cursorOffset > 0, 'the fixture starts at a nonzero durable cursor');
  fs.writeFileSync(fixturePath, Buffer.concat([completePrefix, partialTail]));
  fs.writeFileSync(`${fixturePath}.cursor`, String(cursorOffset));

  const reader = interceptJournalReader(t, world, fixturePath);
  const journal = await world.create({ bootId: 'j2-window-boot' });

  assert.ok(reader.requests.length > 1, 'a line larger than the window must span several reads');
  const fixtureSize = fs.statSync(fixturePath).size;
  let capturedBytesRead = 0;
  let nextPosition = cursorOffset;
  for (const request of reader.requests) {
    assert.ok(request.length <= 65_536, `read window ${request.length} must not exceed 64KiB`);
    assert.ok(request.bufferLength <= 65_536, `read buffer ${request.bufferLength} must not exceed 64KiB`);
    assert.ok(request.offset >= 0 && request.offset + request.length <= request.bufferLength);
    assert.equal(request.position, nextPosition, 'short reads continue at actual byte progress without gaps or overlap');
    assert.ok(request.position + request.length <= fixtureSize, 'the requested span stays inside the captured prefix');
    capturedBytesRead += request.bytesRead;
    nextPosition += request.bytesRead;
  }
  assert.equal(reader.requests[0].position, cursorOffset, 'framing starts at the durable cursor');
  assert.equal(capturedBytesRead, fixtureSize - cursorOffset, 'every captured byte is read exactly once');

  assert.deepEqual(journal.pendingEntries(), [
    7,
    { journalId: 'big', tsMs: 20, blob: bigBlob },
    { journalId: 'crlf', tsMs: 30, dup: 2 },
  ], 'blank/CRLF lines are skipped, duplicate keys keep the JSON.parse value, the incomplete tail is never parsed');
  assert.equal(journal.getStatus().backlog, 3);

  const durableCursor = () => Number(fs.readFileSync(`${fixturePath}.cursor`, 'utf8'));
  const scalarEnd = cursorOffset + Buffer.byteLength(scalarLine, 'utf8');
  const bigEnd = scalarEnd + Buffer.byteLength(blankLines, 'utf8') + Buffer.byteLength(bigLine, 'utf8');
  await journal.reconcile(entry => assert.equal(entry, 7), { limit: 1 });
  assert.equal(durableCursor(), scalarEnd, 'the scalar line ends on an exact byte offset');
  await journal.reconcile(entry => assert.equal(entry.journalId, 'big'), { limit: 1 });
  assert.equal(durableCursor(), bigEnd, 'a 150KiB line ends on its own newline, not on a window edge');
  await journal.reconcile(entry => assert.equal(entry.journalId, 'crlf'), { limit: 1 });
  assert.equal(durableCursor(), completePrefix.length, 'blank and CRLF bytes are framed but never parsed');
  assert.ok(durableCursor() < fixtureSize, 'the incomplete UTF-8 tail is never claimed as consumed');
  assert.deepEqual(fs.readFileSync(fixturePath), Buffer.concat([completePrefix, partialTail]), 'the journal bytes are unchanged');

  const gc = await journal.gcConsumedFiles();
  assert.equal(gc.skippedPending, 1, 'a file with an incomplete tail is never a GC candidate');
  assert.equal(fs.existsSync(fixturePath), true);
  assert.equal(fs.existsSync(`${fixturePath}.cursor`), true);
});

test('J2 reader keeps exact values and byte cursors across real short reads that split UTF-8', async t => {
  const world = ownedWorld(t, 'ctm-j2-short-read-');
  const fixturePath = path.join(world.dir, 'journal-j2-short.jsonl');
  const lineHead = '{"journalId":"short","pad":"';
  const padLength = 4091 - Buffer.byteLength(lineHead, 'utf8');
  const firstRecord = { journalId: 'short', pad: `${'a'.repeat(padLength)}猫🙂${'b'.repeat(8_000)}` };
  const secondRecord = { journalId: 'second', tsMs: 2, note: '短读' };
  const firstLine = `${JSON.stringify(firstRecord)}\n`;
  const secondLine = `${JSON.stringify(secondRecord)}\n`;
  const firstBytes = Buffer.from(firstLine, 'utf8');
  assert.ok(padLength > 0);
  assert.equal(firstBytes[4091], 0xe7, 'the 3-byte 猫 straddles the 4093-byte short-read boundary');
  assert.equal(firstBytes[4092], 0x8c);
  assert.ok(firstBytes.length > 4093 * 2, 'the first line must span more than two short reads');
  fs.writeFileSync(fixturePath, Buffer.from(firstLine + secondLine, 'utf8'));

  const reader = interceptJournalReader(t, world, fixturePath, {
    read: (handle, buffer, offset, length, position) => handle.read(buffer, offset, Math.min(4093, length), position),
  });
  const journal = await world.create({ bootId: 'j2-short-boot' });

  assert.ok(reader.requests.length > 1, 'a short read must be advanced by its real byte count, never abandoned');
  for (const request of reader.requests) {
    assert.ok(request.bytesRead > 0 && request.bytesRead <= 4093, `short read returned ${request.bytesRead} bytes`);
  }
  assert.equal(reader.requests.reduce((total, request) => total + request.bytesRead, 0), fs.statSync(fixturePath).size);
  assert.deepEqual(journal.pendingEntries(), [firstRecord, secondRecord]);
  await journal.reconcile(async () => {});
  assert.equal(Number(fs.readFileSync(`${fixturePath}.cursor`, 'utf8')), fs.statSync(fixturePath).size,
    'the durable cursor is the byte offset after the last complete line');
});

test('J2 reader replays only the captured prefix when the journal grows after its size snapshot', async t => {
  const world = ownedWorld(t, 'ctm-j2-growth-');
  const fixturePath = path.join(world.dir, 'journal-j2-growth.jsonl');
  const firstLine = `${JSON.stringify({ journalId: 'first', tsMs: 1, label: '猫' })}\n`;
  const secondLine = `${JSON.stringify({ journalId: 'second', tsMs: 2 })}\n`;
  fs.writeFileSync(fixturePath, firstLine);
  const capturedSize = fs.statSync(fixturePath).size;
  let grew = false;
  const reader = interceptJournalReader(t, world, fixturePath, {
    stat: async handle => {
      const stats = await handle.stat();
      if (!grew) { grew = true; fs.appendFileSync(fixturePath, secondLine, 'utf8'); }
      return stats;
    },
  });
  const journal = await world.create({ bootId: 'j2-growth-boot' });

  assert.equal(grew, true, 'the fixture grew after the reader captured its size');
  assert.ok(reader.requests.every(request => request.position + request.length <= capturedSize),
    'no request extends into bytes appended after the snapshot');
  assert.deepEqual(journal.pendingEntries(), [{ journalId: 'first', tsMs: 1, label: '猫' }]);
  const projected = [];
  assert.equal((await journal.reconcile(async entry => projected.push(entry.journalId))).applied, 1);
  assert.deepEqual(projected, ['first']);
  assert.equal(Number(fs.readFileSync(`${fixturePath}.cursor`, 'utf8')), capturedSize);
  assert.equal(fs.readFileSync(fixturePath, 'utf8'), firstLine + secondLine, 'the appended line stays on disk');
  await journal.close();

  const reopened = await world.create({ bootId: 'j2-growth-next' });
  const recovered = [];
  assert.equal((await reopened.reconcile(async entry => recovered.push(entry.journalId))).applied, 1);
  assert.deepEqual(recovered, ['second'], 'a new journal reopen replays the line that arrived after the snapshot');
  assert.equal(Number(fs.readFileSync(`${fixturePath}.cursor`, 'utf8')), fs.statSync(fixturePath).size);
});

test('J2 startup fails closed on a journal truncated below its captured size and releases both handles', async t => {
  for (const bytesBeforeTruncate of [0, 5]) {
    const world = ownedWorld(t, 'ctm-j2-truncated-');
    const fixturePath = path.join(world.dir, 'journal-j2-truncated.jsonl');
    const bootPath = path.join(world.dir, 'journal-j2-truncated-boot.jsonl');
    const line = `${JSON.stringify({ journalId: 'truncated', tsMs: 1 })}\n`;
    fs.writeFileSync(fixturePath, line);
    fs.writeFileSync(`${fixturePath}.cursor`, '0');
    let truncated = false;
    const reader = interceptJournalReader(t, world, fixturePath, {
      stat: async handle => {
        const stats = await handle.stat();
        if (bytesBeforeTruncate === 0) { truncated = true; fs.truncateSync(fixturePath, 0); }
        return stats;
      },
      read: async (handle, buffer, offset, length, position) => {
        if (truncated) return handle.read(buffer, offset, length, position);
        const result = await handle.read(buffer, offset, Math.min(bytesBeforeTruncate, length), position);
        truncated = true;
        fs.truncateSync(fixturePath, 0);
        return result;
      },
    });
    const append = interceptJournalAppend(t, world, bootPath);
    await assert.rejects(createMediaJournal({ dir: world.dir, bootId: 'j2-truncated-boot' }),
      { code: 'CTM_MEDIA_JOURNAL_TRUNCATED' });
    assert.equal(truncated, true, 'the fixture really shrank after the reader captured its size');
    assert.deepEqual(reader.requests.map(request => request.bytesRead), bytesBeforeTruncate ? [5, 0] : [0]);
    assert.deepEqual(reader.closes, ['closed']);
    assert.deepEqual(append, ['close', 'closed']);
    assert.equal(fs.existsSync(fixturePath), true, 'a corrupted journal is never removed');
    assert.equal(fs.statSync(fixturePath).size, 0, 'a corrupted journal is never repaired or rewritten');
    assert.equal(fs.readFileSync(`${fixturePath}.cursor`, 'utf8'), '0', 'the durable cursor is left untouched');
    t.mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// J3 (control reader): lib/media-journal-control-reader.js publishes the terminal-draft-request-cancel
// records a prior boot left pending and nothing else. Framing is the journal's own contract (per-line
// StringDecoder, JS trim at both ends, blank lines skipped, an invalid committed line FAILS the read),
// so these tests pin that contract as well as the selection.
// ---------------------------------------------------------------------------

function controlReaderWorld(t, prefix = 'ctm-j3-control-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const opened = new Set();
  const opens = [];
  const reads = [];
  const closes = [];
  const behavior = {};
  const realOpen = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    const resolved = path.resolve(String(file));
    const handle = await realOpen(file, flags, ...rest);
    if (flags !== 'r' || !resolved.startsWith(path.resolve(dir) + path.sep)) return handle;
    opens.push({ file: resolved, flags });
    opened.add(handle);
    return {
      stat: (...args) => (behavior.stat ? behavior.stat(handle, resolved, ...args) : handle.stat(...args)),
      read: async (buffer, offset, length, position) => {
        const request = { file: resolved, bufferLength: buffer.length, offset, length, position };
        reads.push(request);
        const result = behavior.read
          ? await behavior.read(handle, buffer, offset, length, position)
          : await handle.read(buffer, offset, length, position);
        request.bytesRead = result?.bytesRead;
        return result;
      },
      close: async () => {
        closes.push(resolved);
        // An injected close failure never reaches the real descriptor: the reader is left holding a
        // genuinely open handle, which is exactly the case its ledger has to report.
        if (Object.hasOwn(behavior, 'closeError')) throw behavior.closeError;
        await handle.close();
        opened.delete(handle);
      },
    };
  });
  t.after(async () => {
    t.mock.restoreAll();
    delete behavior.closeError;
    const failures = [];
    for (const handle of opened) {
      try { await handle.close(); opened.delete(handle); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'control reader fixture leaked descriptors');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, opened, opens, reads, closes, behavior };
}

// Records the exact byte span of each raw line as it is written, so a test can assert the reader's
// startOffset/endOffset without recomputing multibyte lengths by hand.
function controlJournal(dir, name) {
  const filePath = path.join(dir, name);
  const chunks = [];
  let offset = 0;
  return {
    filePath,
    span(text) {
      const bytes = Buffer.from(text, 'utf8');
      const startOffset = offset;
      offset += bytes.length;
      chunks.push(bytes);
      return { startOffset, endOffset: offset };
    },
    write() {
      fs.writeFileSync(filePath, Buffer.concat(chunks));
      return filePath;
    },
  };
}

test('J3 control reader publishes only cancellations, in global order, with exact byte spans', async t => {
  const world = controlReaderWorld(t);
  const journal = controlJournal(world.dir, 'journal-boot-a.jsonl');
  const ignoredValue = 'x'.repeat(1_000_000);
  const unknownKey = 'k'.repeat(2 * 1024 * 1024);
  const later = journal.span(`{"kind":"terminal-draft-request-cancel","journalId":"later","sessionId":"s-later","clientRequestId":"r-later","tsMs":30,"extra":"${ignoredValue}"}\n`);
  journal.span('{"kind":"image-row","journalId":"ignored-image","attachmentId":"att-1","tsMs":20}\n');
  journal.span('\n   \n');
  journal.span('7\n');
  journal.span('null\n');
  journal.span('true\n');
  journal.span('["terminal-draft-request-cancel"]\n');
  journal.span(`{"${unknownKey}":"ignored","kind":"draft-create","journalId":"ignored-key"}\n`);
  journal.span('{"journalId":"crlf","kind":"image-row"}\r\n');
  const earlier = journal.span('{"kind":"terminal-draft-request-cancel","journalId":"earlier","sessionId":"s-earlier","clientRequestId":"r-earlier","tsMs":10}\n');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"unterminated"');
  journal.write();
  const bytes = fs.readFileSync(journal.filePath);

  const readFiles = [];
  const realReadFile = fs.promises.readFile.bind(fs.promises);
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (String(file).endsWith('.jsonl')) readFiles.push(String(file));
    return realReadFile(file, ...args);
  });
  t.mock.method(fs.promises, 'writeFile', async () => { throw new Error('the control reader must never write'); });
  t.mock.method(fs.promises, 'appendFile', async () => { throw new Error('the control reader must never append'); });

  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    const records = await reader.read();
    assert.deepEqual(records.map(record => record.entry.journalId), ['earlier', 'later'],
      'only canonical cancellations are published, ordered by tsMs across the whole file');
    assert.deepEqual(records.map(record => [record.startOffset, record.endOffset]),
      [[earlier.startOffset, earlier.endOffset], [later.startOffset, later.endOffset]],
      'reported offsets stay the raw LF-delimited line span');
    for (const record of records) {
      assert.deepEqual(Object.keys(record.entry).sort(),
        ['clientRequestId', 'journalId', 'kind', 'sessionId', 'tsMs'],
        'a published entry carries ONLY the five input-owned root fields');
    }
    assert.ok(world.reads.length > 16, 'a 1MiB value and a 2MiB key are framed through bounded windows');
    for (const request of world.reads) {
      assert.ok(request.length <= JOURNAL_READ_WINDOW_BYTES && request.bufferLength <= JOURNAL_READ_WINDOW_BYTES,
        `read window ${request.length} must stay inside one ${JOURNAL_READ_WINDOW_BYTES}-byte window`);
    }
    assert.deepEqual(world.opens.map(open => open.flags), ['r'], 'the reader opens the journal read-only');
    assert.deepEqual(readFiles, [], 'the control reader never readFile()s a journal');
    assert.deepEqual(fs.readFileSync(journal.filePath), bytes, 'the journal bytes are never rewritten');
    assert.deepEqual(fs.readdirSync(world.dir).sort(), ['journal-boot-a.jsonl'],
      'no cursor file is created and no new journal file appears');
  } finally {
    await reader.close();
  }
  assert.equal(world.opened.size, 0, 'every descriptor the reader opened is closed');
});

test('J3 control reader keeps the last duplicate root value and starts at the durable cursor', async t => {
  const world = controlReaderWorld(t);
  const superseded = controlJournal(world.dir, 'journal-boot-b.jsonl');
  superseded.span('{"kind":"terminal-draft-request-cancel","kind":"image-row","journalId":"superseded","tsMs":1}\n');
  const admitted = superseded.span('{"kind":"image-row","kind":"terminal-draft-request-cancel","journalId":"admitted","clientRequestId":"first","clientRequestId":"last","tsMs":20}\n');
  superseded.write();

  const resumed = controlJournal(world.dir, 'journal-boot-c.jsonl');
  resumed.span('{"kind":"terminal-draft-request-cancel","journalId":"consumed","tsMs":2}\n');
  const recovered = resumed.span('{"kind":"terminal-draft-request-cancel","journalId":"recovered","tsMs":10}\n');
  resumed.write();
  const cursor = String(recovered.startOffset);
  fs.writeFileSync(`${resumed.filePath}.cursor`, cursor);

  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    const records = await reader.read();
    assert.deepEqual(records.map(record => record.entry.journalId), ['recovered', 'admitted'],
      'the consumed prefix is not re-read');
    assert.deepEqual([records[0].startOffset, records[0].endOffset], [recovered.startOffset, recovered.endOffset]);
    assert.equal(records[1].entry.clientRequestId, 'last',
      'a duplicate selected key keeps the LAST value, like JSON.parse');
    assert.equal(records[1].entry.kind, 'terminal-draft-request-cancel', 'a duplicate kind keeps the last value');
    assert.deepEqual([records[1].startOffset, records[1].endOffset], [admitted.startOffset, admitted.endOffset]);
    assert.equal(fs.readFileSync(`${resumed.filePath}.cursor`, 'utf8'), cursor,
      'the durable cursor is never advanced or rewritten by a read');
    assert.equal(fs.existsSync(`${superseded.filePath}.cursor`), false,
      'a read never creates a cursor beside a journal that had none');
  } finally {
    await reader.close();
  }
  assert.equal(world.opened.size, 0);
});

test('J3 control reader fails the whole read on a committed line that is not valid JSON', async t => {
  const cases = [
    { name: 'trailing-comma', text: '{"kind":"terminal-draft-request-cancel",}\n' },
    { name: 'bad-escape', text: '{"sessionId":"\\u0X00"}\n' },
    { name: 'inner-nbsp', text: '{"kind":"terminal-draft-request-cancel"\u00a0,"journalId":"inner"}\n' },
    { name: 'inner-bom', text: '{"kind":"terminal-draft-request-cancel",\ufeff"journalId":"inner"}\n' },
    { name: 'raw-newline-in-string', text: '{"sessionId":"raw\nnewline"}\n' },
    { name: 'two-values', text: '{} false\n' },
  ];
  for (const item of cases) {
    const world = controlReaderWorld(t, `ctm-j3-reject-${item.name}-`);
    const journal = controlJournal(world.dir, `journal-${item.name}.jsonl`);
    journal.span('{"kind":"terminal-draft-request-cancel","journalId":"good","tsMs":1}\n');
    journal.span(item.text);
    journal.span('{"kind":"terminal-draft-request-cancel","journalId":"after","tsMs":2}\n');
    journal.write();
    const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
    try {
      await assert.rejects(reader.read(), error => error instanceof Error && /^Parser /.test(error.message),
        `${item.name}: a committed non-blank line that is not valid JSON must fail the read, not be skipped`);
    } finally {
      await reader.close();
    }
    assert.equal(world.opened.size, 0, `${item.name}: the owned read handle is closed`);
  }

  const bare = controlReaderWorld(t, 'ctm-j3-reject-bare-utf8-');
  const barePath = path.join(bare.dir, 'journal-bare-utf8.jsonl');
  fs.writeFileSync(barePath, Buffer.concat([Buffer.from([0xff]), Buffer.from('\n')]));
  const bareReader = createMediaJournalControlReader({ directory: bare.dir, assertCurrent: async () => {} });
  try {
    await assert.rejects(bareReader.read(), error => error instanceof Error && /^Parser /.test(error.message),
      'a lone invalid UTF-8 byte decodes to U+FFFD, which is not trimmable and not valid JSON');
  } finally {
    await bareReader.close();
  }
  assert.equal(bare.opened.size, 0);
});

test('J3 control reader trims exactly the JS whitespace at record ends before parsing', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-trim-');
  const journal = controlJournal(world.dir, 'journal-trim.jsonl');
  const pads = [
    ['bom', '\ufeff'],
    ['nbsp', '\u00a0'],
    ['vt', '\u000b'],
    ['ff', '\u000c'],
    ['ls', '\u2028'],
    ['ps', '\u2029'],
    ['tab', '\t'],
  ];
  const spans = pads.map(([name, pad]) => ({
    name,
    span: journal.span(`${pad}{"kind":"terminal-draft-request-cancel","journalId":"${name}","tsMs":1}${pad}\n`),
  }));
  const spaced = journal.span('{"kind":"terminal-draft-request-cancel","journalId":"crlf","tsMs":2}\t \r\n');
  journal.write();

  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    const records = await reader.read();
    assert.deepEqual(records.map(record => record.entry.journalId),
      [...pads.map(([name]) => name), 'crlf'],
      'every JS trim character is trimmed at the record ends, including BOM, NBSP, VT/FF and LS/PS');
    assert.deepEqual(records.map(record => [record.startOffset, record.endOffset]),
      [...spans.map(item => [item.span.startOffset, item.span.endOffset]), [spaced.startOffset, spaced.endOffset]],
      'the reported span still covers the pads and the LF');
    for (const record of records) {
      assert.equal(record.entry.kind, 'terminal-draft-request-cancel');
    }
  } finally {
    await reader.close();
  }
  assert.equal(world.opened.size, 0);
});

test('J3 control reader preserves selected value types and __proto__ as data', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-tree-');
  const journal = controlJournal(world.dir, 'journal-tree.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","sessionId":{"__proto__":{"polluted":true},"nested":{"dup":1,"dup":2}},"clientRequestId":["r1","r2"],"tsMs":"42"}\n');
  journal.span('{"kind":["terminal-draft-request-cancel"],"journalId":"coerced","tsMs":1,"sessionId":"s","clientRequestId":"r"}\n');
  journal.span('{"kind":" Terminal-Draft-Request-Cancel ","journalId":"case","tsMs":2,"sessionId":"s","clientRequestId":"r"}\n');
  journal.span('{"kind":null,"journalId":"null-kind","tsMs":3}\n');
  journal.span('{"kind":123,"journalId":"number-kind","tsMs":4}\n');
  journal.span('{"sessionId":"no-kind","tsMs":5}\n');
  journal.span('"terminal-draft-request-cancel"\n');
  journal.write();

  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    const records = await reader.read();
    assert.equal(records.length, 2, 'only canonical coercions of the cancel kind are admitted');
    assert.equal(records[0].entry.journalId, 'coerced');
    assert.deepEqual(records[0].entry.kind, ['terminal-draft-request-cancel'],
      'the canonical comparison is the projector contract String(kind).trim(), not a typeof check');
    const { entry } = records[1];
    assert.equal(entry.tsMs, '42', 'a selected string stays a string');
    assert.deepEqual(entry.clientRequestId, ['r1', 'r2'], 'a selected array stays an array');
    assert.equal(entry.sessionId.nested.dup, 2, 'a duplicate nested key keeps the last value');
    assert.ok(Object.prototype.hasOwnProperty.call(entry.sessionId, '__proto__'));
    assert.equal(Object.getPrototypeOf(entry.sessionId), Object.prototype, '__proto__ is preserved as data');
    assert.equal({}.polluted, undefined, 'no prototype pollution reaches Object.prototype');
    assert.equal('journalId' in entry, false, 'a missing selected field stays missing');
    assert.equal(Object.getPrototypeOf(entry), Object.prototype, 'a published entry is a plain object');
  } finally {
    await reader.close();
  }
});

test('J3 control reader decodes each record with its own decoder across split reads and invalid UTF-8', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-decode-');
  const journal = controlJournal(world.dir, 'journal-decode.jsonl');
  const filler = 'x'.repeat(70_000);
  const split = journal.span(`{"kind":"terminal-draft-request-cancel","journalId":"split","sessionId":"猫🙂","clientRequestId":"\\u0041\\ud83d\\ude00","tsMs":10,"pad":"${filler}"}\n`);
  const crlf = journal.span('{"kind":"terminal-draft-request-cancel","journalId":"crlf","sessionId":"短读","clientRequestId":"r","tsMs":20}\r\n');
  const lone = journal.span('{"kind":"terminal-draft-request-cancel","journalId":"lone","sessionId":"\\ud800","clientRequestId":"r","tsMs":30}\n');
  journal.write();
  // A JSON string carrying a byte that is not valid UTF-8: the decoder must reproduce
  // Buffer#toString's replacement-character behavior, never throw and never merge records.
  const invalid = Buffer.concat([
    Buffer.from('{"kind":"terminal-draft-request-cancel","journalId":"invalid-utf8","sessionId":"', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('","clientRequestId":"r","tsMs":40}\n', 'utf8'),
  ]);
  fs.appendFileSync(journal.filePath, invalid);
  const invalidSpan = { startOffset: journal.span('').endOffset, endOffset: fs.statSync(journal.filePath).size };

  world.behavior.read = (handle, buffer, offset, length, position) =>
    handle.read(buffer, offset, Math.min(4093, length), position);
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    const records = await reader.read();
    assert.deepEqual(records.map(record => record.entry.journalId), ['split', 'crlf', 'lone', 'invalid-utf8'],
      'every valid record survives; reads are split at 4093 bytes and at the 64KiB window');
    const [splitRecord, crlfRecord, loneRecord, invalidRecord] = records;
    assert.equal(splitRecord.entry.sessionId, '猫🙂');
    assert.equal(splitRecord.entry.clientRequestId, 'A😀', 'JSON escapes decode exactly');
    assert.deepEqual([splitRecord.startOffset, splitRecord.endOffset], [split.startOffset, split.endOffset],
      'byte offsets stay exact across a window boundary inside one 70KiB record');
    assert.equal(crlfRecord.entry.sessionId, '短读');
    assert.deepEqual([crlfRecord.startOffset, crlfRecord.endOffset], [crlf.startOffset, crlf.endOffset]);
    assert.equal(loneRecord.entry.sessionId, '\ud800', 'a lone surrogate escape is preserved, like JSON.parse');
    assert.deepEqual([loneRecord.startOffset, loneRecord.endOffset], [lone.startOffset, lone.endOffset]);
    assert.equal(invalidRecord.entry.sessionId, '\ufffd', 'invalid UTF-8 becomes U+FFFD, like Buffer#toString');
    assert.deepEqual([invalidRecord.startOffset, invalidRecord.endOffset],
      [invalidSpan.startOffset, invalidSpan.endOffset]);
    for (const request of world.reads) {
      assert.ok(request.bytesRead > 0 && request.bytesRead <= 4093, `short read returned ${request.bytesRead} bytes`);
    }
  } finally {
    await reader.close();
  }
  assert.equal(world.opened.size, 0);
});

test('J3 control reader propagates truncation and invalid progress and always closes its handle', async t => {
  for (const failure of [
    { name: 'truncated', read: () => ({ bytesRead: 0 }), code: 'CTM_MEDIA_JOURNAL_TRUNCATED' },
    { name: 'progress', read: () => ({ bytesRead: NaN }), code: 'CTM_MEDIA_JOURNAL_READ_INVALID' },
  ]) {
    const world = controlReaderWorld(t, `ctm-j3-${failure.name}-`);
    const journal = controlJournal(world.dir, `journal-${failure.name}.jsonl`);
    journal.span('{"kind":"terminal-draft-request-cancel","journalId":"x","tsMs":1}\n');
    journal.write();
    world.behavior.read = async () => failure.read();
    const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
    try {
      await assert.rejects(reader.read(), { code: failure.code });
    } finally {
      await reader.close();
    }
    assert.equal(world.opened.size, 0, `${failure.name}: the owned read handle is closed`);
  }
});

test('J3 control reader retains a failed scan and only close() retries an unconfirmed descriptor', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-read-close-');
  const journal = controlJournal(world.dir, 'journal-read-close.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"x","tsMs":1}\n');
  journal.write();
  const cause = Object.assign(new Error('read failed'), { code: 'EIO' });
  const closeError = Object.assign(new Error('close failed'), { code: 'EIO' });
  world.behavior.read = async () => { throw cause; };
  world.behavior.closeError = closeError;
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    let rejection = null;
    await assert.rejects(reader.read(), error => { rejection = error; return error instanceof AggregateError; });
    assert.deepEqual(rejection.errors, [cause, closeError], 'the read failure stays first, the close failure second');
    assert.equal(rejection.cause, cause, 'the original read failure stays the cause');
    assert.equal(world.opened.size, 1, 'a close that could not be confirmed keeps the handle owned');

    const again = await reader.read().then(() => null, error => error);
    assert.equal(again, rejection, 'a failed scan is retained: no second handle is opened over an uncertain one');
    assert.equal(world.opens.length, 1);

    await assert.rejects(reader.close(), error => error instanceof AggregateError
      && error.errors.length === 1 && error.errors[0] === closeError, 'close() reports its unconfirmed descriptor');
    assert.equal(world.opened.size, 1, 'the descriptor is still owned while its close stays unconfirmed');

    // Release the injected fault, then confirm the REAL handle is released by the reader itself.
    delete world.behavior.closeError;
    await reader.close();
    assert.equal(world.opened.size, 0, 'once the fault clears, close() releases the real descriptor');
    await assert.rejects(reader.read(), { code: 'CTM_MEDIA_JOURNAL_READER_CLOSED' });
  } finally {
    delete world.behavior.closeError;
    await reader.close();
  }
  assert.equal(world.opened.size, 0, 'no descriptor survives the test');
});

test('J3 control reader orders records globally across boot files and ignores non-journal names', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-order-');
  const first = controlJournal(world.dir, 'journal-boot-a.jsonl');
  const firstSpan = first.span('{"kind":"terminal-draft-request-cancel","journalId":"a","tsMs":30}\n');
  first.write();
  const second = controlJournal(world.dir, 'journal-boot-b.jsonl');
  const secondEarly = second.span('{"kind":"terminal-draft-request-cancel","journalId":"b-early","tsMs":10}\n');
  const secondLate = second.span('{"kind":"terminal-draft-request-cancel","journalId":"b-late","tsMs":10}\n');
  second.write();
  const third = controlJournal(world.dir, 'journal-boot-c.jsonl');
  const thirdSpan = third.span('{"kind":"terminal-draft-request-cancel","journalId":"c","tsMs":10}\n');
  third.write();
  for (const name of ['notes.jsonl', 'journal-boot-a.jsonl.cursor', 'journal-boot.log', 'README.jsonl']) {
    fs.writeFileSync(path.join(world.dir, name), '{"kind":"terminal-draft-request-cancel","journalId":"foreign","tsMs":0}\n');
  }

  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    const records = await reader.read();
    assert.deepEqual(records.map(record => record.entry.journalId), ['b-early', 'b-late', 'c', 'a'],
      'equal timestamps fall back to file path, then to the record byte offset');
    assert.deepEqual(records.map(record => path.basename(record.filePath)),
      ['journal-boot-b.jsonl', 'journal-boot-b.jsonl', 'journal-boot-c.jsonl', 'journal-boot-a.jsonl']);
    assert.deepEqual(records.map(record => record.startOffset),
      [secondEarly.startOffset, secondLate.startOffset, thirdSpan.startOffset, firstSpan.startOffset]);
    assert.deepEqual(world.opens.map(open => path.basename(open.file)),
      ['journal-boot-a.jsonl', 'journal-boot-b.jsonl', 'journal-boot-c.jsonl'],
      'only journal-*.jsonl names are opened');
  } finally {
    await reader.close();
  }
  assert.equal(world.opened.size, 0);
});

test('J3 control reader is single-flight, retains its snapshot, and rejects once retired', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-lifecycle-');
  const journal = controlJournal(world.dir, 'journal-boot-a.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"one","tsMs":1}\n');
  journal.write();

  let assertions = 0;
  const reader = createMediaJournalControlReader({
    directory: world.dir,
    assertCurrent: async () => { assertions += 1; },
  });
  const [first, second] = await Promise.all([reader.read(), reader.read()]);
  assert.equal(first, second, 'concurrent reads share one scan');
  assert.equal(world.opens.length, 1, 'a shared scan opens the journal once');
  assert.ok(assertions > 2, 'the reader re-checks its owner around every await');
  const third = await reader.read();
  assert.equal(third, first, 'a later read returns the retained snapshot instead of re-scanning');
  assert.equal(world.opens.length, 1);
  await reader.close();
  assert.equal(world.opened.size, 0, 'close releases every descriptor it still owns');
  await assert.rejects(reader.read(), { code: 'CTM_MEDIA_JOURNAL_READER_CLOSED' }, 'read after close rejects');
  await reader.close();
});

test('J3 control reader reports a missing directory as empty and fails closed on other directory errors', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-dir-');
  const missing = createMediaJournalControlReader({
    directory: path.join(world.dir, 'never-created'),
    assertCurrent: async () => {},
  });
  try {
    const empty = await missing.read();
    assert.deepEqual(empty, []);
    assert.equal(await missing.read(), empty, 'the empty journal is a stable snapshot');
  } finally {
    await missing.close();
  }

  const denied = Object.assign(new Error('readdir denied'), { code: 'EACCES' });
  t.mock.method(fs.promises, 'readdir', async () => { throw denied; });
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  try {
    await assert.rejects(reader.read(), error => error === denied, 'only ENOENT is an empty journal');
  } finally {
    await reader.close();
  }
  assert.equal(world.opened.size, 0);
});

test('J3 control reader stops a pending read at its next boundary and never rethrows the delivered error', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-close-pending-');
  const journal = controlJournal(world.dir, 'journal-boot-a.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"one","tsMs":1}\n');
  journal.write();

  const entered = deferred();
  const release = deferred();
  world.behavior.read = async (handle, buffer, offset, length, position) => {
    entered.resolve();
    await release.promise;
    return handle.read(buffer, offset, length, position);
  };
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: async () => {} });
  const pending = reader.read();
  try {
    await entered.promise;
    const closing = reader.close();
    assert.equal(reader.close(), closing, 'concurrent closes join the same owned read and release operation');
    release.resolve();
    await assert.rejects(pending, { code: 'CTM_MEDIA_JOURNAL_READER_CLOSED' });
    await closing;
  } finally {
    release.resolve();
    await reader.close();
  }
  assert.equal(world.opened.size, 0, 'a read stopped at its boundary still releases its descriptor');
});

test('J3 control reader propagates a stale-owner assertion without publishing a record', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-stale-');
  const journal = controlJournal(world.dir, 'journal-boot-a.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"one","tsMs":1}\n');
  journal.write();

  const stale = Object.assign(new Error('owner generation changed'), { code: 'CTM_DRAFT_OWNER_STALE' });
  let bytesRead = 0;
  world.behavior.read = (handle, ...args) => { bytesRead += 1; return handle.read(...args); };
  const reader = createMediaJournalControlReader({
    directory: world.dir,
    assertCurrent: async () => { if (bytesRead > 0) throw stale; },
  });
  try {
    await assert.rejects(reader.read(), error => error === stale,
      'a stale context fails the read instead of publishing a half-scanned snapshot');
    assert.equal(world.reads.length, 1, 'the pending read stopped at its next boundary');
    assert.equal(world.opened.size, 0, 'a stale context still releases every descriptor it opened');
  } finally {
    await reader.close();
  }
});

test('J3 selective assembly keeps large selected values but never assembles ignored values or deep trees', async t => {
  const { Assembler } = require('stream-json/assembler.js');
  const world = controlReaderWorld(t, 'ctm-j3-selective-');
  const journal = controlJournal(world.dir, 'journal-selective.jsonl');
  const selected = 'selected-猫'.repeat(18000);
  const ignored = 'ignored'.repeat(300000);
  journal.span(`{"kind":"terminal-draft-request-cancel","journalId":"selective","sessionId":${JSON.stringify(selected)},"clientRequestId":"r","tsMs":1,"ignored":"${ignored}","deep":${'['.repeat(10000)}0${']'.repeat(10000)}}\n`);
  journal.write();
  const real = Assembler.prototype.stringValue;
  const values = [];
  t.mock.method(Assembler.prototype, 'stringValue', function (value) {
    values.push(value);
    return real.call(this, value);
  });
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
  try {
    const records = await reader.read();
    assert.equal(records[0].entry.sessionId, selected);
    assert.deepEqual(values, ['terminal-draft-request-cancel', 'selective', selected, 'r']);
    assert.equal('ignored' in records[0].entry, false);
    assert.equal('deep' in records[0].entry, false);
  } finally { await reader.close(); }
});

test('J3 trim accounting stays byte-exact with one-byte UTF8 reads and long whitespace runs', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-trim-split-');
  const journal = controlJournal(world.dir, 'journal-trim-split.jsonl');
  const span = journal.span('\ufeff\u00a0{"kind":"terminal-draft-request-cancel","journalId":"utf8","sessionId":"猫🙂","tsMs":1}\u2028\ufeff\n');
  journal.write();
  world.behavior.read = (handle, buffer, offset, length, position) => handle.read(buffer, offset, Math.min(1, length), position);
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
  try {
    const [record] = await reader.read();
    assert.equal(record.entry.sessionId, '猫🙂');
    assert.deepEqual([record.startOffset, record.endOffset], [span.startOffset, span.endOffset]);
  } finally { await reader.close(); }

  delete world.behavior.read;
  fs.writeFileSync(journal.filePath, ' \ufeff'.repeat(25000) + '{"kind":"terminal-draft-request-cancel","journalId":"padded","tsMs":1}'
    + '\u00a0\t'.repeat(25000) + '\n');
  const padded = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
  try {
    assert.equal((await padded.read())[0].entry.journalId, 'padded');
  } finally { await padded.close(); }
});

test('J3 control reader never interprets a falsy stat rejection as an empty journal', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-falsy-stat-');
  const journal = controlJournal(world.dir, 'journal-falsy-stat.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"pending","tsMs":1}\n');
  journal.write();
  world.behavior.stat = async () => { throw null; };
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
  try {
    await assert.rejects(reader.read(), reason => reason === null);
  } finally { await reader.close(); }
  assert.equal(world.opened.size, 0);
});

test('J3 unconfirmed close remains a failure even when its rejection value is falsy', async t => {
  for (const value of [undefined, null, false, 0]) {
    await t.test(String(value), async subtest => {
      const world = controlReaderWorld(subtest, 'ctm-j3-falsy-close-');
      const journal = controlJournal(world.dir, 'journal-falsy-close.jsonl');
      journal.span('{"kind":"terminal-draft-request-cancel","journalId":"pending","tsMs":1}\n');
      journal.write();
      const readError = new Error('controlled read failure');
      world.behavior.read = async () => { throw readError; };
      world.behavior.closeError = value;
      const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
      try {
        await assert.rejects(reader.read(), error => error instanceof AggregateError
          && error.cause === readError && error.errors[0] === readError && error.errors[1] === value);
        assert.equal(world.opened.size, 1, 'unconfirmed actual handle remains owned');
        await assert.rejects(reader.close(), error => error instanceof AggregateError
          && error.errors.length === 1 && error.errors[0] === value);
        assert.equal(world.opened.size, 1);
      } finally {
        delete world.behavior.closeError;
        await reader.close();
      }
      assert.equal(world.opened.size, 0);
    });
  }
});

test('J3 control recovery reads only the same handle captured prefix when a journal grows', async t => {
  const world = controlReaderWorld(t, 'ctm-j3-snapshot-');
  const journal = controlJournal(world.dir, 'journal-snapshot.jsonl');
  journal.span('{"kind":"terminal-draft-request-cancel","journalId":"captured","tsMs":1}\n');
  journal.write();
  let statCalls = 0;
  let capturedSize;
  world.behavior.stat = async handle => {
    const stat = await handle.stat();
    capturedSize = stat.size;
    statCalls += 1;
    fs.appendFileSync(journal.filePath, '{"kind":"terminal-draft-request-cancel","journalId":"later","tsMs":2}\n');
    return stat;
  };
  const reader = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
  try {
    assert.deepEqual((await reader.read()).map(record => record.entry.journalId), ['captured']);
    assert.equal(statCalls, 1);
    assert.equal(world.opens.length, 1);
    assert.ok(world.reads.every(request => request.position + request.length <= capturedSize));
  } finally { await reader.close(); }
  delete world.behavior.stat;
  const next = createMediaJournalControlReader({ directory: world.dir, assertCurrent: () => {} });
  try {
    assert.deepEqual((await next.read()).map(record => record.entry.journalId), ['captured', 'later']);
  } finally { await next.close(); }
});

test('J2 reader propagates a real read failure unchanged and closes both owned handles', async t => {
  const world = ownedWorld(t, 'ctm-j2-read-eio-');
  const fixturePath = path.join(world.dir, 'journal-j2-read-eio.jsonl');
  const bootPath = path.join(world.dir, 'journal-j2-read-eio-boot.jsonl');
  const line = `${JSON.stringify({ journalId: 'eio', tsMs: 1 })}\n`;
  fs.writeFileSync(fixturePath, line);
  const cause = Object.assign(new Error('read failed'), { code: 'EIO' });
  const reader = interceptJournalReader(t, world, fixturePath, { read: async () => { throw cause; } });
  const append = interceptJournalAppend(t, world, bootPath);

  await assert.rejects(
    createMediaJournal({ dir: world.dir, bootId: 'j2-read-eio-boot' }),
    error => error === cause,
  );
  assert.deepEqual(reader.closes, ['closed'], 'the owned reader handle is closed');
  assert.deepEqual(append, ['close', 'closed'], 'a read failure never leaks the owned append handle');
  assert.equal(fs.readFileSync(fixturePath, 'utf8'), line);
});

test('J2 startup rejects a malformed complete journal line and closes both owned handles', async t => {
  const world = ownedWorld(t, 'ctm-j2-malformed-');
  const fixturePath = path.join(world.dir, 'journal-j2-malformed.jsonl');
  const bootPath = path.join(world.dir, 'journal-j2-malformed-boot.jsonl');
  const malformed = '{"journalId":"bad",}\n';
  fs.writeFileSync(fixturePath, malformed);
  const reader = interceptJournalReader(t, world, fixturePath);
  const append = interceptJournalAppend(t, world, bootPath);

  await assert.rejects(
    createMediaJournal({ dir: world.dir, bootId: 'j2-malformed-boot' }),
    error => error instanceof SyntaxError,
  );
  assert.deepEqual(reader.closes, ['closed'], 'the owned reader handle is closed');
  assert.deepEqual(append, ['close', 'closed'], 'the owned append handle is closed instead of leaked');
  assert.equal(fs.readFileSync(fixturePath, 'utf8'), malformed, 'the malformed bytes are never rewritten');
  assert.equal(fs.existsSync(bootPath), true, 'the boot file is never truncated or unlinked');
});

test('J2 startup aggregates a failing append close with the original journal error after closing', async t => {
  const world = ownedWorld(t, 'ctm-j2-close-failure-');
  const fixturePath = path.join(world.dir, 'journal-j2-close-failure.jsonl');
  const bootPath = path.join(world.dir, 'journal-j2-close-boot.jsonl');
  const malformed = '{"journalId":"bad",}\n';
  fs.writeFileSync(fixturePath, malformed);
  const closeError = Object.assign(new Error('close failed'), { code: 'EIO' });
  const reader = interceptJournalReader(t, world, fixturePath);
  const append = interceptJournalAppend(t, world, bootPath, { closeError });

  let rejection;
  await assert.rejects(
    createMediaJournal({ dir: world.dir, bootId: 'j2-close-boot' }),
    error => { rejection = error; return error instanceof AggregateError; },
  );
  assert.ok(rejection.errors[0] instanceof SyntaxError, 'the primary error is the JSON.parse failure');
  assert.equal(rejection.errors[1], closeError);
  assert.equal(rejection.cause, rejection.errors[0], 'the original error stays the cause');
  assert.deepEqual(append, ['close', 'closed'], 'the real close completes before the injected failure is thrown');
  assert.deepEqual(reader.closes, ['closed']);
  assert.equal(fs.readFileSync(fixturePath, 'utf8'), malformed, 'the malformed bytes are never rewritten');
});

test('J2 startup preserves a reader stat failure and closes both handles', async t => {
  const world = ownedWorld(t, 'ctm-j2-stat-failure-');
  const fixturePath = path.join(world.dir, 'journal-stat.jsonl');
  fs.writeFileSync(fixturePath, '7\n');
  const cause = Object.assign(new Error('injected reader stat failure'), { code: 'EIO' });
  const reader = interceptJournalReader(t, world, fixturePath, { stat: async () => { throw cause; } });
  const append = interceptJournalAppend(t, world, path.join(world.dir, 'journal-stat-boot.jsonl'));
  await assert.rejects(createMediaJournal({ dir: world.dir, bootId: 'stat-boot' }), error => error === cause);
  assert.deepEqual(reader.closes, ['closed']);
  assert.deepEqual(append, ['close', 'closed']);
  assert.equal(fs.readFileSync(fixturePath, 'utf8'), '7\n');
});

test('J2 reader retains its original read error when closing that reader also fails', async t => {
  const world = ownedWorld(t, 'ctm-j2-reader-close-');
  const fixturePath = path.join(world.dir, 'journal-reader-close.jsonl');
  fs.writeFileSync(fixturePath, '7\n');
  const cause = Object.assign(new Error('injected read failure'), { code: 'EIO' });
  const closeError = Object.assign(new Error('injected reader close failure'), { code: 'EIO' });
  const reader = interceptJournalReader(t, world, fixturePath, {
    read: async () => { throw cause; }, closeError,
  });
  const append = interceptJournalAppend(t, world, path.join(world.dir, 'journal-reader-close-boot.jsonl'));
  await assert.rejects(createMediaJournal({ dir: world.dir, bootId: 'reader-close-boot' }), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [cause, closeError]);
    assert.equal(error.cause, cause);
    return true;
  });
  assert.deepEqual(reader.closes, ['closed'], 'the real reader close precedes the injected failure');
  assert.deepEqual(append, ['close', 'closed']);
});

test('J2 startup closes its append handle when directory durability fails before refresh', async t => {
  const world = ownedWorld(t, 'ctm-j2-directory-sync-');
  const append = interceptJournalAppend(t, world, path.join(world.dir, 'journal-directory-boot.jsonl'));
  const cause = Object.assign(new Error('injected journal directory sync failure'), { code: 'EIO' });
  const realOpen = fs.promises.open.bind(fs.promises);
  let directoryClosed = false;
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    const handle = await realOpen(file, flags, ...rest);
    if (path.resolve(String(file)) !== world.dir || flags !== 'r') return handle;
    world.handles.add(handle);
    return {
      sync: async () => { throw cause; },
      close: async () => {
        await handle.close(); world.handles.delete(handle); directoryClosed = true;
      },
    };
  });
  await assert.rejects(createMediaJournal({ dir: world.dir, bootId: 'directory-boot' }), error => error === cause);
  assert.equal(directoryClosed, true);
  assert.deepEqual(append, ['close', 'closed']);
});

test('J2 reader refuses invalid byte progress instead of publishing an uninitialized prefix', async t => {
  for (const bytesRead of [-1, NaN, 99]) {
    const world = ownedWorld(t, 'ctm-j2-invalid-progress-');
    const fixturePath = path.join(world.dir, 'journal-progress.jsonl');
    fs.writeFileSync(fixturePath, '7\n');
    let reads = 0;
    const reader = interceptJournalReader(t, world, fixturePath, {
      read: async (_handle, buffer) => {
        if (++reads > 1) throw new Error('The reader retried invalid progress');
        buffer.fill(0);
        return { bytesRead };
      },
    });
    const append = interceptJournalAppend(t, world, path.join(world.dir, 'journal-progress-boot.jsonl'));
    await assert.rejects(createMediaJournal({ dir: world.dir, bootId: 'progress-boot' }),
      { code: 'CTM_MEDIA_JOURNAL_READ_INVALID' });
    assert.deepEqual(reader.closes, ['closed']);
    assert.deepEqual(append, ['close', 'closed']);
    t.mock.restoreAll();
  }
});
