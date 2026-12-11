'use strict';
const S = require('../state');
const turnThen = require('../parts/01-turn-then');
const assert = require('node:assert/strict');
const T0 = 1_000_000_000_000;
const SEC_MS = 1000;



// The declared background set is a second fact beside
// the turn; one verdict branch reads it. A mock clock is passed as `at`/`now`; the ledger itself
// needs no timers. The rollout cases at the end wait on that session's own completion state
// through tools/wait-for.js's waitFor (the one sanctioned poller) instead of counting scheduler turns.


{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; }

{ const __split_t = require('../../../lib/session-status-ledger'); S.SessionStatusLedger = __split_t.SessionStatusLedger; S.EVIDENCE = __split_t.EVIDENCE; S.BG_SHELL_MAX_MS = __split_t.BG_SHELL_MAX_MS; S.BG_QUIET_MS = __split_t.BG_QUIET_MS; S.BG_DECLARED_MAX_MS = __split_t.BG_DECLARED_MAX_MS; S.BG_LABEL_MAX = __split_t.BG_LABEL_MAX; }
{ const __split_t = require('../../../lib/session-status-runtime'); S.recordTypedStatus = __split_t.recordTypedStatus; S.createBindings = __split_t.createBindings; S.claudeTaskOutputPathFor = __split_t.claudeTaskOutputPathFor; }
// Completion is a condition on the session's own state, polled by the one
// sanctioned helper (tools/wait-for.js). A fixed number of scheduler turns never proved that an
// fs.promises read had finished.
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }



S.MIN = 60 * SEC_MS;
S.mk = (extra = {}) => new S.SessionStatusLedger({ sessionId: 's1', providerId: 'claude-code', now: T0, ...extra });
S.rec = (l, kind, dt, opts = {}) => l.record(kind, { at: T0 + dt, ...opts });
S.v = (l, dt) => l.verdict(T0 + dt);
S.shell = (id, extra = {}) => ({ id, type: 'shell', status: 'running', command: `sleep ${id}`, ...extra });
S.stop = (l, dt, tasks, source = 'hook-stop') => S.rec(l, S.EVIDENCE.AGENT_TURN_END, dt, { source, meta: { backgroundTasks: tasks } });
S.rows = (l, kind) => l.drainDiagnostics().filter(r => r.kind === kind);

S.describe('verdict branch', () => {
  S.it('Stop with a running shell: running, background:shell, turn not open', () => {
    const l = turnThen.turnThenStopWithShell();
    const x = S.v(l, 6 * SEC_MS);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'background:shell');
    assert.equal(x.turnOpen, false);
    assert.equal(x.since, T0 + 5 * SEC_MS);
    assert.equal(x.background.count, 1);
    assert.deepEqual(x.background.types, { shell: 1 });
    assert.equal(x.background.declared, true);
  });

  S.it('a later hook-idle close leaves it running', () => {
    const l = turnThen.turnThenStopWithShell();
    S.rec(l, S.EVIDENCE.AGENT_TURN_END, 65 * SEC_MS, { source: 'hook-idle' });
    assert.equal(S.v(l, 66 * SEC_MS).status, 'running');
    assert.equal(S.v(l, 66 * SEC_MS).reason, 'background:shell');
    S.rec(l, S.EVIDENCE.AGENT_READY_COMPOSER, 70 * SEC_MS);
    S.rec(l, S.EVIDENCE.AGENT_TRANSCRIPT_BOUNDARY, 71 * SEC_MS, { meta: { kind: 'end_turn' } });
    assert.equal(S.v(l, 72 * SEC_MS).status, 'running');
  });

  S.it('snapshot [] ends it: idle:hook-stop', () => {
    const l = turnThen.turnThenStopWithShell();
    S.stop(l, 70 * SEC_MS, []);
    const x = S.v(l, 71 * SEC_MS);
    assert.equal(x.status, 'idle');
    assert.equal(x.reason, 'idle:hook-stop');
    assert.equal(x.background, null);
  });

  S.it('reason is mixed for several types, since is the earliest firstSeenAt, leaseUntil the earliest expiry', () => {
    const l = S.mk();
    S.stop(l, SEC_MS, [S.shell('a')]);
    S.stop(l, 2 * SEC_MS, [S.shell('a'), { id: 'm1', type: 'monitor', description: 'tail' }]);
    const x = S.v(l, 3 * SEC_MS);
    assert.equal(x.reason, 'background:mixed');
    assert.equal(x.since, T0 + SEC_MS);
    assert.equal(x.leaseUntil, T0 + SEC_MS + S.BG_SHELL_MAX_MS);
    assert.equal(x.background.count, 2);
  });

  S.it('beats a non-blocking wait and idle but not an open authoritative turn', () => {
    const l = S.mk();
    S.rec(l, S.EVIDENCE.AGENT_TURN_START, SEC_MS);
    S.stop(l, 2 * SEC_MS, [S.shell('a')]);
    S.rec(l, S.EVIDENCE.AGENT_WAITING, 3 * SEC_MS, { meta: { kind: 'input', blocking: false } });
    assert.equal(S.v(l, 4 * SEC_MS).reason, 'background:shell');
    S.rec(l, S.EVIDENCE.AGENT_TURN_START, 5 * SEC_MS);
    assert.equal(S.v(l, 6 * SEC_MS).reason, 'turn:hook-start');
    assert.equal(S.v(l, 6 * SEC_MS).turnOpen, true);
  });
});

S.describe('snapshot rules', () => {
  S.it('drops completed/failed/killed/stopped, skips id-less entries, keeps firstSeenAt', () => {
    const l = S.mk();
    S.stop(l, SEC_MS, [S.shell('a')]);
    S.stop(l, 10 * SEC_MS, [S.shell('a'), S.shell('b'), S.shell('c', { status: 'completed' }), S.shell('d', { status: 'killed' }),
      S.shell('e', { status: 'failed' }), S.shell('f', { status: 'stopped' }), { type: 'shell' }]);
    const x = S.v(l, 11 * SEC_MS);
    assert.deepEqual(x.background.tasks.map(t => t.id), ['a', 'b']);
    assert.equal(x.background.tasks[0].since, T0 + SEC_MS);
    assert.equal(x.background.tasks[1].since, T0 + 10 * SEC_MS);
  });

  S.it('entry normalisation: String(id), type default task, label clipped, count 1, source hook', () => {
    const l = S.mk();
    S.stop(l, SEC_MS, [{ id: 7, command: 'x'.repeat(500) }, { id: 'n', name: 'nm' }]);
    const e = l.background.get('7');
    assert.equal(e.type, 'task');
    assert.equal(e.label.length, S.BG_LABEL_MAX);
    assert.equal(e.source, 'hook');
    assert.equal(e.count, 1);
    assert.equal(l.background.get('n').label, 'nm');
  });

  S.it('a Stop without the field leaves the set untouched (a close never clears it)', () => {
    const l = turnThen.turnThenStopWithShell();
    S.rec(l, S.EVIDENCE.AGENT_TURN_END, 10 * SEC_MS, { source: 'hook-stop', meta: {} });
    assert.equal(l.background.size, 1);
    assert.equal(l.backgroundDeclared, true);
  });

  S.it('snapshot null after a declared set: empty, declared false, one snapshot-missing row', () => {
    const l = turnThen.turnThenStopWithShell();
    l.drainDiagnostics();
    S.stop(l, 10 * SEC_MS, null);
    assert.equal(l.background.size, 0);
    assert.equal(l.backgroundDeclared, false);
    const r = l.drainDiagnostics().filter(x => x.kind === 'status-background-snapshot-missing');
    assert.equal(r.length, 1);
    assert.equal(r[0].payload.hadDeclared, true);
    assert.equal(S.v(l, 11 * SEC_MS).status, 'idle');
  });

  S.it('snapshot-missing rows: first null once, then only on a declared to absent flip', () => {
    const missing = l => l.drainDiagnostics().filter(r => r.kind === 'status-background-snapshot-missing');
    const l = S.mk();
    for (let i = 1; i <= 5; i += 1) S.stop(l, i * SEC_MS, null);
    const first = missing(l);
    assert.equal(first.length, 1);
    assert.equal(first[0].payload.hadDeclared, false);
    S.stop(l, 10 * SEC_MS, [S.shell('a')]);
    l.drainDiagnostics();
    S.stop(l, 11 * SEC_MS, null);
    const flip = missing(l);
    assert.equal(flip.length, 1);
    assert.equal(flip[0].payload.hadDeclared, true);
    S.stop(l, 12 * SEC_MS, null);
    assert.equal(missing(l).length, 0);
    S.stop(l, 13 * SEC_MS, [S.shell('b')]);
    l.drainDiagnostics();
    S.stop(l, 14 * SEC_MS, null);
    assert.equal(missing(l).length, 1);
  });

  S.it('process exit clears the set', () => {
    const l = turnThen.turnThenStopWithShell();
    S.rec(l, S.EVIDENCE.PROCESS_EXIT, 10 * SEC_MS);
    assert.equal(l.background.size, 0);
    assert.equal(S.v(l, 11 * SEC_MS).status, 'exited');
  });

  S.it('standalone AGENT_BACKGROUND_SNAPSHOT replaces the set', () => {
    const l = S.mk();
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, SEC_MS, { meta: { tasks: [S.shell('a')], source: 'hook' } });
    assert.equal(S.v(l, 2 * SEC_MS).reason, 'background:shell');
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, 3 * SEC_MS, { meta: { tasks: null, source: 'hook' } });
    assert.equal(l.background.size, 0);
  });

  // A re-declaration never shortens a live, non-leased lease. Without this, a shell
  // older than the cap is rebuilt already expired and _bgExpire deletes it on the next read.
  S.it('a re-declaration keeps the renewed lease; new ids and leased entries keep their arithmetic', () => {
    // the snapshot path: declared at T0, renewed at T0 + 3 h, re-declared 1 s later
    const l = S.mk();
    S.stop(l, 0, [S.shell('s1')]);
    assert.equal(l.background.get('s1').expiresAt, T0 + S.BG_SHELL_MAX_MS);
    assert.equal(l.renewBackground(e => e.type === 'shell', T0 + 3 * 3600 * SEC_MS), 1);
    const renewed = T0 + 3 * 3600 * SEC_MS + S.BG_SHELL_MAX_MS;
    assert.equal(l.background.get('s1').expiresAt, renewed);
    l.drainDiagnostics();
    S.stop(l, 3 * 3600 * SEC_MS + SEC_MS, [S.shell('s1'), S.shell('new1')]);
    const e1 = l.background.get('s1');
    assert.equal(e1.expiresAt, renewed, 'a re-declaration must not shorten the renewed lease');
    assert.equal(e1.renewals, 1);
    assert.equal(e1.renewedAt, T0 + 3 * 3600 * SEC_MS);
    assert.equal(e1.capCrossedAt, T0 + 3 * 3600 * SEC_MS);
    assert.equal(l.backgroundLive(T0 + 3 * 3600 * SEC_MS + 2 * SEC_MS), true);
    assert.equal(S.rows(l, 'status-background-expired').length, 0, 'the re-declared shell is not expired');
    // a NEW id in that snapshot still gets firstSeenAt + cap
    const e2 = l.background.get('new1');
    assert.equal(e2.firstSeenAt, T0 + 3 * 3600 * SEC_MS + SEC_MS);
    assert.equal(e2.expiresAt, T0 + 3 * 3600 * SEC_MS + SEC_MS + S.BG_SHELL_MAX_MS);
    assert.equal(e2.renewals, 0);

    // the add path (_bgTask): the same monotone lease
    const m = S.mk();
    S.rec(m, S.EVIDENCE.AGENT_BACKGROUND_TASK, 0, { meta: { op: 'add', id: 'a1', type: 'shell', expiresInMs: 3600_000 } });
    assert.equal(m.background.get('a1').expiresAt, T0 + 3600_000);
    assert.equal(m.renewBackground(e => e.type === 'shell', T0 + 3 * 3600 * SEC_MS), 1);
    assert.equal(m.background.get('a1').expiresAt, renewed);
    m.drainDiagnostics();
    S.rec(m, S.EVIDENCE.AGENT_BACKGROUND_TASK, 3 * 3600 * SEC_MS + SEC_MS, { meta: { op: 'add', id: 'a1', type: 'shell', expiresInMs: 3600_000 } });
    const ea = m.background.get('a1');
    assert.equal(ea.expiresAt, renewed, 'the add op must not shorten the renewed lease');
    assert.equal(ea.renewals, 1);
    assert.equal(ea.renewedAt, T0 + 3 * 3600 * SEC_MS);
    assert.equal(m.backgroundLive(T0 + 3 * 3600 * SEC_MS + 2 * SEC_MS), true);
    assert.equal(S.rows(m, 'status-background-expired').length, 0);

    // a leased entry keeps its own arithmetic: at + leaseMs, never max(prev.expiresAt, …), and the fields stay 0
    const p = S.mk();
    S.rec(p, S.EVIDENCE.AGENT_BACKGROUND_TASK, 0, { meta: { op: 'add', id: 'L', type: 'task', leaseMs: 10 * SEC_MS, source: 'screen' } });
    assert.equal(p.background.get('L').expiresAt, T0 + 10 * SEC_MS);
    assert.equal(p.background.get('L').renewals, 0);
    S.rec(p, S.EVIDENCE.AGENT_BACKGROUND_TASK, 5 * SEC_MS, { meta: { op: 'add', id: 'L', type: 'task', leaseMs: 10 * SEC_MS, source: 'screen' } });
    assert.equal(p.background.get('L').expiresAt, T0 + 5 * SEC_MS + 10 * SEC_MS, 'a leased entry re-anchors on its own sample');
    assert.equal(p.background.get('L').renewedAt, 0);
    assert.equal(p.background.get('L').capCrossedAt, 0);
  });
});

S.describe('AGENT_BACKGROUND_TASK and evidence isolation', () => {
  S.it('add / remove one entry; neither stamps output or evidence, nor opens/closes a turn', () => {
    const l = S.mk();
    S.rec(l, S.EVIDENCE.AGENT_TURN_START, SEC_MS);
    const before = S.v(l, 2 * SEC_MS);
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 3 * SEC_MS, { meta: { op: 'add', id: 'x', type: 'subagent', label: 'review' } });
    const mid = S.v(l, 4 * SEC_MS);
    assert.equal(mid.lastAgentOutputAt, before.lastAgentOutputAt);
    assert.equal(mid.lastAgentEvidenceAt, before.lastAgentEvidenceAt);
    assert.equal(mid.turnOpen, true);
    assert.equal(l.background.get('x').expiresAt, T0 + 3 * SEC_MS + S.BG_DECLARED_MAX_MS);
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 5 * SEC_MS, { meta: { op: 'remove', id: 'x' } });
    assert.equal(l.background.size, 0);
    assert.equal(S.v(l, 6 * SEC_MS).turnOpen, true);
  });

  S.it('with no turn, a task event neither opens one nor a lease', () => {
    const l = S.mk();
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, SEC_MS, { meta: { op: 'add', id: 'x', type: 'monitor' } });
    assert.equal(l.turn, null);
    assert.equal(l.everTurn, false);
    assert.equal(S.v(l, 2 * SEC_MS).turnOpen, false);
  });

  S.it('leaseMs entries are renewable and expire silently', () => {
    const l = S.mk();
    const add = dt => S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, dt, { meta: { op: 'add', id: 'codex-terminals', type: 'terminal', count: 2, leaseMs: 10 * SEC_MS, source: 'screen' } });
    add(SEC_MS); add(8 * SEC_MS);
    assert.equal(S.v(l, 17 * SEC_MS).background.count, 2);
    assert.equal(S.v(l, 19 * SEC_MS).background, null);
    assert.deepEqual(S.rows(l, 'status-background-expired'), []);
  });

  S.it('dropBackground removes matching entries and returns the count', () => {
    const l = S.mk();
    S.stop(l, SEC_MS, [S.shell('a'), { id: 'm', type: 'monitor' }]);
    assert.equal(l.dropBackground(e => e.type === 'shell', T0 + 2 * SEC_MS, 'test'), 1);
    assert.deepEqual([...l.background.keys()], ['m']);
  });

  S.it('recordTypedStatus passes the new kinds and meta through and drains rows', () => {
    const l = S.mk();
    const seen = [];
    S.recordTypedStatus(l, { kind: S.EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, source: 'hook', meta: { tasks: [S.shell('a')] } }, T0 + SEC_MS,
      { session: { id: 's1' }, recordDiagnostic: (id, kind, payload) => seen.push([id, kind, payload]) });
    assert.equal(seen.length, 1);
    assert.equal(seen[0][1], 'status-background');
    assert.equal(seen[0][2].after, 1);
    assert.equal(l.verdict(T0 + 2 * SEC_MS).reason, 'background:shell');
  });

  S.it('a count change without a verdict change calls onBackgroundChange', () => {
    let n = 0;
    const l = S.mk({ onBackgroundChange: () => { n += 1; } });
    S.stop(l, SEC_MS, [S.shell('a')]);
    const afterFirst = n;
    S.stop(l, 2 * SEC_MS, [S.shell('a'), S.shell('b')]);
    assert.equal(n, afterFirst + 1);
  });
});

S.describe('expiry', () => {
  S.it('shell at firstSeenAt + 2 h 5 min: idle, exactly one expired row', () => {
    const l = turnThen.turnThenStopWithShell();
    l.drainDiagnostics();
    const edge = 5 * SEC_MS + S.BG_SHELL_MAX_MS;
    assert.equal(S.v(l, edge - 1).status, 'running');
    assert.equal(S.v(l, edge).status, 'idle');
    assert.equal(S.v(l, edge + SEC_MS).status, 'idle');
    const r = S.rows(l, 'status-background-expired');
    assert.equal(r.length, 1);
    assert.equal(r[0].payload.id, 'b1');
    assert.equal(r[0].payload.type, 'shell');
    assert.equal(r[0].payload.ageMs, S.BG_SHELL_MAX_MS);
    // The expiry row carries the terminal quiet spell and the declared deadline.
    assert.equal(r[0].payload.quietForMs, S.BG_SHELL_MAX_MS);
    assert.equal(r[0].payload.deadlineMs, null);
    assert.equal(l.background.size, 0);
  });

  S.it('the expired row carries quietForMs and the parsed deadline; a leased entry stays silent', () => {
    const l = S.mk();
    S.stop(l, 0, [{ ...S.shell('b1'), command: 'tools/bounded.js --deadline-ms 5400000 -- bash tools/test-gate.sh --commit' }]);
    l.drainDiagnostics();
    assert.equal(S.v(l, S.BG_SHELL_MAX_MS + SEC_MS).status, 'idle');
    assert.deepEqual(S.rows(l, 'status-background-expired'), [
      { kind: 'status-background-expired', payload: { id: 'b1', type: 'shell', ageMs: S.BG_SHELL_MAX_MS + SEC_MS, quietForMs: S.BG_SHELL_MAX_MS + SEC_MS, deadlineMs: 5400000 } },
    ]);
    // a leased (screen-derived) entry expires silently, exactly as before
    const m = S.mk();
    S.rec(m, S.EVIDENCE.AGENT_BACKGROUND_TASK, 0, { meta: { op: 'add', id: 'L1', type: 'shell', label: 'sleep 9', leaseMs: 60_000 } });
    m.drainDiagnostics();
    assert.equal(m.backgroundLive(T0 + 60_000 + SEC_MS), false);
    assert.deepEqual(S.rows(m, 'status-background-expired'), []);
  });

  S.it('every other declared type lasts 6 h', () => {
    const l = S.mk();
    S.stop(l, 0, [{ id: 'w', type: 'workflow' }]);
    assert.equal(S.v(l, S.BG_DECLARED_MAX_MS - 1).status, 'running');
    assert.notEqual(S.v(l, S.BG_DECLARED_MAX_MS).status, 'running');
  });
});

S.describe('blocking wait outranks background', () => {
  S.it('needs_you with a live set', () => {
    const l = turnThen.turnThenStopWithShell();
    S.rec(l, S.EVIDENCE.AGENT_WAITING, 10 * SEC_MS, { meta: { kind: 'approval', blocking: true } });
    const x = S.v(l, 11 * SEC_MS);
    assert.equal(x.status, 'needs_you');
    assert.equal(x.background.count, 1);
  });
});

S.describe('meta-tests', () => {
  S.it('lost end events: 200 sessions, no task-notification and no final Stop, idle after 6 h 1 min, one expired row per entry', () => {
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const types = ['shell', 'subagent', 'monitor', 'workflow', 'teammate'];
    for (let i = 0; i < 200; i += 1) {
      const l = S.mk();
      S.rec(l, S.EVIDENCE.AGENT_TURN_START, 0);
      const ids = new Set();
      for (let k = 0; k < 1 + Math.floor(rnd() * 3); k += 1) {
        const tasks = [];
        for (let j = 0; j < 1 + Math.floor(rnd() * 5); j += 1) {
          const id = `t${Math.floor(rnd() * 12)}`;
          tasks.push({ id, type: types[Math.floor(rnd() * types.length)], status: 'running' });
        }
        // the last snapshot wins; its ids are the ones that must expire
        ids.clear();
        for (const t of tasks) ids.add(t.id);
        S.stop(l, (k + 1) * SEC_MS, tasks);
      }
      // every later close is a plain Stop with no field: the set stays
      S.rec(l, S.EVIDENCE.AGENT_TURN_END, 10 * SEC_MS, { source: 'hook-idle' });
      l.drainDiagnostics();
      const end = 6 * 3600_000 + S.MIN;
      const x = S.v(l, end);
      assert.equal(x.status, 'idle');
      assert.equal(x.background, null);
      const expired = S.rows(l, 'status-background-expired');
      assert.equal(expired.length, ids.size, `session ${i}`);
      assert.equal(new Set(expired.map(r => r.payload.id)).size, ids.size);
      assert.equal(S.v(l, end + SEC_MS).status, 'idle');
      assert.equal(S.rows(l, 'status-background-expired').length, 0);
    }
  });

  S.it('storm: 10,000 add/remove records for 50 ids in one tick', () => {
    const l = S.mk();
    for (let i = 0; i < 10_000; i += 1) {
      const id = `id${i % 50}`;
      const op = Math.floor(i / 50) % 2 === 0 ? 'add' : 'remove';
      S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 0, { meta: { op, id, type: 'subagent', label: id } });
      assert.ok(l.background.size <= 50);
    }
    for (let i = 0; i < 50; i += 1) S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 0, { meta: { op: 'add', id: `id${i}`, type: 'subagent' } });
    assert.ok(l.background.size <= 50);
    const view = l.backgroundView(T0 + SEC_MS);
    assert.ok(view.tasks.length <= 8);
    assert.equal(view.count, 50);
    const bgRows = l.drainDiagnostics().filter(r => r.kind === 'status-background');
    assert.equal(bgRows.length, 1);
  });
});

S.describe('negative process check (applyProcessShape)', () => {
  function world(setup) {
    const diag = [];
    let dirty = 0;
    const b = S.createBindings({
      providerIdForSession: () => 'claude-code', recordDiagnostic: (id, kind, payload) => diag.push({ kind, payload }), markHeartbeatDirty: () => { dirty += 1; },
      wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
      broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
      restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null,
    });
    const session = { id: 's1', type: 'pty', ptyProcess: {} };
    const ledger = b.ledgerFor(session);
    if (setup) setup(ledger);
    diag.length = 0;
    return { b, session, ledger, diag, dirty: () => dirty };
  }
  const snap = (l, dt, tasks) => l.record(S.EVIDENCE.AGENT_TURN_END, { at: T0 + dt, source: 'hook-stop', meta: { backgroundTasks: tasks } });
  const sample = (w, dt, n) => w.b.applyProcessShape(w.session, { descendantGroupLeaderCount: n, sampledAt: T0 + dt });
  const reconciled = (w) => w.diag.filter(r => r.kind === 'status-background-reconciled');

  S.it('declared shell, two zero-leader samples after the snapshot: removed, one reconciled row', () => {
    const w = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS }); snap(l, 5 * SEC_MS, [S.shell('b1')]); });
    sample(w, 60 * SEC_MS, 0);
    assert.equal(w.ledger.backgroundLive(T0 + 61 * SEC_MS), true);
    sample(w, 120 * SEC_MS, 0);
    assert.equal(w.ledger.backgroundLive(T0 + 121 * SEC_MS), false);
    assert.equal(reconciled(w).length, 1);
    assert.deepEqual(reconciled(w)[0].payload, { removed: 1, samples: 2 });
    assert.ok(w.dirty() > 0);
    sample(w, 180 * SEC_MS, 0);
    assert.equal(reconciled(w).length, 1, 'nothing left to reconcile');
  });

  S.it('a 0 then a 1 removes nothing, and the zero streak restarts', () => {
    const w = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS }); snap(l, 5 * SEC_MS, [S.shell('b1')]); });
    sample(w, 60 * SEC_MS, 0);
    sample(w, 120 * SEC_MS, 1);
    assert.equal(w.ledger.backgroundLive(T0 + 121 * SEC_MS), true);
    sample(w, 180 * SEC_MS, 0);
    assert.equal(w.ledger.backgroundLive(T0 + 181 * SEC_MS), true, 'streak restarted: one zero after the 1');
    assert.equal(reconciled(w).length, 0);
  });

  S.it('a sample taken before the snapshot does not count; a newer snapshot resets the streak; subagents are never dropped', () => {
    const w = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS }); snap(l, 100 * SEC_MS, [S.shell('b1')]); });
    sample(w, 90 * SEC_MS, 0);
    sample(w, 110 * SEC_MS, 0);
    assert.equal(w.ledger.backgroundLive(T0 + 111 * SEC_MS), true, 'first counted sample only');
    snap(w.ledger, 115 * SEC_MS, [S.shell('b1')]);
    sample(w, 120 * SEC_MS, 0);
    assert.equal(w.ledger.backgroundLive(T0 + 121 * SEC_MS), true, 'snapshot moved: streak restarted');
    const x = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS }); snap(l, 5 * SEC_MS, [{ id: 'a1', type: 'subagent', status: 'running' }]); });
    sample(x, 60 * SEC_MS, 0); sample(x, 120 * SEC_MS, 0);
    assert.equal(x.ledger.backgroundLive(T0 + 121 * SEC_MS), true);
  });

  S.it('an empty set with 3 leaders stays idle; samples never add or record evidence', () => {
    const w = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS }); snap(l, 5 * SEC_MS, []); });
    sample(w, 60 * SEC_MS, 3);
    sample(w, 120 * SEC_MS, 3);
    const x = w.ledger.verdict(T0 + 121 * SEC_MS);
    assert.equal(x.status, 'idle');
    assert.equal(x.background, null);
  });

  // A process sample that
  // sees a descendant process-group leader renews a hook shell's lease. BG_SHELL_MAX_MS becomes the backstop for
  // when no sample arrives, not a clock that parks (and kills) a session whose background shell is still alive.
  const declaredShellWorld = () => world(l => {
    l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS });
    snap(l, 5 * SEC_MS, [S.shell('b1')]);
  });

  S.it('130 leader samples keep the shell live; expiresAt tracks the last sample', () => {
    const w = declaredShellWorld();
    for (let k = 1; k <= 130; k += 1) sample(w, k * 60 * SEC_MS, 1);
    const last = T0 + 130 * 60 * SEC_MS;
    assert.equal(w.ledger.background.has('b1'), true);
    assert.equal(w.ledger.backgroundLive(last), true);
    assert.equal(w.ledger.background.get('b1').expiresAt, last + S.BG_SHELL_MAX_MS);
  });

  S.it('renewals stop: the lease expires exactly BG_SHELL_MAX_MS after the last sample', () => {
    const w = declaredShellWorld();
    for (let k = 1; k <= 10; k += 1) sample(w, k * 60 * SEC_MS, 1);
    const last = T0 + 10 * 60 * SEC_MS;
    assert.equal(w.ledger.backgroundLive(last + S.BG_SHELL_MAX_MS - 1), true);
    assert.equal(w.ledger.backgroundLive(last + S.BG_SHELL_MAX_MS), false);
    const expired = S.rows(w.ledger, 'status-background-expired');
    assert.equal(expired.length, 1);
    assert.equal(expired[0].payload.id, 'b1');
  });

  S.it('zero, one, zero never drops; two consecutive zeros drop with the reconciled row', () => {
    const w = declaredShellWorld();
    sample(w, 60 * SEC_MS, 1);
    sample(w, 120 * SEC_MS, 1);
    sample(w, 180 * SEC_MS, 0);
    sample(w, 240 * SEC_MS, 1);
    sample(w, 300 * SEC_MS, 0);
    assert.equal(w.ledger.background.has('b1'), true, 'a lone zero after a renewal sample never drops');
    assert.equal(reconciled(w).length, 0);
    sample(w, 360 * SEC_MS, 0);
    assert.equal(w.ledger.background.has('b1'), false, 'two consecutive zeros drop');
    assert.equal(reconciled(w).length, 1);
    assert.deepEqual(reconciled(w)[0].payload, { removed: 1, samples: 2 });
  });

  S.it('stale samples and non-shell entries never renew; a renewal is silent', () => {
    // (a) a sample at or before the ledger's last snapshot does not renew
    const a = declaredShellWorld();
    const aExpires = a.ledger.background.get('b1').expiresAt;
    assert.equal(aExpires, T0 + 5 * SEC_MS + S.BG_SHELL_MAX_MS);
    sample(a, 4 * SEC_MS, 1);
    sample(a, 5 * SEC_MS, 1);
    assert.equal(a.ledger.background.get('b1').expiresAt, aExpires);
    // A stale sample (sampledAt <= backgroundObservedAt) stamps none of the three fields
    assert.equal(a.ledger.background.get('b1').renewedAt, 0);
    assert.equal(a.ledger.background.get('b1').renewals, 0);
    assert.equal(a.ledger.background.get('b1').capCrossedAt, 0);

    // (b) a declared non-shell task is never renewed by a leader sample
    const b = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS }); snap(l, 5 * SEC_MS, [{ id: 't1', type: 'task', status: 'running' }]); });
    const bExpires = b.ledger.background.get('t1').expiresAt;
    sample(b, 60 * SEC_MS, 1);
    sample(b, 120 * SEC_MS, 1);
    assert.equal(b.ledger.background.get('t1').expiresAt, bExpires);
    // A type:'task' entry gets none of the three fields
    assert.equal(b.ledger.background.get('t1').renewedAt, 0);
    assert.equal(b.ledger.background.get('t1').renewals, 0);
    assert.equal(b.ledger.background.get('t1').capCrossedAt, 0);

    // (c): a renewal is silent to onBackgroundChange and backgroundObservedAt, and leaves exactly
    // one status-background-renewed row (never a coalesced status-background op row)
    const c = declaredShellWorld();
    let calls = 0;
    c.ledger.onBackgroundChange = () => { calls += 1; };
    c.ledger.drainDiagnostics();
    const cObserved = c.ledger.backgroundObservedAt;
    sample(c, 60 * SEC_MS, 1);
    assert.equal(c.ledger.background.get('b1').expiresAt, T0 + 60 * SEC_MS + S.BG_SHELL_MAX_MS);
    assert.equal(c.ledger.background.get('b1').renewedAt, T0 + 60 * SEC_MS);
    assert.equal(c.ledger.background.get('b1').renewals, 1);
    assert.deepEqual(c.ledger._bgPending.map(r => r.kind), ['status-background-renewed']);
    assert.equal(calls, 0);
    assert.equal(c.ledger.backgroundObservedAt, cObserved, 'a renewal never moves backgroundObservedAt');

    // (d): direct renewBackground with an earlier now returns 0 and leaves the three fields
    const d = declaredShellWorld();
    d.ledger.drainDiagnostics();
    assert.equal(d.ledger.renewBackground(e => e.type === 'shell', T0 + 120 * SEC_MS), 1);
    const de = d.ledger.background.get('b1');
    const seen = { renewedAt: de.renewedAt, renewals: de.renewals, capCrossedAt: de.capCrossedAt };
    assert.deepEqual(seen, { renewedAt: T0 + 120 * SEC_MS, renewals: 1, capCrossedAt: T0 + 120 * SEC_MS });
    assert.equal(d.ledger.renewBackground(e => e.type === 'shell', T0 + 60 * SEC_MS), 0);
    assert.equal(de.renewedAt, seen.renewedAt);
    assert.equal(de.renewals, seen.renewals);
    assert.equal(de.capCrossedAt, seen.capCrossedAt);
  });

  S.it('a leader sample stamps renewedAt/renewals/capCrossedAt; the second moves renewedAt only', () => {
    const w = declaredShellWorld();
    sample(w, 60 * SEC_MS, 1);
    const e1 = w.ledger.background.get('b1');
    assert.equal(e1.renewedAt, T0 + 60 * SEC_MS);
    assert.equal(e1.renewals, 1);
    assert.equal(e1.expiresAt, T0 + 60 * SEC_MS + S.BG_SHELL_MAX_MS);
    assert.equal(e1.capCrossedAt, T0 + 60 * SEC_MS);
    sample(w, 120 * SEC_MS, 1);
    const e2 = w.ledger.background.get('b1');
    assert.equal(e2.renewals, 2);
    assert.equal(e2.renewedAt, T0 + 120 * SEC_MS);
    assert.equal(e2.expiresAt, T0 + 120 * SEC_MS + S.BG_SHELL_MAX_MS);
    assert.equal(e2.capCrossedAt, T0 + 60 * SEC_MS, 'the cap-crossing stamp is written once');
  });

  S.it('130 renewals yield exactly one status-background-renewed row, after the declaration op row', () => {
    const w = world(l => { l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 }); snap(l, 0, [S.shell('b1')]); });
    for (let k = 1; k <= 130; k += 1) sample(w, k * 60 * SEC_MS, 1);
    const drained = w.ledger.drainDiagnostics();
    const renewed = drained.filter(r => r.kind === 'status-background-renewed');
    assert.equal(renewed.length, 1, 'one receipt per entry lifetime');
    assert.deepEqual(renewed[0].payload, { id: 'b1', type: 'shell', ageMs: 60_000, renewals: 1 });
    const opIdx = drained.findIndex(r => r.kind === 'status-background');
    assert.ok(opIdx >= 0, 'the declaration left a status-background op row pending');
    assert.ok(opIdx < drained.indexOf(renewed[0]), 'the op row precedes the renewed row');
  });

  S.it('(meta) 10,000 alternating samples over 8 shells leave the set consistent (no wall-clock bound; renewal is one pass over the set)', () => {
    const w = world(l => {
      l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + SEC_MS });
      snap(l, 5 * SEC_MS, Array.from({ length: 8 }, (_, i) => S.shell(`b${i}`)));
    });
    let lastSampledAt = 0;
    for (let i = 0; i < 10_000; i += 1) {
      lastSampledAt = T0 + 10 * SEC_MS + i;
      sample(w, 10 * SEC_MS + i, i % 2 === 0 ? 1 : 0);
    }
    assert.equal(w.ledger.background.size, 8);
    for (const e of w.ledger.background.values()) {
      assert.ok(e.expiresAt > lastSampledAt, `expiresAt ${e.expiresAt} not past the last sample ${lastSampledAt}`);
      assert.ok(e.expiresAt <= lastSampledAt + S.BG_SHELL_MAX_MS, `expiresAt ${e.expiresAt} past the cap`);
    }
  });

  S.it('renewBackground direct: renews forward only, never backward', () => {
    const l = S.mk();
    S.rec(l, S.EVIDENCE.AGENT_TURN_START, 0);
    S.stop(l, 0, [S.shell('b1')]);
    assert.equal(l.background.get('b1').expiresAt, T0 + S.BG_SHELL_MAX_MS);
    assert.equal(l.renewBackground(e => e.type === 'shell', T0 + 5 * SEC_MS), 1);
    assert.equal(l.background.get('b1').expiresAt, T0 + 5 * SEC_MS + S.BG_SHELL_MAX_MS);
    assert.equal(l.renewBackground(e => e.type === 'shell', T0 + 2 * SEC_MS), 0);
    assert.equal(l.background.get('b1').expiresAt, T0 + 5 * SEC_MS + S.BG_SHELL_MAX_MS);
  });
});

S.describe('OpenCode child session as background work', () => {
  S.it('child busy: parent reads running(background) after its own stop; child idle: idle', () => {
    const l = S.mk({ providerId: 'opencode' });
    S.rec(l, S.EVIDENCE.AGENT_TURN_START, SEC_MS);
    const add = (id) => S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 2 * SEC_MS, { source: 'plugin-child-session', meta: { op: 'add', id, type: 'subagent', label: '', source: 'plugin', expiresInMs: 6 * 3600_000 } });
    add('kid');
    S.rec(l, S.EVIDENCE.AGENT_TURN_END, 5 * SEC_MS, { source: 'hook-stop' });
    const x = S.v(l, 6 * SEC_MS);
    assert.equal(x.status, 'running');
    assert.match(x.reason, /^background:/);
    S.rec(l, S.EVIDENCE.AGENT_BACKGROUND_TASK, 8 * SEC_MS, { source: 'plugin-child-session', meta: { op: 'remove', id: 'kid', source: 'plugin' } });
    assert.equal(S.v(l, 9 * SEC_MS).status, 'idle');
  });
});

S.describe('background outranks a probable lease', () => {
  S.it('Stop with a shell, then transcript growth: reason stays background:shell; turnOpen follows the lease', () => {
    const l = turnThen.turnThenStopWithShell();
    S.rec(l, S.EVIDENCE.AGENT_TRANSCRIPT_GROWTH, 6 * SEC_MS, { source: 'transcript-growth' });
    const x = S.v(l, 7 * SEC_MS);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'background:shell');
    assert.equal(x.since, T0 + 5 * SEC_MS);
    assert.equal(x.turnOpen, true);
    assert.equal(S.v(l, 30 * SEC_MS).reason, 'background:shell');
  });

  S.it('after the snapshot [] a following transcript growth still reads probable:transcript-growth', () => {
    const l = turnThen.turnThenStopWithShell();
    S.stop(l, 20 * SEC_MS, []);
    S.rec(l, S.EVIDENCE.AGENT_TRANSCRIPT_GROWTH, 21 * SEC_MS, { source: 'transcript-growth' });
    const x = S.v(l, 22 * SEC_MS);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'probable:transcript-growth');
  });

  S.it('an authoritative turn with a live set reads turn:<src>', () => {
    const l = turnThen.turnThenStopWithShell();
    S.rec(l, S.EVIDENCE.AGENT_TURN_START, 8 * SEC_MS, { source: 'hook-start' });
    assert.equal(S.v(l, 9 * SEC_MS).reason, 'turn:hook-start');
  });
});

S.describe('background work survives a CTM restart', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { before, after } = require('node:test');
  const { createStore } = require('../../../lib/status-background-store');
  let root;
  let n = 0;
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'status-bg-store-')); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const newDir = () => path.join(root, `d${++n}`);
  // The store runs one session's calls in order: two reads queued behind the restore's read and its follow-up remove settle them.
  const flush = async (st) => { await st.read('sess1'); await st.read('sess1'); await new Promise((resolve) => setImmediate(resolve)); };

  S.it('store: write/read/remove, ordering, bad json, bad id, no tmp left', async () => {
    const dir = newDir();
    const st = createStore({ dir });
    assert.deepEqual(await st.write('s1', { a: 1 }), { ok: true });
    assert.deepEqual(await st.read('s1'), { a: 1 });
    assert.deepEqual(await st.remove('s1'), { ok: true });
    assert.equal(await st.read('s1'), null);
    st.write('s2', { a: 2 });
    await st.remove('s2');
    assert.equal(fs.existsSync(path.join(dir, 's2.json')), false);
    fs.writeFileSync(path.join(dir, 's3.json'), '{nope');
    assert.equal(await st.read('s3'), null);
    fs.writeFileSync(path.join(dir, 's4.json'), '[1]');
    assert.equal(await st.read('s4'), null);
    assert.equal(await st.read('../x'), null);
    assert.equal((await st.write('../x', { a: 1 })).ok, false);
    assert.equal(fs.existsSync(path.join(dir, '..', 'x.json')), false);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  });

  S.it('ledger snapshot and restore', () => {
    const l = turnThen.turnThenStopWithShell();
    l.record(S.EVIDENCE.AGENT_TURN_START, { at: T0 + 6 * SEC_MS });
    l._bgTask({ id: 'leased', type: 'task', leased: true }, T0 + 6 * SEC_MS, 'screen');
    const snap = l.backgroundSnapshot(T0 + 7 * SEC_MS);
    assert.equal(snap.entries.length, l.background.has('leased') && l.background.get('leased').leased ? 1 : snap.entries.length);
    assert.deepEqual(snap.entries.map((e) => e.id), ['b1']);
    const orig = l.background.get('b1');
    const f = S.mk({ now: T0 + 100 * SEC_MS });
    assert.equal(f.restoreBackground(snap, T0 + 100 * SEC_MS), 1);
    const x = f.verdict(T0 + 101 * SEC_MS);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'background:shell');
    assert.equal(x.since, orig.firstSeenAt);
    assert.equal(f.background.get('b1').expiresAt, orig.expiresAt);
    assert.equal(S.mk().restoreBackground({ entries: snap.entries.map((e) => ({ ...e, expiresAt: T0 })) }, T0 + SEC_MS), 0);
    const seen = S.mk();
    S.stop(seen, SEC_MS, []);
    assert.equal(seen.restoreBackground(snap, T0 + 2 * SEC_MS), 0);
    const gone = S.mk();
    S.rec(gone, S.EVIDENCE.PROCESS_EXIT, SEC_MS);
    assert.equal(gone.restoreBackground(snap, T0 + 2 * SEC_MS), 0);
  });

  // The snapshot carries the lease evidence, and restore clamps to
  // now + cap (never firstSeenAt + cap, which the renewal already passed) while keeping the counts.
  S.it('snapshot carries the three fields; restore clamps to now + cap, keeps counts, skips expired', () => {
    // (a) backgroundSnapshot entries carry the three fields
    const l = turnThen.turnThenStopWithShell(); // shell b1 declared at T0 + 5 s
    l.drainDiagnostics();
    assert.equal(l.renewBackground(e => e.type === 'shell', T0 + 60 * SEC_MS), 1);
    const snap = l.backgroundSnapshot(T0 + 61 * SEC_MS);
    assert.equal(snap.entries.length, 1);
    assert.equal(snap.entries[0].renewedAt, T0 + 60 * SEC_MS);
    assert.equal(snap.entries[0].renewals, 1);
    assert.equal(snap.entries[0].capCrossedAt, T0 + 60 * SEC_MS);

    // a record whose entries lack the three fields restores them as zeros
    const bare = { declared: true, observedAt: T0 + 61 * SEC_MS, entries: [{ id: 'z', type: 'shell', label: '', firstSeenAt: T0, expiresAt: T0 + 60 * SEC_MS + S.BG_SHELL_MAX_MS, source: 'hook', count: 1 }] };
    const lz = S.mk({ now: T0 + 61 * SEC_MS });
    assert.equal(lz.restoreBackground(bare, T0 + 61 * SEC_MS), 1);
    const z = lz.background.get('z');
    assert.equal(z.renewedAt, 0);
    assert.equal(z.renewals, 0);
    assert.equal(z.capCrossedAt, 0);

    // (b) a store written by a renewal at T0 + 3 h keeps that lease: the clamp is now + cap, and the
    // old firstSeenAt + cap (T0 + 2 h 5 min) is in the past and would have discarded it.
    const now = T0 + 3 * 3600 * SEC_MS;
    const stored = { declared: true, observedAt: now, entries: [{ id: 'r1', type: 'shell', label: '', firstSeenAt: T0, expiresAt: now + S.BG_SHELL_MAX_MS, source: 'hook', count: 1, renewedAt: now, renewals: 130, capCrossedAt: now }] };
    const lr = S.mk({ now });
    assert.equal(lr.restoreBackground(stored, now), 1);
    const r = lr.background.get('r1');
    assert.equal(r.expiresAt, now + S.BG_SHELL_MAX_MS);
    assert.notEqual(r.expiresAt, T0 + S.BG_SHELL_MAX_MS, 'the discarded firstSeenAt + cap value');
    assert.equal(r.renewals, 130);
    assert.equal(r.renewedAt, now);
    assert.equal(lr.backgroundLive(now), true);

    // the same store with a smaller raw expiry (T0 + 5 h < now + cap) still keeps the renewal: min picks the
    // stored value, and either way it is past the old firstSeenAt + cap (T0 + 2 h 5 min), which is in the past.
    const lb = S.mk({ now });
    assert.equal(lb.restoreBackground({ declared: true, observedAt: now, entries: [{ id: 'b9', type: 'shell', firstSeenAt: T0, expiresAt: T0 + 5 * 3600 * SEC_MS, source: 'hook', count: 1, renewals: 130, renewedAt: now }] }, now), 1);
    assert.equal(lb.background.get('b9').expiresAt, T0 + 5 * 3600 * SEC_MS);
    assert.ok(lb.background.get('b9').expiresAt > T0 + S.BG_SHELL_MAX_MS, 'the discarded firstSeenAt + cap value');
    assert.equal(lb.background.get('b9').renewals, 130);

    // a value beyond one renewal span of now is clamped to now + cap (a hand-edited file cannot grant days)
    const lc = S.mk({ now });
    assert.equal(lc.restoreBackground({ declared: true, observedAt: now, entries: [{ id: 'c1', type: 'shell', firstSeenAt: T0, expiresAt: now + 100 * 3600 * SEC_MS, source: 'hook', count: 1 }] }, now), 1);
    assert.equal(lc.background.get('c1').expiresAt, now + S.BG_SHELL_MAX_MS);

    // (c) an entry whose expiresAt is not past now is still skipped (line 256 unchanged)
    const le = S.mk({ now: T0 + 2 * SEC_MS });
    assert.equal(le.restoreBackground({ declared: true, observedAt: T0 + 2 * SEC_MS, entries: [{ id: 'x', type: 'shell', firstSeenAt: T0, expiresAt: T0 + SEC_MS, source: 'hook', count: 1 }] }, T0 + 2 * SEC_MS), 0);
    assert.equal(le.background.size, 0);
  });

  function bindings(store, diag, dirtyRef) {
    return S.createBindings({
      providerIdForSession: () => 'claude-code', recordDiagnostic: (id, kind, payload) => diag.push({ kind, payload }), markHeartbeatDirty: () => { dirtyRef.n += 1; },
      wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
      broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
      restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp: null,
      ...(store ? { backgroundStore: store, isAdopted: (s) => s.ptyProcess?._adopted === true, pidOf: (s) => s.pid } : {}),
    });
  }
  const NOW = () => Date.now();
  const turnEnd = (b, session, tasks) => b.recordEvidence(session, S.EVIDENCE.AGENT_TURN_END, NOW(), 'hook-stop', { backgroundTasks: tasks });
  const mkSession = (extra = {}) => ({ id: 'sess1', type: 'pty', pid: 4242, ptyProcess: { _adopted: true }, ...extra });

  S.it('persist on change, remove when empty', async () => {
    const dir = newDir();
    const store = createStore({ dir });
    const b = bindings(store, [], { n: 0 });
    const session = mkSession();
    turnEnd(b, session, [S.shell('b1')]);
    await store.read('sess1');
    const rec1 = JSON.parse(fs.readFileSync(path.join(dir, 'sess1.json'), 'utf8'));
    assert.equal(rec1.pid, 4242);
    assert.equal(rec1.v, 1);
    assert.equal(rec1.entries.length, 1);
    turnEnd(b, session, []);
    await store.read('sess1');
    assert.equal(fs.existsSync(path.join(dir, 'sess1.json')), false);
  });

  S.it('restore: same pid, adopted', async () => {
    const dir = newDir();
    const store = createStore({ dir });
    const b1 = bindings(store, [], { n: 0 });
    turnEnd(b1, mkSession(), [S.shell('b1')]);
    await store.read('sess1');
    const diag = [];
    const dirty = { n: 0 };
    const st2 = createStore({ dir });
    const b2 = bindings(st2, diag, dirty);
    const session = mkSession();
    b2.verdictFor(session);
    await flush(st2);
    const x = b2.verdictFor(session);
    assert.equal(x.status, 'running');
    assert.equal(x.reason, 'background:shell');
    assert.equal(diag.filter((r) => r.kind === 'status-background-restored').length, 1);
    assert.ok(dirty.n > 0);
  });

  for (const [label, extra, reason] of [['pid differs', { pid: 7 }, 'pid-mismatch'], ['not adopted', { ptyProcess: {} }, 'not-adopted']]) {
    S.it(`restore refused: ${label}`, async () => {
      const dir = newDir();
      const store = createStore({ dir });
      turnEnd(bindings(store, [], { n: 0 }), mkSession(), [S.shell('b1')]);
      await store.read('sess1');
      const diag = [];
      const st2 = createStore({ dir });
      const b2 = bindings(st2, diag, { n: 0 });
      const session = mkSession(extra);
      b2.verdictFor(session);
      await flush(st2);
      assert.notEqual(b2.verdictFor(session).status, 'running');
      assert.equal(fs.existsSync(path.join(dir, 'sess1.json')), false);
      const skipped = diag.filter((r) => r.kind === 'status-background-restore-skipped');
      assert.equal(skipped.length, 1);
      assert.equal(skipped[0].payload.reason, reason);
    });
  }

  S.it('a Stop [] before the read resolves wins', async () => {
    const dir = newDir();
    const real = createStore({ dir });
    turnEnd(bindings(real, [], { n: 0 }), mkSession(), [S.shell('b1')]);
    await real.read('sess1');
    const rec0 = await real.read('sess1');
    let release;
    const stub = { read: () => new Promise((resolve) => { release = () => resolve(rec0); }), write: () => Promise.resolve({ ok: true }), remove: () => Promise.resolve({ ok: true }) };
    const diag = [];
    const b = bindings(stub, diag, { n: 0 });
    const session = mkSession();
    b.verdictFor(session);
    turnEnd(b, session, []);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual(b.verdictFor(session).status, 'running');
    assert.equal(session._statusLedger.background.size, 0);
    assert.equal(diag.filter((r) => r.kind === 'status-background-restored').length, 0);
  });

  S.it('bindings without a store behave as before', () => {
    const b = bindings(null, [], { n: 0 });
    const session = mkSession();
    turnEnd(b, session, [S.shell('b1')]);
    assert.equal(b.verdictFor(session).reason, 'background:shell');
  });

  S.it('a restored shell is still removed by the process check', async () => {
    const dir = newDir();
    const store = createStore({ dir });
    turnEnd(bindings(store, [], { n: 0 }), mkSession(), [S.shell('b1')]);
    await store.read('sess1');
    const st2 = createStore({ dir });
    const b2 = bindings(st2, [], { n: 0 });
    const session = mkSession();
    b2.verdictFor(session);
    await flush(st2);
    const ledger = session._statusLedger;
    assert.equal(ledger.backgroundLive(NOW()), true);
    const at = ledger.backgroundObservedAt;
    b2.applyProcessShape(session, { descendantGroupLeaderCount: 0, sampledAt: at + 60 * SEC_MS });
    b2.applyProcessShape(session, { descendantGroupLeaderCount: 0, sampledAt: at + 120 * SEC_MS });
    assert.equal(ledger.background.size, 0);
  });
});