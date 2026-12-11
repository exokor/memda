'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recency = require('../lib/memda-activity-recency');
const transcript = require('../lib/memda-transcript');
const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

test('Memda activity recency is default-on with an exact zero kill switch', () => {
  assert.equal(recency.enabled({}), true);
  assert.equal(recency.enabled({ CTM_MEMDA_ACTIVITY_RECENCY: '1' }), true);
  assert.equal(recency.enabled({ CTM_MEMDA_ACTIVITY_RECENCY: '0' }), false);
});

test('restore seed prefers durable lifecycle activity and original creation time', () => {
  const seed = recency.durableActivitySeed({
    isRestore: true,
    now: Date.parse('2026-08-03T20:00:00Z'),
    task: {
      created_at: '2026-07-01T10:00:00Z',
      last_meaningful_activity_at: Date.parse('2026-07-20T12:00:00Z'),
    },
    transcriptLastEventAt: '2026-07-19T12:00:00Z',
    lastMessageAt: '2026-07-18T12:00:00Z',
  });

  assert.equal(seed.createdAtMs, Date.parse('2026-07-01T10:00:00Z'));
  assert.equal(seed.createdAtDurable, true);
  assert.equal(seed.lastMeaningfulActivityAtMs, Date.parse('2026-07-20T12:00:00Z'));
  assert.equal(seed.lastActivityMs, seed.lastMeaningfulActivityAtMs);
});

test('restore seed uses transcript then canonical rows and never restore wall clock', () => {
  const transcriptSeed = recency.durableActivitySeed({
    isRestore: true,
    now: Date.parse('2026-08-03T20:00:00Z'),
    task: { created_at: '2026-07-01T10:00:00Z', last_meaningful_activity_at: 0 },
    transcriptLastEventAt: '2026-07-21T12:00:00Z',
    lastMessageAt: '2026-07-20T12:00:00Z',
  });
  assert.equal(transcriptSeed.lastMeaningfulActivityAtMs, Date.parse('2026-07-21T12:00:00Z'));

  const rowSeed = recency.durableActivitySeed({
    isRestore: true,
    now: Date.parse('2026-08-03T20:00:00Z'),
    task: { created_at: '2026-07-01T10:00:00Z', last_meaningful_activity_at: 0 },
    lastMessageAt: '2026-07-20T12:00:00Z',
  });
  assert.equal(rowSeed.lastMeaningfulActivityAtMs, Date.parse('2026-07-20T12:00:00Z'));
});

test('unknown restore activity remains unknown while fresh creation stamps now', () => {
  const now = Date.parse('2026-08-03T20:00:00Z');
  const restored = recency.durableActivitySeed({ isRestore: true, now, task: {} });
  assert.deepEqual(restored, {
    createdAtMs: 0,
    createdAtDurable: false,
    lastActivityMs: 0,
    lastMeaningfulActivityAtMs: 0,
    durableEventAtMs: 0,
  });
  assert.deepEqual(recency.activityProjection({
    createdAt: 0,
    lastMeaningfulActivityAt: 0,
    _createdAtDurable: false,
  }, now), { lastMeaningfulActivityAt: 0, idleMin: null });

  const fresh = recency.durableActivitySeed({ isRestore: false, now });
  assert.equal(fresh.createdAtMs, now);
  assert.equal(fresh.lastMeaningfulActivityAtMs, now);
});

test('durable creation time may drive display age without masquerading as activity', () => {
  const now = Date.parse('2026-08-03T20:00:00Z');
  assert.deepEqual(recency.activityProjection({
    createdAt: now - 125 * 60_000,
    lastMeaningfulActivityAt: 0,
    _createdAtDurable: true,
  }, now), { lastMeaningfulActivityAt: 0, idleMin: 125 });
});

test('bounded transcript tail reader returns the last event uuid and timestamp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recency-'));
  const file = path.join(dir, 'session.jsonl');
  try {
    transcript.createSession(file, {
      sessionId: 's1', chatSessionId: 'memda-s1', timestamp: '2026-07-01T10:00:00Z',
    });
    transcript.appendUserMessage(file, {
      sessionId: 's1', chatSessionId: 'memda-s1', uuid: 'last-user',
      timestamp: '2026-07-22T10:00:00Z', text: 'hello',
    });
    // Appends are queued on the async per-file appender by default; drain
    // before reading the file back.
    await transcript.flushAll();
    assert.deepEqual(transcript.readLastEventInfo(file), {
      uuid: 'last-user',
      timestamp: '2026-07-22T10:00:00Z',
      timestampMs: Date.parse('2026-07-22T10:00:00Z'),
      activityTimestampMs: Date.parse('2026-07-22T10:00:00Z'),
    });
    assert.equal(transcript.readLastUuid(file), 'last-user');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a restore-created session header is identity, never activity', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-recency-meta-'));
  const file = path.join(dir, 'session.jsonl');
  try {
    const created = transcript.createSession(file, {
      sessionId: 's1', chatSessionId: 'memda-s1', timestamp: '2026-08-03T20:00:00Z',
    });
    await transcript.flushAll();
    assert.deepEqual(transcript.readLastEventInfo(file), {
      uuid: created.uuid,
      timestamp: '2026-08-03T20:00:00Z',
      timestampMs: Date.parse('2026-08-03T20:00:00Z'),
      activityTimestampMs: 0,
    });
    assert.equal(transcript.readLastUuid(file), created.uuid);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda turn events persist activity while status and work heartbeats do not', () => {
  assert.match(serverSource, /_markMeaningfulActivity\(session, 'memda-input'/);
  assert.match(serverSource, /_markMeaningfulActivity\(session, 'memda-turn-complete'/);
  assert.match(serverSource, /appendResult\.record\.type !== 'session_meta' && eventAt > 0/);
  assert.match(
    serverSource,
    /&& !\(MEMDA_ACTIVITY_RECENCY_ENABLED && session\.type === 'memda'\)\) \{\s*_markMeaningfulActivity\(session, 'running-transition'/,
  );
  // A later change re-homed every server.js interval onto _perfTracker.namedInterval
  // (name + owner, listed on /api/diagnostics/main-watchdog), so the anchor is
  // no longer a raw `setInterval`. The contract under test is unchanged.
  const heartbeatStart = serverSource.indexOf('const _memdaWorkHeartbeatTimer = _perfTracker.namedInterval');
  const heartbeatEnd = serverSource.indexOf("if (typeof _memdaWorkHeartbeatTimer.unref", heartbeatStart);
  assert.ok(heartbeatStart > 0 && heartbeatEnd > heartbeatStart);
  const heartbeat = serverSource.slice(heartbeatStart, heartbeatEnd);
  assert.match(heartbeat, /persist: false/);
  assert.doesNotMatch(heartbeat, /_markMeaningfulActivity/);
});

test('Memda recent-session fallback excludes maintenance updated_at', () => {
  const mapperStart = serverSource.indexOf('function _recentSessionFromDbRow');
  const mapperEnd = serverSource.indexOf('\nfunction ', mapperStart + 1);
  assert.ok(mapperStart > 0 && mapperEnd > mapperStart);
  const mapper = serverSource.slice(mapperStart, mapperEnd);
  assert.match(mapper, /const fileModifiedAt = provider === 'memda' \? '' : observedFileModifiedAt/);
  assert.match(mapper, /provider === 'memda'[\s\S]*lastMessageAt \|\| row\?\.created_at/);
});

test('the memda-chat message-arrival lastActivity write also stamps meaningful activity', () => {
  // The leased half of the Memda turn moved verbatim from
  // server.js to lib/memda/turn.js, where it runs to end of file.
  const turnSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));
  const fnStart = turnSource.indexOf('async function handleMemdaMessageWithTranscriptLease');
  assert.ok(fnStart > 0);
  const fnBody = turnSource.slice(fnStart);
  assert.match(fnBody, /session\.lastActivity = Date\.now\(\);/);
  assert.match(
    fnBody,
    /session\.lastActivity = Date\.now\(\);[\s\S]{0,800}_markMeaningfulActivity\(session, 'memda-chat', Date\.now\(\)\);/,
    "the raw lastActivity stamp at function entry must be paired with a _markMeaningfulActivity('memda-chat', ...) call, gated the same way the memda-input/memda-turn-complete neighbors are",
  );
});

// --------------------------------------------------------------------
// (red-first): a background restore/materialization wave must NOT stamp
// last_meaningful_activity_at — only a real user-driven activation may. Drives the REAL
// _isUserInitiatedActivation body sliced from server.js, plus the REAL guarded call site
// inside the restore-completion tail (`if (!SIDEBAR_ACTIVITY_TRUTH_ENABLED || ...)`), so a
// regression that re-widens either the allow-list or the gate itself fails this test.

function loadUserActivationGate() {
  const start = serverSource.indexOf('const USER_ACTIVATION_SOURCES = new Set(');
  const end = serverSource.indexOf('function _markMeaningfulActivity', start);
  assert.ok(start > 0 && end > start, 'USER_ACTIVATION_SOURCES / _isUserInitiatedActivation anchors must be present');
  const src = serverSource.slice(start, end);
  const factory = new Function(`${src}\nreturn { USER_ACTIVATION_SOURCES, _isUserInitiatedActivation };`);
  return factory();
}

function loadActivationStampBlock() {
  const start = serverSource.indexOf('      if (remainsSpeculative) {');
  const markerEnd = serverSource.indexOf("if (prewarm) _clearLifecyclePrewarm(restored, 'claimed', effectiveSource);", start);
  assert.ok(start > 0 && markerEnd > start, 'restore-completion activation block anchors must be present');
  const afterMarkerLine = serverSource.indexOf('\n', markerEnd) + 1;
  const end = serverSource.indexOf('\n', afterMarkerLine) + 1; // include the closing brace line
  const block = serverSource.slice(start, end);
  assert.match(block, /_isUserInitiatedActivation\(effectiveSource, clientKind\)/);
  const { _isUserInitiatedActivation } = loadUserActivationGate();
  // Run the REAL block for a given (effectiveSource, clientKind, prewarm, flag) tuple against a
  // fresh session-like object and report whether _markMeaningfulActivity fired.
  const factory = new Function(
    'restored', 'effectiveSource', 'clientKind', 'prewarm', 'SIDEBAR_ACTIVITY_TRUTH_ENABLED',
    '_isUserInitiatedActivation', '_markMeaningfulActivity', '_clearLifecyclePrewarm', 'remainsSpeculative',
    'opts', 'id', '_scheduleLifecyclePrewarmExpiry', '_lifecycleDiagnostics',
    `${block}\n`,
  );
  return (opts) => {
    const restored = { id: 'sess-under-test', lastMeaningfulActivityAt: 0, _lastActivatedAt: opts.now };
    const markCalls = [];
    factory(
      restored, opts.effectiveSource, opts.clientKind, !!opts.prewarm, opts.flagOn !== false,
      _isUserInitiatedActivation,
      (session, source, ts) => { markCalls.push({ source, ts }); session.lastMeaningfulActivityAt = Math.max(session.lastMeaningfulActivityAt, ts); },
      () => {}, false, {}, restored.id, () => {}, { recordPrewarm: () => {} },
    );
    return { restored, markCalls };
  };
}

test('(red-first): the real ACTIVATION_SOURCES inventory allow/deny split', () => {
  const { USER_ACTIVATION_SOURCES, _isUserInitiatedActivation } = loadUserActivationGate();
  // The full inventory normalizeActivationSource() in lib/session-lifecycle.js can ever
  // produce (anything else falls back to 'attach').
  const REAL_ACTIVATION_SOURCES = ['input', 'attach', 'snapshot', 'reflow', 'auto-resume', 'remote-activate', 'queued-input', 'prewarm'];
  const expectedAllow = new Set(['input', 'remote-activate', 'queued-input']);
  for (const source of REAL_ACTIVATION_SOURCES) {
    assert.equal(
      _isUserInitiatedActivation(source, 'api'), expectedAllow.has(source),
      `source=${source} allow-decision mismatch`,
    );
  }
  assert.equal(USER_ACTIVATION_SOURCES.size, expectedAllow.size);
  // Unknown/ambiguous strings must deny, never allow (under-stamping is recoverable).
  assert.equal(_isUserInitiatedActivation('client-connect', 'api'), false);
  assert.equal(_isUserInitiatedActivation('restore-wave', 'api'), false);
  assert.equal(_isUserInitiatedActivation('sweep', 'api'), false);
  assert.equal(_isUserInitiatedActivation('', 'api'), false);
  assert.equal(_isUserInitiatedActivation(undefined, undefined), false);
});

test('(red-first): materializing 8 deferred sessions with source auto-resume leaves last_meaningful_activity_at UNCHANGED; source input stamps', () => {
  const run = loadActivationStampBlock();
  for (let i = 0; i < 8; i += 1) {
    const { restored, markCalls } = run({ effectiveSource: 'auto-resume', clientKind: 'api', now: 1000 + i });
    assert.equal(markCalls.length, 0, `auto-resume must not call _markMeaningfulActivity (session ${i})`);
    assert.equal(restored.lastMeaningfulActivityAt, 0, `auto-resume must leave lastMeaningfulActivityAt unchanged (session ${i})`);
  }
  const clickLike = run({ effectiveSource: 'input', clientKind: 'desktop', now: 5000 });
  assert.equal(clickLike.markCalls.length, 1, 'a real user-initiated source must stamp');
  assert.equal(clickLike.restored.lastMeaningfulActivityAt, 5000);
});

test('prewarm/attach/snapshot/reflow restore waves also do not stamp; remote-activate/queued-input do', () => {
  const run = loadActivationStampBlock();
  for (const source of ['prewarm', 'attach', 'snapshot', 'reflow']) {
    const { restored, markCalls } = run({ effectiveSource: source, clientKind: 'api', now: 42 });
    assert.equal(markCalls.length, 0, `${source} must not stamp`);
    assert.equal(restored.lastMeaningfulActivityAt, 0, `${source} must leave activity unchanged`);
  }
  for (const source of ['remote-activate', 'queued-input']) {
    const { restored, markCalls } = run({ effectiveSource: source, clientKind: 'api', now: 99 });
    assert.equal(markCalls.length, 1, `${source} must stamp`);
    assert.equal(restored.lastMeaningfulActivityAt, 99);
  }
});

test('flag-off (CTM_SIDEBAR_ACTIVITY_TRUTH=0) restores legacy behaviour — every source stamps', () => {
  const run = loadActivationStampBlock();
  const { restored, markCalls } = run({ effectiveSource: 'auto-resume', clientKind: 'api', now: 777, flagOn: false });
  assert.equal(markCalls.length, 1, 'flag-off must stamp unconditionally, matching the earlier behaviour');
  assert.equal(restored.lastMeaningfulActivityAt, 777);
});
