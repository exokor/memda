'use strict';

// Plugin jobs register on the Memda scheduler with the documented shape and run
// with `{ signal, log, machine }`; the per-job timeout aborts the signal; a bad registration
// is skipped without taking the others down.
// The run context also carries read-only `people` / `memories` / `llm` seams over the
// brain, with the documented mapping and the 1024-token / 8000-char caps.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { registerPluginJobs } = require('../lib/plugin-jobs');
const { Scheduler } = require('../lib/scheduler');

function fakePluginHost(jobs) {
  return { listJobs: () => jobs };
}

function makeJob(overrides = {}) {
  return {
    key: 'plugin:seam-fixture:tick',
    pluginId: 'seam-fixture',
    name: 'tick',
    intervalMs: 60000,
    networkClass: 'local',
    timeoutMs: 600000,
    run: async () => 'ran',
    ...overrides,
  };
}

/** A scheduler stub that records every descriptor handed to register(). */
function recordingScheduler({ throwOn = [] } = {}) {
  const descriptors = [];
  return {
    descriptors,
    register(desc) {
      if (throwOn.includes(desc.name)) throw new Error('duplicate job name');
      descriptors.push(desc);
      return this;
    },
  };
}

const silentLogger = { info() {}, warn() {}, error() {} };

test('registers plugin:seam-fixture:tick with the daemon scheduler shape', () => {
  const scheduler = recordingScheduler();
  const names = registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([makeJob()]),
    logger: silentLogger,
  });

  assert.deepEqual(names, ['plugin:seam-fixture:tick']);
  assert.equal(scheduler.descriptors.length, 1);
  const desc = scheduler.descriptors[0];
  assert.equal(desc.name, 'plugin:seam-fixture:tick');
  assert.equal(desc.networkClass, 'local');
  assert.equal(desc.worker, false);
  assert.equal(desc.dbHeavy, false);
  assert.equal(desc.intervalMs, 60000);
  assert.equal(desc.timeoutMs, 600000);
  assert.equal(desc.placement, 'any');
  assert.equal(typeof desc.run, 'function');
  assert.equal(typeof desc.onError, 'function');
});

test('a real Scheduler accepts the registration', () => {
  const scheduler = new Scheduler({});
  const names = registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([makeJob()]),
    logger: silentLogger,
  });
  assert.deepEqual(names, ['plugin:seam-fixture:tick']);
  assert.ok(scheduler._jobs.has('plugin:seam-fixture:tick'));
  const desc = scheduler._jobs.get('plugin:seam-fixture:tick').descriptor;
  assert.equal(desc.worker, false);
  assert.equal(desc.dbHeavy, false);
  assert.equal(desc.networkClass, 'local');
});

test('run() hands the job { signal, log, machine } and machine is resolved once', async () => {
  const scheduler = recordingScheduler();
  const seen = [];
  registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([makeJob({ run: async (ctx) => { seen.push(ctx); return 'ran'; } })]),
    logger: silentLogger,
    machine: async () => ({ instanceId: 'ctm-test-3456', displayName: 'test-host', role: 'box' }),
  });

  const result = await scheduler.descriptors[0].run();
  assert.equal(result, 'ran');
  assert.equal(seen.length, 1);
  assert.ok(seen[0].signal, 'signal is passed');
  assert.equal(seen[0].signal.aborted, false);
  assert.deepEqual(seen[0].machine, { instanceId: 'ctm-test-3456', displayName: 'test-host', role: 'box' });
  assert.equal(typeof seen[0].log.info, 'function');
  assert.equal(typeof seen[0].log.warn, 'function');
  assert.equal(typeof seen[0].log.error, 'function');
});

test('a job that outlives timeoutMs sees signal.aborted === true', async () => {
  const scheduler = recordingScheduler();
  let aborted = null;
  registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([makeJob({
      timeoutMs: 30,
      run: (ctx) => new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => { aborted = ctx.signal.aborted; resolve('aborted'); }, { once: true });
      }),
    })]),
    logger: silentLogger,
    machine: async () => ({ instanceId: 'x', displayName: 'y', role: 'unknown' }),
  });

  assert.equal(await scheduler.descriptors[0].run(), 'aborted');
  assert.equal(aborted, true);
});

test('a throwing registration is skipped and the others still register', () => {
  const errors = [];
  const scheduler = recordingScheduler({ throwOn: ['plugin:seam-fixture:tick'] });
  const names = registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([
      makeJob(),
      makeJob({ key: 'plugin:seam-fixture:poll', name: 'poll' }),
    ]),
    logger: { info() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) },
  });

  assert.deepEqual(names, ['plugin:seam-fixture:poll']);
  assert.equal(scheduler.descriptors.length, 1);
  assert.match(errors.join('\n'), /plugin:seam-fixture:tick registration failed: duplicate job name/);
});

test('a job with no registered scheduler entry still gets its own log prefix', async () => {
  const lines = [];
  const scheduler = recordingScheduler();
  registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([makeJob({ run: async (ctx) => { ctx.log.info('hello'); return 1; } })]),
    logger: { info: (...args) => lines.push(args.join(' ')), warn() {}, error() {} },
    machine: async () => ({ instanceId: 'x', displayName: 'y', role: 'unknown' }),
  });
  await scheduler.descriptors[0].run();
  assert.deepEqual(lines, ['[plugin-job plugin:seam-fixture:tick] hello']);
});

test('no plugin jobs ⇒ nothing registered', () => {
  const scheduler = recordingScheduler();
  assert.deepEqual(registerPluginJobs(scheduler, { pluginHost: fakePluginHost([]), logger: silentLogger }), []);
  assert.equal(scheduler.descriptors.length, 0);
});

// ── The read-only brain seams on the run context ──────────────────────────────

/** A brain double recording every seam call, with per-test overrides. */
function fakeBrain(overrides = {}) {
  const calls = { resolve: [], search: [], list: [], owner: 0 };
  return {
    calls,
    resolvePersonIdentities: (name) => {
      calls.resolve.push(name);
      return { found: true, canonical: 'Alice Example', terms: ['Alice Example', 'alice@example.com'] };
    },
    getOwnerName: () => {
      calls.owner += 1;
      return 'Example Owner';
    },
    searchMemories: (args) => {
      calls.search.push(args);
      return [];
    },
    listMemories: (args) => {
      calls.list.push(args);
      return [];
    },
    ...overrides,
  };
}

/** Registers one fixture job and returns a thunk resolving the ctx it was handed. */
function captureCtx({ brain, completeForRole } = {}) {
  const scheduler = recordingScheduler();
  let ctx = null;
  registerPluginJobs(scheduler, {
    pluginHost: fakePluginHost([makeJob({ run: async (c) => { ctx = c; return 'ran'; } })]),
    logger: silentLogger,
    machine: async () => ({ instanceId: 'x', displayName: 'y', role: 'box' }),
    brain,
    completeForRole,
  });
  return async () => {
    await scheduler.descriptors[0].run();
    return ctx;
  };
}

test('ctx.people.resolve maps the brain identity lookup to { found, name, confidence }', async () => {
  const brain = fakeBrain();
  const ctx = await captureCtx({ brain })();

  assert.deepEqual(await ctx.people.resolve('alice'), { found: true, name: 'Alice Example', confidence: 0.9 });
  assert.deepEqual(brain.calls.resolve, ['alice']);

  const miss = fakeBrain({ resolvePersonIdentities: () => ({ found: false, canonical: 'Nobody', terms: [] }) });
  const missCtx = await captureCtx({ brain: miss })();
  assert.deepEqual(await missCtx.people.resolve('Nobody'), { found: false, name: 'Nobody', confidence: 0 });
});

test('ctx.people.owner reads the brain owner name and normalizes an empty one to null', async () => {
  const ctx = await captureCtx({ brain: fakeBrain() })();
  assert.deepEqual(await ctx.people.owner(), { name: 'Example Owner' });

  const empty = await captureCtx({ brain: fakeBrain({ getOwnerName: () => '' }) })();
  assert.deepEqual(await empty.people.owner(), { name: null });

  const missing = await captureCtx({ brain: fakeBrain({ getOwnerName: () => null }) })();
  assert.deepEqual(await missing.people.owner(), { name: null });
});

test('ctx.memories.search with a query goes through searchMemories and maps rows', async () => {
  const rows = [{
    id: 7,
    source: 'calendar',
    memory_type: 'event',
    content: 'Standup with Alice',
    metadata: '{"attendees":[{"displayName":"Alice Example"}]}',
    timestamp: '2026-11-01T09:00:00.000Z',
    secret_extra: 'dropped',
  }];
  const brain = fakeBrain({ searchMemories: (args) => { brain.calls.search.push(args); return rows; } });
  const ctx = await captureCtx({ brain })();

  const out = await ctx.memories.search({ query: 'standup', source: 'calendar', since: '2026-11-01', until: '2026-11-02', limit: 5 });
  assert.deepEqual(out, [{
    id: 7,
    source: 'calendar',
    memory_type: 'event',
    content: 'Standup with Alice',
    metadata: { attendees: [{ displayName: 'Alice Example' }] },
    timestamp: '2026-11-01T09:00:00.000Z',
  }]);
  assert.deepEqual(brain.calls.search, [{ query: 'standup', source: 'calendar', since: '2026-11-01', until: '2026-11-02', limit: 5 }]);
  assert.deepEqual(brain.calls.list, [], 'the listing path is not used for a query search');
});

test('ctx.memories.search with an empty query lists with filters, applies `until`, and caps limit at 100', async () => {
  const listed = [
    { id: 1, source: 'calendar', memory_type: 'event', content: 'a', metadata: null, timestamp: '2026-11-01T00:00:00.000Z' },
    { id: 2, source: 'calendar', memory_type: 'event', content: 'b', metadata: '{bad json', timestamp: '2026-11-05T00:00:00.000Z' },
  ];
  const brain = fakeBrain({ listMemories: (args) => { brain.calls.list.push(args); return listed; } });
  const ctx = await captureCtx({ brain })();

  const out = await ctx.memories.search({ source: 'calendar', since: '2026-10-31', until: '2026-11-02T00:00:00.000Z', limit: 500 });
  assert.deepEqual(brain.calls.list, [{ source: 'calendar', since: '2026-10-31', limit: 100 }], 'limit is clamped to 100');
  assert.deepEqual(brain.calls.search, [], 'the query path is not used for a listing');
  assert.deepEqual(out.map((row) => row.id), [1], 'rows after `until` are dropped');
  assert.equal(out[0].metadata, null);
});

test('ctx.memories.search defaults its limit and keeps non-JSON metadata verbatim', async () => {
  const rows = [{ id: 3, source: 's', memory_type: 't', content: 'c', metadata: 'not json', timestamp: null }];
  const brain = fakeBrain({ searchMemories: (args) => { brain.calls.search.push(args); return rows; } });
  const ctx = await captureCtx({ brain })();
  const out = await ctx.memories.search({ query: 'c' });
  assert.deepEqual(brain.calls.search, [{ query: 'c', source: undefined, since: undefined, until: undefined, limit: 20 }]);
  assert.equal(out[0].metadata, 'not json');
});

test('ctx.llm.complete routes through completeForRole with the plugin feature and reads .content', async () => {
  const seen = [];
  const completeForRole = async (args) => { seen.push(args); return { content: 'the answer' }; };
  const ctx = await captureCtx({ completeForRole })();

  assert.equal(await ctx.llm.complete({ system: 'SYS', prompt: 'PROMPT' }), 'the answer');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].task, 'knowledge-extraction');
  assert.equal(seen[0].feature, 'plugin:seam-fixture');
  assert.equal(seen[0].timeoutMs, 60000);
  assert.equal(seen[0].maxTokens, 1024);
  assert.equal(seen[0].system, 'SYS');
  assert.deepEqual(seen[0].messages, [{ role: 'user', content: 'PROMPT' }]);
  assert.ok(seen[0].signal instanceof AbortSignal, 'the job signal is the default');
  assert.equal(typeof seen[0].brain.getOwnerName, 'function', 'the real brain is the production default');

  const injected = fakeBrain();
  const injectedCtx = await captureCtx({ brain: injected, completeForRole })();
  await injectedCtx.llm.complete({ prompt: 'p' });
  assert.equal(seen[1].brain, injected, 'an injected brain is threaded through to completeForRole');
});

test('ctx.llm.complete caps the prompt at 8000 chars and maxTokens at 1024, never throwing', async () => {
  const seen = [];
  const completeForRole = async (args) => { seen.push(args); return {}; };
  const ctx = await captureCtx({ completeForRole })();

  const long = 'x'.repeat(9000);
  assert.equal(await ctx.llm.complete({ prompt: long, maxTokens: 4096 }), '', 'a response with no content reads as empty text');
  assert.equal(seen[0].messages[0].content.length, 8000);
  assert.equal(seen[0].maxTokens, 1024);

  const own = new AbortController().signal;
  await ctx.llm.complete({ prompt: 'p', maxTokens: 12, signal: own });
  assert.equal(seen[1].signal, own, 'a caller signal wins over the job default');
  assert.equal(seen[1].maxTokens, 12);
});

test('a failing brain or LLM call rejects with an attributed message (no scheduler crash)', async () => {
  const ctx = await captureCtx({
    brain: fakeBrain({
      resolvePersonIdentities: () => { throw new Error('people table locked'); },
      getOwnerName: () => { throw new Error('owner table locked'); },
      searchMemories: () => { throw new Error('fts broken'); },
      listMemories: () => { throw new Error('list broken'); },
    }),
    completeForRole: async () => { throw new Error('no model'); },
  })();

  await assert.rejects(() => ctx.people.resolve('x'), /plugin ctx\.people\.resolve failed: people table locked/);
  await assert.rejects(() => ctx.people.owner(), /plugin ctx\.people\.owner failed: owner table locked/);
  await assert.rejects(() => ctx.memories.search({ query: 'q' }), /plugin ctx\.memories\.search failed: fts broken/);
  await assert.rejects(() => ctx.memories.search({}), /plugin ctx\.memories\.search failed: list broken/);
  await assert.rejects(() => ctx.llm.complete({ prompt: 'p' }), /plugin ctx\.llm\.complete failed: no model/);
});

test('the run context exposes every documented seam', async () => {
  const ctx = await captureCtx()();
  assert.equal(typeof ctx.people.resolve, 'function');
  assert.equal(typeof ctx.people.owner, 'function');
  assert.equal(typeof ctx.memories.search, 'function');
  assert.equal(typeof ctx.llm.complete, 'function');
});

