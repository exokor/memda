'use strict';

// The remote
// bench CLI, exercised against fake HTTP + WS servers bound on 127.0.0.1:0, with the `ps` output
// and the rendezvous probe injected through tools/remote-bench.js's exported seams. No fixed port, no
// module-level env mutation, no timers: the clock is a fixed `now` and every sleep is injected.
//
//   Every section (link, floor, http, throughput, ws, delta, box, typing) reports numbers
//   The table prints one line per probe; `--json` keys are sorted and the shape is stable
//   Read-only: every HTTP request is a GET and neither WS client sends a frame
//   The rendezvous URL falls back to a `chisel client` line in the ps output; a skipped link
//          prints `skipped: …`, never `undefined`
//   The second passive socket declares `?caps=sessions-delta` and the `delta` section prices
//          the deltas, the upsert/patch rows and the row paths that moved
//
// The unreachable-target rule (exit 2) and the default-target rule (ps -> -L ports) are covered too.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const WebSocket = require('ws');

const bench = require('../../../tools/remote-bench.js');

// Fixed clock: the typing window (last M minutes) is computed from this, never from Date.now().
const NOW = 1_800_000_000_000;
const TYPING_MINUTES = 10;
const WS_FRAMES = ['{"type":"snapshot","seq":1}', '{"type":"snapshot","seq":2}', 'plain-text-frame'];

// The box's `?caps=sessions-delta` stream. A `sessions` frame seeds the row set; then one
// delta that upserts a seeded row whose ONLY change is one nested leaf, and one delta carrying the
// Patch shape (`set` is [path, value] pairs with an array path; `unset` names paths -- here one
// array path and one plain dotted string, so both forms the bench accepts are exercised).
const DELTA_SEED_ROWS = [
  { id: 's-1', title: 'one', workspaceTracking: { branch: 'main', dirty: false }, evidenceAges: { agentOutput: 5 } },
  { id: 's-2', title: 'two', workspaceTracking: { branch: 'main', dirty: false } },
];
const DELTA_FRAMES = [
  JSON.stringify({ type: 'sessions', listSeq: 1, sessions: DELTA_SEED_ROWS }),
  JSON.stringify({
    type: 'sessions-delta',
    listSeq: 2,
    baseSeq: 1,
    upsert: [{ ...DELTA_SEED_ROWS[0], workspaceTracking: { branch: 'feature', dirty: false } }],
  }),
  JSON.stringify({
    type: 'sessions-delta',
    listSeq: 3,
    baseSeq: 2,
    upsert: [],
    patch: [{ id: 's-2', set: [[['workspaceTracking', 'branch'], 'dev']], unset: [['title'], 'lastActivity'] }],
  }),
];
// Per-run frames: the plain `ws` probe's socket gets WS_FRAMES, the delta socket gets DELTA_FRAMES.
const RUN_FRAMES = WS_FRAMES.length + DELTA_FRAMES.length;

const API_PATHS = ['/api/recent-sessions?limit=50', '/api/services/status', '/api/fleet/status'];

// Repetitive JSON so gzip really shrinks it: the identity-vs-gzip assertion needs a ratio > 1.
function sessionRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `session-${i}`,
    machine: 'mbp',
    title: `session ${i} on the hub`,
    cwd: '/home/user/project',
  }));
}

const API_BODIES = new Map([
  ['/api/recent-sessions?limit=50', { ok: true, sessions: sessionRows(40) }],
  ['/api/services/status', { ok: true, services: sessionRows(20) }],
  ['/api/fleet/status', { ok: true, machines: sessionRows(12) }],
]);

const SETUP_JS = Buffer.from(`// setup.js fixture\n${'const pad = "xxxxxxxxxxxxxxxx";\n'.repeat(2048)}`, 'utf8');

// Two reads straddle the bench's window: read N is the pre-window baseline, read N+1 the
// post-window totals, so the delta the bench reports is exactly the traffic below -- and it stays
// the same traffic on every later run over the same fixture.
function eventLoopSnapshot(reads) {
  const n = Math.max(0, reads - 1);
  return {
    wsOutbound: {
      sinceMs: 4_000,
      byClass: { broadcast: 3 * n, direct: 1 * n },
      byLink: {
        browser: { messages: 3 * n, bytes: 3_000 * n },
        'peer-viewer': { messages: 1 * n, bytes: 120 * n },
      },
      // Full `sessions` frames by cause x link -- the hub asking (list-reply) versus
      // the box pushing (broadcast), plus the boot restore variant.
      sessionsFull: {
        'list-reply': { 'peer-control': { messages: 2 * n, bytes: 840_000 * n } },
        broadcast: { 'peer-control': { messages: 1 * n, bytes: 4_096 * n } },
        restore: { browser: { messages: 1 * n, bytes: 512 * n } },
      },
      byType: [
        { type: 'snapshot', messages: 2 * n, bytes: 2_000 * n, maxBytes: 1_000 },
        { type: 'chat-message', messages: 1 * n, bytes: 120 * n, maxBytes: 120 },
        { type: 'noise', messages: 1 * n, bytes: 5 * n, maxBytes: 5 },
      ],
    },
    // The hub catalog watch's counters, on the same endpoint.
    catalogWatch: {
      fetches: { sweep: 2 * n, mesh: 1 * n, linkReady: 0, create: 0, kill: 0, bridge: 0, other: 0 },
      skipped: { sweep: 3 * n, mesh: 0 },
      watches: { held: 0, released: 0 },
    },
  };
}

function typingRow(sessionId, agentType, startedAt, ktpMs, { withKeydownStage = true } = {}) {
  const row = {
    sessionId,
    agentType,
    inputSeq: 1,
    startedAt,
    updatedAt: startedAt + ktpMs,
    workload: 'typing',
    durationMs: ktpMs,
    // `painted` is what the bench prices; the keydown stage is optional (a row without it falls
    // back to startedAt for the key-to-paint start).
    stages: { painted: { at: startedAt + ktpMs } },
  };
  if (withKeydownStage) row.stages['browser-keydown'] = { at: startedAt };
  return row;
}

function perfSummary() {
  return {
    ok: true,
    typingInteractions: {
      interactions: [
        typingRow('s-1', 'claude', NOW - 1_000, 40),
        typingRow('s-1', 'claude', NOW - 900, 80),
        typingRow('s-2', 'codex', NOW - 500, 30),
        // Outside the 10-minute window: must not appear in the per-session rollup.
        typingRow('s-3', 'claude', NOW - 11 * 60_000, 10),
        // No keydown stage: the rollup falls back to startedAt for the key-to-paint start.
        typingRow('s-4', 'claude', NOW - 200, 25, { withKeydownStage: false }),
      ],
      providers: {
        claude: { 'browser-keydown->painted': { count: 3, p50Ms: 40, p95Ms: 80, p99Ms: 80, maxMs: 80 } },
      },
    },
  };
}

function sendJson(req, res, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    const gzipped = zlib.gzipSync(body);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': String(gzipped.length) });
    res.end(gzipped);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
  res.end(body);
}

// A fake box: the HTTP surface the bench probes, plus a ws server (`ws` defaults, compression on)
// that pushes frames at the passive client and counts anything it sends back. The same server
// serves the `?caps=sessions-delta` socket with the delta stream.
async function startFakeBox() {
  const state = {
    methods: [],
    eventLoopReads: 0,
    upgrades: 0,
    upgradeUrls: [],
    wsReceived: 0,
    wsFramesSeen: 0,
    deltaFramesSeen: 0,
    wsExtensions: '',
    sockets: [],
  };
  const server = http.createServer((req, res) => {
    state.methods.push(req.method);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/livez') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (url.pathname === '/js/setup.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Length': String(SETUP_JS.length) });
      res.end(SETUP_JS);
      return;
    }
    if (url.pathname === '/api/diagnostics/event-loop') {
      state.eventLoopReads += 1;
      sendJson(req, res, eventLoopSnapshot(state.eventLoopReads));
      return;
    }
    if (url.pathname === '/api/diagnostics/perf-summary') {
      sendJson(req, res, perfSummary());
      return;
    }
    const key = `${url.pathname}${url.search}`;
    if (API_BODIES.has(key)) {
      sendJson(req, res, API_BODIES.get(key));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  const wss = new WebSocket.Server({ server, perMessageDeflate: true });
  wss.on('connection', (socket, req) => {
    const upgradeUrl = String(req?.url || '');
    const isDelta = upgradeUrl.includes('caps=sessions-delta');
    state.upgrades += 1;
    state.upgradeUrls.push(upgradeUrl);
    socket.on('message', () => { state.wsReceived += 1; });
    for (const frame of (isDelta ? DELTA_FRAMES : WS_FRAMES)) socket.send(frame);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const fixture = {
    state,
    base,
    wsFactory: (url) => {
      const isDelta = String(url).includes('caps=sessions-delta');
      const socket = {
        url: String(url),
        isDelta,
        framesSeen: 0,
        framesExpected: isDelta ? DELTA_FRAMES.length : WS_FRAMES.length,
        // Settled from this socket's own I/O callbacks, so the injected sleep can wait on the real
        // arrival instead of polling event-loop turns (see `waitForSocketFrames`).
        framesArrived: null,
        settleFrames: null,
      };
      socket.framesArrived = new Promise((resolve) => { socket.settleFrames = resolve; });
      state.sockets.push(socket);
      const client = new WebSocket(url);
      client.on('open', () => { state.wsExtensions = client.extensions; });
      client.on('message', () => {
        socket.framesSeen += 1;
        state.wsFramesSeen += 1;
        if (isDelta) state.deltaFramesSeen += 1;
        if (socket.framesSeen >= socket.framesExpected) socket.settleFrames('frames');
      });
      // A socket that ends early settles too: a wait on a probe whose socket died must not hang.
      client.on('error', () => socket.settleFrames('error'));
      client.on('close', () => socket.settleFrames('close'));
      return client;
    },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return fixture;
}

// The bench opens two passive sockets per target in this order: the plain `ws` probe, then the
// `?caps=sessions-delta` one. The injected sleep waits for the frames of the socket the probe just
// created (wsFactory runs immediately before a probe awaits its open/window, so the newest socket is
// always that probe's own) -- a window never closes before its own frames arrived, and the open
// bound never expires while its own frames are still missing.
//
// The wait is driven by the socket's own callbacks (`framesSeen` reaching `framesExpected`, or the
// socket ending), never by a count of event-loop turns: on a loaded host a turn budget expires in
// ~20 ms -- before the fixture's frames are even delivered -- and the exhausted wait would then
// close the probe's window early, costing the bench frames it should have counted (`ws.messages`,
// `delta.deltas` and `topPaths` all came out short, load-dependently).
function waitForSocketFrames(fixture) {
  return async () => {
    const socket = fixture.state.sockets[fixture.state.sockets.length - 1];
    if (!socket) return;
    await socket.framesArrived;
  };
}

async function runAgainst(fixture, extraArgv = []) {
  return bench.runBench({
    argv: [...extraArgv, '--target', fixture.base],
    psOutput: '',
    serverUrl: 'https://rdv.example.test',
    rendezvousProbe: async (url) => ({
      url,
      host: 'rdv.example.test',
      port: 443,
      samples: 5,
      tcpMs: [10, 20, 30, 40, 50],
      tlsMs: [5, 6, 7, 8, 9],
      tcpMedianMs: 30,
      tlsMedianMs: 7,
      error: '',
    }),
    wsFactory: fixture.wsFactory,
    sleep: waitForSocketFrames(fixture),
    floorSamples: 3,
    now: NOW,
  });
}

test('all eight sections report numbers against a live loopback box', async () => {
  const fixture = await startFakeBox();
  try {
    const run = await runAgainst(fixture, ['--json', '--seconds', '1', '--typing-minutes', String(TYPING_MINUTES)]);
    assert.equal(run.exitCode, 0, 'a reachable target exits 0');
    const result = JSON.parse(run.lines.join('\n'));

    // link: the injected rendezvous probe (the real probe is covered separately below).
    assert.equal(result.link.tcpMedianMs, 30);
    assert.equal(result.link.tlsMedianMs, 7);
    assert.equal(result.link.samples, 5);

    const target = result.targets[0];
    assert.equal(target.target, fixture.base);
    assert.equal(target.reachable, true);

    // floor: 3 samples on one keep-alive agent.
    assert.equal(target.floor.path, '/livez');
    assert.equal(target.floor.n, 3);
    assert.deepEqual(target.floor.statuses, { 200: 3 });
    assert.equal(typeof target.floor.p50Ms, 'number');
    assert.equal(typeof target.floor.p95Ms, 'number');
    assert.ok(target.floor.p95Ms >= target.floor.p50Ms, 'p95 is never below p50');

    // http: identity vs gzip for the three heavy endpoints.
    assert.equal(target.http.length, 3);
    for (const row of target.http) {
      assert.ok(API_PATHS.includes(row.path), `unexpected http path ${row.path}`);
      assert.equal(row.identity.status, 200);
      assert.equal(row.identity.contentEncoding, '', 'identity requests are never encoded');
      assert.equal(row.gzip.status, 200);
      assert.equal(row.gzip.contentEncoding, 'gzip');
      assert.ok(row.identity.bytes > row.gzip.bytes, `${row.path}: gzip must be smaller`);
      assert.ok(row.ratio > 1, `${row.path}: ratio must be above 1`);
    }

    // throughput: raw identity bytes per second.
    assert.equal(target.throughput.path, '/js/setup.js');
    assert.equal(target.throughput.bytes, SETUP_JS.length);
    assert.ok(target.throughput.bytesPerSecond > 0, 'bytes/s must be positive');

    // ws: three frames by type, wire bytes > 0, permessage-deflate negotiated.
    assert.equal(target.ws.opened, true);
    assert.equal(target.ws.messages, WS_FRAMES.length);
    assert.equal(target.ws.byType.snapshot.messages, 2);
    assert.equal(target.ws.byType.unparseable.messages, 1);
    assert.ok(target.ws.payloadBytes > 0);
    assert.ok(target.ws.wireBytes > 0, 'socket.bytesRead must advance');
    assert.equal(target.ws.extensions, 'permessage-deflate');
    assert.equal(target.ws.error, '');

    // delta: the second passive socket over the same window.
    assert.ok(target.delta.deltas > 0, 'the delta section reports its frames');
    assert.ok(Array.isArray(target.delta.topPaths));
    assert.equal(target.delta.error, '');

    // box: the delta between the two event-loop reads.
    assert.equal(target.box.seconds, 1);
    assert.deepEqual(target.box.byType.map((row) => [row.type, row.messages, row.bytes]), [
      ['snapshot', 2, 2_000],
      ['chat-message', 1, 120],
      ['noise', 1, 5],
    ]);
    assert.deepEqual(target.box.byLink, [
      { link: 'browser', messages: 3, bytes: 3_000 },
      { link: 'peer-viewer', messages: 1, bytes: 120 },
    ]);
    // The full-list causes, and the hub catalog watch's counters, off the same fixture.
    assert.deepEqual(target.box.sessionsFull, [
      { cause: 'broadcast', link: 'peer-control', messages: 1, bytes: 4_096 },
      { cause: 'list-reply', link: 'peer-control', messages: 2, bytes: 840_000 },
      { cause: 'restore', link: 'browser', messages: 1, bytes: 512 },
    ], 'one row per non-zero (cause, link), causes sorted');
    assert.deepEqual(target.box.catalogWatch, [
      { kind: 'fetches', trigger: 'mesh', n: 1 },
      { kind: 'fetches', trigger: 'sweep', n: 2 },
      { kind: 'skipped', trigger: 'sweep', n: 3 },
    ], 'fetches then skipped, triggers sorted, zero deltas absent');
    assert.equal(target.box.error, '');

    // typing: per-session n/p50/p95 for the last M minutes only.
    assert.equal(target.typing.minutes, TYPING_MINUTES);
    assert.equal(target.typing.retained, 5, 'all five rows are still in the store');
    assert.equal(target.typing.interactions, 4, 'the row outside the window is excluded');
    assert.deepEqual(target.typing.sessions, [
      { sessionId: 's-1', provider: 'claude', n: 2, p50Ms: 40, p95Ms: 80, maxMs: 80 },
      { sessionId: 's-2', provider: 'codex', n: 1, p50Ms: 30, p95Ms: 30, maxMs: 30 },
      { sessionId: 's-4', provider: 'claude', n: 1, p50Ms: 25, p95Ms: 25, maxMs: 25 },
    ]);
    assert.ok(target.typing.providers.claude, 'the server-side provider rollup is passed through');
  } finally {
    await fixture.close();
  }
});

test('an older server (no sessionsFull/catalogWatch) prints neither section', () => {
  const legacy = {
    wsOutbound: {
      byLink: { browser: { messages: 1, bytes: 10 } },
      byType: [{ type: 'snapshot', messages: 1, bytes: 10 }],
    },
  };
  // Absent is null, never a fabricated zero: a field the older server does not publish cannot be
  // reported as "no traffic".
  assert.equal(bench.sessionsFullDelta(legacy, legacy), null);
  assert.equal(bench.sessionsFullDelta(legacy, { wsOutbound: { sessionsFull: {} } }), null, 'one side missing is absent');
  assert.equal(bench.catalogWatchDelta(legacy, { catalogWatch: { fetches: { sweep: 1 } } }), null);
  assert.equal(bench.catalogWatchDelta({ catalogWatch: null }, { catalogWatch: { fetches: {} } }), null,
    'a null catalogWatch (module absent) is absent on that side');

  // renderTable: a box result with neither field draws no sessionsFull/catalogWatch line at all.
  const lines = bench.renderTable({
    startedAt: '2026-11-07T00:00:00.000Z',
    options: { seconds: 1, typingMinutes: 10 },
    link: { skipped: 'x' },
    targets: [{
      target: 'http://box.test',
      reachable: true,
      box: {
        seconds: 1,
        byType: [{ type: 'snapshot', messages: 1, bytes: 10 }],
        byLink: [{ link: 'browser', messages: 1, bytes: 10 }],
        sessionsFull: null,
        catalogWatch: null,
        error: '',
      },
    }],
  });
  assert.ok(!lines.some((line) => line.includes('sessionsFull') || line.includes('catalogWatch')), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('box             byLink browser ')), 'the old sections are unchanged');

  // The deltas themselves: non-zero only, one row per (cause, link) and per (kind, trigger).
  const before = {
    wsOutbound: { sessionsFull: { 'list-reply': { 'peer-control': { messages: 3, bytes: 100 } } } },
    catalogWatch: { fetches: { sweep: 1 }, skipped: { sweep: 0 } },
  };
  const after = {
    wsOutbound: {
      sessionsFull: {
        'list-reply': { 'peer-control': { messages: 5, bytes: 250 } },
        broadcast: { browser: { messages: 1, bytes: 20 } },
        restore: { browser: { messages: 1, bytes: 5 } },
      },
    },
    catalogWatch: { fetches: { sweep: 3, mesh: 0 }, skipped: { sweep: 4 } },
  };
  assert.deepEqual(bench.sessionsFullDelta(before, after), [
    { cause: 'broadcast', link: 'browser', messages: 1, bytes: 20 },
    { cause: 'list-reply', link: 'peer-control', messages: 2, bytes: 150 },
    { cause: 'restore', link: 'browser', messages: 1, bytes: 5 },
  ]);
  assert.deepEqual(bench.catalogWatchDelta(before, after), [
    { kind: 'fetches', trigger: 'sweep', n: 2 },
    { kind: 'skipped', trigger: 'sweep', n: 4 },
  ], 'a zero delta (fetches.mesh) prints nothing');
});

test('the table prints one line per probe and --json keys are sorted', async () => {
  const fixture = await startFakeBox();
  try {
    const table = await runAgainst(fixture, ['--seconds', '1']);
    assert.equal(table.exitCode, 0);
    const lines = table.lines.filter((line) => line.length > 0);
    for (const line of lines) {
      assert.ok(!line.includes('\n'), 'one probe per line -- no embedded newlines');
      assert.match(line, /^(?:\[remote-bench\]|[a-z.]+) +\S/, `unknown table line: ${line}`);
    }
    const labels = lines.map((line) => line.split(' ')[0]).sort();
    assert.deepEqual(labels, [
      '[remote-bench]', 'box', 'box', 'box', 'box', 'box', 'box', 'box', 'box', 'delta', 'delta.path',
      'delta.path', 'delta.path', 'floor', 'http', 'http', 'http', 'hub', 'hub', 'hub', 'link',
      'target', 'throughput', 'typing', 'typing', 'typing', 'ws', 'ws.type', 'ws.type',
    ]);
    assert.ok(lines.some((line) => line.startsWith('delta           deltas 2 bytes ')), 'the delta summary line carries the counts');
    assert.ok(lines.includes('delta.path      workspaceTracking.branch count 2'), 'the top changed path is its own line');
    // The two new sections, verbatim -- the box's full-list causes and the hub's watch.
    assert.ok(lines.includes('box             sessionsFull list-reply peer-control msgs 2 bytes 840000'), lines.join('\n'));
    assert.ok(lines.includes('box             sessionsFull broadcast peer-control msgs 1 bytes 4096'), lines.join('\n'));
    assert.ok(lines.includes('box             sessionsFull restore browser msgs 1 bytes 512'), lines.join('\n'));
    assert.ok(!lines.some((line) => line.includes('sessionsFull other ')), 'a zero counter prints nothing');
    assert.ok(lines.includes('hub             catalogWatch fetches mesh 1'), lines.join('\n'));
    assert.ok(lines.includes('hub             catalogWatch fetches sweep 2'), lines.join('\n'));
    assert.ok(lines.includes('hub             catalogWatch skipped sweep 3'), lines.join('\n'));

    // Stable for diffing: a second run over the same fixed fixture draws the same lines in the
    // same order (only the measured milliseconds differ).
    const again = await runAgainst(fixture, ['--seconds', '1']);
    assert.deepEqual(again.lines.map((line) => line.split(' ')[0]), table.lines.map((line) => line.split(' ')[0]));

    // JSON: key insertion order is sorted at every level, so two runs diff cleanly.
    const json = await runAgainst(fixture, ['--json', '--seconds', '1']);
    const text = json.lines.join('\n');
    assert.equal(json.lines.length, 1, '--json prints exactly one document');
    const parsed = JSON.parse(text);
    const sorted = (object) => [...Object.keys(object)].sort();
    assert.deepEqual(Object.keys(parsed), sorted(parsed), 'top-level keys are sorted');
    assert.deepEqual(Object.keys(parsed.bench), sorted(parsed.bench));
    assert.deepEqual(Object.keys(parsed.targets[0].http[0]), ['gzip', 'identity', 'path', 'ratio'], 'http row keys are sorted');
    assert.deepEqual(Object.keys(parsed.targets[0].typing.sessions[0]), ['maxMs', 'n', 'p50Ms', 'p95Ms', 'provider', 'sessionId']);
    assert.equal(typeof parsed.targets[0].floor.p50Ms, 'number');

    // The serializer itself is order-stable, including empty containers.
    assert.equal(
      bench.stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] }, z: [] }),
      '{\n  "a": {\n    "c": [\n      3,\n      {\n        "e": 5,\n        "f": 4\n      }\n    ],\n    "d": 2\n  },\n  "b": 1,\n  "z": []\n}',
    );
  } finally {
    await fixture.close();
  }
});

test('every request is a GET and the passive WS clients never send', async () => {
  const fixture = await startFakeBox();
  try {
    const run = await runAgainst(fixture, ['--seconds', '1']);
    assert.equal(run.exitCode, 0);
    assert.ok(fixture.state.methods.length >= 12, `expected the full probe set, saw ${fixture.state.methods.join(',')}`);
    assert.deepEqual([...new Set(fixture.state.methods)], ['GET'], 'no probe may use a non-GET method');
    assert.equal(fixture.state.upgrades, 2, 'exactly two WS clients (ws + delta), and both are passive');
    assert.equal(fixture.state.wsReceived, 0, 'no WS client may ever send');
    assert.equal(fixture.state.wsFramesSeen, RUN_FRAMES, 'each client received every pushed frame');
  } finally {
    await fixture.close();
  }
});

test('no server-url file -> the ps `chisel client` URL, else a skipped link row', async () => {
  // Pure: the hub's own ssh ProxyCommand line is the second source of the rendezvous URL.
  const hubPs = '/usr/bin/ssh -o ProxyCommand=/Users/x/.local/bin/chisel client --max-retry-count 1 '
    + '--fingerprint AAAA= https://example-away.fly.dev stdio:127.0.0.1:2202 -N -L 3566:127.0.0.1:3456 user@box';
  assert.equal(bench.rendezvousUrlFromPs(hubPs), 'https://example-away.fly.dev');
  assert.equal(
    bench.rendezvousUrlFromPs('/usr/bin/chisel client --fingerprint AAAA= http://127.0.0.1:8080 stdio:127.0.0.1:2202'),
    'http://127.0.0.1:8080',
    'an http rendezvous keeps its port',
  );
  assert.equal(bench.rendezvousUrlFromPs(''), '');
  assert.equal(bench.rendezvousUrlFromPs('ssh -N -L 3566:127.0.0.1:3456 user@box'), '');
  assert.equal(bench.rendezvousUrlFromPs('node /tmp/agent.js https://not-chisel.example.test'), '', 'only a chisel client line matches');
  assert.equal(bench.rendezvousUrlFromPs('/Users/x/.local/bin/chisel server --port 8080 https://example.test'), '', 'a chisel server is not the ProxyCommand');

  // renderTable: `skipped` is tested before `tcpMedianMs`, so a skipped link never prints undefined.
  const table = bench.renderTable({
    startedAt: '2026-11-07T00:00:00.000Z',
    options: { seconds: 1, typingMinutes: 10 },
    link: { skipped: 'x' },
    targets: [],
  }).join('\n');
  assert.ok(table.includes('skipped: x'), table);
  assert.ok(!table.includes('undefined'), table);

  // runBench wiring: with no server-url file on this host the ps line is probed; with neither the
  // link row is skipped. The target is a refused loopback port, so the run stays off the network.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-bench-away-'));
  const previousHome = process.env.AWAY_PATH_HOME;
  process.env.AWAY_PATH_HOME = home;
  try {
    const probed = [];
    const probe = async (url) => {
      probed.push(url);
      return { url, samples: 0, tcpMs: [], tlsMs: [], tcpMedianMs: null, tlsMedianMs: null, error: '' };
    };
    const base = { psOutput: '', argv: ['--json', '--seconds', '1', '--target', 'http://127.0.0.1:1'], rendezvousProbe: probe, sleep: async () => {}, floorSamples: 1, now: NOW };

    await bench.runBench({ ...base, psOutput: hubPs });
    assert.deepEqual(probed, ['https://example-away.fly.dev'], 'the chisel client URL is what gets probed');

    const none = await bench.runBench({ ...base, psOutput: 'ssh -N -L 3555:127.0.0.1:3456 user@box' });
    assert.deepEqual(probed, ['https://example-away.fly.dev'], 'no chisel client line -> no second probe');
    assert.match(JSON.parse(none.lines.join('\n')).link.skipped, /no server-url/, 'the link row says why it was skipped');
  } finally {
    if (previousHome === undefined) delete process.env.AWAY_PATH_HOME;
    else process.env.AWAY_PATH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the delta section prices the sessions-delta stream and the paths that moved', async () => {
  const fixture = await startFakeBox();
  try {
    const run = await runAgainst(fixture, ['--json', '--seconds', '1']);
    assert.equal(run.exitCode, 0);

    // The extra socket asked for the capability on its own connection, and it never sent.
    assert.deepEqual(fixture.state.upgradeUrls, ['/', '/?caps=sessions-delta']);
    assert.equal(fixture.state.deltaFramesSeen, DELTA_FRAMES.length, 'every delta frame reached the client');

    const delta = JSON.parse(run.lines.join('\n')).targets[0].delta;
    assert.equal(delta.deltas, 2, 'two sessions-delta frames, and the seed frame is not one of them');
    assert.equal(delta.upsertRows, 1);
    assert.equal(delta.patchRows, 1);
    assert.ok(delta.bytes > 0, 'the delta frames carry payload bytes');
    assert.equal(delta.meanDeltaBytes, Math.round(delta.bytes / 2));
    // The upserted row's one nested leaf change, plus both patch path forms (array and dotted
    // string) -- and nothing else: the seeded row's unchanged leaves must not appear.
    assert.deepEqual(delta.topPaths, [
      { path: 'workspaceTracking.branch', count: 2 },
      { path: 'lastActivity', count: 1 },
      { path: 'title', count: 1 },
    ]);
    assert.equal(delta.seconds, 1);
    assert.equal(delta.error, '');
  } finally {
    await fixture.close();
  }
});

test('exit 2 when a target is unreachable', async () => {
  const fixture = await startFakeBox();
  const dead = fixture.base;
  await fixture.close();
  const run = await bench.runBench({
    argv: ['--target', dead, '--json', '--seconds', '1'],
    psOutput: '',
    serverUrl: 'https://rdv.example.test',
    rendezvousProbe: async (url) => ({ url, samples: 0, tcpMs: [], tlsMs: [], tcpMedianMs: null, tlsMedianMs: null, error: '' }),
    sleep: async () => {},
    floorSamples: 1,
    now: NOW,
  });
  assert.equal(run.exitCode, 2);
  const target = JSON.parse(run.lines.join('\n')).targets[0];
  assert.equal(target.reachable, false);
  assert.match(target.error, /unreachable/);
});

test('default targets come from the host ssh forwards, and a missing target is a usage error', async () => {
  const fixture = await startFakeBox();
  try {
    const port = new URL(fixture.base).port;
    const psOutput = [
      '/usr/bin/ssh -N -o ExitOnForwardFailure=yes -L 3555:127.0.0.1:3456 user@192.0.2.10',
      `/usr/bin/ssh -N -L ${port}:127.0.0.1:3456 user@192.0.2.10`,
      `npm run dev --prefix /tmp/not-ssh -L ${port}:127.0.0.1:3456`,
      `node /tmp/spawn.js -L ${port}:127.0.0.1:34561`,
    ].join('\n');
    assert.deepEqual(bench.parseTargetsFromPs(psOutput), ['http://localhost:3555', `http://localhost:${port}`]);
    assert.deepEqual(bench.parseTargetsFromPs('no forwards here'), []);

    const run = await bench.runBench({
      argv: ['--json', '--seconds', '1'],
      psOutput: `ssh -N -L ${port}:127.0.0.1:3456 user@box`,
      serverUrl: 'https://rdv.example.test',
      rendezvousProbe: async (url) => ({ url, samples: 0, tcpMs: [], tlsMs: [], tcpMedianMs: null, tlsMedianMs: null, error: '' }),
      wsFactory: fixture.wsFactory,
      sleep: waitForSocketFrames(fixture),
      floorSamples: 1,
      now: NOW,
    });
    assert.equal(run.exitCode, 0);
    assert.equal(JSON.parse(run.lines.join('\n')).targets[0].target, `http://localhost:${port}`);

    const noTarget = await bench.runBench({ argv: ['--json'], psOutput: 'ps: nothing here', now: NOW });
    assert.equal(noTarget.exitCode, 2);
    assert.match(noTarget.lines.join('\n'), /no --target given/);

    const badFlag = await bench.runBench({ argv: ['--nope'], psOutput: '', now: NOW });
    assert.equal(badFlag.exitCode, 2);
    assert.match(badFlag.lines.join('\n'), /unknown argument '--nope'/);

    const help = await bench.runBench({ argv: ['--help'], psOutput: '', now: NOW });
    assert.equal(help.exitCode, 0);
    assert.match(help.lines.join('\n'), /^usage: tools\/remote-bench\.js/);
  } finally {
    await fixture.close();
  }
});

test('probeRendezvous times a live listener and reports failures instead of throwing', async () => {
  const fixture = await startFakeBox();
  try {
    const ok = await bench.probeRendezvous(fixture.base, { samples: 3 });
    assert.equal(ok.error, '');
    assert.equal(ok.samples, 3);
    assert.equal(ok.tcpMs.length, 3);
    assert.deepEqual(ok.tlsMs, [], 'a plain-http rendezvous has no TLS samples');
    assert.equal(typeof ok.tcpMedianMs, 'number');

    const refused = await bench.probeRendezvous('http://127.0.0.1:1', { samples: 1 });
    assert.equal(refused.tcpMs.length, 0);
    assert.match(refused.error, /tcp: /);

    const malformed = await bench.probeRendezvous('not a url', { samples: 1 });
    assert.equal(malformed.error, 'invalid server-url');
  } finally {
    await fixture.close();
  }
});

test('typingRollups percentiles: nearest rank, single sample, and empty input', async () => {
  const rollup = (ktps) => bench.typingRollups({
    typingInteractions: {
      interactions: ktps.map((ktp) => typingRow('p-1', 'claude', NOW - 100, ktp)),
    },
  }, { minutes: TYPING_MINUTES, now: NOW });
  assert.equal(rollup([10, 20]).sessions.length, 1, 'one session, two samples');
  assert.deepEqual(rollup([10, 20]).sessions[0], { sessionId: 'p-1', provider: 'claude', n: 2, p50Ms: 10, p95Ms: 20, maxMs: 20 });
  assert.deepEqual(rollup([50]).sessions[0], { sessionId: 'p-1', provider: 'claude', n: 1, p50Ms: 50, p95Ms: 50, maxMs: 50 });
  const ten = rollup([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]).sessions[0];
  assert.deepEqual({ n: ten.n, p50Ms: ten.p50Ms, p95Ms: ten.p95Ms, maxMs: ten.maxMs }, { n: 10, p50Ms: 50, p95Ms: 100, maxMs: 100 });
  const empty = bench.typingRollups({}, { minutes: TYPING_MINUTES, now: NOW });
  assert.deepEqual(empty, { minutes: TYPING_MINUTES, interactions: 0, retained: 0, sessions: [], providers: {} });
});

test('sleepMs keeps the process alive: a CLI whose only pending work is the box window still finishes', () => {
  // Regression: the sleep timer was unref'd, so once the WS probe closed nothing held the event
  // loop and the away-path bench script exited 0 mid-probeBox with no output at all.
  const { spawnSync } = require('node:child_process');
  const benchPath = require.resolve('../../../tools/remote-bench.js');
  const script = `require(${JSON.stringify(benchPath)}).sleepMs(50).then(() => process.stdout.write('after-sleep'))`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, 'after-sleep');
});
