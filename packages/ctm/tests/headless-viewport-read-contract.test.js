'use strict';
// Contract pin against the REAL headless worker (not a mock): a getViewportText reply must carry
// enough state for the caller to tell "the screen is blank" apart from "there is no readable
// mirror". Both used to arrive as text:'' , and the resume lifecycle turned that ambiguity into a
// false "the agent never reached an interactive composer" verdict.

const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const test = require('node:test');
const { hangGuardMsFor } = require('../../../tools/wait-for');

function createWorker() {
  return new Worker(path.join(__dirname, '..', 'workers', 'headless-term-worker.js'));
}

// The local worker-message poller's deadline is this file's hang guard: a reply that never
// arrives fails with the message below rather than on a shortened 5 s verdict.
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
    const onError = (err) => { cleanup(); reject(err); };
    function cleanup() {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
    }
    worker.on('message', onMessage);
    worker.on('error', onError);
  });
}

function viewportText(worker, sessionId, requestId) {
  const done = waitFor(worker, (m) => m.type === 'viewport-text' && m.requestId === requestId);
  worker.postMessage({ type: 'getViewportText', sessionId, requestId });
  return done;
}

// `feed` acks by requestId, so awaiting it guarantees the bytes are in the mirror before we read.
function feed(worker, sessionId, requestId, data, extra = {}) {
  const done = waitFor(worker, (m) => m.requestId === requestId);
  worker.postMessage({ type: 'feed', sessionId, requestId, data, ...extra });
  return done;
}

test('a session with no mirror is reported as missing, not as a blank screen', async () => {
  const worker = createWorker();
  try {
    const resp = await viewportText(worker, 'never-created-session', 'req-missing');
    assert.equal(resp.text, '');
    assert.equal(resp.missing, true, 'must flag the absent mirror');
    assert.equal(resp.rows, 0);
    assert.equal(resp.cols, 0);
  } finally {
    await worker.terminate();
  }
});

test('a live but blank mirror is reported as present with real dimensions', async () => {
  const worker = createWorker();
  try {
    const sessionId = 'blank-session';
    worker.postMessage({ type: 'create', sessionId, cols: 40, rows: 5 });
    const resp = await viewportText(worker, sessionId, 'req-blank');
    // Same empty text as the missing case above — the ONLY thing that distinguishes them is the
    // mirror state, which is exactly why it has to be on the wire.
    assert.equal(resp.missing, false, 'a real mirror must not look missing');
    assert.equal(resp.rows, 5);
    assert.equal(resp.cols, 40);
    assert.equal(resp.text.trim(), '', 'nothing was written, so the screen really is blank');
  } finally {
    await worker.terminate();
  }
});

test('a mirror holding a composer returns its text with dimensions', async () => {
  const worker = createWorker();
  try {
    const sessionId = 'composer-session';
    worker.postMessage({ type: 'create', sessionId, cols: 40, rows: 5 });
    await feed(worker, sessionId, 'feed-composer', '> \r\n? for shortcuts');
    const resp = await viewportText(worker, sessionId, 'req-composer');
    assert.equal(resp.missing, false);
    assert.ok(resp.rows > 0 && resp.cols > 0);
    assert.match(resp.text, /\? for shortcuts/);
  } finally {
    await worker.terminate();
  }
});

test('viewport provenance distinguishes restored seed from subsequent live PTY output', async () => {
  const worker = createWorker();
  try {
    const sessionId = 'provenance-session';
    worker.postMessage({ type: 'create', sessionId, cols: 60, rows: 8 });
    await feed(worker, sessionId, 'feed-seed', '> \r\ngpt-5.6-sol xhigh - ~/repo', { seed: true });
    const seeded = await viewportText(worker, sessionId, 'req-seeded');
    assert.equal(seeded.seedProvenance, 'seed-only');
    assert.equal(seeded.liveBytesSinceSeed, 0);

    await feed(worker, sessionId, 'feed-live', '\r\n> \r\ngpt-5.6-sol xhigh - ~/repo');
    const live = await viewportText(worker, sessionId, 'req-live');
    assert.equal(live.seedProvenance, 'live');
    assert.ok(live.liveBytesSinceSeed > 0);
  } finally {
    await worker.terminate();
  }
});

test('first mirror update after an input note carries its monotonic echo sequence', async () => {
  const worker = createWorker();
  try {
    const sessionId = 'echo-sequence-session';
    worker.postMessage({ type: 'create', sessionId, cols: 60, rows: 8 });
    worker.postMessage({ type: 'note-input', sessionId, inputSeq: 17 });
    await feed(worker, sessionId, 'feed-echo', 'a');
    const live = await viewportText(worker, sessionId, 'req-echo');
    assert.equal(live.echoedThroughInputSeq, 17);
  } finally {
    await worker.terminate();
  }
});

test('readiness text excludes seeded composer content', async () => {
  const worker = createWorker();
  try {
    const sessionId = 'seed-live-readiness';
    worker.postMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
    await feed(
      worker,
      sessionId,
      'feed-readiness-seed',
      '> seeded composer\r\ngpt-5.6-sol xhigh - ~/repo',
      { seed: true },
    );
    await feed(worker, sessionId, 'feed-readiness-live', 'background progress tick');
    const read = await viewportText(worker, sessionId, 'req-readiness');

    assert.equal(read.seedProvenance, 'live');
    // A seeded write
    // now pushes its own rows into scrollback as soon as it applies -- the seed's content
    // is never visible in the CURRENT viewport again, seeded-composer or not. This used to
    // assert the opposite (the seed's rows were still readable in `text`); that was the
    // pre-existing viewport-covering bug this change exists to fix, not a contract worth
    // keeping.
    assert.doesNotMatch(read.text, /seeded composer/);
    assert.match(read.readinessText, /background progress tick/);
    assert.doesNotMatch(read.readinessText, /seeded composer/);
  } finally {
    await worker.terminate();
  }
});
