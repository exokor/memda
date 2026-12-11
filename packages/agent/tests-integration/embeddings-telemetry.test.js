'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const brain = require('../brain');
const embeddings = require('../embeddings');
const telemetry = require('../telemetry');

function captureTelemetry() {
  const events = [];
  const original = telemetry.track;
  telemetry.track = (event, meta) => events.push({ event, meta });
  return {
    events,
    restore: () => { telemetry.track = original; },
  };
}

function saveEnv() {
  const keys = [
    'MEMDA_EMBEDDING_MODEL',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'VOYAGE_API_KEY',
    'OPENAI_API_KEY',
    'OLLAMA_BASE_URL',
    'MEMDA_DISABLE_OLLAMA',
  ];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

async function withTempBrain(fn) {
  const restoreEnv = saveEnv();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-embed-telemetry-'));
  try {
    process.env.MEMDA_DISABLE_OLLAMA = '1';
    delete process.env.MEMDA_EMBEDDING_MODEL;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.VOYAGE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OLLAMA_BASE_URL;
    try { brain.closeDb(); } catch {}
    brain.initDb(path.join(tmpDir, 'brain.db'));
    brain.setOwner('name', 'Telemetry Test');
    embeddings._resetForTesting();
    await fn();
  } finally {
    try { brain.closeDb(); } catch {}
    embeddings._resetForTesting();
    restoreEnv();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('embedding status telemetry reports setup visibility once per state bucket', async () => {
  await withTempBrain(async () => {
    embeddings.ensureVecLoaded();
    const captured = captureTelemetry();
    try {
      embeddings.trackEmbeddingSetupView();
      embeddings.trackEmbeddingSetupView();

      const statusEvents = captured.events.filter((entry) => entry.event === 'embedding_status');
      assert.equal(statusEvents.length, 1);
      assert.equal(statusEvents[0].meta.reason, 'setup_view');
      assert.match(statusEvents[0].meta.state, /^(ready|no_provider|sqlite_vec_unavailable)$/);
      assert.equal(typeof statusEvents[0].meta.setup_action, 'string');
      assert.equal(typeof statusEvents[0].meta.sqlite_vec_reason, 'string');
      assert.equal(statusEvents[0].meta.provider, 'none');
      assert.equal(statusEvents[0].meta.embedded_bucket, '0');
    } finally {
      captured.restore();
    }
  });
});

test('embedding provider switch telemetry records success and status snapshot', async () => {
  await withTempBrain(async () => {
    process.env.GOOGLE_API_KEY = 'test-google-key';
    embeddings.ensureVecLoaded();
    const captured = captureTelemetry();
    try {
      const result = await embeddings.switchProvider('text-embedding-004');
      assert.equal(result.ok, true);

      const switchEvent = captured.events.find((entry) => entry.event === 'embedding_provider_switch');
      assert.ok(switchEvent, 'expected provider switch telemetry');
      assert.equal(switchEvent.meta.ok, 1);
      assert.equal(switchEvent.meta.reason, 'success');
      assert.equal(switchEvent.meta.to_provider, 'google');
      assert.equal(switchEvent.meta.to_model, 'text-embedding-004');

      const statusEvent = captured.events.find((entry) => entry.event === 'embedding_status' && entry.meta.reason === 'provider_switch');
      assert.ok(statusEvent, 'expected status snapshot after successful switch');
      assert.equal(statusEvent.meta.provider, 'google');
      assert.equal(statusEvent.meta.enabled, 1);
    } finally {
      captured.restore();
    }
  });
});

test('embedding provider switch telemetry records failed enablement attempts', async () => {
  await withTempBrain(async () => {
    embeddings.ensureVecLoaded();
    const captured = captureTelemetry();
    try {
      const result = await embeddings.switchProvider('text-embedding-004');
      assert.equal(result.ok, false);

      const switchEvent = captured.events.find((entry) => entry.event === 'embedding_provider_switch');
      assert.ok(switchEvent, 'expected failed provider switch telemetry');
      assert.equal(switchEvent.meta.ok, 0);
      assert.equal(switchEvent.meta.reason, 'missing_key');
      assert.equal(switchEvent.meta.to_provider, 'google');
    } finally {
      captured.restore();
    }
  });
});

test('cloud embeddings require opt-in before auto selection', async () => {
  await withTempBrain(async () => {
    // text-embedding-004 is retired from the auto list (Google shut it
    // down 2026-01-14), so the cloud opt-in is exercised with the live OpenAI model.
    process.env.OPENAI_API_KEY = 'test-openai-key';
    process.env.MEMDA_DISABLE_OLLAMA = '1';
    embeddings.ensureVecLoaded();

    assert.equal(embeddings.getEmbeddingPolicy(), 'local_first');
    assert.equal(embeddings.getEmbeddingModel(), null);
    const setup = embeddings.getEmbeddingSetupState();
    assert.equal(setup.sqliteVecAvailable, true);
    assert.equal(setup.sqliteVecReason, 'ready');
    assert.equal(setup.cloudOptInAvailable, true);

    const result = await embeddings.setEmbeddingPolicy('cloud_allowed');
    assert.equal(result.ok, true);
    assert.equal(embeddings.getEmbeddingModel(), 'text-embedding-3-small');
    assert.equal(embeddings.getActiveEmbeddingModelInfo().source, 'auto');
  });
});

test('embedding setup state includes actionable remediation', async () => {
  await withTempBrain(async () => {
    embeddings.ensureVecLoaded();
    const setup = embeddings.getEmbeddingSetupState();
    if (!setup.sqliteVecAvailable) {
      assert.equal(setup.status, 'sqlite_vec_unavailable');
      assert.equal(setup.setupAction, 'repair_native_dependencies');
      assert.equal(setup.remediation.action, 'repair_native_dependencies');
      assert.equal(setup.remediation.target, 'sqlite-vec');
      return;
    }

    assert.equal(setup.status, 'no_provider');
    assert.equal(setup.setupAction, 'configure_embedding_provider');
    assert.equal(setup.remediation.action, 'configure_embedding_provider');
    assert.equal(setup.remediation.recommended_local_model, 'nomic-embed-text');
  });
});

test('local-only policy disables a previous cloud manual selection', async () => {
  await withTempBrain(async () => {
    process.env.GOOGLE_API_KEY = 'test-google-key';
    embeddings.ensureVecLoaded();
    assert.equal((await embeddings.switchProvider('text-embedding-004')).ok, true);
    assert.equal(embeddings.getEmbeddingModel(), 'text-embedding-004');

    const result = await embeddings.setEmbeddingPolicy('local_only');
    assert.equal(result.ok, true);
    assert.equal(embeddings.getEmbeddingModel(), null);
    assert.equal(embeddings.getEmbeddingSetupState().policy, 'local_only');
  });
});

test('embedding usage telemetry is emitted from semantic vector search and throttled', async () => {
  await withTempBrain(async () => {
    process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
    embeddings.ensureVecLoaded();
    embeddings.createEmbeddingTables();
    brain.insertMemory({
      source: 'test',
      memory_type: 'observation',
      content: 'semantic telemetry test memory',
      timestamp: '2026-05-26T10:00:00Z',
    });
    const memory = brain.listMemories({ source: 'test' })[0];
    const vector = new Array(512).fill(0);
    vector[0] = 1;
    embeddings.storeEmbedding(memory.id, 'memory', vector);

    const captured = captureTelemetry();
    try {
      embeddings.searchSimilarMemories(vector, 5);
      embeddings.searchSimilarMemories(vector, 5);

      const usageEvents = captured.events.filter((entry) => entry.event === 'embedding_usage');
      assert.equal(usageEvents.length, 1);
      assert.equal(usageEvents[0].meta.operation, 'memory_search');
      assert.equal(usageEvents[0].meta.status, 'ok');
      assert.equal(usageEvents[0].meta.provider, 'voyage');
      assert.match(usageEvents[0].meta.result_bucket, /^(1-9|10-99|100-999|1k-9k|10k-99k|100k\+)$/);
    } finally {
      captured.restore();
    }
  });
});

// _trackEmbeddingUsage used to build the full telemetry
// snapshot (_embeddingTelemetrySnapshot -> getEmbeddingStats -> three COUNT(*) scans
// over embedding_map) BEFORE its 1-hour rate-limit check, so every search paid
// ~57 ms of main-thread scans even when the window suppressed the event. The rate
// limit must be decided first, from the cheap identity path only, and the snapshot
// built only when an event is actually sent -- with the payload unchanged.
test('embedding usage telemetry checks the rate limit before building the stats snapshot', async (t) => {
  await withTempBrain(async () => {
    process.env.MEMDA_EMBEDDING_MODEL = 'voyage-3-lite';
    embeddings.ensureVecLoaded();
    embeddings.createEmbeddingTables();
    brain.insertMemory({
      source: 'test',
      memory_type: 'observation',
      content: 'rate-limit-first telemetry test memory',
      timestamp: '2026-05-26T10:00:00Z',
    });
    const memory = brain.listMemories({ source: 'test' })[0];
    const vector = new Array(512).fill(0);
    vector[0] = 1;
    embeddings.storeEmbedding(memory.id, 'memory', vector);

    const captured = captureTelemetry();
    const base = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: base });
    try {
      const before = embeddings._embeddingTelemetrySnapshotCallsForTesting();

      embeddings.searchSimilarMemories(vector, 5); // first call: snapshot built, event sent
      embeddings.searchSimilarMemories(vector, 5); // in-window: rate-limited, no snapshot

      let usageEvents = captured.events.filter((entry) => entry.event === 'embedding_usage');
      assert.equal(usageEvents.length, 1, 'only one event inside the rate-limit window');
      assert.equal(
        embeddings._embeddingTelemetrySnapshotCallsForTesting() - before,
        1,
        'the in-window call must not build the telemetry snapshot (embedding_map COUNT scans)'
      );

      const firstPayload = { ...usageEvents[0].meta };
      assert.equal(firstPayload.operation, 'memory_search');
      assert.equal(firstPayload.status, 'ok');
      assert.equal(firstPayload.provider, 'voyage');
      assert.equal(firstPayload.model, 'voyage-3-lite');
      assert.equal(typeof firstPayload.state, 'string');
      assert.match(firstPayload.result_bucket, /^(1-9|10-99|100-999|1k-9k|10k-99k|100k\+)$/);

      // Past the 1-hour window a fresh call builds the snapshot again and sends the
      // exact same payload.
      t.mock.timers.tick(60 * 60 * 1000 + 1);
      embeddings.searchSimilarMemories(vector, 5);

      usageEvents = captured.events.filter((entry) => entry.event === 'embedding_usage');
      assert.equal(usageEvents.length, 2, 'a post-window call emits a fresh event');
      assert.deepEqual(usageEvents[1].meta, firstPayload, 'sent payload is unchanged across the window');
    } finally {
      captured.restore();
      t.mock.timers.reset();
    }
  });
});

// The Ollama reachability cache
// was seeded { value: false, ts: 0 }, so the FIRST call in a fresh process — the
// runtime worker's deferred:embeddings-init -> init() -> autoSelectProvider('boot')
// — read the stale `false` and only started an async refresh. On a fresh auto
// install with Ollama running, selection returned { ok: false, status: 'waiting' }
// and nothing ever retried. autoSelectProvider must await the probe.
test('autoSelectProvider awaits the Ollama probe on a cold cache', async () => {
  await withTempBrain(async () => {
    delete process.env.MEMDA_DISABLE_OLLAMA;
    const originalFetch = global.fetch;
    global.fetch = async (url) => {
      if (String(url).endsWith('/api/tags')) return { ok: true };
      throw new Error(`unexpected fetch: ${url}`);
    };
    try {
      embeddings._resetForTesting();
      embeddings.ensureVecLoaded();
      const result = await embeddings.autoSelectProvider('boot');
      assert.equal(result.ok, true);
      assert.equal(result.model, 'nomic-embed-text');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// A probe failure means "unreachable" — refreshProviderReachability
// must resolve false rather than reject and escape into the boot job.
test('refreshProviderReachability resolves false when fetch rejects', async () => {
  await withTempBrain(async () => {
    delete process.env.MEMDA_DISABLE_OLLAMA;
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('ollama down'); };
    try {
      embeddings._resetForTesting();
      const reached = await embeddings.refreshProviderReachability();
      assert.equal(reached, false);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// The boot
// embedding_status ping used to run in agent.js BEFORE the deferred embeddings init and read an
// Ollama reachability cache seeded { value: false } — so 0.10.7 reported provider_unreachable at
// boot while memory search worked. Now the cache starts at null ("never probed"), a never-probed
// cache reports state:'probing', and agent.js sends the boot ping once, from the init success path,
// after an awaited fresh probe. (Folded here: the tests-integration tier is at its file ceiling.)
// ---------------------------------------------------------------------------
const vm = require('node:vm');

function bootStatusTelemetry() {
  const events = [];
  return { events, track: (event, meta) => events.push({ event, meta }) };
}

// A fetch stub that answers the Ollama /api/tags probe, optionally after `delayMs`.
function stubOllamaTags(t, { ok = true, delayMs = 0 } = {}) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (!String(url).endsWith('/api/tags')) throw new Error(`unexpected fetch: ${url}`);
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { ok };
  };
  t.after(() => { global.fetch = original; });
  return calls;
}

// An Ollama model is the active selection, so reachability is the Ollama probe's answer.
async function withOllamaSelected(fn) {
  await withTempBrain(async () => {
    delete process.env.MEMDA_DISABLE_OLLAMA;
    process.env.MEMDA_EMBEDDING_MODEL = 'nomic-embed-text';
    embeddings._resetForTesting();
    embeddings.ensureVecLoaded();
    await fn();
  });
}

function statusOf(telemetryRecorder) {
  return telemetryRecorder.events.find((e) => e.event === 'embedding_status').meta;
}

test('a never-probed reachability cache reports state probing, never provider_unreachable', async (t) => {
  stubOllamaTags(t, { delayMs: 20 });
  await withOllamaSelected(async () => {
    const recorder = bootStatusTelemetry();
    embeddings.trackEmbeddingStatus('cold-read', { telemetry: recorder });
    // The snapshot read started a background probe; let it settle so it cannot land in a later test.
    await embeddings.refreshProviderReachability();
    const status = statusOf(recorder);
    if (status.state === 'sqlite_vec_unavailable') { t.skip('sqlite-vec unavailable on this host'); return; }
    assert.equal(status.state, 'probing', 'a cold cache is "probing" — on base this was provider_unreachable');
    assert.equal(status.provider, 'ollama');
    assert.equal(status.provider_reachable, 0);
    assert.equal(status.enabled, 0);
    assert.equal(status.setup_action, 'none', 'probing asks the user for nothing');
  });
});

test('with /api/tags answering ok, the boot sequence (awaited probe, then ping) reports ready', async (t) => {
  const calls = stubOllamaTags(t);
  await withOllamaSelected(async () => {
    assert.equal(await embeddings.refreshProviderReachability(), true);
    assert.ok(calls.some((url) => url.endsWith('/api/tags')), 'the probe really ran');
    const recorder = bootStatusTelemetry();
    embeddings.trackEmbeddingStatus('boot-sequence', { telemetry: recorder });
    const status = statusOf(recorder);
    if (status.state === 'sqlite_vec_unavailable') { t.skip('sqlite-vec unavailable on this host'); return; }
    assert.equal(status.state, 'ready');
    assert.equal(status.provider_reachable, 1);
    assert.equal(status.enabled, 1);
  });
});

test('a probed-and-down Ollama still reports provider_unreachable (null is only "never probed")', async (t) => {
  stubOllamaTags(t, { ok: false });
  await withOllamaSelected(async () => {
    assert.equal(await embeddings.refreshProviderReachability(), false);
    const recorder = bootStatusTelemetry();
    embeddings.trackEmbeddingStatus('probed-down', { telemetry: recorder });
    const status = statusOf(recorder);
    if (status.state === 'sqlite_vec_unavailable') { t.skip('sqlite-vec unavailable on this host'); return; }
    assert.equal(status.state, 'provider_unreachable');
  });
});

test('the reachability cache keeps its boolean contract for callers and reports null only when never probed', async (t) => {
  stubOllamaTags(t);
  const { createOllamaReachability } = require('../embeddings/ollama-reachability');
  const reach = createOllamaReachability();
  assert.equal(reach.cachedReachability(), null);
  assert.equal(reach.isAvailable(), false, 'isAvailable stays boolean on a cold cache');
  assert.equal(await reach.refresh(), true);
  assert.equal(reach.cachedReachability(), true);
  reach.reset();
  assert.equal(reach.cachedReachability(), null);
});

// Wiring. The agent's boot ping is a closure inside main(); the shipped text of that
// closure is evaluated here with recording fakes, so the order (probe awaited, then ping) and the
// once-only guard are checked against the real code, and the source has exactly one boot ping.
const AGENT_SRC = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
const BOOT_PING = 'trackEmbeddingStatus(' + "'boot')"; // split so this file is not a second grep hit

test('agent.js sends exactly one boot ping, and it lives in the embeddings init success path', () => {
  assert.equal(AGENT_SRC.split(BOOT_PING).length - 1, 1, 'exactly one boot ping in agent.js');
  const armAt = AGENT_SRC.indexOf('const armEmbeddingsInitJob = () => startRetriedBootJob(');
  const hookAt = AGENT_SRC.indexOf('sendBootEmbeddingPing().catch(', armAt);
  const armEnd = AGENT_SRC.indexOf('armEmbeddingsInitJob();', armAt);
  assert.ok(armAt > 0 && hookAt > armAt && hookAt < armEnd, 'the init job success hook sends the ping');
  const bootEventAt = AGENT_SRC.indexOf("telemetry.track('boot', {");
  const funnelBootAt = AGENT_SRC.indexOf("telemetry.trackFunnelStep('boot');", bootEventAt);
  assert.ok(bootEventAt > 0 && funnelBootAt > bootEventAt);
  assert.equal(AGENT_SRC.slice(bootEventAt, funnelBootAt).includes('trackEmbeddingStatus'), false,
    'no embedding ping right after the boot event (before deferred init)');
});

test('the boot ping awaits a fresh probe first and is sent once across init re-arms', async () => {
  const start = AGENT_SRC.indexOf('let bootEmbeddingPingSent = false;');
  const fnAt = AGENT_SRC.indexOf('const sendBootEmbeddingPing = async () => {', start);
  const end = AGENT_SRC.indexOf('\n    };\n', fnAt);
  assert.ok(start > 0 && fnAt > start && end > fnAt, 'boot ping closure found');
  const snippet = AGENT_SRC.slice(start, end + '\n    };\n'.length);
  const order = [];
  let releaseProbe;
  const fakeEmbeddings = {
    refreshProviderReachability: () => new Promise((resolve) => { order.push('probe'); releaseProbe = () => resolve(true); }),
    trackEmbeddingStatus: (reason) => order.push(`ping:${reason}`),
  };
  const context = vm.createContext({ require: (id) => { assert.equal(id, './embeddings'); return fakeEmbeddings; } });
  const sendBootEmbeddingPing = vm.runInContext(`${snippet}\nsendBootEmbeddingPing;`, context);
  const first = sendBootEmbeddingPing();
  const second = sendBootEmbeddingPing(); // a 5-min re-arm of the init job succeeding again
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['probe'], 'nothing is sent while the probe is in flight');
  releaseProbe();
  await first; await second;
  await sendBootEmbeddingPing();
  assert.deepEqual(order, ['probe', 'ping:boot'], 'one probe, then exactly one boot ping');
});
