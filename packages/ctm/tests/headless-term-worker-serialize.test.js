'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const test = require('node:test');
const {
  MAX_SNAPSHOT_SCROLLBACK_ROWS,
  normalizeSnapshotScrollbackRows,
} = require('../lib/terminal-snapshot-options');
const { hangGuardMsFor } = require('../../../tools/wait-for');

function createWorker() {
  return new Worker(path.join(__dirname, '..', 'workers', 'headless-term-worker.js'));
}

// The local worker-message poller's deadline is this file's hang guard: a decode that never
// replies fails with the label below rather than on a shortened 5 s verdict.
function waitFor(worker, predicate, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for worker response'));
    }, timeoutMs);
    const onMessage = (msg) => {
      if (!predicate(msg)) return;
      cleanup();
      resolve(msg);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    function cleanup() {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
    }
    worker.on('message', onMessage);
    worker.on('error', onError);
  });
}

async function request(worker, msg, predicate) {
  const pending = waitFor(worker, predicate || ((reply) => reply.requestId === msg.requestId));
  worker.postMessage(msg);
  return pending;
}

test('headless serialize honors requested scrollback rows', async () => {
  const worker = createWorker();
  try {
    const sessionId = `serialize-scrollback-${Date.now()}`;
    worker.postMessage({ type: 'create', sessionId, cols: 40, rows: 5 });
    const lines = Array.from({ length: 30 }, (_, i) => `SERIALIZE_LINE_${String(i).padStart(2, '0')}`);

    await request(worker, {
      type: 'feed',
      sessionId,
      requestId: 'feed-lines',
      data: lines.join('\r\n') + '\r\n',
    });

    const limited = await request(worker, {
      type: 'serialize',
      sessionId,
      requestId: 'serialize-limited',
      scrollback: 2,
    });

    assert.match(limited.data, /SERIALIZE_LINE_29/);
    assert.equal(limited.scrollback, 2);
    assert.doesNotMatch(limited.data, /SERIALIZE_LINE_00/);
    assert.doesNotMatch(limited.data, /SERIALIZE_LINE_10/);
  } finally {
    await worker.terminate();
  }
});

test('headless serialize omits pre-clear scrollback immediately after synchronized 3J clear', async () => {
  const worker = createWorker();
  try {
    const sessionId = `serialize-recent-clear-${Date.now()}`;
    worker.postMessage({ type: 'create', sessionId, cols: 40, rows: 5 });
    const oldLines = Array.from({ length: 20 }, (_, i) => `OLD_SCROLLBACK_${i}`);

    await request(worker, {
      type: 'feed',
      sessionId,
      requestId: 'feed-old-scrollback',
      data: oldLines.join('\r\n') + '\r\n',
    });
    await request(worker, {
      type: 'feed',
      sessionId,
      requestId: 'feed-full-clear',
      data: '\x1b[?2026h\x1b[2J\x1b[3J\x1b[HLATEST_AFTER_CLEAR\x1b[?2026l',
    });

    const serialized = await request(worker, {
      type: 'serialize',
      sessionId,
      requestId: 'serialize-after-clear',
      scrollback: 100,
    });

    assert.match(serialized.data, /LATEST_AFTER_CLEAR/);
    assert.doesNotMatch(serialized.data, /OLD_SCROLLBACK_/);
    assert.equal(serialized.scrollback, 0);
  } finally {
    await worker.terminate();
  }
});

test('mirror-status exposes a bounded normal-buffer seam proof after a settled 3J frontier', async () => {
  const worker = createWorker();
  try {
    const sessionId = `mirror-seam-proof-${Date.now()}`;
    worker.postMessage({ type: 'create', sessionId, cols: 40, rows: 5 });
    await request(worker, {
      type: 'feed', sessionId, requestId: 'proof-old',
      data: Array.from({ length: 20 }, (_, i) => `OLD_${i}`).join('\r\n') + '\r\n',
    });
    await request(worker, {
      type: 'feed', sessionId, requestId: 'proof-clear',
      data: '\x1b[?2026h\x1b[2J\x1b[3J\x1b[H' + Array.from({ length: 12 }, (_, i) => `AFTER_${i}`).join('\r\n') + '\x1b[?2026l',
    });
    // The proof is legitimately absent until the capture's archive.bounds() disk read
    // resolves the row base; flush-archive awaits that `ready`, so it is the barrier.
    await request(worker, { type: 'flush-archive', sessionId, requestId: 'proof-flush' },
      (m) => m.type === 'archive-flushed' && m.requestId === 'proof-flush');
    const status = await request(worker, {
      type: 'mirror-status', sessionId, requestId: 'proof-status',
    });
    assert.equal(status.known, true);
    assert.deepEqual(Object.keys(status.seamProof).sort(), ['algorithm', 'archiveAnsiDigest', 'cols', 'digests', 'normalBufferLength', 'row0', 'rows']);
    assert.equal(status.seamProof.algorithm, 'sha256-cell-v1');
    assert.equal(status.seamProof.cols, 40);
    assert.equal(status.seamProof.rows, 5);
    assert.ok(status.seamProof.normalBufferLength > status.seamProof.rows);
    assert.equal(status.seamProof.digests.length, 3);
    assert.ok(status.seamProof.digests.every((value) => /^[0-9a-f]{64}$/.test(value)));
    assert.match(status.seamProof.archiveAnsiDigest, /^[0-9a-f]{64}$/);
    assert.ok(Number.isFinite(status.seamProof.row0));
  } finally {
    await worker.terminate();
  }
});

test('headless getRows exposes terminal wrap metadata', async () => {
  const worker = createWorker();
  try {
    const sessionId = `visible-rows-wrap-${Date.now()}`;
    worker.postMessage({ type: 'create', sessionId, cols: 24, rows: 6 });

    await request(worker, {
      type: 'feed',
      sessionId,
      requestId: 'feed-wrapped-prompt',
      data: '› This prompt wraps onto the next terminal row for mobile grouping\r\n',
    });

    const reply = await request(worker, {
      type: 'getRows',
      sessionId,
      requestId: 'get-visible-rows',
    });
    const visible = reply.rows.filter((row) => String(row.text || '').trim());

    assert.equal(reply.type, 'rows');
    assert.match(visible.map((row) => row.text).join(' '), /This prompt wraps/);
    assert.equal(visible[0].wrapped, false);
    assert.equal(visible.some((row, index) => index > 0 && row.wrapped), true);
  } finally {
    await worker.terminate();
  }
});

test('snapshot scrollback cap allows large restore windows', () => {
  assert.equal(MAX_SNAPSHOT_SCROLLBACK_ROWS, 10000);
  assert.equal(normalizeSnapshotScrollbackRows(2500), 2500);
  assert.equal(normalizeSnapshotScrollbackRows(50000), 10000);
});

// A design change flipped MIRROR_FOREGROUND_ROWS from 10000 to 2000: the old contract ("the
// mirror itself retains whatever you ask for, up to MAX_SNAPSHOT_SCROLLBACK_ROWS") is
// gone by design -- the mirror now caps at 2000 rows no matter what `scrollback` a
// caller requests, and depth beyond that cap is served by the on-disk archive top-up
// (lib/terminal-archive-topup.js), not by growing the live mirror. This test locks the
// NEW contract: the serialize response's `mirrorScrollbackRows` truthfully reports the
// mirror's own (capped) depth, and `archiveNextAbsRow` is real, non-null metadata a
// caller can use to fetch the trimmed remainder from the archive -- not just a mirror
// dump. It must FAIL if either field regresses to undefined/null/stale.
test('headless worker caps the mirror at 2000 rows and reports archive metadata for the remainder', async () => {
  const worker = createWorker();
  try {
    const sessionId = `serialize-large-scrollback-${Date.now()}`;
    worker.postMessage({ type: 'create', sessionId, cols: 80, rows: 5 });
    const lines = Array.from({ length: 2500 }, (_, i) => `LARGE_SCROLLBACK_LINE_${String(i).padStart(4, '0')}`);

    await request(worker, {
      type: 'feed',
      sessionId,
      requestId: 'feed-large-lines',
      data: lines.join('\r\n') + '\r\n',
    });

    // Force the capture attachment's archive.bounds() lookup to resolve (see
    // lib/scrollback-archive-capture.js's `ready`) before reading archiveNextAbsRow --
    // otherwise this races the same async lookup and can observe a transient null.
    await request(worker, { type: 'flush-archive', sessionId, requestId: 'flush-before-serialize' },
      (m) => m.type === 'archive-flushed' && m.requestId === 'flush-before-serialize');

    const large = await request(worker, {
      type: 'serialize',
      sessionId,
      requestId: 'serialize-large',
      scrollback: 2500,
    });

    // The mirror never exceeds its 2000-row cap, regardless of what was requested.
    assert.equal(large.scrollback, 2500, 'the request itself is echoed back uncapped');
    assert.ok(large.mirrorScrollbackRows <= 2000, `mirror must not exceed its 2000-row cap, got ${large.mirrorScrollbackRows}`);
    assert.ok(large.mirrorScrollbackRows >= 1990, `mirror should be nearly full under a 2500-row burst, got ${large.mirrorScrollbackRows}`);

    // The earliest rows are gone from the mirror -- they were trimmed to the archive.
    assert.doesNotMatch(large.data, /LARGE_SCROLLBACK_LINE_0000/, 'row 0 was trimmed out of the 2000-row mirror');
    // The newest rows are still live in the mirror.
    assert.match(large.data, /LARGE_SCROLLBACK_LINE_2499/, 'the most recent row is still in the mirror');

    // The NEW metadata: archiveNextAbsRow must be real (not null/undefined) -- a caller
    // (server.js's _composeActivationArchiveTopup) uses it to read the archive tail
    // [0, archiveNextAbsRow - 2] and prepend it ahead of this mirror content (the row at
    // archiveNextAbsRow - 1 is the mirror's own oldest retained row -- the capture's
    // "index 0 is already archived" invariant -- so the seam stops one short). If this
    // metadata regresses to null, the top-up mechanism silently stops working even
    // though the mirror capped correctly -- this assertion is what catches that.
    assert.equal(typeof large.archiveNextAbsRow, 'number', 'serialize must report a real archiveNextAbsRow, not null/undefined');
    assert.ok(large.archiveNextAbsRow > 0, 'some rows were genuinely archived beyond the mirror cap');
    assert.ok(large.archiveNextAbsRow < 2500, 'archive cursor cannot exceed the total rows ever written');

    // Together, the archived rows [0, archiveNextAbsRow - 1] and the mirror's own
    // distinct rows must account for every one of the 2500 written rows, with exactly a
    // one-row overlap at the seam (the archive's newest row IS the mirror's oldest
    // retained row -- the capture's "index 0 is already archived" invariant; the top-up
    // caller therefore prepends only through archiveNextAbsRow - 2).
    const distinctInMirror = new Set(large.data.match(/LARGE_SCROLLBACK_LINE_\d{4}/g) || []).size;
    const accounted = large.archiveNextAbsRow + distinctInMirror;
    assert.ok(accounted >= 2500 && accounted <= 2501,
      `archive (${large.archiveNextAbsRow}) + mirror-distinct (${distinctInMirror}) must cover all 2500 written rows, got ${accounted}`);
  } finally {
    await worker.terminate();
  }
});
