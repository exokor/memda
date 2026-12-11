'use strict';

// The two HTTP surfaces that never call mergeSessionRows
// the materialized standup snapshot (the phone home list is built ONLY from /api/sessions/standup)
// and the recent catalog — must carry the box rows, tagged with the three MACHINE_FIELDS.
//
// These tests drive the REAL lib modules (lib/remote-machine-catalog.js, lib/session-standup.js)
// through the same extracted-function seam the other standup/recent tests use. No server boots, no
// port is touched, no DB is opened.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../lib/remote-machine-catalog');
const {
  buildSessionStandupSnapshot,
  classifySessionStandup,
  remoteStandupSession,
  remoteRowTerminalLive,
  selectUnmatchedStartupTaskPlaceholders,
} = require('../lib/session-standup');
const { runWithConcurrency, withTimeout } = require('../lib/concurrency-pool');
// The ONE resolver the snapshot now calls to title its local cards.
const { resolveTitleView, membershipForRow } = require('../lib/session-title/policy');

const BOX_ID = 'box-instance-fx3';
const BOX_NAME = 'Box A';
const LOCAL_ID = 'hub-instance-fx3';
const MACHINE_KEYS = ['"machine":', '"machineName":', '"machineHealth":'];

function mainFunction(name, deps) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(text, name).text;
  assert.equal(typeof body, 'string');
  return new Function(...Object.keys(deps), body + `\nreturn ${name};`)(...Object.values(deps));
}

function boxMachine(overrides = {}) {
  return {
    instanceId: BOX_ID, displayName: BOX_NAME, url: 'ws://box/ws', enabled: true, health: 'reachable',
    ...overrides,
  };
}

/**
 * Configure the REAL catalog with an injected registry + local identity (the same seam
 * tests/remote-machine-link.test.js uses). `lineageIds` are ids the injected owner-lineage peer
 * claims as a previous mint of THIS host.
 *
 * `reset: false` re-points ONLY the registry — the delivered box catalogs survive, which is what a
 * probe tick does in production (and what is about: a box going unreachable must keep the
 * rows it last delivered).
 */
function configureCatalog({ machines = [], localId = LOCAL_ID, lineageIds = [], onChange = () => {}, reset = true } = {}) {
  const lineage = new Set(lineageIds);
  if (reset) catalog._resetForTests();
  catalog.configure({
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    // Each peer resolves to the lookup FUNCTION (the production wiring shape — see _peer).
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    localSession: () => false,
    localInstanceId: () => localId,
    ownerLineage: (id) => lineage.has(id),
    onChange,
    now: () => 1000,
  });
}

/** `_buildStandupSnapshot` sliced out of server.js with every free identifier supplied. */
function loadStandup(overrides = {}) {
  const deps = {
    Date,
    console: { error() {}, warn() {}, log() {} },
    process: { env: {} },
    sessions: new Map(),
    remoteMachineCatalog: catalog,
    remoteStandupSession,
    selectUnmatchedStartupTaskPlaceholders,
    // (owner questions): the snapshot now applies open owner questions through this
    // helper. The REAL one; its reader callback fails open to [] here (no programs store), so the
    // snapshot is unchanged by it.
    applyOwnerQuestionsToStandup: require('../lib/owner-question-standup').applyOwnerQuestionsToStandup,
    isStandupStartupTaskSeedEnabled: () => false,
    buildSessionStandupSnapshot,
    // The local-card durable-title read. Default: no rows (a miss keeps the label).
    resolveTitleView,
    membershipForRow,
    runWithConcurrency,
    withTimeout,
    STANDUP_TIMELINE_SUMMARY_CONCURRENCY: 4,
    STANDUP_TIMELINE_SUMMARY_TIMEOUT_MS: 50,
    _refreshSessionWorktreeStatusCache: async () => {},
    _standupStreamSource: () => null,
    _sessionPayload: (session) => ({ ...session }),
    _resolveSessionTimelineIdentity: () => null,
    _standupSummaryFor: () => null,
    _cachedTimelineSummaryForStandup: async () => null,
    mergeTimelineSummaries: () => null,
    _memdaPendingPermissionProjection: () => null,
    _isLiveTerminalSession: () => true,
    _pendingRemoteSubmissionsBySession: new Map(),
    _standupLiveStatusWithReasonForSession: () => ({ status: 'running', reason: '' }),
    _isServerWaitingForInput: () => false,
    dbModule: { listStartupTasks: () => [] },
    _applyStandupAttention: async () => {},
    _restoreInProgress: false,
    _standupExpectedSessionCount: 0,
    ...overrides,
  };
  // The local-card durable-title stamp is a module-level helper now (extracted so
  // _buildStandupSnapshot stays inside its own-line budget). Inject the REAL one, reading the same
  // (possibly overridden) dbModule the snapshot seeds from — so an override still reaches the stamp.
  deps._stampLocalCardTitles = mainFunction('_stampLocalCardTitles', {
    dbModule: deps.dbModule,
    resolveTitleView: deps.resolveTitleView,
    membershipForRow: deps.membershipForRow,
    console: deps.console,
  });
  return mainFunction('_buildStandupSnapshot', deps);
}

function localSession(overrides = {}) {
  return {
    id: 'local-1', type: 'claude', provider: 'claude-code', label: 'Local session',
    cwd: '/repo', project: '/repo', createdAt: '2026-04-30T10:00:00.000Z',
    lastActivity: '2026-04-30T11:00:00.000Z', ...overrides,
  };
}

function boxRow(overrides = {}) {
  return {
    id: 'box-sess-1', type: 'pty', status: 'running', label: 'Box session', title: 'Box session',
    cwd: '/box/repo', createdAt: '2026-04-30T10:00:00.000Z', ...overrides,
  };
}

/** Every object key in a nested structure, for the byte-identity absence scan. */
function collectKeys(value, out = new Set()) {
  if (Array.isArray(value)) { for (const item of value) collectKeys(item, out); return out; }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) { out.add(key); collectKeys(item, out); }
  }
  return out;
}

// -----------------------------------------------------------------------------

test('with ZERO machines the standup snapshot gains no machine key at all (byte-identical)', async () => {
  configureCatalog({ machines: [] });
  const build = loadStandup({ sessions: new Map([['local-1', localSession()]]) });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });

  for (const key of ['machine', 'machineName', 'machineHealth']) {
    assert.equal(collectKeys(snapshot).has(key), false, `${key} must not exist on a zero-machine hub`);
  }
  const json = JSON.stringify(snapshot);
  for (const token of MACHINE_KEYS) assert.equal(json.includes(token), false, `${token} must not appear`);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.sessions[0].id, 'local-1');
  assert.equal(snapshot.counts.total, 1);
});

// -----------------------------------------------------------------------------

test('one registered machine with 2 catalog rows appends 2 tagged cards; local cards carry ""', async () => {
  configureCatalog({ machines: [boxMachine()] });
  catalog.recordSessionList(BOX_ID, [boxRow({ id: 'box-sess-1' }), boxRow({ id: 'box-sess-2' })]);
  const build = loadStandup({ sessions: new Map([['local-1', localSession()]]) });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });

  const byId = new Map(snapshot.sessions.map((card) => [card.id, card]));
  assert.deepEqual([...byId.keys()].sort(), ['box-sess-1', 'box-sess-2', 'local-1']);
  assert.equal(snapshot.counts.total, 3);

  const local = byId.get('local-1');
  assert.equal(local.machine, '', 'a local card is tagged EMPTY, never omitted');
  assert.equal(local.machineName, '');
  assert.equal(local.machineHealth, '');

  for (const id of ['box-sess-1', 'box-sess-2']) {
    const card = byId.get(id);
    assert.equal(card.machine, BOX_ID);
    assert.equal(card.machineName, BOX_NAME);
    assert.equal(card.machineHealth, 'reachable');
  }
  // control: the scan in is sensitive — with a machine registered the keys DO appear
  const json = JSON.stringify(snapshot);
  for (const token of MACHINE_KEYS) {
    assert.ok(json.includes(token), `${token} must appear once a machine is registered`);
  }
});

// -----------------------------------------------------------------------------

test('a box row whose id equals a local session id adds no card (local always wins)', async () => {
  configureCatalog({ machines: [boxMachine()] });
  catalog.recordSessionList(BOX_ID, [boxRow({ id: 'local-1' }), boxRow({ id: 'box-sess-9' })]);
  const build = loadStandup({ sessions: new Map([['local-1', localSession()]]) });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });

  assert.deepEqual(snapshot.sessions.map((card) => card.id).sort(), ['box-sess-9', 'local-1']);
  const local = snapshot.sessions.find((card) => card.id === 'local-1');
  assert.equal(local.machine, '', 'the local session keeps its own empty tag, never the box tag');
});

// -----------------------------------------------------------------------------

test('a catalog change marks the standup snapshot dirty; the recent catalog advances only when the tag inputs change', (t) => {
  // recordSessionList -> _notifyChanged now arms a 250 ms coalescing timer, so the `onChange`
  // fan-out is DEFERRED. Drive that timer deterministically with node:test's mock timers — no real sleep
  // (tools/test-timing-lint.js TM-2). Every assertion is otherwise unchanged.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const dirty = [];
    let advanced = 0;
    const onRemoteMachineCatalogChanged = mainFunction('_onRemoteMachineCatalogChanged', {
      _markStandupMaterializedDirty: (reason) => { dirty.push(reason); },
      _advanceRecentCatalogGeneration: () => { advanced += 1; },
      remoteMachineCatalog: catalog,
      _lastRecentMachineTagSignature: null,
    });
    // Drive the catalog's REAL notify path (recordSessionList -> _notifyChanged -> [250 ms] -> onChange)
    // with the production wiring server.js installs, so the signal is proven, not just the function body.
    const machines = [boxMachine()];
    configureCatalog({
      machines,
      onChange: () => { onRemoteMachineCatalogChanged(); return () => {}; },
    });
    catalog.recordSessionList(BOX_ID, [boxRow()]);
    assert.deepEqual(dirty, [], 'the fan-out is deferred until the coalescing window elapses');
    t.mock.timers.tick(250);
    assert.deepEqual(dirty, ['remote-catalog']);
    assert.equal(advanced, 1, 'the first signal publishes the recent catalog with the current tag inputs');

    // A probe sweep's box list refresh with an unchanged registry: the standup (box rows) is dirty,
    // but the recent catalog (local DB rows, registry-only tags) is NOT rebuilt.
    catalog.recordSessionList(BOX_ID, [boxRow()]);
    t.mock.timers.tick(250);
    assert.deepEqual(dirty, ['remote-catalog', 'remote-catalog']);
    assert.equal(advanced, 1, 'an unchanged registry never rebuilds the recent catalog');

    // A registry change (the box renamed) changes the tag inputs: the recent catalog is rebuilt.
    machines[0] = boxMachine({ displayName: 'Box A Renamed' });
    catalog._resetForTests();
    configureCatalog({
      machines,
      onChange: () => { onRemoteMachineCatalogChanged(); return () => {}; },
    });
    catalog.recordSessionList(BOX_ID, [boxRow()]);
    t.mock.timers.tick(250);
    assert.equal(advanced, 2, 'a changed registry rebuilds the recent catalog once');

    // and the production composition root points onChange at this exact function
    const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    assert.match(source, /onChange: \(\) => \{ _onRemoteMachineCatalogChanged\(\); return \(\) => broadcastSessionList\(false, \{ reason: 'remote-catalog' \}\); \}/,
      'configureProduction must wire the catalog onChange to _onRemoteMachineCatalogChanged');
  } finally {
    t.mock.timers.reset();
  }
});

// --- (the shared tag inputs)

test('machineTagInputs lists enabled machines and folds this host + its lineage into localIds', () => {
  configureCatalog({
    machines: [
      boxMachine(),
      boxMachine({ instanceId: 'hub-old', displayName: 'Old Self' }),
      boxMachine({ instanceId: 'disabled-box', displayName: 'Disabled', enabled: false }),
    ],
    localId: 'hub-1',
    lineageIds: ['hub-old'],
  });
  const { machines, localIds } = catalog.machineTagInputs();
  assert.deepEqual(machines.map((m) => m.instanceId).sort(), [BOX_ID, 'hub-old'].sort(),
    'a disabled machine is never listed');
  assert.deepEqual([...localIds].sort(), ['hub-1', 'hub-old'].sort(),
    'this host plus its lineage-linked re-mint are local');
  assert.equal(catalog.isLocalOwnerId('hub-1'), true);
  assert.equal(catalog.isLocalOwnerId('hub-old'), true, 'a lineage-linked re-mint of this host is local');
  assert.equal(catalog.isLocalOwnerId(BOX_ID), false);
  assert.equal(catalog.isLocalOwnerId(''), false);
});

test('isLocalOwnerId fails OPEN — a throwing identity or lineage peer hides the chip', () => {
  catalog._resetForTests();
  catalog.configure({
    registry: { listMachines: () => ({ machines: [] }) },
    localInstanceId: () => { throw new Error('identity unavailable'); },
    ownerLineage: () => false,
    now: () => 1000,
  });
  assert.equal(catalog.isLocalOwnerId('box-1'), true, 'a faulty identity peer treats the id as local');

  catalog._resetForTests();
  catalog.configure({
    registry: { listMachines: () => ({ machines: [] }) },
    localInstanceId: () => 'hub-1',
    ownerLineage: () => { throw new Error('lineage unavailable'); },
    now: () => 1000,
  });
  assert.equal(catalog.isLocalOwnerId('box-1'), true, 'a faulty lineage peer treats the id as local');
});

// --- the enabled box LIST rides the snapshot

test('the snapshot carries the ENABLED boxes (id, name, health) so a session-less box still shows', async () => {
  // a registered box with nothing
  // running on it owns no card, so the phone's box picker must not drop it entirely — the vanishing
  // act. public/m/box-filter.js renders it from THIS list, so the list has to reach the snapshot.
  configureCatalog({ machines: [boxMachine(), boxMachine({ instanceId: 'box-away', displayName: 'Away Box', health: 'unreachable' })] });
  const build = loadStandup({ sessions: new Map([['local-1', localSession()]]) });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });

  assert.deepEqual(snapshot.machines, [
    { instanceId: BOX_ID, displayName: BOX_NAME, health: 'reachable' },
    { instanceId: 'box-away', displayName: 'Away Box', health: 'unreachable' },
  ], 'every enabled box, with the verdict its chip title reads');

  // A box with no registered verdict reads `unknown`, never a fabricated `reachable`.
  configureCatalog({ machines: [boxMachine({ instanceId: 'box-verdictless', displayName: '', health: undefined })] });
  const again = await loadStandup({ sessions: new Map([['local-1', localSession()]]) })({ includeTimeline: false, includeAttention: false });
  assert.deepEqual(again.machines, [{ instanceId: 'box-verdictless', displayName: '', health: 'unknown' }]);
});

test('a machine-less hub gains no `machines` key at all (byte-identical)', async () => {
  configureCatalog({ machines: [] });
  const build = loadStandup({ sessions: new Map([['local-1', localSession()]]) });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });
  assert.equal('machines' in snapshot, false, 'no box registered ⇒ no key, exactly as before');
  assert.equal(JSON.stringify(snapshot).includes('"machines"'), false);
});

test('a box that goes unreachable keeps its LAST-KNOWN rows (only the health tag moves)', async () => {
  // a poor connection must not turn into an
  // emptied phone. The catalog's delivered rows are the box's own last answer,
  // so they stay; the one thing that moves is the verdict the card (and the away chip) is tagged with.
  configureCatalog({ machines: [boxMachine()] });
  catalog.recordSessionList(BOX_ID, [boxRow({ id: 'box-sess-keep', label: 'Kept' })]);
  const build = loadStandup({ sessions: new Map([['local-1', localSession()]]) });
  const first = await build({ includeTimeline: false, includeAttention: false });
  const before = first.sessions.find((card) => card.id === 'box-sess-keep');
  assert.ok(before, 'the box answered once, so its row is listed');
  assert.equal(before.machineHealth, 'reachable');

  // The box stops answering. `reset: false` re-points only the registry — the delivered catalog stays,
  // exactly as it does across a probe tick in production.
  configureCatalog({ machines: [boxMachine({ health: 'unreachable' })], reset: false });
  const after = (await build({ includeTimeline: false, includeAttention: false })).sessions.find((card) => card.id === 'box-sess-keep');
  assert.ok(after, 'an unreachable box still shows the rows it last delivered — never an empty screen');
  assert.equal(after.machineHealth, 'unreachable', 'the health tag is the only thing that moved');
  assert.equal(after.machine, BOX_ID);
});

// --- the phone list sees a box's rows on its next ?since= fetch

test('a phone that fetched before a box’s rows arrived sees them on its next ?since= fetch', async () => {
  // a phone that
  // had already fetched the standup can still lack a box after the box's link reopened. The
  // mechanism is lib/standup-incremental.js — the revision is a hash of the sessions (a box's catalog
  // rows included, :51-82) — so a fetch carrying the revision it recorded BEFORE the rows arrived must
  // come back with them: directly, or on the fetch AFTER the scheduled materialized refresh.
  const { createStandupIncrementalCache } = require('../lib/standup-incremental');
  const cache = createStandupIncrementalCache({ maxEntries: 4 });
  configureCatalog({ machines: [boxMachine()] });
  const build = () => loadStandup({ sessions: new Map([['local-1', localSession()]]) })({ includeTimeline: false, includeAttention: false });

  // 1. The phone's first fetch: the box is registered, but its catalog rows have not arrived yet.
  const firstSnapshot = await build();
  const first = cache.buildResponse(firstSnapshot, '');
  assert.equal(first.incremental, false, 'a cold fetch is the full snapshot');
  assert.equal(first.sessions.some((card) => card.machine === BOX_ID), false, 'no box row is listed yet');
  const rev = first.revision;
  assert.ok(rev, 'the fetch records a revision the phone will send back');

  // 2. The box's catalog rows are recorded — the moment lib/remote-machine-catalog.js marks the standup
  //    materialized snapshot dirty and schedules its refresh (server/parts/19-mark-server.js).
  catalog.recordSessionList(BOX_ID, [boxRow({ id: 'box-sess-1', label: 'One' }), boxRow({ id: 'box-sess-2', label: 'Two' })]);

  // 3. The phone polls again with ?since=<rev>. The revision moved (the box's rows are in the hash), so
  //    the delta carries them.
  const freshSnapshot = await build();
  const second = cache.buildResponse(freshSnapshot, rev);
  assert.equal(second.incremental, true, 'the since= fetch is incremental');
  assert.notEqual(second.revision, rev, 'the box’s rows changed the revision');
  assert.deepEqual([...second.sessionOrder].sort(), ['box-sess-1', 'box-sess-2', 'local-1'],
    'the box’s sessions are in the reported order');
  assert.deepEqual(second.sessions.map((card) => card.id).sort(), ['box-sess-1', 'box-sess-2'],
    'the box’s sessions ride the delta');
  for (const card of second.sessions) {
    assert.equal(card.machine, BOX_ID, 'each box session keeps its machine tag');
    assert.equal(card.machineName, BOX_NAME);
  }

  // 4. The other honest shape: the phone's poll lands while the materialized snapshot it last saw is
  //    still the one in hand (the scheduled refresh has not finished). That poll answers "unchanged" —
  //    the phone keeps its own copy — and the fetch AFTER the refresh carries the box's sessions.
  const stale = cache.buildResponse(firstSnapshot, rev);
  assert.equal(stale.unchanged, true, 'the still-stale materialized snapshot reports no change');
  assert.equal(stale.sessions.length, 0, 'and carries no sessions to apply');
  const afterRefresh = cache.buildResponse(freshSnapshot, rev);
  assert.deepEqual(afterRefresh.sessions.map((card) => card.id).sort(), ['box-sess-1', 'box-sess-2'],
    'the fetch after the scheduled refresh carries the box’s sessions');
  assert.equal(afterRefresh.incremental, true);
});

// --- the remote session shape --------------------------------------------------------------------

test('remoteRowTerminalLive reads the box row OWN status; no local PTY helper is consulted', () => {
  assert.equal(remoteRowTerminalLive({ status: 'running' }), true);
  assert.equal(remoteRowTerminalLive({ status: 'active' }), true);
  assert.equal(remoteRowTerminalLive({ status: 'waiting_input' }), true);
  assert.equal(remoteRowTerminalLive({ status: 'parked' }), false);
  assert.equal(remoteRowTerminalLive({ lifecycleState: 'exited' }), false);
  assert.equal(remoteRowTerminalLive({}), false, 'a status-less, flag-less row is not live');
  assert.equal(remoteRowTerminalLive({ terminalLive: true }), true, 'flags are the fallback when no status');
});

test('remoteStandupSession is a session-shaped box row with the three machine fields and summary-less liveness', () => {
  const session = remoteStandupSession({
    id: 'box-sess-1', type: 'pty', status: 'running', label: 'Box', machine: BOX_ID, machineName: BOX_NAME,
    machineHealth: 'reachable',
  });
  assert.equal(session.id, 'box-sess-1');
  assert.equal(session.machine, BOX_ID);
  assert.equal(session.machineName, BOX_NAME);
  assert.equal(session.machineHealth, 'reachable');
  assert.equal(session.terminalLive, true);
  assert.equal(session.activeCtmSession, true);
  assert.equal(session.standupStatus, 'running');

  const parked = remoteStandupSession({ id: 'box-sess-2', status: 'parked' });
  assert.equal(parked.terminalLive, false);
  assert.equal(parked.standupStatus, 'parked');
  assert.equal(parked.machine, '', 'a missing machine fact is EMPTY, never undefined');
});

// --- (server half): the /m/ home card carries the desktop payload's titleView

/**
 * The phone home list is built ONLY from the standup snapshot (`/api/sessions/standup`), whose cards
 * come from `classifySessionStandup`. Before this fix a card carried the stored/default `title` but no
 * `titleView`, so the phone showed the stored name while the desktop showed the AI title. The card now
 * resolves `titleView` through the ONE resolver (`lib/session-title/policy.resolveTitleView`) with the
 * same membership input `_titleFieldsFor` uses. This test pins the parity: a standup card's
 * `titleView.text` equals the desktop payload's for the same session — including a lane-member row,
 * whose worker prefix (`<lane>: <base>`) is the behaviour.
 */
test('a standup card’s titleView equals the desktop payload’s, lane-member prefix included', () => {
  const { resolvePayloadTitleView } = require('../lib/session-title/policy');
  // The REAL server helper (`server/parts/44-session-payload.js`), read from the composed server entry.
  const titleFieldsFor = mainFunction('_titleFieldsFor', { resolvePayloadTitleView });

  const sessions = [
    {
      name: 'a plain session names itself from its stored title',
      session: { id: 'sess-plain', title: 'Deploy the cache fix', title_source: 'user' },
    },
    {
      name: 'a lane member carries its `<lane>: <base>` worker prefix',
      session: {
        id: 'sess-lane-w1', agentRole: 'worker', program: { lane: 'widget-fix' },
        title: 'Fix the widget regression', title_source: 'ai_title',
      },
    },
  ];

  for (const { name, session } of sessions) {
    const payload = titleFieldsFor(session, { title: session.title, titleSource: session.title_source });
    const card = classifySessionStandup(session, {}, 1000);
    assert.equal(card.titleView.text, payload.titleView.text, `${name}: card text == desktop titleView text`);
    assert.equal(card.titleView.base, payload.titleView.base, `${name}: base parity`);
    assert.equal(card.titleView.prefix, payload.titleView.prefix, `${name}: prefix parity`);
    assert.equal(card.titleView.source, payload.titleView.source, `${name}: source parity`);
  }

  const lane = sessions[1].session;
  const laneCard = classifySessionStandup(lane, {}, 1000);
  assert.equal(laneCard.titleView.text, 'widget-fix: Fix the widget regression', 'the phone shows the lane prefix');
  assert.equal(laneCard.titleView.base, 'Fix the widget regression', 'the stored base stays prefix-free');
  assert.equal(laneCard.titleView.prefix, 'widget-fix: ', 'the prefix is the lane slug');
  // The legacy `title` (the phone's old display name) is NOT the view — `titleView` is; a lane
  // member with no prompt falls back to its id here, which is exactly the stored-name-vs-AI-title gap
  // closes. The desktop payload's `title` is the un-prefixed base, and the card's `titleView.base`
  // matches it.
  assert.equal(laneCard.titleView.base, titleFieldsFor(lane, { title: lane.title, titleSource: lane.title_source }).title);
});

// --- The LIVE shape — a stored `titlePayload.titleView` resolved WITHOUT membership

/**
 * The live defect: on a real lane worker the session-list row carries the program
 * stamp and the title payload the DB read resolved carries a `titleView` with `prefix:''` and a `base`
 * that still holds the `<lane>: ` prefix (the writer stamped it at delegation). The old `_titleFieldsFor`
 * preferred that view verbatim, so its membership-aware branch was never reached. This test pins the fix
 * for the live shape: a member row WITH a stored view yields the structured `{text, base, prefix}`, a
 * non-member row is byte-identical to its stored view, and a user-renamed member keeps the user title.
 * (This is the payload shape a real lane worker produces.)
 */
test('a lane worker row WITH a stored titlePayload.titleView is re-resolved with its membership', () => {
  const { resolvePayloadTitleView } = require('../lib/session-title/policy');
  const titleFieldsFor = mainFunction('_titleFieldsFor', { resolvePayloadTitleView });
  const LANE = 'fx6-lane-proof';
  const STORED = `${LANE}: Fix the widget regression`;
  // The DB read resolved this WITHOUT membership (db/parts/28-get-session-4.js), so `prefix` is '' and
  // `base` still carries the lane prefix — the payload shape a real lane worker produces.
  const storedView = { text: STORED, base: STORED, prefix: '', source: 'program', rank: 40, fallback: '' };
  const member = { id: 'w-live', agentRole: 'worker', program: { role: 'tl', lane: LANE } };

  const payload = titleFieldsFor(member, { title: STORED, titleSource: 'program', titleView: storedView });
  assert.deepEqual(
    { text: payload.titleView.text, base: payload.titleView.base, prefix: payload.titleView.prefix },
    { text: STORED, base: 'Fix the widget regression', prefix: `${LANE}: ` },
    'the desktop payload gives the structured view',
  );
  assert.equal(payload.titleView.source, 'program', 'provenance is unchanged');
  assert.equal(payload.titleView.rank, 40, 'rank is unchanged');
  assert.notStrictEqual(payload.titleView, storedView, 'the stored membership-less view is not returned as-is');

  // The standup card is built from the payload row (which carries `program`), so it agrees exactly.
  const card = classifySessionStandup({ ...member, ...payload }, {}, 1000);
  assert.equal(card.titleView.text, payload.titleView.text, 'card text == desktop titleView text');
  assert.equal(card.titleView.base, payload.titleView.base, 'card base == desktop base');
  assert.equal(card.titleView.prefix, payload.titleView.prefix, 'card prefix == desktop prefix');

  // A non-member row (no program stamp) is byte-identical to the view the payload carried.
  const plainView = { text: 'Deploy the cache fix', base: 'Deploy the cache fix', prefix: '', source: 'user', rank: 50, fallback: '' };
  const plain = titleFieldsFor({ id: 's-plain' }, { title: 'Deploy the cache fix', titleSource: 'user', titleView: plainView });
  assert.strictEqual(plain.titleView, plainView, 'a non-member keeps the payload view object, unchanged');

  // A user-renamed member keeps the USER title (rank 50 wins); the lane prefix still shows.
  const renamed = titleFieldsFor(
    { id: 'w-renamed', agentRole: 'worker', program: { lane: LANE } },
    { title: 'My own name', titleSource: 'user', titleView: { text: 'My own name', base: 'My own name', prefix: '', source: 'user', rank: 50, fallback: '' } },
  );
  assert.equal(renamed.titleView.source, 'user', 'the user source wins the rank');
  assert.equal(renamed.titleView.base, 'My own name', 'the user title is kept, never dropped');
  assert.equal(renamed.titleView.prefix, `${LANE}: `, 'a member still shows its lane prefix');
  assert.equal(renamed.titleView.text, `${LANE}: My own name`, 'prefix applies over the user title once');
});

test('a BOX lane-worker card is re-resolved from the stamp it arrived with (the live phone surface)', () => {
  // A box row arrives on the hub WITH its own `program` stamp but with the membership-less
  // `titleView` its OWN payload computed — the phone card is the one live surface where the fix takes
  // effect today, because the row carries the membership at classify time.
  const LANE = 'fx6-lane-proof';
  const STORED = `${LANE}: Fix the widget regression`;
  const session = remoteStandupSession({
    id: 'box-worker-a', machine: BOX_ID, machineName: BOX_NAME, status: 'running',
    agentRole: 'worker', program: { role: 'tl', lane: LANE },
    title: STORED, titleSource: 'program',
    titleView: { text: STORED, base: STORED, prefix: '', source: 'program', rank: 40, fallback: '' },
  });
  const card = classifySessionStandup(session, {}, 1000);
  assert.equal(card.titleView.text, STORED, 'text keeps the rendered lane-prefixed name');
  assert.equal(card.titleView.base, 'Fix the widget regression', 'base is the unprefixed stored title');
  assert.equal(card.titleView.prefix, `${LANE}: `, 'prefix is the lane slug');

  const snapshot = buildSessionStandupSnapshot({ sessions: [session], summaries: [], statuses: [], now: 1000 });
  assert.equal(snapshot.sessions[0].titleView.base, 'Fix the widget regression', 'the built snapshot agrees');
  assert.equal(snapshot.sessions[0].titleView.prefix, `${LANE}: `, 'the built snapshot agrees');
});

// --- a deferred placeholder's card carries the STORED title, not its runtime label

/**
 * The defect: a deferred-restore placeholder (`_createDeferredRestoreSession`,
 * server/parts/53-restore-task.js:176) is registered with only its runtime label, and the snapshot's
 * lightweight payload skips the cold title read, so `/m/` showed `Claude Code: /tmp/proj-a` while the
 * desktop sidebar showed the stored `ai_title`. `_buildStandupSnapshot` now resolves those LOCAL cards
 * from the durable row (ONE batched `getSessionTitlesByIds` read) through the ONE resolver.
 *
 * Every case drives the REAL `_buildStandupSnapshot` (composed server.js) with the row title the DB
 * returns, so the card's `titleView.text` is pinned to what the desktop payload carries.
 */
function titleFieldsFromServer() {
  const { resolvePayloadTitleView } = require('../lib/session-title/policy');
  return mainFunction('_titleFieldsFor', { resolvePayloadTitleView });
}

/**
 * The lightweight payload a LOCAL session really carries: `_sessionPayload(session, {lightweight:true})`
 * skips the cold title read, so its `titleView` is exactly `_activeSessionTitleFallback` — the
 * runtime-label view (server/parts/42-active-session.js). The shared stub in `loadStandup` spreads
 * the raw session and so carries NO view; this helper restores the production shape for these tests.
 */
function localLightweightPayload(session) {
  const runtime = String(session.title || session.label || '').trim();
  return { ...session, titleView: resolveTitleView({ title: runtime, title_source: runtime ? 'default' : '' }) };
}

test('a deferred placeholder card titleView.text is the stored ai_title, not the runtime label', async () => {
  configureCatalog({ machines: [] });
  const ID = 'deferred-1';
  const RUNTIME_LABEL = 'Claude Code: /tmp/proj-a';
  const STORED = 'wpx7 spinlock explanation';
  const builds = [];
  const titles = new Map([[ID, { title: STORED, userRenamed: false, titleSource: 'ai_title' }]]);
  const build = loadStandup({
    sessions: new Map([[ID, localSession({ id: ID, label: RUNTIME_LABEL })]]),
    _sessionPayload: localLightweightPayload,
    dbModule: {
      listStartupTasks: () => [],
      getSessionTitlesByIds: (ids) => { builds.push(ids.slice()); return titles; },
    },
  });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });
  const card = snapshot.sessions.find((c) => c.id === ID);

  // The desktop payload for the same durable row (the ONE read the sidebar uses).
  const desktop = titleFieldsFromServer()({ id: ID, label: RUNTIME_LABEL }, { title: STORED, titleSource: 'ai_title' });
  assert.equal(card.titleView.text, STORED, 'the phone card shows the stored AI title');
  assert.equal(card.titleView.text, desktop.titleView.text, 'card text == desktop payload text');
  assert.equal(card.titleView.base, STORED, 'base is the stored title');
  assert.equal(card.titleView.source, 'ai_title', 'provenance is the stored source');
  assert.equal(card.titleView.rank, 20, 'rank is the stored source rank');
  assert.equal(card.title, STORED, 'the legacy card title rode the same value');
  assert.notEqual(card.title, RUNTIME_LABEL, 'the runtime label is gone from the card');
  assert.equal(builds.length, 1, 'exactly ONE batched read, never one per session');
  assert.deepEqual(builds[0], [ID], 'the read is issued for the local session ids');
});

test('unlisted shapes — user rename, lane membership, no stored title, and a box row is untouched', async () => {
  configureCatalog({ machines: [boxMachine()] });
  const RUNTIME = 'Claude Code: /tmp/proj-x';
  const titles = new Map([
    ['u-renamed', { title: 'My own name', userRenamed: true, titleSource: 'user' }],
    ['w-lane', { title: 'widget-fix: Fix the widget', userRenamed: false, titleSource: 'program' }],
    ['no-title', { title: '', userRenamed: false, titleSource: '' }],
  ]);
  const sessions = new Map([
    ['u-renamed', localSession({ id: 'u-renamed', label: RUNTIME })],
    ['w-lane', localSession({ id: 'w-lane', label: RUNTIME, agentRole: 'worker', program: { role: 'tl', lane: 'widget-fix' } })],
    ['no-title', localSession({ id: 'no-title', label: RUNTIME })],
    ['missing', localSession({ id: 'missing', label: RUNTIME })],
  ]);
  catalog.recordSessionList(BOX_ID, [boxRow({ id: 'box-sess-keep', label: 'Box session', title: 'Box session' })]);
  const build = loadStandup({
    sessions,
    _sessionPayload: localLightweightPayload,
    dbModule: { listStartupTasks: () => [], getSessionTitlesByIds: () => titles },
  });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });
  const byId = new Map(snapshot.sessions.map((c) => [c.id, c]));

  assert.equal(byId.get('u-renamed').titleView.source, 'user', 'a user rename wins the rank');
  assert.equal(byId.get('u-renamed').titleView.text, 'My own name', 'the user title is shown');
  assert.equal(byId.get('w-lane').titleView.text, 'widget-fix: Fix the widget', 'a lane member keeps its text');
  assert.equal(byId.get('w-lane').titleView.base, 'Fix the widget', 'and its unprefixed base');
  assert.equal(byId.get('w-lane').titleView.prefix, 'widget-fix: ', 'and its lane prefix');
  assert.equal(byId.get('no-title').titleView.text, RUNTIME, 'a titleless row keeps the runtime label');
  assert.equal(byId.get('no-title').titleView.source, 'default', 'and its default provenance');
  assert.equal(byId.get('missing').titleView.text, RUNTIME, 'an id the read does not return keeps the label');
  // A box row arrives AFTER the local stamping and keeps the title its OWN machine resolved.
  assert.equal(byId.get('box-sess-keep').machine, BOX_ID);
  assert.equal(byId.get('box-sess-keep').title, 'Box session', 'the hub never re-titles a box row from the local DB');
});

test('failure path: a throwing or absent batched read leaves every card on its runtime label', async () => {
  configureCatalog({ machines: [] });
  const RUNTIME = 'Claude Code: /tmp/proj-y';
  const sessions = () => new Map([['s1', localSession({ id: 's1', label: RUNTIME })]]);

  // (a) the reader throws — the try/catch keeps the rebuild alive and the label stands.
  const throwing = await loadStandup({
    sessions: sessions(),
    _sessionPayload: localLightweightPayload,
    dbModule: { listStartupTasks: () => [], getSessionTitlesByIds: () => { throw new Error('db down'); } },
  })({ includeTimeline: false, includeAttention: false });
  assert.equal(throwing.sessions[0].titleView.text, RUNTIME, 'a throwing read degrades to the label');

  // (b) no reader at all — the typeof guard skips the block entirely.
  const absent = await loadStandup({
    sessions: sessions(),
    _sessionPayload: localLightweightPayload,
    dbModule: { listStartupTasks: () => [] },
  })({ includeTimeline: false, includeAttention: false });
  assert.equal(absent.sessions[0].titleView.text, RUNTIME, 'an absent reader degrades to the label');
});

// --- (boot window): a startup-task SEED placeholder carries the stored title

/**
 * The second local shape (observed live at the dev instance's boot window): with the map still empty,
 * its seed builds a placeholder from the startup-task row. `startupTaskPlaceholderSession` sets
 * `label` (the durable title) but no `titleSource`, so the card's view resolved rank 0 → EMPTY text and
 * the phone row fell through to the raw session id. The stamp covers this shape too.
 */
test('a startup-task seed placeholder card carries the stored title (boot window)', async () => {
  configureCatalog({ machines: [] });
  const ID = 'seed-1';
  const LABEL = 'Claude Code: /tmp/proj-c';
  const STORED = 'wpx7 seed placeholder title';
  const titles = new Map([[ID, { title: STORED, userRenamed: false, titleSource: 'ai_title' }]]);
  const build = loadStandup({
    sessions: new Map(),
    isStandupStartupTaskSeedEnabled: () => true,
    _sessionPayload: localLightweightPayload,
    dbModule: {
      listStartupTasks: () => [{ session_id: ID, label: LABEL, cwd: '/tmp/proj-c', type: 'pty' }],
      getSessionTitlesByIds: () => titles,
    },
  });
  const snapshot = await build({ includeTimeline: false, includeAttention: false });
  const card = snapshot.sessions.find((c) => c.id === ID);
  assert.ok(card, 'the seed produced a card for the startup task');
  assert.equal(card.title, STORED, 'the card title is the durable title');
  assert.equal(card.titleView.text, STORED, 'the seed placeholder view is the durable title, never blank');
  assert.equal(card.titleView.source, 'ai_title', 'with the stored provenance');
  assert.equal(card.titleView.rank, 20, 'and the stored rank');
});

// --- the incremental standup response keeps `self`
// The route re-adds
// `machines` on the "unchanged"/delta shapes but used to DROP `self`, so a phone whose first read
// after a reload/restore carries its cached revision never learns the serving machine's name — the
// self chip read "This computer" beside a named peer on exactly the return path is about.

test('an incremental `?since=` response carries `self` exactly like the full response', () => {
  const { createStandupIncrementalCache } = require('../lib/standup-incremental');
  const cache = createStandupIncrementalCache({ maxEntries: 4 });
  // The composed logical source hoists `S.*` / `psmartRouting.*` to bare identifiers, so the
  // deps are the bare names the sliced body actually reads.
  const respond = mainFunction('_standupResponseFromSnapshot', {
    _standupIncrementalCache: cache,
    _standupMaterialized: { lastError: null },
    _standupMaterializedAgeMs: () => 0,
  });
  const self = { instanceId: 'linux-box-07', displayName: 'linux-box-07', os: 'linux' };
  const machines = [{ instanceId: 'linux-box-08', displayName: 'linux-box-08', health: 'reachable' }];
  const snapshot = (sessions) => ({ generatedAt: '2026-01-01T00:00:00.000Z', counts: { total: sessions.length }, bucketCounts: {}, lanes: [], machines, self, sessions });
  const rows = () => [{ id: 's-1', title: 'One', lastActivity: '2026-01-01T00:00:00.000Z' }];

  const full = respond(snapshot(rows()), '');
  assert.equal(full.incremental, false, 'a cold read is the full snapshot');
  assert.deepEqual(full.self, self, 'the full snapshot carries self');
  assert.deepEqual(full.machines, machines, 'and the enabled boxes');

  const unchanged = respond(snapshot(rows()), full.revision);
  assert.equal(unchanged.unchanged, true, 'the cached revision answers "unchanged"');
  assert.deepEqual(unchanged.machines, machines, 'the box list survives the unchanged shape');
  assert.deepEqual(unchanged.self, self, 'and `self` survives it too — never null on an incremental');

  const changed = respond(snapshot([{ id: 's-1', title: 'Renamed', lastActivity: '2026-01-01T00:05:00.000Z' }]), full.revision);
  assert.equal(changed.incremental, true, 'a moved revision answers a delta');
  assert.equal(changed.unchanged, false);
  assert.deepEqual(changed.self, self, 'the delta shape carries the same self');

  // The machine-less install keeps its exact bytes: no self key at all.
  const bare = respond({ generatedAt: '2026-01-01T00:00:00.000Z', counts: {}, bucketCounts: {}, lanes: [], sessions: [] }, '');
  assert.equal(Object.hasOwn(bare, 'self'), false, 'a machine-less snapshot gains no `self` key');
});
