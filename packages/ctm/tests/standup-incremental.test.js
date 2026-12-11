'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');

const {
  createStandupIncrementalCache,
  snapshotIndex,
  standupResponseShape,
} = require('../lib/standup-incremental');
// The composed server source, so the route header and the diagnostics field are
// pinned against the code that ships, and the real apiDiagnosticsEventLoop can be run in a vm.
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice.js');
const serverLogicalSource = readLogicalSource(require('node:path').resolve(__dirname, '..', 'server.js'));

function extractServerFunction(name) {
  return extractFunctionSource(serverLogicalSource, name, { kind: 'function' }).text;
}

function snapshot(sessions, extra = {}) {
  return {
    generatedAt: extra.generatedAt || '2026-05-17T10:00:00.000Z',
    counts: extra.counts || { total: sessions.length, running: sessions.filter((s) => s.lane === 'running').length },
    lanes: extra.lanes || [{ id: 'running', title: 'Running', count: sessions.filter((s) => s.lane === 'running').length, sessions }],
    sessions,
  };
}

test('standup revision ignores volatile age fields and relative activity evidence', () => {
  const one = snapshot([{
    id: 's1',
    title: 'Build phone cache',
    lane: 'running',
    status: 'running',
    ageMs: 1234,
    evidence: ['running', 'last activity just now'],
  }]);
  const two = snapshot([{
    id: 's1',
    title: 'Build phone cache',
    lane: 'running',
    status: 'running',
    ageMs: 999999,
    evidence: ['running', 'last activity 2m ago'],
  }]);

  assert.equal(snapshotIndex(one).revision, snapshotIndex(two).revision);
});

test('standup revision ignores the full volatile-key set', () => {
  const base = (over = {}) => ({
    id: 's1',
    title: 'Busy',
    lane: 'running',
    status: 'running',
    tokens: 1000,
    ...over,
  });
  const volatile = {
    ageMs: 10,
    verdictAt: 1000,
    lastActivity: 1_700_000_000_000,
    lastAgentOutputAt: 1_700_000_000_000,
    rss_mb: 100,
    rssMB: 100,
    idleMin: 3,
    idle_min: 3,
  };
  const churned = {
    ageMs: 999999,
    verdictAt: 2000,
    lastActivity: 1_800_000_000_000,
    lastAgentOutputAt: 1_800_000_000_000,
    rss_mb: 999,
    rssMB: 999,
    idleMin: 42,
    idle_min: 42,
  };
  assert.equal(
    snapshotIndex(snapshot([base(volatile)])).revision,
    snapshotIndex(snapshot([base(churned)])).revision,
  );

  assert.notEqual(
    snapshotIndex(snapshot([base(volatile)])).revision,
    snapshotIndex(snapshot([base({ ...volatile, status: 'waiting_input' })])).revision,
  );
  assert.notEqual(
    snapshotIndex(snapshot([base(volatile)])).revision,
    snapshotIndex(snapshot([base({ ...volatile, title: 'Busy (renamed)' })])).revision,
  );
  assert.notEqual(
    snapshotIndex(snapshot([base(volatile)])).revision,
    snapshotIndex(snapshot([base({ ...volatile, tokens: 2000 })])).revision,
  );
});

test('standup revision ignores a card verdictAt read timestamp', () => {
  const card = (verdictAt) => ({ id: 's1', title: 'T', lane: 'running', status: 'running', verdictAt });
  assert.equal(snapshotIndex(snapshot([card(1000)])).revision, snapshotIndex(snapshot([card(2000)])).revision);
});

test('standup incremental cache returns unchanged when client revision is current', () => {
  const cache = createStandupIncrementalCache();
  const full = cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
  const delta = cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]), full.revision);

  assert.equal(delta.incremental, true);
  assert.equal(delta.unchanged, true);
  assert.deepEqual(delta.sessions, []);
  assert.deepEqual(delta.removedSessionIds, []);
  assert.deepEqual(delta.sessionOrder, ['s1']);
});

test('standup incremental cache returns a full snapshot for unknown revisions', () => {
  const cache = createStandupIncrementalCache();
  const full = cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]), 'missing-revision');

  assert.equal(full.incremental, false);
  assert.equal(full.unchanged, false);
  assert.equal(full.revision.length, 20);
  assert.deepEqual(full.sessions.map((s) => s.id), ['s1']);
});

test('standup incremental cache returns only changed and removed sessions for known revisions', () => {
  const cache = createStandupIncrementalCache();
  const full = cache.buildResponse(snapshot([
    { id: 's1', title: 'One', lane: 'running' },
    { id: 's2', title: 'Two', lane: 'continue_later' },
  ]));
  const delta = cache.buildResponse(snapshot([
    { id: 's2', title: 'Two updated', lane: 'running' },
    { id: 's3', title: 'Three', lane: 'continue_later' },
  ], { counts: { total: 2, running: 1 } }), full.revision);

  assert.equal(delta.incremental, true);
  assert.equal(delta.unchanged, false);
  assert.deepEqual(delta.removedSessionIds, ['s1']);
  assert.deepEqual(delta.sessionOrder, ['s2', 's3']);
  assert.deepEqual(delta.sessions.map((s) => s.id), ['s2', 's3']);
  assert.equal(delta.lanes[0].sessions, undefined);
});

// --- served-shape and since-miss counters ---

test('stats() counts unchanged, delta and full responses', () => {
  const cache = createStandupIncrementalCache({ maxEntries: 4 });
  assert.deepEqual(cache.stats(), {
    entries: 0,
    maxEntries: 4,
    served: { unchanged: 0, delta: 0, full: 0 },
    sinceMiss: { ringFull: 0, ringNotFull: 0 },
  });

  const one = snapshot([{ id: 's1', title: 'One', lane: 'running' }]);
  const two = snapshot([
    { id: 's1', title: 'One', lane: 'running' },
    { id: 's2', title: 'Two', lane: 'continue_later' },
  ]);
  const full = cache.buildResponse(one);                 // no since -> full
  const delta = cache.buildResponse(two, full.revision); // known since, changed rows -> delta
  const unchanged = cache.buildResponse(two, delta.revision); // since is current -> unchanged

  assert.equal(full.incremental, false);
  assert.equal(delta.incremental, true);
  assert.equal(delta.unchanged, false);
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(cache.stats(), {
    entries: 2,
    maxEntries: 4,
    served: { unchanged: 1, delta: 1, full: 1 },
    sinceMiss: { ringFull: 0, ringNotFull: 0 },
  });
});

test('a since miss with the ring not full counts ringNotFull', () => {
  const cache = createStandupIncrementalCache({ maxEntries: 4 });
  cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
  const miss = cache.buildResponse(
    snapshot([{ id: 's2', title: 'Two', lane: 'running' }]),
    'revision-that-was-never-served',
  );

  assert.equal(miss.incremental, false, 'a since the ring never held is a full snapshot');
  assert.equal(miss.unchanged, false);
  assert.deepEqual(cache.stats().served, { unchanged: 0, delta: 0, full: 2 });
  assert.deepEqual(cache.stats().sinceMiss, { ringFull: 0, ringNotFull: 1 });
});

test('with maxEntries 2 an evicted since counts ringFull and returns a full snapshot', () => {
  const cache = createStandupIncrementalCache({ maxEntries: 2 });
  const one = cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
  cache.buildResponse(snapshot([{ id: 's2', title: 'Two', lane: 'running' }]));
  cache.buildResponse(snapshot([{ id: 's3', title: 'Three', lane: 'running' }])); // ring now {s2,s3}

  const evicted = cache.buildResponse(
    snapshot([{ id: 's4', title: 'Four', lane: 'running' }]),
    one.revision,
  );

  assert.equal(evicted.incremental, false, 'the evicted since yields a full snapshot');
  assert.equal(evicted.unchanged, false);
  assert.deepEqual(cache.stats().served, { unchanged: 0, delta: 0, full: 4 });
  assert.deepEqual(cache.stats().sinceMiss, { ringFull: 1, ringNotFull: 0 });
  assert.equal(cache.stats().entries, 2);
});

test('a no-since request increments only served.full, never a since miss', () => {
  const cache = createStandupIncrementalCache();
  cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
  cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));

  assert.deepEqual(cache.stats().served, { unchanged: 0, delta: 0, full: 2 });
  assert.deepEqual(cache.stats().sinceMiss, { ringFull: 0, ringNotFull: 0 });
});

test('a stored ring entry has exactly the keys revision, order and sessionHashes', () => {
  const cache = createStandupIncrementalCache({ maxEntries: 4 });
  const full = cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running', rss_mb: 42 }]));
  const entry = cache._entries.get(full.revision);

  assert.ok(entry, 'the served revision is in the ring');
  assert.deepEqual(Object.keys(entry).sort(), ['order', 'revision', 'sessionHashes']);
  assert.deepEqual(entry.order, ['s1']);
  assert.ok(entry.sessionHashes instanceof Map);
  // The slim entry keeps the CANONICAL hash (volatile rss_mb is excluded), so a later diff still
  // classifies a rebuild-only churn as unchanged.
  assert.equal(
    entry.sessionHashes.get('s1'),
    snapshotIndex(snapshot([{ id: 's1', title: 'One', lane: 'running', rss_mb: 999 }])).sessionHashes.get('s1'),
  );
});

test('golden: 4 snapshots (add/remove/reorder/change) then a repeat match the pre-change bytes', () => {
  // The expected strings were captured from the PRE-CHANGE buildResponse over this exact sequence.
  const a = snapshot([
    { id: 's1', title: 'One', lane: 'running' },
    { id: 's2', title: 'Two', lane: 'continue_later' },
  ]);
  const b = snapshot([
    { id: 's2', title: 'Two updated', lane: 'running' },
    { id: 's3', title: 'Three', lane: 'continue_later' },
  ], { counts: { total: 2, running: 1 } });
  const c = snapshot([
    { id: 's2', title: 'Two updated', lane: 'running' },
    { id: 's3', title: 'Three', lane: 'continue_later' },
    { id: 's4', title: 'Four', lane: 'continue_later' },
  ], { counts: { total: 3, running: 1 } });
  const d = snapshot([
    { id: 's1', title: 'One', lane: 'running' },
    { id: 's3', title: 'Three renamed', lane: 'continue_later' },
    { id: 's4', title: 'Four', lane: 'continue_later' },
  ], { counts: { total: 3, running: 1 } });

  const cache = createStandupIncrementalCache({ maxEntries: 24 });
  const r1 = cache.buildResponse(a);
  const r2 = cache.buildResponse(b, r1.revision);
  const r3 = cache.buildResponse(c, r2.revision);
  const r4 = cache.buildResponse(d, r3.revision);
  const r5 = cache.buildResponse(d, r4.revision); // unchanged: since is current

  const expected = {
    r1: expectedR1,
    r2: expectedR2,
    r3: expectedR3,
    r4: expectedR4,
    r5: expectedR5,
  };
  for (const [name, response] of Object.entries({ r1, r2, r3, r4, r5 })) {
    assert.equal(JSON.stringify(response, null, 2), expected[name], `${name} is byte-identical`);
  }

  // …and the sequence is exactly the outcome mix stats() counts.
  assert.deepEqual(cache.stats().served, { unchanged: 1, delta: 3, full: 1 });
  assert.deepEqual(cache.stats().sinceMiss, { ringFull: 0, ringNotFull: 0 });
});

const expectedR1 = `{
  "generatedAt": "2026-05-17T10:00:00.000Z",
  "counts": {
    "total": 2,
    "running": 1
  },
  "lanes": [
    {
      "id": "running",
      "title": "Running",
      "count": 1,
      "sessions": [
        {
          "id": "s1",
          "title": "One",
          "lane": "running"
        },
        {
          "id": "s2",
          "title": "Two",
          "lane": "continue_later"
        }
      ]
    }
  ],
  "sessions": [
    {
      "id": "s1",
      "title": "One",
      "lane": "running"
    },
    {
      "id": "s2",
      "title": "Two",
      "lane": "continue_later"
    }
  ],
  "revision": "28180b086196aa0aacb4",
  "incremental": false,
  "unchanged": false
}`;

const expectedR2 = `{
  "generatedAt": "2026-05-17T10:00:00.000Z",
  "revision": "a457d4a669ba11f85eab",
  "incremental": true,
  "unchanged": false,
  "counts": {
    "total": 2,
    "running": 1
  },
  "bucketCounts": {},
  "lanes": [
    {
      "id": "running",
      "title": "Running",
      "count": 1
    }
  ],
  "sessionOrder": [
    "s2",
    "s3"
  ],
  "removedSessionIds": [
    "s1"
  ],
  "sessions": [
    {
      "id": "s2",
      "title": "Two updated",
      "lane": "running"
    },
    {
      "id": "s3",
      "title": "Three",
      "lane": "continue_later"
    }
  ]
}`;

const expectedR3 = `{
  "generatedAt": "2026-05-17T10:00:00.000Z",
  "revision": "db02af90c18649b26170",
  "incremental": true,
  "unchanged": false,
  "counts": {
    "total": 3,
    "running": 1
  },
  "bucketCounts": {},
  "lanes": [
    {
      "id": "running",
      "title": "Running",
      "count": 1
    }
  ],
  "sessionOrder": [
    "s2",
    "s3",
    "s4"
  ],
  "removedSessionIds": [],
  "sessions": [
    {
      "id": "s4",
      "title": "Four",
      "lane": "continue_later"
    }
  ]
}`;

const expectedR4 = `{
  "generatedAt": "2026-05-17T10:00:00.000Z",
  "revision": "dc150d87ca3fdc48817b",
  "incremental": true,
  "unchanged": false,
  "counts": {
    "total": 3,
    "running": 1
  },
  "bucketCounts": {},
  "lanes": [
    {
      "id": "running",
      "title": "Running",
      "count": 1
    }
  ],
  "sessionOrder": [
    "s1",
    "s3",
    "s4"
  ],
  "removedSessionIds": [
    "s2"
  ],
  "sessions": [
    {
      "id": "s1",
      "title": "One",
      "lane": "running"
    },
    {
      "id": "s3",
      "title": "Three renamed",
      "lane": "continue_later"
    }
  ]
}`;

const expectedR5 = `{
  "generatedAt": "2026-05-17T10:00:00.000Z",
  "revision": "dc150d87ca3fdc48817b",
  "incremental": true,
  "unchanged": true,
  "counts": {
    "total": 3,
    "running": 1
  },
  "bucketCounts": {},
  "lanes": [
    {
      "id": "running",
      "title": "Running",
      "count": 1
    }
  ],
  "sessionOrder": [
    "s1",
    "s3",
    "s4"
  ],
  "removedSessionIds": [],
  "sessions": []
}`;

test('standupResponseShape maps a payload to unchanged / delta / full', () => {
  assert.equal(standupResponseShape({ unchanged: true, incremental: true }), 'unchanged');
  assert.equal(standupResponseShape({ unchanged: false, incremental: true }), 'delta');
  assert.equal(standupResponseShape({ unchanged: false, incremental: false }), 'full');

  // …against real buildResponse payloads.
  const cache = createStandupIncrementalCache({ maxEntries: 4 });
  const full = cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
  const delta = cache.buildResponse(snapshot([{ id: 's1', title: 'One (renamed)', lane: 'running' }]), full.revision);
  const unchanged = cache.buildResponse(snapshot([{ id: 's1', title: 'One (renamed)', lane: 'running' }]), delta.revision);
  assert.equal(standupResponseShape(full), 'full');
  assert.equal(standupResponseShape(delta), 'delta');
  assert.equal(standupResponseShape(unchanged), 'unchanged');
});

test('wiring: the standup route sets X-CTM-Standup-Shape from standupResponseShape(payload)', () => {
  const route = extractServerFunction('apiSessionStandup');
  assert.match(route, /'X-CTM-Standup-Shape': standupResponseShape\(payload\),/);
});

// Drive the REAL apiDiagnosticsEventLoop in a vm sandbox (server.js cannot be required — it
// boots and binds). The composition unaliases cross-part reads (`S._wsOutbound` -> `_wsOutbound`),
// so the sandbox provides those bare names, plus the standup cache under test.
async function runEventLoopDiagnostics(standupIncrementalCache) {
  const source = extractServerFunction('apiDiagnosticsEventLoop');
  const response = { status: 0, body: '' };
  const sandbox = {
    JSON,
    Date,
    process: { _getActiveHandles: () => [] },
    _perfTracker: { getEventLoopStats: () => ({ blockedMs: 0 }) },
    _ctmReadPool: null,
    _ctmWorktreeWorker: null,
    _ctmFileResolverWorker: null,
    _ctmDbWorker: null,
    _eventLoopIncidents: { list: () => [] },
    _wsAdmissionCounters: {},
    _wsAdmissionByClass: {},
    _memdaAdmissionBySession: new Map(),
    _wsSolicitedReplyCounters: {},
    _wsOutbound: {},
    _wsOutboundDiagnostics: () => ({ byLink: {}, byType: [] }),
    _memdaHistoryReadMissCounters: {},
    _standupIncrementalCache: standupIncrementalCache,
    phoneSocketLedger: { counts: () => ({}), recent: () => [] },
    httpCompression: { compressionStats: () => ({ compressed: 0 }) },
    // Any require is a fixture gap, not a fallback: the endpoint's own optional arms catch it.
    require: (id) => { throw new Error(`unexpected require(${id})`); },
  };
  const responseShim = {
    writeHead: (status) => { response.status = status; },
    end: (body) => { response.body = String(body); },
  };
  vm.runInNewContext(`${source}\nthis.apiDiagnosticsEventLoop = apiDiagnosticsEventLoop;`, sandbox);
  await sandbox.apiDiagnosticsEventLoop({}, responseShim, new URL('http://127.0.0.1/api/diagnostics/event-loop'));
  return { status: response.status, body: JSON.parse(response.body) };
}

test('diagnostics JSON carries standupIncremental with the stats shape (and null when absent)', async () => {
  const cache = createStandupIncrementalCache({ maxEntries: 2 });
  cache.buildResponse(snapshot([{ id: 's1', title: 'One', lane: 'running' }]));
  cache.buildResponse(snapshot([{ id: 's2', title: 'Two', lane: 'running' }]), 'unknown-revision');

  const present = await runEventLoopDiagnostics(cache);
  assert.equal(present.status, 200);
  assert.deepEqual(present.body.standupIncremental, cache.stats());
  assert.deepEqual(Object.keys(present.body.standupIncremental).sort(),
    ['entries', 'maxEntries', 'served', 'sinceMiss']);

  // A process/tree that never wired the cache reports null, not a failed diagnostics call.
  const absent = await runEventLoopDiagnostics(null);
  assert.equal(absent.status, 200);
  assert.equal(absent.body.standupIncremental, null);
});
