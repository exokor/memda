'use strict';

// Unit coverage for embeddings/readiness.js — the small
// per-process "can I embed right now, and if not why" module that loops/backfill.js
// consults instead of assuming a boot job in another scheduler child made this process
// ready.
//
// Pure unit: readiness.js resolves the embeddings module, the kv writer and the brain
// ONLY inside functions, and this file feeds every one of them through the module's own
// test seam — so no brain DB, no sqlite-vec and no HTTP server are involved here. The
// cross-process form of the same contract lives in
// tests-integration/embeddings-cross-process.test.js.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const readiness = require('../embeddings/readiness');

// An in-memory kv double: readiness.js reaches it through _setReadinessDepsForTesting,
// so no better-sqlite3 / brain require is pulled in by this test.
function makeKv() {
  const store = new Map();
  return {
    store,
    getKv: (key) => (store.has(key) ? store.get(key) : null),
    setKv: (key, value) => { store.set(key, value); return { ok: true }; },
  };
}

function stubEmbeddings({ vecLoaded = true, model = 'nomic-embed-text' } = {}) {
  return {
    ensureVecLoaded: () => vecLoaded,
    getEmbeddingModel: () => model,
  };
}

describe('embeddings/readiness', () => {
  let kv = null;

  beforeEach(() => {
    kv = makeKv();
  });

  afterEach(() => {
    // Restore the real dependencies so a later file in the same process is unaffected.
    readiness._setReadinessDepsForTesting({ embeddings: null, kv: null });
  });

  it('reports reason "no_model" when sqlite-vec loaded but no model is selected', () => {
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings({ model: null }), kv });
    assert.deepEqual(readiness.ensureEmbeddingsReady(), { ready: false, reason: 'no_model', model: null });
  });

  it('reports reason "vec_unavailable" when sqlite-vec cannot load in this process', () => {
    readiness._setReadinessDepsForTesting({
      embeddings: stubEmbeddings({ vecLoaded: false, model: 'nomic-embed-text' }),
      kv,
    });
    // vec first: a process without the extension cannot embed even if a model is configured.
    assert.deepEqual(readiness.ensureEmbeddingsReady(), { ready: false, reason: 'vec_unavailable', model: null });
  });

  it('reports ready with the active model when both prerequisites hold', () => {
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings(), kv });
    assert.deepEqual(readiness.ensureEmbeddingsReady(), {
      ready: true, reason: 'ok', model: 'nomic-embed-text',
    });
  });

  it('record EmbedSkip / readLastEmbedSkip round-trip at kv backfill:embed:last_skip', async () => {
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings(), kv });
    assert.equal(await readiness.recordEmbedSkip('provider_backoff', 'transient_provider'), true);

    const raw = kv.getKv(readiness.SKIP_KEY);
    assert.equal(readiness.SKIP_KEY, 'backfill:embed:last_skip');
    assert.deepEqual(JSON.parse(raw).reason, 'provider_backoff');
    assert.deepEqual(JSON.parse(raw).detail, 'transient_provider');
    assert.equal(typeof JSON.parse(raw).at, 'number');

    const last = readiness.readLastEmbedSkip();
    assert.equal(last.reason, 'provider_backoff');
    assert.equal(last.detail, 'transient_provider');
  });

  it('recordEmbedSkip(null) clears the gauge — that is what a slice that embedded does', async () => {
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings(), kv });
    await readiness.recordEmbedSkip('no_model', 'stale');
    assert.equal(readiness.readLastEmbedSkip().reason, 'no_model');

    assert.equal(await readiness.recordEmbedSkip(null), true);
    assert.equal(kv.getKv(readiness.SKIP_KEY), null);
    assert.equal(readiness.readLastEmbedSkip(), null);
  });

  it('recordNotReadySkip records the readiness reason and doubles as the "may I run?" answer', async () => {
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings({ model: null }), kv });
    assert.equal(await readiness.recordNotReadySkip('slice'), true);
    assert.equal(readiness.readLastEmbedSkip().reason, 'no_model');

    kv.setKv(readiness.SKIP_KEY, null);
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings(), kv });
    assert.equal(await readiness.recordNotReadySkip('slice'), false, 'a ready process must not record a skip');
    assert.equal(kv.getKv(readiness.SKIP_KEY), null);
  });

  it('a readiness check that throws answers "vec_unavailable" instead of rejecting the slice', () => {
    readiness._setReadinessDepsForTesting({
      embeddings: { ensureVecLoaded: () => { throw new Error('sqlite-vec blew up'); } },
      kv,
    });
    const originalError = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(readiness.ensureEmbeddingsReady(), { ready: false, reason: 'vec_unavailable', model: null });
    } finally {
      console.error = originalError;
    }
  });

  it('a malformed gauge reads as "no skip" rather than throwing into the setup route', () => {
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings(), kv });
    kv.setKv(readiness.SKIP_KEY, '{"reason": "no_mo');
    assert.equal(readiness.readLastEmbedSkip(), null);
  });

  it('a kv write failure is reported, never fatal to the slice trying to report', async () => {
    const failingKv = {
      getKv: () => null,
      setKv: () => { throw new Error('kv unavailable'); },
    };
    readiness._setReadinessDepsForTesting({ embeddings: stubEmbeddings(), kv: failingKv });
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => { logged.push(args.join(' ')); };
    try {
      assert.equal(await readiness.recordEmbedSkip('no_model'), false);
    } finally {
      console.error = originalError;
    }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /could not record embed skip/);
  });
});
