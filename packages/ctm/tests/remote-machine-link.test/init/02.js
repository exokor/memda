// @test-inputs: ../../../lib/ws/lifecycle.js ../../../lib/ws/input.js ../../../lib/ws/terminal-attach.js ../../../lib/ws/memda-control.js ../../../lib/root-prompt-flow.js ../../../lib/submission-ack.js ../../../server.js ../../../lib/ws/misc.js
'use strict';
const S = require('../state');
const validV2 = require('../parts/01-valid-v2');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const BOX6 = 'box-instance-wren';
const HUB = 'hub-instance-home';
const HUB_PRIOR = 'hub-instance-home-prior';
const BOX_OTHER = 'box-instance-elsewhere';
const BOX_GEN = 6123;

// The catalog's `onChange` fan-out
// is COALESCED into ONE 250 ms timer (`_notifyChanged`), so it is never synchronous. The two catalog tests
// below that count `onChange` therefore drive that timer with node:test's mock timers (`t.mock.timers`)
// — never a real sleep (tools/test-timing-lint.js TM-2). The window is read from the module's own export
// so a change to it fails HERE by name rather than silently outrunning a hard-coded tick.
const CATALOG_CHANGE_COALESCE_MS =
  require('../../../lib/remote-machine-catalog/parts/02-last-good').CATALOG_CHANGE_COALESCE_MS;



// The box's own reply frames, by REQUEST type: the pin the reply-routing fix is about. `source` is the file
// that emits the literal — the test reads it, so a renamed reply type fails HERE by name instead of
// silently fanning out to every co-viewer at runtime.
S.BOX_REPLY_PINS = Object.freeze([
  { request: 'park', reply: 'session-lifecycle-result', source: 'lib/ws/lifecycle.js' },
  { request: 'wake', reply: 'session-lifecycle-result', source: 'lib/ws/lifecycle.js' },
  { request: 'interrupt-session', reply: 'session-interrupt-result', source: 'lib/ws/input.js' },
  { request: 'resume-prompt-select', reply: 'resume-prompt-result', source: 'lib/ws/input.js' },
  { request: 'submit-prompt', reply: 'submit-prompt-status', source: 'lib/root-prompt-flow.js' },
  { request: 'approval-resolve', reply: 'approval-resolution-result', source: 'lib/ws/terminal-attach.js' },
  { request: 'model-change', reply: 'model-change-result', source: 'lib/ws/memda-control.js' },
  // The box answers a relayed surface save with the SAME wire type.
  { request: 'session-surface-preference', reply: 'session-surface-preference', source: 'lib/ws/misc.js' },
]);
// A source read built from a path goes through the logical-source
// reader; an unsplit file (or a read outside the repo) still reads as the plain file.
const readRepoSource = (absPath) => require('../../helpers/source-slice').readLogicalSource(
  path.relative(path.resolve(S.__dirname, '..', '..', '..'), absPath).split(path.sep).join('/'));
S.BOX_REPLY_SOURCES = Object.freeze([
  'lib/ws/lifecycle.js', 'lib/ws/input.js', 'lib/ws/terminal-attach.js', 'lib/ws/memda-control.js',
  'lib/root-prompt-flow.js', 'lib/submission-ack.js', 'server.js', 'lib/ws/misc.js',
]);

S.test('REPLY_TYPES pins the reply types the BOX really sends (the phantom parked/killed/wake-result are gone)', () => {
  // The known bug this pins: `parked`, `killed` and `wake-result` are frame types no CTM
  // handler emits, so a box's park/wake reply was fanned out to every co-viewer.
  for (const phantom of ['parked', 'killed', 'wake-result']) {
    assert.equal(S.link.REPLY_TYPES.has(phantom), false, `${phantom} is not a frame the box sends`);
    assert.equal(Object.values(S.link.REPLY_FOR_REQUEST).includes(phantom), false, `${phantom} is not any request's reply`);
  }
  // A successful kill is answered by the box's BROADCAST exit frame: exit must stay fan-out. A REFUSED
  // kill is answered by an `error` frame routed back to the socket that asked
  // (program_lanes_running / session_not_found reach the hub browser that pressed ×).
  assert.equal(S.link.REMEMBER_TYPES.has('kill'), true, 'kill is remembered so its refusal can be routed back');
  assert.equal(S.link.REPLY_FOR_REQUEST.kill, 'error', 'a refused kill is answered by an error frame');
  assert.equal(S.link.REPLY_TYPES.has('error'), true, 'error is routed to the originating socket');
  assert.equal(S.link.REPLY_TYPES.has('exit'), false, 'exit is a broadcast, never routed to one socket');

  for (const pin of S.BOX_REPLY_PINS) {
    assert.equal(S.link.REPLY_FOR_REQUEST[pin.request], pin.reply,
      `${pin.request} is answered by ${pin.reply}`);
    assert.equal(S.link.REPLY_TYPES.has(pin.reply), true, `${pin.reply} is routed to the originating socket`);
    // The reply-map row above is only
    // reachable if the REQUEST also crosses the hop. A reply pinned while its request is missing from
    // RELAY_TYPES is dead code — the hub browser's frame never leaves the hub and a LOCAL lookup
    // rejects it (`resume-prompt-rejected {reason:'session_not_found',channel:'choice'}`). Likewise,
    // a request missing from REMEMBER_TYPES is forwarded but its reply can never be matched back to
    // the socket that asked, so it fans out to every co-viewer (or is dropped).
    // `kill` is asserted above: its success is the box's `exit` broadcast; only its refusal is a reply.
    assert.equal(S.link.RELAY_TYPES.has(pin.request), true,
      `${pin.request} is answered by the box, so it must be a relay type — otherwise its reply is unreachable`);
    assert.equal(S.link.REMEMBER_TYPES.has(pin.request), true,
      `${pin.request} must be remembered, or its numbered reply cannot be routed to the originating socket`);
    const source = readRepoSource(path.join(S.REPO_ROOT, pin.source));
    assert.ok(source.includes(`'${pin.reply}'`),
      `${pin.reply} must exist as a literal in ${pin.source} — a renamed reply type fails this test`);
  }
  // Every routed type must be a literal SOMEWHERE in the box's handlers: no invented names.
  const allSources = S.BOX_REPLY_SOURCES.map((file) => readRepoSource(path.join(S.REPO_ROOT, file))).join('\n');
  for (const type of S.link.REPLY_TYPES) {
    assert.ok(allSources.includes(`'${type}'`), `${type} is not emitted by any box handler (phantom reply type)`);
  }
});

S.test('the catalog fetches the box list over ONE link user and releases it (the 60 s idle close still applies)', async () => {
  const h = validV2.makeCatalogHarness();
  const pending = S.catalog.fetchCatalog(BOX6, h.deps);
  const socket = S.FakeBoxSocket.last();
  assert.ok(socket, 'the catalog dials the machine link');
  assert.deepEqual(socket.sent, [], 'nothing is sent before the box says hello (the protocol gate)');
  socket.hello();
  assert.deepEqual(socket.sentTypes(), ['client-info', 'list'],
    'the catalog asks for the list right after client-info — exactly ONCE (the connect-time refresh hook does not double-ask)');
  assert.equal(S.link.linkFor(BOX6).catalogUsers, 1, 'the in-flight request counts as one link user');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [S.catalog.DEFAULT_CATALOG_TIMEOUT_MS],
    'the only pending timeout in flight is the request\'s own deadline: the 60 s idle close is NOT armed');

  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1', label: 'Box one' }] });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.rowCount, 1);
  assert.equal(S.link.linkFor(BOX6).catalogUsers, 0, 'released as soon as the reply landed');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000],
    'the link is NOT kept open by the catalog: the existing 60 s idle close is armed');
  S.catalog._resetForTests();
  S.link._resetForTests();
});

S.test('an unreachable box contributes NO fetch and leaves the previous catalog in place', async () => {
  const h = validV2.makeCatalogHarness({ machines: [validV2.boxMachine({ health: 'unreachable' })] });
  const result = await S.catalog.refreshAll(h.deps);
  assert.equal(result.ok, true);
  assert.equal(result.refreshed, 0, 'a machine the sweep judged unreachable is not dialed');
  assert.equal(S.FakeBoxSocket.instances.length, 0, 'zero probe traffic for an unreachable machine');
  S.catalog._resetForTests();
  S.link._resetForTests();
});

S.test('local always wins, remote rows dedupe, and local rows carry the three routing fields EMPTY', () => {
  const h = validV2.makeCatalogHarness();
  S.catalog.recordSessionList(BOX6, [
    { id: 'box-1', label: 'Box one' },
    { id: 'local-1', label: 'A box session that reuses a LOCAL id' },
    { id: 'box-2', label: 'Box two' },
    { id: 'box-2', label: 'Box two (duplicate row)' },
  ]);
  const localRows = [{ id: 'local-1', label: 'Local one' }];
  const merged = S.catalog.mergeSessionRows(localRows, h.deps);

  assert.equal(merged.length, 3, 'box-2 listed twice yields ONE row; local-1 is never shadowed by the box copy');
  assert.deepEqual(merged[0], { id: 'local-1', label: 'Local one', machine: '', machineName: '', machineHealth: '', machineSelf: false },
    'a local row gains the routing fields EMPTY when no self name is wired (the client never has to guess)');
  const box1 = merged.find((row) => row.id === 'box-1');
  assert.equal(box1.machine, BOX6);
  assert.equal(box1.machineName, 'Box Alpha', 'the registry DISPLAY NAME, never a hostname');
  assert.equal(box1.machineHealth, 'reachable');
  assert.equal(localRows[0].machine, undefined, 'the memoized local payload object is never mutated');
  S.catalog._resetForTests();
});

S.test('ZERO registered machines ⇒ the list payload is byte-identical to today', () => {
  S.catalog._resetForTests();
  S.catalog.configure({
    registry: { listMachines: () => ({ machines: [] }) },
    db: { listStartupTasks: () => { throw new Error('zero machines must not read the mirror table'); } },
    now: () => 1000,
  });
  const rows = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
  const merged = S.catalog.mergeSessionRows(rows, { now: () => 1000 });
  assert.equal(merged, rows, 'the SAME array reference is returned');
  assert.equal(JSON.stringify({ type: 'sessions', restoring: false, sessions: merged }),
    JSON.stringify({ type: 'sessions', restoring: false, sessions: rows }));
  assert.equal(S.catalog.getMirrorSessionMachine('anything', { now: () => 1000 }), null, 'and nothing claims relaying');
  S.catalog._resetForTests();
});

S.test('a box-side list change re-broadcasts the hub list, and its merge signature is what defeats the no-op elision', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const h = validV2.makeCatalogHarness();
    let notified = 0;
    S.catalog.configure({
      link: S.link,
      registry: { listMachines: () => ({ machines: h.machines, hubNetworkSuspect: false }) },
      db: { listStartupTasks: () => [] },
      onChange: () => { notified += 1; },
      now: () => 1000,
    });
    S.catalog.recordSessionList(BOX6, [{ id: 'box-1', status: 'running' }]);
    assert.equal(notified, 0, 'recording only ARMS the coalescing fan-out — the re-broadcast waits out its window');
    t.mock.timers.tick(CATALOG_CHANGE_COALESCE_MS);
    assert.equal(notified, 1, 'recording a box list asks the hub to re-broadcast (no waiting for a LOCAL change)');
    S.catalog.mergeSessionRows([{ id: 'local-1' }]);
    const first = S.catalog.lastMergeSignature();
    assert.notEqual(first, '', 'a merge with registered machines has a remote signature');
    S.catalog.mergeSessionRows([{ id: 'local-1' }]);
    assert.equal(S.catalog.lastMergeSignature(), first, 'an unchanged remote half keeps its signature, so the broadcast is elided');
    S.catalog.recordSessionList(BOX6, [{ id: 'box-1', status: 'idle' }]);
    t.mock.timers.tick(CATALOG_CHANGE_COALESCE_MS);
    S.catalog.mergeSessionRows([{ id: 'local-1' }]);
    assert.notEqual(S.catalog.lastMergeSignature(), first, 'a box-side status change changes the signature, so it is SENT');
    S.catalog._resetForTests();
  } finally {
    t.mock.timers.reset();
  }
});

S.test('a probe sweep with every machine down still re-broadcasts; zero machines stays silent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let notified = 0;
    S.catalog._resetForTests();
    S.catalog.configure({
      registry: { listMachines: () => ({ machines: [validV2.boxMachine({ health: 'unreachable' })] }) },
      db: { listStartupTasks: () => [] }, onChange: () => { notified += 1; }, now: () => 1000,
    });
    await S.catalog.refreshAll();
    t.mock.timers.tick(CATALOG_CHANGE_COALESCE_MS);
    assert.equal(notified, 1, 'a dropped box degrades the sidebar now, not at the next unrelated change');
    S.catalog._resetForTests();
    S.catalog.configure({ registry: { listMachines: () => ({ machines: [] }) }, onChange: () => { notified += 1; }, now: () => 1000 });
    await S.catalog.refreshAll();
    t.mock.timers.tick(CATALOG_CHANGE_COALESCE_MS);
    assert.equal(notified, 1, 'the single-machine install never pays a broadcast per probe tick');
    S.catalog.mergeSessionRows([{ id: 'a' }]);
    assert.equal(S.catalog.lastMergeSignature(), '', 'and its elision key is unchanged from before the hub');
    S.catalog._resetForTests();
  } finally {
    t.mock.timers.reset();
  }
});

S.test('an unreachable machine degrades to the sync-mirror rows (parked look + machine tag + unreachable)', () => {
  const h = validV2.makeCatalogHarness({
    machines: [validV2.boxMachine({ health: 'unreachable' })],
    syncMirrors: [{
      ctm_session_id: 'box-9', park_reason: 'remote-mirror', current_owner_instance_id: BOX6,
      label: 'Box nine', cwd: '/box/repo', status: 'parked', parked_at: '2026-10-22T00:00:00Z',
    }],
  });
  const merged = S.catalog.mergeSessionRows([{ id: 'local-1' }], h.deps);
  const row = merged.find((r) => r.id === 'box-9');
  assert.ok(row, 'the at-rest mirror row is listed while the box is down');
  assert.equal(row.status, 'parked', 'the degraded look is the parked one');
  assert.equal(row.machine, BOX6);
  assert.equal(row.machineName, 'Box Alpha');
  assert.equal(row.machineHealth, 'unreachable', 'the client can say WHY it looks like that');
  S.catalog._resetForTests();
});

// The hub row a box session gets while its machine is down must carry a NAME. `_mirrorSessionRow`
// read `row.title`, but a mirrored row IS a startup_tasks row and that table has no `title` column
// (db.js ~6749-6756) — the read was dead, so every parked hub row shipped title:'' and any client
// that prefers `title` over `label` rendered nothing for a box session whose machine was away.
S.test('an unreachable box\'s parked row is titled from the row\'s own name, not a dead column', () => {
  const h = validV2.makeCatalogHarness({
    machines: [validV2.boxMachine({ health: 'unreachable' })],
    syncMirrors: [{
      ctm_session_id: 'box-5b', park_reason: 'remote-mirror', current_owner_instance_id: BOX6,
      label: 'Box five-b', cwd: '/box/repo', status: 'parked',
    }],
  });
  const row = S.catalog.mergeSessionRows([{ id: 'local-1' }], h.deps).find((r) => r.id === 'box-5b');
  assert.ok(row, 'the parked row is listed');
  assert.equal(row.label, 'Box five-b');
  assert.equal(row.title, 'Box five-b', 'title is the same name the row already carries');
  S.catalog._resetForTests();
});

S.test('with NO sync mirror, a box going down keeps its sessions listed from the last live catalog (parked look)', () => {
  // Found in a live check: a hub with no sync peer has no mirror rows, and the box session vanished from
  // the sidebar the moment the probe marked the box down.
  const machine = validV2.boxMachine();
  const h = validV2.makeCatalogHarness({ machines: [machine] });
  S.catalog.recordSessionList(BOX6, [{ id: 'box-1', label: 'Live', status: 'running' }]);
  assert.equal(S.catalog.mergeSessionRows([], h.deps)[0].status, 'running', 'reachable: the live row');

  machine.health = 'unreachable'; // the probe sweep marks the box down; the catalog keeps its last good list
  const merged = S.catalog.mergeSessionRows([{ id: 'local-1' }], h.deps);
  const row = merged.find((r) => r.id === 'box-1');
  assert.ok(row, 'the last known box session is still listed');
  assert.equal(row.label, 'Live');
  assert.equal(row.status, 'parked', 'in the degraded (parked) look, never as running');
  assert.equal(row.parkReason, 'remote-mirror', 'the same reason as a sync-mirror row (the client says the machine is unreachable)');
  assert.equal(row.machine, BOX6);
  assert.equal(row.machineHealth, 'unreachable');
  assert.equal(merged.filter((r) => r.id === 'box-1').length, 1, 'never two rows for one session');
  S.catalog._resetForTests();
});

S.test('a registry write invalidates the catalog snapshot at once — a just-registered machine is never hidden by the TTL', () => {
  // Root cause of a live relay miss: the hub's boot sweep read the registry with ZERO machines a
  // moment before the box was registered, and that snapshot (2 s TTL) answered the next attach's
  // mirror lookup -> no machine -> the hub's local handler said "Session not found".
  S.catalog._resetForTests();
  let revision = 0;
  let machines = [];
  S.catalog.configure({
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }), registryRevision: () => revision },
    localMirror: (id) => (id === 'box-new' ? { machineInstanceId: BOX6, machineName: 'Box Alpha', at: 1 } : null),
    now: () => 1000, // a frozen clock: the TTL alone would serve the empty snapshot forever
  });
  assert.deepEqual(S.catalog.machineRows(), [], 'the boot sweep sees no machine yet');
  machines = [validV2.boxMachine()];
  assert.deepEqual(S.catalog.machineRows(), [], 'same revision: the snapshot stands (the TTL contract)');
  revision += 1; // registerMachine's write
  assert.equal(S.catalog.machineRows().length, 1, 'a new revision re-reads at once');
  assert.equal(S.catalog.getMirrorSessionMachine('box-new').machineInstanceId, BOX6, 'and the relay lookup finds the box');
  S.catalog._resetForTests();
});

S.test('a REACHABLE machine shows LIVE state, not its at-rest mirror row (live is the truth)', () => {
  const h = validV2.makeCatalogHarness({
    syncMirrors: [{ ctm_session_id: 'box-1', park_reason: 'remote-mirror', current_owner_instance_id: BOX6, status: 'parked' }],
  });
  S.catalog.recordSessionList(BOX6, [{ id: 'box-1', label: 'Live', status: 'running' }]);
  const merged = S.catalog.mergeSessionRows([], h.deps);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, 'running');
  assert.equal(merged[0].machineHealth, 'reachable');
  S.catalog._resetForTests();
});

S.test('the mirror lookup is rebuilt from the LIVE CATALOG and from the SYNC MIRROR rows after a hub restart', () => {
  const first = validV2.makeCatalogHarness();
  S.catalog.recordSessionList(BOX6, [{ id: 'box-1' }]);
  const fromCatalog = S.catalog.getMirrorSessionMachine('box-1', first.deps);
  assert.equal(fromCatalog.machineInstanceId, BOX6);
  assert.equal(fromCatalog.source, 'catalog');
  assert.equal(S.catalog.getMirrorSessionMachine('box-unrelated', first.deps), null);

  // A RESTARTED hub: no in-memory map, no catalog yet — only the sync layer's at-rest mirror rows,
  // which is enough to restore relaying with no user action.
  const second = validV2.makeCatalogHarness({
    syncMirrors: [{ ctm_session_id: 'box-7', park_reason: 'remote-mirror', current_owner_instance_id: BOX6 }],
  });
  const rebuilt = S.catalog.getMirrorSessionMachine('box-7', second.deps);
  assert.equal(rebuilt.machineInstanceId, BOX6);
  assert.equal(rebuilt.source, 'sync-mirror');
  // An owner that is NOT a registered machine claims nothing (observe-only, today's behaviour).
  const third = validV2.makeCatalogHarness({
    syncMirrors: [{ ctm_session_id: 'box-8', park_reason: 'remote-mirror', current_owner_instance_id: 'some-other-instance' }],
  });
  assert.equal(S.catalog.getMirrorSessionMachine('box-8', third.deps), null);
  S.catalog._resetForTests();
});

S.test('a lifecycle frame for a SYNC-MIRROR-ONLY id opens the link and relays; a LOCAL id takes the local path', () => {
  const h = validV2.makeCatalogHarness({
    syncMirrors: [{ ctm_session_id: 'box-7', park_reason: 'remote-mirror', current_owner_instance_id: BOX6 }],
  });
  // The link's production mirror seam IS the catalog union (lib/remote-machine-create.js delegates).
  const deps = { ...h.deps, mirrorFor: (id) => S.catalog.getMirrorSessionMachine(id, h.deps) };
  const tab = S.fakeCtx('park-tab');

  // The box is known only through the sync mirror row: no viewer ever attached, so the link is
  // dialing when the frame arrives — it must still be RELAYED (bounded queue), never dropped and
  // never handed to the local handler (which would 404: mirror sessions are not in the sessions Map).
  assert.equal(S.link.interceptRelay(tab.ctx, { type: 'park', id: 'box-7' }, deps), true,
    'the mirror frame is handled by the relay');
  const socket = S.FakeBoxSocket.last();
  assert.ok(socket, 'the relay opened the machine link');
  socket.hello();
  assert.deepEqual(socket.sentTypes(), ['client-info', 'park'],
    'the park crosses the hop verbatim (original id) — it was QUEUED while dialing, never dropped');
  // The catalog connect refresh is the CONTROL link's job. This is a per-viewer link,
  // so it never fires onLinkReady and never carries a `list` — and no control link was dialed either.
  assert.equal(socket.sentTypes().filter((type) => type === 'list').length, 0,
    'a viewer link never carries the catalog `list` (that lane belongs to the control link)');
  assert.equal(S.FakeBoxSocket.instances.length, 1, 'and no separate control link was dialed by viewing');
  assert.deepEqual(socket.sent.filter((f) => f.type === 'park'), [{ type: 'park', id: 'box-7' }],
    'and the relayed frame is the caller\'s, verbatim');

  // A LOCAL session is untouched: the intercept returns false, so the local handler runs.
  assert.equal(S.link.interceptRelay(tab.ctx, { type: 'park', id: 'local-1' }, deps), false,
    'a local id never enters the relay');
  S.catalog._resetForTests();
  S.link._resetForTests();
});

S.test('regression: a box echoing THIS hub\'s own session id never captures the local WS plane (local id always wins in the RELAY lookup)', () => {
  // An incident: a sync peer (Box Alpha) materialized this hub's synced tasks
  // as its own sessions and listed them in its `sessions` broadcast. recordSessionList ingested the
  // echo, getMirrorSessionMachine claimed the hub's OWN live sessions as box mirrors, and the relay
  // intercept diverted their acks/bootstraps/attaches/input/wakes to the box: live sessions wedged
  // read-only (ackedSeq=0 forever) and deferred restores never started. The display merge
  // already enforces "a local id always wins"; this pins the same rule onto the relay lookup.
  const h = validV2.makeCatalogHarness();
  S.catalog.recordSessionList(BOX6, [{ id: 'local-live-1', label: 'publish', status: 'idle' }, { id: 'box-only-1' }]);
  const deps = { localSession: (id) => id === 'local-live-1' };
  assert.equal(S.catalog.getMirrorSessionMachine('local-live-1', deps), null,
    'a session this instance owns locally is never a mirror, whatever the box lists');
  assert.ok(S.catalog.getMirrorSessionMachine('box-only-1', deps),
    'a genuine box-only id in the same catalog still relays');

  const linkDeps = { ...h.deps, mirrorFor: (id) => S.catalog.getMirrorSessionMachine(id, deps) };
  const tab = S.fakeCtx('local-plane-tab');
  assert.equal(S.link.interceptRelay(tab.ctx, { type: 'ack', id: 'local-live-1' }, linkDeps), false,
    'the local session\'s ack reaches the local handler');
  assert.equal(S.link.interceptRelay(tab.ctx, { type: 'terminal-bootstrap', id: 'local-live-1' }, linkDeps), false,
    'and its terminal-bootstrap is never relayed');
  assert.ok(!S.FakeBoxSocket.last(), 'no machine link was opened for a local session');

  // A faulty local lookup degrades to relaying (a box session must not lose its relay to a local
  // lookup fault) — the guard fails OPEN for genuine box ids.
  const throwing = { localSession: () => { throw new Error('lookup fault'); } };
  assert.ok(S.catalog.getMirrorSessionMachine('box-only-1', throwing), 'a throwing local lookup never blocks a box session');
  S.catalog._resetForTests();
  S.link._resetForTests();
});

// =============================================================================================
// The INGEST FENCE.
//
// recordSessionList is the ONE choke point (byId.set has exactly two call sites), so the three drop
// clauses here retire all four residual echo behaviors at once: the display merge and the
// sync-mirror claim never see a foreign row, and the relay lookup's own local-wins guard (the
// local-wins fix pinned above) stays as the last line.
// =============================================================================================


// A DIFFERENT id that is lineage-linked to this hub (an earlier id this same host was minted under,
// e.g. the re-mint). Clause (b) tests the lineage closure, not just the live id.



S.test('a row the sender itself tags as a THIRD machine is dropped at ingest and counted thirdPartyTag', () => {
  const h = validV2.makeCatalogHarness();
  const entry = S.catalog.recordSessionList(BOX6, [
    { id: 'box-own-1', label: 'Mine' },
    { id: 'stolen-1', machine: BOX_OTHER },
    { id: 'tagged-self', machine: BOX6 },
  ], validV2.fenceDeps());

  assert.deepEqual([...entry.byId.keys()], ['box-own-1', 'tagged-self'],
    'a third-party tag drops the row; an empty tag and the sender\'s OWN id are both "not third party"');
  assert.equal(entry.rejected.thirdPartyTag, 1);
  assert.equal(entry.rejected.ownEcho, 0);
  assert.equal(entry.rejected.localLive, 0);
  assert.equal(entry.rejected.fenceFault, 0, 'a healthy clause 1 never faults');
  assert.equal(validV2.fenceCounters().byMachine[BOX6].thirdPartyTag, 1, 'the per-machine counter mirrors the entry');
  assert.equal(validV2.fenceCounters().total.thirdPartyTag, 1);
  S.catalog._resetForTests();
});

S.test('an echoed row whose OWNER names the hub (or a lineage-linked id) is dropped even when the id is no local session — the phantom-echo case', () => {
  const h = validV2.makeCatalogHarness();
  const entry = S.catalog.recordSessionList(BOX6, [
    { id: 'phantom-1', currentOwnerInstanceId: HUB },
    { id: 'phantom-2', current_owner_instance_id: HUB_PRIOR },
    { id: 'phantom-3', ownerInstanceId: HUB },
    { id: 'phantom-4', owner_instance_id: HUB_PRIOR },
    { id: 'box-own-2', currentOwnerInstanceId: BOX6 },
    { id: 'origin-only', originInstanceId: HUB, origin_instance_id: HUB },
  ], validV2.fenceDeps());

  assert.deepEqual([...entry.byId.keys()], ['box-own-2', 'origin-only'],
    'all four owner spellings naming the hub drop; a box-OWNED row stays, and hub ORIGIN provenance is never a drop reason (a transferred session keeps it)');
  assert.equal(entry.rejected.ownEcho, 4);
  assert.equal(entry.rejected.fenceFault, 0, 'every clause resolved');
  assert.equal(validV2.fenceCounters().total.ownEcho, 4);
  // The phantom rows never reached the sessions Map: the fence is identity-based, not liveness-based
  // — which is exactly what early boot needs (a local id not yet in the Map).
  assert.equal(validV2.fenceDeps().localSession('phantom-1'), false, 'the fixture really is a phantom: no local session');
  S.catalog._resetForTests();
});

S.test('an ENDED local session a box still echoes is dropped by the ledger clause — ownership, not liveness', () => {
  validV2.makeCatalogHarness();
  // The incident shape: the box's clone row
  // carries owner fields restamped to the BOX itself (clause b misses) and the session has ended,
  // so it is in neither the sessions Map (clause c) nor startup_tasks — only this hub's durable
  // ctm_sessions ledger still knows the id.
  const LEDGER = {
    'ended-ours-1': { exists: true, currentOwner: HUB },        // owned by the live instance id
    'ended-ours-2': { exists: true, currentOwner: HUB_PRIOR },  // owned by a lineage-linked prior id
    'ended-ours-3': { exists: true, currentOwner: '' },         // pre-multi-machine row: blank owner = local
    'transferred-1': { exists: true, currentOwner: BOX6 },      // genuinely moved TO the box: stays remote
  };
  const deps = validV2.fenceDeps({ ledgerOwner: (id) => LEDGER[id] || { exists: false, currentOwner: '' } });
  const entry = S.catalog.recordSessionList(BOX6, [
    { id: 'ended-ours-1', currentOwnerInstanceId: BOX6 },
    { id: 'ended-ours-2', currentOwnerInstanceId: BOX6 },
    { id: 'ended-ours-3' },
    { id: 'transferred-1', currentOwnerInstanceId: BOX6 },
    { id: 'box-own-9' },
  ], deps);
  assert.deepEqual([...entry.byId.keys()], ['transferred-1', 'box-own-9'],
    'every ledger-owned ended id drops; a transferred (box-owned) ledger row and a pure box row both stay');
  assert.equal(entry.rejected.localLedger, 3);
  assert.equal(entry.rejected.ownEcho, 0, 'the restamped owner fields never match the hub — exactly why clause (d) exists');
  assert.equal(entry.rejected.fenceFault, 0, 'every clause resolved');
  assert.equal(validV2.fenceCounters().total.localLedger, 3);
  // The relay/forward seam never sees the echo: the id resolves to NO machine, so the lifecycle
  // forward (forwardLifecycleRequest keys off this exact lookup) takes the local path and a WS
  // wake/attach from a still-open tab on the ended session is never relayed to the box.
  assert.equal(S.catalog.getMirrorSessionMachine('ended-ours-1', deps), null);
  S.catalog._resetForTests();
});

S.test('a box-owned row is ingested verbatim, and the zero-machine merge payload is unchanged', () => {
  const h = validV2.makeCatalogHarness();
  const boxRow = { id: 'box-own-3', label: 'Box three', status: 'running' };
  const entry = S.catalog.recordSessionList(BOX6, [boxRow], validV2.fenceDeps());
  assert.deepEqual(entry.rows, [boxRow], 'the row object crosses the fence unmodified');
  assert.equal(entry.byId.get('box-own-3'), boxRow, 'and it is stored by reference, as today');
  assert.equal('rejected' in entry, false, 'an all-zero rejection tally is elided from the entry');

  S.catalog._resetForTests();
  S.catalog.configure({ registry: { listMachines: () => ({ machines: [] }) }, now: () => 1000 });
  const rows = [{ id: 'a' }, { id: 'b' }];
  const merged = S.catalog.mergeSessionRows(rows, { now: () => 1000 });
  assert.equal(merged, rows, 'zero machines still returns the caller\'s own array reference');
  assert.equal(JSON.stringify({ type: 'sessions', restoring: false, sessions: merged }),
    JSON.stringify({ type: 'sessions', restoring: false, sessions: rows }));
  S.catalog._resetForTests();
});

S.test('a throwing fence peer KEEPS the row and counts fenceFault — fail-open, per clause', () => {
  const cases = [
    ['localInstanceId', validV2.fenceDeps({ localInstanceId: () => { throw new Error('identity fault'); } }), { id: 'box-row-1', currentOwnerInstanceId: HUB }],
    ['ownerLineage', validV2.fenceDeps({ ownerLineage: () => { throw new Error('lineage fault'); } }), { id: 'box-row-1', currentOwnerInstanceId: HUB_PRIOR }],
    ['localSession', validV2.fenceDeps({ localSession: () => { throw new Error('sessions-map fault'); } }), { id: 'box-row-1' }],
    ['ledgerOwner', validV2.fenceDeps({ ledgerOwner: () => { throw new Error('ledger fault'); } }), { id: 'box-row-1' }],
  ];
  for (const [peer, deps, row] of cases) {
    S.catalog._resetForTests();
    S.catalog.configure({ registry: { listMachines: () => ({ machines: [validV2.boxMachine()] }) }, now: () => 1000 });
    const entry = S.catalog.recordSessionList(BOX6, [row], deps);
    assert.equal(entry.byId.has('box-row-1'), true, `${peer} throwing must not drop the row`);
    assert.ok(entry.rejected.fenceFault >= 1, `${peer} throwing is counted as fenceFault`);
    assert.equal(validV2.fenceCounters().total.fenceFault, entry.rejected.fenceFault, `${peer}: the module counter mirrors the entry`);
  }

  // UNWIRED (neither a test dep nor a production getter): same policy — today's ingest, visible fault.
  S.catalog._resetForTests();
  S.catalog.configure({ registry: { listMachines: () => ({ machines: [validV2.boxMachine()] }) }, now: () => 1000 });
  const bare = S.catalog.recordSessionList(BOX6, [{ id: 'box-row-2', currentOwnerInstanceId: HUB }], {});
  assert.equal(bare.byId.has('box-row-2'), true, 'unwired peers keep the pre-fence ingest exactly');
  assert.ok(bare.rejected.fenceFault >= 1, 'and the degradation is visible, not silent');
  S.catalog._resetForTests();
});

S.describe('CTM_HUB_INGEST_FENCE=0 restores verbatim ingest', () => {
  let previous;
  S.before(() => { previous = process.env.CTM_HUB_INGEST_FENCE; process.env.CTM_HUB_INGEST_FENCE = '0'; });
  S.after(() => {
    if (previous === undefined) delete process.env.CTM_HUB_INGEST_FENCE;
    else process.env.CTM_HUB_INGEST_FENCE = previous;
  });

  S.test('the kill switch disables every clause and every counter', () => {
    const h = validV2.makeCatalogHarness();
    const rows = [{ id: 'echo-1', currentOwnerInstanceId: HUB }, { id: 'third-party-1', machine: BOX_OTHER }];
    const entry = S.catalog.recordSessionList(BOX6, rows, validV2.fenceDeps());
    assert.deepEqual([...entry.byId.keys()], ['echo-1', 'third-party-1'], 'nothing is dropped with the flag off');
    assert.equal('rejected' in entry, false, 'and nothing is tallied');
    assert.deepEqual(validV2.fenceCounters(), {
      byMachine: {},
      total: { thirdPartyTag: 0, ownEcho: 0, localLive: 0, localLedger: 0, fenceFault: 0 },
    }, 'no per-machine and no cumulative counter moves');
    S.catalog._resetForTests();
  });
});

S.test('churn: 50 interleaved own/hub-echo/third-party broadcasts never leak one echo row into byId', () => {
  const h = validV2.makeCatalogHarness();
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const entry = S.catalog.recordSessionList(BOX6, [
      { id: `box-own-${cycle}` },
      { id: `hub-echo-${cycle}`, currentOwnerInstanceId: HUB },
      { id: `third-party-${cycle}`, machine: BOX_OTHER },
    ], validV2.fenceDeps());
    assert.deepEqual([...entry.byId.keys()], [`box-own-${cycle}`],
      `cycle ${cycle}: exactly the box-own row survives`);
    const counters = validV2.fenceCounters();
    assert.equal(counters.total.ownEcho, cycle + 1, `cycle ${cycle}: ownEcho is monotone`);
    assert.equal(counters.total.thirdPartyTag, cycle + 1, `cycle ${cycle}: thirdPartyTag is monotone`);
    assert.equal(counters.byMachine[BOX6].ownEcho, cycle + 1, `cycle ${cycle}: the per-machine view tracks the total`);
  }
  assert.equal(S.catalog.catalogSessionIds(BOX6).size, 1, 'the catalog holds only the last cycle\'s box-own row');
  S.catalog._resetForTests();
});

S.test('resume-blocked wire carries openOnMachine only for a reachable registered origin (tri-state preserved)', () => {
  const wire = require('../../../lib/resume-blocked-wire');
  const base = {
    code: 'missing_claude_transcript', origin: 'other_instance', originHostname: 'box-a',
    replicaRowForThisInstance: false, fileExists: false, inboxPartExists: false,
  };
  const plain = wire.resumeBlockedWire('s1', base);
  assert.equal(plain.transcriptState, 'on_other_machine', 'the tri-state string is unchanged');
  assert.equal('openOnMachine' in plain, false, 'no machine ⇒ byte-identical payload');

  const withMachine = wire.resumeBlockedWire('s1', { ...base, openOnMachine: { instanceId: BOX6, displayName: 'Box Alpha' } });
  assert.equal(withMachine.transcriptState, 'on_other_machine');
  assert.deepEqual(withMachine.openOnMachine, { instanceId: BOX6, displayName: 'Box Alpha' });
  assert.equal(JSON.parse(JSON.stringify(withMachine)).openOnMachine.displayName, 'Box Alpha');
});

// =============================================================================================
// The geometry family crosses the hop with PER-HOP identity.
//
// `socketGeneration` is minted by whichever server ACCEPTED the WS (server.js per-connection
// `ws.socketGeneration`) and the box checks it against that accepting connection
// (lib/terminal-geometry-claim.js:59-61/106-108). The hub browser's generation is meaningless to
// the box, and every hub viewer of one mirror shares ONE link (one box socket), so the relay
// rewrites ONLY `socketGeneration` (and `measurement.socketGeneration` on the claim) — outbound to
// the link's box generation, inbound to each receiving hub socket's own generation. Everything else
// (clientMessageId, ids, dims) crosses verbatim, and the browser's object is never mutated.
// =============================================================================================



S.test('a mirror geometry claim crosses the hop with the BOX socketGeneration on the claim and its measurement', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const view = S.fakeCtx('tab-1');
  const { socket } = validV2.viewerLinkWithGeneration(h, 'mir-1', view.ctx);
  const claim = validV2.hubClaim('mir-1', 9001);

  assert.equal(S.link.interceptRelay(view.ctx, claim, h.deps), true,
    'a claim naming a MIRROR session is intercepted for the relay');

  const wire = socket.sent.find((f) => f.type === 'terminal-geometry-claim-v2');
  assert.ok(wire, 'the claim reached the box');
  assert.equal(wire.socketGeneration, BOX_GEN, 'the claim carries the BOX connection identity');
  assert.equal(wire.measurement.socketGeneration, BOX_GEN, 'and so does its nested measurement');
  assert.deepEqual(wire, { ...claim, socketGeneration: BOX_GEN, measurement: { ...claim.measurement, socketGeneration: BOX_GEN } },
    'every other field is byte-for-byte the browser\'s — only the two generations moved');
  assert.equal(claim.socketGeneration, 9001, 'the browser object is NOT mutated');
  assert.equal(claim.measurement.socketGeneration, 9001, 'nor is its nested measurement');
  S.link._resetForTests();
});

S.test('only a v2 resize is rewritten; a v1 resize and an input frame cross byte-identically', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const view = S.fakeCtx('tab-1');
  const { socket } = validV2.viewerLinkWithGeneration(h, 'mir-1', view.ctx);

  const resizeV2 = validV2.hubResizeV2('mir-1', 777);
  assert.equal(S.link.interceptRelay(view.ctx, resizeV2, h.deps), true);
  const sentV2 = socket.sent[socket.sent.length - 1];
  assert.equal(sentV2.type, 'resize');
  assert.equal(sentV2.socketGeneration, BOX_GEN, 'a v2 resize carries the box identity');
  assert.deepEqual(sentV2, { ...resizeV2, socketGeneration: BOX_GEN }, 'and nothing else moves');
  assert.equal(resizeV2.socketGeneration, 777, 'the browser object is NOT mutated');

  const resizeV1 = { type: 'resize', id: 'mir-1', cols: 80, rows: 24 };
  const input = { type: 'input', id: 'mir-1', data: 'ls\r', clientMessageId: 'cm-1' };
  assert.equal(S.link.interceptRelay(view.ctx, resizeV1, h.deps), true);
  assert.equal(S.link.interceptRelay(view.ctx, input, h.deps), true);
  assert.equal(JSON.stringify(socket.sent[socket.sent.length - 2]), JSON.stringify(resizeV1),
    'a legacy (v1) resize is byte-identical — its generation is not a per-connection field');
  assert.equal(JSON.stringify(socket.sent[socket.sent.length - 1]), JSON.stringify(input),
    'an input frame is byte-identical (clientMessageId and all)');
  S.link._resetForTests();
});

// Per-viewer links: two viewers of one mirror no longer share a link. Each hub socket has its own
// link/socket, so the box runs one claim delivery per viewer; the per-hop identity assertions are
// unchanged — only the link they ride on is now per-socket.
S.test('a claim ack reaches ONLY the claimant with its own generation; a revoke reaches each viewer on its own link with its own generation', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const a = S.fakeCtx('tab-a', { socketGeneration: 11 });
  const b = S.fakeCtx('tab-b', { socketGeneration: 22 });
  const { socket: socketA } = validV2.viewerLinkWithGeneration(h, 'mir-1', a.ctx);
  const { socket: socketB } = validV2.viewerLinkWithGeneration(h, 'mir-1', b.ctx);
  assert.notEqual(socketA, socketB, 'each viewer claims on its own link');

  assert.equal(S.link.interceptRelay(a.ctx, validV2.hubClaim('mir-1', 11), h.deps), true);

  // The box's verdict on the claim: a REPLY, so it goes to the claiming socket only.
  socketA.frame({ type: 'terminal-geometry-claim-ack-v2', id: 'mir-1', socketGeneration: BOX_GEN, disposition: 'accepted', ownerGeneration: 5, measurementId: 4, expectedOwnerGeneration: 0, reason: 'accepted' });
  assert.equal(a.frames.length, 1, 'the claimant gets the ack');
  assert.equal(a.frames[0].socketGeneration, 11, 'with the CLAIMANT socket\'s own generation');
  assert.equal(b.frames.length, 0, 'a co-viewer never sees a claim verdict it did not ask for');

  // A revoke is NOT a reply: the box broadcasts it, so each viewer's OWN link delivers it with that
  // viewer's own generation.
  socketA.frame({ type: 'terminal-geometry-owner-revoked', id: 'mir-1', ownerGeneration: 6 });
  socketB.frame({ type: 'terminal-geometry-owner-revoked', id: 'mir-1', ownerGeneration: 6 });
  assert.equal(a.frames.length, 2, 'the revoke is delivered on A\'s link');
  assert.equal(b.frames.length, 1, 'the revoke is delivered on B\'s link');
  assert.equal(a.frames[1].socketGeneration, 11, 'A gets ITS OWN generation');
  assert.equal(b.frames[0].socketGeneration, 22, 'B gets ITS OWN generation');
  S.link._resetForTests();
});

S.test('a claim forwarded before hello is queued and flushed with the hello\'s generation', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  h.mirrors.set('mir-1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const view = S.fakeCtx('tab-1');
  const claim = validV2.hubClaim('mir-1', 4242);
  assert.equal(S.link.interceptRelay(view.ctx, claim, h.deps), true, 'a claim is accepted while the link is dialing');
  const socket = S.FakeBoxSocket.last();
  assert.deepEqual(socket.sent, [], 'and is QUEUED, not sent (nothing goes upstream before the box says hello)');

  socket.frame(validV2.helloWithGeneration(31337));
  const wire = socket.sent.find((f) => f.type === 'terminal-geometry-claim-v2');
  assert.ok(wire, 'the queued claim flushes after hello');
  assert.equal(wire.socketGeneration, 31337, 'with the generation the hello reported (rewritten at FLUSH time)');
  assert.equal(wire.measurement.socketGeneration, 31337, 'measurement too');
  assert.equal(claim.socketGeneration, 4242, 'the browser object stays untouched through the queue');
  S.link._resetForTests();
});

S.test('a claim for a LOCAL (non-mirror) session is not intercepted', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const view = S.fakeCtx('tab-1');
  assert.equal(S.link.interceptRelay(view.ctx, validV2.hubClaim('local-1', 5), h.deps), false,
    'a claim naming no mirror session takes the byte-identical local path');
  assert.equal(view.frames.length, 0, 'and nothing is delivered downstream');
  assert.equal(S.link.listLinks().length, 0, 'and no machine link is opened');
  S.link._resetForTests();
});

S.test('every client->server geometry type in public/js/protocol.js is relayed AND peer-admitted', () => {
  const { MESSAGE_TABLE } = require('../../../public/js/protocol.js');
  const { WS_AUTH_RULES } = require('../../../lib/auth-rules');
  const geometryC2S = Object.entries(MESSAGE_TABLE)
    .filter(([, spec]) => spec && spec.family === 'geometry' && (spec.direction === 'c2s' || spec.direction === 'both'))
    .map(([type]) => type);
  assert.ok(geometryC2S.length > 0, 'the scan found the geometry family (sanity)');
  assert.ok(geometryC2S.includes('terminal-geometry-claim-v2'), 'the claim is one of them');
  for (const type of geometryC2S) {
    assert.equal(S.link.RELAY_TYPES.has(type), true,
      `${type} is a c2s geometry message but is NOT in RELAY_TYPES — it would never cross the hop (the stale-failure mode)`);
    const rule = WS_AUTH_RULES[type];
    assert.ok(rule, `${type} must have an auth-rules row`);
    assert.equal(rule.peerControl, true,
      `${type} is relayed for a mirror session, so the box must admit it from the peer bearer (peerControl)`);
  }
  S.link._resetForTests();
});

S.test('two hub sockets claim one mirror in turn — one box generation per link, each ack back to its own socket', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const a = S.fakeCtx('tab-a', { socketGeneration: 101 });
  const b = S.fakeCtx('tab-b', { socketGeneration: 202 });
  const { socket: socketA } = validV2.viewerLinkWithGeneration(h, 'mir-1', a.ctx);
  const { socket: socketB } = validV2.viewerLinkWithGeneration(h, 'mir-1', b.ctx);
  const upstreamClaimsOn = (sock) => sock.sent.filter((f) => f.type === 'terminal-geometry-claim-v2');

  assert.equal(S.link.interceptRelay(a.ctx, validV2.hubClaim('mir-1', 101), h.deps), true);
  assert.equal(upstreamClaimsOn(socketA).length, 1);
  assert.equal(upstreamClaimsOn(socketA)[0].socketGeneration, BOX_GEN, 'A\'s claim carries A\'s link box generation');
  assert.equal(upstreamClaimsOn(socketB).length, 0, 'B\'s link never carries A\'s claim');
  socketA.frame({ type: 'terminal-geometry-claim-ack-v2', id: 'mir-1', socketGeneration: BOX_GEN, disposition: 'accepted' });
  assert.equal(a.frames.length, 1);
  assert.equal(a.frames[0].socketGeneration, 101, 'A\'s ack carries A\'s own hub generation');
  assert.equal(b.frames.length, 0, 'B did not claim, so B sees no ack');

  assert.equal(S.link.interceptRelay(b.ctx, validV2.hubClaim('mir-1', 202), h.deps), true);
  assert.equal(upstreamClaimsOn(socketB).length, 1);
  assert.equal(upstreamClaimsOn(socketB)[0].socketGeneration, BOX_GEN, 'B\'s claim carries B\'s link box generation');
  socketB.frame({ type: 'terminal-geometry-claim-ack-v2', id: 'mir-1', socketGeneration: BOX_GEN, disposition: 'accepted' });
  assert.equal(b.frames.length, 1);
  assert.equal(b.frames[0].socketGeneration, 202, 'B\'s ack carries B\'s own hub generation');
  assert.equal(a.frames.length, 1, 'A never receives B\'s ack');
  S.link._resetForTests();
});

// The box's broadcast `exit` is a NON-frame type (not in REPLY_TYPES, not geometry), so it fans out
// through `ctx.send` — the vehicle for the admission-verdict reasons.
S.NON_FRAME = Object.freeze({ type: 'exit', id: 's1' });

S.test('per-viewer delivery: five `dropped-backpressure` sends in one window report ONCE — count 1 on the first drop, then the 4 accumulated + 1 reports as 5 in the next window', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const reports = [];
  S.link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const clock = validV2.clockHarness();
  const h = validV2.undeliveredHarness(clock);
  const t0 = clock.at();
  const a = validV2.reportingCtx('tab-a', 'dropped-backpressure');
  a.ctx.ws.clientId = 'client-a';
  try {
    assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps), true);
    const socket = S.FakeBoxSocket.last();
    socket.hello();

    // Drop 1: nothing has ever been reported for (s1, dropped-backpressure), so the window opens and
    // reports IMMEDIATELY with the running count of 1.
    socket.frame(S.NON_FRAME);
    assert.equal(reports.length, 1, 'exactly one diagnostic for the first drop');
    assert.deepEqual(reports[0], {
      sessionId: 's1',
      event: 'relay-frame-undelivered',
      details: { reason: 'dropped-backpressure', type: 'exit', count: 1, sinceMs: t0, clientId: 'client-a' },
    }, 'the first report names the session, the reason, the frame type and the viewer');

    // Drops 2..5 land inside the same 10 s window: counted, never re-reported.
    for (let i = 2; i <= 5; i += 1) socket.frame(S.NON_FRAME);
    assert.equal(reports.length, 1, 'four more drops in the window add exactly NO report (one per 10 s)');
    assert.deepEqual(S.link.undeliveredCounters(), [
      { sessionId: 's1', reason: 'dropped-backpressure', count: 4, total: 5, type: 'exit' },
    ], 'the window count is 4 (since the report) and the lifetime total is 5');

    // A window later, ONE more drop reopens it: the report carries the whole accumulation
    // (4 counted since the last report + the 1 that reopens this window = 5), and sinceMs is the
    // window's start (the previous report).
    clock.advance(S.link.UNDELIVERED_REPORT_INTERVAL_MS);
    socket.frame(S.NON_FRAME);
    assert.equal(reports.length, 2, 'the next window reports exactly once');
    assert.deepEqual(reports[1].details,
      { reason: 'dropped-backpressure', type: 'exit', count: 5, sinceMs: t0, clientId: 'client-a' });
    assert.equal(S.link.UNDELIVERED_REPORT_INTERVAL_MS, 10000, 'the designed throttle interval is 10 s');
    assert.deepEqual(S.link.undeliveredCounters(), [
      { sessionId: 's1', reason: 'dropped-backpressure', count: 0, total: 6, type: 'exit' },
    ], 'the lifetime total keeps every drop; the window count resets after each report');
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('per-viewer delivery: `coalesced` and `dropped-diet` record under their OWN reasons; `sent` and a ctx whose send returns nothing record NOTHING', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const reports = [];
  S.link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const clock = validV2.clockHarness();
  const h = validV2.undeliveredHarness(clock);
  const coalesced = validV2.reportingCtx('tab-coalesced', 'coalesced');
  const diet = validV2.reportingCtx('tab-diet', 'dropped-diet');
  const sent = validV2.reportingCtx('tab-sent', 'sent');
  // A test ctx with no return: `send` delivers the frame and returns undefined, which is
  // NOT an admission verdict — nothing may be counted for it.
  const silent = S.fakeCtx('tab-silent');
  silent.ctx.send = (payload) => { silent.frames.push(JSON.parse(payload)); };
  try {
    for (const v of [coalesced, diet, sent, silent]) {
      assert.equal(S.link.interceptRelay(v.ctx, { type: 'attach', id: 's1' }, h.deps), true);
    }
    const socket = S.FakeBoxSocket.last();
    socket.hello();

    // Each viewer is on its own link now, so drive each viewer's own box socket.
    for (const [v, socketFor] of [[coalesced, 0], [diet, 1], [sent, 2], [silent, 3]]) {
      S.FakeBoxSocket.instances[socketFor].frame(S.NON_FRAME);
    }

    assert.equal(sent.frames.length, 1, 'a `sent` viewer received the frame');
    assert.equal(silent.frames.length, 1, 'a ctx whose send returns nothing still received the frame');
    assert.deepEqual(
      S.link.undeliveredCounters().map((r) => [r.sessionId, r.reason, r.total]).sort(),
      [['s1', 'coalesced', 1], ['s1', 'dropped-diet', 1]],
      'only the two real non-sent verdicts are counted, each under its OWN reason',
    );
    assert.deepEqual(
      reports.map((r) => [r.details.reason, r.details.count, r.details.type]).sort(),
      [['coalesced', 1, 'exit'], ['dropped-diet', 1, 'exit']],
      'each reason reports its own row — `sent` and `undefined` report nothing',
    );
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('per-viewer delivery: a viewer socket that is no longer OPEN records `socket-not-open` and is never written to', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const reports = [];
  S.link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const clock = validV2.clockHarness();
  const h = validV2.undeliveredHarness(clock);
  const closed = S.fakeCtx('tab-closed');
  closed.ctx.ws.readyState = 3; // CLOSED
  let writes = 0;
  closed.ctx.ws.send = () => { writes += 1; }; // A `frame` is written with ws.send
  try {
    assert.equal(S.link.interceptRelay(closed.ctx, { type: 'attach', id: 's1' }, h.deps), true);
    const socket = S.FakeBoxSocket.last();
    socket.hello();

    socket.frame({ type: 'frame', id: 's1', seq: 1, data: 'a' });
    assert.equal(writes, 0, 'a closed socket is never written to (the pre-check runs first)');
    assert.deepEqual(reports.map((r) => r.details.reason), ['socket-not-open'],
      'the frame reached nobody and is counted as such');
    assert.deepEqual(S.link.undeliveredCounters(), [
      { sessionId: 's1', reason: 'socket-not-open', count: 0, total: 1, type: 'frame' },
    ]);
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('per-viewer delivery: a throwing ctx.send records `send-error`, and the throw never escapes fan-out or reply routing', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const reports = [];
  S.link.setDiagnosticsSink((sessionId, event, details) => reports.push({ sessionId, event, details }));
  const clock = validV2.clockHarness();
  const h = validV2.undeliveredHarness(clock);
  const a = validV2.throwingCtx('tab-a');
  try {
    assert.equal(S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps), true);
    const socket = S.FakeBoxSocket.last();
    socket.hello();

    // FAN-OUT path: a non-frame box frame for the viewed session still goes through ctx.send.
    assert.doesNotThrow(() => socket.frame(S.NON_FRAME),
      'a dead viewer socket never throws out of the fan-out loop');

    // REPLY-ROUTING path: the same socket submits a prompt; the box's reply is routed back to it.
    assert.equal(S.link.interceptRelay(a.ctx, { type: 'submit-prompt', id: 's1', clientMessageId: 'cm-1' }, h.deps), true);
    assert.doesNotThrow(() => socket.frame({ type: 'submit-prompt-status', id: 's1', clientMessageId: 'cm-1', status: 'accepted' }),
      'a dead viewer socket never throws out of reply routing');

    assert.deepEqual(reports.map((r) => [r.details.reason, r.details.count]), [['send-error', 1]],
      'the first failure reports immediately as send-error');
    assert.deepEqual(S.link.undeliveredCounters(), [
      { sessionId: 's1', reason: 'send-error', count: 1, total: 2, type: 'submit-prompt-status' },
    ], 'BOTH failed deliveries are counted under send-error — the fan-out drop and the reply drop');
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('per-viewer delivery: with NO sink configured nothing throws and undeliveredCounters() still shows the totals', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  S.link.setDiagnosticsSink(null); // the production recordDiagnostic dep, with no reporter installed
  const clock = validV2.clockHarness();
  const h = validV2.undeliveredHarness(clock);
  const a = validV2.reportingCtx('tab-a', 'dropped-backpressure');
  try {
    S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
    const socket = S.FakeBoxSocket.last();
    socket.hello();

    for (let i = 1; i <= 3; i += 1) {
      assert.doesNotThrow(() => socket.frame(S.NON_FRAME),
        'the production recordDiagnostic with no sink installed is a no-op, never a throw');
    }
    assert.deepEqual(S.link.undeliveredCounters(), [
      { sessionId: 's1', reason: 'dropped-backpressure', count: 2, total: 3, type: 'exit' },
    ], 'the counters keep accumulating whether or not a reporter is installed');
  } finally {
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('per-viewer delivery: an injected `configure({ recordDiagnostic })` dep wins over the module sink (the documented test seam)', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const injected = [];
  const moduleSink = [];
  S.link.setDiagnosticsSink((...args) => moduleSink.push(args));
  S.link.configure({ recordDiagnostic: (sessionId, event, details) => injected.push({ sessionId, event, details }) });
  const clock = validV2.clockHarness();
  const h = validV2.undeliveredHarness(clock);
  const a = validV2.reportingCtx('tab-a', 'coalesced');
  try {
    S.link.interceptRelay(a.ctx, { type: 'attach', id: 's1' }, h.deps);
    S.FakeBoxSocket.last().hello();
    S.FakeBoxSocket.last().frame(S.NON_FRAME);

    assert.equal(injected.length, 1, 'the injected dep receives the report');
    assert.equal(moduleSink.length, 0, 'the module sink is bypassed while a dep is injected');
  } finally {
    S.link.configure(null);
    S.link.setDiagnosticsSink(null);
    S.link._resetForTests();
  }
});

S.test('a `conversation-updated` frame naming only `ctmSessionId` reaches exactly its own session\'s viewer', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps();
  const { a, b, socket } = validV2.twoSessionViewers(h);

  socket.frame({ type: 'conversation-updated', ctmSessionId: 's1', rowHwm: { maxRowId: 9 } });

  assert.equal(a.frames.length, 1, 'the s1 viewer received the frame exactly once');
  assert.equal(a.frames[0].type, 'conversation-updated');
  assert.equal(a.frames[0].ctmSessionId, 's1', 'delivered verbatim — the client reads ctmSessionId');
  assert.deepEqual(a.frames[0].rowHwm, { maxRowId: 9 });
  assert.equal(b.frames.length, 0, 'the s2 viewer never sees s1 traffic');

  // The mirror direction: an s2 frame reaches only the s2 viewer.
  socket.frame({ type: 'conversation-updated', ctmSessionId: 's2', rowHwm: { maxRowId: 3 } });
  assert.equal(b.frames.length, 1, 'the s2 viewer received its own frame exactly once');
  assert.equal(a.frames.length, 1, 'and the s1 viewer received nothing more');
  S.link._resetForTests();
});

// =============================================================================================
// The catalog REQUEST LIFETIME, over the real module and the shared fake box socket —
// SINGLE-FLIGHT per (link generation, socket). One pending promise, ONE catalog user, ONE deadline
// and ONE `list` frame serve every caller that arrives while that request is in flight; a request
// bound to a connection the link abandoned is finished (user + deadline released) and never reused.
// =============================================================================================

/** The `list` frames this socket was handed. */
S.listFrames = (socket) => socket.sent.filter((frame) => frame.type === 'list');

S.test('two callers on ONE ready link share ONE promise — one `list`, one catalog user, one reply', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps({ onLinkReady: () => {} });
  const { link: l, socket } = S.readyLink(h);

  const first = S.link.requestSessionList(l, h.deps);
  const second = S.link.requestSessionList(l, h.deps);
  assert.equal(first, second, 'the SAME promise is handed to both callers (single-flight)');
  assert.deepEqual(S.listFrames(socket), [{ type: 'list' }], 'exactly ONE `list` crosses for both callers');
  assert.equal(l.catalogUsers, 1, 'ONE catalog user holds the link, never one per caller');
  assert.equal(l.catalogWaiters.size, 1, 'and one waiter');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [S.link.CATALOG_TIMEOUT_MS], 'and one deadline');

  const rows = [{ id: 'box-1', label: 'Box one' }];
  socket.frame({ type: 'sessions', sessions: rows });
  const results = await Promise.all([first, second]);
  assert.equal(results[0], results[1], 'both callers get the one canonical reply');
  assert.deepEqual(results[0], { ok: true, rows, frame: { type: 'sessions', sessions: rows } });
  assert.equal(l.catalogUsers, 0, 'the reply releases the one hold');
  assert.equal(l.catalogWaiters.size, 0);
  assert.equal(l.catalogPending, null);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'and arms the existing 60 s idle close');

  // SAME generation, no request in flight: a later caller really asks the box again (freshness wins).
  const third = S.link.requestSessionList(l, h.deps);
  assert.notEqual(third, first, 'a settled request is never reused as a cache');
  assert.deepEqual(S.listFrames(socket).length, 2, 'the next request sends its OWN `list`');
  S.link._resetForTests();
});

S.test('a request queued while the link is still dialing costs ONE `list` at hello', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const ready = [];
  const h = S.makeDeps({ onLinkReady: (l) => ready.push(l) });
  const l = S.link.openLink(S.BOX, h.deps);
  const socket = S.FakeBoxSocket.last();

  const first = S.link.requestSessionList(l, h.deps);
  const second = S.link.requestSessionList(l, h.deps);
  assert.equal(first, second);
  assert.deepEqual(socket.sent, [], 'nothing crosses before the box says hello (the protocol gate)');
  assert.equal(l.catalogUsers, 1);

  socket.hello();
  assert.deepEqual(socket.sentTypes(), ['client-info', 'list'], 'the queued request is flushed exactly ONCE');
  assert.equal(ready.length, 0, 'the queued request already asked: this hello pays no second round-trip');
  socket.frame({ type: 'sessions', sessions: [] });
  const result = await first;
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [], 'an EMPTY row set is a valid complete baseline');
  S.link._resetForTests();
});

S.test('a closed socket settles its request — hold and deadline released, never leaked', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps({ onLinkReady: () => {} });
  const { link: l, socket } = S.readyLink(h);
  // A purpose hold keeps the 60 s idle close out of the picture, exactly as the mesh does on a live
  // link — this test is about the REQUEST's own timer and refcount, not the idle window.
  const releaseHold = S.link.holdPurpose(l, 'bridge', h.deps);

  const pending = S.link.requestSessionList(l, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [S.link.CATALOG_TIMEOUT_MS]);
  socket.close(); // causal barrier: the close handler runs synchronously, so no timer is awaited
  const settled = await pending;
  assert.deepEqual(settled, { ok: false, code: 'machine_unreachable', error: 'link_gone' },
    'the request dies with the socket that owed the reply');
  assert.equal(l.catalogUsers, 0, 'the hold is released, not leaked');
  assert.equal(l.catalogWaiters.size, 0, 'no waiter is left behind');
  assert.equal(l.catalogPending, null);
  assert.equal(h.timers.pendingTimeoutDelays().includes(S.link.CATALOG_TIMEOUT_MS), false,
    'the request deadline was CLEARED, never left to fire at a caller that is already settled');

  // The reconnect dial completes: the new connection is a NEW lifetime and asks for its own list.
  h.timers.fireNextTimeout();
  const reconnectSocket = S.FakeBoxSocket.last();
  assert.notEqual(reconnectSocket, socket, 'the reconnect dials a new socket');
  reconnectSocket.hello();
  const fresh = S.link.requestSessionList(l, h.deps);
  assert.notEqual(fresh, pending, 'the abandoned request is never coalesced into the new generation');
  assert.deepEqual(S.listFrames(reconnectSocket), [{ type: 'list' }], 'the new socket gets its own `list`');

  // The old request settling again (its own release path re-running) must not touch the new one.
  const settledAgain = await pending;
  assert.equal(settledAgain.error, 'link_gone');
  assert.equal(l.catalogPending.promise, fresh, 'the new record is still the link\'s in-flight request');
  reconnectSocket.frame({ type: 'sessions', sessions: [{ id: 'box-1' }] });
  assert.equal((await fresh).ok, true, 'and it is settled by ITS OWN reply');
  assert.equal(releaseHold(), true);
  S.link._resetForTests();
});

S.test('closeLink settles an in-flight request — no timer, no user, no waiter left', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps({ onLinkReady: () => {} });
  const { link: l } = S.readyLink(h);

  const pending = S.link.requestSessionList(l, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [S.link.CATALOG_TIMEOUT_MS]);
  S.link.closeLink(l, h.deps);
  const settled = await pending;
  assert.equal(settled.ok, false);
  assert.equal(settled.error, 'link_gone');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'the request deadline went with the close');
  assert.equal(l.catalogUsers, 0);
  assert.equal(l.catalogWaiters.size, 0);
  // A caller that arrives after the close is answered without dialing, touching timers or refcounts.
  assert.deepEqual(await S.link.requestSessionList(l, h.deps),
    { ok: false, code: 'machine_unreachable', error: 'link_closed' });
  S.link._resetForTests();
});

S.test('coalescing changes nothing for a VIEWER — the link still idles only once every user has gone', async () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps({ onLinkReady: () => {} });
  const { link: l, socket } = S.readyLink(h);
  const tab = S.fakeCtx('coalesce-tab');
  S.link.viewSession(l, 's1', tab.ctx, h.deps);

  const first = S.link.requestSessionList(l, h.deps);
  const second = S.link.requestSessionList(l, h.deps);
  assert.equal(first, second);
  assert.equal(l.catalogUsers, 1, 'one catalog user, whatever the caller count');
  socket.frame({ type: 'sessions', sessions: [] });
  await Promise.all([first, second]);
  assert.equal(l.catalogUsers, 0);
  assert.equal(h.timers.pendingTimeoutDelays().includes(60000), false, 'the viewer still holds the link');

  S.link.releaseViewer(l, 's1', tab.ctx, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'the LAST user arms the original idle close');
  S.link._resetForTests();
});

S.test('`hasHealthyCatalog` is narrow — control link, current generation + socket, no resync in flight', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  const h = S.makeDeps({ onLinkReady: () => {} });
  const { link: l, socket } = S.readyLink(h);
  assert.equal(S.link.hasHealthyCatalog(l), false, 'a ready link with no baseline is not a subscription yet');

  socket.frame({ type: 'sessions', sessions: [] });
  assert.equal(S.link.hasHealthyCatalog(l), true, 'an EMPTY row set is a complete, healthy baseline');
  assert.equal(S.link.hasHealthyCatalog(null), false);
  assert.equal(S.link.hasHealthyCatalog({ ...l, kind: 'viewer' }), false, 'the catalog lane is the CONTROL link');
  assert.equal(S.link.hasHealthyCatalog({ ...l, ready: false }), false);
  assert.equal(S.link.hasHealthyCatalog({ ...l, socket: null }), false, 'a link with no live socket is not healthy');
  assert.equal(S.link.hasHealthyCatalog({ ...l, closed: true }), false);

  // A recorded gap invalidates the baseline in hand: it is not healthy until the resync answers.
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 9, baseSeq: 8, upsert: [], remove: [], order: [] });
  assert.equal(l._sessionListDelta.resyncPending, true, 'the gap marked a resync in flight');
  assert.equal(S.link.hasHealthyCatalog(l), false, 'a known-invalid baseline is never called healthy');
  socket.frame({ type: 'sessions', sessions: [] });
  assert.equal(S.link.hasHealthyCatalog(l), true, 'the full reply clears the flag');

  // The SAME link object after a replacement dial: the old baseline belongs to the old connection,
  // so a reconnected-and-ready link is NOT healthy until it re-baselines on the new generation.
  l.generation += 1;
  assert.equal(S.link.hasHealthyCatalog(l), false, 'a stale previous-generation baseline is not healthy');
  l.generation -= 1;
  assert.equal(S.link.hasHealthyCatalog(l), true, 'and the current generation is healthy again');
  S.link._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Re-aiming a stale dial: "the live route wins immediately".
//
// The hub's control link to a member can dial the member's persisted (black-holed) direct url while
// the member's pool uplink re-attaches, which makes the loopback egress `http://127.0.0.1:<port>` the
// machine's live view url. Nothing re-aims the in-flight dial, so it ends only on the kernel connect
// timeout — while a healthy route had been published one second in.
//
// `retargetMachine(machineId, deps)` is the one action: every NOT-ready link of that machine whose
// dial address is stale abandons it and dials the CURRENT view url. The fake socket never opens (a
// dial in flight is what these tests need), so `link.dialing` stays true until the re-aim.
// ---------------------------------------------------------------------------------------------

S.test('an in-flight dial at a stale direct url is re-aimed the moment the machine\'s view url moves', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  let rowUrl = 'https://100.64.0.1:3456'; // the persisted direct url — the black-holed address
  const seen = [];
  const h = S.makeDeps({
    machineRow: (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Box Alpha', url: rowUrl, enabled: true, health: 'reachable' }
      : null),
  });
  h.deps.log.warn = (line) => seen.push(String(line));

  const l = S.link.openLink(S.BOX, h.deps);
  assert.ok(l, 'the control link opens');
  const first = S.FakeBoxSocket.last();
  assert.equal(first.url, 'wss://100.64.0.1:3456/ws', 'the first dial uses the persisted direct url');
  assert.equal(l.dialing, true, 'the socket never opened: the dial is still in flight');

  // The member's pool uplink re-attaches: the loopback egress is now the machine's view url.
  rowUrl = 'http://127.0.0.1:45555';
  assert.equal(S.link.retargetMachine(S.BOX, h.deps), 1, 'exactly one stale dial was re-aimed');
  assert.equal(first.terminated, true, 'the abandoned socket was terminated');
  assert.equal(S.FakeBoxSocket.instances.length, 2, 'a second dial started');
  assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:45555/ws', 'the new dial targets the live egress url');
  assert.equal(l.url, 'http://127.0.0.1:45555', 'the link now names the live address');
  assert.equal(l.attempts, 0, 'a re-aim is not a retry: the backoff counter is reset');
  assert.equal(l.dialing, true, 'the new dial is in flight');
  assert.equal(l.ready, false, 'nothing has handshaken yet');
  assert.equal(seen.filter((line) => line.includes('re-aimed a stale dial')).length, 1,
    'one line names the move: ' + JSON.stringify(seen));

  // A LATE close from the abandoned socket changes nothing: its handlers are generation-fenced.
  first.emit('close', 1006, '');
  assert.equal(S.FakeBoxSocket.instances.length, 2, 'the dead socket schedules no third dial');
  assert.equal(h.timers.pendingTimeoutDelays().length, 0, 'and no reconnect timer');
  assert.equal(l.dialing, true, 'the re-aimed dial is untouched');

  // The same address again is a no-op: the re-aim is idempotent, not a dial storm.
  assert.equal(S.link.retargetMachine(S.BOX, h.deps), 0, 'an unchanged address re-aims nothing');
  assert.equal(S.FakeBoxSocket.instances.length, 2, 'and constructs nothing');
  S.link._resetForTests();
});

S.test('a VIEWER link is re-aimed too — the re-aim is per machine, not per link kind', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  let rowUrl = 'https://100.64.0.1:3456';
  const h = S.makeDeps({
    machineRow: (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Box Alpha', url: rowUrl, enabled: true, health: 'reachable' }
      : null),
  });
  h.mirrors.set('s1', { machineInstanceId: S.BOX, machineName: 'Box Alpha' });
  const control = S.link.openLink(S.BOX, h.deps);
  assert.ok(control, 'the control link opens');
  const viewer = S.fakeCtx('tab-1');
  assert.equal(S.link.interceptRelay(viewer.ctx, { type: 'attach', id: 's1' }, h.deps), true, 'the attach opened a viewer link');
  const [controlSocket, viewerSocket] = S.FakeBoxSocket.instances;
  assert.equal(S.FakeBoxSocket.instances.length, 2, 'control + viewer, one dial each');

  rowUrl = 'http://127.0.0.1:45555';
  assert.equal(S.link.retargetMachine(S.BOX, h.deps), 2, 'both links of the machine were re-aimed');
  assert.equal(controlSocket.terminated, true, 'the control dial was abandoned');
  assert.equal(viewerSocket.terminated, true, 'the viewer dial was abandoned');
  assert.deepEqual(S.FakeBoxSocket.instances.slice(2).map((s) => s.url), ['ws://127.0.0.1:45555/ws', 'ws://127.0.0.1:45555/ws'],
    'both new dials target the live egress url');
  S.link._resetForTests();
});

S.test('a READY link is never re-aimed, a link waiting on its backoff dials now, an unchanged address is a silent no-op', () => {
  S.FakeBoxSocket.reset();
  S.link._resetForTests();
  let rowUrl = S.BOX_URL;
  const seen = [];
  const h = S.makeDeps({
    machineRow: (id) => (id === S.BOX
      ? { instanceId: S.BOX, displayName: 'Box Alpha', url: rowUrl, enabled: true, health: 'reachable' }
      : null),
  });
  h.deps.log.warn = (line) => seen.push(String(line));

  const { link: l, socket } = S.readyLink(h); // openLink + the box's hello
  assert.equal(l.ready, true, 'the link is ready');
  assert.equal(S.link.retargetMachine(S.BOX, h.deps), 0, 'an unchanged view url re-aims nothing');
  assert.equal(seen.filter((line) => line.includes('re-aimed')).length, 0, 'and logs nothing');

  // (b) READY: the url moves underneath it, and the live route still wins.
  rowUrl = 'http://127.0.0.1:45555';
  assert.equal(S.link.retargetMachine(S.BOX, h.deps), 0, 'a ready link is never re-aimed');
  assert.equal(socket.terminated, false, 'its live socket is never terminated');
  assert.equal(S.FakeBoxSocket.instances.length, 1, 'and no dial is started');

  // (c) WAITING on the reconnect timer: the new address is dialled NOW, not at the end of a backoff
  // that would have dialled the address we already know is dead.
  socket.emit('close', 1006, '');
  assert.equal(h.timers.pendingTimeoutDelays().length, 1, 'the drop scheduled a reconnect');
  rowUrl = 'http://127.0.0.1:45556';
  assert.equal(S.link.retargetMachine(S.BOX, h.deps), 1, 'the waiting link was re-aimed');
  assert.equal(h.timers.pendingTimeoutDelays().length, 0, 'the pending reconnect timer was cleared');
  assert.equal(S.FakeBoxSocket.last().url, 'ws://127.0.0.1:45556/ws', 'it dialled the current address immediately');
  assert.equal(l.attempts, 0, 'and the backoff starts over from the new address');
  S.link._resetForTests();
});
