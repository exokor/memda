'use strict';

// `reprojectRow` is now PATH-LOCAL copy-on-write instead of a full deep copy. The benchmark
// Attributed 97–99% of a delta's cost to re-projecting every held row by deep copy; the new
// form allocates only the objects on the paths it rewrites and shares every other subtree by
// reference. This file pins the four things that make that safe:
//
//   The new output is `JSON.stringify`-equal to the deep-copy reference over a seeded walk of
//          ≥ 200 deltas at N = 110 rows built by the SHIPPED row producer, and the client's own
//          reconstruction still equals the server's rows at every sampled step;
//   ≤ 8 objects are allocated per re-projected row, and the untouched subtrees are literally
//          the SAME objects (which is the reference-identity proof that `_cloneRow` was not reached);
//          the meta-test then runs the deleted deep-copy implementation through the SAME counting
//          method and shows it blows the budget — so the count really does discriminate;
//   Rows deep-frozen first: the whole walk throws at nothing and changes nothing;
//   `applyRowPatch` copies before writing — the row it is handed is neither mutated nor
//          aliased into the result.
//
// The rows are the SHIPPED producer `_sessionPayload` (server/parts/44-session-payload.js), extracted
// and run in a vm exactly as tests/pending-grant-row.test.js:155-213 does. The wire frames come from
// the SHIPPED producer `buildListPayloads` (lib/broadcast-serialize.js), so the producer's own
// `reprojectRow` call (lib/broadcast-serialize.js `_buildDelta`) is exercised against the client's on
// the same rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const client = require('../public/js/core/session-list-delta-client');
const { buildListPayloads } = require('../lib/broadcast-serialize');
const { extractFunctionSource } = require('./helpers/source-slice');
const workspaceProjection = require('../lib/session-workspace-projection');
// The producer's title fields are built by the module-scope `_titleFieldsFor`, which
// resolves through the payload-site wrapper `resolvePayloadTitleView` — the slice carries the helper
// (like the two spreads below) and the real function, never a stand-in, because the row is compared
// with production rows.
const { resolvePayloadTitleView } = require('../lib/session-title/policy');

// ── the shipped row producer, on stubbed collaborators ───────────────────────────────────────────
const PAYLOAD_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js'), 'utf8');
const PAYLOAD_BODY = extractFunctionSource(PAYLOAD_SOURCE, '_sessionPayload').text;
const OWNER_Q_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_ownerQuestionsSpread').text;
const GRANTS_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_pendingGrantsSpread').text;
const TITLE_FIELDS_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_titleFieldsFor').text;

const CLOCK0 = 1_800_000_000_000;
const N = 110;
const STEPS = 220;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ('session rename landing queue worker lane branch ticket transcript rollout ledger approval '
  + 'grant evidence anchor stalled verdict turn prompt resume restore park wake spawn typing scrollback '
  + 'compaction model provider harness owner instance').split(' ');

function sentence(rand, words) {
  const out = [];
  for (let i = 0; i < words; i += 1) out.push(WORDS[Math.floor(rand() * WORDS.length)]);
  return out.join(' ');
}

const CLOCK = { now: CLOCK0 };

/** The production `_sessionPayload`, compiled once against a sandbox whose clock the walk advances. */
function makeRowFactory() {
  const fileInfo = () => ({ filePath: '', fileSize: 0, modifiedAt: '', _stat: { mtimeMs: CLOCK.now, size: 0 } });
  const sandbox = {
    path, console: { error: () => {}, warn: () => {} },
    // The row carries clock-derived fields (liveStatusAt, phaseAt, runtimeWork.updatedAt, evidenceAges),
    // so a rebuild per step needs a frozen clock — the technique tests/runtime-work-registry.test.js uses.
    Date: class RowDate extends Date { static now() { return CLOCK.now; } },
    require: () => ({ annotate: () => ({}), pendingSummary: () => null }),
    _ownerQuestionsSpread: () => ({}),
    _pendingGrantsSpread: () => ({}),
    _stampWorkerRouteDecision: () => {},
    resolvePayloadTitleView, // `_titleFieldsFor`'s payload-site resolver, shipped not stubbed
    S: {
      normalizeAgentType: () => 'claude',
      detectAgentType: () => 'claude',
      getAgentCapabilities: () => ({ surfaces: ['term', 'conv'], structuredTranscript: true, promptNavigation: 'steer', review: true, resume: true }),
      restoreRuntime: { restoreStartingActive: () => false, restoreRuntimeState: () => null },
      _workspaceTrackingRuntime: {
        snapshot: (s) => ({
          sessionEpoch: 4, selectionVersion: 17,
          selection: {
            workspaceKey: `wk_${s.id}`, workspaceIncarnation: `v2:aaaaaaaa-${s.id.slice(-4)}`, path: s.cwd,
            phase: 'configured', evidence: 'cwd-claim', observedAt: '2026-11-20T13:58:11.004Z',
            lastActivityCheckout: { kind: 'branch', branch: s.branch, oid: 'f'.repeat(40) },
          },
          history: Array.from({ length: 12 }, (_, h) => ({
            actorRole: 'foreground', actorKind: h % 2 === 0 ? 'human' : 'agent',
            workspaceKey: `wk_${s.id}`, workspaceIncarnation: `v2:aaaaaaaa-${s.id.slice(-4)}`,
            observedAt: `2026-11-20T${String(6 + (h % 12)).padStart(2, '0')}:1${h % 10}:09.412Z`,
            evidence: 'cwd-claim', cwd: `${s.cwd}/w${h}`, branch: h % 3 === 0 ? 'main' : `${s.branch}-${h}`,
          })),
        }),
        gitSnapshot: (s) => ({
          workspaceKey: `wk_${s.id}`, workspaceIncarnation: `v2:aaaaaaaa-${s.id.slice(-4)}`,
          state: 'known', freshness: 'fresh', snapshotVersion: 41,
          collectedAt: new Date(CLOCK.now).toISOString(), checkoutProvenance: 'current-snapshot',
          checkout: { kind: 'branch', branch: s.branch, oid: 'f'.repeat(40) },
          tracked: { state: 'known', dirtyPaths: s._dirty || 0, untrackedPaths: null },
          integration: { state: 'known', baseRef: 'refs/heads/main', patchUniqueCommits: 1, patchBehind: 0, rawAhead: 1, mergeEffect: 'unchanged', mergeBehind: 0 },
          ahead: 1, behind: 0,
        }),
        landingView: () => null,
      },
      projectSessionWorkspaceTracking: workspaceProjection.projectSessionWorkspaceTracking,
      workspaceTrackingCompatibility: workspaceProjection.workspaceTrackingCompatibility,
      isMemdaOwnedSession: () => false,
      _approvalAttentionFrame: () => null,
      waitProjection: (args) => ({ waiting: !!args.waitingForInput, reason: args.waitingReason || '', since: args.waitingForInputAt || 0, liveConfirmed: args.waitingLiveConfirmed ?? null, approvalAttention: null }),
      normalizeStoreTurns: () => [],
      statusRuntime: {
        rowFields: (v) => ({
          statusReason: '', status_reason: '', verdictAt: v ? v.verdictAt : undefined,
          leaseUntil: v ? v.leaseUntil : 0, lastAgentOutputAt: v ? v.lastAgentOutputAt : null,
          turnSource: v && v.turn ? v.turn.source : '', evidenceAges: v ? v.evidenceAges : undefined,
        }),
      },
      runtimeWorkRegistry: { summary: () => ({ updatedAt: CLOCK.now, running: 3, queued: 1, done: 42, failed: 0, lastTaskId: 'w-9912', background: true }) },
      RECOVERED_PROMPT_RESCUE_ENABLED: false,
      _recoveredPromptRescueService: { snapshot: () => null },
      _publicRecoveredPromptRescueProjection: () => null,
      RESUME_LIFECYCLE_V2_ENABLED: false,
      legacyResumeFieldsForAttempt: () => null,
      MEMDA_ACTIVITY_RECENCY_ENABLED: false,
      memdaActivityRecency: { activityProjection: () => ({ lastMeaningfulActivityAt: CLOCK.now - 30_000, idleMin: 0 }) },
      _codingSessionModelRuntime: { publicFields: () => ({ model_owner_kind: 'native-cli', model_owner_id: 'claude-code', observation_health: 'live' }) },
      computeDrift: () => ({ drift: null }),
      _driftPending: new Map(),
      MEMDA_SESSIONS_DIR: '/tmp/memda-sessions',
      memdaTranscript: { resolveSessionTranscriptId: () => null },
    },
    pactiveSession: {
      _cachedActiveSessionFileInfo: fileInfo,
      _activeSessionFileInfo: fileInfo,
      _activeAgentSessionsForPayload: (s) => (s && s._agentSessionsForTest) || [
        { agentSessionId: '6f1c9b2e-0000-4000-8000-000000000001', agentType: 'claude', jsonl_path: '/x/a.jsonl', session_id: '6f1c9b2e-0000-4000-8000-000000000001', first_message: sentence(mulberry32(3), 90), last_user_content: sentence(mulberry32(5), 70), first_seen_at: '2026-11-18T22:41:07.312Z', last_seen_at: '2026-11-20T14:02:51.887Z', message_count: 120, file_size: 1_048_576, is_primary: true },
        { agentSessionId: '6f1c9b2e-0000-4000-8000-000000000002', agentType: 'claude', jsonl_path: '/x/b.jsonl', session_id: '6f1c9b2e-0000-4000-8000-000000000002', first_message: sentence(mulberry32(7), 90), last_user_content: sentence(mulberry32(11), 70), first_seen_at: '2026-11-18T22:41:07.312Z', last_seen_at: '2026-11-20T14:02:51.887Z', message_count: 121, file_size: 1_048_577, is_primary: false },
      ],
      _apiAgentSessionIds: (rows) => rows.map((row) => row.agentSessionId),
      _sessionActivityIso: () => new Date(CLOCK.now - 1_000).toISOString(),
      _activeSessionTitlePayload: (s) => ({ title: `Session ${s.id.slice(-4)} — sidebar row`, aiTitle: '', displayTitle: `Session ${s.id.slice(-4)} — sidebar row`, titleSource: 'ai', userRenamed: false, titleUpdatedAt: new Date(CLOCK.now - 60_000).toISOString() }),
      _memdaModelSelectionForActiveSession: () => null,
    },
    recentSession: { _apiAgentSessionIds: (rows) => rows.map((row) => row.agentSessionId) },
    markServer: {
      _serverObservedTimeMs: (value) => Number(value) || 0,
      _memdaPendingPermissionProjection: () => null,
      _standupLiveStatusWithReasonForSession: () => ({
        status: 'running',
        reason: 'turn open · agent output 4 s ago',
        verdict: {
          verdictAt: CLOCK.now, leaseUntil: CLOCK.now + 30_000, lastAgentOutputAt: CLOCK.now - 4_000,
          turn: { source: 'transcript', open: true },
          evidenceAges: { agentEvidence: 4_000, agentOutput: 4_000, hook: 900, pty: 250 },
        },
      }),
      _sessionHasOpenTurn: () => true,
      _activeTurnObservedMs: () => CLOCK.now - 12_000,
      _sessionPhaseProjection: () => ({ phase: 'working', cls: 'working', source: 'ledger', confidence: 'high', reason: 'turn open', looping: false, loopingUntil: 0 }),
    },
    completeRestore: {
      _isRestoreInterruptedSession: () => false,
      _isServerWaitingForInput: () => false,
      _sessionAttentionMarkers: () => ({ dismissedAt: 0, dismissedInputAt: 0, lastInputAt: 0, active: false }),
    },
    remoteTerminal: { _isLiveTerminalSession: () => true },
    phandleKill: { _sessionWorktreeStatusPayload: () => null, _sessionWorkspaceBindingPayload: () => null },
    apiInstance: { _sessionOwnershipProjection: () => ({ ownerInstanceId: 'inst-hub-1', originInstanceId: 'inst-box-2', executionHostInstanceId: 'inst-box-2', syncStatus: 'current' }) },
    fireResume: { getSessionResumeBlocked: () => null },
    recordRuntime: { _remoteTerminalAgentType: () => 'claude' },
    resumeLifecycle: { _resumeLifecycleWireState: () => ({ state: 'ready', inputReady: true, deadlineAt: 0 }) },
    indexModel: { _sessionTokenSummary: () => ({ ctxTokens: 128_004, ctxPercent: 62, outputTokens: 41_233, cacheReadTokens: 2_110_004, spentUsd: 4.1329, windowTokens: 200_000 }) },
    stateSync: { _appliedTreeForSession: () => ({ bundleVersion: '2.1.330', appliedAt: new Date(CLOCK.now - 600_000).toISOString(), files: 41 }) },
  };
  return vm.runInNewContext(
    `(function () {\n${PAYLOAD_BODY}\n${OWNER_Q_SPREAD}\n${GRANTS_SPREAD}\n${TITLE_FIELDS_SPREAD}\nreturn _sessionPayload;\n})()`,
    sandbox,
    { filename: '44-session-payload._sessionPayload.js' },
  );
}

const sessionFor = (i) => ({
  id: `c0de${String(i).padStart(4, '0')}-1111-4111-8111-111111111111`,
  type: 'pty', agentType: 'claude', cmd: 'claude',
  cwd: `/tmp/worktrees/typing${i % 7}`, pid: 40_000 + i,
  createdAt: CLOCK0 + i * 61_000, lastActivity: CLOCK0 - 2_000, lastPtyActivity: CLOCK0 - 1_500,
  branch: i % 3 === 0 ? 'main' : `typing${i % 7}`, worktree_path: `/tmp/worktrees/typing${i % 7}`,
  model_id: 'claude-sonnet-4-6', model_provider: 'anthropic', model_selected: 'claude-sonnet-4-6',
  model_source: 'cli-flag', model_observed_at: CLOCK0 - 900_000,
  _surfacePreferenceLoaded: true, _surfacePreference: { surface: 'term' }, _workerFailureLoaded: true,
  rssMB: 320 + (i % 80), cpuPct: 1.5, procCount: 4, resourceSampledAt: CLOCK0 - 5_000, _lastActivation: CLOCK0 - 9_000,
});

/**
 * `count` rows straight from the shipped producer, at the current CLOCK.
 *
 * Each row is JSON round-tripped once, because that is the form the page holds: the row reaches a
 * consumer as `JSON.parse(wireText)`. It matters — the producer leaves some keys with an `undefined`
 * value (`model_id: memdaModel?.model_id || s.model_id`, say), which `JSON.stringify` DROPS from the
 * full payload but which a patch carries as an explicit `null`; keeping the raw objects would
 * make the walk fail on that pre-existing wire asymmetry rather than on re-projection.
 */
function buildRows(count) {
  const factory = makeRowFactory();
  const rows = [];
  for (let i = 0; i < count; i += 1) rows.push(JSON.parse(JSON.stringify(factory(sessionFor(i), {}))));
  return rows;
}

// ── the reference implementation: today's deep copy (reproprojectRow at revision) ────
// Kept here, character-for-character in behaviour, so this compares the new output to the OLD one
// rather than to a re-derivation of it. `_deepCopy` is the pristine `_cloneRow`. The meta-test below
// runs this same function through the counting method.
function deepCopy(value) {
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = deepCopy(value[i]);
    return out;
  }
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value;
    const out = {};
    for (const key of Object.keys(value)) out[key] = deepCopy(value[key]);
    return out;
  }
  return value;
}

const isTime = (value) => typeof value === 'number' && Number.isFinite(value);

function lookup(obj, dotted) {
  const parts = dotted.split('.');
  let parent = null;
  let cur = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return null;
    parent = cur;
    cur = cur[part];
  }
  return parent ? { parent, key: parts[parts.length - 1], value: cur } : null;
}

function referenceReprojectRow(row, asOf) {
  if (!row || typeof row !== 'object') return row;
  const prev = row.liveStatusAt;
  if (!isTime(prev) || !isTime(asOf)) return row;
  const copy = deepCopy(row);
  for (const dotPath of client.STAMP_PATHS) {
    const hit = lookup(copy, dotPath);
    if (hit && hit.value === prev) hit.parent[hit.key] = asOf;
  }
  for (const dotPath of client.AGE_PATHS) {
    const hit = lookup(copy, dotPath);
    const ages = hit && hit.value;
    if (!ages || typeof ages !== 'object') continue;
    for (const key of Object.keys(ages)) if (isTime(ages[key])) ages[key] = ages[key] + (asOf - prev);
  }
  return copy;
}

// ── the counting method ─────────────────────────────────────────────────────────────────────
// "Objects allocated" = objects (and arrays) reachable from the result that are NOT any object
// reachable from the input, by identity. A deep copy allocates every node; a path-local COW allocates
// only the paths it rewrote. This also proves sharing: a node that is still `===` the input's is not
// counted, so anything that hit `_cloneRow` over the whole row cannot score ≤ 8.
function collectObjects(value, out) {
  if (Array.isArray(value)) {
    out.add(value);
    for (const item of value) collectObjects(item, out);
    return;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    out.add(value);
    for (const key of Object.keys(value)) collectObjects(value[key], out);
  }
}

function allocations(prev, next) {
  const before = new Set();
  collectObjects(prev, before);
  const after = new Set();
  collectObjects(next, after);
  let count = 0;
  for (const node of after) if (!before.has(node)) count += 1;
  return count;
}

// ── the walk ─────────────────────────────────────────────────────────────────────────────────────
function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/** A seeded walk of `steps` frames at `count` rows, built by the shipped producer of both. */
function makeWalk(count, steps, seed) {
  const rand = mulberry32(seed);
  CLOCK.now = CLOCK0;
  const rows = buildRows(count);
  const events = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    events.set(rows[i].id, { agentOutput: CLOCK0 - 1_000 * (i + 1), agentEvidence: CLOCK0 - 1_000 * (i + 1) - 500, hook: CLOCK0 - 5_000 - i, pty: CLOCK0 - 300 - i });
  }
  const restamp = (now) => {
    for (const row of rows) {
      const ev = events.get(row.id);
      row.liveStatusAt = now;
      row.phaseAt = now;
      row.verdictAt = now;
      row.runtimeWork = { ...row.runtimeWork, updatedAt: now };
      row.runtime_work = { ...row.runtime_work, updatedAt: now };
      row.lastAgentOutputAt = ev.agentOutput;
      row.evidenceAges = { agentEvidence: now - ev.agentEvidence, agentOutput: now - ev.agentOutput, hook: now - ev.hook, pty: now - ev.pty };
    }
  };
  restamp(CLOCK0);
  const frames = [];
  let base = null;
  for (let step = 0; step <= steps; step += 1) {
    if (step > 0) {
      CLOCK.now += 1_000 + Math.floor(rand() * 4_000);
      // 1..3 rows get a REAL fact change (never a clock projection) — the hub's own census leader is
      // `lastAgentOutputAt`, which moves the evidence anchor.
      const chosen = new Set();
      const n = 1 + Math.floor(rand() * 3);
      while (chosen.size < n) chosen.add(Math.floor(rand() * rows.length));
      for (const i of chosen) {
        const row = rows[i];
        const ev = events.get(row.id);
        ev.agentOutput = CLOCK.now - Math.floor(rand() * 5_000);
        ev.agentEvidence = ev.agentOutput;
        row.lastActivity = CLOCK.now - Math.floor(rand() * 3_000);
        row.rssMB = 200 + Math.floor(rand() * 400);
        if (row.workspaceTracking && row.workspaceTracking.git && row.workspaceTracking.git.tracked) row.workspaceTracking.git.tracked.dirtyPaths = Math.floor(rand() * 40);
        if (rand() < 0.5) row.title = `Session ${i} — renamed ${step}`;
        if (rand() < 0.3) row[`cowExtra${step}`] = { at: step, note: `n${Math.floor(rand() * 9)}` };
        if (rand() < 0.2) { delete row.rssMB; }
      }
    }
    restamp(CLOCK.now);
    const listSeq = step + 1;
    const envelope = { type: 'sessions', restoring: false, sessions: rows, listSeq };
    const result = buildListPayloads(envelope, base, { now: CLOCK.now });
    frames.push({ step, clock: CLOCK.now, full: result.full, delta: result.delta, rowHashes: result.rowHashes });
    base = { listSeq, rowHashes: result.rowHashes, full: result.full };
  }
  return { frames, rows };
}

test('reprojectRow allocates ≤ 8 objects per real row and shares every untouched subtree', () => {
  CLOCK.now = CLOCK0;
  const rows = buildRows(4);
  let checked = 0;
  for (const row of rows) {
    for (const asOf of [row.liveStatusAt + 1, row.liveStatusAt + 1_000, row.liveStatusAt + 60_000]) {
      const out = client.reprojectRow(row, asOf);
      assert.notEqual(out, row, 'the row object itself is copied');
      assert.equal(allocations(row, out) <= 8, true, `allocations=${allocations(row, out)} for ${row.id} @ ${asOf}`);
      // Sharing is the proof `_cloneRow` was not reached: the biggest untouched subtree is the SAME
      // object, not a copy of it.
      assert.equal(out.workspaceTracking, row.workspaceTracking, 'workspaceTracking is shared by reference');
      assert.equal(out.agentCapabilities, row.agentCapabilities, 'agentCapabilities is shared by reference');
      checked += 1;
    }
  }
  assert.ok(checked >= 12, `checked ${checked} rows`);
  // The path-local copies are exactly the ones the stamps live on.
  const row = rows[0];
  const out = client.reprojectRow(row, row.liveStatusAt + 5);
  assert.notEqual(out.runtimeWork, row.runtimeWork, 'runtimeWork is copied because its updatedAt moved');
  assert.notEqual(out.runtime_work, row.runtime_work, 'runtime_work is copied because its updatedAt moved');
  assert.notEqual(out.evidenceAges, row.evidenceAges, 'evidenceAges is copied because its ages moved');
  assert.equal(out.liveStatusAt, row.liveStatusAt + 5);
  assert.equal(row.liveStatusAt, CLOCK0, 'the held row is unchanged');
});

test('meta: the deleted deep-copy implementation fails the same ≤ 8 budget (the count discriminates)', () => {
  CLOCK.now = CLOCK0;
  const row = buildRows(1)[0];
  const asOf = row.liveStatusAt + 1_000;
  assert.equal(allocations(row, client.reprojectRow(row, asOf)) <= 8, true, 'the new implementation is inside the budget');
  const referenceAllocations = allocations(row, referenceReprojectRow(row, asOf));
  assert.ok(referenceAllocations > 8, `deep copy allocated ${referenceAllocations} objects (expected > 8)`);
  // …and it shares nothing.
  const refOut = referenceReprojectRow(row, asOf);
  assert.notEqual(refOut.workspaceTracking, row.workspaceTracking, 'the deep copy shares no subtree');
});

/** Name the first structural (or key-ORDER) difference between two parsed rows, for a failure message. */
function diffPath(a, b, at = '') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${at || '<root>'}: client=${JSON.stringify(a)} server=${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${at}: array/object mismatch`;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${at}: array length ${a.length} vs ${b.length}`;
    for (let i = 0; i < a.length; i += 1) {
      const d = diffPath(a[i], b[i], `${at}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (Object.keys(a).join('\u0000') !== Object.keys(b).join('\u0000')) {
    return `${at}: key order differs — client=[${Object.keys(a)}] server=[${Object.keys(b)}]`;
  }
  for (const key of Object.keys(a)) {
    const d = diffPath(a[key], b[key], at ? `${at}.${key}` : key);
    if (d) return d;
  }
  return null;
}

test('new vs reference reprojectRow are JSON.stringify-equal over a 220-delta walk at N=110', () => {
  const { frames } = makeWalk(N, STEPS, 0x51ee7);
  assert.ok(frames.length === STEPS + 1, 'one full frame plus every delta');

  let comparisons = 0;
  let patchedDeltas = 0;
  for (let step = 1; step < frames.length; step += 1) {
    const msg = JSON.parse(frames[step].delta);
    if (msg.patch) patchedDeltas += 1;
    const held = JSON.parse(frames[step - 1].full).sessions;
    assert.equal(held.length, N, 'the held frame carries every row');
    for (const row of held) {
      const fresh = client.reprojectRow(row, msg.asOf);
      const reference = referenceReprojectRow(row, msg.asOf);
      const a = JSON.stringify(fresh);
      const b = JSON.stringify(reference);
      assert.equal(a, b, `step ${step} row ${row.id}: COW output differs from the deep-copy reference`);
      // The held row is untouched by either call.
      assert.equal(row.liveStatusAt, frames[step - 1].clock, `step ${step} row ${row.id}: held row mutated`);
      comparisons += 1;
    }
  }
  assert.ok(comparisons >= 200 * 10, `compared ${comparisons} row projections`);
  assert.ok(patchedDeltas > 100, `the walk emitted real patches (${patchedDeltas} of ${STEPS})`);

  // The client's own reconstruction still equals the server's rows at every sampled step.
  let cursor = client.createState(JSON.parse(frames[0].full));
  const misapplied = [];
  for (let step = 1; step < frames.length; step += 1) {
    const out = client.resolveFrame(cursor, JSON.parse(frames[step].delta), () => misapplied.push(step));
    assert.ok(out.message, `step ${step}: the delta applied (no gap)`);
    cursor = out.state;
    if (step % 20 === 0) {
      const serverRows = JSON.parse(frames[step].full).sessions;
      const actual = JSON.stringify(out.message.sessions);
      const expected = JSON.stringify(serverRows);
      let hint = '';
      if (actual !== expected) {
        for (let i = 0; i < serverRows.length; i += 1) {
          const d = diffPath(out.message.sessions[i], serverRows[i], `[${i}]`);
          if (d) { hint = ` row ${serverRows[i].id}: ${d}`; break; }
        }
      }
      assert.equal(actual, expected, `step ${step}: reconstructed list differs from the server rows;${hint}`);
    }
  }
  assert.deepEqual(misapplied, [], 'no frame was dropped as a gap');
});

test('held rows deep-frozen before the walk — no throw, no change', () => {
  const { frames } = makeWalk(N, STEPS, 0x1234);
  const seed = JSON.parse(frames[0].full);
  deepFreeze(seed);
  assert.equal(Object.isFrozen(seed.sessions[0]), true);
  assert.equal(Object.isFrozen(seed.sessions[0].workspaceTracking), true);
  const before = JSON.stringify(seed);

  let cursor = client.createState(seed);
  let prevById = new Map(seed.sessions.map((row) => [client.rowIdKey(row.id), row]));
  let sharedChecks = 0;
  for (let step = 1; step < frames.length; step += 1) {
    const msg = JSON.parse(frames[step].delta);
    const out = client.resolveFrame(cursor, msg, () => {});
    assert.ok(out.message, `step ${step}: resolved against frozen held rows`);
    cursor = out.state;
    // A row this frame patched or carried whole is rebuilt (via `applyRowPatch`'s copy) and may be a
    // fresh object; every other row is re-projected, and its untouched subtree must still be the SAME
    // object the consumer already had — which is only possible if nothing wrote through it.
    const rebuilt = new Set();
    for (const entry of msg.patch || []) rebuilt.add(client.rowIdKey(entry.id));
    for (const row of msg.upsert || []) rebuilt.add(client.rowIdKey(row.id));
    const nextById = new Map();
    for (const row of out.message.sessions) {
      const key = client.rowIdKey(row.id);
      nextById.set(key, row);
      if (rebuilt.has(key)) continue;
      const prev = prevById.get(key);
      assert.equal(row.workspaceTracking, prev.workspaceTracking, `step ${step}: row ${key} did not share its untouched workspaceTracking subtree`);
      sharedChecks += 1;
    }
    prevById = nextById;
  }
  assert.ok(sharedChecks > 100, `checked ${sharedChecks} untouched rows`);
  assert.equal(JSON.stringify(seed), before, 'the frozen held rows were not mutated by the walk');
});

test('applyRowPatch copies the row before writing — the row it is handed is never mutated or aliased', () => {
  CLOCK.now = CLOCK0;
  const row = buildRows(1)[0];
  const before = JSON.stringify(row);
  const gitRef = row.workspaceTracking;
  const patch = {
    set: [[['workspaceTracking', 'git', 'tracked', 'dirtyPaths'], 99], [['title'], 'patched']],
    unset: [['statusReason']],
  };
  const out = client.applyRowPatch(row, patch);
  assert.notEqual(out, row, 'the result is a copy');
  assert.equal(JSON.stringify(row), before, 'the input row is byte-for-byte unchanged');
  assert.notEqual(out.workspaceTracking, gitRef, 'a written subtree is not aliased from the input');
  assert.equal(out.workspaceTracking.git.tracked.dirtyPaths, 99, 'the patch landed on the copy');
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'statusReason'), false, 'the unset path left the copy');
  // The degenerate root path replaces the row whole — again onto a copy, never the input.
  const replaced = client.applyRowPatch(row, { set: [[[], { id: row.id, label: 'whole row' }]] });
  assert.equal(JSON.stringify(replaced), JSON.stringify({ id: row.id, label: 'whole row' }));
  assert.equal(JSON.stringify(row), before, 'the root-path replacement did not touch the input row');
});

// ── no-live-process (deferred/parked) sessions expose the stored model on the wire ────────────────
// A deferred/parked placeholder has no live process, so its own `model_id` is empty even though the
// durable store still knows the model it was restored with. The producer must surface that stored
// model from the agent_sessions row it ALREADY loaded (never a new read) so the client chip can show
// the stored model instead of "Model unavailable". A LIVE session is never second-guessed.
test('a deferred session with an empty model_id takes the stored agent-session model', () => {
  CLOCK.now = CLOCK0;
  const factory = makeRowFactory();
  const session = {
    ...sessionFor(0),
    _restoreDeferred: true,
    model_id: '', model_provider: null,
    _agentSessionsForTest: [{ agentSessionId: 'stored-1', agentType: 'claude', model: 'claude-fable-5' }],
  };
  assert.equal(factory(session, {}).model_id, 'claude-fable-5', 'the stored model is exposed for a no-live-process row');
});

test('parked is the same shape; a LIVE session is never second-guessed', () => {
  CLOCK.now = CLOCK0;
  const factory = makeRowFactory();
  const stored = { _agentSessionsForTest: [{ agentSessionId: 'stored-2', agentType: 'claude', model: 'claude-opus-5-5' }] };

  const parked = factory({ ...sessionFor(1), _lifecycleState: 'parked', model_id: '', ...stored }, {});
  assert.equal(parked.model_id, 'claude-opus-5-5', 'parked is the same no-live-process shape');

  // A LIVE session (no `_restoreDeferred`, not parked) whose own model_id is empty keeps the legacy
  // shape — no stored fallback rides the wire.
  const live = factory({ ...sessionFor(2), model_id: '', ...stored }, {});
  assert.notEqual(live.model_id, 'claude-opus-5-5', 'a live process is never second-guessed');

  // A deferred session with its own model_id is not overridden by the stored row.
  const kept = factory({ ...sessionFor(3), _restoreDeferred: true, model_id: 'claude-sonnet-4-6', ...stored }, {});
  assert.equal(kept.model_id, 'claude-sonnet-4-6', "the session's own model_id wins");
});
